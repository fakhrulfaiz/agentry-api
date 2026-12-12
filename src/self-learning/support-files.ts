/**
 * Support files of a learned skill: `references/<name>.md` and `templates/<name>`, text only. `scripts/`
 * and executable file types stay refused in both hosts, so a learned skill never carries code.
 */

import type { SupportFile } from './contract.ts'

export type { SupportFile } from './contract.ts'

export const SUPPORT_FILE_LIMITS = Object.freeze({ maxFiles: 20, maxBytes: 64 * 1024 })

const PATH = /^(references|templates)\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u
const EXECUTABLE = /\.(sh|bash|zsh|fish|py|js|mjs|cjs|ts|ps1|rb|pl|php|bat|cmd|exe|dll|so|jar)$/iu

/** Validate the model's `files` argument; the injection scan runs later over the whole proposal. */
export function checkSupportFiles(value: unknown): { ok: true; files: SupportFile[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: 'files must be a list of { path, content }' }
  if (value.length > SUPPORT_FILE_LIMITS.maxFiles) return { ok: false, error: `at most ${String(SUPPORT_FILE_LIMITS.maxFiles)} support files` }
  const seen = new Set<string>()
  const files: SupportFile[] = []
  for (const item of value) {
    const path = typeof (item as { path?: unknown } | null)?.path === 'string' ? (item as { path: string }).path : ''
    const content = typeof (item as { content?: unknown } | null)?.content === 'string' ? (item as { content: string }).content : undefined
    if (path.startsWith('scripts/')) return { ok: false, error: `"${path}": scripts/ is not allowed in a learned skill` }
    if (!PATH.test(path)) return { ok: false, error: `"${path}": a support file is references/<name>.md or templates/<name>` }
    if (path.startsWith('references/') && !path.endsWith('.md')) return { ok: false, error: `"${path}": references must be .md files` }
    if (EXECUTABLE.test(path)) return { ok: false, error: `"${path}": executable file types are not allowed` }
    if (content === undefined || content.trim() === '') return { ok: false, error: `"${path}": content must be non-empty text` }
    if (content.includes('\0')) return { ok: false, error: `"${path}": content must be text` }
    if (Buffer.byteLength(content, 'utf8') > SUPPORT_FILE_LIMITS.maxBytes) return { ok: false, error: `"${path}": larger than ${String(SUPPORT_FILE_LIMITS.maxBytes / 1024)} KB` }
    if (/\bscripts\/[A-Za-z0-9._/-]+/iu.test(content)) return { ok: false, error: `"${path}": must not reference scripts/ paths` }
    if (seen.has(path)) return { ok: false, error: `"${path}" appears twice` }
    seen.add(path)
    files.push({ path, content })
  }
  return { ok: true, files }
}
