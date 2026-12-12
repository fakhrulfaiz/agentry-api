/**
 * How many coding runs a model may start in one chat before a person writes again. Without it, a bot woken by a result
 * may delegate again and again (each follow-up turn has its own time limit; nothing else bounds the chain). A message of
 * a person, a Kanban start and a scheduled delivery start the count over. Runs the user starts directly are not counted.
 */
export const MODEL_RUN_LIMIT = 10

export class RunBudget {
  readonly #counts = new Map<string, number>()

  /** @returns whether the chat may start another run now. */
  canStart(chatId: string): boolean { return (this.#counts.get(chatId) ?? 0) < MODEL_RUN_LIMIT }

  /** A run the model started in this chat. */
  started(chatId: string): void { this.#counts.set(chatId, (this.#counts.get(chatId) ?? 0) + 1) }

  /** A person (or a card, or a schedule) wrote to the chat. */
  reset(chatId: string): void { this.#counts.delete(chatId) }
}
