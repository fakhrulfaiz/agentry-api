import { describe, expect, it } from 'vitest'
import { speedUpSessionLookup } from '../../src/history/session-lookup.ts'

/** The four methods of DSH's JSONL store the speed-up relies on, over made-up folders. */
function store(folders: Record<string, string[]>) {
  let open = 0
  const stats = { peak: 0, original: 0 }
  const persistence = {
    findLog: async (_id: string): Promise<unknown> => { stats.original++; return 'original' },
    listProjectDirs: async () => Object.keys(folders),
    rejectLegacyFlatArtifact: async () => {},
    resolveGenerationInDirectory: async (dir: string) => {
      stats.peak = Math.max(stats.peak, ++open)
      await new Promise(resolve => setTimeout(resolve, 5))
      open--
      const [project, id] = dir.split('/')
      return folders[project!]!.includes(id!) ? { sourcePath: dir } : undefined
    },
  }
  return { persistence, stats }
}

describe('speedUpSessionLookup', () => {
  it('finds the session looking in several folders at once', async () => {
    const { persistence, stats } = store({ a: [], b: ['sess_1'], c: [], d: [] })
    expect(speedUpSessionLookup(persistence)).toBe(true)
    expect(await persistence.findLog('sess_1')).toEqual({ sourcePath: 'b/sess_1' })
    expect(await persistence.findLog('sess_none')).toBeUndefined()
    expect(stats.peak).toBeGreaterThan(1)
    expect(stats.original).toBe(0)
  })

  it('still refuses a session stored twice', async () => {
    const { persistence } = store({ a: ['sess_1'], b: ['sess_1'] })
    speedUpSessionLookup(persistence)
    await expect(persistence.findLog('sess_1')).rejects.toThrow('duplicate')
  })

  it('leaves an id that would be escaped on disk to the original', async () => {
    const { persistence } = store({ a: [] })
    speedUpSessionLookup(persistence)
    expect(await persistence.findLog('../etc')).toBe('original')
  })

  it('does nothing to a store without those methods', () => {
    const other = { findLog: async () => 'kept' }
    expect(speedUpSessionLookup(other)).toBe(false)
    expect(speedUpSessionLookup(undefined)).toBe(false)
  })
})
