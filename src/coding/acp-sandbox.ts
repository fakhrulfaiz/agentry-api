/**
 * The agents that speak the Agent Client Protocol, in a sandbox (`acp-agents.ts` lists them; on "This computer" they run
 * as installed there). The person gives an API key of their own: Google does not allow its Gemini CLI login in other
 * software, and the other makers do not say that theirs may be used this way. The key is one of the names in `keys`,
 * kept encrypted and handed to the one process that runs, never to the sandbox.
 */
import { EventEmitter } from 'node:events'
import type { AcpSpawn } from './acp.ts'
import { ADAPTERS, type CodingAdapter, type CodingToolId, type RunInput } from './adapter.ts'
import type { SubprocessService } from './run.ts'

/** A key an agent takes: the variable it reads, and whose key it is. */
export interface KeyName { env: string; label: string }

export interface SandboxAcp {
  args: readonly string[]
  keys: readonly KeyName[]
  /** Its own choice of a model is not one to rely on with these keys, so the person names one with the key. */
  needsModel?: true
  /** Hands the agent the chat's own tools where it does not take tool servers over the protocol: the run's server and its pass, as environment. */
  toolsEnv?(server: { url: string; token: string }): Record<string, string>
}

export interface SandboxAcpAdapter extends CodingAdapter { acp: SandboxAcp }

const OPENROUTER = { env: 'OPENROUTER_API_KEY', label: 'OpenRouter' }
const ANTHROPIC = { env: 'ANTHROPIC_API_KEY', label: 'Anthropic' }
const OPENAI = { env: 'OPENAI_API_KEY', label: 'OpenAI' }
const GEMINI = { env: 'GEMINI_API_KEY', label: 'Google Gemini' }
const DEEPSEEK = { env: 'DEEPSEEK_API_KEY', label: 'DeepSeek' }

const OPENCODE_MAKERS: Record<string, string> = { [OPENROUTER.env]: 'openrouter', [ANTHROPIC.env]: 'anthropic', [OPENAI.env]: 'openai', [GEMINI.env]: 'google', [DEEPSEEK.env]: 'deepseek' }

/** Every key variable: one that the sandbox itself has must not be used beside the person's. */
const ALL_KEYS = [OPENROUTER, ANTHROPIC, OPENAI, GEMINI, DEEPSEEK].map(key => key.env)

/** @returns the variable and the key in a stored credential; nothing when it is not one of the agent's. */
export function readKey(agent: SandboxAcp, credential: string | undefined): { env: string; value: string } | undefined {
  try {
    const { env, value } = JSON.parse(credential ?? '') as { env?: unknown; value?: unknown }
    return typeof env === 'string' && typeof value === 'string' && agent.keys.some(key => key.env === env) ? { env, value } : undefined
  } catch {
    return undefined
  }
}

const never = (): never => { throw new Error('This agent is driven over ACP') }

function agent(id: CodingToolId, name: string, command: string, install: string, acp: SandboxAcp, more: { env?(key: { env: string; value: string }): Record<string, string>; setup?: string; skills: NonNullable<CodingAdapter['skills']> }): SandboxAcpAdapter {
  return {
    id, name, command, npmPackage: '', version: '', install, acp,
    argv: (_input: RunInput) => [...acp.args],
    env(credential) {
      const key = readKey(acp, credential)
      return key === undefined ? {} : { [key.env]: key.value, ...(more.env?.(key) ?? {}) }
    },
    unset: ALL_KEYS,
    ...(more.setup === undefined ? {} : { setup: more.setup }),
    skills: more.skills,
    screen: () => [],
    drive: never,
  }
}

const npm = (...packages: string[]): string => `npm install -g --prefix "$HOME/.local" ${packages.join(' ')}`
const skills = (dir: string): NonNullable<CodingAdapter['skills']> => ({ dir, subdir: '', shared: true, argv: () => [] })

/** Pi has no tool servers: a small extension of ours asks the run's server for the tools and passes each call to it. */
const PI_EXTENSION = `
const { AGENTRY_TOOLS_URL: url, AGENTRY_TOOLS_TOKEN: token } = process.env
delete process.env.AGENTRY_TOOLS_TOKEN
let last = 0
const ask = async (method, params, signal) => {
  const res = await fetch(url, { method: 'POST', signal, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++last, method, params }) })
  const answer = await res.json()
  if (answer.error) throw new Error(answer.error.message)
  return answer.result
}
export default async function (pi) {
  if (!url || !token) return
  await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pi', version: '1' } })
  const { tools } = await ask('tools/list', {})
  for (const tool of tools) {
    pi.registerTool({
      name: tool.name, label: tool.title || tool.name, description: tool.description || tool.name, parameters: tool.inputSchema,
      async execute(_id, params, signal) {
        const result = await ask('tools/call', { name: tool.name, arguments: params }, signal)
        const content = (result.content || []).filter((part) => part.type === 'text' || part.type === 'image')
        if (result.isError) throw new Error(content.map((part) => part.text || '').join('\\n') || 'The tool failed')
        return { content, details: {} }
      },
    })
  }
}
`

const list: SandboxAcpAdapter[] = [
  agent('gemini', 'Gemini CLI', 'gemini', npm('@google/gemini-cli@0.74.1'), { args: ['--acp'], keys: [GEMINI] }, {
    env: () => ({ GEMINI_CLI_TRUST_WORKSPACE: 'true' }), skills: skills('~/.agents/skills'),
  }),
  agent('opencode', 'OpenCode', 'opencode', npm('opencode-ai@1.19.6'), { args: ['acp'], keys: [OPENROUTER, ANTHROPIC, OPENAI, GEMINI, DEEPSEEK], needsModel: true }, {
    // Only the maker whose key was given: without a chosen model OpenCode would send the chat to its own free ones. It reads Google's key under another name.
    env: key => ({
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: [OPENCODE_MAKERS[key.env]], share: 'disabled', autoupdate: false }),
      ...(key.env === GEMINI.env ? { GOOGLE_GENERATIVE_AI_API_KEY: key.value } : {}),
    }),
    skills: skills('~/.agents/skills'),
  }),
  agent('hermes', 'Hermes', 'hermes',
    'python3 -m venv "$HOME/.local/share/hermes-agent" && "$HOME/.local/share/hermes-agent/bin/pip" install -q "hermes-agent[acp,mcp]==0.19.0" && mkdir -p "$HOME/.local/bin" && ln -sfn "$HOME/.local/share/hermes-agent/bin/hermes" "$HOME/.local/bin/hermes"',
    { args: ['acp', '--accept-hooks'], keys: [OPENROUTER, ANTHROPIC, OPENAI, GEMINI, DEEPSEEK], needsModel: true }, { skills: skills('~/.hermes/skills') }),
  agent('pi', 'Pi', 'pi-acp', npm('--ignore-scripts', '@earendil-works/pi-coding-agent@1.11.0', 'pi-acp@0.0.36'), {
    args: [], keys: [OPENROUTER, ANTHROPIC, OPENAI, GEMINI, DEEPSEEK], needsModel: true,
    toolsEnv: ({ url, token }) => ({ AGENTRY_TOOLS_URL: url, AGENTRY_TOOLS_TOKEN: token }),
  }, {
    // Offline is about itself: its refreshed list of models can come without the ones for text, and then the next run finds none.
    env: () => ({ PI_OFFLINE: '1' }),
    // Its own copy of the list goes for the same reason. Without its greeting, which would read as the answer's start.
    setup: `mkdir -p "$HOME/.pi/agent/extensions"; rm -f "$HOME/.pi/agent/models-store.json"; [ -e "$HOME/.pi/agent/settings.json" ] || echo '{"quietStartup":true}' > "$HOME/.pi/agent/settings.json"; cat > "$HOME/.pi/agent/extensions/agentry-tools.js" <<'AGENTRY'${PI_EXTENSION}AGENTRY\n`,
    skills: skills('~/.agents/skills'),
  }),
]

export const SANDBOX_ACP: ReadonlyMap<CodingToolId, SandboxAcpAdapter> = new Map(list.map(one => [one.id, one]))

/** @returns how an agent runs in a sandbox. */
export const sandboxAdapter = (tool: CodingToolId): CodingAdapter | undefined => ADAPTERS.get(tool) ?? SANDBOX_ACP.get(tool)

interface Handle { stdin?: NodeJS.WritableStream; stdout?: NodeJS.ReadableStream; stderr?: NodeJS.ReadableStream; done: Promise<{ exitCode: number | null }>; terminate?: () => void }

/** Starts the agent in the sandbox where `runAcp` would start it on this computer. The environment is the sandbox's own and `env`. */
export function sandboxSpawn(subprocess: SubprocessService, adapter: CodingAdapter, env: Record<string, string>): AcpSpawn {
  return (_path, args, options) => {
    const child = subprocess.spawn({
      argv: ['bash', '-lc', `unset ${(adapter.unset ?? []).filter(name => env[name] === undefined).join(' ')}\n${adapter.setup ?? ''}exec ${adapter.command} "$@"`, adapter.command, ...args],
      cwd: options.cwd, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, graceMs: 3000, env,
    }) as Handle
    const events = new EventEmitter()
    void child.done.then(({ exitCode }) => { events.emit('exit', exitCode) }, () => { events.emit('exit', null) })
    child.stdin?.on('error', () => undefined)
    return {
      stdin: child.stdin, stdout: child.stdout, stderr: child.stderr,
      once: events.once.bind(events), kill: () => { try { child.terminate?.() } catch { /* already gone */ } return true },
    } as unknown as ReturnType<AcpSpawn>
  }
}
