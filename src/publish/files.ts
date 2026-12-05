/** Which workspace files `publish_site` uploads: the skip rules and the limits. */

/** One file of the folder: path relative to it, and its size. */
export interface FolderFile {
  path: string
  size: number
}

export const MAX_FILE_BYTES = 25 * 1024 * 1024
export const MAX_FILES = 2000
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024

/** Thrown for a folder that cannot be published; the message is what the model reads. */
export class PublishError extends Error {}

/** Why a path is left out, or `undefined` when it goes up. */
export function skipReason(path: string, size: number): string | undefined {
  const parts = path.split('/')
  const name = parts.at(-1) ?? ''
  if (parts.some(part => part === '.git')) return '.git folder'
  if (parts.some(part => part === 'node_modules')) return 'node_modules folder'
  if (parts.some(part => part.startsWith('.agentry'))) return 'Agentry file'
  if (name.startsWith('.env')) return 'environment file'
  if (name.endsWith('.pem') || name.endsWith('.key')) return 'key file'
  if (name.startsWith('id_')) return 'key file'
  if (size > MAX_FILE_BYTES) return 'over 25 MB'
  return undefined
}

/** A path that is safe to publish: relative, no `..`, no empty parts, no control characters. */
export function safePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.includes('\\')) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/u.test(path)) return false
  return path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

export interface Selection {
  kept: FolderFile[]
  skipped: string[]
  bytes: number
}

/**
 * Apply the skip rules and the limits.
 * @throws PublishError when there is no `index.html` at the top, or too many files or bytes remain.
 */
export function selectFiles(files: readonly FolderFile[]): Selection {
  const kept: FolderFile[] = []
  const skipped: string[] = []
  for (const file of files) {
    if (!safePath(file.path) || skipReason(file.path, file.size) !== undefined) skipped.push(file.path)
    else kept.push(file)
  }
  if (!kept.some(file => file.path === 'index.html')) throw new PublishError('The folder must contain an index.html at its top level.')
  if (kept.length > MAX_FILES) throw new PublishError(`The folder has ${String(kept.length)} publishable files; the limit is ${String(MAX_FILES)}. Publish a smaller folder.`)
  const bytes = kept.reduce((sum, file) => sum + file.size, 0)
  if (bytes > MAX_TOTAL_BYTES) throw new PublishError(`The folder is ${size(bytes)}; the limit is 50 MB. Publish a smaller folder.`)
  return { kept, skipped, bytes }
}

/** `380 KB`, `1.2 MB`. */
export function size(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${String(Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** A site name: lower case letters, digits and hyphens, at most 40 characters. */
export function siteName(raw: string): string {
  const name = raw.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40).replace(/-+$/u, '')
  return name === '' ? 'site' : name
}
