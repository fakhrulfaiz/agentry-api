import { describe, expect, it } from 'vitest'
import { Personal } from '../src/personal.ts'
import { applyWords, readWords } from '../src/voice/words.ts'
import { MemoryStore } from './support/memory-store.ts'

const at = (hours: number) => new Date(Date.UTC(2026, 11, 27, hours)).toISOString()

describe('what is kept for a person', () => {
  it('sleeps until its time, wakes early, and belongs to one person', async () => {
    let now = Date.parse(at(8))
    const store = new MemoryStore()
    const personal = new Personal(() => store.opsSettings, () => now)
    await Promise.all([personal.snooze('me' as never, { id: 'a', until: at(9), mark: 'x' }), personal.snooze('me' as never, { id: 'b', until: at(12) }), personal.setWords('me' as never, [{ word: 'Wren' }])])
    expect(await personal.snoozed('me' as never)).toEqual([{ id: 'a', until: at(9), mark: 'x' }, { id: 'b', until: at(12), mark: '' }])
    expect(await personal.words('me' as never)).toEqual([{ word: 'Wren', heard: [] }])
    expect(await personal.snoozed('you' as never)).toEqual([])
    now = Date.parse(at(10))
    expect((await personal.snoozed('me' as never)).map(one => one.id)).toEqual(['b'])
    expect(await personal.snooze('me' as never, { id: 'b', until: null })).toEqual([])
    await expect(personal.snooze('me' as never, { id: 'c', until: at(9) })).rejects.toThrow('until')
    await expect(personal.setWords('me' as never, [{ word: '…' }])).rejects.toThrow('words')
  })
})

describe('your own words', () => {
  const words = readWords([{ word: 'Tailscale' }, { word: 'DeepSeek' }, { word: 'Termphin', heard: ['term fin', 'dolphin'] }, { word: 'Will' }, { word: 'Agentry' }])!
  it.each([
    ['Open tail scale, please.', 'Open Tailscale, please.'],
    ['Is deep-seek up? deepseek is.', 'Is DeepSeek up? DeepSeek is.'],
    ['Use Term Fin or term  fin.', 'Use Termphin or Termphin.'],
    ['Tailscole works', 'Tailscale works'],
    ['ask a gentry', 'ask Agentry'],
    // Other words stay as they are.
    ['I will ask the agent about gentry and tailscales.', 'I will ask the agent about gentry and tailscales.'],
    ['The term. Fin is far.', 'The term. Fin is far.'],
    ['Dolphins swim.', 'Dolphins swim.'],
  ])('%s', (said, wanted) => { expect(applyWords(said, words)).toBe(wanted) })
})
