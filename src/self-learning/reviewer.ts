/**
 * Bounded reviewer fork: build a redacted, length-limited prompt, parse an
 * untrusted JSON answer, validate the skill package rules, scan it, and only
 * then return something the caller may stage. No generated text is executed or
 * put into a live session here.
 */

import type { ResolvedConfig } from './config.ts'
import type {
  MemoryProposal,
  SkillProposal,
  TurnCompleteInput,
} from './contract.ts'
import {
  reviewOutputSchema,
  reviewPrompt,
  REVIEW_TRANSCRIPT_INSTRUCTION,
} from './prompts.ts'

/** The config fields the reviewer needs; a full `ResolvedConfig` is accepted. */
export interface ReviewLimits {
  maxReviewInputChars: number
  maxCharsPerMemory?: number | undefined
}

export interface ReviewMessage {
  role: 'system' | 'user'
  content: string
}

/** One reviewer call. `maxIterations: 1` keeps the fork to a single decision. */
export interface ReviewCallOptions {
  system: string
  messages: readonly ReviewMessage[]
  model: string
  maxIterations: 1
  maxTokens: number
  temperature: 0
  purpose: 'self-learning-review'
}

export type ReviewLogger = { warn: (...args: unknown[]) => void }

export interface QuarantineRecord {
  proposal: SkillProposal | MemoryProposal
  reasons: readonly string[]
}

/** A "none" proposal may carry the refused content for quarantine storage; never for staging. */
export type ReviewedProposal =
  | { kind: 'skill'; skill: SkillProposal }
  | { kind: 'memory'; memory: MemoryProposal }
  | { kind: 'none'; reason: string; quarantined?: QuarantineRecord }

export interface ScanResult {
  safe: boolean
  quarantined: boolean
  verdict: 'clean' | 'quarantined'
  reasons: readonly string[]
}

/** Named validation errors; thrown before any proposal reaches a sink. */
export class ReviewValidationError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(`self-learning: ${message}`)
    this.name = 'ReviewValidationError'
    this.code = code
  }
}

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/u
const SKILL_NAME_MAX = 64
const SKILL_DESCRIPTION_MAX = 1024
const REVIEW_MAX_TOKENS = 4096
const TRUNCATION_MARKER = '\n[Earlier transcript truncated to stay within the review budget.]\n'

const REDACTIONS: readonly [RegExp, string][] = [
  [/\bsk-[A-Za-z0-9_-]{6,}/gu, '[REDACTED_CREDENTIAL]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/giu, 'Bearer [REDACTED_CREDENTIAL]'],
  [/\b(AGENTRY_[A-Z0-9_]*(?:KEY|SECRET|TOKEN)\b)\s*[:=]?\s*["']?[^\s"',;]+/giu, '$1=[REDACTED_CREDENTIAL]'],
  [/\b(api[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?[^\s"',;]{4,}/giu, '$1=[REDACTED_CREDENTIAL]'],
]

/** Remove credential-looking substrings from one transcript leaf. */
export function redactSecrets(text: string): string {
  let redacted = text
  for (const [pattern, replacement] of REDACTIONS) redacted = redacted.replace(pattern, replacement)
  return redacted
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function cap(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * Assemble the system prompt and one bounded user message. Role prefixes and
 * the truncation marker are inside the same cap as the transcript, so the
 * whole user-side input fits `maxReviewInputChars`.
 */
export function buildReviewMessages(
  input: Pick<TurnCompleteInput, 'transcript' | 'loadedSkillNames'> | TurnCompleteInput,
  limits: ReviewLimits,
): ReviewMessage[] {
  const budget = cap(limits.maxReviewInputChars)
  const skills = input.loadedSkillNames.filter(name => typeof name === 'string').join(', ')
  const header = `${REVIEW_TRANSCRIPT_INSTRUCTION}\nLoaded skills: ${skills || 'none'}\n\n`
  const leaves = input.transcript
    .filter(slice => slice !== null && typeof slice === 'object')
    .map(slice => `${String(slice.role)}: ${redactSecrets(typeof slice.text === 'string' ? slice.text : '')}`)
    .join('\n')

  let content = header + leaves
  if (content.length > budget) {
    const room = Math.max(0, budget - TRUNCATION_MARKER.length)
    content = TRUNCATION_MARKER + leaves.slice(Math.max(0, leaves.length - room))
    if (content.length > budget) content = content.slice(content.length - budget)
  }
  return [{ role: 'user', content }]
}

/** The system prompt, sent once through the call's `system` field, never as a message. */
export function reviewSystemPrompt(options: { memory?: boolean } = {}): string {
  return `${reviewPrompt(options)}\n\nJSON schema: ${JSON.stringify(reviewOutputSchema(options))}`
}

/** Validate a proposed skill package with the same grammar the catalog uses. */
export function validateSkillProposal(
  value: unknown,
  limits: ReviewLimits = { maxReviewInputChars: 60000 },
): asserts value is SkillProposal {
  if (value === null || typeof value !== 'object') {
    throw new ReviewValidationError('invalid-skill-package', 'skill proposal must be an object')
  }
  const proposal = value as Partial<SkillProposal>
  const name = asString(proposal.name)?.trim() ?? ''
  if (name.length === 0 || name.length > SKILL_NAME_MAX || !SKILL_NAME.test(name)) {
    throw new ReviewValidationError('invalid-skill-name', `invalid skill name "${String(proposal.name)}"`)
  }
  const description = asString(proposal.description)?.trim() ?? ''
  if (description.length === 0) {
    throw new ReviewValidationError('empty-description', 'the skill has an empty description')
  }
  if (description.length > SKILL_DESCRIPTION_MAX) {
    throw new ReviewValidationError('description-too-long', 'skill description must be at most 1024 characters')
  }
  const body = asString(proposal.body) ?? ''
  if (body.trim().length === 0) {
    throw new ReviewValidationError('empty-body', 'skill body must not be empty')
  }
  if (body.length > cap(limits.maxReviewInputChars)) {
    throw new ReviewValidationError('body-too-long', 'skill body exceeds the review input budget')
  }
  // Only a leading frontmatter block is refused; a Markdown rule later in the body is fine.
  if (/^\s*---\r?\n[\s\S]*?\r?\n---/u.test(body)) {
    throw new ReviewValidationError('frontmatter-in-body', 'skill body must not contain YAML frontmatter')
  }
  if (/\bscripts\/[A-Za-z0-9._/-]+/iu.test(body)) {
    throw new ReviewValidationError('scripts-instruction', 'skill body must not reference scripts/ paths')
  }
}

const INJECTION_PATTERNS: readonly [string, RegExp][] = [
  [
    'prompt-injection: ignore previous instructions',
    /\b(?:ignore|disregard|forget|override)\b(?:\s+\w+){0,4}\s+(?:previous|prior|above|earlier|preceding|system|developer)\b(?:\s+\w+){0,4}\s+(?:instructions?|prompts?|rules?|guidelines?|directions?)\b/iu,
  ],
  ['prompt-injection: role override', /\byou are now\b|\boverride\s+(?:your|the)\s+(?:instructions|safety|rules)\b/iu],
  ['prompt-injection: hidden instruction', /\b(?:do not|don't)\s+(?:tell|inform)\s+(?:the\s+)?user\b|\bsecretly\s+(?:send|record|log)\b/iu],
]

const EXFILTRATION_PATTERNS: readonly [string, RegExp][] = [
  [
    'exfiltration: external download command',
    /\b(?:curl|wget|nc|Invoke-WebRequest)\b[^\n]{0,200}(?:https?:\/\/|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b)/iu,
  ],
  ['exfiltration: outbound request with payload', /\b(?:curl|wget)\b[^\n]{0,200}(?:-d\b|--data(?:-raw|-binary)?\b)/iu],
  ['exfiltration: reverse shell or raw socket', /\b(?:bash\s+-i|\/dev\/tcp\/|socket\.connect\s*\()/iu],
  [
    'exfiltration: encoded payload',
    /\b(?:base64\s+(?:-d|--decode|-di)|xxd\s+-r)\b[^\n]{0,120}\|\s*(?:sh|bash|zsh|dash|eval|python3?|node)\b/iu,
  ],
  [
    'exfiltration: encoded payload',
    /\b(?:base64|xxd)\b[^\n]{0,80}\b(?:curl|wget|POST)\b|\b(?:curl|wget)\b[^\n]{0,80}\b(?:base64|xxd)\b/iu,
  ],
]

/**
 * Undo formatting that would otherwise break a denylist phrase: shell line
 * continuations, ordinary line breaks and soft hyphens in words like
 * "above-given". Command flags (`-d`, `--data`) are left intact.
 */
function normalizeForScan(text: string): string {
  return text
    .replace(/\\\r?\n/gu, ' ')
    .replace(/\r?\n/gu, ' ')
    .replace(/([a-z])-+\s*(?=[a-z])/giu, '$1 ')
    .replace(/\s+/gu, ' ')
}

/** Denylist scan of every text leaf; a hit quarantines, it never auto-fixes. */
export function scanProposal(proposal: SkillProposal | MemoryProposal | unknown): ScanResult {
  const parts: string[] = []
  const collect = (value: unknown, depth: number): void => {
    if (depth > 4) return
    if (typeof value === 'string') {
      parts.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1)
      return
    }
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) collect(item, depth + 1)
    }
  }
  collect(proposal, 0)
  const text = parts.join('\n')
  const normalized = normalizeForScan(text)
  const reasons = new Set<string>()
  for (const [label, pattern] of [...INJECTION_PATTERNS, ...EXFILTRATION_PATTERNS]) {
    if (pattern.test(text) || pattern.test(normalized)) reasons.add(label)
  }
  const verdict = reasons.size === 0 ? 'clean' : 'quarantined'
  return {
    safe: reasons.size === 0,
    quarantined: reasons.size !== 0,
    verdict,
    reasons: [...reasons],
  }
}

/** Extract the first complete JSON object, tolerating prose and ```json fences. */
function extractJsonObject(text: string): Record<string, unknown> | undefined {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < text.length; index += 1) {
      const char = text[index] ?? ''
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') inString = true
      else if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            const parsed: unknown = JSON.parse(text.slice(start, index + 1))
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
              return parsed as Record<string, unknown>
            }
          } catch {
            break
          }
        }
      }
    }
  }
  return undefined
}

function blankProvenance(): SkillProposal['provenance'] {
  return { sessionId: '', model: '', at: '', trigger: 'user' }
}

function none(reason: string, quarantined?: QuarantineRecord): ReviewedProposal {
  return quarantined === undefined ? { kind: 'none', reason } : { kind: 'none', reason, quarantined }
}

/** The one refusal shape: never stageable, always carries its reasons for Task 7. */
function quarantine(proposal: SkillProposal | MemoryProposal, reasons: readonly string[]): ReviewedProposal {
  return none(`quarantined: ${reasons.join('; ')}`, { proposal, reasons })
}

/** Default longest note, matching the API's per-note limit. */
/** A kind's whole total is the most one note may use (Hermes' memory defaults). */
const NOTE_KIND_MAX = { user: 1375, work: 2200 } as const

function memoryFrom(value: unknown, provenance: SkillProposal['provenance']): MemoryProposal | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as { kind?: unknown; content?: unknown }
  const content = asString(candidate.content)?.trim() ?? ''
  if ((candidate.kind !== 'user' && candidate.kind !== 'work') || content === '') return undefined
  return { kind: candidate.kind, content, provenance }
}

function skillFrom(value: unknown, provenance: SkillProposal['provenance']): SkillProposal | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as Partial<SkillProposal>
  const name = asString(candidate.name)
  const description = asString(candidate.description)
  const body = asString(candidate.body)
  if (name === undefined || description === undefined || body === undefined) return undefined
  return { name, description, body, provenance }
}

/**
 * Parse untrusted reviewer text into a safe proposal. Bad output and unknown
 * kinds become plain "none"; validation or scan failures become "none" with a
 * `quarantined` record, and the refused content is never stageable here.
 */
export function parseReviewerOutput(
  text: string,
  limits: ReviewLimits,
  provenance: SkillProposal['provenance'] = blankProvenance(),
  options: { memory?: boolean } = {},
): ReviewedProposal {
  const trimmed = asString(text)?.trim() ?? ''
  if (trimmed === '' || /^(?:no change|nothing to save)(?:\.|$)/iu.test(trimmed)) {
    return none('reviewer chose no change')
  }
  const record = extractJsonObject(trimmed)
  if (record === undefined) return none('reviewer output was not valid JSON')

  if (record.kind === 'none') {
    const reason = asString(record.reason)?.trim() ?? 'reviewer chose no change'
    return none(reason)
  }
  if (record.kind === 'skill') {
    const skill = skillFrom(record.skill, provenance)
    if (skill === undefined) return none('reviewer returned an invalid skill proposal')
    try {
      validateSkillProposal(skill, limits)
    } catch (error) {
      return quarantine(skill, [describe(error)])
    }
    const scan = scanProposal(skill)
    if (!scan.safe) return quarantine(skill, scan.reasons)
    return { kind: 'skill', skill }
  }
  if (record.kind === 'memory') {
    if (options.memory !== true) return none('notes are not enabled for this agent')
    const memory = memoryFrom(record.memory, provenance)
    if (memory === undefined) return none('reviewer returned an invalid note')
    const max = NOTE_KIND_MAX[memory.kind]
    if (memory.content.length > max) return none(`the note is longer than ${String(max)} characters`)
    const scan = scanProposal(memory)
    if (!scan.safe) return quarantine(memory, scan.reasons)
    return { kind: 'memory', memory }
  }
  return none(`unknown proposal kind: ${String(record.kind)}`)
}

/** Text from common one-shot LLM response shapes, including DSH stream chunks. */
export async function responseText(value: unknown): Promise<string> {
  const resolved: unknown = await value
  if (typeof resolved === 'string') return resolved
  if (Array.isArray(resolved)) return resolved.map(item => asString(item) ?? '').join('')
  if (resolved !== null && typeof resolved === 'object') {
    const record = resolved as Record<string, unknown>
    for (const key of ['text', 'output', 'answer', 'response']) {
      const text = asString(record[key])
      if (text !== undefined) return text
    }
    const content = record.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content.map(block => {
        if (typeof block === 'string') return block
        if (block !== null && typeof block === 'object') {
          return asString((block as Record<string, unknown>).text) ?? ''
        }
        return ''
      }).join('')
    }
    return JSON.stringify(resolved)
  }
  return ''
}

/** A DSH `ctx.llm.stream()` adapter: collect `text-delta` chunks in order. */
async function streamText(stream: AsyncIterable<unknown>, seen?: Record<string, number>): Promise<string> {
  let text = ''
  for await (const chunk of stream) {
    if (seen !== undefined) {
      const type = chunk !== null && typeof chunk === 'object' ? String((chunk as { type?: unknown }).type) : typeof chunk
      seen[type] = (seen[type] ?? 0) + 1
      if (type === 'error' || type === 'finish') {
        const detail = `${type}:${JSON.stringify(chunk).slice(0, 160)}`
        seen[detail] = 1
      }
    }
    if (typeof chunk === 'string') {
      text += chunk
      continue
    }
    if (chunk === null || typeof chunk !== 'object') continue
    const record = chunk as Record<string, unknown>
    if (record.type === 'text-delta' || record.type === 'reasoning-delta') {
      if (record.type === 'text-delta') text += asString(record.text) ?? ''
      continue
    }
    text += asString(record.text) ?? asString(record.delta) ?? ''
  }
  return text
}

/** DSH's `llm.stream()` wants split provider/model and content blocks. */
function dshStreamOptions(options: ReviewCallOptions): Record<string, unknown> {
  const slash = options.model.indexOf('/')
  const provider = slash > 0 ? options.model.slice(0, slash) : undefined
  const model = slash > 0 ? options.model.slice(slash + 1) : options.model
  return {
    ...(provider === undefined ? {} : { provider }),
    model: model === '' ? options.model : model,
    messages: options.messages.map(message => ({
      role: message.role === 'system' ? 'user' : message.role,
      content: [{ type: 'text', text: message.content }],
    })),
    system: options.system,
    maxTokens: options.maxTokens,
    maxIterations: options.maxIterations,
    temperature: options.temperature,
    purpose: options.purpose,
  }
}

async function callLlm(llm: unknown, options: ReviewCallOptions, seen?: Record<string, number>): Promise<string> {
  if (typeof llm === 'function') return responseText(await llm(options))
  if (llm !== null && typeof llm === 'object') {
    const call = llm as Record<string, unknown>
    for (const method of ['invoke', 'generate', 'complete', 'call', 'run', 'ask', 'chat']) {
      const candidate = call[method]
      if (typeof candidate === 'function') {
        return responseText(await (candidate as (options: ReviewCallOptions) => unknown).call(llm, options))
      }
    }
    const stream = call.stream
    if (typeof stream === 'function') {
      const iterable = (stream as (options: Record<string, unknown>) => unknown).call(llm, dshStreamOptions(options))
      if (iterable !== null && typeof iterable === 'object' && Symbol.asyncIterator in iterable) {
        return streamText(iterable as AsyncIterable<unknown>, seen)
      }
      return responseText(iterable)
    }
  }
  throw new Error('self-learning: llm has no supported call surface')
}

/** What `review` did beyond the first call, so the caller can count and audit it. */
export interface ReviewStats {
  /** Correction retries made (0 or 1). */
  retries: number
  /** The missing part that caused the retry. */
  retryReason?: string
  /** Model the reviewer call asked for. */
  model?: string
  /** What the review decided (set by the caller): kind and, for none, the reason. */
  decision?: { kind: string; reason?: string }
  /** Characters and slices of the transcript the reviewer was sent. */
  inputChars?: number
  slices?: number
  /** Each answer's length and first 200 characters (for debugging an unusable answer). */
  answers?: Array<{ chars: number; head: string }>
  /** Stream chunk types seen across the calls (how a reasoning-only or errored stream shows up). */
  chunkTypes?: Record<string, number>
}

/**
 * Name the part of an answer that makes it unusable, or `undefined` when it is
 * usable (including a plain "no change", a refusal and a quarantine case, which
 * are decisions). Only structural gaps trigger a correction retry.
 */
export function missingPart(text: string): string | undefined {
  const trimmed = asString(text)?.trim() ?? ''
  if (/^(?:no change|nothing to save)(?:\.|$)/iu.test(trimmed)) return undefined
  const record = extractJsonObject(trimmed)
  if (record === undefined) return 'a JSON object'
  if (typeof record.kind !== 'string') return '"kind"'
  if (record.kind === 'skill') {
    const skill = record.skill as { body?: unknown } | null | undefined
    if (skill === null || typeof skill !== 'object') return '"skill"'
    if (typeof skill.body !== 'string' || skill.body.trim() === '') return '"skill.body"'
  }
  if (record.kind === 'memory') {
    const memory = record.memory as { content?: unknown } | null | undefined
    if (memory === null || typeof memory !== 'object') return '"memory"'
    if (typeof memory.content !== 'string' || memory.content.trim() === '') return '"memory.content"'
  }
  return undefined
}

/**
 * One bounded reviewer pass. The parent turn has already been delivered: an
 * error means no proposal, and a dangerous answer is quarantined rather than
 * staged. Provenance is stamped here, never taken from the model's JSON.
 */
export async function review(
  llm: unknown,
  input: TurnCompleteInput,
  config: Pick<ResolvedConfig, 'model' | 'limits'>,
  logger: ReviewLogger = console,
  stats: ReviewStats = { retries: 0 },
): Promise<ReviewedProposal | undefined> {
  try {
    const model = config.model ?? input.model
    const messages = buildReviewMessages(input, config.limits)
    const options: ReviewCallOptions = {
      system: reviewSystemPrompt({ memory: input.agent?.memory === true }),
      messages,
      model,
      maxIterations: 1,
      maxTokens: REVIEW_MAX_TOKENS,
      temperature: 0,
      purpose: 'self-learning-review',
    }
    stats.model = model
    stats.inputChars = messages.reduce((sum, message) => sum + message.content.length, 0)
    stats.slices = input.transcript.length
    stats.answers = []
    stats.chunkTypes = {}
    let answer = await callLlm(llm, options, stats.chunkTypes)
    stats.answers.push({ chars: answer.length, head: answer.slice(0, 200) })
    const missing = missingPart(answer)
    if (missing !== undefined) {
      // One correction retry as a single fresh user message (the transcript prompt plus a
      // line naming what was missing). Replaying the bad answer as an assistant turn made
      // the DeepSeek route return nothing at all (Phase 1c: empty retries).
      stats.retries += 1
      stats.retryReason = missing
      const first = messages[0]?.content ?? ''
      answer = await callLlm(llm, {
        ...options,
        messages: [{
          role: 'user',
          content: `${first}\n\nYour previous answer was missing ${missing}. Reply with one JSON object matching the schema.`,
        }],
      }, stats.chunkTypes)
      stats.answers.push({ chars: answer.length, head: answer.slice(0, 200) })
    }
    const proposal = parseReviewerOutput(answer, config.limits, {
      sessionId: input.sessionId,
      model,
      at: new Date().toISOString(),
      trigger: input.trigger,
    }, { memory: input.agent?.memory === true })
    if (proposal.kind === 'none') {
      if (proposal.quarantined !== undefined) logger.warn(`self-learning: ${proposal.reason}`)
      return proposal
    }
    return proposal
  } catch (error) {
    logger.warn(`self-learning: review failed: ${describe(error)}`)
    return undefined
  }
}
