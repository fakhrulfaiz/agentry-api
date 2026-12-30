/**
 * The commands of an agent's own program for the `/` menu while it is a chat's brain, as the program lists them itself.
 * What only makes sense at the program's own prompt, or what Agentry sets in its own place (model, sign-in, servers,
 * plugins), is left out; anything new a program brings shows by itself.
 */
export interface BrainCommand {
  name: string
  description: string
  input_hint?: string
  /** `user`: the person's own skill or command on this computer; `builtin`: comes with the program. */
  source: 'builtin' | 'user'
}

type Json = Record<string, unknown>
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''

/** Of Claude Code. */
const CLAUDE_HIDDEN: ReadonlySet<string> = new Set([
  // Set in Agentry, or done by it.
  'agents', 'clear', 'color', 'config', 'effort', 'fast', 'login', 'logout', 'mcp', 'model', 'output-style', 'permissions', 'plugin', 'rename', 'resume', 'exit', 'hooks', 'memory',
  'reload-plugins', 'reload-skills', 'update-config', 'keybindings-help', 'fewer-permission-prompts', 'auto-mode-setup', 'autocompact', 'plugin-authoring',
  // Need a session that stays open, or the program's own window or service.
  'focus', 'loop', 'schedule', 'list-agents', 'recap', 'debug', 'doctor', 'heapdump', 'insights', 'team-onboarding', 'workflow-launch-exec',
])
/** Its plan mode: the flag, not one of its commands (`slash.ts` `planOf`). */
const CLAUDE_PLAN: BrainCommand = { name: 'plan', description: 'Think it through and write a plan; change nothing', input_hint: 'task', source: 'builtin' }

const NAME = /^[A-Za-z0-9][\w.:-]*$/u
const MAX = 200

const short = (words: string): string => {
  const line = words.split('\n')[0]!.trim()
  return line.length <= 160 ? line : `${line.slice(0, 159).trimEnd()}…`
}

/** From the answer to `initialize`. A command of a project is not in it: the program is asked in an empty folder. */
export function claudeCommands(answer: Json): BrainCommand[] {
  const found = (Array.isArray(answer['commands']) ? answer['commands'] as Json[] : []).flatMap((row): BrainCommand[] => {
    const name = text(row['name'])
    if (!NAME.test(name) || CLAUDE_HIDDEN.has(name)) return []
    const ending = typeof row['descriptionEnding'] === 'string' ? row['descriptionEnding'] : ''
    const said = typeof row['description'] === 'string' ? row['description'] : ''
    const about = text(row['menuDescription']) || (ending !== '' && said.endsWith(ending) ? said.slice(0, -ending.length) : said)
    const hint = text(row['argumentHint'])
    return [{ name, description: short(about), ...(hint === '' ? {} : { input_hint: short(hint) }), source: row['builtin'] === true ? 'builtin' : 'user' }]
  })
  return found.length === 0 ? [] : [CLAUDE_PLAN, ...found.filter(command => command.name !== 'plan')].slice(0, MAX)
}

/** From an ACP agent's `available_commands_update`. ACP does not say whose a command is. */
export function acpCommands(list: unknown): BrainCommand[] {
  return (Array.isArray(list) ? list as Json[] : []).flatMap((row): BrainCommand[] => {
    const name = text(row['name'])
    const input = typeof row['input'] === 'object' && row['input'] !== null ? text((row['input'] as Json)['hint']) : ''
    return NAME.test(name) ? [{ name, description: short(text(row['description'])), ...(input === '' ? {} : { input_hint: short(input) }), source: 'builtin' }] : []
  }).slice(0, MAX)
}
