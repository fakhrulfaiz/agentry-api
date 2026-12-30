/**
 * The person's own skills for the agents on this computer (`~/.claude/skills` and the like), to copy into the library,
 * where every brain and a server has them. Only read, and only where Agentry works on the person's own computer.
 */
import { readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readSkillFiles } from '../coding/skills.ts'
import { packageFromFiles, SKILL_NAME, type SkillPackage } from './package.ts'

const FOLDERS = ['.claude/skills', '.agents/skills', '.codex/skills'] as const

export interface ComputerSkill { name: string; description: string; folder: string }

export class ComputerSkills {
  constructor(private readonly home: () => string = () => process.env['AGENTRY_HOST_HOME']?.trim() || homedir()) {}

  /** By name; the first folder that has a name wins, and one that is no valid skill is left out. */
  async list(): Promise<ComputerSkill[]> {
    const found = new Map<string, ComputerSkill>()
    for (const folder of FOLDERS) {
      for (const name of await readdir(join(this.home(), folder)).catch(() => [])) {
        if (!SKILL_NAME.test(name) || found.has(name)) continue
        try {
          const bytes = await readFile(join(this.home(), folder, name, 'SKILL.md'))
          found.set(name, { name, description: packageFromFiles([{ path: 'SKILL.md', bytes }], new Set(), name).description, folder: `~/${folder}` })
        } catch { /* not a skill */ }
      }
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** @throws SkillInvalidError for a name Agentry has itself; another error for files that cannot be taken (a link, too big). */
  async read(name: string, reserved: ReadonlySet<string>): Promise<SkillPackage | undefined> {
    const skill = (await this.list()).find(one => one.name === name)
    if (skill === undefined) return undefined
    // The skill's own folder may be a link (to a repository of skills); what is in it may not.
    const files = await readSkillFiles(await realpath(join(this.home(), skill.folder.slice(2), name)))
    return packageFromFiles(files, reserved, name)
  }
}
