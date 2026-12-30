/**
 * Publish: `publish_site` puts a folder of the chat's workspace online, at Netlify or Vercel (with the owner's Vault
 * token `NETLIFY_TOKEN` / `VERCEL_TOKEN`, used only here) or at an Agentry link served by this API (`GET /p/<slug>/...`, needs
 * `AGENTRY_PUBLIC_URL`). The same name for the same owner updates the same site. Nothing goes up before the person
 * approves.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { zipSync } from 'fflate'
import type { OwnerId } from '../auth/authenticator.ts'
import type { Store } from '../store/store.ts'
import { MAX_FILE_BYTES, PublishError, selectFiles, siteName, size } from './files.ts'
import { boughtOf, createDns, hostIn, plain, readDomain, type Dns, type DomainRecord, type DomainState } from './domains.ts'
import { createNetlifyClient, DomainNotReady, NetlifyGone, NetlifyNameTaken, type NetlifyClient } from './netlify.ts'
import type { FolderReader } from './reader.ts'
import { createVercelClient, type VercelClient } from './vercel.ts'
import type { PublishDestination, PublishedSiteRow } from './types.ts'

export interface PublishDeps {
  store: () => Store
  /** The owner's Netlify token for this agent (`undefined` agent: the owner themself), or `undefined`. Never returned to a caller. */
  netlifyToken: (owner: OwnerId, agentId: string | undefined) => Promise<string | undefined>
  /** The same for the owner's Vercel token (absent in hosts without Vercel). */
  vercelToken?: (owner: OwnerId, agentId: string | undefined) => Promise<string | undefined>
  /** `AGENTRY_PUBLIC_URL`: where this API is reachable from outside; enables the Agentry link destination. */
  publicUrl?: string | undefined
  /** Where Agentry-link sites are stored. */
  dir: string
  netlify?: NetlifyClient
  vercel?: VercelClient
  dns?: Dns
  now?: () => number
  warn: (message: string) => void
}

/** Who publishes: owner, chat and agent or bot. */
export interface PublishContext {
  owner: OwnerId
  sessionId: string
  agentId: string | null
  botId: string | null
  /** The app the page came from (canvas Publish). */
  appId?: string | null
  /** Look the deploy tokens up as the owner themself (the person pressed Publish), not as this agent. */
  asOwner?: boolean
}

export interface PublishArgs {
  folder: string
  name?: string | undefined
  destination?: PublishDestination | undefined
}

export interface PublishResult {
  id: string
  name: string
  url: string
  destination: PublishDestination
  files: number
  size_bytes: number
  skipped: string[]
  republished: boolean
}

const DESTINATION_WORDS: Record<PublishDestination, string> = { netlify: 'Netlify', vercel: 'Vercel', agentry: 'an Agentry link' }
/** Netlify's load balancer, for a domain without a part before it, which can have no CNAME (docs.netlify.com, external DNS). */
const NETLIFY_IP = '75.2.60.5'
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u

/** Content types for the Agentry link; anything else is served as a download-safe binary. */
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', xml: 'application/xml; charset=utf-8', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', pdf: 'application/pdf', wasm: 'application/wasm', map: 'application/json',
}

export function contentType(path: string): string {
  const ext = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : ''
  return TYPES[ext] ?? 'application/octet-stream'
}

export class PublishService {
  readonly #deps: PublishDeps
  readonly #netlify: NetlifyClient
  readonly #vercel: VercelClient
  readonly #dns: Dns

  constructor(deps: PublishDeps) {
    this.#deps = deps
    this.#netlify = deps.netlify ?? createNetlifyClient()
    this.#vercel = deps.vercel ?? createVercelClient()
    this.#dns = deps.dns ?? createDns()
  }

  #now(): number { return Math.floor((this.#deps.now?.() ?? Date.now()) / 1000) }

  #tokenAgent(context: PublishContext): string | undefined { return context.asOwner === true ? undefined : context.agentId ?? undefined }

  /** The destination to use, or why none is possible. */
  async destinationFor(context: PublishContext, wanted: PublishDestination | undefined): Promise<PublishDestination> {
    const token = await this.#deps.netlifyToken(context.owner, this.#tokenAgent(context))
    const agentry = this.#deps.publicUrl !== undefined && this.#deps.publicUrl !== ''
    if (wanted === 'netlify') {
      if (token === undefined) throw new PublishError('Publishing to Netlify needs a Netlify token. Ask the person to save one in their Vault as NETLIFY_TOKEN (and let this agent use it), then try again.')
      return 'netlify'
    }
    const vercel = await this.#deps.vercelToken?.(context.owner, this.#tokenAgent(context))
    if (wanted === 'vercel') {
      if (vercel === undefined) throw new PublishError('Publishing to Vercel needs a Vercel token. Ask the person to save one in their Vault as VERCEL_TOKEN (and let this agent use it), then try again.')
      return 'vercel'
    }
    if (wanted === 'agentry') {
      if (!agentry) throw new PublishError('Agentry links are not set up on this server (the administrator sets AGENTRY_PUBLIC_URL). Use Netlify or Vercel, or ask the person to save a NETLIFY_TOKEN or VERCEL_TOKEN in their Vault.')
      return 'agentry'
    }
    if (token !== undefined) return 'netlify'
    if (vercel !== undefined) return 'vercel'
    if (agentry) return 'agentry'
    throw new PublishError('There is nowhere to publish to. Ask the person to save a token in their Vault as NETLIFY_TOKEN or VERCEL_TOKEN (and let this agent use it), or ask the administrator to set AGENTRY_PUBLIC_URL for Agentry links.')
  }

  /** The destinations `destinationFor` would accept for this owner today (the canvas Publish route's rule). */
  async destinations(owner: OwnerId): Promise<PublishDestination[]> {
    const context: PublishContext = { owner, sessionId: '', agentId: null, botId: null, asOwner: true }
    const ready: PublishDestination[] = []
    for (const id of ['netlify', 'vercel', 'agentry'] as const) {
      try { ready.push(await this.destinationFor(context, id)) } catch (error: unknown) { if (!(error instanceof PublishError)) throw error }
    }
    return ready
  }

  /**
   * Look at the folder: what would go up and what is left out. Nothing is read beyond sizes.
   * @throws PublishError when the folder cannot be published.
   */
  async inspect(reader: FolderReader, folder: string) {
    const listing = await reader.list(folder)
    const selection = selectFiles(listing.files)
    return { ...selection, skipped: [...listing.pruned, ...selection.skipped] }
  }

  /** The words of the approval card. */
  prompt(name: string, destination: PublishDestination, count: number, bytes: number, skipped: readonly string[]): string {
    const left = skipped.length === 0 ? '' : `\nLeft out: ${skipped.slice(0, 8).join(', ')}${skipped.length > 8 ? ` and ${String(skipped.length - 8)} more` : ''}`
    return `Publish "${name}" publicly to ${DESTINATION_WORDS[destination]}? ${String(count)} file${count === 1 ? '' : 's'}, ${size(bytes)}${left}`
  }

  /** Upload what `inspect` found (after the person approved) and record it. */
  async upload(context: PublishContext, reader: FolderReader, args: { folder: string; name: string; destination: PublishDestination }, selection: Awaited<ReturnType<PublishService['inspect']>>): Promise<PublishResult> {
    const contents = new Map<string, Uint8Array>()
    for (const file of selection.kept) contents.set(file.path, await reader.read(args.folder, file.path))
    return await this.#publish(context, args.name, args.destination, contents, selection.kept.length, selection.bytes, selection.skipped)
  }

  /**
   * Publish one page held in memory as the site's `index.html` (the canvas Publish button). Reads nothing from any workspace, so it
   * works the same for chats that run in a sandbox and chats that run on this machine.
   * @throws PublishError when the page is empty or too large, or the destination cannot be used.
   */
  async publishHtml(context: PublishContext, args: { name: string; destination: PublishDestination; html: string }): Promise<PublishResult> {
    const bytes = new TextEncoder().encode(args.html)
    if (bytes.length === 0) throw new PublishError('There is no page to publish.')
    if (bytes.length > MAX_FILE_BYTES) throw new PublishError('The page is too large to publish.')
    return await this.#publish(context, args.name, args.destination, new Map([['index.html', bytes]]), 1, bytes.length, [])
  }

  async #publish(context: PublishContext, name: string, destination: PublishDestination, contents: Map<string, Uint8Array>, count: number, bytes: number, skipped: string[]): Promise<PublishResult> {
    const existing = await this.#deps.store().published.findByName(context.owner, name, destination)
    const now = this.#now()
    let row: PublishedSiteRow
    if (destination === 'netlify') row = await this.#toNetlify(context, name, contents, existing, now)
    else if (destination === 'vercel') row = await this.#toVercel(context, name, contents, existing, now)
    else row = await this.#toAgentry(context, name, contents, existing, now)
    row = { ...row, files: count, sizeBytes: bytes }
    await this.#deps.store().published.put(row)
    return { id: row.id, name: row.name, url: row.url, destination: row.destination, files: row.files, size_bytes: row.sizeBytes, skipped, republished: existing !== undefined }
  }

  #fresh(context: PublishContext, name: string, destination: PublishDestination, url: string, siteRef: string, now: number, previous?: PublishedSiteRow): PublishedSiteRow {
    return {
      id: previous?.id ?? `pub_${randomBytes(10).toString('hex')}`, owner: context.owner, name, destination, url, siteRef, files: 0, sizeBytes: 0,
      createdAt: previous?.createdAt ?? now, updatedAt: now, sessionId: context.sessionId, agentId: context.agentId, botId: context.botId, appId: context.appId ?? null,
      // A site that had to be made again at its host has no domain there any more.
      ...(previous?.siteRef === siteRef ? { domain: previous.domain, domainProof: previous.domainProof, domainLiveAt: previous.domainLiveAt } : { domain: null, domainProof: null, domainLiveAt: null }),
    }
  }

  async #toNetlify(context: PublishContext, name: string, contents: Map<string, Uint8Array>, existing: PublishedSiteRow | undefined, now: number): Promise<PublishedSiteRow> {
    const token = await this.#deps.netlifyToken(context.owner, this.#tokenAgent(context))
    if (token === undefined) throw new PublishError('The Netlify token is no longer in the Vault.')
    const zip = zipSync(Object.fromEntries([...contents].map(([path, bytes]) => [path, bytes])), { level: 6 })
    if (existing !== undefined) {
      try {
        await this.#netlify.deploy(token, existing.siteRef, zip)
        return this.#fresh(context, name, 'netlify', existing.url, existing.siteRef, now, existing)
      } catch (error: unknown) {
        if (!(error instanceof NetlifyGone)) throw error
      }
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const site = await this.#netlify.createSite(token, `${name}-${randomBytes(2).toString('hex')}`)
        await this.#netlify.deploy(token, site.id, zip)
        return this.#fresh(context, name, 'netlify', site.url, site.id, now, existing)
      } catch (error: unknown) {
        if (!(error instanceof NetlifyNameTaken)) throw error
      }
    }
    throw new PublishError('Netlify would not give this site a name. Try a different name.')
  }

  async #toVercel(context: PublishContext, name: string, contents: Map<string, Uint8Array>, existing: PublishedSiteRow | undefined, now: number): Promise<PublishedSiteRow> {
    const token = await this.#deps.vercelToken?.(context.owner, this.#tokenAgent(context))
    if (token === undefined) throw new PublishError('The Vercel token is no longer in the Vault.')
    // The random end keeps the project's vercel.app domain from clashing with someone else's.
    const project = existing?.siteRef ?? `${name}-${randomBytes(3).toString('hex')}`
    const url = await this.#vercel.deploy(token, project, contents)
    return this.#fresh(context, name, 'vercel', url, project, now, existing)
  }

  #siteDir(slug: string): string { return join(this.#deps.dir, slug) }

  async #toAgentry(context: PublishContext, name: string, contents: Map<string, Uint8Array>, existing: PublishedSiteRow | undefined, now: number): Promise<PublishedSiteRow> {
    const slug = existing?.siteRef ?? `${name}-${randomBytes(3).toString('hex')}`
    const target = this.#siteDir(slug)
    const staging = `${target}.new-${randomBytes(3).toString('hex')}`
    await rm(staging, { recursive: true, force: true })
    for (const [path, bytes] of contents) {
      const file = join(staging, ...path.split('/'))
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, bytes)
    }
    await rm(target, { recursive: true, force: true })
    await rename(staging, target)
    const base = (this.#deps.publicUrl ?? '').replace(/\/+$/u, '')
    return this.#fresh(context, name, 'agentry', `${base}/p/${slug}/`, slug, now, existing)
  }

  list(owner: OwnerId): Promise<PublishedSiteRow[]> { return this.#deps.store().published.list(owner) }

  wire(row: PublishedSiteRow): Record<string, unknown> {
    return { id: row.id, name: row.name, destination: row.destination, url: row.url, files: row.files, size_bytes: row.sizeBytes, created_at: row.createdAt, updated_at: row.updatedAt, session_id: row.sessionId, agent_id: row.agentId, bot_id: row.botId, app_id: row.appId, domain: row.domain, domain_live: row.domainLiveAt !== null }
  }

  /** Delete the site (Netlify, Vercel or the stored files) and its row. @returns false when the owner has no such site. */
  async remove(owner: OwnerId, id: string): Promise<boolean> {
    const row = await this.#deps.store().published.get(owner, id)
    if (row === undefined) return false
    if (row.destination === 'netlify') {
      const token = await this.#deps.netlifyToken(owner, undefined)
      if (token === undefined) throw new PublishError('The Netlify token is not in the Vault, so the site cannot be deleted from Netlify.')
      await this.#netlify.deleteSite(token, row.siteRef)
    } else if (row.destination === 'vercel') {
      const token = await this.#deps.vercelToken?.(owner, undefined)
      if (token === undefined) throw new PublishError('The Vercel token is not in the Vault, so the site cannot be deleted from Vercel.')
      await this.#vercel.deleteProject(token, row.siteRef)
    } else {
      await rm(this.#siteDir(row.siteRef), { recursive: true, force: true })
    }
    return await this.#deps.store().published.delete(owner, id)
  }

  /** Its row with the token of its host, for what concerns its domain. */
  async #forDomain(owner: OwnerId, id: string): Promise<{ row: PublishedSiteRow; token: string } | undefined> {
    const row = await this.#deps.store().published.get(owner, id)
    if (row === undefined) return undefined
    if (row.destination === 'agentry') throw new PublishError('An Agentry link cannot have its own domain. Publish the site to Netlify or Vercel.')
    const token = row.destination === 'netlify' ? await this.#deps.netlifyToken(owner, undefined) : await this.#deps.vercelToken?.(owner, undefined)
    if (token === undefined) throw new PublishError(`The ${DESTINATION_WORDS[row.destination]} token is not in the Vault.`)
    return { row, token }
  }

  async #detach(row: PublishedSiteRow, token: string): Promise<void> {
    if (row.domain === null) return
    if (row.destination === 'netlify') await this.#netlify.setDomain(token, row.siteRef, null, null)
    else await this.#vercel.removeDomain(token, row.siteRef, row.domain)
  }

  /** Choose the domain (`null` takes it away). @returns where it stands, `null` without one, `undefined` when the owner has no such site. */
  async setDomain(owner: OwnerId, id: string, given: string | null): Promise<DomainState | null | undefined> {
    const domain = given === null ? null : readDomain(given)
    const found = await this.#forDomain(owner, id)
    if (found === undefined) return undefined
    const { row, token } = found
    if (row.domain !== domain) {
      await this.#detach(row, token)
      await this.#deps.store().published.put({ ...row, domain, domainProof: domain === null ? null : `agentry-${randomBytes(12).toString('hex')}`, domainLiveAt: null })
    }
    return await this.domain(owner, id)
  }

  /** Look again: at the DNS, and whether the host takes the domain. */
  async domain(owner: OwnerId, id: string): Promise<DomainState | null | undefined> {
    const row = await this.#deps.store().published.get(owner, id)
    if (row === undefined) return undefined
    if (row.domain === null) return null
    const { token } = (await this.#forDomain(owner, id))!
    const bought = await boughtOf(row.domain, this.#dns)
    const state = row.destination === 'netlify' ? await this.#domainAtNetlify(row, token, bought) : await this.#domainAtVercel(row, token, bought)
    const live = state.state === 'live'
    // Read again: the person may have chosen another one while the host was asked.
    const now = await this.#deps.store().published.get(owner, id)
    if (now?.domain === row.domain && live !== (now.domainLiveAt !== null)) await this.#deps.store().published.put({ ...now, domainLiveAt: live ? this.#now() : null })
    return state
  }

  async #pointsTo(domain: string, bought: string, target: string, ip: string): Promise<DomainRecord> {
    if (domain === bought) return { type: 'A', host: '@', value: ip, found: (await this.#dns.a(domain)).includes(ip) }
    return { type: 'CNAME', host: hostIn(domain, bought), value: target, found: (await this.#dns.cname(domain)).map(plain).includes(plain(target)) }
  }

  async #domainAtNetlify(row: PublishedSiteRow, token: string, bought: string): Promise<DomainState> {
    const domain = row.domain!
    const records = [await this.#pointsTo(domain, bought, new URL(row.url).host, NETLIFY_IP)]
    if (domain !== bought) {
      const name = `netlify-challenge.${bought}`
      records.push({ type: 'TXT', host: hostIn(name, bought), value: row.domainProof!, found: (await this.#dns.txt(name)).includes(row.domainProof!) })
    }
    try {
      await this.#netlify.setDomain(token, row.siteRef, domain, domain === bought ? null : row.domainProof)
    } catch (error: unknown) {
      if (!(error instanceof DomainNotReady)) throw error
      // While a record is missing, that is the reason.
      return { domain, state: 'waiting', records, reason: records.every(record => record.found) ? error.message || null : null }
    }
    if (!records[0]!.found) return { domain, state: 'waiting', records, reason: null }
    return { domain, state: await this.#netlify.secure(token, row.siteRef, domain) ? 'live' : 'securing', records, reason: null }
  }

  async #domainAtVercel(row: PublishedSiteRow, token: string, bought: string): Promise<DomainState> {
    const domain = row.domain!
    await this.#vercel.addDomain(token, row.siteRef, domain)
    const known = await this.#vercel.domain(token, row.siteRef, domain)
    const records = [await this.#pointsTo(domain, bought, known.cname, known.ipv4)]
    for (const proof of known.proofs) records.push({ type: proof.type, host: hostIn(proof.name, bought), value: proof.value, found: proof.type === 'TXT' && (await this.#dns.txt(proof.name)).includes(proof.value) })
    // Vercel takes other addresses of its own too, so what it says counts.
    if (known.works) for (const record of records) record.found = true
    return { domain, state: known.works ? 'live' : 'waiting', records, reason: null }
  }

  /**
   * A file of an Agentry link site.
   * @returns the bytes and content type, a redirect to the folder form, or `undefined` for 404.
   */
  async serve(requestPath: string): Promise<{ redirect: string } | { body: Uint8Array; type: string } | undefined> {
    const match = /^\/p\/([^/]+)(\/.*)?$/u.exec(requestPath)
    if (match === null) return undefined
    const slug = match[1]!
    if (!SLUG.test(slug) || !(await stat(this.#siteDir(slug)).then(info => info.isDirectory(), () => false))) return undefined
    if (match[2] === undefined) return { redirect: `/p/${slug}/` }
    let rest: string
    try { rest = decodeURIComponent(match[2]) } catch { return undefined }
    if (rest.includes('\0') || rest.split('/').some(part => part === '..')) return undefined
    const root = resolve(this.#siteDir(slug))
    const wanted = rest.endsWith('/') ? `${rest}index.html` : rest
    let file = resolve(root, `.${wanted}`)
    if (file !== root && !file.startsWith(root + sep)) return undefined
    const info = await stat(file).catch(() => undefined)
    if (info?.isDirectory() === true) {
      if (!rest.endsWith('/')) return { redirect: `/p/${slug}${rest}/` }
      return undefined
    }
    if (info === undefined) {
      if (!rest.endsWith('/')) {
        const index = resolve(file, 'index.html')
        if (await stat(index).then(s => s.isFile(), () => false)) return { redirect: `/p/${slug}${rest}/` }
      }
      return undefined
    }
    file = resolve(file)
    return { body: new Uint8Array(await readFile(file)), type: contentType(file) }
  }
}

export { siteName }
