/**
 * A short text that changes whenever something a live chat mounted about coding tools changes: which tools the owner is
 * signed in to, the tool "Use for coding" names, and each tool's default model. A live chat that mounted another text
 * is refreshed at its next message when it has no turn and no open work (src/gateway/sessions.ts).
 */
import type { CodingToolId } from './adapter.ts'

export function codingRevision(parts: { signedIn: readonly CodingToolId[]; preferred: CodingToolId | undefined; models: Partial<Record<CodingToolId, string | undefined>> }): string {
  const signed = [...parts.signedIn].sort()
  return JSON.stringify([signed, parts.preferred ?? null, signed.map(tool => parts.models[tool] ?? null)])
}
