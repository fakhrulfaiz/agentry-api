/**
 * A follow-up to a helper or saved agent (`delegate { continue }`) is open work until the child has delivered its answer,
 * so a bot chat keeps following the session and a Kanban card stays in Progress. The ledger, the open set and the card
 * watcher are the real classes; the subagent service stands in for DSH's: `sendMessage` accepts the message and
 * `waitForTreeWork` settles after the child's answer was delivered to the parent.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { DelegationLedger } from '../src/delegation/ledger.ts'
import { OpenDelegations } from '../src/delegation/open.ts'
import { helperTarget } from '../src/delegation/sources.ts'
import { watchCardTurn } from '../src/kanban/watch.ts'

function world() {
  const open = new OpenDelegations()
  const ledger = new DelegationLedger({ opened: id => { open.opened('chat_1', id) }, closed: id => { open.closed('chat_1', id) } })
  let first!: (value: unknown) => void
  let joined!: () => void
  const subagents = {
    startActivation: vi.fn(async () => ({ childId: 'helper_1', result: new Promise((resolve) => { first = resolve }) })),
    sendMessage: vi.fn(async () => 'msg_1'),
    interrupt: vi.fn(),
    rootOf: (agent: unknown) => agent,
    waitForTreeWork: vi.fn(() => new Promise<boolean>((resolve) => { joined = () => { resolve(true) } })),
  }
  const ctx = { get: (name: string) => name === 'subagents' ? subagents : undefined } as unknown as Context
  const exec = { agent: { session: { id: 'chat_1' } }, signal: new AbortController().signal } as never
  return { open, ledger, subagents, ctx, exec, finishFirst: () => { first({ stopReason: 'completed' }) }, finishFollowUp: () => { joined() } }
}

describe('a follow-up to a helper', () => {
  it('keeps the chat open until the continued child has delivered its answer', async () => {
    const w = world()
    await helperTarget(w.ctx, w.ledger).start({ task: 'look it up', exec: w.exec })
    expect(w.open.isOpen('chat_1')).toBe(true)
    w.finishFirst()
    await vi.waitFor(() => { expect(w.open.isOpen('chat_1')).toBe(false) })
    // The bot hears the result and asks the helper something more.
    await w.ledger.get('helper_1')!.continueWith!({ task: 'and the other one', exec: w.exec })
    expect(w.subagents.sendMessage).toHaveBeenCalledOnce()
    expect(w.open.isOpen('chat_1')).toBe(true)
    expect(w.ledger.get('helper_1')!.state).toBe('running')
    w.finishFollowUp()
    await vi.waitFor(() => { expect(w.open.isOpen('chat_1')).toBe(false) })
    expect(w.ledger.get('helper_1')!.state).toBe('done')
  })

  it('a Kanban card does not go to Review while its continued helper still works', async () => {
    const w = world()
    await helperTarget(w.ctx, w.ledger).start({ task: 'look it up', exec: w.exec })
    w.finishFirst()
    await vi.waitFor(() => { expect(w.open.isOpen('chat_1')).toBe(false) })
    await w.ledger.get('helper_1')!.continueWith!({ task: 'more', exec: w.exec })
    const listeners = new Set<(event: { type: string }) => void>()
    const outcome = vi.fn()
    void watchCardTurn({ subscribe: (_id, listener) => { listeners.add(listener as never); return () => { listeners.delete(listener as never) } }, open: w.open }, 'chat_1').then(outcome)
    for (const listener of listeners) listener({ type: 'agent.session.idle' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(outcome).not.toHaveBeenCalled()
    w.finishFollowUp()
    await vi.waitFor(() => { expect(w.open.isOpen('chat_1')).toBe(false) })
    for (const listener of listeners) listener({ type: 'agent.session.idle' })
    await vi.waitFor(() => { expect(outcome).toHaveBeenCalledWith('idle') })
  })

  it('the two-hour limit on a card stops while the chat waits for the owner', async () => {
    vi.useFakeTimers()
    try {
      let emit: (event: { type: string; session?: { required_actions?: { type?: string }[] } }) => void = () => undefined
      const outcome = vi.fn()
      void watchCardTurn({ subscribe: (_id, listener) => { emit = listener; return () => undefined }, open: { isOpen: () => false } }, 'chat_q', 1000).then(outcome)
      emit({ type: 'agent.session.requires_action', session: { required_actions: [{ type: 'approval' }] } })
      await vi.advanceTimersByTimeAsync(5000)
      expect(outcome).not.toHaveBeenCalled()
      emit({ type: 'agent.session.in_progress', session: { required_actions: [] } })
      await vi.advanceTimersByTimeAsync(1001)
      expect(outcome).toHaveBeenCalledWith('failed')
    } finally {
      vi.useRealTimers()
    }
  })
})
