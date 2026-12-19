/**
 * Runs code the agent wrote in a throwaway Agentry Sandbox container: no network, no credentials. One container per image
 * serves a chat's calls while they keep coming and is deleted after a short idle time. What comes back is untrusted; the
 * caller checks it like any other content.
 */
import { runInEnvd, SandboxApiError, type SandboxApi, type WireSandbox } from '@agentry/sandbox/client'

/** Thrown when a run did not work; the message is what the model reads. */
export class RunError extends Error {}

export interface RunResult {
  content: unknown
  /** What the code returned, and what it logged. */
  result: unknown
  logs: string[]
}
export interface Runner {
  /** Run code against stored content of one kind. */
  univer(kind: 'sheet' | 'doc' | 'deck' | 'python', content: string, code: string, csv?: Uint8Array): Promise<RunResult>
  /** Convert a file with LibreOffice. `from` and `to` are extensions, without the dot. Absent without the office image. */
  convert?(bytes: Uint8Array, from: string, to: string): Promise<Uint8Array>
  /** Open an HTML page in Chromium and report what happened. Absent without the browser image. */
  page?(html: string): Promise<PageReport>
  /** Run a command in a fresh directory holding `files`. */
  command(files: Record<string, string>, command: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }>
}

export interface PageReport {
  errors: string[]
  /** Addresses the page asked for and could not have, this container being offline. */
  external: string[]
  broken_images: string[]
  /** How far the page is wider than a 1280px window, in px. */
  overflow_px: number
  text: string
}

/** The images jobs run in. `run` has Univer and the runner (`images/run/`); the others are optional. */
export interface RunImages { run: string; office?: string | undefined; browser?: string | undefined }

const PAGE_SCRIPT = `
const { chromium } = require(require('child_process').execSync('npm root -g').toString().trim() + '/@playwright/mcp/node_modules/playwright-core')
;(async () => {
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors = [], external = new Set()
  page.on('pageerror', e => errors.push(String(e && e.stack || e).slice(0, 600)))
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text().slice(0, 600)) })
  await page.route(/^https?:/, route => { external.add(route.request().url().slice(0, 200)); return route.abort() })
  await page.goto('file:///workspace/page/index.html', { waitUntil: 'load', timeout: 15000 }).catch(e => errors.push(String(e).slice(0, 300)))
  await page.waitForTimeout(1500)
  const seen = await page.evaluate(() => ({
    broken: [...document.images].filter(i => i.complete && i.naturalWidth === 0 && !/^https?:/.test(i.src)).map(i => (i.getAttribute('src') || '(no src)').slice(0, 200)),
    overflow: Math.max(0, document.documentElement.scrollWidth - 1280),
    text: (document.body ? document.body.innerText : '').slice(0, 2500),
  }))
  require('fs').writeFileSync('/workspace/page/out.json', JSON.stringify({ errors: errors.slice(0, 20), external: [...external].slice(0, 20), broken_images: seen.broken.slice(0, 20), overflow_px: seen.overflow, text: seen.text }))
  await browser.close()
})().catch(e => { console.error(String(e)); process.exit(1) })
`

const RUN_SECONDS = 20
const START_MS = 90_000
const OUTPUT_MAX = 8 * 1024 * 1024
const IN = '/workspace/in.json'
const OUT = '/workspace/out.json'
const FULL = '/workspace/full.csv'

interface Box { api: SandboxApi; owner: string; id: Promise<string>; queue: Promise<unknown>; timer?: NodeJS.Timeout | undefined }
const boxes = new Map<string, Box>()

/**
 * Deletes the owner's containers no call is using: the ones waiting out their idle time, and any a restart of this
 * server left behind.
 */
async function freeIdle(api: SandboxApi, owner: string): Promise<void> {
  const busy = new Set<string>()
  for (const [key, box] of boxes) {
    if (box.owner !== owner) continue
    if (box.timer === undefined) { const id = await Promise.race([box.id.catch(() => undefined), Promise.resolve(undefined)]); if (id) busy.add(id); continue }
    clearTimeout(box.timer)
    boxes.delete(key)
  }
  // Another chat's container may still be starting and so have no id yet: leave the listing alone then.
  if ([...boxes.values()].filter(box => box.owner === owner).length > busy.size + 1) return
  await Promise.all((await api.list()).filter(box => !busy.has(box.id)).map(box => api.remove(box.id).catch(() => undefined)))
}

async function start(api: SandboxApi, owner: string, image: string): Promise<string> {
  const create = () => api.create({ name: 'code run', template: { image, network: 'off', resources: { cpus: 1, memory_mb: 1024 } } })
  let box: WireSandbox
  try {
    box = await create().catch(async (error: unknown) => {
      if (!(error instanceof SandboxApiError) || error.code !== 'quota_exceeded') throw error
      await freeIdle(api, owner)
      return await create()
    })
  } catch (error) {
    if (error instanceof SandboxApiError) throw new RunError(`Code cannot run right now (${error.message}). Use the other editing tools instead.`)
    throw error
  }
  const since = Date.now()
  while (box.state === 'provisioning' && Date.now() - since < START_MS) {
    await new Promise(resolve => setTimeout(resolve, 300))
    box = await api.get(box.id)
  }
  if (box.state !== 'running') {
    void api.remove(box.id).catch(() => undefined)
    throw new RunError(`Code cannot run right now (${box.error ?? 'the container did not start'}). Use the other editing tools instead.`)
  }
  return box.id
}

/**
 * @param api - the sandbox service client of `owner`.
 * @param owner - who these containers are counted against; nothing else may create sandboxes as it.
 * @param images - the images to run in.
 * @param key - calls with the same key (one chat) share a container, one at a time.
 * @param idleMs - how long a container waits for the next call before it is deleted.
 */
/** The images this server is set up to run jobs in, or undefined when it is not. */
export function runImagesFromEnv(env: NodeJS.ProcessEnv): RunImages | undefined {
  const run = env['AGENTRY_RUN_IMAGE']?.trim()
  if (!run) return undefined
  return { run, office: env['AGENTRY_RUN_OFFICE_IMAGE']?.trim() || undefined, browser: env['AGENTRY_RUN_BROWSER_IMAGE']?.trim() || undefined }
}

export function createRunner(api: SandboxApi, owner: string, images: RunImages, chat: string, idleMs = 120_000): Runner {
  const drop = (key: string, box: Box) => {
    if (boxes.get(key) === box) boxes.delete(key)
    clearTimeout(box.timer)
    void box.id.then(id => api.remove(id)).catch(() => undefined)
  }
  async function once(id: string, input: object, csv?: Uint8Array): Promise<RunResult> {
    const envd = api.envd(id)
    // The container serves several calls: a file left by the one before is not this call's.
    if (csv !== undefined) await envd.writeFile(FULL, csv, 'agent')
    else await runInEnvd(envd, 'agent', `rm -f ${FULL}`, { timeoutMs: 20_000 })
    await envd.writeFile(IN, new TextEncoder().encode(JSON.stringify(input)), 'agent')
    const exec = await runInEnvd(envd, 'agent', `rm -f ${OUT}; timeout -s KILL ${String(RUN_SECONDS)} node /opt/agentry-run/run.mjs ${IN} ${OUT}`, { timeoutMs: (RUN_SECONDS + 20) * 1000 })
    if (exec.code === 137) throw new RunError(`The code was stopped after ${String(RUN_SECONDS)} seconds. Look for a loop that does not end, or change more in one call to Univer.`)
    if (exec.code !== 0) throw new RunError(`The code could not be run (exit ${String(exec.code)}).`)
    const bytes = await envd.readFile(OUT, 'agent')
    if (bytes.byteLength > OUTPUT_MAX) throw new RunError('The code produced more data than can be saved.')
    let out: { ok?: unknown; error?: unknown; content?: unknown; result?: unknown; logs?: unknown }
    try { out = JSON.parse(new TextDecoder().decode(bytes)) as typeof out } catch { throw new RunError('The code did not leave a readable result.') }
    const logs = Array.isArray(out.logs) ? out.logs.filter((l): l is string => typeof l === 'string') : []
    if (out.ok !== true) throw new RunError(`The code failed, nothing was changed. ${String(out.error).slice(0, 2000)}${logs.length > 0 ? `\nLogs:\n${logs.join('\n').slice(0, 2000)}` : ''}`)
    return { content: out.content, result: out.result ?? null, logs }
  }
  async function converted(id: string, bytes: Uint8Array, from: string, to: string): Promise<Uint8Array> {
    const envd = api.envd(id)
    const dir = '/workspace/convert'
    await runInEnvd(envd, 'agent', `rm -rf ${dir}; mkdir ${dir}`, { timeoutMs: 20_000 })
    await envd.writeFile(`${dir}/in.${from}`, bytes, 'agent')
    const exec = await runInEnvd(envd, 'agent', `cd ${dir} && timeout -s KILL 90 soffice --headless --norestore --convert-to ${to} --outdir out in.${from}`, { timeoutMs: 120_000 })
    if (exec.code === 137) throw new RunError('The conversion took too long and was stopped.')
    return await envd.readFile(`${dir}/out/in.${to}`, 'agent').catch(() => { throw new RunError(`LibreOffice could not convert this .${from} file to ${to}. ${exec.stderr.trim().slice(-500)}`) })
  }
  async function checked(id: string, html: string): Promise<PageReport> {
    const envd = api.envd(id)
    const dir = '/workspace/page'
    await runInEnvd(envd, 'agent', `rm -rf ${dir}; mkdir ${dir}`, { timeoutMs: 20_000 })
    await envd.writeFile(`${dir}/index.html`, new TextEncoder().encode(html), 'agent')
    await envd.writeFile(`${dir}/check.cjs`, new TextEncoder().encode(PAGE_SCRIPT), 'agent')
    const exec = await runInEnvd(envd, 'agent', `cd ${dir} && PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright timeout -s KILL 45 node check.cjs`, { timeoutMs: 70_000 })
    if (exec.code !== 0) throw new RunError(exec.code === 137 ? 'The page did not finish loading in 45 seconds. Look for a loop that does not end.' : `The page could not be opened. ${exec.stderr.trim().slice(-500)}`)
    return JSON.parse(new TextDecoder().decode(await envd.readFile(`${dir}/out.json`, 'agent'))) as PageReport
  }
  async function commanded(id: string, files: Record<string, string>, command: string, timeoutMs: number) {
    const envd = api.envd(id)
    const dir = '/workspace/step'
    await runInEnvd(envd, 'agent', `rm -rf ${dir}; mkdir ${dir}`, { timeoutMs: 20_000 })
    for (const [name, content] of Object.entries(files)) await envd.writeFile(`${dir}/${name}`, new TextEncoder().encode(content), 'agent')
    return await runInEnvd(envd, 'agent', `cd ${dir} && ${command}`, { timeoutMs })
  }
  /** One call in the chat's container for `image`, after the calls before it. */
  function use<T>(image: string, work: (id: string) => Promise<T>): Promise<T> {
      const key = `${chat}\n${image}`
      let box = boxes.get(key)
      if (box === undefined) {
        // Registered after `start` begins, so freeing idle containers for it never counts it.
        const id = Promise.resolve().then(() => start(api, owner, image))
        box = { api, owner, id, queue: Promise.resolve() }
        boxes.set(key, box)
      }
      const mine = box
      clearTimeout(mine.timer)
      mine.timer = undefined
      const run = mine.queue.then(async () => {
        clearTimeout(mine.timer)
        mine.timer = undefined
        try {
          return await work(await mine.id)
        } catch (error) {
          // After anything but an ordinary mistake in the code, the next call gets a fresh container.
          if (!(error instanceof RunError) || !error.message.startsWith('The code failed')) drop(key, mine)
          throw error
        }
      })
      const settled = run.then(() => undefined, () => undefined)
      mine.queue = settled
      void settled.then(() => {
        if (mine.queue !== settled || boxes.get(key) !== mine) return
        mine.timer = setTimeout(() => drop(key, mine), idleMs)
        mine.timer.unref()
      })
      return run
  }
  const { office, browser } = images
  return {
    univer: (kind, content, code, csv) => use(images.run, id => once(id, { kind, content: JSON.parse(content) as unknown, code }, csv)),
    command: (files, command, timeoutMs) => use(images.run, id => commanded(id, files, command, timeoutMs)),
    ...(office ? { convert: (bytes: Uint8Array, from: string, to: string) => use(office, id => converted(id, bytes, from, to)) } : {}),
    ...(browser ? { page: (html: string) => use(browser, id => checked(id, html)) } : {}),
  }
}
