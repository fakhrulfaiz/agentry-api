/**
 * The owner's coding settings: which tool coding work goes to ("Use for coding") and each tool's default model. They
 * live in the `meta` of one owner secret row (`coding-settings`) whose value is a placeholder, so they need no table;
 * the sign-in credentials are separate rows (`codingSecret`).
 */
import type { OwnerId } from '../auth/authenticator.ts'
import type { OwnerSecrets } from '../secrets/owner-secrets.ts'
import { checkGitIdentity, type GitIdentity } from './git-identity.ts'
import { CODING_TOOL_IDS, type CodingToolId, type PlanWindow } from './adapter.ts'
import type { OutsideDefault } from '../self-contained.ts'
import { mergeWindows, plain, readStoredWindow, settleWindows, type StoredWindow } from './usage.ts'

const ROW = 'coding-settings'
const PLACEHOLDER = '-'

/** A model name the CLIs accept as `--model`: no spaces, no leading dash. */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,99}$/u

export interface CodingPrefs {
  /** The owner's own choice; it may be signed out now (see {@link effectivePreferred}). */
  preferred: CodingToolId | null
  models: Partial<Record<CodingToolId, string>>
  /** The plan windows each tool last reported, with when each was seen. They change only when a run ends. */
  plan: Partial<Record<CodingToolId, StoredWindow[]>>
  /** The name and email coding runs commit as; `null` leaves git's own. */
  git: GitIdentity | null
  /** Where a new chat or bot thinks unless it chose otherwise: a coding agent, an outside agent (a null model is the agent's own), or `null` for Agentry's own loop. */
  default_brain: DefaultBrain | null
  /** Runs may start in a sandbox that holds Vault secrets, which they can then read (they run as the same user). Off unless the owner turns it on. */
  with_secrets: boolean
}

/** The owner's default: a coding agent used as a brain (`tool`), or an outside agent (`runs_on`). */
export type DefaultBrain = ToolBrain | OutsideDefault

export interface ToolBrain {
  tool: string
  model?: string | null
}

/** The default as a brain, when it is a coding agent. */
export const toolBrain = (brain: DefaultBrain | null | undefined): ToolBrain | undefined => brain != null && 'tool' in brain ? brain : undefined

/** The default as an outside agent, when it is one. */
export const outsideDefault = (brain: DefaultBrain | null | undefined): OutsideDefault | undefined => brain != null && 'runs_on' in brain ? brain : undefined

/** @returns the brain stored in a settings row, or `null` when absent or malformed. */
export function readDefaultBrain(value: unknown): DefaultBrain | null {
  if (typeof value !== 'object' || value === null) return null
  const { tool, model, runs_on: runsOn } = value as { tool?: unknown; model?: unknown; runs_on?: unknown }
  if (runsOn !== undefined) return tool === undefined && typeof runsOn === 'string' && runsOn !== '' && runsOn.length <= 200 ? { runs_on: runsOn, model: typeof model === 'string' && model !== '' ? model : null } : null
  if (typeof tool !== 'string' || tool.trim() === '' || tool.length > 80) return null
  return typeof model === 'string' && MODEL_NAME.test(model) ? { tool, model } : { tool }
}

/**
 * @param prefs - the owner's settings.
 * @param tool - a coding tool.
 * @param now - epoch seconds; a window that has reset by then is returned without a share used.
 * @returns the tool's plan windows for the API, and when the latest was seen (`null` with none).
 */
export function planOf(prefs: CodingPrefs, tool: CodingToolId, now: number = Math.floor(Date.now() / 1000)): { plan: PlanWindow[]; plan_seen_at: number | null } {
  const stored = prefs.plan[tool] ?? []
  return { plan: settleWindows(stored.map(plain), now), plan_seen_at: stored.length === 0 ? null : Math.max(...stored.map(window => window.seen_at)) }
}

/**
 * @param chosen - the owner's stored choice.
 * @param signedIn - the tools the owner is signed in to, in the deployment's order.
 * @returns the chosen tool while it is signed in, else the first signed-in tool, else `undefined`.
 */
export function effectivePreferred(chosen: CodingToolId | null, signedIn: readonly CodingToolId[]): CodingToolId | undefined {
  return chosen !== null && signedIn.includes(chosen) ? chosen : signedIn[0]
}

/** Reads and writes the settings row. Writes run one at a time, so two runs ending together lose nothing. */
export class CodingSettings {
  #tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly secrets: OwnerSecrets) {}

  async read(owner: OwnerId): Promise<CodingPrefs> {
    const row = (await this.secrets.list(owner, ROW)).find(candidate => candidate.name === ROW)
    const meta = row?.meta ?? {}
    const preferred = (CODING_TOOL_IDS as readonly unknown[]).includes(meta['preferred']) ? meta['preferred'] as CodingToolId : null
    const models: CodingPrefs['models'] = {}
    const stored = typeof meta['models'] === 'object' && meta['models'] !== null ? meta['models'] as Record<string, unknown> : {}
    for (const tool of CODING_TOOL_IDS) {
      const value = stored[tool]
      if (typeof value === 'string' && MODEL_NAME.test(value)) models[tool] = value
    }
    const plan: CodingPrefs['plan'] = {}
    const keptPlan = typeof meta['plan'] === 'object' && meta['plan'] !== null ? meta['plan'] as Record<string, unknown> : {}
    for (const tool of CODING_TOOL_IDS) {
      const list = keptPlan[tool]
      const windows = Array.isArray(list) ? list.flatMap((value) => { const window = readStoredWindow(value); return window === undefined ? [] : [window] }) : []
      if (windows.length > 0) plan[tool] = windows
    }
    const checked = meta['git'] === undefined || meta['git'] === null ? undefined : checkGitIdentity(meta['git'])
    return { preferred, models, plan, git: checked?.ok === true ? checked.identity : null, default_brain: readDefaultBrain(meta['default_brain']), with_secrets: meta['with_secrets'] === true }
  }

  /** Run `change` after every earlier change has finished. */
  #serial<T>(change: () => Promise<T>): Promise<T> {
    const done = this.#tail.then(change, change)
    this.#tail = done.catch(() => undefined)
    return done
  }

  async #save(owner: OwnerId, next: CodingPrefs): Promise<void> {
    const meta = { preferred: next.preferred, models: next.models, plan: next.plan, git: next.git, default_brain: next.default_brain, with_secrets: next.with_secrets }
    if (!await this.secrets.setMeta(owner, ROW, meta)) await this.secrets.set(owner, ROW, PLACEHOLDER, meta)
  }

  /**
   * Change one setting; the others stay.
   * @throws SecretsDisabledError without `secrets.key`.
   */
  write(owner: OwnerId, change: { preferred?: CodingToolId | null; model?: { tool: CodingToolId; model: string | null }; git?: GitIdentity | null; default_brain?: DefaultBrain | null; with_secrets?: boolean }): Promise<CodingPrefs> {
    return this.#serial(async () => {
      const current = await this.read(owner)
      const next: CodingPrefs = { ...current, preferred: change.preferred === undefined ? current.preferred : change.preferred, models: { ...current.models }, git: change.git === undefined ? current.git : change.git, default_brain: change.default_brain === undefined ? current.default_brain : change.default_brain, with_secrets: change.with_secrets ?? current.with_secrets }
      if (change.model !== undefined) {
        if (change.model.model === null) delete next.models[change.model.tool]
        else next.models[change.model.tool] = change.model.model
      }
      await this.#save(owner, next)
      return next
    })
  }

  /**
   * Keep the plan windows a run reported. A window replaces an earlier sighting of the same kind unless that one is newer
   * (two runs may end out of order); other windows, other tools, models and the preferred tool stay.
   * @param seenAt - epoch seconds when the run ended.
   * @throws SecretsDisabledError without `secrets.key`.
   */
  recordPlan(owner: OwnerId, tool: CodingToolId, windows: readonly PlanWindow[], seenAt: number): Promise<void> {
    if (windows.length === 0) return Promise.resolve()
    return this.#serial(async () => {
      const current = await this.read(owner)
      await this.#save(owner, { ...current, plan: { ...current.plan, [tool]: mergeWindows(current.plan[tool] ?? [], windows, seenAt) } })
    })
  }

  /** Forget a tool's plan windows (its sign-in went away, so they describe another account). */
  clearPlan(owner: OwnerId, tool: CodingToolId): Promise<void> {
    return this.#serial(async () => {
      const current = await this.read(owner)
      if (current.plan[tool] === undefined) return
      const plan = { ...current.plan }
      delete plan[tool]
      await this.#save(owner, { ...current, plan })
    })
  }
}
