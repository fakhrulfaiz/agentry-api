// Stands in for `claude -p` (control channel) and `codex app-server` when they are asked for their models. The first
// argument is the mode: ok, home (answers with what it was given), ended (a Codex login that ended), crash, hang.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const mode = process.argv[2]
if (mode === 'crash') process.exit(2)
if (mode === 'hang') setInterval(() => undefined, 1000)
const isCodex = process.argv.includes('app-server')
const home = process.env.HOME
const say = value => { process.stdout.write(`${JSON.stringify(value)}\n`) }

createInterface({ input: process.stdin }).on('line', (line) => {
  if (mode === 'hang') return
  const message = JSON.parse(line)
  if (isCodex) {
    if (message.id === undefined) return
    const first = mode === 'home' ? readFileSync(`${process.env.CODEX_HOME}/auth.json`, 'utf8') : 'GPT-9'
    const pages = { undefined: { data: [{ id: 'gpt-9', displayName: first, isDefault: true }, { id: 'secret', displayName: 'Hidden', hidden: true }], nextCursor: 'more' }, more: { data: [{ id: 'gpt-9-mini', displayName: 'GPT-9 mini' }], nextCursor: null } }
    say({ id: message.id, result: message.method === 'model/list' ? pages[message.params.cursor]
      : message.method === 'config/read' ? { config: { model: mode === 'home' ? home : null } }
        : message.method === 'account/read' ? { requiresOpenaiAuth: true, account: mode === 'ended' ? null : { type: 'chatgpt' } } : {} })
    return
  }
  if (process.argv.includes('--mcp-config') || !process.argv.includes('--strict-mcp-config')) process.exit(3)
  const response = message.request.subtype === 'initialize'
    ? { commands: [
        { name: 'compact', description: 'Free up context', argumentHint: '<instructions>', builtin: true },
        { name: 'login', description: 'Sign in', builtin: true },
        ...(mode === 'home' ? [] : [{ name: 'my-notes', description: 'Tidies notes (user)', argumentHint: '', source: 'user', descriptionEnding: ' (user)' }]),
      ], models: [
        { value: 'default', displayName: 'Default (recommended)', description: 'Opus 9 · Best', resolvedModel: 'claude-opus-9' },
        { value: 'opus', displayName: 'Opus', description: 'Opus 9 · Best', resolvedModel: 'claude-opus-9' },
        { value: mode === 'home' ? process.env.CLAUDE_CODE_OAUTH_TOKEN : 'claude-haiku-9[1m]', displayName: 'Haiku 9', description: 'Fast', resolvedModel: 'claude-haiku-9' },
      ] }
    : { applied: { model: mode === 'home' ? home : 'claude-haiku-9' } }
  say({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } })
}).on('close', () => { if (mode !== 'hang') process.exit(0) })
