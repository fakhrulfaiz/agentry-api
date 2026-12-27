/**
 * Deployment settings of the coding tools, and the recorder that turns runs into synthetic subagents.
 * `AGENTRY_CODING_TOOLS` lists the tools to offer (default every one when `AGENTRY_CLAUDE_CODE=1`, else none); an ACP agent (`acp-agents.ts`, for example `gemini`) is switched on by naming it here.
 */
import { accessSync, constants } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, join } from 'node:path'
import type { OwnerId } from '../auth/authenticator.ts'
import type { SessionRegistry } from '../session-registry.ts'
import { mintEventId } from '../bridge.ts'
import type { Store } from '../store/store.ts'
import { acpAgent } from './acp-agents.ts'
import { ADAPTERS, CODING_TOOL_IDS, type CodingToolId } from './adapter.ts'
import { runItems, runResource, runTurn, type ExternalRun } from './runs.ts'

/** What the deployment turned on. */
export interface CodingConfig {
  /** The tools to offer, in the order listed; each has an adapter. */
  tools: readonly CodingToolId[]
  /** A run is stopped after this long. */
  timeoutMs: number
  /** The CLI the Claude sign-in helper runs on the API host. */
  loginCli: string
  /** The CLI the Codex sign-in helper runs on the API host (`AGENTRY_CODEX_LOGIN_CLI`, else `codex` on the PATH). */
  codexLoginCli?: string
}

/**
 * @param env - process environment.
 * @param warn - told about an id with no adapter, which is skipped.
 * @returns the settings, or `undefined` when no tool is on (`AGENTRY_CODING_TOOLS=off` or `AGENTRY_CLAUDE_CODE=0`).
 */
export function codingConfig(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = () => undefined): CodingConfig | undefined {
  const listed = env['AGENTRY_CODING_TOOLS']
  const ids = listed !== undefined && listed.trim() !== ''
    ? [...new Set(listed.split(',').map(id => id.trim().toLowerCase()).filter(id => id !== ''))]
    : env['AGENTRY_CLAUDE_CODE'] === '0' ? [] : [...CODING_TOOL_IDS]
  if (ids.length === 1 && ids[0] === 'off') return undefined
  const tools: CodingToolId[] = []
  for (const id of ids) {
    if (!(CODING_TOOL_IDS as readonly string[]).includes(id)) warn(`agents-api: AGENTRY_CODING_TOOLS names "${id}", which is not a coding tool; skipped`)
    else if (!ADAPTERS.has(id as CodingToolId) && acpAgent(id) === undefined) warn(`agents-api: AGENTRY_CODING_TOOLS names "${id}", which has no adapter in this build; skipped`)
    else tools.push(id as CodingToolId)
  }
  if (tools.length === 0) return undefined
  const minutes = Number(env['AGENTRY_CODING_TIMEOUT_MINUTES'] ?? env['AGENTRY_CLAUDE_CODE_TIMEOUT_MINUTES'] ?? '60')
  return {
    tools,
    timeoutMs: Math.round((Number.isFinite(minutes) && minutes > 0 ? minutes : 60) * 60_000),
    loginCli: env['AGENTRY_CLAUDE_CODE_LOGIN_CLI'] ?? findClaude(env) ?? 'claude',
    codexLoginCli: env['AGENTRY_CODEX_LOGIN_CLI'] ?? 'codex',
  }
}

/** The `claude` on the PATH, else the Claude Code binary the DSH provider ships for its SDK. */
function findClaude(env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (dir === '') continue
    const file = join(dir, 'claude')
    try {
      accessSync(file, constants.X_OK)
      return file
    } catch {
      // not here
    }
  }
  try {
    const fromProvider = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-subagent-claude-code'))
    const sdk = createRequire(fromProvider.resolve('@anthropic-ai/claude-agent-sdk'))
    return sdk.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`)
  } catch {
    return undefined
  }
}

/** Keeps each run in the store and tells the parent session's stream. */
export class ExternalRunRecorder {
  constructor(private readonly deps: { store: () => Store; registry: SessionRegistry; agentId: (sessionId: string) => string }) {}

  /** Save a run; its first save announces the helper, the last closes it. */
  async record(owner: OwnerId, run: ExternalRun): Promise<void> {
    const store = this.deps.store()
    const previous = (await store.externalRuns.list(owner, run.session_id)).find(row => row.id === run.id)
    const known = previous !== undefined
    const knownIds = new Set(previous === undefined ? [] : runItems(previous).map(item => item.id))
    await store.externalRuns.put(owner, run)
    const { registry } = this.deps
    const parent = run.session_id
    const turn = runTurn(run, this.deps.agentId(parent))
    const subagent = runResource(run)
    const base = { event_id: mintEventId(), session_id: parent }
    if (!known) {
      registry.emitEphemeral(parent, { type: 'agent.session.subagent.created', ...base, subagent })
      registry.emitEphemeral(parent, { type: 'agent.session.subagent.updated', ...base, event_id: mintEventId(), subagent, turn })
    }
    for (const item of runItems(run)) {
      if (knownIds.has(item.id)) continue
      registry.emitEphemeral(parent, { type: 'agent.session.subagent.item.done', ...base, event_id: mintEventId(), subagent_id: run.id, turn_id: turn.id, item })
    }
    if (run.status !== 'running') {
      registry.emitEphemeral(parent, { type: 'agent.session.subagent.updated', ...base, event_id: mintEventId(), subagent, turn })
      registry.emitEphemeral(parent, { type: 'agent.session.subagent.closed', ...base, event_id: mintEventId(), subagent })
    }
  }
}
