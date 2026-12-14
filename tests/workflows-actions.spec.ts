import { describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { composioActions } from '../src/workflows/app-actions.ts'

const A = ownerId('alice')

function composio(answers: Record<string, unknown>, key: string | null = 'ck_x') {
  const sent: Array<{ name: string; args: unknown }> = []
  const actions = composioActions({
    key: async () => key ?? undefined,
    url: 'https://composio.test',
    call: async (_key, _url, name, args) => {
      sent.push({ name, args })
      return { ok: true, body: answers[name] as never }
    },
  })
  return { actions, sent }
}

describe('app actions for workflows', () => {
  it('finds an app’s actions with their inputs', async () => {
    const { actions } = composio({
      COMPOSIO_SEARCH_TOOLS: {
        data: {
          results: [{ primary_tool_slugs: ['GMAIL_SEND_EMAIL', 'SLACK_SEND'] }],
          tool_schemas: { GMAIL_SEND_EMAIL: { description: 'Send an email. More.', input_schema: { required: ['to'], properties: { to: { type: 'string', description: 'Who.' }, cc: { type: 'array' } } } } },
        },
      },
    })
    expect(await actions.search(A, 'gmail', 'send mail')).toEqual([{
      slug: 'GMAIL_SEND_EMAIL', description: 'Send an email. More.',
      inputs: [{ name: 'to', type: 'string', required: true, description: 'Who.' }, { name: 'cc', type: 'array', required: false }],
    }])
  })

  it('runs one action and gives back its data, or its error', async () => {
    const ok = composio({ COMPOSIO_MULTI_EXECUTE_TOOL: { successful: true, data: { results: [{ tool_slug: 'GMAIL_SEND_EMAIL', response: { successful: true, data: { id: 'm1' } } }] } } })
    expect(await ok.actions.call(A, 'GMAIL_SEND_EMAIL', { to: 'a' }, new AbortController().signal)).toEqual({ data: { id: 'm1' } })
    expect(ok.sent[0]!.args).toEqual({ tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { to: 'a' } }], sync_response_to_workbench: false })
    const none = composio({}, null)
    expect(await none.actions.call(A, 'GMAIL_SEND_EMAIL', {}, new AbortController().signal)).toMatchObject({ error: expect.stringMatching(/Composio key/) })
  })
})
