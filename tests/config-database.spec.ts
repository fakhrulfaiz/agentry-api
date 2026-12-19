import { afterEach, describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'

const base = { workspaces: '/w', auth: { mode: 'development' as const, devKey: { key: 'k', owner: 'dev' } } }
const saved = process.env['DSH_HOME']
afterEach(() => { if (saved === undefined) delete process.env['DSH_HOME']; else process.env['DSH_HOME'] = saved })

describe('database config', () => {
  it('url only selects Postgres', () => {
    expect(Config({ ...base, database: { url: 'postgres://x' } }).database).toEqual({ url: 'postgres://x' })
  })

  it('file only selects SQLite', () => {
    expect(Config({ ...base, database: { file: '/var/a.db' } }).database).toEqual({ file: '/var/a.db' })
  })

  it('neither fails with a named error', () => {
    expect(() => Config({ ...base, database: {} })).toThrow(/"database.url" \(Postgres\) or "database.file" \(SQLite\) is required/)
  })

  it('both fail with a named error', () => {
    expect(() => Config({ ...base, database: { url: 'postgres://x', file: '/a.db' } })).toThrow(/not both/)
  })

  it('blank values count as unset (an empty env variable)', () => {
    expect(Config({ ...base, database: { url: '', file: '/a.db' } }).database).toEqual({ file: '/a.db' })
  })

  it('a relative file path resolves against the DSH home', () => {
    process.env['DSH_HOME'] = '/home/me/.agentry'
    expect(Config({ ...base, database: { file: 'agentry.db' } }).database).toEqual({ file: '/home/me/.agentry/agentry.db' })
  })
})
