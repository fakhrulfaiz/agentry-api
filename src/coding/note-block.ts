/** The flag on the content block that carries the coding note (see `notes.ts`); kept here so the item projector stays light. */
export const NOTE_FLAG = 'agentryNote'

/** @returns whether a logged content block is the note we added. */
export function isNoteBlock(block: unknown): boolean {
  return typeof block === 'object' && block !== null && (block as Record<string, unknown>)[NOTE_FLAG] === true
}
