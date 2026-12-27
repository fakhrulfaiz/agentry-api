import { expect, it } from 'vitest'
import { BrainChildren } from '../src/coding/brain-children.ts'

it('answers a child that asks before it is known, and forgets it with its chat', async () => {
  const children = new BrainChildren()
  const early = children.get('child', 1_000)
  children.add('child', { owner: 'alice' as never, parent: 'chat', agentId: 'bot_ada' })
  expect(await early).toMatchObject({ parent: 'chat', agentId: 'bot_ada' })
  children.forget('chat')
  expect(await children.get('child', 5)).toBeUndefined()
})
