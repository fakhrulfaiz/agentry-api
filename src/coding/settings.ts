/**
 * The owner's coding settings: which tool coding work goes to ("Use for coding") and each tool's default model. They
 * live in the `meta` of one owner secret row (`coding-settings`) whose value is a placeholder, so they need no table;
 * the sign-in credentials are separate rows (`codingSecret`).
 */
import type { OwnerId } from '../auth/authenticator.ts'
import type { OwnerSecrets } from '../secrets/owner-secrets.ts'
import { CODING_TOOL_IDS, type CodingToolId } from './adapter.ts'

const ROW = 'coding-settings'
const PLACEHOLDER = '-'

/** A model name the CLIs accept as `--model`: no spaces, no leading dash. */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,99}$/u

export interface CodingPrefs {
  /** The owner's own choice; it may be signed out now (see {@link effectivePreferred}). */
  preferred: CodingToolId | null
  models: Partial<Record<CodingToolId, string>>
}

/**
 * @param chosen - the owner's stored choice.
 * @param signedIn - the tools the owner is signed in to, in the deployment's order.
 * @returns the chosen tool while it is signed in, else the first signed-in tool, else `undefined`.
 */
export function effectivePreferred(chosen: CodingToolId | null, signedIn: readonly CodingToolId[]): CodingToolId | undefined {
  return chosen !== null && signedIn.includes(chosen) ? chosen : signedIn[0]
}

/** Reads and writes the settings row. */
export class CodingSettings {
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
    return { preferred, models }
  }

  /**
   * Change one setting; the others stay.
   * @throws SecretsDisabledError without `secrets.key`.
   */
  async write(owner: OwnerId, change: { preferred?: CodingToolId | null; model?: { tool: CodingToolId; model: string | null } }): Promise<CodingPrefs> {
    const current = await this.read(owner)
    const next: CodingPrefs = { preferred: change.preferred === undefined ? current.preferred : change.preferred, models: { ...current.models } }
    if (change.model !== undefined) {
      if (change.model.model === null) delete next.models[change.model.tool]
      else next.models[change.model.tool] = change.model.model
    }
    const meta = { preferred: next.preferred, models: next.models }
    if (!await this.secrets.setMeta(owner, ROW, meta)) await this.secrets.set(owner, ROW, PLACEHOLDER, meta)
    return next
  }
}
