import { describe, expect, it } from 'vitest'
import { mountShowApp, RUN_SHEET_TOOL } from '../src/mount-show-app.ts'
import type { Runner } from '../src/throwaway.ts'

describe('run_sheet', () => {
  it('saves what the code made, but not over an edit the person made while it ran', async () => {
    const sheet = (value: number) => ({ sheets: [{ name: 'S', cells: { A1: value } }] })
    let edit: { appId: string; title: string; kind: string; html: string; createdAtMs: number } | undefined
    const store = { appEdits: { get: async () => edit, list: async () => [], put: async (row: typeof edit) => { edit = row } } }
    let meanwhile = () => {}
    const runner: Runner = { command: async () => ({ code: 0, stdout: '', stderr: '' }), univer: async () => { meanwhile(); return { content: sheet(2), result: null, logs: [] } } }
    const tools = new Map<string, { execute: (args: unknown) => Promise<unknown> }>()
    const ctx = { tools: { register: (t: { name: string; execute: (args: unknown) => Promise<unknown> }) => tools.set(t.name, t) } }
    const shown = { app_id: 'app_1', title: 'T', kind: 'sheet', html: JSON.stringify(sheet(1)), updated_at: 0, versions: 1, shown_ms: 1 }
    mountShowApp(ctx as never, { store, owner: 'o', sessionId: 's', apps: async () => [shown], runner } as never)
    const run = () => tools.get(RUN_SHEET_TOOL)!.execute({ app_id: 'app_1', code: 'x' })

    meanwhile = () => { edit = { appId: 'app_1', title: 'T', kind: 'sheet', html: JSON.stringify(sheet(9)), createdAtMs: Date.now() } }
    await expect(run()).rejects.toThrow(/edited a sheet while the code ran/)
    expect(edit?.html).toBe(JSON.stringify(sheet(9)))

    edit = undefined
    meanwhile = () => {}
    await expect(run()).resolves.toMatchObject({ saved: true })
    expect(JSON.parse(edit!.html)).toEqual(sheet(2))
  })
})
