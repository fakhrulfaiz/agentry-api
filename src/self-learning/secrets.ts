/**
 * Keys and passwords in text: nothing that holds one is saved by learning, and the model that reviews a chat gets them
 * covered. DSH's scanner knows keys by their published formats; the labels here ("password: ...") catch the rest.
 */
import { CredentialScanner } from '@deepseek-ai/dsh-util-text-secrets'

/** What the agent hears, so that it can write the same thing again without the key. */
export const SECRET_REFUSED = 'nothing was saved: the text holds a key or a password. Write it again without the value; say where to find it instead.'

const COVERED = '[REDACTED_CREDENTIAL]'

const REDACTIONS: readonly [RegExp, string][] = [
  [/\bsk-[A-Za-z0-9_-]{6,}/gu, COVERED],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/giu, `Bearer ${COVERED}`],
  [/\b(AGENTRY_[A-Z0-9_]*(?:KEY|SECRET|TOKEN)\b)\s*[:=]?\s*["']?[^\s"',;]+/giu, `$1=${COVERED}`],
  [/\b(api[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?[^\s"',;]{4,}/giu, `$1=${COVERED}`],
]

const LABELLED = /\b(?:(?:password|passwd|passphrase|pwd|api[ _-]?key|access[ _-]?token)["'`*]*\s*(?:[:=]|\bis\b)|(?:secret(?:[ _-]?key)?|(?:auth[ _-]?)?token)["'`*]*\s*[:=]|bearer\b)\s*["'`*]*([^\s"'`,;]{6,})/giu
/** `<password>`, `$TOKEN`, `API_KEY`, `your-key`, `****`: a place for a value, not a value. */
const PLACEHOLDER = /^[<$[{(%]|^process\.|^[A-Z]+(?:_[A-Z0-9]+)+$|^your\b|\*{3}|x{4}|X{4}|\.{3}/u

/** Every text inside a value, a few levels deep. */
export function textLeaves(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return [value]
  if (depth > 4 || value === null || typeof value !== 'object') return []
  return Object.values(value).flatMap(item => textLeaves(item, depth + 1))
}

/** Whether a text in `value` holds a key or a password. */
export function holdsSecret(value: unknown): boolean {
  const scanner = new CredentialScanner()
  return textLeaves(value).some((text) => {
    if (scanner.find(text, 0)) return true
    for (const [, found = ''] of text.matchAll(LABELLED)) {
      if (!PLACEHOLDER.test(found) && /\d/u.test(found) && /\p{L}/u.test(found)) return true
    }
    return false
  })
}

/** Cover the keys and passwords in one piece of a chat. */
export function redactSecrets(text: string): string {
  const scanner = new CredentialScanner()
  let covered = ''
  let from = 0
  while (scanner.find(text, from)) {
    covered += text.slice(from, scanner.start) + COVERED
    from = scanner.end
  }
  covered += text.slice(from)
  for (const [pattern, replacement] of REDACTIONS) covered = covered.replace(pattern, replacement)
  return covered
}
