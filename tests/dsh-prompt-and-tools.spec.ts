/** What Agentry relies on in DSH's own prompt and tool registry, checked against the real ones (fakes missed a rewording once). */
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { applyHostToolsRestrict } from '../src/host-tools.ts'
import { mountBotContacts, mountRoomInstructions } from '../src/mount-bot-social.ts'
import { mountAgentInstructions } from '../src/mount-instructions.ts'
import { MemorySessionDataService } from './support/live-session.ts'

// DSH's services load their scope module from its built entry; use that same copy (see working-directory.spec.ts).
const { createScope } = (await import(pathToFileURL(resolve(process.env['DSH_ROOT']!, 'packages/core/scope/lib/index.js')).href)) as typeof import('@deepseek-ai/dsh-scope')

async function agentScope(): Promise<{ ctx: Context; scoped: Context; key: object }> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  for (const plugin of [MemorySessionDataService, SessionProjectionRegistry, SystemPrompt, Tools, NativeRegistry]) await ctx.plugin(plugin as never, undefined as never)
  for (const name of ['read', 'bash']) ctx.tools.register({ name, description: name, parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '' } as never)
  const key = { id: 's1' }
  let scoped!: Context
  await ctx.plugin(Object.assign((inner: Context) => { scoped = createScope(inner, key as never).ctx }, { inject: ['tools', 'systemPrompt'] }) as never, undefined as never)
  return { ctx, scoped, key }
}

it('starts a built-in agent whose tool list names tools this computer does not have', async () => {
  const { scoped } = await agentScope()
  expect(() => applyHostToolsRestrict(scoped, { allow: ['read', 'pwsh', 'check_page'], deny: [] }, new Set(), true)).not.toThrow()
  expect(() => applyHostToolsRestrict(scoped, { allow: ['read', 'pwsh'], deny: [] }, new Set())).toThrow(/pwsh/)
})

it('takes {{ }} in instructions, contacts and chat lines as plain text', async () => {
  const { ctx, scoped, key } = await agentScope()
  mountAgentInstructions(scoped, 'Write {{Extract.total}} in the message.', 'Writer {{x}}')
  mountBotContacts(scoped, 'Ana: fills {{name}} in letters')
  mountRoomInstructions(scoped, { transcript: ['You: use {{Total.sum}}'] })
  const prompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: key } as never))
  for (const text of ['{{Extract.total}}', 'Writer {{x}}', '{{name}}', '{{Total.sum}}']) expect(prompt).toContain(text)
})
