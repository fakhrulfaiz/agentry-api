/**
 * Messages that begin with a `/`: a skill (`/name what to do`) or a command of the agent's program (`/compact`). A program
 * reads one only when it is the first thing in the message, so whatever Agentry adds to a message goes after it.
 */
import type { SkillFolder } from './skills.ts'

const SLASH = /^\/([A-Za-z0-9][\w.:-]*)(?:\s+([\s\S]*))?$/u

/** `/name rest` as its parts; `undefined` for any other text, also a path (`/home/me`). */
export function slashOf(text: string): { name: string; rest: string } | undefined {
  const match = SLASH.exec(text.trim())
  return match === null ? undefined : { name: match[1]!, rest: match[2]?.trim() ?? '' }
}

/** The message with `before` in front of it, or after it when it begins with a `/`. */
export function withContext(text: string, before: string, message = text): string {
  return slashOf(text) === undefined ? `${before}${message}` : `${text.trim()}\n\n${before.trimEnd()}`
}

/** `/plan what to do`: think it through and change nothing. */
export function planOf(task: string): string | undefined {
  const slash = slashOf(task)
  return slash?.name === 'plan' && slash.rest !== '' ? slash.rest : undefined
}

/**
 * A task that names a skill, for a program that knows no `/name`: it is told where the skill is.
 * @param dirOf - where the program finds the skill.
 */
export function namedSkill(task: string, folders: readonly SkillFolder[], dirOf: (folder: SkillFolder) => string): string {
  const slash = slashOf(task)
  const folder = slash === undefined ? undefined : folders.find(one => one.name === slash.name)
  return folder === undefined ? task : `Use the skill "${folder.name}": read ${dirOf(folder)}/SKILL.md first and follow it.${slash!.rest === '' ? '' : `\n\n${slash!.rest}`}`
}
