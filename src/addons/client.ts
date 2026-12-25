/** Talks to an add-on: what it offers, and running one of its workflow nodes. Everything it answers is untrusted. */

import { FIELD_TYPES, type AddonField, type AddonManifest, type AddonNode } from './types.ts'

const MAX_MANIFEST = 1_000_000
/** The largest result of one node. */
const MAX_OUTPUT = 2_000_000
const MANIFEST_TIMEOUT_MS = 10_000
/** One request of a node: a first answer comes within half a minute, and the rest is asked for again. */
const REQUEST_TIMEOUT_MS = 90_000
const JOB_WAIT_SECONDS = 20
const STOP_TIMEOUT_MS = 30_000
const NAME = /^[a-z][a-z0-9_-]{0,63}$/
/** Fields may be named as a program names its inputs. */
const FIELD = /^[A-Za-z_][\w-]{0,63}$/

/** Something the owner can act on: a wrong address, a refused key, an add-on that is away. */
export class AddonError extends Error {}

export interface AddonConnection { address: string; key: string }
export interface AddonFile { name: string; media_type: string; data: string }
export interface NodeResult { output: unknown; way?: string }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const line = (value: unknown, most: number): string => (typeof value === 'string' ? value : '').replace(/\s+/gu, ' ').trim().slice(0, most)
const list = (value: unknown, most: number): unknown[] => (Array.isArray(value) ? value.slice(0, most) : [])

/** @returns the address without a trailing slash. */
export function addonAddress(given: unknown): string {
  let url: URL | undefined
  try {
    url = new URL(typeof given === 'string' ? given.trim() : '')
  } catch { /* refused below */ }
  if (url === undefined || !['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.search !== '' || url.hash !== '') throw new AddonError('Write the address like http://127.0.0.1:8321')
  return `${url.origin}${url.pathname}`.replace(/\/+$/u, '')
}

async function ask({ address, key }: AddonConnection, path: string, options: { method?: 'DELETE'; body?: unknown; signal?: AbortSignal; timeoutMs: number; most: number }): Promise<unknown> {
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs), ...(options.signal === undefined ? [] : [options.signal])])
  let response: Response
  let text = ''
  try {
    response = await fetch(`${address}${path}`, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers: { authorization: `Bearer ${key}`, accept: 'application/json', ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      // The key goes to the address the owner typed and nowhere else.
      redirect: 'manual',
      signal,
    })
    const decoder = new TextDecoder()
    for await (const chunk of response.body ?? []) {
      text += decoder.decode(chunk as Uint8Array, { stream: true })
      if (text.length > options.most) throw new AddonError('The add-on sent more than Agentry takes')
    }
  } catch (error: unknown) {
    if (error instanceof AddonError || options.signal?.aborted === true) throw error
    throw new AddonError(signal.aborted ? 'The add-on did not answer in time' : `Nothing answers at ${address}. Is the add-on running?`)
  }
  let body: unknown
  try { body = JSON.parse(text) } catch { /* below */ }
  if (response.status === 401 || response.status === 403) throw new AddonError('The add-on refused the key')
  if (!response.ok) {
    const said = isObject(body) ? line(isObject(body.error) ? body.error.message : body.error, 500) : ''
    throw new AddonError(said || (response.status === 404 ? 'There is no add-on at this address' : `The add-on answered with an error (${String(response.status)})`))
  }
  if (!isObject(body)) throw new AddonError('There is no add-on at this address')
  return body
}

function fieldOf(value: unknown): AddonField | undefined {
  if (!isObject(value) || !FIELD.test(String(value.name)) || !(FIELD_TYPES as readonly string[]).includes(String(value.type))) return undefined
  const { default: standard } = value
  return {
    name: String(value.name),
    label: line(value.label, 80) || String(value.name),
    type: value.type as AddonField['type'],
    ...(value.required === true ? { required: true } : {}),
    ...(['string', 'number', 'boolean'].includes(typeof standard) ? { default: standard as string } : {}),
    ...(value.type === 'choice' ? { choices: list(value.choices, 500).filter(isObject).map(one => ({ value: String(one.value ?? ''), label: line(one.label, 120) || String(one.value ?? '') })) } : {}),
    ...(line(value.placeholder, 200) === '' ? {} : { placeholder: line(value.placeholder, 200) }),
    ...(line(value.help, 500) === '' ? {} : { help: line(value.help, 500) }),
  }
}

function nodeOf(value: unknown): AddonNode | undefined {
  if (!isObject(value) || !NAME.test(String(value.name))) return undefined
  const ways = list(value.ways, 20).filter(isObject).filter(way => NAME.test(String(way.name)) && !['else', 'error'].includes(String(way.name))).map(way => ({ name: String(way.name), title: line(way.title, 60).replaceAll(':', '') || String(way.name) }))
  return {
    name: String(value.name),
    title: line(value.title, 80) || String(value.name),
    description: line(value.description, 300),
    ...(NAME.test(String(value.icon ?? '')) ? { icon: String(value.icon) } : {}),
    fields: list(value.fields, 40).map(fieldOf).filter(field => field !== undefined),
    outputs: list(value.outputs, 60).filter(isObject).map(one => ({ name: line(one.name, 120), type: line(one.type, 20) || 'text', ...(line(one.description, 1000) === '' ? {} : { description: line(one.description, 1000) }) })).filter(one => one.name !== ''),
    ...(ways.length === 0 ? {} : { ways }),
  }
}

/** Asks an add-on what it has. What Agentry does not understand is left out. */
export async function readManifest(connection: AddonConnection): Promise<AddonManifest> {
  const body = await ask(connection, '/api/addon', { timeoutMs: MANIFEST_TIMEOUT_MS, most: MAX_MANIFEST }) as Record<string, unknown>
  if (!NAME.test(String(body.id)) || typeof body.contract !== 'number') throw new AddonError('There is no add-on at this address')
  if (body.contract !== 1) throw new AddonError('This add-on needs a newer Agentry')
  const open = line(body.open, 500)
  return {
    id: String(body.id),
    name: line(body.name, 60) || String(body.id),
    version: line(body.version, 40),
    description: line(body.description, 300),
    open: /^(https?:\/\/|\/(?!\/))/u.test(open) ? open : null,
    servers: list(body.servers, 10).filter(isObject).filter(one => NAME.test(String(one.label)) && /^\/(?!\/)[\w/.-]*$/u.test(String(one.path))).map(one => ({ label: String(one.label), title: line(one.title, 120), path: String(one.path) })),
    nodes: list(body.nodes, 50).map(nodeOf).filter(node => node !== undefined),
  }
}

/** Work that is being stopped, by request: trying it again waits, so that it does not meet its own end. */
const stopping = new Map<string, Promise<unknown>>()

/**
 * Runs one node and waits for it. The same `requestId` is never work done twice. When `signal` aborts (the workflow
 * was stopped, or the step took too long), the add-on is asked to stop too; one that cannot goes on as before.
 */
export async function runNode(connection: AddonConnection, node: string, fields: Record<string, unknown>, requestId: string, signal: AbortSignal): Promise<NodeResult> {
  await stopping.get(requestId)
  signal.throwIfAborted()
  const stop = (): void => {
    const asked = ask(connection, `/api/addon/requests/${encodeURIComponent(requestId)}`, { method: 'DELETE', timeoutMs: STOP_TIMEOUT_MS, most: MAX_OUTPUT }).catch(() => undefined).finally(() => { stopping.delete(requestId) })
    stopping.set(requestId, asked)
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await work(connection, node, fields, requestId, signal)
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

async function work(connection: AddonConnection, node: string, fields: Record<string, unknown>, requestId: string, signal: AbortSignal): Promise<NodeResult> {
  const limits = { signal, timeoutMs: REQUEST_TIMEOUT_MS, most: MAX_OUTPUT }
  let answer = await ask(connection, `/api/addon/nodes/${encodeURIComponent(node)}`, { ...limits, body: { fields, request_id: requestId } }) as Record<string, unknown>
  for (let away = 0; answer.status === 'working';) {
    const job = answer.job
    if (typeof job !== 'string' || job === '') throw new AddonError('The add-on gave no job to wait for')
    const asked = Date.now()
    try {
      answer = await ask(connection, `/api/addon/jobs/${encodeURIComponent(job)}?wait=${String(JOB_WAIT_SECONDS)}`, limits) as Record<string, unknown>
      away = 0
    } catch (error: unknown) {
      // The job goes on while the add-on starts again.
      if (signal.aborted || ++away > 5) throw error
    }
    // An add-on that does not wait is still not asked more than once a second.
    if (answer.status === 'working' && Date.now() - asked < 1000) await new Promise(resolve => setTimeout(resolve, 1000))
    signal.throwIfAborted()
  }
  if (answer.status === 'failed') throw new AddonError(line(answer.error, 1000) || 'The add-on could not do this')
  if (answer.status !== 'done') throw new AddonError('The add-on gave an answer Agentry does not understand')
  return { output: answer.output ?? null, ...(typeof answer.way === 'string' ? { way: answer.way } : {}) }
}
