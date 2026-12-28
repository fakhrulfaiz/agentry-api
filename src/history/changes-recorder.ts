/**
 * Per-turn changed files, and putting them back. A chat's folder is recorded in a shadow repository (`changes-shadow.ts`)
 * when a turn starts and when it ends; what differs is what the answer changed. Undo puts exactly those files back as they
 * were at the start, Redo as they were just before the Undo, and neither touches a file that changed since without being
 * told to. Several answers can be undone at once (all from one on, or those a rewind takes back). Records of a chat on this machine are saved beside its repository; those of a sandbox chat live in memory.
 *
 * Everything about one chat runs one after the other in its queue. A failure logs one line and leaves the turn without a
 * summary.
 */
import { safeName, TooBigError, type Shadow } from './changes-shadow.ts'
import { parseNumstat, parseUnifiedDiff } from './numstat.ts'
import type { ChangesSummary, FileDiff, UndoState } from './turn-changes.ts'

export interface TurnRecord {
  place: string
  dir: string
  before: string
  after: string
  summary: ChangesSummary
  /** When it was recorded, in ms. */
  at: number
  undo: UndoState
  /** Listed changes that are never put back. */
  skip?: string[]
  /** Written after the answer had ended, before it was recorded: somebody else's work, which only a forced Undo takes away. */
  late?: string[]
  /** While undone: the folder just before the Undo, and after it. */
  undone?: { from: string; to: string } | undefined
}

/** What the agent has not heard yet, by turn. */
type Heard = Record<string, { did: 'undone' | 'redone'; names: string[] }>

/** What some answers changed and can still be put back. */
export interface AnswerChanges {
  files: Array<{ path: string; display: string; added: number; deleted: number }>
  total: number
  canRestore: boolean
}

export interface ChatRecords {
  turns: Record<string, TurnRecord>
  heard: Heard
  /** The files were left as taken-back messages made them, and the agent has not heard of it. */
  left?: true | undefined
  /** Turn numbers handed out to records (the wire does not use them). */
  counter: number
  /** The folder has been recorded before, so the next time is quick. */
  known?: boolean
}

export interface RecordStore {
  load(sessionId: string): Promise<ChatRecords | undefined>
  save(sessionId: string, data: ChatRecords): Promise<void>
  sweep(before: number, take: (id: string, remove: () => Promise<void>) => Promise<void>): Promise<void>
}

export interface ChangesRecorderDeps {
  /** The shadow repository of the folder a session works in now, or `undefined` when it cannot be recorded. */
  target(sessionId: string): Promise<Shadow | undefined>
  warn(message: string): void
  saved?: RecordStore | undefined
  /** Files listed per summary (the total still counts all); DSH's default is 500. */
  maxFiles?: number
  /** Diff output above this is served as `oversized`; DSH's default is 2 MB. */
  maxDiffBytes?: number
  /** How long a turn's tools wait for the first recording of a folder, and for later ones. */
  waitMs?: { first: number; later: number }
  now?: () => number
  /** How long after a folder's first copy the sweep runs. */
  sweepSoonMs?: number
}

export type RestoreResult =
  | { ok: true }
  | { ok: false; code: 'turn_running' | 'gone' }
  | { ok: false; code: 'blocked'; reason: string }
  | { ok: false; code: 'files_changed'; files: string[] }

export const KEPT_MS = 14 * 24 * 60 * 60 * 1000
/** A folder found too big is not looked at again for this long. */
const REFUSED_MS = 10 * 60 * 1000
const NAMES = 10

interface OpenTurn {
  turnId: string
  turn: number
  shadow?: Shadow
  before?: string
  partial?: boolean
  /** Files left out by the folder's ignore rules when the turn started; folders end with `/`. */
  ignored?: string[]
  /** Its recording came too late: the tools may have changed files under it. */
  late?: boolean
  /** Another chat worked in the same folder at the same time, so whose change is whose is not known. */
  shared?: boolean
  gate: Promise<void>
}

interface SessionState {
  /** When the last file that an ended answer still wrote was there. */
  heldUntil?: number
  chain: Promise<unknown>
  open?: OpenTurn | undefined
  /** An Undo or Redo is running: a turn's tools wait for all of it. */
  restoring?: Promise<unknown> | undefined
  data?: Promise<ChatRecords>
  persistent?: boolean
  refusedUntil?: number
}

/** One answer's part of a restore: `source` is what its files become, `expected` how they are if nothing touched them since. */
interface Step { turnId: string; record: TurnRecord; source: string; expected: string; paths: Set<string>; from: string; to: string }

interface Entry { oldMode: string; newMode: string; oldId: string; newId: string; path: string }

const LINK = '120000'
const REPOSITORY = '160000'
const ABSENT = '000000'

/** `git diff-tree -r -z --raw --no-renames` output. */
function parseRaw(raw: string): Entry[] {
  const parts = raw.split('\0')
  const entries: Entry[] = []
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const [oldMode, newMode, oldId, newId] = parts[at]!.slice(1).split(' ')
    entries.push({ oldMode: oldMode!, newMode: newMode!, oldId: oldId!, newId: newId!, path: parts[at + 1]! })
  }
  return entries
}

/** The folders a path lies in, nearest last. */
const parents = (path: string): string[] => path.split('/').slice(0, -1).map((_, at, all) => all.slice(0, at + 1).join('/'))

const within = (a: string, b: string): boolean => a === b || a.startsWith(`${b.replace(/[\\/]$/, '')}/`) || a.startsWith(`${b.replace(/[\\/]$/, '')}\\`)

export class ChangesRecorder {
  private readonly sessions = new Map<string, SessionState>()
  private readonly maxFiles: number
  private readonly maxDiffBytes: number
  private readonly waitMs: { first: number; later: number }
  private readonly now: () => number
  private sweeping: Promise<void> | undefined
  private soon: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly deps: ChangesRecorderDeps) {
    this.maxFiles = deps.maxFiles ?? 500
    this.maxDiffBytes = deps.maxDiffBytes ?? 2 * 1024 * 1024
    this.waitMs = deps.waitMs ?? { first: 10_000, later: 3_000 }
    this.now = deps.now ?? Date.now
  }

  private state(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = { chain: Promise.resolve() }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  private data(sessionId: string): Promise<ChatRecords> {
    const state = this.state(sessionId)
    state.data ??= (async () => {
      const saved = await this.deps.saved?.load(sessionId)
      if (saved !== undefined) state.persistent = true
      return saved ?? { turns: {}, heard: {}, counter: 0 }
    })()
    return state.data
  }

  private async save(sessionId: string): Promise<void> {
    const state = this.state(sessionId)
    if (state.persistent === true) await this.deps.saved?.save(sessionId, await this.data(sessionId))
  }

  private enqueue<T>(sessionId: string, work: () => Promise<T>): Promise<T | undefined> {
    const state = this.state(sessionId)
    const job = state.chain.then(work).catch((error: unknown) => {
      // A folder that is not copied is not a failure.
      if (error instanceof TooBigError) state.refusedUntil = this.now() + REFUSED_MS
      else this.deps.warn(`agents-api: changes of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    })
    state.chain = job
    return job
  }

  /**
   * A top-level turn started: record the folder as it is now.
   * @param turnId - `turn_<seq of turn/start>`.
   */
  start(sessionId: string, turnId: string): void {
    const state = this.state(sessionId)
    const open: OpenTurn = { turnId, turn: 0, gate: Promise.resolve() }
    state.open = open
    const recorded = this.enqueue(sessionId, async () => {
      if ((state.refusedUntil ?? 0) > this.now()) return
      const shadow = await this.deps.target(sessionId)
      if (shadow === undefined) return
      const data = await this.data(sessionId)
      state.persistent = shadow.persistent
      open.turn = ++data.counter
      open.shadow = shadow
      this.markShared(sessionId, open)
      const { tree, partial } = await shadow.snapshot()
      const ignored = await shadow.git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])
      open.ignored = ignored.stdout.split('\0').filter(path => path !== '')
      open.partial = partial || ignored.code !== 0 || ignored.truncated === true
      open.before = tree
      // A new copy may have taken the folder of copies over its cap.
      if (shadow.persistent && data.known !== true) this.sweepSoon()
      data.known = true
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const tooLate = this.data(sessionId).then(data => new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        if (open.before === undefined) open.late = true
        resolve()
      }, data.known === true ? this.waitMs.later : this.waitMs.first)
    }))
    open.gate = Promise.race([recorded.then(() => {}), tooLate]).finally(() => { clearTimeout(timer) })
  }

  private markShared(sessionId: string, open: OpenTurn): void {
    for (const [id, other] of this.sessions) {
      const theirs = other.open
      if (id === sessionId || theirs?.shadow === undefined || theirs.shadow.place !== open.shadow!.place) continue
      if (!within(theirs.shadow.dir, open.shadow!.dir) && !within(open.shadow!.dir, theirs.shadow.dir)) continue
      theirs.shared = true
      open.shared = true
    }
  }

  /** Queues a wait for `work` (a file still being written, such as a browser recording) before the next recording. */
  hold(sessionId: string, work: Promise<unknown>): void {
    if (!this.sessions.has(sessionId)) return
    void this.enqueue(sessionId, async () => {
      await work.catch(() => {})
      this.state(sessionId).heldUntil = Date.now()
    })
  }

  /** The open turn ended: record the folder again and keep a summary when anything changed. */
  end(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    const open = state?.open
    if (state === undefined || open === undefined) return
    state.open = undefined
    const endedAt = Date.now()
    void this.enqueue(sessionId, async () => {
      const { shadow, before } = open
      if (shadow === undefined || before === undefined || open.late === true) return
      const { tree: after, partial } = await shadow.snapshot()
      if (after === before) return
      const numbers = await shadow.git(['diff-tree', '-r', '-z', '--numstat', '--no-renames', before, after])
      if (numbers.code !== 0 || numbers.truncated) throw new Error(`diff-tree failed (exit ${String(numbers.code)})`)
      const raw = await shadow.git(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', before, after])
      const changed = raw.code !== 0 || raw.truncated ? [] : parseRaw(raw.stdout)
      // A file that shows as new only because the answer changed the ignore rules was there before: not its change.
      const ignored = open.ignored ?? []
      const wasThere = new Set(changed.filter(entry => entry.oldMode === ABSENT && ignored.some(name => name.endsWith('/') ? entry.path.startsWith(name) : entry.path === name)).map(entry => entry.path))
      const entries = parseNumstat(numbers.stdout).filter(entry => !wasThere.has(entry.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      if (entries.length === 0) return
      // A repository inside the folder counts as one thing: neither it nor what it turned into is put back.
      const repositories = changed.filter(entry => entry.oldMode === REPOSITORY || entry.newMode === REPOSITORY).map(entry => entry.path)
      const skip = changed.filter(entry => wasThere.has(entry.path) || repositories.some(path => within(entry.path, path))
        || (!shadow.keepsLinks && (entry.oldMode === LINK || entry.newMode === LINK))).map(entry => entry.path)
      // A name that is not text cannot be handed back to git as it was.
      const can = !partial && open.partial !== true && open.shared !== true && changed.length > skip.length && !changed.some(entry => entry.path.includes('\uFFFD'))
      const late = await shadow.writtenSince?.(changed.filter(entry => entry.newMode !== ABSENT && !skip.includes(entry.path)).map(entry => entry.path), Math.max(endedAt, state.heldUntil ?? 0)) ?? []
      const data = await this.data(sessionId)
      data.turns[open.turnId] = {
        place: shadow.place, dir: shadow.dir, before, after, at: this.now(), undo: can ? 'ready' : null,
        ...(skip.length === 0 ? {} : { skip }),
        ...(late.length === 0 ? {} : { late }),
        summary: {
          turn: open.turn,
          files: entries.slice(0, this.maxFiles).map(entry => ({ path: entry.path, display: entry.path, added: entry.added, deleted: entry.deleted, ...(entry.binary ? { binary: true as const } : {}) })),
          total: entries.length,
          added: entries.reduce((sum, entry) => sum + entry.added, 0),
          deleted: entries.reduce((sum, entry) => sum + entry.deleted, 0),
        },
      }
      await this.save(sessionId)
    })
  }

  /** The chat's agent was stopped: a turn that never ended does not stay open. */
  abandon(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (state !== undefined) state.open = undefined
  }

  /** Resolves when a tool of the chat may run: the turn's first recording is made or given up, and no Undo is running. */
  async ready(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    await state?.restoring
    await state?.open?.gate
  }

  /** Resolves when the chat's queued work has settled. */
  async settled(sessionId: string): Promise<void> {
    await this.sessions.get(sessionId)?.chain
  }

  private async record(sessionId: string, turnId: string): Promise<TurnRecord | undefined> {
    await this.settled(sessionId)
    return (await this.data(sessionId)).turns[turnId]
  }

  /** @returns the turn's summary and whether it can be put back, after pending work settles, or `undefined`. */
  async turn(sessionId: string, turnId: string): Promise<{ summary: ChangesSummary; undo: UndoState } | undefined> {
    const record = await this.record(sessionId, turnId)
    return record === undefined ? undefined : { summary: record.summary, undo: this.now() - record.at > KEPT_MS ? null : record.undo }
  }

  /** @returns turn ids with a summary. */
  async list(sessionId: string): Promise<Array<{ turnId: string; summary: ChangesSummary }>> {
    await this.settled(sessionId)
    return Object.entries((await this.data(sessionId)).turns).map(([turnId, record]) => ({ turnId, summary: record.summary }))
  }

  /** The shadow repository that has a record's snapshots, or `undefined` when the chat works elsewhere now. */
  private async shadowOf(sessionId: string, record: TurnRecord): Promise<Shadow | undefined> {
    const shadow = await this.deps.target(sessionId)
    return shadow !== undefined && shadow.place === record.place && shadow.dir === record.dir ? shadow : undefined
  }

  /**
   * One listed file's comparison, read from the snapshots.
   * @returns the diff, or `undefined` when the turn, the index or the snapshots are gone.
   */
  async diff(sessionId: string, turnId: string, index: number, signal: AbortSignal): Promise<FileDiff | undefined> {
    const record = await this.record(sessionId, turnId)
    const file = record?.summary.files[index]
    if (record === undefined || file === undefined) return undefined
    if (file.binary) return { kind: 'binary', path: file.path, display: file.display }
    const shadow = await this.shadowOf(sessionId, record)
    if (shadow === undefined) return undefined
    const out = await shadow.git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U3', record.before, record.after, '--', file.path], { signal, maxBytes: this.maxDiffBytes + 1 })
    if (out.truncated || out.stdout.length > this.maxDiffBytes) return { kind: 'oversized', path: file.path, display: file.display }
    // The snapshots are gone (sandbox stopped or reset): nothing to compare.
    if (out.code !== 0) return undefined
    const parsed = parseUnifiedDiff(out.stdout)
    if (parsed.binary) return { kind: 'binary', path: file.path, display: file.display }
    return { kind: 'text', path: file.path, display: file.display, before: parsed.before, after: parsed.after, hunks: parsed.hunks, coarse: false }
  }

  /** The answers among `turnIds` whose files can still be put back, oldest first, with the folder's repository. */
  private async restorable(sessionId: string, turnIds: readonly string[]): Promise<{ records: Array<[string, TurnRecord]>; shadow: Shadow | undefined }> {
    const data = await this.data(sessionId)
    const found = turnIds.flatMap((turnId): Array<[string, TurnRecord]> => {
      const record = data.turns[turnId]
      return record === undefined || record.undo !== 'ready' || this.now() - record.at > KEPT_MS ? [] : [[turnId, record]]
    }).sort((a, b) => a[1].summary.turn - b[1].summary.turn)
    const shadow = found.length === 0 ? undefined : await this.shadowOf(sessionId, found.at(-1)![1])
    return { records: shadow === undefined ? found : found.filter(([, record]) => record.place === shadow.place && record.dir === shadow.dir), shadow }
  }

  /** @returns what the answers of these turns changed, without those already undone or without a copy. */
  async changed(sessionId: string, turnIds: readonly string[]): Promise<AnswerChanges> {
    await this.settled(sessionId)
    const { records, shadow } = await this.restorable(sessionId, turnIds)
    const files = new Map<string, AnswerChanges['files'][number]>()
    for (const [, record] of records) {
      for (const file of record.summary.files) {
        if (record.skip?.includes(file.path) === true) continue
        const known = files.get(file.path)
        files.set(file.path, { path: file.path, display: file.display, added: (known?.added ?? 0) + file.added, deleted: (known?.deleted ?? 0) + file.deleted })
      }
    }
    return { files: [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1)), total: files.size, canRestore: shadow !== undefined && files.size > 0 }
  }

  /** @returns how many answers one Undo of all of `turnIds` would cover when nobody else changed their files, else 0. */
  async onlyAnswers(sessionId: string, turnIds: readonly string[]): Promise<number> {
    return await this.enqueue(sessionId, async () => {
      const result = await this.apply(sessionId, turnIds, { direction: 'undo', force: false, several: true, dry: true })
      return result.ok ? (await this.restorable(sessionId, turnIds)).records.length : 0
    }) ?? 0
  }

  /**
   * Put a turn's files back (`undo`), or back again (`redo`). All or nothing.
   * @param turns - one turn; several (undo only) puts back what they all changed, leaving out those that cannot be.
   * @param force - also the files that changed since.
   * @param isBusy - whether the chat works now.
   */
  async restore(sessionId: string, turns: string | readonly string[], direction: 'undo' | 'redo', force: boolean, isBusy: () => Promise<boolean>): Promise<RestoreResult> {
    const state = this.state(sessionId)
    if (state.open !== undefined || await isBusy()) return { ok: false, code: 'turn_running' }
    let result: RestoreResult = { ok: false, code: 'blocked', reason: 'The files could not be put back.' }
    const job = this.enqueue(sessionId, async () => {
      try {
        const several = typeof turns !== 'string'
        result = state.open !== undefined || await isBusy() ? { ok: false, code: 'turn_running' }
          : await this.apply(sessionId, several ? turns : [turns], { direction, force, several })
      } catch (error: unknown) {
        if (error instanceof TooBigError) result = { ok: false, code: 'blocked', reason: 'The folder is too big now.' }
        throw error
      }
    })
    state.restoring = job
    await job
    if (state.restoring === job) state.restoring = undefined
    return result
  }

  private async apply(sessionId: string, turnIds: readonly string[], { direction, force, several, dry = false }: { direction: 'undo' | 'redo'; force: boolean; several: boolean; dry?: boolean }): Promise<RestoreResult> {
    const data = await this.data(sessionId)
    let records: Array<[string, TurnRecord]>
    let shadow: Shadow | undefined
    if (several) {
      ({ records, shadow } = await this.restorable(sessionId, turnIds))
      if (records.length === 0) return { ok: true }
    } else {
      const record = data.turns[turnIds[0]!]
      if (record === undefined || record.undo === null || this.now() - record.at > KEPT_MS) return { ok: false, code: 'gone' }
      // Asked twice: it is as wanted already.
      if (record.undo === (direction === 'undo' ? 'undone' : 'ready')) return { ok: true }
      records = [[turnIds[0]!, record]]
      shadow = await this.shadowOf(sessionId, record)
    }
    if (shadow === undefined) return { ok: false, code: 'gone' }
    // Newest first.
    const steps: Step[] = records.map(([turnId, record]): Step => {
      const [source, expected] = direction === 'undo' ? [record.before, record.after] : [record.undone!.from, record.undone!.to]
      return { turnId, record, source, expected, paths: new Set(), from: '', to: '' }
    }).reverse()
    for (const step of steps) for (const tree of [step.source, step.expected]) if ((await shadow.git(['cat-file', '-e', tree])).code !== 0) return { ok: false, code: 'gone' }
    const now = await shadow.snapshot()
    if (now.partial) return { ok: false, code: 'blocked', reason: 'A file in the folder could not be read.' }
    const current = now.tree
    const diff = async (from: string, to: string): Promise<Entry[]> => {
      const out = await shadow.git(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', from, to])
      if (out.code !== 0 || out.truncated) throw new Error(`diff-tree failed (exit ${String(out.code)})`)
      return parseRaw(out.stdout)
    }
    for (const step of steps) {
      const skip = new Set(step.record.skip ?? [])
      step.paths = new Set((await diff(step.source, step.expected)).map(entry => entry.path).filter(path => !skip.has(path)))
    }
    const build = async (args: string[], input?: string): Promise<string> => {
      const out = await shadow.git(args, { index: 'restore', ...(input === undefined ? {} : { input }) })
      if (out.code !== 0) throw new Error(`${args[0]!} failed: ${out.stderr.trim().slice(0, 200)}`)
      return out.stdout.trim()
    }
    const zero = '0'.repeat(current.length)
    let target = current
    for (const step of steps) {
      step.from = target
      const entries = (await diff(step.source, target)).filter(entry => step.paths.has(entry.path) && entry.oldMode !== REPOSITORY && entry.newMode !== REPOSITORY)
      // Removals first, so that a file can take a folder's place and the other way round.
      const lines = entries.sort((a, b) => Number(a.oldMode !== ABSENT) - Number(b.oldMode !== ABSENT))
        .map(entry => entry.oldMode === ABSENT ? `0 ${zero}\t${entry.path}\0` : `${entry.oldMode} ${entry.oldId}\t${entry.path}\0`)
      if (lines.length > 0) {
        await build(['read-tree', target])
        await build(['update-index', '-z', '--index-info'], lines.join(''))
        target = await build(['write-tree'])
      }
      step.to = target
    }
    const differs = target === current ? [] : await diff(target, current)
    if (!force) {
      // Changed by someone else: since the newest answer that touched it, or between two of them.
      const changedSince = new Set<string>()
      const newer = new Map<string, string>()
      for (const step of steps) {
        if (direction === 'undo') for (const path of step.record.late ?? []) changedSince.add(path)
        const after = new Map<string, Set<string>>()
        for (const path of step.paths) {
          const next = newer.get(path) ?? current
          let since = after.get(next)
          if (since === undefined) after.set(next, since = new Set((await diff(step.expected, next)).map(entry => entry.path)))
          if (since.has(path)) changedSince.add(path)
          newer.set(path, step.source)
        }
      }
      const set = new Set(newer.keys())
      const folders = new Set([...set].flatMap(parents))
      const conflicts = new Set(differs.map(entry => entry.path).filter(path => changedSince.has(path)))
      // A file that became a folder, or a folder that became a file, since.
      for (const path of (await diff(steps[0]!.expected, current)).map(entry => entry.path)) {
        if (!set.has(path) && (folders.has(path) || parents(path).some(parent => set.has(parent)))) conflicts.add(path)
      }
      if (conflicts.size > 0) return { ok: false, code: 'files_changed', files: [...conflicts].sort() }
    }
    if (dry) return { ok: true }
    if (target !== current) {
      const giveBack = await shadow.keepModes?.(differs.map(entry => entry.path))
      // Git checks every file before it writes the first: a file in the way stops all of it.
      const moved = await shadow.git(['read-tree', '-m', '-u', current, target], { timeoutMs: 120_000 })
      if (moved.code !== 0) {
        this.deps.warn(`agents-api: changes of ${sessionId}: ${moved.stderr.trim().slice(0, 300)}`)
        return { ok: false, code: 'blocked', reason: 'A file that is not in the copy is in the way.' }
      }
      await giveBack?.()
    }
    const did = direction === 'undo' ? 'undone' : 'redone'
    for (const { turnId, record, from, to } of steps) {
      record.undo = direction === 'undo' ? 'undone' : 'ready'
      record.undone = direction === 'undo' ? { from, to } : undefined
      const names = from === to ? [] : (await diff(from, to)).map(entry => entry.path)
      // Undone and done again before the agent heard of it: nothing happened, as far as it goes.
      if (data.heard[turnId] !== undefined && data.heard[turnId].did !== did) delete data.heard[turnId]
      else if (names.length > 0) data.heard[turnId] = { did, names }
    }
    await this.save(sessionId)
    return { ok: true }
  }

  /**
   * The chat went back to before these turns: what was done with their files is no news any more.
   * @param left - their files were left as they are, which the agent is to hear.
   */
  async rewound(sessionId: string, turnIds: readonly string[], left: boolean): Promise<void> {
    await this.enqueue(sessionId, async () => {
      const data = await this.data(sessionId)
      for (const turnId of turnIds) delete data.heard[turnId]
      if (left) data.left = true
      await this.save(sessionId)
    })
  }

  /**
   * What the person did with the files since the agent last heard.
   * @returns the sentence and a `commit` that marks it told; `undefined` when there is nothing to say.
   */
  async takeHeard(sessionId: string): Promise<{ text: string; commit(): Promise<void> } | undefined> {
    const data = await this.data(sessionId)
    const told = Object.entries(data.heard)
    const left = data.left === true
    if (told.length === 0 && !left) return undefined
    const list = (did: 'undone' | 'redone'): string | undefined => {
      const names = [...new Set(told.flatMap(([, one]) => one.did === did ? one.names : []))]
      if (names.length === 0) return undefined
      // A name is data: quoted, so that it cannot read as more of the sentence.
      return `${names.slice(0, NAMES).map(name => JSON.stringify(name)).join(', ')}${names.length > NAMES ? ` and ${String(names.length - NAMES)} more` : ''}`
    }
    const undone = list('undone')
    const redone = list('redone')
    return {
      text: [
        ...(undone === undefined ? [] : [`The person put back the files that your answer changed: ${undone}.`]),
        ...(redone === undefined ? [] : [`The person brought your answer's changes back to these files: ${redone}.`]),
        ...(left ? ['The files may still hold changes from messages that were taken back.'] : []),
      ].join(' '),
      commit: async () => {
        for (const [turnId, one] of told) if (data.heard[turnId] === one) delete data.heard[turnId]
        if (left) delete data.left
        await this.save(sessionId)
      },
    }
  }

  private sweepSoon(): void {
    if (this.soon !== undefined) return
    this.soon = setTimeout(() => {
      this.soon = undefined
      void this.sweep().catch((error: unknown) => { this.deps.warn(`agents-api: could not remove old copies of files: ${error instanceof Error ? error.message : String(error)}`) })
    }, this.deps.sweepSoonMs ?? 1_000)
    this.soon.unref()
  }

  /** Records older than 14 days go, with the repositories nobody needs any more; then what is over the cap. */
  sweep(): Promise<void> {
    this.sweeping ??= this.clean().finally(() => { this.sweeping = undefined })
    return this.sweeping
  }

  private async clean(): Promise<void> {
    const before = this.now() - KEPT_MS
    for (const [sessionId, state] of this.sessions) {
      if (state.data === undefined || state.open !== undefined) continue
      await this.enqueue(sessionId, async () => {
        const data = await this.data(sessionId)
        for (const [turnId, record] of Object.entries(data.turns)) if (record.at < before) delete data.turns[turnId]
        await this.save(sessionId)
      })
    }
    await this.deps.saved?.sweep(before, (id, remove) => this.take(id, remove))
  }

  /** Removes one chat's copies and what is held of them, unless a turn of it is open or an Undo runs. */
  private async take(name: string, remove: () => Promise<void>): Promise<void> {
    const found = [...this.sessions].find(([sessionId]) => safeName(sessionId) === name)
    if (found === undefined) return remove()
    const [sessionId, state] = found
    const inUse = (): boolean => state.open !== undefined || state.restoring !== undefined
    if (inUse()) return
    await this.enqueue(sessionId, async () => {
      if (inUse()) return
      await remove()
      delete state.data
    })
  }

  /** Drop what is held in memory about a session (it was deleted). */
  forget(sessionId: string): void {
    this.sessions.delete(sessionId)
  }
}
