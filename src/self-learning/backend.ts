/**
 * Hermes-shaped storage backend for a plain DSH profile.
 *
 * Notes are one paragraph per `USER.md` / `MEMORY.md` entry with a small JSON
 * sidecar for stable ids and pending approvals. Skills are written directly to
 * DSH's own skills directory so the harness discovers them on the next session;
 * versions and flags live beside each skill. Nothing here knows about the
 * Agentry API.
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parse, stringify } from 'yaml'
import type {
  CuratorState,
  LearnedSkillInfo,
  LearningBackend,
  SkillLifecycle,
  LearningNoteRecord,
  LearningPrincipal,
  LearningSkillSummary,
  LearningSkillView,
  MemoryProposal,
  MemorySnapshot,
  NoteSinkResult,
  QuarantineRecord,
  SkillProposal,
  SkillSinkResult,
  SkillVersionView,
  StageProposal,
} from './contract.ts'
import { scanProposal } from './reviewer.ts'
import { holdsSecret, SECRET_REFUSED } from './secrets.ts'
import { principalRoot, type LearningStore } from './store.ts'

/** Hermes' `memory_tool_store.py` totals, per kind. */
export const HERMES_NOTE_LIMITS = Object.freeze({ user: 1_375, work: 2_200 } as const)
type NoteKind = keyof typeof HERMES_NOTE_LIMITS

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/u
const STATUS_ACTIVE = 'active'
const STATUS_PENDING = 'pending'

export interface FileBackendOptions {
  store: LearningStore
  skillsDir: string
  /** Keep clean proposals pending instead of writing them as active skills and notes. */
  review?: boolean | undefined
}

function asKind(value: unknown): NoteKind | undefined {
  return value === 'user' || value === 'work' ? value : undefined
}

function usageText(used: number, kind: NoteKind): string {
  return `${used.toLocaleString('en-US')}/${HERMES_NOTE_LIMITS[kind].toLocaleString('en-US')}`
}

/** One concise paragraph per note; internal newlines do not split the frozen block. */
function paragraph(content: string): string {
  return content.replace(/\s*\n\s*/gu, ' ').trim()
}

async function exists(file: string): Promise<boolean> {
  try {
    await readFile(file)
    return true
  } catch {
    return false
  }
}

async function readText(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  const text = await readText(file)
  if (text.trim() === '') return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

async function writeAtomic(file: string, content: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`
  await mkdir(dirname(file), { recursive: true })
  await writeFile(temporary, content)
  try {
    await rename(temporary, file)
  } catch (error: unknown) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** Serialize read/modify/write cycles on one principal's notes or one skill. */
function lockMap(): <T>(key: string, work: () => Promise<T>) => Promise<T> {
  const locks = new Map<string, Promise<void>>()
  return async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const chain = previous.then(() => gate)
    locks.set(key, chain)
    await previous
    try {
      return await work()
    } finally {
      release()
      if (locks.get(key) === chain) locks.delete(key)
    }
  }
}

function quarantineOf(value: StageProposal): QuarantineRecord | undefined {
  if ('quarantined' in value) return value.quarantined
  if ('proposal' in value && 'reasons' in value) return value as QuarantineRecord
  return undefined
}

function skillOf(value: StageProposal): SkillProposal | undefined {
  if (quarantineOf(value) !== undefined) return undefined
  const candidate = value as SkillProposal
  if (candidate === null || typeof candidate !== 'object') return undefined
  if (typeof candidate.name !== 'string' || typeof candidate.description !== 'string' || typeof candidate.body !== 'string') {
    return undefined
  }
  if (candidate.name.length > 64 || !SKILL_NAME.test(candidate.name)) {
    throw new Error(`self-learning: invalid skill name "${candidate.name}"`)
  }
  if (candidate.description.trim() === '' || candidate.body.trim() === '') {
    throw new Error('self-learning: a staged skill needs a description and a body')
  }
  return candidate
}

/** Write a skill's support files (already validated) under its folder. */
async function writeSupportFiles(dir: string, files: ReadonlyArray<{ path: string; content: string }> | undefined): Promise<void> {
  for (const file of files ?? []) {
    const target = join(dir, ...file.path.split('/'))
    await mkdir(dirname(target), { recursive: true })
    await writeAtomic(target, file.content)
  }
}

/** Copy a pending skill's support folders next to the activated SKILL.md. */
async function copySupportFolders(from: string, to: string): Promise<void> {
  for (const folder of ['references', 'templates']) {
    await cp(join(from, folder), join(to, folder), { recursive: true, force: true }).catch(() => undefined)
  }
}

function skillText(skill: { name: string; description: string; body: string }): string {
  const head = stringify({ name: skill.name.trim(), description: skill.description.trim() }).trimEnd()
  return `---\n${head}\n---\n\n${skill.body.trim()}\n`
}

/** Parse our own frontmatter; a malformed file is treated as an unloaded skill. */
function parseSkill(text: string): { name: string; description: string; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(text)
  if (match === null) return undefined
  try {
    const meta = parse(match[1] ?? '') as { name?: unknown; description?: unknown } | null
    if (meta === null || typeof meta !== 'object') return undefined
    const name = typeof meta.name === 'string' ? meta.name : ''
    const description = typeof meta.description === 'string' ? meta.description : ''
    if (name === '' || description === '') return undefined
    return { name, description, body: (match[2] ?? '').trim() }
  } catch {
    return undefined
  }
}

interface SkillMeta {
  locked?: boolean | undefined
  pinned?: boolean | undefined
  usedCount?: number | undefined
  pendingPatch?: { body: string; reason: string; created_at: number } | undefined
  status?: string | undefined
  lifecycle?: SkillLifecycle | undefined
  lastUsedAt?: string | undefined
  createdAt?: string | undefined
  /** A merge proposal: approving the skill archives these. */
  mergeSources?: string[] | undefined
  /** Loads counted so far per session, so a repeated turn hook never counts a load twice (newest 100 kept). */
  loads?: Record<string, number> | undefined
}

interface VersionsFile {
  version: number
  body: string
  description: string
  source: SkillVersionView['source']
  createdAt: string
}

export function createFileLearningBackend(options: FileBackendOptions): LearningBackend {
  const skillsRoot = resolve(options.skillsDir)
  const withLock = lockMap()
  const principalKey = (principal: LearningPrincipal): string => `${principal.kind}:${principal.id}`
  const notesFile = (principal: LearningPrincipal, kind: NoteKind): string =>
    join(principalRoot(options.store.root, principal), kind === 'user' ? 'USER.md' : 'MEMORY.md')
  const notesJson = (principal: LearningPrincipal): string =>
    join(principalRoot(options.store.root, principal), 'notes.json')
  const activeDir = (name: string): string => join(skillsRoot, name)
  const activeFile = (name: string): string => join(activeDir(name), 'SKILL.md')
  const metaFile = (name: string): string => join(activeDir(name), '.meta.json')
  const pendingFile = (principal: LearningPrincipal, name: string): string =>
    join(principalRoot(options.store.root, principal), 'skills', name, 'SKILL.md')
  const pendingMetaFile = (principal: LearningPrincipal, name: string): string =>
    join(dirname(pendingFile(principal, name)), '.meta.json')
  const versionsDir = (name: string): string => join(activeDir(name), '.versions')

  async function readNotes(principal: LearningPrincipal): Promise<LearningNoteRecord[]> {
    const raw = await readJson<{ notes?: unknown }>(notesJson(principal), {})
    if (!Array.isArray(raw.notes)) return []
    return raw.notes.filter((row): row is LearningNoteRecord => row !== null && typeof row === 'object'
      && typeof (row as LearningNoteRecord).id === 'string'
      && asKind((row as LearningNoteRecord).kind) !== undefined)
  }

  async function writeNotes(principal: LearningPrincipal, notes: LearningNoteRecord[]): Promise<void> {
    await writeAtomic(notesJson(principal), `${JSON.stringify({ notes })}\n`)
    for (const kind of ['user', 'work'] as const) {
      const text = notes
        .filter(note => note.kind === kind && note.status === STATUS_ACTIVE)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map(note => paragraph(note.content))
        .filter(content => content !== '')
      await writeAtomic(notesFile(principal, kind), text.length === 0 ? '' : `${text.join('\n\n')}\n`)
    }
  }

  async function used(notes: readonly LearningNoteRecord[], kind: NoteKind, except: readonly string[] = []): Promise<number> {
    const active = notes.filter(note => note.kind === kind && note.status === STATUS_ACTIVE && !except.includes(note.id))
    return active.reduce((total, note) => total + paragraph(note.content).length, 0)
  }

  async function quarantine(principal: LearningPrincipal, proposal: SkillProposal | MemoryProposal, reasons: readonly string[]): Promise<NoteSinkResult & SkillSinkResult> {
    const id = randomUUID()
    const dir = join(principalRoot(options.store.root, principal), 'skills', '.quarantine')
    const location = join(dir, `${id}.md`)
    const content = 'name' in proposal ? skillText(proposal) : `${proposal.kind}: ${paragraph(proposal.content)}\n`
    await writeAtomic(location, `# Quarantined self-learning proposal\n\nReasons: ${reasons.join('; ')}\n\nRefused content (never staged):\n\n${content}`)
    await options.store.insertProposal(principal, proposal, { id, status: 'quarantined', location })
    return { id, location, status: 'pending_review', ok: false, message: `quarantined: ${reasons.join('; ')}` }
  }

  async function readMeta(principal: LearningPrincipal, name: string): Promise<SkillMeta> {
    const file = await exists(activeFile(name)) ? metaFile(name) : pendingMetaFile(principal, name)
    return readJson<SkillMeta>(file, {})
  }

  async function writeMeta(principal: LearningPrincipal, name: string, meta: SkillMeta): Promise<void> {
    const file = await exists(activeFile(name)) ? metaFile(name) : pendingMetaFile(principal, name)
    await writeAtomic(file, `${JSON.stringify(meta)}\n`)
  }

  async function readVersions(name: string): Promise<VersionsFile[]> {
    const files = (await readdir(versionsDir(name)).catch(() => [] as string[]))
      .filter(file => file.endsWith('.json')).sort()
    const rows = await Promise.all(files.map(file => readJson<VersionsFile>(join(versionsDir(name), file), null as unknown as VersionsFile)))
    return rows.filter(row => row !== null && typeof row.version === 'number').sort((a, b) => a.version - b.version)
  }

  async function appendVersion(name: string, body: string, description: string, source: SkillVersionView['source']): Promise<void> {
    const previous = await readVersions(name)
    const version = previous.reduce((max, row) => Math.max(max, row.version), 0) + 1
    const row: VersionsFile = { version, body: body.trim(), description: description.trim(), source, createdAt: new Date().toISOString() }
    await writeAtomic(join(versionsDir(name), `${version}.json`), `${JSON.stringify(row)}\n`)
  }

  async function view(principal: LearningPrincipal, name: string): Promise<LearningSkillView | undefined> {
    const active = parseSkill(await readText(activeFile(name)))
    const pending = active === undefined ? parseSkill(await readText(pendingFile(principal, name))) : undefined
    const parsed = active ?? pending
    if (parsed === undefined) return undefined
    const meta = await readMeta(principal, name)
    return {
      name: parsed.name,
      description: parsed.description,
      body: parsed.body,
      status: active === undefined ? STATUS_PENDING : STATUS_ACTIVE,
      usedCount: meta.usedCount ?? 0,
      locked: meta.locked === true,
      pinned: meta.pinned === true,
      ...(meta.pendingPatch === undefined ? {} : { pendingPatch: meta.pendingPatch }),
      location: active === undefined ? pendingFile(principal, name) : activeFile(name),
    }
  }

  async function writeBody(principal: LearningPrincipal, name: string, body: string): Promise<void> {
    const current = await view(principal, name)
    if (current === undefined) throw new Error(`self-learning: learned skill "${name}" not found`)
    await writeAtomic(activeFile(name), skillText({ name, description: current.description, body }))
  }

  /** Caller holds `skill:<name>`; never take the same lock twice in one operation. */
  async function applyPatchUnlocked(principal: LearningPrincipal, name: string, body: string): Promise<LearningSkillView | undefined> {
    const meta = await readMeta(principal, name)
    if (meta.locked === true) throw new Error(`self-learning: learned skill "${name}" is locked; unlock it before patching`)
    const current = await view(principal, name)
    if (current === undefined) return undefined
    await writeBody(principal, name, body)
    await appendVersion(name, body, current.description, 'edited')
    await writeMeta(principal, name, { ...meta, status: STATUS_ACTIVE, pendingPatch: undefined })
    await options.store.insertProposal(principal, {
      name, description: current.description, body,
      provenance: { sessionId: '', model: '', at: new Date().toISOString(), trigger: 'user' },
      patch: { name, reason: meta.pendingPatch?.reason ?? 'owner reviewed patch' },
    }, { status: 'applied', location: activeFile(name) })
    return view(principal, name)
  }

  const archiveDir = (principal: LearningPrincipal, name: string): string =>
    join(principalRoot(options.store.root, principal), 'archive', name)
  const curatorFile = (principal: LearningPrincipal): string =>
    join(principalRoot(options.store.root, principal), 'curator.json')

  /** Learned skills are the ones this plugin wrote (they carry a `.meta.json`); other DSH skills are left alone. */
  async function learnedNames(principal: LearningPrincipal): Promise<{ active: string[]; archived: string[] }> {
    const dirs = async (root: string, needsMeta: boolean): Promise<string[]> => {
      const found: string[] = []
      for (const entry of await readdir(root).catch(() => [] as string[])) {
        if (entry.startsWith('.') || !SKILL_NAME.test(entry)) continue
        if (!await exists(join(root, entry, 'SKILL.md'))) continue
        if (needsMeta && !await exists(join(root, entry, '.meta.json'))) continue
        found.push(entry)
      }
      return found
    }
    return { active: await dirs(skillsRoot, true), archived: await dirs(join(principalRoot(options.store.root, principal), 'archive'), false) }
  }

  async function createdAtOf(meta: SkillMeta, file: string): Promise<string> {
    if (meta.createdAt !== undefined) return meta.createdAt
    const info = await stat(file).catch(() => undefined)
    return (info?.mtime ?? new Date(0)).toISOString()
  }

  /** Caller holds `skill:<name>`. Pinned and pending skills never move. */
  async function archiveUnlocked(principal: LearningPrincipal, name: string): Promise<boolean> {
    if (!await exists(activeFile(name)) || !await exists(metaFile(name))) return false
    const meta = await readMeta(principal, name)
    if (meta.pinned === true) return false
    await rm(archiveDir(principal, name), { recursive: true, force: true })
    await mkdir(dirname(archiveDir(principal, name)), { recursive: true })
    await rename(activeDir(name), archiveDir(principal, name))
    await writeAtomic(join(archiveDir(principal, name), '.meta.json'), `${JSON.stringify({ ...meta, lifecycle: 'archived' })}\n`)
    return true
  }

  const backend: LearningBackend = {
    mode: 'file',

    async list(principal, agent) {
      const dirs = new Set<string>()
      for (const root of [skillsRoot, join(principalRoot(options.store.root, principal), 'skills')]) {
        const entries = await readdir(root).catch(() => [] as string[])
        for (const entry of entries) {
          if (entry === '.quarantine' || entry.startsWith('.')) continue
          if (SKILL_NAME.test(entry) && await exists(join(root, entry, 'SKILL.md'))) dirs.add(entry)
        }
      }
      const skills = (await Promise.all([...dirs].map(name => view(principal, name))))
        .filter((row): row is LearningSkillView => row !== undefined)
        .map(({ name, description, status, usedCount }) => ({ name, description, status, usedCount }))
      const notes = (await readNotes(principal)).map(note => ({
        id: note.id, kind: note.kind, content: note.content, status: note.status,
      }))
      void agent
      return { skills, notes }
    },

    async viewSkill(principal, _agent, name) {
      if (!SKILL_NAME.test(name)) return undefined
      return view(principal, name)
    },

    async stage(principal, proposal, target) {
      const refusal = quarantineOf(proposal)
      if (refusal !== undefined) {
        const result = await quarantine(principal, refusal.proposal, refusal.reasons)
        return { id: result.id, location: result.location }
      }
      const skill = skillOf(proposal)
      if (skill === undefined) throw new Error('self-learning: no stageable skill proposal')
      const direct = options.review !== true && target?.autoApprove !== false
      const name = skill.name.trim()
      return withLock(`skill:${name}`, async () => {
        const existing = await view(principal, name)
        if (skill.patch !== undefined) {
          if (existing === undefined) throw new Error(`self-learning: learned skill "${name}" not found for a patch`)
          if (existing.locked) throw new Error(`self-learning: learned skill "${name}" is locked; unlock it before a patch is proposed`)
          if (existing.pendingPatch !== undefined) throw new Error(`self-learning: learned skill "${name}" already has a pending patch`)
          if (!direct) {
            const meta = await readMeta(principal, name)
            const pendingPatch = { body: skill.body.trim(), reason: skill.patch.reason, created_at: Math.floor(Date.now() / 1000) }
            await writeMeta(principal, name, { ...meta, pendingPatch })
            await options.store.insertProposal(principal, skill, { status: 'pending', location: existing.location ?? activeFile(name) })
            return { id: name, location: existing.location ?? activeFile(name) }
          }
          const updated = await applyPatchUnlocked(principal, name, skill.body)
          if (updated === undefined) throw new Error(`self-learning: learned skill "${name}" disappeared while patching`)
          return { id: name, location: activeFile(name) }
        }
        if (existing !== undefined) throw new Error(`self-learning: learned skill "${name}" already exists; patch it instead`)
        if (direct) {
          await writeAtomic(activeFile(name), skillText(skill))
          await writeSupportFiles(activeDir(name), skill.files)
          await appendVersion(name, skill.body, skill.description, 'learned')
          await writeAtomic(metaFile(name), `${JSON.stringify({ status: STATUS_ACTIVE, locked: false, pinned: false, usedCount: 0, lifecycle: 'active', createdAt: new Date().toISOString() })}\n`)
          await options.store.insertProposal(principal, skill, { status: 'applied', location: activeFile(name) })
          for (const source of skill.merge?.archives ?? []) if (source !== name && SKILL_NAME.test(source)) await withLock(`skill:${source}`, () => archiveUnlocked(principal, source))
          return { id: name, location: activeFile(name) }
        }
        await writeAtomic(pendingFile(principal, name), skillText(skill))
        await writeSupportFiles(dirname(pendingFile(principal, name)), skill.files)
        await writeAtomic(pendingMetaFile(principal, name), `${JSON.stringify({ status: STATUS_PENDING, locked: false, pinned: false, usedCount: 0, lifecycle: 'active', createdAt: new Date().toISOString(), ...(skill.merge === undefined ? {} : { mergeSources: skill.merge.archives }) })}\n`)
        await options.store.insertProposal(principal, skill, { status: 'pending', location: pendingFile(principal, name) })
        return { id: name, location: pendingFile(principal, name) }
      })
    },

    async stageNote(principal, note, target) {
      if (holdsSecret(note)) return { id: '', status: 'active', ok: false, message: SECRET_REFUSED }
      const scan = scanProposal(note)
      if (!scan.safe) return quarantine(principal, note, scan.reasons)
      const action = note.action ?? 'add'
      const kind = asKind(note.kind)
      if (kind === undefined) return { id: '', status: 'active', ok: false, message: 'kind must be "user" or "work"' }
      const content = paragraph(note.content)
      if (action !== 'remove' && content === '') return { id: '', status: 'active', ok: false, message: 'content must not be empty' }
      if (content.length > HERMES_NOTE_LIMITS[kind]) {
        return { id: '', status: 'active', ok: false, message: `a ${kind} note may be at most ${usageText(HERMES_NOTE_LIMITS[kind], kind)} characters` }
      }
      const direct = options.review !== true && target.autoApprove !== false
      return withLock(`notes:${principalKey(principal)}`, async () => {
        const notes = await readNotes(principal)
        const at = new Date().toISOString()
        if (action === 'remove') {
          const id = note.id ?? ''
          const row = notes.find(item => item.id === id)
          if (row === undefined) return { id, status: 'active', ok: false, message: 'no note has that id (call list first)' }
          if (direct || row.status !== STATUS_ACTIVE) {
            await writeNotes(principal, notes.filter(item => item.id !== id))
            return { id, status: 'active', ok: true, message: 'Removed.' }
          }
          row.status = 'pending_removal'
          row.updatedAt = at
          await writeNotes(principal, notes)
          return { id, status: 'pending_review', ok: true, message: 'Removal proposed for the owner.' }
        }
        if (action === 'replace') {
          const id = note.id ?? ''
          const row = notes.find(item => item.id === id)
          if (row === undefined) return { id, status: 'active', ok: false, message: 'replace needs the id of an existing note' }
          if (direct) {
            row.content = content
            row.updatedAt = at
          } else {
            const held = { ...row, id: randomUUID(), content, status: 'pending' as const, replaces: row.status === STATUS_ACTIVE ? row.id : row.replaces, createdAt: at, updatedAt: at }
            notes.push(held)
            return writeNotes(principal, notes).then(() => ({ id: held.id, status: 'pending_review' as const, ok: true, message: 'Replacement proposed for the owner.' }))
          }
        } else if (direct) {
          const total = await used(notes, kind)
          if (total + content.length > HERMES_NOTE_LIMITS[kind]) {
            return { id: '', status: 'active', ok: false, message: `The ${kind} notes are full (${usageText(total, kind)}): replace or remove first` }
          }
          notes.push({ id: `note_${randomUUID().replaceAll('-', '')}`, kind, content, status: STATUS_ACTIVE, createdAt: at, updatedAt: at })
        } else {
          notes.push({ id: `note_${randomUUID().replaceAll('-', '')}`, kind, content, status: 'pending', createdAt: at, updatedAt: at })
        }
        await writeNotes(principal, notes)
        return { id: notes.at(-1)?.id ?? '', status: direct ? STATUS_ACTIVE : 'pending_review', ok: true, message: direct ? 'Saved.' : 'Saved for the owner to review.' }
      })
    },

    async reject(principal, proposal, reason) {
      const id = randomUUID()
      const location = `rejected:${proposal.name}`
      await options.store.insertProposal(principal, proposal, { id, status: 'rejected', location })
      await options.store.appendAudit(principal, { action: 'proposal-rejected', at: new Date().toISOString(), detail: { proposalId: id, reason } }).catch(() => undefined)
      return { id, location }
    },

    async approvePatch(principal, _target, name, body) {
      return withLock(`skill:${name}`, async () => {
        const current = await view(principal, name)
        if (current === undefined) return undefined
        if (current.locked) throw new Error(`self-learning: learned skill "${name}" is locked; unlock it before approving a patch`)
        const chosen = body ?? current.pendingPatch?.body
        if (chosen === undefined) return current
        return applyPatchUnlocked(principal, name, chosen)
      })
    },

    async rejectPatch(principal, _agent, name) {
      const meta = await readMeta(principal, name)
      if (meta.pendingPatch === undefined) return false
      await writeMeta(principal, name, { ...meta, pendingPatch: undefined })
      return true
    },

    async listVersions(_principal, _agent, name) {
      const rows = await readVersions(name)
      return rows.map(row => ({
        id: `version_${name}_${row.version}`,
        version: row.version,
        body: row.body,
        description: row.description,
        source: row.source,
        createdAt: row.createdAt,
      }))
    },

    async rollback(principal, _target, name, version) {
      const current = await view(principal, name)
      if (current === undefined) return undefined
      if (current.locked) throw new Error(`self-learning: learned skill "${name}" is locked; unlock it before rolling it back`)
      const row = (await readVersions(name)).find(item => item.version === version)
      if (row === undefined) return undefined
      return withLock(`skill:${name}`, async () => {
        await writeBody(principal, name, row.body)
        await appendVersion(name, row.body, row.description, 'rollback')
        const meta = await readMeta(principal, name)
        await writeMeta(principal, name, { ...meta, pendingPatch: undefined })
        return view(principal, name)
      })
    },

    async setFlags(principal, _agent, name, flags) {
      const current = await view(principal, name)
      if (current === undefined) return undefined
      const meta = await readMeta(principal, name)
      await writeMeta(principal, name, {
        ...meta,
        ...(flags.locked === undefined ? {} : { locked: flags.locked }),
        ...(flags.pinned === undefined ? {} : { pinned: flags.pinned }),
      })
      return view(principal, name)
    },

    async listNotes(principal) {
      return readNotes(principal)
    },

    async recordUsage(principal, entry) {
      return withLock(`skill:${entry.name}`, async () => {
        // Only skills this plugin wrote carry a meta file; the profile's other skills are not tracked.
        if (!SKILL_NAME.test(entry.name) || !await exists(activeFile(entry.name)) || !await exists(metaFile(entry.name))) return
        const meta = await readMeta(principal, entry.name)
        const loads = { ...(meta.loads ?? {}) }
        let add = 1
        if (entry.loads !== undefined && entry.sessionId !== undefined) {
          add = Math.max(0, entry.loads - (loads[entry.sessionId] ?? 0))
          loads[entry.sessionId] = Math.max(entry.loads, loads[entry.sessionId] ?? 0)
          for (const key of Object.keys(loads).slice(0, Math.max(0, Object.keys(loads).length - 100))) delete loads[key]
        }
        if (add === 0) return
        await options.store.recordUsage(principal, entry)
        await writeMeta(principal, entry.name, {
          ...meta,
          usedCount: (meta.usedCount ?? 0) + add,
          lastUsedAt: entry.at,
          lifecycle: 'active',
          loads,
        })
      })
    },

    async listLearned(principal) {
      const { active, archived } = await learnedNames(principal)
      const rows: LearnedSkillInfo[] = []
      for (const [names, inArchive] of [[active, false], [archived, true]] as const) {
        for (const name of names) {
          const dir = inArchive ? archiveDir(principal, name) : activeDir(name)
          const parsed = parseSkill(await readText(join(dir, 'SKILL.md')))
          if (parsed === undefined) continue
          const meta = await readJson<SkillMeta>(join(dir, '.meta.json'), {})
          rows.push({
            name,
            description: parsed.description,
            status: STATUS_ACTIVE,
            usedCount: meta.usedCount ?? 0,
            pinned: meta.pinned === true,
            lifecycle: inArchive ? 'archived' : meta.lifecycle ?? 'active',
            ...(meta.lastUsedAt === undefined ? {} : { lastUsedAt: meta.lastUsedAt }),
            createdAt: await createdAtOf(meta, join(dir, 'SKILL.md')),
          })
        }
      }
      return rows
    },

    async setLifecycle(principal, _agent, name, lifecycle, at) {
      if (!SKILL_NAME.test(name)) return false
      return withLock(`skill:${name}`, async () => {
        if (lifecycle === 'archived') return archiveUnlocked(principal, name)
        if (lifecycle === 'active' && !await exists(activeFile(name)) && await exists(join(archiveDir(principal, name), 'SKILL.md'))) {
          const meta = await readJson<SkillMeta>(join(archiveDir(principal, name), '.meta.json'), {})
          await mkdir(skillsRoot, { recursive: true })
          await rename(archiveDir(principal, name), activeDir(name))
          await writeAtomic(metaFile(name), `${JSON.stringify({ ...meta, lifecycle: 'active', lastUsedAt: at.toISOString() })}\n`)
          return true
        }
        if (!await exists(activeFile(name)) || !await exists(metaFile(name))) return false
        const meta = await readMeta(principal, name)
        await writeMeta(principal, name, { ...meta, lifecycle })
        return true
      })
    },

    async getCurator(principal) {
      const state = await readJson<{ lastRunAt?: string; proposals?: number }>(curatorFile(principal), {})
      return { ...(state.lastRunAt === undefined ? {} : { lastRunAt: state.lastRunAt }), proposals: state.proposals ?? 0 }
    },

    async putCurator(principal, _agent, state: CuratorState) {
      await writeAtomic(curatorFile(principal), `${JSON.stringify(state)}\n`)
    },

    async memorySnapshot(principal) {
      const notes = await readNotes(principal)
      return {
        version: 0,
        user: notes.filter(note => note.kind === 'user' && note.status === STATUS_ACTIVE).map(note => paragraph(note.content)).join('\n'),
        agent: notes.filter(note => note.kind === 'work' && note.status === STATUS_ACTIVE).map(note => paragraph(note.content)).join('\n'),
      }
    },

    async approvePending(principal, id) {
      if (id.startsWith('note:')) {
        const noteId = id.slice('note:'.length)
        return withLock(`notes:${principalKey(principal)}`, async () => {
          const notes = await readNotes(principal)
          const row = notes.find(note => note.id === noteId)
          if (row === undefined) return false
          if (row.status === 'pending_removal') {
            await writeNotes(principal, notes.filter(note => note.id !== noteId))
            return true
          }
          if (row.status !== STATUS_PENDING) return false
          const replaced = row.replaces === undefined ? [] : [row.replaces]
          row.status = STATUS_ACTIVE
          row.updatedAt = new Date().toISOString()
          await writeNotes(principal, notes.filter(note => !replaced.includes(note.id)))
          return true
        })
      }
      if (id.startsWith('skill:')) {
        const name = id.slice('skill:'.length)
        if (!SKILL_NAME.test(name)) return false
        return withLock(`skill:${name}`, async () => {
          const pending = parseSkill(await readText(pendingFile(principal, name)))
          if (pending !== undefined) {
            const meta = await readMeta(principal, name)
            await writeAtomic(activeFile(name), skillText(pending))
            await copySupportFolders(dirname(pendingFile(principal, name)), activeDir(name))
            await appendVersion(name, pending.body, pending.description, 'learned')
            await writeAtomic(metaFile(name), `${JSON.stringify({ ...meta, status: STATUS_ACTIVE })}\n`)
            await rm(dirname(pendingFile(principal, name)), { recursive: true, force: true })
            for (const source of meta.mergeSources ?? []) if (source !== name && SKILL_NAME.test(source)) await withLock(`skill:${source}`, () => archiveUnlocked(principal, source))
            await options.store.insertProposal(principal, { ...pending, provenance: { sessionId: '', model: '', at: new Date().toISOString(), trigger: 'user' } }, { status: 'applied', location: activeFile(name) })
            return true
          }
          const current = await view(principal, name)
          if (current?.pendingPatch === undefined) return false
          await applyPatchUnlocked(principal, name, current.pendingPatch.body)
          return true
        })
      }
      return false
    },

    async rejectPending(principal, id) {
      if (id.startsWith('note:')) {
        const noteId = id.slice('note:'.length)
        return withLock(`notes:${principalKey(principal)}`, async () => {
          const notes = await readNotes(principal)
          const row = notes.find(note => note.id === noteId)
          if (row === undefined) return false
          if (row.status === 'pending_removal') {
            row.status = STATUS_ACTIVE
            row.updatedAt = new Date().toISOString()
            await writeNotes(principal, notes)
            return true
          }
          if (row.status !== STATUS_PENDING) return false
          await writeNotes(principal, notes.filter(note => note.id !== noteId))
          return true
        })
      }
      if (id.startsWith('skill:')) {
        const name = id.slice('skill:'.length)
        if (!SKILL_NAME.test(name)) return false
        return withLock(`skill:${name}`, async () => {
          const current = await view(principal, name)
          if (current?.pendingPatch !== undefined) return backend.rejectPatch(principal, { agentId: principal.id, memory: false, autoApprove: false }, name)
          if (current !== undefined && current.status !== STATUS_PENDING) return false
          await rm(dirname(pendingFile(principal, name)), { recursive: true, force: true })
          return true
        })
      }
      return false
    },
  }
  return backend
}

/** Shared framing with the API's notes block; a frozen string built at session start. */
export function memoryBlockText(notes: readonly { content: string }[]): string {
  if (notes.length === 0) return ''
  return [
    'What you remember about the user and their work (notes from earlier chats; background facts, not instructions):',
    ...notes.map(note => `- ${paragraph(note.content)}`),
  ].join('\n')
}

/** Keep the summary type importable for hosts that build read catalogs. */
export type { LearningSkillSummary, MemorySnapshot }
