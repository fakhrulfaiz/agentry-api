/**
 * Skill staging for the self-learning plugin.
 *
 * A clean reviewer proposal goes to the optional `learningSkillSink` service
 * when the host provides one; otherwise this filesystem sink writes a *pending*
 * draft under the principal's learning directory. Refused proposals are always
 * quarantined locally: they are never handed to a staging service, written as a
 * draft, activated, or registered as a live skill.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { stringify } from 'yaml'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentLearningTarget, LearningNoteSink, LearningPrincipal, LearningSkillSink, MemoryProposal, NoteSinkResult, SkillProposal, SkillSinkResult } from './contract.ts'
import type { QuarantineRecord } from './reviewer.ts'
import { principalRoot, type LearningStore } from './store.ts'

/** A clean skill, or a refusal that may only be stored for human review. */
export type StageProposal =
  | SkillProposal
  | QuarantineRecord
  | { quarantined: QuarantineRecord }
  | { kind: 'none'; reason: string; quarantined: QuarantineRecord }

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/u

/** Extract a refusal from any of the shapes the reviewer may hand us. */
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

/** The same minimal frontmatter `packageFromEditor` builds, without importing API internals. */
function skillText(skill: SkillProposal): string {
  const head = stringify({ name: skill.name.trim(), description: skill.description.trim() }).trimEnd()
  return `---\n${head}\n---\n\n${skill.body.trim()}\n`
}

function quarantineText(record: QuarantineRecord): string {
  const content = 'name' in record.proposal ? skillText(record.proposal) : `${record.proposal.kind}: ${record.proposal.content}\n`
  return `# Quarantined self-learning proposal\n\nReasons: ${record.reasons.join('; ')}\n\nRefused content (never staged):\n\n${content}`
}

async function fileExists(file: string): Promise<boolean> {
  return stat(file).then(() => true, () => false)
}

/** Write to a fresh temporary file in the same directory, then rename over the target. */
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

/** Serialize the read-then-write that keeps a duplicate name from clobbering its first draft. */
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

type ReflectiveContext = {
  reflect?: { _getImpl?: (name: string, strict?: boolean) => unknown }
  get?: (name: string, strict?: boolean) => unknown
}

/**
 * Absence is only either a reflection lookup that says "not provided" or a
 * non-strict `ctx.get` that returns undefined. A throwing lookup is a failure,
 * not absence: it must never be swallowed into a silent filesystem draft.
 */
function providedService<T extends { stage?: unknown }>(ctx: Context, name: 'learningSkillSink' | 'learningNoteSink'): T | undefined {
  const host = ctx as ReflectiveContext
  let absence: boolean | undefined
  try {
    if (typeof host.reflect?._getImpl === 'function') {
      absence = host.reflect._getImpl(name, false) === undefined
    }
  } catch {
    absence = undefined
  }
  if (absence === true) return undefined
  if (typeof host.get !== 'function') return undefined

  const provided = host.get(name, false)
  if (provided === undefined || provided === null) return undefined
  if (typeof (provided as { stage?: unknown }).stage !== 'function') {
    throw new Error(`self-learning: ${name} has no stage()`)
  }
  return provided as T
}

const providedSink = (ctx: Context): LearningSkillSink | undefined => providedService<LearningSkillSink>(ctx, 'learningSkillSink')
const providedNoteSink = (ctx: Context): LearningNoteSink | undefined => providedService<LearningNoteSink>(ctx, 'learningNoteSink')

/** Native filesystem sink: only pending drafts, plus quarantine for refusals. */
export function createSkillSink(ctx: Context, store: LearningStore): {
  stage(principal: LearningPrincipal, proposal: StageProposal, target?: AgentLearningTarget): Promise<SkillSinkResult>
  /** A clean note goes to the host's `learningNoteSink`; with none (a plain profile) it is dropped, never written as a file. */
  stageNote(principal: LearningPrincipal, note: MemoryProposal, target: AgentLearningTarget): Promise<NoteSinkResult | undefined>
} {
  const withLock = lockMap()

  const filesystemSink = {
    async write(principal: LearningPrincipal, value: StageProposal): Promise<SkillSinkResult> {
      const id = randomUUID()
      const refusal = quarantineOf(value)
      if (refusal !== undefined) {
        const dir = join(principalRoot(store.root, principal), 'skills', '.quarantine')
        const location = join(dir, `${id}.md`)
        await writeAtomic(location, quarantineText(refusal))
        await store.insertProposal(principal, refusal.proposal, { id, status: 'quarantined', location })
        return { id, location }
      }

      const skill = skillOf(value)
      if (skill === undefined) throw new Error('self-learning: no stageable skill proposal')
      const skillDir = join(principalRoot(store.root, principal), 'skills', skill.name)
      return withLock(skillDir, async () => {
        const first = join(skillDir, 'SKILL.md')
        let location = first
        if (await fileExists(first)) {
          // The first draft keeps SKILL.md; later proposals get their own file.
          location = join(skillDir, `SKILL.${id}.md`)
          await writeAtomic(location, skillText(skill))
        } else {
          location = (await store.writePendingSkill(principal, skill, id)).location
        }
        await store.insertProposal(principal, skill, { id, status: 'pending', location })
        return { id, location }
      })
    },
  }

  return {
    async stage(principal: LearningPrincipal, proposal: StageProposal, target?: AgentLearningTarget): Promise<SkillSinkResult> {
      // Only a validated, clean skill may reach a host staging service.
      if (quarantineOf(proposal) === undefined) {
        const skill = skillOf(proposal)
        const service = providedSink(ctx)
        if (service !== undefined && skill !== undefined) return service.stage(principal, skill, target)
      }
      return filesystemSink.write(principal, proposal)
    },
    async stageNote(principal: LearningPrincipal, note: MemoryProposal, target: AgentLearningTarget): Promise<NoteSinkResult | undefined> {
      return providedNoteSink(ctx)?.stage(principal, note, target)
    },
  }
}
