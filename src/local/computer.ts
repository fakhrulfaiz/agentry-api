/**
 * "This computer": the local edition's own machine as an environment. Each environment of the `host` provider is one
 * folder the person chose (or the default one under the workspaces root); the agent's tools run on the host in that
 * folder under the tier below. The provider never deletes the folder: forgetting an environment only drops the record.
 */
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { OwnerId } from '../auth/authenticator.ts'
import type { EnvironmentRecord } from '../environment-types.ts'
import { directoryOperations, directorySegment } from '../environment/local.ts'
import type { SandboxProvider } from '../sandbox/contract.ts'
import type { OwnedCollection } from '../store/store.ts'
import type { BrowserProvider } from '../browser/provider.ts'
import { checkFolder, FOLDER_MESSAGES, type FolderRefusal } from './folders.ts'

/** Provider kind of "This computer" environments. */
export const HOST_PROVIDER = 'host'

/** Id of the owner's default "This computer" environment (the local edition has one owner). */
export const THIS_COMPUTER_ID = 'env_this_computer'

/** Name shown for the default environment. */
export const THIS_COMPUTER_NAME = 'This computer'

/** Marker on a record that bots share, the same one the shared sandbox computer carries (`bot-computer.ts` SHARED_MARKER). */
const SHARED_MARKER = 'shared_bots'

/** `t1`: the OS sandbox (`dsh-sandbox-local`) confines writes to the folder (default). `t0`: the host with an approval per command. */
export type LocalTier = 't0' | 't1'

/** A chat that runs on "This computer": the folder it works in and the key its browser profile is kept under (the bot, else the chat); `chatId` is the chat itself. */
export interface HostChat { owner: string; environmentId: string; workspace: string; key: string; chatId?: string }

/** A folder that was refused, with the rule that refused it. */
export class FolderRefusedError extends Error {
  override name = 'FolderRefusedError'
  constructor(readonly reason: FolderRefusal) {
    super(FOLDER_MESSAGES[reason])
  }
}

/** A tier that cannot be given. Never replaced by a weaker one. */
export class TierUnavailableError extends Error {
  override name = 'TierUnavailableError'
}

/**
 * Pick a chat's tier. T1 is the default; when its confinement cannot run the answer is an error, never T0. T0 is
 * given only when the host can ask approval for each command.
 * @param input.requested - what the caller asked for (`t1` when absent).
 * @param input.confinement - whether the OS sandbox can run here.
 * @param input.t0 - whether the host can ask approval per command.
 */
export function resolveTier(input: { requested?: LocalTier | undefined; confinement: { available: boolean; reason?: string }; t0: boolean }): LocalTier {
  const tier = input.requested ?? 't1'
  if (tier === 't0') {
    if (!input.t0) throw new TierUnavailableError('Running with an approval per command is not available here.')
    return 't0'
  }
  if (!input.confinement.available) throw new TierUnavailableError(`The sandbox that confines writes to the folder is not available${input.confinement.reason === undefined ? '' : `: ${input.confinement.reason}`}. Nothing was run outside it.`)
  return 't1'
}

export interface HostProviderDeps {
  /** Agentry's data folder(s), which no chosen folder may contain or sit inside. */
  dataDir: string | readonly string[]
  home: string
  platform?: NodeJS.Platform
  /** The default folder when none is chosen: `<workspaces>/<owner>/this-computer`. */
  defaultFolder(owner: string): string
  fs?: { exists(path: string): boolean; writable(path: string): boolean; realpath(path: string): string }
  /** Whether the OS sandbox that confines writes (tier t1) can run here; default yes. */
  confinement?(): { available: boolean; reason?: string }
  /** The browser of chats on this computer, and where its per-bot profiles live. */
  browser?: BrowserProvider
  profilesDir?: string
}

/** The file system the rules look at, by default the real one. */
export const realFs = {
  exists: (path: string): boolean => { try { return statSync(path).isDirectory() } catch { return false } },
  writable: (path: string): boolean => { try { accessSync(path, constants.W_OK); return true } catch { return false } },
  realpath: (path: string): string => { try { return realpathSync(path) } catch { return path } },
}

/** Check a folder with this deployment's data folder and home; throws {@link FolderRefusedError}. @returns the folder as the rules normalise it. */
export function acceptFolder(deps: Pick<HostProviderDeps, 'dataDir' | 'home' | 'platform' | 'fs'>, path: string): string {
  const fs = deps.fs ?? realFs
  const result = checkFolder({ path, platform: deps.platform ?? process.platform, dataDir: deps.dataDir, home: deps.home, exists: fs.exists, writable: fs.writable, realpath: fs.realpath })
  if (!result.ok) throw new FolderRefusedError(result.reason)
  return result.path
}

/** Same folder in two spellings (Windows ignores case and a trailing separator). */
export function sameFolder(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const norm = (p: string): string => { const t = p.replace(platform === 'win32' ? /[\\/]+$/u : /\/+$/u, ''); return platform === 'win32' || platform === 'darwin' ? t.toLowerCase().replaceAll('/', '\\') : t }
  return norm(a) === norm(b)
}

/** Whether `folder` was never used by one of the owner's "This computer" environments, so its first use needs an approval. */
export function folderNeedsApproval(existing: readonly EnvironmentRecord[], folder: string, platform: NodeJS.Platform = process.platform): boolean {
  return !existing.some(record => record.provider === HOST_PROVIDER && record.provider_metadata['workspace_directory'] !== undefined && sameFolder(record.provider_metadata['workspace_directory'], folder, platform))
}

/** The host provider, with what the gateway needs to check a folder before it creates anything. */
export interface HostComputerProvider extends SandboxProvider {
  /** @throws FolderRefusedError. @returns the folder as the rules normalise it. */
  check(path: string): string
  /** The default folder of an owner (made when the environment is created). */
  defaultFolder(owner: string): string
  readonly platform: NodeJS.Platform
  /** Whether tier t1 can run. */
  confinement(): { available: boolean; reason?: string }
  readonly browser: BrowserProvider | undefined
  readonly profilesDir: string | undefined
}

/** `data-analysis-1a2b3c`: the person finds it again by its name, and the id's end keeps two of one name apart. Safe on Windows too. */
export function ownFolderName(name: string | undefined, environmentId: string): string {
  const words = (name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40).replace(/-+$/u, '')
  return `${words || 'sandbox'}-${environmentId.replace(/[^a-z0-9]/giu, '').slice(-6)}`
}

/** The provider behind "This computer". */
export function createHostProvider(deps: HostProviderDeps): HostComputerProvider {
  const workspaceOf = (record: EnvironmentRecord): string => {
    const dir = record.provider_metadata['workspace_directory']
    if (dir === undefined || dir === '') throw new Error(`environment ${record.id} has no folder`)
    return dir
  }
  return {
    kind: HOST_PROVIDER,
    platform: deps.platform ?? process.platform,
    confinement: () => deps.confinement?.() ?? { available: true },
    browser: deps.browser,
    profilesDir: deps.profilesDir,
    check: path => acceptFolder(deps, path),
    defaultFolder: owner => deps.defaultFolder(owner),
    capabilities: { templateFields: [], files: true, exec: true },
    async create(owner: OwnerId, environmentId: string, input) {
      const { mkdir } = await import('node:fs/promises')
      const chosen = (input as { workspace_directory?: string }).workspace_directory
      let folder: string
      if (chosen === undefined) {
        // A folder of its own, beside the bots': two sandboxes never share files by accident.
        folder = join(deps.defaultFolder(directorySegment(owner, 'owner')), 'sandboxes', ownFolderName((input as { name?: string }).name, environmentId))
        await mkdir(folder, { recursive: true })
      } else {
        folder = acceptFolder(deps, chosen)
      }
      const tier = (input as { tier?: LocalTier }).tier ?? 't1'
      return { status: 'connected', workspacePath: folder, handle: { workspace_directory: folder, tier, environment: environmentId } }
    },
    ...directoryOperations(workspaceOf),
    // The folder is the person's: only the record goes.
    async destroy() { /* nothing to remove */ },
  }
}

/**
 * The owner's default "This computer" record: made once, found again by its id. Bots share it, each in its own
 * `bots/<handle>` folder.
 * @returns the environment id.
 */
export async function ensureThisComputer(environments: Pick<OwnedCollection<EnvironmentRecord>, 'get' | 'create'>, owner: OwnerId, folder: string, tier: LocalTier = 't1'): Promise<string> {
  const found = await environments.get(owner, THIS_COMPUTER_ID)
  if (found !== undefined) return found.id
  const record: EnvironmentRecord = {
    id: THIS_COMPUTER_ID,
    object: 'environment',
    status: 'connected',
    provider: HOST_PROVIDER,
    provider_metadata: { workspace_directory: folder, tier, name: THIS_COMPUTER_NAME, [SHARED_MARKER]: '1', computer: 'shared' },
    created_at: Math.floor(Date.now() / 1000),
  }
  await environments.create(owner, record)
  return record.id
}

/** The default folder under the workspaces root. */
export const defaultThisComputerFolder = (workspacesRoot: string, owner: string): string => join(workspacesRoot, directorySegment(owner, 'owner'), 'this-computer')

