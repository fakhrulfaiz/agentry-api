/**
 * The Claude Code adapter: `claude -p --output-format stream-json`, the task on stdin, the owner's sign-in token in
 * `CLAUDE_CODE_OAUTH_TOKEN` for this one process.
 */
import type { LivePiece } from './live-words.ts'
import type { CodingAdapter, RunIo, RunInput, RunOutcome } from './adapter.ts'
import { readKey, type KeyName } from './keys.ts'
import { BROWSER_NOTE, ClaudeControl, CONTROL_ARGS, openingLines, sdkArgs, sdkServers } from './claude-control.ts'
import { SCREEN_NOTE } from '../screen/brain-screen.ts'
import { BRIDGE_NOTE } from './agentry-tools.ts'
import { planOf } from './slash.ts'
import { SCREEN_SERVER_NAME } from './screen.ts'
import { ClaudeCodeStdoutParser } from './claude-steps.ts'
import { resetWords, usageOfResult, windowOfRateLimit } from './usage.ts'

/** Version installed in a sandbox that has no Claude Code (override with `AGENTRY_CLAUDE_CODE_VERSION`). */
export const DEFAULT_CLAUDE_CODE_VERSION = '2.1.358'

/** Instead of the person's Claude plan. */
const CLAUDE_KEYS: readonly KeyName[] = [{ env: 'ANTHROPIC_API_KEY', label: 'Anthropic' }]

const NO_ATTRIBUTION = JSON.stringify({ attribution: { commit: '', pr: '' } })

const object = (value: unknown): Record<string, unknown> | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** @returns the frame a stdout line holds, or `undefined` for anything that is not a JSON object. */
function frameOf(line: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(line))
  } catch {
    return undefined
  }
}

/** "…usage limit reached|1760000000": the reset time Claude Code appends, as a sentence tail. */
function resetNote(text: string): string {
  const epoch = /\|(\d{9,11})\b/u.exec(text)?.[1]
  if (epoch === undefined) return ''
  const at = new Date(Number(epoch) * 1000)
  return Number.isNaN(at.getTime()) ? '' : `, resets ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/**
 * Read one `result` frame: success, or the kind of failure it names.
 * @param frame - the `result` frame of the stream.
 * @param rejected - the reset time (epoch seconds, or `null` when unknown) of a plan window a `rate_limit_event` reported as rejected.
 */
function outcomeOfResult(frame: Record<string, unknown>, rejected?: { resetsAt: number | null }): RunOutcome {
  const text = typeof frame['result'] === 'string' ? frame['result'] : ''
  const errors = Array.isArray(frame['errors']) ? frame['errors'].map(String).join('; ') : ''
  if (frame['subtype'] === 'success' && frame['is_error'] !== true) return { ok: true, answer: text }
  const said = `${text} ${errors}`
  if (rejected !== undefined) {
    const when = rejected.resetsAt === null ? resetNote(said) : `, ${resetWords(rejected.resetsAt)}`
    return { ok: false, answer: text, failure: 'limit', detail: `Claude Code stopped: the plan's usage limit was reached${when}.` }
  }
  if (/credit balance is too low/iu.test(said)) return { ok: false, answer: text, failure: 'limit', detail: 'Claude Code stopped: the API key has no credit left.' }
  if (/usage limit|rate limit|limit reached|credit balance|out of (extra )?usage|5-hour limit|weekly limit/iu.test(said)) {
    return { ok: false, answer: text, failure: 'limit', detail: `Claude Code stopped: the plan's usage limit was reached${resetNote(said)}.` }
  }
  if (/not logged in|\/login|invalid api key|oauth token has expired|authentication_error|failed to authenticate/iu.test(said)) {
    return { ok: false, answer: text, failure: 'signed_out', detail: /api key/iu.test(said) ? 'Anthropic did not accept the API key. Change it under Plugins, then Connect agents.' : 'Claude Code is not signed in. Sign in to Claude under Plugins, then Connect agents, then try again.' }
  }
  if (/error_max_turns|error_max_budget/u.test(String(frame['subtype']))) {
    return { ok: false, answer: text, failure: 'other', detail: 'Claude Code stopped at its own turn or budget limit before it finished.' }
  }
  return { ok: false, answer: text, failure: 'other' }
}

/** What a partial message says of the agent itself; a helper's is not shown. */
export function pieceOf(frame: Record<string, unknown>): LivePiece | undefined {
  if (typeof frame['parent_tool_use_id'] === 'string') return undefined
  const event = object(frame['event'])
  if (event?.['type'] === 'content_block_delta') {
    const delta = object(event['delta'])
    return delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string' ? { kind: 'text', text: delta['text'] } : undefined
  }
  const block = event?.['type'] === 'content_block_start' ? object(event['content_block']) : undefined
  if (block?.['type'] === 'thinking') return { kind: 'thinking' }
  return block?.['type'] === 'tool_use' && typeof block['name'] === 'string' ? { kind: 'tool', name: block['name'] } : undefined
}

/** @returns the adapter; its command and version honour `AGENTRY_CLAUDE_CODE_COMMAND` and `AGENTRY_CLAUDE_CODE_VERSION` when read. */
export function claudeCodeAdapter(): CodingAdapter {
  return {
    id: 'claude-code',
    name: 'Claude Code',
    get command() { return process.env['AGENTRY_CLAUDE_CODE_COMMAND'] ?? 'claude' },
    npmPackage: '@anthropic-ai/claude-code',
    authCheck: 'auth status',
    get version() { return process.env['AGENTRY_CLAUDE_CODE_VERSION'] ?? DEFAULT_CLAUDE_CODE_VERSION },
    get isPinned() { return process.env['AGENTRY_CLAUDE_CODE_VERSION'] !== undefined },
    argv(input: RunInput): string[] {
      return [
        '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', planOf(input.task) === undefined ? 'bypassPermissions' : 'plan',
        // No AI attribution in the commits and pull requests it writes (the owner's rule).
        '--settings', NO_ATTRIBUTION,
        ...(input.resume === undefined ? ['--session-id', input.sessionId] : ['--resume', input.resume]),
        ...(input.model === undefined ? [] : ['--model', input.model]),
        ...(input.host === undefined ? [] : CONTROL_ARGS),
        // One note for what the host lends (the flag is given once), on one line: a `claude.cmd` cannot carry a line break.
        ...(sdkServers(input.host).length === 0 && input.screen === undefined && input.about === undefined ? [] : ['--append-system-prompt', [[input.host?.browser === undefined ? undefined : BROWSER_NOTE, input.host?.screen === undefined ? undefined : SCREEN_NOTE, input.host?.agentry === undefined ? undefined : BRIDGE_NOTE, input.screen?.note].filter(note => note !== undefined).join(' '), input.about].filter(Boolean).join('\n\n')]),
        // Else Claude Code keeps to what it was told when the session began, whatever is passed later.
        ...(input.about === undefined || input.isOldProgram === true ? [] : ['--system-prompt-snapshot', 'off']),
        // The variadic flags last, so they cannot take a later argument; `screen.args` ends with `--mcp-config` and takes ours after it.
        ...(input.screen?.args ?? []),
        ...sdkArgs(sdkServers(input.host)).slice(input.screen === undefined ? 0 : 1),
      ]
    },
    screen(server, hiddenTools, more = {}) {
      const servers = Object.fromEntries([
        ...(server === undefined ? [] : [[SCREEN_SERVER_NAME, server] as const]),
        ...Object.entries(more),
      ].map(([name, value]) => [name, { type: 'stdio', command: value.command, args: value.args, env: value.env }]))
      return [
        ...(server === undefined ? [] : ['--disallowedTools', ...hiddenTools.map(tool => `mcp__${SCREEN_SERVER_NAME}__${tool}`)]),
        '--mcp-config', JSON.stringify({ mcpServers: servers }),
      ]
    },
    keys: CLAUDE_KEYS,
    env(credential) {
      if (credential === undefined) return {}
      const key = readKey(CLAUDE_KEYS, credential)
      return key === undefined ? { CLAUDE_CODE_OAUTH_TOKEN: credential } : { [key.env]: key.value }
    },
    // One that the sandbox has is never used beside the person's: in -p mode Claude Code prefers a key over the plan.
    unset: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
    skills: {
      dir: '~/.agentry/coding/claude-code/skills-plugin',
      subdir: 'skills',
      manifest: { path: '.claude-plugin/plugin.json', text: `${JSON.stringify({ name: 'agentry-skills', description: "The agent's Agentry skills", version: '1.0.0' })}\n` },
      argv: dir => ['--plugin-dir', dir],
    },
    async drive(io: RunIo, input: RunInput): Promise<RunOutcome> {
      io.session(input.resume ?? input.sessionId)
      const task = planOf(input.task) ?? input.task
      let isShortened = false
      // With a host the input stays open for its answers until the run reports its result.
      const parser = new ClaudeCodeStdoutParser(input.sessionId, (steps) => { for (const step of steps) io.step(step) })
      const control = input.host === undefined ? undefined : new ClaudeControl(input.host, text => { io.write(text) }, id => parser.stepOf(id))
      if (control === undefined) {
        io.write(task)
        io.endInput()
      } else io.write(openingLines(task, sdkServers(input.host)))
      let result: Record<string, unknown> | undefined
      let rejected: { resetsAt: number | null } | undefined
      for await (const line of io.lines) {
        const frame = frameOf(line)
        if (frame !== undefined && control?.handle(frame) === true) continue
        if (frame?.['type'] === 'stream_event') {
          const piece = pieceOf(frame)
          if (piece !== undefined) io.live(piece)
          continue
        }
        parser.write(`${line}\n`)
        if (frame?.['type'] === 'system' && frame['subtype'] === 'compact_boundary') isShortened = true
        if (frame?.['type'] === 'system' && frame['subtype'] === 'init' && typeof frame['session_id'] === 'string') io.session(frame['session_id'])
        else if (frame?.['type'] === 'rate_limit_event') {
          const window = windowOfRateLimit(object(frame['rate_limit_info']) ?? {})
          if (window !== undefined) {
            io.plan(window)
            if (window.status === 'reached') rejected = { resetsAt: window.resets_at }
          }
        } else if (frame?.['type'] === 'result') {
          result = frame
          if (control !== undefined) { control.close(); io.endInput() }
          const usage = usageOfResult(frame)
          if (usage !== undefined) io.usage(usage)
        }
      }
      control?.close()
      parser.end()
      // A window the tool rejected is the reason only when the run did not finish.
      if (result !== undefined) {
        const outcome = outcomeOfResult(result, result['subtype'] === 'success' && result['is_error'] !== true ? undefined : rejected)
        // `/compact` ends without a word.
        return outcome.ok && outcome.answer.trim() === '' && isShortened ? { ...outcome, answer: 'The conversation is summarized. Claude Code goes on from the summary.' } : outcome
      }
      if (rejected !== undefined) return { ok: false, answer: '', failure: 'limit', detail: `Claude Code stopped: the plan's usage limit was reached${rejected.resetsAt === null ? '' : `, ${resetWords(rejected.resetsAt)}`}.` }
      if (input.isOldProgram !== true && /unknown option '--system-prompt-snapshot'/iu.test(io.stderr())) return { ok: false, answer: '', failure: 'old_program' }
      if (/No conversation found with session ID/iu.test(io.stderr())) return { ok: false, answer: '', failure: 'lost_session' }
      return { ok: false, answer: '', failure: 'other' }
    },
  }
}
