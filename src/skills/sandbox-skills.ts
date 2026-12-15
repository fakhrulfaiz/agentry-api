/**
 * Skills that live inside a sandbox's workspace: `.agents/skills/<name>/SKILL.md` and the files beside it. They are
 * read as text through the environment's file provider; nothing from them runs on the server.
 */

import { posix } from 'node:path'
import { parse } from 'yaml'
import type { EnvironmentRecord } from '../environment-types.ts'
import type { EnvironmentProvider } from '../environment/provider.ts'

/** Workspace folder that holds a sandbox's skills. */
export const SANDBOX_SKILLS_DIR = '.agents/skills'

/** At most this many files are read for one listing. */
export const SANDBOX_SKILL_MAX_FILES = 200

/** Largest file the viewer reads; a larger file is listed but not read. */
export const SANDBOX_SKILL_MAX_FILE_BYTES = 1024 * 1024

/** Folders never read from inside a skill. */
const IGNORED = new Set(['node_modules', '.git'])

const SCRIPT_EXTENSIONS = /\.(sh|bash|py|js|mjs|cjs|ts|ps1|rb|pl)$/u

/** One skill found in a sandbox. `files` paths are relative to the skill's folder. */
export interface SandboxSkill {
  name: string
  description: string
  files: { path: string; bytes: number }[]
  skill_md: string
  /** The skill's folder inside the sandbox (absolute), where the agent's own tools can read its other files. */
  dir: string
}

/**
 * @param text - a `SKILL.md`.
 * @returns its frontmatter `name` and `description`, or `undefined` when missing or broken (the `loadBuiltins` rule).
 */
export function skillFrontmatter(text: string): { name: string; description: string } | undefined {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1]
  if (head === undefined) return undefined
  let data: Record<string, unknown>
  try {
    data = (parse(head) ?? {}) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || typeof data.name !== 'string' || typeof data.description !== 'string' || data.name === '') return undefined
  return { name: data.name, description: data.description }
}

/** @returns whether any file of the skill looks like a script. */
export function sandboxSkillHasScripts(skill: Pick<SandboxSkill, 'files'>): boolean {
  return skill.files.some(f => f.path.startsWith('scripts/') || SCRIPT_EXTENSIONS.test(f.path))
}

/** A skill folder found in the workspace, with its parsed `SKILL.md`. */
interface FoundFolder { folder: string; name: string; description: string; skillMd: string; inside: string[] }

/**
 * @returns the skill folders (valid `SKILL.md` only), sorted by folder, with the files inside each (paths relative to the folder).
 */
async function findFolders(provider: EnvironmentProvider, record: EnvironmentRecord): Promise<FoundFolder[]> {
  const prefix = `${SANDBOX_SKILLS_DIR}/`
  const paths = (await provider.listFiles(record)).map(p => p.replace(/^\.?\/+/u, '')).filter(p => p.startsWith(prefix))
  const folders = new Map<string, string[]>()
  for (const path of paths) {
    const [folder, ...rest] = path.slice(prefix.length).split('/')
    if (folder === undefined || folder === '' || folder.startsWith('.') || rest.length === 0 || rest.some(s => IGNORED.has(s))) continue
    folders.set(folder, [...(folders.get(folder) ?? []), rest.join('/')])
  }
  const found: FoundFolder[] = []
  for (const [folder, inside] of [...folders].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!inside.includes('SKILL.md')) continue
    const skillMd = await readText(provider, record, `${prefix}${folder}/SKILL.md`)
    const head = skillMd === undefined ? undefined : skillFrontmatter(skillMd)
    if (skillMd === undefined || head === undefined) continue
    found.push({ folder, name: head.name, description: head.description, skillMd, inside: inside.sort() })
  }
  return found
}

/**
 * List the skills in a sandbox. A folder without a `SKILL.md`, or with broken frontmatter, is skipped quietly.
 * @param provider - the environment's file provider.
 * @param record - the environment.
 * @param only - read just the skill with this name.
 * @returns the valid skills, sorted by name; at most 200 files are read in total.
 * @throws whatever the provider throws when the workspace cannot be listed (the caller reports "unavailable").
 */
export async function listSandboxSkills(provider: EnvironmentProvider, record: EnvironmentRecord, only?: string): Promise<SandboxSkill[]> {
  const out: SandboxSkill[] = []
  let budget = SANDBOX_SKILL_MAX_FILES
  for (const found of await findFolders(provider, record)) {
    if (budget <= 0) break
    if (only !== undefined && found.name !== only) continue
    const files: SandboxSkill['files'] = []
    for (const path of found.inside) {
      if (budget <= 0) break
      budget -= 1
      const bytes = path === 'SKILL.md' ? Buffer.byteLength(found.skillMd) : await sizeOf(provider, record, `${SANDBOX_SKILLS_DIR}/${found.folder}/${path}`)
      if (bytes !== undefined) files.push({ path, bytes })
    }
    out.push({ name: found.name, description: found.description, files, skill_md: found.skillMd, dir: posix.join(record.provider_metadata['workspace_directory'] ?? '/workspace', SANDBOX_SKILLS_DIR, found.folder) })
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * @returns the text of one file of a sandbox skill, `undefined` when it is missing or over the size cap.
 */
async function readText(provider: EnvironmentProvider, record: EnvironmentRecord, path: string): Promise<string | undefined> {
  try {
    const bytes = await provider.readFile(record, path)
    if (bytes.length > SANDBOX_SKILL_MAX_FILE_BYTES) return undefined
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

/** @returns a file's size, `undefined` when it cannot be read. */
async function sizeOf(provider: EnvironmentProvider, record: EnvironmentRecord, path: string): Promise<number | undefined> {
  try {
    return (await provider.readFile(record, path)).length
  } catch {
    return undefined
  }
}

/** A refused file read. */
export class SandboxSkillFileError extends Error {
  constructor(readonly status: 400 | 404 | 413 | 415, readonly code: string, message: string) {
    super(message)
    this.name = 'SandboxSkillFileError'
  }
}

/**
 * Read one text file of a sandbox skill.
 * @param name - the skill's name (as listed).
 * @param rawPath - path inside the skill's folder.
 * @returns `{ path, bytes, content }`.
 * @throws SandboxSkillFileError 400 for a path leaving the folder, 404 for an unknown skill or file, 413 over 1 MB, 415 for binary.
 */
export async function readSandboxSkillFile(provider: EnvironmentProvider, record: EnvironmentRecord, name: string, rawPath: string): Promise<{ path: string; bytes: number; content: string }> {
  const path = rawPath.replace(/^\/+/u, '')
  const segments = path.split('/')
  if (path === '' || path.includes('\\') || path.includes('\0') || segments.some(s => s === '..' || s === '.' || s === '' || IGNORED.has(s))) {
    throw new SandboxSkillFileError(400, 'bad_request', 'path must stay inside the skill folder')
  }
  const found = (await findFolders(provider, record)).find(f => f.name === name)
  if (found === undefined || !found.inside.includes(path)) throw new SandboxSkillFileError(404, 'resource_not_found', `No file "${path}" in skill "${name}"`)
  const bytes = await provider.readFile(record, `${SANDBOX_SKILLS_DIR}/${found.folder}/${path}`)
  if (bytes.length > SANDBOX_SKILL_MAX_FILE_BYTES) throw new SandboxSkillFileError(413, 'file_too_large', 'files over 1 MB are not shown')
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (content.includes('\0')) throw new Error('binary')
    return { path, bytes: bytes.length, content }
  } catch {
    throw new SandboxSkillFileError(415, 'not_text', 'this file is not text')
  }
}

/**
 * One chat's view of its sandbox's skills: read once when first needed, kept until `refresh` (the chat starts a turn).
 * A sandbox that cannot be read gives no skills (the chat starts without them) until the next refresh.
 * @param load - reads the skills, normally `listSandboxSkills` for the chat's environment.
 * @param warn - told why a read failed.
 */
export function createSandboxSkillSource(load: () => Promise<SandboxSkill[]>, warn: (message: string) => void = () => undefined): { get(): Promise<SandboxSkill[]>; refresh(): void } {
  let cached: Promise<SandboxSkill[]> | undefined
  return {
    get() {
      cached ??= load().catch((error: unknown) => {
        warn(`agents-api: could not read the sandbox's skills: ${error instanceof Error ? error.message : String(error)}`)
        return []
      })
      return cached
    },
    refresh() { cached = undefined },
  }
}
