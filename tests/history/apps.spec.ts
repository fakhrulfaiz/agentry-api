import { describe, expect, it } from 'vitest'
import { createSessionHistory } from '../../src/history/session-history.ts'
import { FakeSessionQuery, logEvent } from '../support/fake-session-query.ts'

describe('apps', () => {
  it('keeps the latest successful version of each show_app app', async () => {
    const query = new FakeSessionQuery()
    let seq = 0
    const show = (callId: string, args: object, result: object | string, isError = false) => {
      query.append('s', logEvent('tool/call', { callId, name: 'show_app', arguments: JSON.stringify(args) }, ++seq, 5000))
      const text = typeof result === 'string' ? result : JSON.stringify(result)
      query.append('s', logEvent('tool/result', { message: { source: { kind: 'tool', callId }, content: [{ toolCallId: callId, content: [{ type: 'text', text }], isError }] } }, ++seq, seq * 1000))
    }
    show('c1', { title: 'Deck', kind: 'slides', html: '<p>1</p>' }, { app_id: 'app_a', title: 'Deck', kind: 'slides' })
    show('c2', { title: 'Calc', html: '<p>calc</p>' }, { app_id: 'app_b', title: 'Calc' })
    show('c3', { title: 'Deck v2', app_id: 'app_a', html: '<p>2</p>' }, { app_id: 'app_a', title: 'Deck v2', kind: 'slides' })
    show('c4', { title: 'Broken', app_id: 'app_a', html: '<p>3</p>' }, 'html is too large', true)
    expect(await createSessionHistory(query).apps('s')).toEqual([
      { app_id: 'app_a', title: 'Deck v2', kind: 'slides', updated_at: 6, versions: 2, html: '<p>2</p>', shown_ms: 6000 },
      { app_id: 'app_b', title: 'Calc', kind: 'app', updated_at: 4, versions: 1, html: '<p>calc</p>', shown_ms: 4000 },
    ])
  })
})
