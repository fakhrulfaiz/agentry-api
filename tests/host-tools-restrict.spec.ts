import { describe, expect, it } from 'vitest'
import { applyHostToolsRestrict, unknownRestrictNames } from '../src/host-tools.ts'

describe('host tools mask', () => {
  it('stays strict for saved masks, and drops unknown names for built-in agents and helpers', () => {
    const calls: Array<{ allow?: string[]; deny: string[] }> = []
    const known = new Set(['read', 'project_list'])
    const ctx = { tools: { restrict: (f: { allow?: string[]; deny: string[] }) => {
      calls.push(f)
      const unknown = [...(f.allow ?? []), ...f.deny].filter(n => !known.has(n))
      if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tools ${unknown.map(n => `"${n}"`).join(', ')}; known inherited tools: read`)
      return () => {}
    } } }
    expect(() => applyHostToolsRestrict(ctx as never, { allow: ['read', 'glob'], deny: [] }, new Set())).toThrow(/unknown/)
    applyHostToolsRestrict(ctx as never, { allow: ['read', 'schedule_create', 'glob'], deny: [] }, new Set(), true)
    expect(calls.at(-1)?.allow).toEqual(['read'])
    expect(unknownRestrictNames(new Error('boom'))).toBeUndefined()
  })

  it('hides an inherited tool even when the scope registers one of that name, and drops it when no preset has it', () => {
    const calls: Array<{ deny: string[] }> = []
    const known = new Set(['read', 'delegate', 'plugin_manager'])
    const ctx = { tools: { restrict: (f: { deny: string[] }) => {
      calls.push(f)
      const unknown = f.deny.filter(n => !known.has(n))
      if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tools ${unknown.map(n => `"${n}"`).join(', ')}; known inherited tools: read`)
      return () => {}
    } } }
    applyHostToolsRestrict(ctx as never, null, new Set(['delegate']), false, [], ['delegate'])
    expect(calls.at(-1)?.deny).toContain('delegate')
    known.delete('delegate')
    applyHostToolsRestrict(ctx as never, null, new Set(['delegate']), false, [], ['delegate'])
    expect(calls.at(-1)?.deny).not.toContain('delegate')
  })
})
