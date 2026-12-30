/**
 * The chat's Agentry skills for an agent that runs on "This computer". They are copied into a folder of Agentry's own, one
 * for each chat, never into the person's `~/.claude`, `~/.codex` or project. Claude Code loads that folder as a plugin; a
 * program without such a switch is told which skills there are and where (`skillList`), as skills are meant to be offered.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CodingAdapter } from './adapter.ts'
import { isInside, SKILL_NAME, type SkillFolder } from './skills.ts'

/** Beside the installed skills, so that the fence around agents lets it be read (`local/private-paths.ts`). */
export const hostSkillsRoot = (skillsRoot: string): string => join(dirname(skillsRoot), 'agentry-brain-skills')

const CHAT = /^[A-Za-z0-9_-]+$/u

export interface PlacedSkills {
  dir: string
  folders: SkillFolder[]
  dirOf(folder: SkillFolder): string
}

/**
 * Rebuild the chat's folder, so that a skill turned off is gone.
 * @param layout - the program's plugin layout; absent: one folder for each skill.
 * @returns `undefined` when there is nothing to give.
 */
export async function placeHostSkills(root: string, chat: string, layout: CodingAdapter['skills'] | undefined, folders: readonly SkillFolder[], warn: (message: string) => void): Promise<PlacedSkills | undefined> {
  if (!CHAT.test(chat)) return undefined
  const dir = join(root, chat)
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  const dirOf = (folder: SkillFolder): string => join(dir, 'skills', folder.name)
  const placed: SkillFolder[] = []
  for (const folder of folders) {
    if (!SKILL_NAME.test(folder.name) || placed.some(one => one.name === folder.name)) continue
    try {
      for (const file of await folder.read()) {
        if (!isInside(file.path)) throw new Error('a path leaves the skill folder')
        const path = join(dirOf(folder), file.path)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, file.bytes)
      }
      placed.push(folder)
    } catch (error: unknown) {
      warn(`coding: skill ${folder.name} skipped: ${error instanceof Error ? error.message : 'it could not be placed'}`)
      await rm(dirOf(folder), { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
    }
  }
  if (placed.length === 0) return undefined
  if (layout?.manifest !== undefined) {
    await mkdir(dirname(join(dir, layout.manifest.path)), { recursive: true })
    await writeFile(join(dir, layout.manifest.path), layout.manifest.text)
  }
  return { dir, folders: placed, dirOf }
}

/** What a program without a skills switch is told once, at the start of its session. */
export async function skillList(placed: PlacedSkills): Promise<string> {
  const lines = await Promise.all(placed.folders.map(async (folder) => {
    const path = join(placed.dirOf(folder), 'SKILL.md')
    const head = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(await readFile(path, 'utf8'))?.[1] ?? ''
    const about = /^description:[ \t]*(.+)$/mu.exec(head)?.[1]?.replace(/^(["'])(.*)\1$/u, '$2').slice(0, 300) ?? ''
    return `- ${folder.name}${about === '' || /^[|>][-+]?$/u.test(about) ? '' : `: ${about}`} (${path})`
  }))
  return `Skills you can use in this chat. When one fits the task, read its file first and follow it:\n${lines.join('\n')}`
}
