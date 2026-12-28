/** The flag on the content block that carries the coding note (see `notes.ts`); kept here so the item projector stays light. */
export const NOTE_FLAG = 'agentryNote'

/**
 * The flag on the block that says what the person did with an answer's files. Its own flag: an agent that answers a chat
 * (`dsh-cli-agents`) leaves `agentryNote` blocks out, and has to hear this one.
 */
export const HEARD_FLAG = 'agentryHeard'

/** @returns whether a logged content block is a note we added. */
export function isNoteBlock(block: unknown): boolean {
  if (typeof block !== 'object' || block === null) return false
  const flags = block as Record<string, unknown>
  return flags[NOTE_FLAG] === true || flags[HEARD_FLAG] === true
}
