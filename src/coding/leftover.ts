/**
 * A sign-in file a coding tool left in a sandbox when its run ended hard (the API was killed, the sandbox stopped).
 * It is collected at the next connection to the sandbox, and before a snapshot of it, when no run holds the sandbox:
 * the copy is kept when it is newer than the stored one (the tool may have refreshed its token), and removed.
 * The sandbox is reserved while this happens, so a run that starts meanwhile cannot lose the file it just placed.
 */
import { ADAPTERS } from './adapter.ts'
import { codingHost } from './host.ts'
import { keepNewer, release, reserve, SandboxBusyError } from './run.ts'

/** Runs one shell script in the sandbox as its user; `env` reaches that process only. */
export type SandboxShell = (script: string, env: Record<string, string>) => Promise<{ code: number | null; out: string }>

const TAKE = 'p="$AGENTRY_FILE"; case "$p" in "~/"*) p="$HOME/${p#"~/"}";; esac; [ -f "$p" ] && cat "$p"; rm -f "$p"'

/**
 * Collect the leftover sign-in files of every tool that keeps one in a file.
 * @returns nothing; a sandbox a run holds is left alone, and a failure is logged without its content.
 */
export async function collectLeftover(deps: { owner: string; sandboxId: string; shell: SandboxShell; warn(message: string): void }): Promise<void> {
  const host = codingHost()
  if (host === undefined) return
  for (const adapter of ADAPTERS.values()) {
    const files = adapter.files
    if (files === undefined || !host.tools.includes(adapter.id)) continue
    try {
      reserve(deps.sandboxId, { tool: adapter.id })
    } catch (error: unknown) {
      if (error instanceof SandboxBusyError) return
      throw error
    }
    try {
      const read = await deps.shell(TAKE, { AGENTRY_FILE: files.path })
      if (read.code === 0 && read.out !== '') await keepNewer(host, deps.owner, adapter.id, files.newer, read.out)
    } catch (error: unknown) {
      deps.warn(`coding: could not collect a leftover sign-in in ${deps.sandboxId}: ${error instanceof Error ? error.name : 'error'}`)
    } finally {
      release(deps.sandboxId)
    }
  }
}
