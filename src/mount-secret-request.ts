/**
 * `secret_request`: the agent asks the person for a key or token it does not have. The call always asks first; the
 * approval card (web) saves the typed value straight to the Vault and only then approves, so the value never passes
 * through the approval answer, the tool call or the chat. Once approved the tool checks the Vault and grants the
 * secret to the asking agent (the approval is the person's consent).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OwnerId } from './auth/authenticator.ts'
import { checkSite, isSecretName, VaultError, type Vault } from './secrets/vault.ts'

export const SECRET_REQUEST_TOOL = 'secret_request'
const REASON_MAX = 300

/** What `secret_request` needs from its session. */
export interface SecretRequestDeps {
  vault: Vault
  owner: OwnerId
  agentId: string
  /** The asking session (a login kept for this chat only is stored under it). */
  sessionId?: string | undefined
  /** Whether the session runs in a sandbox (secrets are usable there only). */
  sandbox: boolean
}

interface Args { name?: unknown; reason?: unknown; kind?: unknown; site?: unknown; retry?: unknown }

/** @returns the problem with the arguments, or undefined when they are fine. */
export function secretRequestProblem(args: Args): string | undefined {
  if (typeof args.name !== 'string' || !isSecretName(args.name)) return 'name must use capital letters, digits and _, start with a letter, and be at most 64 characters (for example GITHUB_TOKEN)'
  if (typeof args.reason !== 'string' || args.reason.trim() === '' || args.reason.length > REASON_MAX) return `reason must be a short sentence (at most ${String(REASON_MAX)} characters) saying what the secret is for`
  if (args.kind !== undefined && args.kind !== 'value' && args.kind !== 'login') return 'kind must be "value" or "login"'
  if (args.kind === 'login') {
    try { checkSite(args.site) } catch (error) { if (error instanceof VaultError) return error.message; throw error }
  }
  return undefined
}

/**
 * The text the approval card shows. A login reads `Wants a login named NAME for SITE (retry, as USER): reason`;
 * the web card parses it, and the secrets route takes the name and site from it.
 */
export function secretRequestReason(args: Args, username?: string): string {
  if (args.kind === 'login') {
    const retry = args.retry === true ? ` (retry${username === undefined ? '' : `, as ${username.replace(/[\r\n)]/gu, ' ')}`})` : ''
    return `Wants a login named ${String(args.name)} for ${checkSite(args.site)}${retry}: ${String(args.reason).trim()}`
  }
  return `Wants a secret named ${String(args.name)}: ${String(args.reason).trim()}`
}

/** Run after the person approved: report whether the secret is now usable. */
export async function runSecretRequest(deps: SecretRequestDeps, args: Args): Promise<string> {
  const problem = secretRequestProblem(args)
  if (problem !== undefined) return `Not asked: ${problem}.`
  const name = args.name as string
  if (args.kind === 'login') return await runLoginRequest(deps, name)
  const saved = (await deps.vault.list(deps.owner)).find(secret => secret.name === name)
  if (saved === undefined) return `The person did not save ${name}.`
  // The person approved this agent's request for this name, so this agent may use it.
  if (saved.agents !== 'all' && !saved.agents.includes(deps.agentId)) await deps.vault.put(deps.owner, name, { agents: [...saved.agents, deps.agentId] })
  return deps.sandbox
    ? `${name} is ready in $DSH_SECRETS_DIR (load it with \`set -a; . "$DSH_SECRETS_DIR/env"; set +a\` or read "$DSH_SECRETS_DIR/${name}").`
    : `${name} is saved, but secrets work only in sandbox chats; this chat runs on the server.`
}

async function runLoginRequest(deps: SecretRequestDeps, name: string): Promise<string> {
  const use = deps.sandbox ? 'Use type_secret.' : 'Secrets work only in sandbox chats, and this chat runs on the server.'
  const temp = deps.sessionId === undefined ? undefined : deps.vault.tempLogin(deps.sessionId, name)
  if (temp !== undefined) return `Saved ${name} (login for ${temp.site}) for this chat only. ${use}`
  const saved = (await deps.vault.list(deps.owner)).find(secret => secret.name === name && secret.kind === 'login')
  if (saved === undefined) return 'The person declined.'
  if (saved.agents !== 'all' && !saved.agents.includes(deps.agentId)) await deps.vault.put(deps.owner, name, { agents: [...saved.agents, deps.agentId] })
  return `Saved ${name} (login for ${saved.site ?? ''}). ${use}`
}

/** The username already held for NAME (this chat's temporary login, else the Vault's), to prefill a retry. */
async function knownUsername(deps: SecretRequestDeps, name: string): Promise<string | undefined> {
  const temp = deps.sessionId === undefined ? undefined : deps.vault.tempLogin(deps.sessionId, name)
  if (temp !== undefined) return temp.username
  return (await deps.vault.list(deps.owner)).find(secret => secret.name === name && secret.kind === 'login')?.username ?? undefined
}

const DESCRIPTION = [
  'Ask the person for a key, token or password you need and do not have (for example an API key for a script).',
  'They type it into a card; it is saved to their Vault for you, and you never see the value. In a sandbox chat it then appears as a file in $DSH_SECRETS_DIR.',
  'name: environment-variable style, capital letters, digits and _ (GITHUB_TOKEN). reason: one short sentence on what it is for.',
  'Never ask the person to paste a secret into the chat; use this tool instead.',
  'Logins (non-desktop chats only; on a desktop use `request_sign_in` instead): when a site needs a username and password and no Vault login for it is listed, call with kind "login", a name such as HN_LOGIN and site (the address or host). The person enters the username and password in the card (saved to the Vault, or used for this chat only); then use type_secret on the field. If the site then says the login is wrong, ask once more with retry: true and the same name (the card says it did not work and updates the saved login). After a second failure stop and tell the person; do not loop.',
].join('\n')

/** Register `secret_request` and its ask gate on an agent scope. */
export function mountSecretRequest(agentCtx: Context, deps: SecretRequestDeps): void {
  if (!deps.vault.enabled) return
  const definition = {
    name: SECRET_REQUEST_TOOL,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Secret name, e.g. GITHUB_TOKEN.' },
        reason: { type: 'string', description: 'What it is for, one short sentence.' },
        kind: { type: 'string', enum: ['value', 'login'], description: 'value (default): a key or token. login: a site, username and password.' },
        site: { type: 'string', description: 'For a login: the address or host name of the site, such as news.ycombinator.com.' },
        retry: { type: 'boolean', description: 'For a login: true when the saved login did not work on the site; the person re-enters it.' },
      },
      required: ['name', 'reason'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      return await runSecretRequest(deps, (args ?? {}) as Args)
    },
  } as ToolDefinition
  agentCtx.tools.register(definition)
  if (typeof (agentCtx as { on?: unknown }).on !== 'function') return
  agentCtx.on('tools/pre-execute', (async (exec: { name: string; arguments: unknown }, next: () => Promise<unknown>) => {
    if (exec.name !== SECRET_REQUEST_TOOL) return next()
    const args = (exec.arguments ?? {}) as Args
    if (secretRequestProblem(args) !== undefined) return next()
    const text = secretRequestReason(args, args.kind === 'login' && args.retry === true ? await knownUsername(deps, args.name as string) : undefined)
    return { kind: 'ask' as const, reason: text, displayReason: { en: text } }
  }) as never)
}
