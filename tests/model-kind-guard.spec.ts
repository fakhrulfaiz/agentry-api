import { describe, expect, it } from 'vitest'
import { AgentsApiRequestError } from '../src/errors.ts'
import { assertChatModel } from '../src/gateway/util.ts'

describe('assertChatModel', () => {
  it('lets a chat model through and refuses a decision model with a plain message', () => {
    expect(() => assertChatModel({}, 'deepseek-flash')).not.toThrow()
    try {
      assertChatModel({ 'typesafe/jev-1.13': 'decision' }, 'typesafe/jev-1.13')
      throw new Error('expected a refusal')
    } catch (error) {
      expect(error).toBeInstanceOf(AgentsApiRequestError)
      expect(error).toMatchObject({ status: 400, code: 'model_not_for_chat' })
      expect((error as Error).message).toContain('decision model')
    }
  })
})
