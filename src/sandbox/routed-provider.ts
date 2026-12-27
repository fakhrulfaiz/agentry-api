/**
 * The `sandbox` provider over every connected service: a new sandbox is made on the service asked for (or the default
 * one), and every later call goes to the service that sandbox is on, with that service's own key.
 */

import { SandboxApiError, type SandboxApi } from '@agentry/sandbox/client'
import type { EnvironmentRecord } from '../environment-types.ts'
import type { CreateEnvironmentInput } from '../environment/provider.ts'
import { createAgentrySandboxProvider, type AgentrySandboxProvider } from './agentry-sandbox-provider.ts'
import type { SandboxServices } from './services.ts'

/** The answers of the services that gave one; the first problem when none did. */
async function fromAll<T>(asked: Array<Promise<T>>): Promise<T[]> {
  const settled = await Promise.allSettled(asked)
  const good = settled.flatMap(one => (one.status === 'fulfilled' ? [one.value] : []))
  if (good.length === 0 && settled.length > 0) throw (settled[0] as PromiseRejectedResult).reason
  return good
}

export function createRoutedSandboxProvider(services: SandboxServices): AgentrySandboxProvider {
  const snapshots = new Map<string, string>()
  const of = (record: EnvironmentRecord): AgentrySandboxProvider => {
    const sandboxId = record.provider_metadata['sandbox_id']
    return services.provider(record.provider_metadata['service_id'] ?? (sandboxId === undefined ? services.defaultId() ?? undefined : services.serviceOf(sandboxId)))
  }
  /** Where a new sandbox goes: a snapshot starts only on the service that has it. */
  const forCreate = async (owner: string, input: CreateEnvironmentInput): Promise<string> => {
    if (input.snapshot_id !== undefined) {
      await withSnapshot(owner, input.snapshot_id)
      const held = snapshots.get(input.snapshot_id)
      if (input.service_id !== undefined && held !== input.service_id) throw new Error('That snapshot is on another sandbox service')
      return held!
    }
    const id = input.service_id ?? services.forNew(owner)
    services.provider(id, owner)
    return id!
  }
  const holding = (sandboxId: string): AgentrySandboxProvider => services.provider(services.serviceOf(sandboxId))
  /** The service with this snapshot; asked once, then known. */
  const withSnapshot = async (owner: string, id: string): Promise<AgentrySandboxProvider> => {
    const known = snapshots.get(id)
    if (known !== undefined) return services.provider(known)
    let away: unknown
    let missing: unknown
    for (const [serviceId, provider] of services.providers(owner)) {
      try {
        await provider.api(owner).getSnapshot(id)
        snapshots.set(id, serviceId)
        return provider
      } catch (error: unknown) {
        if (error instanceof SandboxApiError && error.status === 404) missing ??= error
        else away ??= error
      }
    }
    throw away ?? missing ?? services.notConnected(undefined)
  }

  const api = (owner: string): SandboxApi => {
    const on = (sandboxId: string): SandboxApi => holding(sandboxId).api(owner)
    const main = (): SandboxApi => services.provider(services.forNew(owner)).api(owner)
    const each = (): Array<[string, SandboxApi]> => services.providers(owner).map(([id, provider]) => [id, provider.api(owner)])
    return {
      limits: () => main().limits(),
      backends: async () => (await fromAll(each().map(([, one]) => one.backends()))).flat(),
      list: async () => (await fromAll(each().map(async ([id, one]) => {
        const found = await one.list()
        for (const sandbox of found) services.remember(sandbox.id, id)
        return found
      }))).flat(),
      get: async id => on(id).get(id),
      create: async (body) => {
        const id = services.forNew(owner)
        const made = await services.provider(id).api(owner).create(body)
        services.remember(made.id, id!)
        return made
      },
      start: async id => on(id).start(id),
      stop: async id => on(id).stop(id),
      keepRunning: async (id, value) => on(id).keepRunning(id, value),
      check: async id => on(id).check(id),
      reset: async (id, opts) => on(id).reset(id, opts),
      remove: async id => on(id).remove(id),
      snapshot: async (id, body) => {
        const made = await on(id).snapshot(id, body)
        snapshots.set(made.id, services.serviceOf(id)!)
        return made
      },
      listSnapshots: async (opts) => {
        if (opts?.sandbox !== undefined) return on(opts.sandbox).listSnapshots(opts)
        return (await fromAll(each().map(async ([id, one]) => {
          const found = await one.listSnapshots(opts)
          for (const snapshot of found) snapshots.set(snapshot.id, id)
          return found.map(snapshot => ({ ...snapshot, service_id: id }))
        }))).flat()
      },
      getSnapshot: async id => (await withSnapshot(owner, id)).api(owner).getSnapshot(id),
      deleteSnapshot: async (id) => {
        await (await withSnapshot(owner, id)).api(owner).deleteSnapshot(id)
        snapshots.delete(id)
      },
      restore: async (id, snapshotId) => on(id).restore(id, snapshotId),
      networkLog: async (id, opts) => on(id).networkLog(id, opts),
      desktopBrowser: async (id, choice) => on(id).desktopBrowser(id, choice),
      prepareBrain: async (id, brain) => on(id).prepareBrain(id, brain),
      computers: async () => (await fromAll(each().map(([, one]) => one.computers()))).flat(),
      computerApps: async computer => main().computerApps(computer),
      openApp: async (computer, app) => main().openApp(computer, app),
      act: async (computer, window, action) => main().act(computer, window, action),
      envd: id => on(id).envd(id),
    }
  }

  // What does not depend on a service (capabilities, the shape) comes from any provider; this one is never called.
  const shape = createAgentrySandboxProvider({ url: 'http://127.0.0.1:1', key: '', workspacesRoot: '' })
  return {
    kind: 'sandbox',
    capabilities: shape.capabilities,
    api,

    async availability() {
      const answers = await Promise.all(services.providers().map(async ([id, provider]) => ({ id, answer: await provider.availability() })))
      const places = answers.flatMap(({ id, answer }) => answer.places.map(place => ({ ...place, service_id: id })))
      const main = answers.find(({ id }) => id === services.defaultId()) ?? answers[0]
      const up = main?.answer.available === true ? main : answers.find(({ answer }) => answer.available)
      if (up !== undefined) return { ...up.answer, places } as Awaited<ReturnType<AgentrySandboxProvider['availability']>>
      return { available: false, reason: main !== undefined && 'reason' in main.answer ? main.answer.reason : 'No sandbox service is connected', places }
    },

    async create(owner, environmentId, input) {
      let id: string
      try {
        id = await forCreate(owner, input)
      } catch (error: unknown) {
        return { status: 'failed', workspacePath: '', error: (error as Error).message }
      }
      const made = await services.provider(id).create(owner, environmentId, input)
      const sandboxId = made.handle?.['sandbox_id']
      if (sandboxId === undefined) return made.error?.startsWith('Agentry Sandbox is not reachable') === true ? { ...made, error: `${services.get(id)!.name} is not reachable` } : made
      services.remember(sandboxId, id)
      return { ...made, handle: { ...made.handle, service_id: id } }
    },

    async adopt(owner, environmentId, input, since) {
      const id = await forCreate(owner, input)
      const made = await services.provider(id).adopt(owner, environmentId, input, since)
      const sandboxId = made?.handle?.['sandbox_id']
      if (made === undefined || sandboxId === undefined) return made
      services.remember(sandboxId, id)
      return { ...made, handle: { ...made.handle, service_id: id } }
    },

    /** One service that is away leaves the others' sandboxes in; its own are then missing, which reads as "unreachable". */
    async overview(owner) {
      const seen = (await Promise.all(services.providers(owner).map(async ([id, provider]) => {
        const one = await provider.overview(owner)
        for (const sandboxId of one?.sandboxes.keys() ?? []) services.remember(sandboxId, id)
        return one
      }))).filter(one => one !== undefined)
      if (seen.length === 0) return undefined
      // Two services can use the same name for a place: it counts as up when it is up on either.
      const places = new Map<string, boolean>()
      for (const one of seen) for (const [place, up] of one.places) places.set(place, up || places.get(place) === true)
      return { sandboxes: new Map(seen.flatMap(one => [...one.sandboxes])), places }
    },

    async describe(record) {
      let provider: AgentrySandboxProvider
      try {
        provider = of(record)
      } catch {
        return { state: 'unknown', ...(record.provider_metadata['image'] ? { image: record.provider_metadata['image'] } : {}) }
      }
      return provider.describe(record)
    },
    async status(record) {
      try {
        return await of(record).status(record)
      } catch {
        return record.status
      }
    },

    async downloadSnapshot(owner, id, signal) { return (await withSnapshot(owner, id)).downloadSnapshot(owner, id, signal) },
    async importSnapshot(owner, body, opts) {
      const id = opts.service_id ?? services.forNew(owner)
      const made = await services.provider(id, owner).importSnapshot(owner, body, opts)
      snapshots.set(made.id, id!)
      return made
    },
    async networkLog(owner, sandboxId, query) { return holding(sandboxId).networkLog(owner, sandboxId, query) },
    async setNetwork(owner, sandboxId, body) { return holding(sandboxId).setNetwork(owner, sandboxId, body) },
    portTarget: (owner, sandboxId, port, target) => holding(sandboxId).portTarget(owner, sandboxId, port, target),
    async proxyPort(owner, sandboxId, port, target, init) { return holding(sandboxId).proxyPort(owner, sandboxId, port, target, init) },

    async destroy(record) { await of(record).destroy(record) },
    async listFiles(record) { return of(record).listFiles(record) },
    async listEntries(record) { return of(record).listEntries(record) },
    watch: (record, signal) => of(record).watch(record, signal),
    async fileSize(record, path) { return of(record).fileSize(record, path) },
    async fileStat(record, path) { return of(record).fileStat(record, path) },
    async exists(record, path) { return of(record).exists(record, path) },
    async remove(record, path) { await of(record).remove(record, path) },
    // The folder is in the record: no service is asked.
    absolute: (record, path) => shape.absolute(record, path),
    workspaceDir: record => shape.workspaceDir(record),
    async exec(record, script, opts) { return of(record).exec(record, script, opts) },
    async readFile(record, path) { return of(record).readFile(record, path) },
    async writeFile(record, path, content) { await of(record).writeFile(record, path, content) },
  }
}
