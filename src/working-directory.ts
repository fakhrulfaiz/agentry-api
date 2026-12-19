/**
 * `@agentry/api/working-directory`: DeepSeek Harness's host-level working-directory service
 * (`@deepseek-ai/dsh-working-directory`), which this bundle mounts in place of the base row.
 *
 * DSH's working-directory context plugin (`@deepseek-ai/dsh-working-directory-context`) registers an
 * unscoped `system-prompt/assemble` hook that calls `ensure()` on this service for every Agent, so it stats a sandbox session's directory (`/workspace`) through the host filesystem and fails
 * the turn when the API host has no such folder. A sandbox session's preset (`agentry-sbx-*`) mounts its
 * own `dsh-working-directory` inside its isolated group, on the sandbox's filesystem. This service hands
 * `ensure()` for such an Agent to that service, so the folder is checked (and recovered) where the
 * session's tools run. Every other Agent is handled exactly as DSH does. Both services fold the same
 * `working-directory/change` events, so the prompt's directory line is the same whichever writes it last.
 */
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** The part of DSH's `agentPresets` registry used here (read structurally, as the gateway does). */
interface PresetServices {
  serviceFor(agent: { ctx: unknown }, name: 'workingDirectory'): WorkingDirectoryService | undefined
}

export class AgentryWorkingDirectory extends WorkingDirectoryService {
  override ensure(agent: Agent, signal?: AbortSignal): Promise<string> {
    const own = this.presetService(agent)
    if (own !== undefined) return own.ensure(agent, signal)
    return super.ensure(agent, signal)
  }

  /**
   * DSH sets a new helper's folder before the helper joins its parent's preset, so at that moment only the parent
   * says where the folder is: in a sandbox chat it is checked there, not on the API host.
   */
  override set(agent: Agent, path: string, signal?: AbortSignal): Promise<string> {
    const own = this.presetService(agent) ?? this.parentService(agent)
    if (own !== undefined) return own.set(agent, path, signal)
    return super.set(agent, path, signal)
  }

  private parentService(agent: Agent): WorkingDirectoryService | undefined {
    const parentId = agent.session.header.parentSession
    if (parentId === undefined) return undefined
    const agents = (this.ctx as { get?: (name: string) => unknown }).get?.call(this.ctx, 'agents') as { get(id: string): Agent | undefined } | undefined
    const parent = agents?.get(parentId)
    return parent === undefined ? undefined : this.presetService(parent)
  }

  /** The working-directory service the Agent's preset supplies inside its isolated group, if any but this one. */
  private presetService(agent: Agent): WorkingDirectoryService | undefined {
    const presets = (this.ctx as { get?: (name: string) => unknown }).get?.call(this.ctx, 'agentPresets') as PresetServices | undefined
    const own = presets?.serviceFor?.(agent, 'workingDirectory')
    return own !== undefined && own !== this && !(own instanceof AgentryWorkingDirectory) ? own : undefined
  }
}

export default AgentryWorkingDirectory
