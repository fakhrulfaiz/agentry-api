/**
 * Environment templates and environments: create, update, list, delete and provisioning.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import { sandboxName } from '../bot-computer.ts'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, errorMessage, json, listQuery, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { type AgentrySandboxProvider } from '../sandbox/agentry-sandbox-provider.ts'
import { SandboxApiError, type WireSandbox } from '@agentry/sandbox/client'
import { builtinTemplate, BUILTIN_TEMPLATES, isBuiltinTemplateId } from '../environment/builtin-templates.ts'
import { forgetWorkspaceAlias } from '../sandbox/workspace-alias.ts'
import { snapshotMessage } from '../sandbox/snapshots.ts'
import { browserPorts } from '../mount-browser.ts'
import { stopSandboxRun } from '../coding/run.ts'
import type { ServedFile } from '../files/content.ts'
import type { CreateEnvironmentInput, EnvironmentCreateResult } from '../environment/provider.ts'
import { toSdkEnvironment, type SdkEnvironment } from '../environment/environment-compat.ts'
import { normalizeTemplateConfig, parseTemplateInput, toSdkTemplate, unsupportedFields, withDesktopChoice } from '../environment/template-compat.ts'
import type { SandboxProvider } from '../sandbox/contract.ts'
import type { EnvironmentRecord, EnvironmentStatus, EnvironmentTemplate, EnvironmentTemplateConfig, TemplateFileInput } from '../environment-types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'
import { isDesktopEnvironment } from '../environment/browser-image.ts'
import { ensureThisComputer, folderNeedsApproval, FolderRefusedError, HOST_PROVIDER, resolveTier, TierUnavailableError, type HostComputerProvider, type LocalTier } from '../local/computer.ts'
import { FOLDER_MESSAGES } from '../local/folders.ts'

/** Environment templates and environments: create, update, list, delete and provisioning. */
export class EnvironmentRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'browserLive' | 'browserProbes' | 'ctx' | 'environmentAdoption' | 'fileSources' | 'hostTerminals' | 'provisioning' | 'sandboxFailure' | 'sandboxPresets' | 'sandboxServices' | 'sandboxes' | 'snapshotProvider' | 'store' | 'terminals'>) {}

  async createTemplate(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const parsed = parseTemplateInput(await readBody(req))
    if ('error' in parsed) {
      badRequest(res, parsed.error)
      return
    }
    // The template's provider (an extension field), else the default. Unsupported fields are stored, not rejected.
    let provider: SandboxProvider
    try {
      provider = parsed.provider !== undefined ? this.host.sandboxes.require(parsed.provider) : this.host.sandboxes.default()
    } catch (error: unknown) {
      badRequest(res, errorMessage(error))
      return
    }
    const template: EnvironmentTemplate = {
      id: `tpl_${randomUUID().replaceAll('-', '')}`,
      object: 'environment.template',
      name: parsed.name ?? '',
      provider: provider.kind,
      config: parsed.desktop === undefined ? parsed.config : { ...parsed.config, env: withDesktopChoice(parsed.config.env, parsed.desktop) },
      created_at: Math.floor(Date.now() / 1000),
    }
    json(res, 201, toSdkTemplate(await this.host.store.templates.create(owner, template), provider))
  }

  /** A template by id: a built-in one, or one of the owner's. */
  async templateFor(owner: OwnerId, id: string): Promise<EnvironmentTemplate | undefined> {
    return builtinTemplate(id) ?? await this.host.store.templates.get(owner, id)
  }

  async listTemplates(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const query = listQuery(url)
    const page = await this.host.store.templates.list(owner, query)
    // The built-in templates lead the first page (and only it); they need the isolated sandbox provider.
    const builtins = query.after === undefined && this.host.sandboxes.get('sandbox') !== undefined ? [...BUILTIN_TEMPLATES] : []
    json(res, 200, { ...page, data: [...builtins, ...page.data].map(template => ({
      ...toSdkTemplate(template, this.host.sandboxes.get(template.provider)),
      ...(isBuiltinTemplateId(template.id) ? { built_in: true } : {}),
    })) })
  }

  async getTemplate(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const template = await this.templateFor(owner, routeParam(params, 'template_id'))
    if (!template) {
      notFound(res, 'template not found')
      return
    }
    json(res, 200, { ...toSdkTemplate(template, this.host.sandboxes.get(template.provider)), ...(isBuiltinTemplateId(template.id) ? { built_in: true } : {}) })
  }

  async updateTemplate(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const templateId = routeParam(params, 'template_id')
    if (isBuiltinTemplateId(templateId)) {
      badRequest(res, 'built-in templates cannot be changed; make your own template instead')
      return
    }
    const existing = await this.host.store.templates.get(owner, templateId)
    if (!existing) {
      notFound(res, 'template not found')
      return
    }
    const parsed = parseTemplateInput(await readBody(req))
    if ('error' in parsed) {
      badRequest(res, parsed.error)
      return
    }
    let provider = this.host.sandboxes.get(existing.provider)
    if (parsed.provider !== undefined) {
      try {
        provider = this.host.sandboxes.require(parsed.provider)
      } catch (error: unknown) {
        badRequest(res, errorMessage(error))
        return
      }
    }
    // Fields in the body replace the stored ones; the rest stay (an old stored layout is mapped first).
    const updated = await this.host.store.templates.update(owner, templateId, {
      ...existing,
      ...(parsed.name !== undefined ? { name: parsed.name ?? '' } : {}),
      ...(provider !== undefined ? { provider: provider.kind } : {}),
      config: (() => {
        const merged = { ...normalizeTemplateConfig(existing.config), ...parsed.config }
        if (parsed.desktop === undefined) return merged
        // The browser choice changes its own two variables only; the template's other variables stay.
        return { ...merged, env: withDesktopChoice(merged.env, parsed.desktop) }
      })(),
      updated_at: Math.floor(Date.now() / 1000),
    })
    if (!updated) {
      notFound(res, 'template not found')
      return
    }
    json(res, 200, toSdkTemplate(updated, provider))
  }

  async deleteTemplate(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const templateId = routeParam(params, 'template_id')
    if (isBuiltinTemplateId(templateId)) {
      badRequest(res, 'built-in templates cannot be deleted')
      return
    }
    if (!await this.host.store.templates.delete(owner, templateId)) {
      notFound(res, 'template not found')
      return
    }
    json(res, 200, { id: templateId, object: 'agent.environment.template.deleted', deleted: true })
  }

  async createEnvironment(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    try {
      json(res, 201, await this.provisionEnvironment(owner, await readBody(req), undefined, { background: true }))
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) {
        writeRequestError(res, error)
        return
      }
      throw error
    }
  }

  /**
   * @param opts.metadata - extra `provider_metadata` kept on the record (a bot's computer carries `bot_id`).
   * @param opts.background - answer as soon as the record is stored as `pending` and run the provider's create afterwards
   *   (sandbox providers only; the local provider's create is instant). The caller of an in-chat provision leaves it off and gets a ready environment.
   */
  async provisionEnvironment(owner: OwnerId, raw: Record<string, unknown>, inline?: EnvironmentTemplateConfig, opts: { background?: boolean; metadata?: Record<string, string> } = {}): Promise<SdkEnvironment> {
    const fail = (message: string, code = 'bad_request'): never => { throw new AgentsApiRequestError(message, 400, code) }
    const body = raw as { template_id?: string; session_id?: string; image?: string; provider?: string; name?: unknown; place?: unknown; service_id?: unknown; snapshot_id?: unknown; profile_key?: unknown; workspace_directory?: unknown; approved?: unknown; tier?: unknown }
    if (body.name !== undefined && (typeof body.name !== 'string' || body.name.trim().length > 80)) fail('Field "name" must be a string of at most 80 characters')
    if (body.place !== undefined && (typeof body.place !== 'string' || body.place.trim() === '')) fail('Field "place" must be a non-empty string')
    if (body.service_id !== undefined && (typeof body.service_id !== 'string' || this.host.sandboxServices?.usable(body.service_id, owner) !== true)) fail('That sandbox service is not connected', 'sandbox_service_not_connected')
    if (body.snapshot_id !== undefined && (typeof body.snapshot_id !== 'string' || !/^snap_[0-9a-f]{32}$/.test(body.snapshot_id))) fail('Field "snapshot_id" must be a snapshot id')
    if (body.profile_key !== undefined && (typeof body.profile_key !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.profile_key))) fail('Field "profile_key" must be 1 to 64 letters, digits, - or _')
    const input: CreateEnvironmentInput = {
      ...(typeof body.place === 'string' ? { place: body.place.trim() } : {}),
      ...(typeof body.service_id === 'string' ? { service_id: body.service_id } : {}),
      ...(typeof body.template_id === 'string' ? { template_id: body.template_id } : {}),
      ...(typeof body.session_id === 'string' ? { session_id: body.session_id } : {}),
      ...(typeof body.image === 'string' ? { image: body.image } : {}),
      ...(typeof body.name === 'string' && body.name.trim() !== '' ? { name: body.name.trim() } : {}),
      ...(typeof body.snapshot_id === 'string' ? { snapshot_id: body.snapshot_id } : {}),
      ...(typeof body.profile_key === 'string' ? { profile_key: body.profile_key } : {}),
    }
    let templateProvider: string | undefined
    if (input.template_id !== undefined) {
      const template = await this.templateFor(owner, input.template_id)
      if (template === undefined) return fail(`template not found: ${input.template_id}`)
      input.template = template.config
      templateProvider = template.provider
    } else if (inline !== undefined) {
      input.template = inline
    }
    if (input.session_id !== undefined && await this.host.store.sessions.get(input.session_id, owner) === undefined) fail(`session not found: ${input.session_id}`)
    // The requested provider, else the template's, else the default. A provider that is not registered (for example one that was removed) answers 400.
    let provider!: SandboxProvider
    try {
      const requested = typeof body.provider === 'string' && body.provider.trim() !== '' ? body.provider.trim() : input.service_id !== undefined ? 'sandbox' : templateProvider
      provider = requested !== undefined ? this.host.sandboxes.require(requested) : this.host.sandboxes.default()
    } catch (error: unknown) {
      fail(errorMessage(error))
    }
    if (provider.kind === HOST_PROVIDER) await this.prepareHostInput(owner, provider as HostComputerProvider, body, input, opts.metadata)
    else if (body.workspace_directory !== undefined) fail('"workspace_directory" applies to the "host" provider (This computer) only')
    if (input.service_id !== undefined && provider.kind !== 'sandbox') fail(`"service_id" applies to the "sandbox" provider only`)
    if (input.place !== undefined && provider.kind !== 'sandbox') fail(`sandbox provider "${provider.kind}" has no places; "place" applies to the sandbox provider only`)
    if (input.snapshot_id !== undefined) {
      if (provider.kind !== 'sandbox') fail('A snapshot starts a sandbox environment only')
      // Look the snapshot up now so a wrong, foreign or unfinished one answers here, not as a failed environment later.
      try {
        const snap = await (provider as AgentrySandboxProvider).api(owner).getSnapshot(input.snapshot_id)
        if (snap.state !== 'ready') fail(snap.state === 'saving' ? 'That snapshot is still being saved.' : 'That snapshot did not finish saving.', 'snapshot_not_ready')
        // A disk or memory snapshot only starts a sandbox on the place that took it.
        if (snap.level !== 'workspace' && input.place === undefined) input.place = snap.place
      } catch (error: unknown) {
        if (error instanceof AgentsApiRequestError) throw error
        if (error instanceof SandboxApiError) throw new AgentsApiRequestError(snapshotMessage(error), error.status === 404 ? 404 : 400, error.code === 'not_found' ? 'resource_not_found' : error.code)
        throw error
      }
    }
    // Named from here on, so the page can say where a sandbox that is still being made will be.
    if (provider.kind === 'sandbox' && input.service_id === undefined && input.snapshot_id === undefined) {
      const id = this.host.sandboxServices?.forNew(owner)
      if (id !== undefined) input.service_id = id
    }
    // A template the provider cannot fully apply is stored, but nothing is provisioned from it: never ignore fields silently.
    const unsupported = input.template === undefined ? [] : unsupportedFields(input.template, provider)
    if (unsupported.length > 0) fail(`sandbox provider "${provider.kind}" cannot apply template fields: ${unsupported.join(', ')}`, 'sandbox_template_unsupported')
    const id = `env_${randomUUID().replaceAll('-', '')}`
    const createInput = input.template === undefined ? input : { ...input, template: await this.inlineFileRefs(owner, input.template) }
    const base = {
      id,
      object: 'environment' as const,
      provider: provider.kind,
      created_at: Math.floor(Date.now() / 1000),
      ...(input.template_id !== undefined ? { template_id: input.template_id } : {}),
      ...(input.session_id !== undefined ? { session_id: input.session_id } : {}),
    }
    // A desktop made with its browser or Firefox chosen (the template's env) remembers it for the page; the sandbox keeps the real setting.
    const named = { ...opts.metadata, ...(input.name !== undefined ? { name: input.name } : {}), ...(['chrome', 'edge', 'brave'].includes(input.template?.env?.['AGENTRY_DESKTOP_BROWSER'] ?? '') ? { desktop_browser: input.template!.env!['AGENTRY_DESKTOP_BROWSER']! } : {}), ...(input.template?.env?.['AGENTRY_DESKTOP_FIREFOX'] === '1' ? { desktop_firefox: '1' } : {}) }
    if (opts.background === true && provider.kind === 'sandbox') {
      const pending: EnvironmentRecord = { ...base, status: 'pending', provider_metadata: { ...named, ...(input.service_id === undefined ? {} : { service_id: input.service_id }) } }
      await this.host.store.environments.create(owner, pending)
      this.host.provisioning.set(id, { deleted: false })
      void this.finishProvisioning(owner, pending, provider, createInput, named)
      return this.environmentJson(owner, pending)
    }
    let created!: Awaited<ReturnType<SandboxProvider['create']>>
    try {
      created = await provider.create(owner, id, createInput)
    } catch (error: unknown) {
      fail(errorMessage(error))
    }
    const record: EnvironmentRecord = {
      ...base,
      status: created.status,
      provider_metadata: { ...(provider.kind === 'local' ? { workspace_directory: created.workspacePath } : { ...created.handle }), ...named, ...(provider.kind === HOST_PROVIDER ? { workspace_directory: created.workspacePath } : {}) },
      ...(created.error !== undefined ? { error: created.error } : {}),
    }
    try {
      await this.host.store.environments.create(owner, record)
    } catch (error: unknown) {
      await provider.destroy(record).catch((destroyError: unknown) => {
        this.host.ctx.logger.warn(`agents-api: environment ${id} was not recorded and could not be destroyed: ${errorMessage(destroyError)}`)
      })
      throw error
    }
    return this.environmentJson(owner, record)
  }

  /**
   * Runs the provider's create for a `pending` record and stores the outcome. A create that times out on our side
   * may still finish in the service: its sandbox is adopted (polled for up to `environmentAdoption.maxMs`) instead
   * of marking the environment failed. When the owner deleted the environment meanwhile, whatever was made is destroyed.
   */
  async finishProvisioning(owner: OwnerId, pending: EnvironmentRecord, provider: SandboxProvider, input: CreateEnvironmentInput, named: Record<string, string>): Promise<void> {
    const state = this.host.provisioning.get(pending.id) ?? { deleted: false }
    const startedAt = Math.floor(Date.now() / 1000)
    try {
      let created: EnvironmentCreateResult
      try {
        created = await provider.create(owner, pending.id, input)
      } catch (error: unknown) {
        created = { status: 'failed', workspacePath: '', error: errorMessage(error) }
      }
      const adoptable = provider as Partial<AgentrySandboxProvider>
      if (created.status === 'failed' && /time.?d? ?out|aborted/i.test(created.error ?? '') && typeof adoptable.adopt === 'function') {
        created = await this.adoptTimedOut(adoptable as AgentrySandboxProvider, owner, pending.id, input, startedAt, state) ?? created
      }
      const { error: _pending, ...rest } = pending
      const next: EnvironmentRecord = {
        ...rest,
        status: created.status,
        // The service stays known when it could not be made, so what is said later is about that service.
        provider_metadata: { ...(pending.provider_metadata['service_id'] === undefined ? {} : { service_id: pending.provider_metadata['service_id'] }), ...created.handle, ...named },
        updated_at: Math.floor(Date.now() / 1000),
        ...(created.error !== undefined ? { error: created.error } : {}),
      }
      const stored = state.deleted ? undefined : await this.host.store.environments.update(owner, pending.id, next)
      if (stored === undefined) {
        // Deleted while it was being made (or the record vanished): nothing may be left running.
        await this.destroyEnvironment(next).catch((destroyError: unknown) => {
          this.host.ctx.logger.warn(`agents-api: environment ${pending.id} was deleted during setup and could not be destroyed: ${errorMessage(destroyError)}`)
        })
      }
    } catch (error: unknown) {
      this.host.ctx.logger.warn(`agents-api: environment ${pending.id} setup bookkeeping failed: ${errorMessage(error)}`)
    } finally {
      this.host.provisioning.delete(pending.id)
    }
  }

  async adoptTimedOut(provider: AgentrySandboxProvider, owner: OwnerId, id: string, input: CreateEnvironmentInput, startedAt: number, state: { deleted: boolean }): Promise<EnvironmentCreateResult | undefined> {
    const deadline = Date.now() + this.host.environmentAdoption.maxMs
    for (;;) {
      const found = await provider.adopt(owner, id, input, startedAt)
      if (found === undefined || found.status !== 'pending' || state.deleted || Date.now() >= deadline) return found
      await new Promise<void>(resolve => setTimeout(resolve, this.host.environmentAdoption.pollMs))
    }
  }

  /**
   * A `pending` record with no sandbox that no running background setup owns (the API restarted mid-setup) can never
   * finish: mark it failed.
   */
  async settleInterrupted(owner: OwnerId, record: EnvironmentRecord): Promise<EnvironmentRecord> {
    if (record.status !== 'pending' || record.provider !== 'sandbox' || record.provider_metadata['sandbox_id'] !== undefined || this.host.provisioning.has(record.id)) return record
    const next: EnvironmentRecord = { ...record, status: 'failed', error: 'Setup was interrupted.', updated_at: Math.floor(Date.now() / 1000) }
    return await this.host.store.environments.update(owner, record.id, next) ?? next
  }

  /** The "This computer" provider, present only on the local edition. */
  hostComputer(): HostComputerProvider | undefined {
    return this.host.sandboxes.get(HOST_PROVIDER) as HostComputerProvider | undefined
  }

  /** The owner's default "This computer" environment (made on first need); `undefined` when this is not the local edition. */
  async ensureDefaultComputer(owner: OwnerId): Promise<string | undefined> {
    const provider = this.hostComputer()
    if (provider === undefined) return undefined
    const folder = provider.defaultFolder(owner)
    await mkdir(folder, { recursive: true })
    return ensureThisComputer(this.host.store.environments, owner, folder)
  }

  /**
   * Validate what a "This computer" environment needs before anything is created: the tier (t1 unless asked,
   * never a weaker one in its place), the folder (the rules refuse a drive, the home folder, system folders and
   * Agentry's data; 422 with its reason) and, for a folder none of the owner's environments used before, the
   * person's approval (`approved: true`; the native folder dialog is that approval).
   */
  async prepareHostInput(owner: OwnerId, provider: HostComputerProvider, body: { workspace_directory?: unknown; approved?: unknown; tier?: unknown }, input: CreateEnvironmentInput, metadata: Record<string, string> | undefined): Promise<void> {
    if (body.workspace_directory !== undefined && (typeof body.workspace_directory !== 'string' || body.workspace_directory.trim() === '')) throw new AgentsApiRequestError('Field "workspace_directory" must be a non-empty string', 400, 'bad_request')
    if (body.tier !== undefined && body.tier !== 't0' && body.tier !== 't1') throw new AgentsApiRequestError('Field "tier" must be "t0" or "t1"', 400, 'bad_request')
    let tier: LocalTier
    try {
      tier = resolveTier({ requested: body.tier as LocalTier | undefined, confinement: provider.confinement(), t0: false })
    } catch (error: unknown) {
      if (error instanceof TierUnavailableError) throw new AgentsApiRequestError(error.message, 409, 'tier_unavailable')
      throw error
    }
    input.tier = tier
    if (typeof body.workspace_directory !== 'string') return
    let folder: string
    try {
      folder = provider.check(body.workspace_directory)
    } catch (error: unknown) {
      if (error instanceof FolderRefusedError) throw new AgentsApiRequestError(error.message || FOLDER_MESSAGES[error.reason], 422, 'folder_refused', { reason: error.reason })
      throw error
    }
    const known = (await this.host.store.environments.list(owner, { limit: 100, order: 'asc' })).data
    if (body.approved !== true && metadata?.['shared_bots'] !== '1' && folderNeedsApproval(known, folder, provider.platform)) {
      throw new AgentsApiRequestError('This folder has not been used before: the person has to approve it.', 409, 'folder_needs_approval', { folder })
    }
    input.workspace_directory = folder
  }

  async listEnvironments(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    await this.ensureDefaultComputer(owner)
    const page = await this.host.store.environments.list(owner, listQuery(url))
    json(res, 200, { ...page, data: await Promise.all(page.data.map(async record => this.environmentJson(owner, await this.settleInterrupted(owner, record)))) })
  }

  /** The owner's sandboxes on the connected services that this Agentry did not make: another Agentry with the same key, or the service's own page. */
  async #madeElsewhere(owner: OwnerId): Promise<WireSandbox[]> {
    const provider = this.host.sandboxes.get('sandbox') as Partial<AgentrySandboxProvider> | undefined
    const seen = typeof provider?.overview === 'function' ? await provider.overview(owner) : undefined
    if (seen === undefined) return []
    const known = new Set<string>()
    let making = false
    let after: string | undefined
    for (;;) {
      const page = await this.host.store.environments.list(owner, { limit: 100, order: 'asc', ...(after === undefined ? {} : { after }) })
      for (const { status, provider_metadata: { sandbox_id: id } } of page.data) {
        if (id !== undefined) known.add(id)
        else if (status === 'pending') making = true
      }
      if (!page.has_more || page.last_id === null) break
      after = page.last_id
    }
    // While one of ours is being made its id is not known yet: a new one on the service may be that.
    const recent = Date.now() / 1000 - 15 * 60
    return [...seen.sandboxes.values()].filter(sandbox => !known.has(sandbox.id) && !(making && sandbox.created_at > recent))
  }

  async listElsewhere(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { object: 'list', data: (await this.#madeElsewhere(owner)).map(({ id, name, state, place, created_at }) => {
      const service = this.host.sandboxServices?.serviceOf(id)
      return { id, object: 'agent.sandbox', name, state, place, created_at, ...(service === undefined ? {} : { service_id: service }) }
    }) })
  }

  /** Use one of those here too. Deleting it here only forgets it: it belongs to where it was made. */
  async useElsewhere(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const { sandbox_id: id } = await readBody(req)
    const sandbox = (await this.#madeElsewhere(owner)).find(one => one.id === id)
    if (sandbox === undefined) return notFound(res, 'sandbox not found')
    const service = this.host.sandboxServices?.serviceOf(sandbox.id)
    const record: EnvironmentRecord = {
      id: `env_${randomUUID().replaceAll('-', '')}`, object: 'environment', provider: 'sandbox', status: 'connected', created_at: Math.floor(Date.now() / 1000),
      provider_metadata: { sandbox_id: sandbox.id, workspace_directory: sandbox.workspace_path, image: sandbox.image, owner, name: sandbox.name, made_elsewhere: '1', ...(service === undefined ? {} : { service_id: service }) },
    }
    await this.host.store.environments.create(owner, record)
    json(res, 201, await this.environmentJson(owner, record))
  }

  /**
   * Update an environment: `name` (empty clears it) and/or, for a desktop, `desktop_browser` (`chromium` | `chrome` | `edge` |
   * `brave`) and `desktop_firefox` (the extra Firefox app). They are kept in the sandbox's template env and in
   * `provider_metadata` (`desktop_browser` unless chromium, `desktop_firefox` = `1`); they apply at the next start, and only
   * what the admin allows. Nothing else about an environment changes after it is made.
   */
  async updateEnvironment(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const body = await readBody(req) as { name?: unknown; desktop_browser?: unknown; desktop_firefox?: unknown }
    if (body.name === undefined && body.desktop_browser === undefined && body.desktop_firefox === undefined) {
      badRequest(res, 'Send "name", "desktop_browser" or "desktop_firefox"')
      return
    }
    if (body.name !== undefined && (typeof body.name !== 'string' || body.name.trim().length > 80)) {
      badRequest(res, 'Field "name" must be a string of at most 80 characters')
      return
    }
    if (body.desktop_browser !== undefined && !['chromium', 'chrome', 'edge', 'brave'].includes(body.desktop_browser as string)) {
      badRequest(res, 'Field "desktop_browser" must be "chromium", "chrome", "edge" or "brave"')
      return
    }
    if (body.desktop_firefox !== undefined && typeof body.desktop_firefox !== 'boolean') {
      badRequest(res, 'Field "desktop_firefox" must be true or false')
      return
    }
    let metadata = { ...record.provider_metadata }
    if (body.desktop_browser !== undefined || body.desktop_firefox !== undefined) {
      const provider = this.host.sandboxes.get(record.provider) as Partial<AgentrySandboxProvider> | undefined
      const sandboxId = record.provider_metadata['sandbox_id']
      if (!isDesktopEnvironment(record) || sandboxId === undefined || typeof provider?.api !== 'function') {
        badRequest(res, 'Only a desktop has a browser to choose')
        return
      }
      try {
        await provider.api(owner).desktopBrowser(sandboxId, { ...(body.desktop_browser !== undefined ? { browser: body.desktop_browser as 'chromium' | 'chrome' | 'edge' | 'brave' } : {}), ...(body.desktop_firefox !== undefined ? { firefox: body.desktop_firefox } : {}) })
      } catch (error: unknown) {
        badRequest(res, errorMessage(error))
        return
      }
      if (body.desktop_browser !== undefined) {
        if (body.desktop_browser === 'chromium') delete metadata['desktop_browser']
        else metadata['desktop_browser'] = body.desktop_browser as string
      }
      if (body.desktop_firefox === true) metadata['desktop_firefox'] = '1'
      else if (body.desktop_firefox === false) delete metadata['desktop_firefox']
    }
    if (typeof body.name === 'string') {
      const name = body.name.trim()
      const { name: _old, ...rest } = metadata
      metadata = { ...rest, ...(name !== '' ? { name } : {}) }
    }
    const next: EnvironmentRecord = { ...record, provider_metadata: metadata, updated_at: Math.floor(Date.now() / 1000) }
    json(res, 200, await this.environmentJson(owner, await this.host.store.environments.update(owner, record.id, next) ?? next))
  }

  /** Changes a sandbox environment's network mode / allowed sites (applied to the running sandbox when possible). */
  async updateNetwork(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const record = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    const sandboxId = record.provider_metadata['sandbox_id']
    const provider = this.host.sandboxes.get(record.provider) as Partial<AgentrySandboxProvider> | undefined
    if (sandboxId === undefined || typeof provider?.setNetwork !== 'function') {
      badRequest(res, 'This environment has no network settings to change')
      return
    }
    const body = await readBody(req) as { network?: unknown; allowed_sites?: unknown }
    if (body.network === undefined && body.allowed_sites === undefined) {
      badRequest(res, 'Send "network" or "allowed_sites"')
      return
    }
    if (body.network !== undefined && body.network !== 'open' && body.network !== 'sites' && body.network !== 'off') {
      badRequest(res, 'Field "network" must be "open", "sites" or "off"')
      return
    }
    if (body.allowed_sites !== undefined && (!Array.isArray(body.allowed_sites) || body.allowed_sites.some((s) => typeof s !== 'string'))) {
      badRequest(res, 'Field "allowed_sites" must be a list of strings')
      return
    }
    try {
      await provider.setNetwork(owner, sandboxId, {
        ...(body.network !== undefined ? { network: body.network as 'open' | 'sites' | 'off' } : {}),
        ...(body.allowed_sites !== undefined ? { allowed_sites: body.allowed_sites as string[] } : {}),
      })
    } catch (e: unknown) {
      badRequest(res, errorMessage(e))
      return
    }
    json(res, 200, await this.environmentJson(owner, record))
  }

  /** Read the backend status and store it when it changed. */
  async getEnvironment(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const stored = await this.host.store.environments.get(owner, routeParam(params, 'environment_id'))
    if (!stored) {
      notFound(res, 'environment not found')
      return
    }
    const record = await this.settleInterrupted(owner, stored)
    if (this.host.provisioning.has(record.id) || (record.provider === 'sandbox' && record.status === 'failed' && record.provider_metadata['sandbox_id'] === undefined)) {
      // Still being set up in the background, or never got a sandbox: there is nothing to ask.
      json(res, 200, await this.environmentJson(owner, record))
      return
    }
    let status: EnvironmentStatus
    let error: string | undefined
    try {
      const provider = this.host.sandboxes.get(record.provider)
      if (provider === undefined) throw new Error(`sandbox provider "${record.provider}" is not available`)
      status = await provider.status(record)
    } catch (statusError: unknown) {
      status = 'failed'
      error = errorMessage(statusError)
    }
    if (status === record.status && error === undefined) {
      json(res, 200, await this.environmentJson(owner, record))
      return
    }
    const { error: _previous, ...rest } = record
    const next: EnvironmentRecord = {
      ...rest,
      status,
      updated_at: Math.floor(Date.now() / 1000),
      ...(error !== undefined ? { error } : status === 'failed' && record.error !== undefined ? { error: record.error } : {}),
    }
    json(res, 200, await this.environmentJson(owner, await this.host.store.environments.update(owner, record.id, next) ?? next))
  }

  async deleteEnvironment(res: ServerResponse, params: Record<string, string>, owner: OwnerId, url: URL): Promise<void> {
    const environmentId = routeParam(params, 'environment_id')
    const record = await this.host.store.environments.get(owner, environmentId)
    if (!record) {
      notFound(res, 'environment not found')
      return
    }
    // Snapshots outlive their environment unless the caller asks for them to go too.
    const sandboxId = record.provider_metadata['sandbox_id']
    const snapshotProvider = this.host.snapshotProvider()
    if (url.searchParams.get('delete_snapshots') === 'true' && record.provider_metadata['made_elsewhere'] !== '1' && sandboxId !== undefined && record.provider === 'sandbox' && snapshotProvider !== undefined) {
      try {
        const api = snapshotProvider.api(owner)
        for (const snap of await api.listSnapshots({ sandbox: sandboxId })) {
          await api.deleteSnapshot(snap.id).catch((e: unknown) => { if (!(e instanceof SandboxApiError && e.status === 404)) throw e })
        }
      } catch (e: unknown) {
        this.host.sandboxFailure(res, e)
        return
      }
    }
    const settingUp = this.host.provisioning.get(environmentId)
    if (settingUp !== undefined) {
      // The background setup destroys what it made when it finishes.
      settingUp.deleted = true
    } else {
      await this.destroyEnvironment(record)
    }
    await this.host.store.environments.delete(owner, environmentId)
    json(res, 200, { id: environmentId, object: 'environment.deleted', deleted: true })
  }

  /**
   * Destroy and forget every environment of `owner` attached to a session.
   * @param owner - session owner.
   * @param sessionId - deleted session.
   */
  async deleteEnvironmentsForSession(owner: OwnerId, sessionId: string): Promise<void> {
    const attached: EnvironmentRecord[] = []
    let after: string | undefined
    for (;;) {
      const page = await this.host.store.environments.list(owner, { limit: 100, order: 'asc', ...(after === undefined ? {} : { after }) })
      attached.push(...page.data.filter(env => env.session_id === sessionId))
      if (!page.has_more || page.last_id === null) break
      after = page.last_id
    }
    for (const env of attached) {
      await this.destroyEnvironment(env)
      await this.host.store.environments.delete(owner, env.id)
    }
  }

  /**
   * Remove an environment's backend. A record whose provider is not registered (for example a
   * removed one) has no backend to clean: log it and let the caller drop the record.
   */
  async destroyEnvironment(record: EnvironmentRecord): Promise<void> {
    this.host.terminals.closeEnvironment(record.id)
    this.host.hostTerminals.closeEnvironment(record.id)
    this.host.browserLive.closeEnvironment(record.id)
    browserPorts.releaseSandbox(record.provider_metadata['sandbox_id'] ?? '')
    forgetWorkspaceAlias(record.provider_metadata['sandbox_id'] ?? '')
    this.host.browserProbes.delete(record.provider_metadata['sandbox_id'] ?? '')
    const provider = this.host.sandboxes.get(record.provider)
    if (provider === undefined) {
      this.host.ctx.logger.warn(`agents-api: environment ${record.id} uses sandbox provider "${record.provider}", which is not registered; removing the record without cleaning a backend`)
      return
    }
    const sandboxId = record.provider_metadata['sandbox_id']
    // A coding run in the sandbox ends first, while its subprocess service still exists.
    if (sandboxId !== undefined) await stopSandboxRun(sandboxId)
    if (sandboxId !== undefined) await this.host.sandboxPresets?.evict(sandboxId)
    // One made elsewhere stays: it belongs to the Agentry or the page that made it.
    if (record.provider_metadata['made_elsewhere'] !== '1') await provider.destroy(record)
  }

  /** The wire form of an environment: the SDK `agent.environment`, with the resources of its template when it still exists. */
  async environmentJson(owner: OwnerId, record: EnvironmentRecord): Promise<SdkEnvironment> {
    const provider = this.host.sandboxes.get(record.provider) as Partial<AgentrySandboxProvider> | undefined
    const [template, sandbox] = await Promise.all([
      record.template_id === undefined ? undefined : this.templateFor(owner, record.template_id),
      typeof provider?.describe === 'function' ? provider.describe(record) : undefined,
    ])
    const out = toSdkEnvironment(record, template)
    // One from before services had ids is on the service that was there then.
    const service = record.provider !== 'sandbox' || record.provider_metadata['service_id'] !== undefined ? undefined : this.host.sandboxServices?.serviceOf(record.provider_metadata['sandbox_id'] ?? '')
    if (service !== undefined) out.provider_metadata = { ...out.provider_metadata, service_id: service }
    // No sandbox id: the background setup is still running (or the record is about to be settled), or the setup failed.
    if (record.provider === 'sandbox' && record.provider_metadata['sandbox_id'] === undefined && (record.status === 'pending' || record.status === 'failed')) {
      const name = sandboxName(record.provider_metadata)
      return { ...out, ...(name !== undefined ? { name } : {}), sandbox: record.status === 'pending' ? { state: 'provisioning', progress: { stage: 'starting', updated_at: Math.floor(Date.now() / 1000) } } : { state: 'failed' } }
    }
    const name = sandboxName(record.provider_metadata)
    return { ...out, ...(name !== undefined ? { name } : {}), ...(sandbox !== undefined ? { sandbox } : {}) }
  }

  /**
   * Creates an environment for `owner` (the create route and the agent's `sandbox_create`): the requested
   * provider, else the template's, else the default. `inline` is template config used when no template is named.
   * @returns the environment's wire form. Throws AgentsApiRequestError (400) for a bad request.
   */
  /**
   * Replace a template's `file_id` files by inline copies of the owner's uploaded bytes, so every provider
   * receives only inline files. The upload stays reusable (it is read, not claimed).
   * @param owner - environment owner.
   * @param config - template config.
   * @returns the config with inline files only.
   * @throws AgentsApiRequestError 400 `file_not_found` when an id is not one of the owner's files.
   */
  async inlineFileRefs<T extends EnvironmentTemplateConfig>(owner: OwnerId, config: T): Promise<T> {
    if (!config.files?.some(file => file.type === 'file_id')) return config
    const files: TemplateFileInput[] = []
    for (const file of config.files) {
      if (file.type !== 'file_id') {
        files.push(file)
        continue
      }
      let served: ServedFile | undefined
      for (const source of this.host.fileSources) {
        served = await source.open(owner, file.file_id)
        if (served !== undefined) break
      }
      if (served === undefined) throw new AgentsApiRequestError(`file "${file.path}": file not found: ${file.file_id}`, 400, 'file_not_found')
      const chunks: Buffer[] = []
      for await (const chunk of served.body()) chunks.push(Buffer.from(chunk))
      files.push({ type: 'inline', path: file.path, data: Buffer.concat(chunks).toString('base64') })
    }
    return { ...config, files }
  }

  /** The provider behind a record, or a 400 answer when it is not registered. */
  providerOr400(res: ServerResponse, record: EnvironmentRecord): SandboxProvider | undefined {
    const provider = this.host.sandboxes.get(record.provider)
    if (provider === undefined) badRequest(res, `sandbox provider "${record.provider}" is not available`)
    return provider
  }
}
