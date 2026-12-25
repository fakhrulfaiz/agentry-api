import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { ServerResponse } from 'node:http'
import { ScreenRoutes } from '../src/gateway/screen.ts'
import { OwnDisplay, placeIn, windowsOf } from '../src/screen/own-display.ts'

const GNOME = { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }

/** A GNOME with a window list, and the program that holds the display. */
function desktop(options: { env?: Record<string, string>; version?: number } = {}) {
  const windows = [{ id: 1, title: "Ana's \\ notes", x: 10, y: 10, w: 400, h: 300 }]
  const moves: string[][] = []
  const children: Array<EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough }> = []
  const display = new OwnDisplay({
    platform: 'linux', env: options.env ?? GNOME, wait: async () => undefined,
    ask: async ([method, ...args]) => {
      if (method!.endsWith('GetVersion')) return `(uint32 ${String(options.version ?? 13)},)\n`
      if (method!.endsWith('GetRects')) return `('${JSON.stringify(windows).replace(/[\\']/gu, '\\$&')}',)\n`
      moves.push(args)
      return '(true,)\n'
    },
    start: () => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
      children.push(child)
      child.stdout.write('{"x":1280,"y":0,"width":1920,"height":1080}\n')
      return child as never
    },
  })
  const open = (id: number) => async () => { windows.push({ id, title: 'New', x: 20, y: 20, w: 700, h: 520 }); return 'opened' }
  return { display, moves, children, open }
}

describe('a display of their own for bots', () => {
  it('moves only the window that the step opened, and ends with the switch', async () => {
    const { display, moves, children, open } = desktop()
    expect(await display.during('launch_app', open(2))).toBe('opened')
    expect([children.length, moves]).toEqual([0, []])
    display.turn(true)
    expect(await display.during('mcp__cua-driver-mcp__launch_app', open(3))).toBe('opened')
    expect(moves).toEqual([['3', '1890', '280']])
    await display.during('click', async () => 'clicked')
    expect(children.length).toBe(1)
    expect(children[0]!.stdin.writableEnded).toBe(false)
    display.turn(false)
    expect(children[0]!.stdin.writableEnded).toBe(true)
  })

  it('goes on without one where it cannot be made', async () => {
    for (const other of [desktop({ env: { XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'GNOME' } }), desktop({ version: 12 })]) {
      other.display.turn(true)
      expect(await other.display.available()).toBe(false)
      expect(await other.display.during('launch_app', other.open(2))).toBe('opened')
      expect([other.children.length, other.moves]).toEqual([0, []])
    }
  })

  it('reads titles with quotes, and puts a big window at the corner', () => {
    expect(windowsOf(`('${JSON.stringify([{ id: 1, title: "a'b\"c", x: 1, y: 2, w: 3, h: 4 }]).replace(/[\\']/gu, '\\$&')}',)`)).toEqual([{ id: 1, x: 1, y: 2, width: 3, height: 4 }])
    expect(windowsOf('nonsense')).toEqual([])
    expect(placeIn({ x: 100, y: 0, width: 800, height: 600 }, { width: 900, height: 200 })).toEqual({ x: 100, y: 200 })
  })

  it('keeps the switch', async () => {
    const saved = new Map<string, unknown>()
    const store = () => ({ get: async (key: string) => saved.get(key), put: async (key: string, value: unknown) => { saved.set(key, value) }, list: async () => [] }) as never
    const reply = () => { const out: { body?: unknown } = {}; return { out, res: { writeHead: () => undefined, setHeader: () => undefined, end: (body?: string) => { if (body) out.body = JSON.parse(body) } } as unknown as ServerResponse } }
    const first = reply()
    const req = { [Symbol.asyncIterator]: async function* () { yield Buffer.from('{"on":true}') }, headers: {} } as never
    await new ScreenRoutes({} as never, undefined, store, desktop().display).setOwnDisplay(req, first.res)
    expect(first.out.body).toEqual({ on: true, available: true })
    const { display } = desktop()
    await new ScreenRoutes({} as never, undefined, store, display).load()
    expect(display.enabled).toBe(true)
  })
})
