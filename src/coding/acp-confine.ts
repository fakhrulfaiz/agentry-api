/**
 * Write confinement for an ACP agent on "This computer". ACP has no way to forbid an agent's writes (OpenCode allows
 * them without asking), so the agent process itself runs under DSH's local sandbox (`dsh-sandbox-local`: bubblewrap
 * with a Landlock fallback on Linux, Seatbelt on macOS, the restricted-token runner on Windows): it can write only in
 * the chat's folder, the temp area the sandbox gives it and the agent's own state and config folders. It cannot read the
 * person's keys or Agentry's data either (`local/private-sandbox.ts`); other reads and the network stay open. The argv is
 * wrapped by `ctx.sandbox.confine`, as DSH's bash tool does.
 */
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CodingError } from './run.ts'

/** The part of DSH's `ctx.sandbox` this needs. */
export interface AcpConfiner {
  confine(argv: readonly string[], policy: { mode: 'workspace-write'; workspaceRoot: string; additionalWritableRoots?: readonly string[]; ownProgram?: boolean }, signal?: AbortSignal): Promise<{ argv: string[]; enforcement?: string }>
}

/** Folders an agent keeps its login, settings and cache in, made when missing for the agents known to need them. */
const STATE_DIRS: Record<string, readonly string[]> = {
  opencode: ['.local/share/opencode', '.config/opencode', '.cache/opencode', '.local/state/opencode'],
  gemini: ['.gemini'],
}

/** @returns the agent's own state folders that may be written: the known ones (made if missing) and, for any agent, the usual `~/.<id>`, `~/.config/<id>`, `~/.cache/<id>` that exist. Symlinked entries are left out (the sandbox rejects them). */
export function acpStateDirs(agentId: string, home: string = homedir()): string[] {
  const known = STATE_DIRS[agentId] ?? []
  const usual = [`.${agentId}`, `.config/${agentId}`, `.cache/${agentId}`, `.local/share/${agentId}`, `.local/state/${agentId}`]
  const out = new Set<string>()
  for (const rel of [...known, ...usual]) {
    const path = join(home, rel)
    try {
      if (known.includes(rel)) mkdirSync(path, { recursive: true })
      if (!lstatSync(path).isDirectory()) continue
      out.add(realpathSync(path))
    } catch { /* absent or not allowed: the agent does without */ }
  }
  return [...out]
}

/**
 * Wrap the agent's command line so it runs confined to `workspace` (plus its state folders).
 * @throws CodingError, starting `tier_unavailable:`, when there is no sandbox or it cannot run here: the agent is never run unconfined.
 */
export async function confineAcp(sandbox: AcpConfiner | undefined, agentId: string, path: string, args: readonly string[], workspace: string, signal?: AbortSignal): Promise<{ path: string; args: string[] }> {
  if (sandbox === undefined) throw new CodingError('tier_unavailable: the sandbox that confines writes to the folder is not available. Nothing was run outside it.')
  try {
    const wrapped = await sandbox.confine([path, ...args], { mode: 'workspace-write', workspaceRoot: workspace, additionalWritableRoots: acpStateDirs(agentId), ownProgram: true }, signal)
    const [program, ...rest] = wrapped.argv
    if (program === undefined) throw new Error('the sandbox returned no command')
    return { path: program, args: rest }
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new CodingError(`tier_unavailable: the sandbox that confines writes to the folder could not run (${reason}). Nothing was run outside it.`)
  }
}
