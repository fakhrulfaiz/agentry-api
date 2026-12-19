/**
 * The owner's git name and email for coding runs. Pure: checking what a person typed and turning it into the four
 * environment variables git reads. They win over a repository's own `user.name` and `user.email`, and no git config
 * is ever written.
 */

/** A git author: the same person signs as author and committer. */
export interface GitIdentity {
  name: string
  email: string
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/u

/** @returns the trimmed identity, or the reason it is not acceptable. */
export function checkGitIdentity(value: unknown): { ok: true; identity: GitIdentity } | { ok: false; reason: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, reason: 'git must be null or { name, email }' }
  const { name, email } = value as Record<string, unknown>
  if (typeof name !== 'string' || typeof email !== 'string') return { ok: false, reason: 'git needs both a name and an email' }
  const cleanName = name.trim()
  const cleanEmail = email.trim()
  if (cleanName === '' || cleanName.length > 100 || CONTROL.test(cleanName) || /[<>]/u.test(cleanName)) {
    return { ok: false, reason: 'git.name must be 1 to 100 characters, with no control characters, < or >' }
  }
  if (cleanEmail.length > 254 || CONTROL.test(cleanEmail) || !EMAIL.test(cleanEmail)) {
    return { ok: false, reason: 'git.email must be a plain email address of at most 254 characters' }
  }
  return { ok: true, identity: { name: cleanName, email: cleanEmail } }
}

/** @returns the variables that make git sign as `identity`; none without one. */
export function gitEnv(identity: GitIdentity | null | undefined): Record<string, string> {
  if (identity == null) return {}
  return { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email }
}
