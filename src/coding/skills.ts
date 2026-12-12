/**
 * The agent's Agentry skills for a coding tool. Before each run the enabled skills are put in a folder the tool loads
 * (`CodingAdapter.skills`), under `$HOME/.agentry/coding/<tool>/` in the sandbox: outside the workspace and outside the
 * user's own tool settings. The folder is rebuilt on every run, so a skill that was turned off is gone.
 *
 * A skill folder the sandbox already holds (the sandbox prepare step copies skills to their host paths) is copied
 * inside the sandbox; otherwise its files are written from the gateway through the new process's stdin. Skill text is
 * never in argv, in an environment value or in a log, and a name or path that could leave the folder is refused.
 *
 * Runner side: no gateway, store or bot imports (the runner may become its own package).
 */
import { lstat, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { CodingAdapter } from './adapter.ts'

/** One file of a skill; `path` is relative to the skill's folder. */
export interface SkillFile {
  path: string
  bytes: Uint8Array
}

/** A skill the agent has enabled. */
export interface SkillFolder {
  /** The skill's name, which is also its folder's name for the tool. */
  name: string
  /** Where the folder lives on the gateway host, and (once the sandbox was prepared) in the sandbox at the same path. */
  dir: string
  /** Its files, read on demand from the host (refuses links and paths that leave the folder). */
  read(): Promise<SkillFile[]>
}

/** What the runner needs to run shell steps in the sandbox. */
export interface SkillShell {
  /** Run a script in the login shell; `args` become `$1...`. */
  run(script: string, args: readonly string[], cwd: string): Promise<{ code: number | null; out: string }>
  /** Run a script with `bytes` on its stdin. */
  feed(script: string, args: readonly string[], cwd: string, bytes: Uint8Array): Promise<number | null>
}

/** A skill's name as a folder name: no separators, no dots at the start. */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

const MAX_FILE = 1024 * 1024
const MAX_FILES = 200
const MAX_TOTAL = 8 * 1024 * 1024
const SKIP = new Set(['node_modules', '.git'])

/** @returns whether `path` stays under the folder it is relative to (no `..`, no leading slash, no empty parts). */
export function isInside(path: string): boolean {
  return path !== '' && !path.startsWith('/') && !path.includes('\0') && !path.includes('\\') && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

/**
 * Read a skill folder from the host.
 * @param dir - the folder.
 * @throws Error naming the problem when the folder holds a link or is too big; the caller skips the skill.
 */
export async function readSkillFiles(dir: string): Promise<SkillFile[]> {
  const files: SkillFile[] = []
  let total = 0
  const walk = async (rel: string): Promise<void> => {
    for (const name of await readdir(join(dir, rel))) {
      if (SKIP.has(name)) continue
      const path = rel === '' ? name : `${rel}/${name}`
      if (!isInside(path)) throw new Error('a path leaves the skill folder')
      const info = await lstat(join(dir, path))
      if (info.isSymbolicLink()) throw new Error('it holds a link')
      if (info.isDirectory()) { await walk(path); continue }
      if (!info.isFile()) continue
      if (info.size > MAX_FILE) throw new Error('a file is too big')
      total += info.size
      if (files.length >= MAX_FILES || total > MAX_TOTAL) throw new Error('it is too big')
      files.push({ path, bytes: await readFile(join(dir, path)) })
    }
  }
  await walk('')
  if (!files.some(file => file.path === 'SKILL.md')) throw new Error('it has no SKILL.md')
  return files
}

const RESET = 'base="$1"; case "$base" in "~/"*) base="$HOME/${base#"~/"}";; esac; rm -rf "$base" && mkdir -p "$base" && printf "\\nAGENTRY_DIR=%s\\n" "$base"'
// A tool's own skills folder: remove only the folders placed before (named in the marker), keep everything else.
const SHARED_RESET = 'base="$1"; case "$base" in "~/"*) base="$HOME/${base#"~/"}";; esac; mkdir -p "$base" || exit 1; m="$base/.agentry-placed"; if [ -f "$m" ]; then while IFS= read -r n; do case "$n" in ""|.*|*/*|*[!A-Za-z0-9._-]*) ;; *) rm -rf "$base/$n";; esac; done < "$m"; fi; : > "$m" && printf "\\nAGENTRY_DIR=%s\\n" "$base"'
// Exit 5: something that is not ours already has this name. Otherwise the name is noted before anything is written.
const CLAIM = 'base="$1"; [ ! -e "$base/$2" ] || exit 5; printf "%s\\n" "$2" >> "$base/.agentry-placed"'
const WRITE = 'mkdir -p "$(dirname "$1")" && cat > "$1"'
// Exit 3: the sandbox does not hold the folder. Exit 4: it holds a link.
const REUSE = 'src="$1"; dest="$2"; [ -f "$src/SKILL.md" ] || exit 3; [ ! -L "$src" ] || exit 4; [ -z "$(find "$src" -type l -print -quit 2>/dev/null)" ] || exit 4; mkdir -p "$dest" && cp -R "$src/." "$dest/"'

/**
 * Rebuild the tool's skills folder for this run.
 * @param shell - shell steps in the sandbox.
 * @param skills - the adapter's folder layout.
 * @param folders - the skills the agent has enabled.
 * @param cwd - where scripts start (the workspace; nothing is written there).
 * @param warn - told why a skill was skipped (a name and a reason, never skill text).
 * @returns the absolute folder to pass to the tool, or `undefined` when there is nothing to load.
 */
export async function placeSkills(shell: SkillShell, skills: NonNullable<CodingAdapter['skills']>, folders: readonly SkillFolder[], cwd: string, warn: (message: string) => void): Promise<string | undefined> {
  const reset = await shell.run(skills.shared === true ? SHARED_RESET : RESET, [skills.dir], cwd)
  const base = /^AGENTRY_DIR=(.+)$/mu.exec(reset.out)?.[1]
  if (reset.code !== 0 || base === undefined || !isAbsolute(base)) {
    warn('coding: could not prepare the skills folder; the run goes on without skills')
    return undefined
  }
  if (folders.length === 0) return undefined
  const placed: string[] = []
  const seen = new Set<string>()
  const skip = (name: string, why: string): void => { warn(`coding: skill ${SKILL_NAME.test(name) ? name : '(invalid name)'} skipped: ${why}`) }
  for (const folder of folders) {
    if (!SKILL_NAME.test(folder.name)) { skip(folder.name, 'its name is not a folder name'); continue }
    if (seen.has(folder.name)) { skip(folder.name, 'another skill has the same name'); continue }
    seen.add(folder.name)
    if (!isAbsolute(folder.dir)) { skip(folder.name, 'its folder is not an absolute path'); continue }
    const dest = skills.subdir === '' ? `${base}/${folder.name}` : `${base}/${skills.subdir}/${folder.name}`
    try {
      if (skills.shared === true) {
        const claim = await shell.run(CLAIM, [base, folder.name], cwd)
        if (claim.code === 5) { skip(folder.name, 'a folder with this name is already there and is not ours'); continue }
        if (claim.code !== 0) throw new Error('it could not be placed')
      }
      const copied = await shell.run(REUSE, [folder.dir, dest], cwd)
      if (copied.code === 4) { skip(folder.name, 'its folder in the sandbox holds a link'); await shell.run('rm -rf "$1"', [dest], cwd); continue }
      if (copied.code === 3) {
        const files = await folder.read()
        let ok = files.length > 0
        for (const file of files) {
          if (!isInside(file.path)) throw new Error('a path leaves the skill folder')
          if (await shell.feed(WRITE, [`${dest}/${file.path}`], cwd, file.bytes) !== 0) { ok = false; break }
        }
        if (!ok) throw new Error('its files could not be written')
      } else if (copied.code !== 0) {
        throw new Error('it could not be copied')
      }
      placed.push(folder.name)
    } catch (error: unknown) {
      skip(folder.name, error instanceof Error ? error.message : 'it could not be placed')
      await shell.run('rm -rf "$1"', [dest], cwd).catch(() => undefined)
    }
  }
  if (placed.length === 0) return undefined
  const manifest = skills.manifest
  if (manifest !== undefined) {
    if (!isInside(manifest.path) || await shell.feed(WRITE, [`${base}/${manifest.path}`], cwd, Buffer.from(manifest.text, 'utf8')) !== 0) {
      warn('coding: could not write the skills manifest; the run goes on without skills')
      return undefined
    }
  }
  return base
}
