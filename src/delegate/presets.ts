/**
 * Per-target agent presets for delegated children. One registration serves
 * every child of `(owner, agentId, sandboxId?)`: the preset's plugin row
 * mounts the saved agent's own setup into an isolated child scope. Presets are
 * reference-counted, kept a short grace period after the last child, and
 * evicted at once when the saved target is updated or deleted.
 */
import { sandboxPresetRows, type PresetRegistryLike, type PresetRow } from '../sandbox/presets.ts'

export type { PresetRow }

/** The runtime plugin loaded by a delegated child's preset. */
export const DELEGATE_RUNTIME_ROW = '@agentry/api/delegate-runtime'

/** The preset row of DSH's schedule tools (`cordis.patch.yml`). */
const SCHEDULE_TOOLS_ROW = 'tool-schedule'

/** @returns `rows` without the row `id`, also inside `cordis:group` rows. */
export function withoutRow(rows: readonly PresetRow[], id: string): PresetRow[] {
  return rows.flatMap((row) => {
    if (row['id'] === id) return []
    if (row['name'] === 'cordis:group' && Array.isArray(row['config'])) return [{ ...row, config: withoutRow(row['config'] as PresetRow[], id) }]
    return [row]
  })
}

/** @returns the preset id for one target in one execution world. */
export function delegatePresetId(owner: string, agentId: string, sandboxId?: string): string {
  const world = sandboxId === undefined ? 'local' : encodeURIComponent(sandboxId)
  return `agentry-delegate-${encodeURIComponent(owner)}-${encodeURIComponent(agentId)}-${world}`
}

/** Sandbox identity a child inherits from the delegating session. */
export interface DelegateSandbox {
  owner: string
  sandboxId: string
  workspace: string
  /** Optional environment record id, so the child knows which sandbox is its own. */
  environmentId?: string | undefined
}

export interface DelegatePresetsOptions {
  presets: () => PresetRegistryLike | undefined
  rows: () => readonly PresetRow[]
  graceMs?: number
}

export interface DelegatePresetLease extends AsyncDisposable {
  presetId: string
}

interface Entry {
  agentId: string
  refs: number
  ready: Promise<() => Promise<void>>
  timer?: NodeJS.Timeout
}

/**
 * Build a preset registry for saved-agent delegation.
 * @param opts - Host preset registry, base preset rows and optional grace period.
 */
export function createDelegatePresets(opts: DelegatePresetsOptions) {
  const entries = new Map<string, Entry>()
  const grace = opts.graceMs ?? 5 * 60_000

  async function drop(presetId: string, entry: Entry): Promise<void> {
    if (entries.get(presetId) === entry) entries.delete(presetId)
    if (entry.timer) clearTimeout(entry.timer)
    const unregister = await entry.ready.catch(() => undefined)
    await unregister?.()
  }

  async function evict(presetId: string): Promise<void> {
    const entry = entries.get(presetId)
    if (entry) await drop(presetId, entry)
  }

  return {
    /** Holds a target's preset registered until every child using it is done. */
    async acquire(owner: string, agentId: string, sandbox?: DelegateSandbox): Promise<DelegatePresetLease> {
      const presetId = delegatePresetId(owner, agentId, sandbox?.sandboxId)
      let entry = entries.get(presetId)
      if (!entry) {
        const registry = opts.presets()
        if (!registry) throw new Error('this deployment has no agent preset registry, so delegation cannot start')
        const runtime: PresetRow = {
          id: 'agentry-delegate-runtime',
          name: DELEGATE_RUNTIME_ROW,
          config: {
            owner,
            agentId,
            ...(sandbox === undefined ? {} : { sandbox }),
          },
        }
        // DSH's own schedule tools see every user's tasks and would clash with the owner-scoped copies the
        // runtime registers in this same scope, so the child preset leaves that row out.
        const base = withoutRow(opts.rows(), SCHEDULE_TOOLS_ROW)
        const plugins = sandbox === undefined
          ? [...base, runtime]
          : sandboxPresetRows(base, sandbox).map((row) =>
            row['name'] === 'cordis:group' && Array.isArray(row['config'])
              ? { ...row, config: [...row['config'] as PresetRow[], runtime] }
              : row,
          )
        const created: Entry = {
          agentId,
          refs: 0,
          ready: registry.register({
            id: presetId,
            name: 'Agentry (delegated agent)',
            order: 1000,
            plugins,
          }),
        }
        entries.set(presetId, created)
        created.ready.catch(() => { if (entries.get(presetId) === created) entries.delete(presetId) })
        entry = created
      }
      const held = entry
      held.refs += 1
      if (held.timer) { clearTimeout(held.timer); delete held.timer }
      try {
        await held.ready
      } catch (error) {
        held.refs -= 1
        throw error
      }
      let released = false
      return {
        presetId,
        async [Symbol.asyncDispose]() {
          if (released) return
          released = true
          held.refs -= 1
          if (held.refs > 0 || entries.get(presetId) !== held) return
          held.timer = setTimeout(() => { void evict(presetId) }, grace)
          held.timer.unref()
        },
      }
    },

    /** Unregisters every preset of a target now (its saved config changed). */
    async evictAgent(agentId: string): Promise<void> {
      await Promise.all([...entries].filter(([, entry]) => entry.agentId === agentId).map(([id, entry]) => drop(id, entry)))
    },

    /** Registered preset ids (tests and diagnostics). */
    registered: () => [...entries.keys()],

    async dispose(): Promise<void> {
      await Promise.all([...entries].map(([id, entry]) => drop(id, entry)))
    },
  }
}

export type DelegatePresets = ReturnType<typeof createDelegatePresets>
