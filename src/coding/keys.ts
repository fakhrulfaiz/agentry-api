/** API keys that a person gives an agent: stored encrypted as `{ env, value }`, in the place of a sign-in. */

/** A key an agent takes: the variable it reads, and whose key it is. */
export interface KeyName { env: string; label: string }

/** @returns the variable and the key in a stored credential; nothing when it is not one of the agent's. */
export function readKey(keys: readonly KeyName[], credential: string | undefined): { env: string; value: string } | undefined {
  try {
    const { env, value } = JSON.parse(credential ?? '') as { env?: unknown; value?: unknown }
    return typeof env === 'string' && typeof value === 'string' && keys.some(key => key.env === env) ? { env, value } : undefined
  } catch {
    return undefined
  }
}
