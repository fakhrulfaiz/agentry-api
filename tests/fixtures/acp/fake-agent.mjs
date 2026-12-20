// A small ACP agent over stdio for tests. The first argument is the mode:
//   ok       message, a command tool call with a permission request, its output, a closing message, end_turn
//   wait     says it started, then waits for session/cancel and answers `cancelled`
//   stubborn like `wait` but ignores session/cancel (only a kill ends it)
//   crash    says something, writes to stderr and exits with code 3 during the prompt
//   env      reports the names of the environment variables that look like secrets, and its folder
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'

const mode = process.argv[2] ?? 'ok'
const known = new Set()
const waiting = new Map()
let counter = 0

const say = (client, sessionId, text) => client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })

acp.agent({ name: 'fake-acp-agent' })
  .onRequest('initialize', () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { loadSession: mode !== 'noload' } }))
  .onRequest('session/new', () => { counter += 1; const id = `fake-session-${counter}`; known.add(id); return { sessionId: id } })
  .onRequest('session/load', async ({ params, client }) => {
    if (!params.sessionId.startsWith('fake-session-')) throw new acp.RequestError(-32602, 'unknown session')
    known.add(params.sessionId)
    await say(client, params.sessionId, 'OLD HISTORY')
    return {}
  })
  .onNotification('session/cancel', ({ params }) => { if (mode !== 'stubborn') waiting.get(params.sessionId)?.() })
  .onRequest('session/prompt', async ({ params, client }) => {
    const sessionId = params.sessionId
    const task = params.prompt.map(block => block.type === 'text' ? block.text : '').join('')
    if (mode === 'wait' || mode === 'stubborn') {
      await say(client, sessionId, 'started')
      await new Promise((resolve) => { waiting.set(sessionId, resolve); setInterval(() => undefined, 1000) })
      return { stopReason: 'cancelled' }
    }
    if (mode === 'crash') {
      await say(client, sessionId, 'about to fail')
      process.stderr.write('boom: the agent fell over\n')
      process.exit(3)
    }
    if (mode === 'env') {
      const secrets = Object.keys(process.env).filter(name => /KEY|TOKEN|SECRET|PASSWORD|AGENTRY|DSH_|VAULT/iu.test(name))
      await say(client, sessionId, `secrets=[${secrets.join(',')}] cwd=${process.cwd()}`)
      return { stopReason: 'end_turn' }
    }
    await say(client, sessionId, 'Looking at it.')
    await client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'ls -la', kind: 'execute', status: 'pending', rawInput: { command: 'ls -la' } } })
    const answer = await client.request(acp.methods.client.session.requestPermission, {
      sessionId,
      toolCall: { toolCallId: 'call_1', title: 'ls -la', kind: 'execute', rawInput: { command: 'ls -la' } },
      options: [
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled'
    const allowed = outcome === 'yes' || outcome === 'always'
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: allowed ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: allowed ? 'file-a\nfile-b' : 'not run' } }] },
    })
    await client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'plan', entries: [{ content: 'list files', priority: 'medium', status: 'completed' }] } })
    await say(client, sessionId, `Done: permission=${outcome} session=${sessionId} task=${task}`)
    return { stopReason: 'end_turn' }
  })
  .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
