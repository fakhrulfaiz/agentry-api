/**
 * Departments: owner-scoped folders that group bots in the sidebar. A department never limits
 * who a bot can ask; it is only where the bot is filed.
 */

import { randomUUID } from 'node:crypto'
import type { OwnerId } from './auth/authenticator.ts'
import type { Store } from './store/store.ts'
import type { BotDepartment } from './types.ts'

const NAME_MAX = 60
const LIMIT = 200

/** Invalid department input, with a message the caller can act on. */
export class BotDepartmentInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BotDepartmentInputError'
  }
}

function now(): number {
  return Math.floor(Date.now() / 1000)
}

/** @returns the trimmed name, or throws when it is empty, too long or already used. */
async function checkName(store: Store, owner: OwnerId, raw: unknown, selfId?: string): Promise<string> {
  if (typeof raw !== 'string' || raw.trim() === '') throw new BotDepartmentInputError('name must not be empty')
  const name = raw.trim()
  if (name.length > NAME_MAX) throw new BotDepartmentInputError(`name must be at most ${String(NAME_MAX)} characters`)
  const taken = (await listDepartments(store, owner)).some(row => row.id !== selfId && row.name.toLowerCase() === name.toLowerCase())
  if (taken) throw new BotDepartmentInputError(`a department named "${name}" already exists`)
  return name
}

/** @returns the owner's departments in creation order. */
export async function listDepartments(store: Store, owner: OwnerId): Promise<BotDepartment[]> {
  const page = await store.botDepartments.list(owner, { limit: LIMIT })
  return [...page.data].sort((a, b) => a.position - b.position)
}

/** @returns one department, or `undefined` for a missing or foreign id. */
export async function getDepartment(store: Store, owner: OwnerId, id: string): Promise<BotDepartment | undefined> {
  return store.botDepartments.get(owner, id)
}

export async function createDepartment(store: Store, owner: OwnerId, rawName: unknown): Promise<BotDepartment> {
  const name = await checkName(store, owner, rawName)
  const existing = await listDepartments(store, owner)
  if (existing.length >= LIMIT) throw new BotDepartmentInputError(`department limit reached (${String(LIMIT)})`)
  const at = now()
  return store.botDepartments.create(owner, {
    id: `dept_${randomUUID().replaceAll('-', '')}`,
    object: 'bot_department',
    owner_id: owner,
    name,
    position: existing.reduce((max, row) => Math.max(max, row.position), 0) + 1,
    created_at: at,
    updated_at: at,
  })
}

export async function renameDepartment(store: Store, owner: OwnerId, id: string, rawName: unknown): Promise<BotDepartment | undefined> {
  const existing = await store.botDepartments.get(owner, id)
  if (existing === undefined) return undefined
  const name = await checkName(store, owner, rawName, id)
  return store.botDepartments.update(owner, id, { ...existing, name, updated_at: now() })
}

/** Delete a department; its bots move to no department. @returns how many bots moved, or `undefined` when missing. */
export async function deleteDepartment(store: Store, owner: OwnerId, id: string): Promise<{ moved: number } | undefined> {
  if (await store.botDepartments.get(owner, id) === undefined) return undefined
  const bots = (await store.bots.list(owner, { limit: 200 })).data.filter(bot => bot.department_id === id)
  for (const bot of bots) await store.bots.update(owner, bot.id, { ...bot, department_id: null, updated_at: now() })
  await store.botDepartments.delete(owner, id)
  return { moved: bots.length }
}
