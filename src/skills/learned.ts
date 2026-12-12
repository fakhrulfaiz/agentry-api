/**
 * Applied versions of learned skills. Version rows are append-only: approving a
 * patch or rolling back writes a new row rather than rewriting history.
 */

import { randomUUID } from 'node:crypto'
import type { OwnerId } from '../auth/authenticator.ts'
import type { SkillRow, SkillVersionRow, SkillVersionSource, Store } from '../store/store.ts'
import { editSkill, type InstallDeps } from './install.ts'

const now = (): number => Math.floor(Date.now() / 1000)

/** @returns the next version number of a skill, including one that has no history yet. */
export async function nextSkillVersion(store: Store, owner: OwnerId, skillId: string): Promise<number> {
  const versions = await store.skillVersions.list(owner, skillId)
  return versions.reduce((max, row) => Math.max(max, row.version), 0) + 1
}

/**
 * Append one applied version. Callers write the files first, so every row
 * describes a body the agent can actually load.
 */
export async function recordSkillVersion(
  store: Store,
  owner: OwnerId,
  row: SkillRow,
  input: { body: string; description: string; source: SkillVersionSource },
): Promise<SkillVersionRow> {
  const record: SkillVersionRow = {
    id: `ver_${randomUUID().replaceAll('-', '')}`,
    owner,
    skill_id: row.id,
    version: await nextSkillVersion(store, owner, row.id),
    body: input.body.trimEnd(),
    description: input.description.trim(),
    source: input.source,
    created_at: now(),
  }
  await store.skillVersions.insert(record)
  return record
}

/**
 * Replace a learned skill's files and append the applied version in one step.
 * @returns the updated row, or `undefined` when the skill is missing.
 */
export async function applyLearnedSkillBody(
  deps: InstallDeps,
  owner: OwnerId,
  row: SkillRow,
  input: { body: string; description: string; source: SkillVersionSource },
): Promise<SkillRow | undefined> {
  const updated = await editSkill(deps, owner, row.id, { body: input.body, description: input.description })
  if (updated === undefined) return undefined
  await recordSkillVersion(deps.store, owner, updated, input)
  return updated
}
