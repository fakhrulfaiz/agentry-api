/**
 * `@agentry/api/private-fs`: DSH's fenced file service (`@deepseek-ai/dsh-fs-sandbox`), mounted in its place, that also
 * refuses to read the {@link privatePaths}. The file tools work inside the API, where no fence of the operating system
 * holds them, so this is the rule on every platform. The search tools start ripgrep themselves: a search that begins at or
 * inside one of the paths is refused before it runs (one that begins above them skips folders with a dot, as ripgrep does).
 */
import { homedir } from 'node:os'
import { resolve as resolvePath } from 'node:path'
import { realpathSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsDirEntry, FsTarget } from '@deepseek-ai/dsh-fs'
import { SandboxedFileSystem, type Config } from '@deepseek-ai/dsh-fs-sandbox'
import { isUnder, privatePaths } from './private-paths.ts'

const SEARCH_TOOLS: ReadonlySet<string> = new Set(['grep', 'glob'])
const reasonFor = (path: string): string => `"${path}" is private: it holds keys, sign-ins or Agentry's own data, and agents may not read it. If the task needs it, say so; the person can allow a command that runs outside the sandbox.`

/** @returns the refusal for a path at or inside a private one, else `undefined`. */
export function privateRefusal(path: string): string | undefined {
  let real = path
  try { real = realpathSync.native(path) } catch { /* missing: compared as written */ }
  return privatePaths().some(entry => isUnder(real, entry.path)) ? reasonFor(path) : undefined
}

interface Execution { name: string; arguments?: unknown; agent?: { ctx: unknown } }
interface Presets { serviceFor?(agent: { ctx: unknown }, name: string): unknown }

export class PrivateFileSystem extends SandboxedFileSystem {
  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    ;(ctx as unknown as { on(event: string, fn: unknown): unknown }).on('tools/pre-execute', async (exec: Execution, next: () => Promise<unknown>): Promise<unknown> => {
      if (!SEARCH_TOOLS.has(exec.name) || this.elsewhere(exec.agent)) return next()
      const reason = await this.searchRefusal(exec)
      return reason === undefined ? next() : { kind: 'deny' as const, reason }
    })
  }

  /** A chat in a sandbox has a file service of its own; its paths are not this machine's. */
  private elsewhere(agent: Execution['agent']): boolean {
    if (agent === undefined) return false
    const own = (this.ctx as unknown as { get(name: string): Presets | undefined }).get('agentPresets')?.serviceFor?.(agent, 'fs')
    return own !== undefined && !(own instanceof SandboxedFileSystem)
  }

  private async searchRefusal(exec: Execution): Promise<string | undefined> {
    let args = exec.arguments
    if (typeof args === 'string') try { args = JSON.parse(args) as unknown } catch { return undefined }
    const path = (args as { path?: unknown } | null | undefined)?.path
    if (typeof path !== 'string' || path === '') return undefined
    const folder = await (this.ctx as unknown as { get(name: string): { ensure(agent: unknown): Promise<string> } | undefined }).get('workingDirectory')?.ensure(exec.agent).catch(() => undefined)
    return privateRefusal(resolvePath(folder ?? process.cwd(), path.replace(/^~(?=$|[\\/])/u, homedir())))
  }

  private allow(target: FsTarget): void {
    if (privatePaths().some(entry => isUnder(String(target.targetKey), entry.path))) throw new FsError(reasonFor(target.displayPath), 'FS_SANDBOX_DENIED')
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    this.allow(target)
    return super.readText(target, signal)
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    this.allow(target)
    return super.streamText(target, signal)
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    this.allow(target)
    return super.readBytes(target, signal, maxBytes)
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    this.allow(target)
    return super.readByteRange(target, range, signal)
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    this.allow(target)
    return super.listDir(target, signal)
  }
}

export default PrivateFileSystem
