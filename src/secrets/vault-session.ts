/**
 * Vault secrets inside one session. For a sandbox session with granted secrets this module:
 * - writes each value to `/tmp/.agentry-secrets/<session>/<NAME>` plus an `env` file (folder 0700, files 0600, as the
 *   sandbox's run-as user), before a tool runs whenever the owner's Vault changed or the sandbox's helper restarted;
 * - exposes that folder to shell commands as `DSH_SECRETS_DIR` through DSH's `shellEnv` registry;
 * - masks every granted value (also values replaced during the session) in tool results as `[secret NAME]`, before the
 *   result is stored or shown to the model;
 * - tells the agent the names and how to use them.
 * Values are never logged; they reach the sandbox through the environment of one `/bin/sh` process, not its script.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GrantedSecret, Vault } from './vault.ts'

/** Folder inside the sandbox that holds each session's secret files (outside the workspace). */
export const SECRETS_ROOT = '/tmp/.agentry-secrets'
const VARIABLE = 'DSH_SECRETS_DIR'
const SECTION = 'agentry-vault'
const SECTION_ORDER = 905

/** The folder of one session's secret files. */
export function secretsDir(sessionId: string): string {
  return `${SECRETS_ROOT}/${sessionId}`
}

/** One `export NAME='value'` line per secret (a login adds `NAME_USERNAME`), safe for `.` in sh and bash. */
export function envFile(secrets: ReadonlyArray<{ name: string; value: string; login?: { username: string } }>): string {
  const line = (name: string, value: string) => `export ${name}='${value.replaceAll("'", `'\\''`)}'\n`
  return secrets.map(s => line(s.name, s.value) + (s.login === undefined ? '' : line(`${s.name}_USERNAME`, s.login.username))).join('')
}

/**
 * The files of the secrets folder: `NAME` (the value or password), and for a login `NAME.username` and `NAME.site`.
 * Index `i` is the environment variable `AGENTRY_VAULT_<i>` that carries the file's content into the write script.
 */
export function secretFiles(secrets: readonly GrantedSecret[]): Array<{ file: string; value: string }> {
  return secrets.flatMap(s => [
    { file: s.name, value: s.value },
    ...(s.login === undefined ? [] : [{ file: `${s.name}.username`, value: s.login.username }, { file: `${s.name}.site`, value: s.login.site }]),
  ])
}

/** Replaces known values with `[secret NAME]`. Values are only ever added during a session. */
export class SecretMasker {
  readonly #values = new Map<string, string>()

  add(name: string, value: string): void {
    if (value.length >= 4) this.#values.set(value, name)
  }

  get size(): number {
    return this.#values.size
  }

  names(): string[] {
    return [...new Set(this.#values.values())]
  }

  mask(text: string): string {
    if (this.#values.size === 0 || text === '') return text
    let out = text
    for (const value of [...this.#values.keys()].sort((a, b) => b.length - a.length)) {
      if (out.includes(value)) out = out.split(value).join(`[secret ${this.#values.get(value)!}]`)
    }
    return out
  }
}

/** Runs one shell script in a sandbox as a user; `env` reaches only that process. */
export type SandboxRunner = (owner: OwnerId, sandboxId: string, user: string, script: string, env: Record<string, string>) => Promise<{ code: number; stderr: string }>

interface SessionState {
  owner: OwnerId
  sandboxId: string | undefined
  masker: SecretMasker
  written: number
}

const sessions = new Map<string, SessionState>()
const staleSandboxes = new Set<string>()
let runner: SandboxRunner | undefined

/** Set by the API at start: how to run a command in a sandbox. */
export function setVaultSandboxRunner(run: SandboxRunner | undefined): void {
  runner = run
}

/** The masker of a session that has Vault secrets, for job output and other text outside tool results. */
export function maskerFor(sessionId: string): SecretMasker | undefined {
  const state = sessions.get(sessionId)
  return state !== undefined && state.masker.size > 0 ? state.masker : undefined
}

/** Names of the Vault secrets that live sessions hold in a sandbox. */
export function secretsInSandbox(sandboxId: string): string[] {
  return [...new Set([...sessions.values()].flatMap(state => state.sandboxId === sandboxId ? state.masker.names() : []))]
}

/** The sandbox's helper restarted (its `/tmp` may be empty): rewrite the files of its sessions before their next tool. */
export function invalidateSandbox(sandboxId: string): void {
  staleSandboxes.add(sandboxId)
  for (const state of sessions.values()) if (state.sandboxId === sandboxId) state.written = -1
}

/** The shell script that replaces a session's folder; values come from `AGENTRY_VAULT_<i>` and `AGENTRY_VAULT_ENV`. */
export function writeScript(sessionId: string, names: readonly string[]): string {
  const dir = secretsDir(sessionId)
  const lines = [
    'set -e',
    'umask 077',
    `mkdir -p '${SECRETS_ROOT}'`,
    `tmp='${dir}.tmp'`,
    'rm -rf "$tmp"',
    'mkdir "$tmp"',
    ...names.map((name, i) => `printf '%s' "$AGENTRY_VAULT_${String(i)}" > "$tmp/${name}"`),
    'printf \'%s\' "$AGENTRY_VAULT_ENV" > "$tmp/env"',
    `rm -rf '${dir}'`,
    `mv "$tmp" '${dir}'`,
  ]
  return lines.join('\n')
}

type Listed = Pick<GrantedSecret, 'name' | 'note' | 'login'>

function promptText(secrets: readonly Listed[], sandbox: boolean): string {
  if (!sandbox) {
    return 'Vault: secrets from the person\'s Vault work only in sandbox chats; this chat runs on the server. If a task needs a key or token, say so; you may call secret_request to have the person save it for later sandbox chats.'
  }
  const list = secrets.map(s => s.login === undefined
    ? `- ${s.name}${s.note === null ? '' : `: ${s.note}`}`
    : `- ${s.name}: login for ${s.login.site} as ${s.login.username} (type_secret with field username or password)${s.note === null ? '' : `. ${s.note}`}`).join('\n')
  return [
    'Vault: the person saved these secrets for you. Their values are files in the folder $DSH_SECRETS_DIR inside your shell commands, never shown to you:',
    list,
    'Use them only inside commands: `set -a; . "$DSH_SECRETS_DIR/env"; set +a` loads all of them as environment variables (a login also gives NAME_USERNAME), or `"$(cat "$DSH_SECRETS_DIR/NAME")"` reads one (a login\'s username is in NAME.username). Never print, echo, write into project files or send a value anywhere it is not needed; any value that does appear in output is replaced by [secret NAME].',
    'If a task needs a secret that is not listed, call secret_request with its name and why.',
  ].join('\n')
}

type TextBlock = { type?: string; text?: string }

/** Options for {@link mountVaultSession}. */
export interface VaultSessionOptions {
  vault: Vault
  owner: OwnerId
  agentId: string
  sessionId: string | undefined
  /** The session's sandbox; undefined for a chat that runs on the server. */
  sandbox: { sandboxId: string; user: string } | undefined
  warn?: (message: string) => void
}

async function refresh(state: SessionState, options: VaultSessionOptions, sessionId: string): Promise<void> {
  const version = options.vault.version(options.owner)
  if (state.sandboxId !== undefined && staleSandboxes.has(state.sandboxId)) {
    staleSandboxes.delete(state.sandboxId)
    state.written = -1
  }
  if (state.written === version) return
  const secrets = await options.vault.granted(options.owner, options.agentId, options.sessionId)
  for (const s of secrets) state.masker.add(s.name, s.value)
  if (options.sandbox !== undefined && runner !== undefined && (secrets.length > 0 || state.written !== 0)) {
    const files = secretFiles(secrets)
    const env: Record<string, string> = { AGENTRY_VAULT_ENV: envFile(secrets.map(s => ({ name: s.name, value: s.value, ...(s.login === undefined ? {} : { login: s.login }) }))) }
    files.forEach((f, i) => { env[`AGENTRY_VAULT_${String(i)}`] = f.value })
    const result = await runner(options.owner, options.sandbox.sandboxId, options.sandbox.user, writeScript(sessionId, files.map(f => f.file)), env)
    if (result.code !== 0) {
      options.warn?.(`agents-api: could not write Vault files for session ${sessionId} (exit ${String(result.code)})`)
      return
    }
  }
  state.written = version
}

/**
 * Mount the Vault on a session: prompt section, masking and, in a sandbox, the files and `DSH_SECRETS_DIR`.
 * Always mounts the prompt note; the rest only when the agent has granted secrets or later gets one.
 */
export async function mountVaultSession(agentCtx: Context, options: VaultSessionOptions): Promise<void> {
  if (!options.vault.enabled) return
  const sessionId = options.sessionId
  const initial = await options.vault.granted(options.owner, options.agentId, options.sessionId)
  const ctx = agentCtx as unknown as {
    get?: (name: string, strict?: boolean) => unknown
    on?: (event: string, listener: unknown) => void
    systemPrompt?: { section: (s: { name: string; order: number; text: () => string; interpolate?: boolean }) => void }
  }
  let names: Listed[] = initial.map(s => ({ name: s.name, note: s.note, ...(s.login === undefined ? {} : { login: s.login }) }))
  if (ctx.get?.('systemPrompt', false) !== undefined) {
    ctx.systemPrompt!.section({ name: SECTION, order: SECTION_ORDER, interpolate: false, text: () => names.length === 0 && options.sandbox !== undefined ? 'Vault: if a task needs a key or token you do not have, call secret_request with its name and why; the person saves it and it appears in $DSH_SECRETS_DIR.' : promptText(names, options.sandbox !== undefined) })
  }
  if (sessionId === undefined || typeof ctx.on !== 'function') return
  const state: SessionState = { owner: options.owner, sandboxId: options.sandbox?.sandboxId, masker: new SecretMasker(), written: 0 }
  for (const s of initial) state.masker.add(s.name, s.value)
  state.written = initial.length === 0 ? options.vault.version(options.owner) : -1
  sessions.set(sessionId, state)
  const stop = options.vault.onChange(owner => {
    if (owner !== options.owner) return
    void options.vault.granted(options.owner, options.agentId, options.sessionId).then(list => { names = list.map(s => ({ name: s.name, note: s.note, ...(s.login === undefined ? {} : { login: s.login }) })) }, () => undefined)
  })
  const effect = (agentCtx as unknown as { effect?: (fn: () => () => void) => void }).effect
  effect?.call(agentCtx, () => () => { stop(); sessions.delete(sessionId) })

  if (options.sandbox !== undefined) {
    const registry = ctx.get?.('shellEnv', false) as { list?: () => ReadonlyArray<{ contributor: string }>; register: (c: { name: string; variables: Record<string, { description: string }>; resolve: (exec: { agent?: { session?: { header?: { id?: string } } } }) => Record<string, string> }) => unknown } | undefined
    if (registry === undefined) options.warn?.('agents-api: shellEnv is not mounted; DSH_SECRETS_DIR is unavailable')
    // The host hands each session its own view of the registry, and a registration ends with the session
    // that made it: ask the registry whether ours is there, rather than remembering the registry object.
    else if (!(registry.list?.() ?? []).some(v => v.contributor === 'agentry-vault')) {
      registry.register({
        name: 'agentry-vault',
        variables: { [VARIABLE]: { description: 'Folder holding the Vault secrets granted to this session (one file per name, plus env).' } },
        resolve: exec => {
          const id = exec.agent?.session?.header?.id
          return id !== undefined && sessions.get(id)?.sandboxId !== undefined ? { [VARIABLE]: secretsDir(id) } : {}
        },
      })
    }
  }

  ctx.on('tools/execute', (async (_exec: unknown, next: () => Promise<unknown>) => {
    try {
      await refresh(state, options, sessionId)
    } catch (error) {
      options.warn?.(`agents-api: Vault refresh failed for session ${sessionId}: ${error instanceof Error ? error.name : 'error'}`)
    }
    return next()
  }) as never)
  ctx.on('tools/post-execute', (async (_exec: unknown, result: { content?: readonly TextBlock[] }, next: () => Promise<{ kind: string; content?: unknown }>) => {
    const decision = await next()
    if (decision.kind !== 'accept' || state.masker.size === 0) return decision
    const blocks = (Array.isArray(decision.content) ? decision.content : result.content ?? []) as readonly TextBlock[]
    let changed = false
    const masked = blocks.map(block => {
      if (block.type !== 'text' || typeof block.text !== 'string') return block
      const text = state.masker.mask(block.text)
      if (text === block.text) return block
      changed = true
      return { ...block, text }
    })
    return changed ? { ...decision, content: masked } : decision
  }) as never)
}
