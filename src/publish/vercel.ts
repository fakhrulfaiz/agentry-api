/**
 * A small Vercel client: deploy a folder of static files to a project, delete the project. A site is one project; its
 * first deploy creates it. `fetch` is injected so tests need no network.
 */

import { PublishError } from './files.ts'

const BASE = 'https://api.vercel.com'
const BAD_TOKEN = 'Vercel did not accept the VERCEL_TOKEN in the Vault. Ask the person for a new one.'

export interface VercelClient {
  /** Deploy these files to production. @returns the site's public address. */
  deploy(token: string, project: string, files: ReadonlyMap<string, Uint8Array>): Promise<string>
  deleteProject(token: string, project: string): Promise<void>
  /** Add the domain to the project; one that is there already is fine. */
  addDomain(token: string, project: string, domain: string): Promise<void>
  removeDomain(token: string, project: string, domain: string): Promise<void>
  /** Where the domain has to point, what proves that it is theirs, and whether both are so. */
  domain(token: string, project: string, domain: string): Promise<VercelDomain>
}

export interface VercelDomain {
  cname: string
  ipv4: string
  proofs: { type: string; name: string; value: string }[]
  works: boolean
}

export function createVercelClient(doFetch: typeof fetch = fetch): VercelClient {
  const call = (token: string, path: string, init: RequestInit): Promise<Response> =>
    doFetch(`${BASE}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } })
  const refused = async (res: Response, what: string): Promise<PublishError> => {
    if (res.status === 401 || res.status === 403) return new PublishError(BAD_TOKEN)
    const body = await res.json().catch(() => undefined) as { error?: { message?: string } } | undefined
    const why = body?.error?.message
    return new PublishError(`Vercel could not ${what} (HTTP ${String(res.status)}${why === undefined ? '' : `: ${why}`}).`)
  }
  return {
    async deploy(token, project, files) {
      const res = await call(token, '/v13/deployments?skipAutoDetectionConfirmation=1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: project,
          target: 'production',
          // Plain files: no framework, no build step.
          projectSettings: { framework: null },
          files: [...files].map(([file, bytes]) => ({ file, data: Buffer.from(bytes).toString('base64'), encoding: 'base64' })),
        }),
      })
      if (!res.ok) throw await refused(res, 'deploy the files')
      const out = await res.json() as { alias?: unknown }
      // The project's own domain is public; the per-deployment URL may sit behind Vercel's sign-in.
      const aliases = Array.isArray(out.alias) ? out.alias.filter((alias): alias is string => typeof alias === 'string') : []
      const own = `${project}.vercel.app`
      const host = aliases.includes(own) ? own : [...aliases].sort((a, b) => a.length - b.length)[0] ?? own
      return `https://${host}`
    },
    async deleteProject(token, project) {
      const res = await call(token, `/v9/projects/${encodeURIComponent(project)}`, { method: 'DELETE' })
      if (!res.ok && res.status !== 404) throw await refused(res, 'delete the site')
    },
    async addDomain(token, project, domain) {
      const res = await call(token, `/v10/projects/${encodeURIComponent(project)}/domains`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: domain }) })
      if (res.ok) return
      const there = await call(token, `/v9/projects/${encodeURIComponent(project)}/domains/${encodeURIComponent(domain)}`, { method: 'GET' })
      if (!there.ok) throw await refused(res, 'add the domain')
    },
    async removeDomain(token, project, domain) {
      const res = await call(token, `/v9/projects/${encodeURIComponent(project)}/domains/${encodeURIComponent(domain)}`, { method: 'DELETE' })
      if (!res.ok && res.status !== 404) throw await refused(res, 'remove the domain')
    },
    async domain(token, project, domain) {
      const path = `/v9/projects/${encodeURIComponent(project)}/domains/${encodeURIComponent(domain)}`
      type Known = { verified?: boolean; verification?: { type?: string; domain?: string; value?: string }[] }
      let res = await call(token, path, { method: 'GET' })
      if (!res.ok) throw await refused(res, 'check the domain')
      let known = await res.json() as Known
      if (known.verified === false) {
        res = await call(token, `${path}/verify`, { method: 'POST' })
        if (res.ok) known = await res.json() as Known
      }
      res = await call(token, `/v6/domains/${encodeURIComponent(domain)}/config?projectIdOrName=${encodeURIComponent(project)}`, { method: 'GET' })
      if (!res.ok) throw await refused(res, 'check the domain')
      const config = await res.json() as { misconfigured?: boolean; recommendedCNAME?: { rank: number; value: string }[]; recommendedIPv4?: { rank: number; value: string[] }[] }
      const best = <T>(list: { rank: number; value: T }[] | undefined): T | undefined => [...list ?? []].sort((a, b) => a.rank - b.rank)[0]?.value
      return {
        cname: (best(config.recommendedCNAME) ?? 'cname.vercel-dns.com').replace(/\.$/u, ''),
        ipv4: best(config.recommendedIPv4)?.[0] ?? '76.76.21.21',
        proofs: known.verified === false ? (known.verification ?? []).flatMap(one => one.type !== undefined && one.domain !== undefined && one.value !== undefined ? [{ type: one.type, name: one.domain, value: one.value }] : []) : [],
        works: known.verified !== false && config.misconfigured === false,
      }
    },
  }
}
