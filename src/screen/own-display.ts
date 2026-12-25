/**
 * A display of its own for bots, on Linux with GNOME (Wayland): GNOME makes a second display that no monitor shows, and
 * the windows a bot opens are moved there, so they do not cover the person's work. Mouse and keyboard stay shared: a step
 * that needs a window in front still waits for the person (`person-quiet.ts`).
 *
 * GNOME keeps such a display while something records it, so a small `gjs` program does that, with the parts of GNOME's
 * own screen recorder (gjs, GStreamer, PipeWire). It ends with this process, on Stop, and when no step came for a while;
 * GNOME then puts the windows back on the person's display. The window list and the move are of cua-driver's GNOME helper.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

export interface Rect { x: number; y: number; width: number; height: number }
interface Window extends Rect { id: number }

/** Without a step for this long the display goes away. */
const IDLE_MS = 10 * 60_000
/** How long a started app may take to show its window. */
const WINDOW_MS = 4_000
/** The first version of the helper that can move a window. */
const HELPER_VERSION = 13

/** The tools that open a window. */
const OPENS = /(?:^|__)(?:launch_app|open_app)$/u

/** Prints the display's place as one line of JSON, and holds it until its input ends. */
const HOLDER = `
imports.gi.versions.Gst = '1.0'
const { Gio, GLib, Gst } = imports.gi
Gst.init(null)
const loop = GLib.MainLoop.new(null, false)
const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null)
const SC = 'org.gnome.Mutter.ScreenCast', DC = 'org.gnome.Mutter.DisplayConfig'
const call = (name, path, iface, method, args) => bus.call_sync(name, path, iface, method, args, null, Gio.DBusCallFlags.NONE, 5000, null).recursiveUnpack()
const places = () => call(DC, '/org/gnome/Mutter/DisplayConfig', DC, 'GetCurrentState', null)[2].map(l => [l[0], l[1]])
const before = places().map(String)
const session = call(SC, '/org/gnome/Mutter/ScreenCast', SC, 'CreateSession', new GLib.Variant('(a{sv})', [{}]))[0]
const stream = call(SC, session, SC + '.Session', 'RecordVirtual', new GLib.Variant('(a{sv})', [{ 'cursor-mode': new GLib.Variant('u', 1), 'is-platform': new GLib.Variant('b', true) }]))[0]
let pipeline
bus.signal_subscribe(SC, SC + '.Stream', 'PipeWireStreamAdded', stream, null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
  pipeline = Gst.parse_launch('pipewiresrc path=' + params.recursiveUnpack()[0] + ' ! video/x-raw,width=WIDTH,height=HEIGHT,max-framerate=5/1 ! fakesink sync=false')
  pipeline.set_state(Gst.State.PLAYING)
})
call(SC, session, SC + '.Session', 'Start', null)
let tries = 0
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
  const place = places().find(one => !before.includes(String(one)))
  if (place) { print(JSON.stringify({ x: place[0], y: place[1], width: WIDTH, height: HEIGHT })); return GLib.SOURCE_REMOVE }
  if (++tries > 80) loop.quit()
  return GLib.SOURCE_CONTINUE
})
const input = new Gio.UnixInputStream({ fd: 0 })
input.read_bytes_async(1, GLib.PRIORITY_DEFAULT, null, () => loop.quit())
loop.run()
if (pipeline) pipeline.set_state(Gst.State.NULL)
`

type Ask = (args: string[]) => Promise<string>
const gdbus: Ask = args => new Promise((resolve, reject) => {
  execFile('gdbus', ['call', '--session', '--timeout', '3', '-d', 'org.cua.WinRects', '-o', '/org/cua/WinRects', '-m', ...args], { timeout: 4_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => { if (error === null) resolve(stdout); else reject(error) })
})

/** The JSON inside gdbus's answer `('…',)`. */
export function windowsOf(answer: string): Window[] {
  const text = /^\('([\s\S]*)',\)\s*$/u.exec(answer)?.[1] ?? /^\("([\s\S]*)",\)\s*$/u.exec(answer)?.[1]
  if (text === undefined) return []
  try {
    // gdbus escapes the quotes and backslashes of the text it prints.
    return (JSON.parse(text.replace(/\\([\\'"])/gu, '$1')) as Array<{ id: number; x: number; y: number; w: number; h: number }>).map(({ id, x, y, w, h }) => ({ id, x, y, width: w, height: h }))
  } catch { return [] }
}

/** Where a window goes: in the middle of the display, and at its corner when it is bigger. */
export const placeIn = (display: Rect, window: Pick<Rect, 'width' | 'height'>): { x: number; y: number } => ({
  x: display.x + Math.max(0, Math.round((display.width - window.width) / 2)),
  y: display.y + Math.max(0, Math.round((display.height - window.height) / 2)),
})

export interface OwnDisplayOptions {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  ask?: Ask
  start?: () => ChildProcessWithoutNullStreams
  wait?: (ms: number) => Promise<void>
}

export class OwnDisplay {
  /** The person's switch. */
  enabled = false
  #child: ChildProcessWithoutNullStreams | undefined
  #place: Promise<Rect | undefined> | undefined
  #idle: NodeJS.Timeout | undefined
  readonly #platform: NodeJS.Platform
  readonly #env: Record<string, string | undefined>
  readonly #ask: Ask
  readonly #start: () => ChildProcessWithoutNullStreams
  readonly #wait: (ms: number) => Promise<void>

  constructor(options: OwnDisplayOptions = {}) {
    this.#platform = options.platform ?? process.platform
    this.#env = options.env ?? process.env
    this.#ask = options.ask ?? gdbus
    this.#start = options.start ?? (() => spawn('gjs', ['-c', HOLDER.replaceAll('WIDTH', '1920').replaceAll('HEIGHT', '1080')], { stdio: ['pipe', 'pipe', 'pipe'] }))
    this.#wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  }

  /** Whether this desktop can have one: GNOME on Wayland, with the helper that can move windows. */
  async available(): Promise<boolean> {
    if (this.#platform !== 'linux' || this.#env['XDG_SESSION_TYPE'] !== 'wayland' || !/gnome/iu.test(this.#env['XDG_CURRENT_DESKTOP'] ?? '')) return false
    const answer = await this.#ask(['org.cua.WinRects.GetVersion']).catch(() => '')
    return Number(/uint32 (\d+)/u.exec(answer)?.[1] ?? 0) >= HELPER_VERSION
  }

  /** The person's switch; off also takes the display away. */
  turn(on: boolean): void {
    this.enabled = on
    if (!on) this.stop()
  }

  /** The display, made now when there is none; `undefined` where it is off or cannot be made, and the work goes on without. */
  async #display(): Promise<Rect | undefined> {
    clearTimeout(this.#idle)
    this.#idle = setTimeout(() => this.stop(), IDLE_MS)
    this.#idle.unref()
    this.#place ??= this.#open()
    return this.#place
  }

  async #open(): Promise<Rect | undefined> {
    if (!await this.available()) { this.#place = undefined; return undefined }
    const child = this.#start()
    this.#child = child
    return new Promise((resolve) => {
      const ended = (): void => {
        if (this.#child === child) { this.#child = undefined; this.#place = undefined }
        resolve(undefined)
      }
      let text = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        text += chunk
        const line = text.split('\n').slice(0, -1).find(one => one.startsWith('{'))
        if (line !== undefined) resolve(JSON.parse(line) as Rect)
      })
      child.stderr.resume()
      child.stdin.on('error', () => undefined)
      child.once('error', ended)
      child.once('exit', ended)
    })
  }

  /** Ends the display; GNOME puts its windows back on the person's. */
  stop(): void {
    clearTimeout(this.#idle)
    const child = this.#child
    this.#child = undefined
    this.#place = undefined
    child?.stdin.end()
  }

  async #windows(): Promise<Window[]> { return windowsOf(await this.#ask(['org.cua.WinRects.GetRects']).catch(() => '')) }

  /** Runs one screen step. With the switch on there is a display first, and a window that the step opens goes there. */
  async during<T>(tool: string, act: () => Promise<T>): Promise<T> {
    if (!this.enabled) return act()
    const display = await this.#display()
    if (display === undefined || !OPENS.test(tool)) return act()
    const known = new Set((await this.#windows()).map(window => window.id))
    const result = await act()
    for (let waited = 0; waited < WINDOW_MS; waited += 200) {
      const opened = (await this.#windows()).filter(window => !known.has(window.id) && window.width > 0)
      for (const window of opened) {
        const { x, y } = placeIn(display, window)
        await this.#ask(['org.cua.WinRects.Move', String(window.id), String(x), String(y)]).catch(() => undefined)
      }
      if (opened.length > 0) break
      await this.#wait(200)
    }
    return result
  }
}

/** The one of this computer. */
export const ownDisplay = new OwnDisplay()
