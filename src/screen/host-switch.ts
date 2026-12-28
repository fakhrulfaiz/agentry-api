/**
 * DSH's computer use is on for the whole host (its built-in `enabled` setting, entry `ui-cua`). Agentry keeps it off
 * while no agent or bot has "This computer's screen" on, and turns it on when one does, so an unused screen costs no
 * tool or prompt text in any chat. Checked at startup and whenever an agent or bot is created, updated or deleted.
 * The change goes through `ctx.settings.update`, as DSH's own Plugins switch does.
 *
 * The real mouse and keyboard are off until the person turns them on. DSH 0.4 offers them when nothing is saved, and an
 * entry saved by an older version replaces the one of our patch, so that choice is saved here when it is missing.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from '../auth/authenticator.ts'
import type { Store, OwnedCollection } from '../store/store.ts'
import type { OAIAgent } from '../types.ts'

const ENTRY = 'ui-cua'

interface ConfigEditor { entries(): readonly { options: { id: string; config?: Record<string, unknown> | null } }[] }
interface SettingsService { update(ns: string, patch: object): Promise<void> }

/** @returns whether any saved agent or bot of `owners` has the screen switch on. */
export async function anyScreenOn(store: Pick<Store, 'agents'>, owners: readonly OwnerId[]): Promise<boolean> {
  for (const owner of owners) {
    let after: string | undefined
    for (;;) {
      const page = await store.agents.list(owner, { limit: 100, ...(after === undefined ? {} : { after }) })
      if (page.data.some(agent => agent.screen === true)) return true
      if (!page.has_more || page.last_id === null) break
      after = page.last_id
    }
  }
  return false
}

export class HostComputerUse {
  #ctx: Context | undefined
  #store: Pick<Store, 'agents'> | undefined
  #owners: readonly OwnerId[] = []
  #applied: boolean | undefined
  #running: Promise<void> = Promise.resolve()
  #broken = false

  /** Start watching: the store to read agents from, and the owners whose agents count. */
  attach(ctx: Context, store: Pick<Store, 'agents'>, owners: readonly OwnerId[]): () => void {
    this.#ctx = ctx
    this.#store = store
    this.#owners = owners
    this.#applied = undefined
    this.#broken = false
    this.changed()
    return () => { this.#ctx = undefined; this.#store = undefined }
  }

  /** An agent or bot was created, updated or deleted. Runs one check at a time. */
  changed(): void {
    this.#running = this.#running.then(() => this.#sync()).catch(() => undefined)
  }

  /** Resolves when the checks asked for so far are done (tests). */
  settled(): Promise<void> { return this.#running }

  async #sync(): Promise<void> {
    const ctx = this.#ctx
    const store = this.#store
    if (ctx === undefined || store === undefined || this.#broken) return
    // `ctx.settings` throws when the service is absent; `get` answers undefined.
    const host = ctx as unknown as { get?: (name: string) => unknown }
    const settings = host.get?.('settings') as SettingsService | undefined
    if (settings === undefined) return
    const wanted = await anyScreenOn(store, this.#owners)
    if (wanted === this.#applied) return
    try {
      const saved = (host.get?.('configEditor') as ConfigEditor | undefined)?.entries().find(entry => entry.options.id === ENTRY)?.options.config
      await settings.update(ENTRY, { enabled: wanted, ...(saved?.['blockSystemInput'] === undefined ? { blockSystemInput: true } : {}) })
      this.#applied = wanted
    } catch (error: unknown) {
      // No computer use in this host (server edition, or a profile without it): nothing to switch.
      this.#broken = true
      ctx.logger.debug(`agents-api: computer use is not switchable here: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** The one switch of this API process. */
export const hostComputerUse = new HostComputerUse()

/** @returns `agents` that tell `hostComputerUse` after each change. */
export function watchAgents(agents: OwnedCollection<OAIAgent>, onChange: () => void = () => hostComputerUse.changed()): OwnedCollection<OAIAgent> {
  const after = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    const result = await fn(...args)
    onChange()
    return result
  }
  return { ...agents, create: after(agents.create.bind(agents)), update: after(agents.update.bind(agents)), delete: after(agents.delete.bind(agents)) }
}
