/**
 * How a `secret_request` card was answered, for the saved record ("Saved to Vault", "For this chat"). The card's secrets
 * route notes the word under the action's id; the approval bridge takes it when the approval is answered. Words only.
 */
const words = new Map<string, string>()

/** Remember how the action `id` was answered. */
export function noteSecretOutcome(id: string, word: string): void {
  words.set(id, word)
  if (words.size > 500) words.delete(words.keys().next().value as string)
}

/** The noted word for `id`, once. */
export function takeSecretOutcome(id: string): string | undefined {
  const word = words.get(id)
  words.delete(id)
  return word
}

const given = new Map<string, 'vault' | 'chat'>()

/** The person gave a login through a `request_sign_in` card of `sessionId`: kept in the Vault or for this chat only. */
export function noteLoginGiven(sessionId: string, name: string, scope: 'vault' | 'chat'): void {
  given.set(`${sessionId}\0${name}`, scope)
}

/** Forget an earlier answer for this chat and name (a new card is about to be asked). */
export function noteLoginReset(sessionId: string, name: string): void {
  given.delete(`${sessionId}\0${name}`)
}

/** How the login was kept, once, or undefined when the person signed in themselves. */
export function takeLoginGiven(sessionId: string, name: string): 'vault' | 'chat' | undefined {
  const key = `${sessionId}\0${name}`
  const scope = given.get(key)
  given.delete(key)
  return scope
}
