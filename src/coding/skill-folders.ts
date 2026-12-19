/**
 * Gateway side of the skills a coding tool gets: which skills the calling agent has enabled. It uses the chat's own
 * rule (`resolveAgentSkills`, the same function the chat's skill provider calls), so a skill the agent turned off is
 * never offered.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import { skillDir } from '../skills/disk.ts'
import { resolveAgentSkills, type BuiltinSkill, type ResolvedSkills } from '../skills/resolve.ts'
import type { Store } from '../store/store.ts'
import { readSkillFiles, type SkillFolder } from './skills.ts'

/** @returns one folder per enabled skill: built-ins first, then installed ones. */
export function foldersOf(resolved: ResolvedSkills, root: string): SkillFolder[] {
  const folder = (name: string, dir: string): SkillFolder => ({ name, dir, read: () => readSkillFiles(dir) })
  return [...resolved.builtins.map(skill => folder(skill.name, skill.dir)), ...resolved.installed.map(row => folder(row.name, skillDir(root, row)))]
}

/**
 * @param input.agentId - the saved agent whose skills to use; `undefined` (or an id that is no saved agent, as for the default chat) gives the default chat's set.
 * @param input.projectId - the chat's project, whose skills are added.
 * @param input.root - the installed-skills folder (`skills.dir`).
 */
export async function enabledSkillFolders(input: { store: Store; owner: OwnerId; agentId: string | undefined; projectId?: string | null; builtins: readonly BuiltinSkill[]; root: string }): Promise<SkillFolder[]> {
  const agent = input.agentId === undefined ? undefined : await input.store.agents.get(input.owner, input.agentId)
  return foldersOf(await resolveAgentSkills({ agent, owner: input.owner, store: input.store, builtins: input.builtins, projectId: input.projectId ?? null }), input.root)
}
