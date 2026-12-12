/**
 * Deployment settings of the Claude Code helper, the recorder that turns runs into synthetic subagents, and the
 * per-agent choice. The helper is on only with `AGENTRY_CLAUDE_CODE=1`.
 */
import { accessSync, constants } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, join } from 'node:path'
import type { OwnerId } from '../auth/authenticator.ts'
import type { SessionRegistry } from '../session-registry.ts'
import { mintEventId } from '../bridge.ts'
import type { Store } from '../store/store.ts'
import type { OAIAgent } from '../types.ts'
import { CLAUDE_CODE_DELEGATE_ID, DEFAULT_CLAUDE_CODE_VERSION, type ClaudeCodeSettings } from './host.ts'
import { runItems, runResource, runTurn, type ExternalRun } from './runs.ts'

/** What the deployment turned on. */
export interface ClaudeCodeConfig {
  settings: ClaudeCodeSettings
  /** The CLI the sign-in helper runs on the API host. */
  loginCli: string
}

/**
 * @param env - process environment.
 * @returns the settings, or `undefined` when `AGENTRY_CLAUDE_CODE` is not `1`.
 */
export function claudeCodeConfig(env: NodeJS.ProcessEnv = process.env): ClaudeCodeConfig | undefined {
  if (env['AGENTRY_CLAUDE_CODE'] !== '1') return undefined
  const minutes = Number(env['AGENTRY_CLAUDE_CODE_TIMEOUT_MINUTES'] ?? '20')
  return {
    settings: {
      command: env['AGENTRY_CLAUDE_CODE_COMMAND'] ?? 'claude',
      version: env['AGENTRY_CLAUDE_CODE_VERSION'] ?? DEFAULT_CLAUDE_CODE_VERSION,
      timeoutMs: Math.round((Number.isFinite(minutes) && minutes > 0 ? minutes : 20) * 60_000),
    },
    loginCli: env['AGENTRY_CLAUDE_CODE_LOGIN_CLI'] ?? findClaude(env) ?? 'claude',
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

/**
 * Whether the agent hands tasks to Claude Code. It is one of the helpers an agent can delegate to, so the agent's
 * subagents switch must be on; then `Any` (the default) includes it, `Choose` only when it is picked, `Off` never.
 * @param agent - the saved agent.
 */
export function agentUsesClaudeCode(agent: Pick<OAIAgent, 'delegation' | 'multi_agent'>): boolean {
  if (agent.multi_agent?.enabled !== true) return false
  const delegation = agent.delegation
  if (delegation === undefined || delegation === null || delegation.mode === 'any') return true
  return delegation.mode === 'choose' && delegation.agent_ids.includes(CLAUDE_CODE_DELEGATE_ID)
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
