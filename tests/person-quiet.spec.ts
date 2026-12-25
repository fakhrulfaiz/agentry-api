import { describe, expect, it } from 'vitest'
import { PERSON_BUSY_REASON, PersonQuiet, wantsFront } from '../src/screen/person-quiet.ts'

const FRONT = { delivery_mode: 'foreground', text: 'x' }

describe('waiting while the person uses the computer', () => {
  it('waits for a quiet second, does not count its own input, and gives up when the person goes on', async () => {
    let time = 0, last = 0, until = 3_000
    const quiet = new PersonQuiet({ idle: async () => time - last, now: () => time, wait: async (ms) => { time += ms; if (time < until) last = time } })
    expect(await quiet.before(FRONT)).toBeUndefined()
    expect(time).toBeGreaterThanOrEqual(3_900)
    last = time += 200
    quiet.after(FRONT)
    const before = time
    expect(await quiet.before(FRONT)).toBeUndefined()
    expect(time).toBe(before)
    last = time += 500
    until = Infinity
    expect(await quiet.before(FRONT)).toBe(PERSON_BUSY_REASON)
  })

  it('asks nothing for work in the background, and goes on where nothing says it', async () => {
    const silent = new PersonQuiet({ idle: async () => { throw new Error('asked') } })
    expect(await silent.before({ text: 'x' })).toBeUndefined()
    expect(await new PersonQuiet({ idle: async () => undefined }).before(FRONT)).toBeUndefined()
    expect([wantsFront('{"steps":[{"delivery_mode": "foreground"}]}'), wantsFront(undefined)]).toEqual([true, false])
  })
})
