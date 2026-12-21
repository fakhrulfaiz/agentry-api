/**
 * A capability check of one model on a hand-declared endpoint (DSH has none): three tiny direct requests, for text,
 * for an image and for a tool call. The key is used for the requests only and appears in no result.
 */
import { deflateSync } from 'node:zlib'

/** What one check found; `null` when it could not be told (timeout, no network, protocol not covered). */
export interface CheckResult { ok: boolean | null; reason?: string }
export interface ModelCheck { text: CheckResult; images: CheckResult; tools: CheckResult }

const TIMEOUT_MS = 20_000
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc32 = (data: Buffer): number => { let c = 0xffffffff; for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(body))
  return Buffer.concat([head, body, tail])
}

/** A solid red 32x32 PNG as a data URL, made here so no dependency is needed. */
export function redPng(): string {
  const size = 32
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: size }, () => Buffer.from([255, 0, 0])))])
  const raw = Buffer.concat(Array.from({ length: size }, () => row))
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  return `data:image/png;base64,${png.toString('base64')}`
}

interface Reply { text: string; tools: string[] }
type Probe = 'text' | 'image' | 'tool'

const TEXT_PROMPT = 'Reply with OK.'
const IMAGE_PROMPT = 'What colour is this image? Answer with one word.'
const TOOL_PROMPT = 'Call the get_number tool.'

/** The request for one probe in one protocol, and how to read its answer. */
function build(api: string, base: string, key: string | undefined, model: string, probe: Probe): { url: string; headers: Record<string, string>; body: unknown; read: (data: any) => Reply } | undefined {
  const root = base.replace(/\/+$/, '')
  const prompt = probe === 'text' ? TEXT_PROMPT : probe === 'image' ? IMAGE_PROMPT : TOOL_PROMPT
  const image = probe === 'image' ? redPng() : undefined
  if (api === 'openai-completions') {
    const content = image === undefined ? prompt : [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: image } }]
    return {
      url: `${root}/chat/completions`,
      headers: { 'content-type': 'application/json', ...(key === undefined ? {} : { authorization: `Bearer ${key}` }) },
      body: {
        model, max_tokens: 64, messages: [{ role: 'user', content }],
        ...(probe === 'tool' ? { tools: [{ type: 'function', function: { name: 'get_number', description: 'Returns a number.', parameters: { type: 'object', properties: {} } } }] } : {}),
      },
      read: (data) => {
        const message = data?.choices?.[0]?.message ?? {}
        const content = typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? message.content.map((part: any) => part?.text ?? '').join('') : ''
        return { text: content, tools: (message.tool_calls ?? []).map((call: any) => String(call?.function?.name ?? '')) }
      },
    }
  }
  if (api === 'openai-responses') {
    const content = image === undefined ? prompt : [{ type: 'input_text', text: prompt }, { type: 'input_image', image_url: image }]
    return {
      url: `${root}/responses`,
      headers: { 'content-type': 'application/json', ...(key === undefined ? {} : { authorization: `Bearer ${key}` }) },
      body: {
        model, max_output_tokens: 64, input: [{ role: 'user', content }],
        ...(probe === 'tool' ? { tools: [{ type: 'function', name: 'get_number', description: 'Returns a number.', parameters: { type: 'object', properties: {} } }] } : {}),
      },
      read: (data) => {
        const output: any[] = Array.isArray(data?.output) ? data.output : []
        const text = output.flatMap(item => (item?.type === 'message' ? item.content ?? [] : [])).map((part: any) => part?.text ?? '').join('')
        return { text, tools: output.filter(item => item?.type === 'function_call').map(item => String(item.name ?? '')) }
      },
    }
  }
  if (api === 'anthropic-messages') {
    const content = image === undefined ? prompt : [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.split(',')[1] } }, { type: 'text', text: prompt }]
    return {
      url: /\/v1$/.test(root) ? `${root}/messages` : `${root}/v1/messages`,
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(key === undefined ? {} : { 'x-api-key': key }) },
      body: {
        model, max_tokens: 64, messages: [{ role: 'user', content }],
        ...(probe === 'tool' ? { tools: [{ name: 'get_number', description: 'Returns a number.', input_schema: { type: 'object', properties: {} } }] } : {}),
      },
      read: (data) => {
        const blocks: any[] = Array.isArray(data?.content) ? data.content : []
        return { text: blocks.map(block => (block?.type === 'text' ? block.text ?? '' : '')).join(''), tools: blocks.filter(block => block?.type === 'tool_use').map(block => String(block.name ?? '')) }
      },
    }
  }
  return undefined
}

/** The endpoint's own error message from a failed answer, without anything that looks like a key. */
function errorReason(status: number, body: string, key: string | undefined): string {
  let reason = body
  try {
    const data = JSON.parse(body)
    reason = data?.error?.message ?? data?.message ?? (typeof data?.error === 'string' ? data.error : body)
  } catch { /* plain text */ }
  if (key !== undefined && key !== '') reason = reason.split(key).join('***')
  return `${String(status)}: ${reason.replace(/\s+/g, ' ').trim().slice(0, 200)}`
}

async function run(get: typeof fetch, api: string, base: string, key: string | undefined, model: string, probe: Probe): Promise<CheckResult> {
  const request = build(api, base, key, model, probe)
  if (request === undefined) return { ok: null, reason: `The ${api} protocol is not checked here.` }
  try {
    const response = await get(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body), signal: AbortSignal.timeout(TIMEOUT_MS) })
    const body = await response.text()
    if (!response.ok) return { ok: false, reason: errorReason(response.status, body, key) }
    const reply = request.read(JSON.parse(body))
    if (probe === 'text') return reply.text.trim() !== '' ? { ok: true } : { ok: false, reason: 'No text came back.' }
    if (probe === 'image') return /red/i.test(reply.text) ? { ok: true } : { ok: false, reason: reply.text.trim() === '' ? 'No answer.' : `Answered "${reply.text.trim().slice(0, 80)}" for a red image.` }
    return reply.tools.includes('get_number') ? { ok: true } : { ok: false, reason: 'It did not call the tool.' }
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: null, reason: key === undefined || key === '' ? reason : reason.split(key).join('***') }
  }
}

/** Checks text, images and tools of one model, in parallel. */
export async function checkModel(get: typeof fetch, endpoint: { api: string; baseURL: string; apiKey?: string }, model: string): Promise<ModelCheck> {
  const [text, images, tools] = await Promise.all((['text', 'image', 'tool'] as const).map(probe => run(get, endpoint.api, endpoint.baseURL, endpoint.apiKey, model, probe)))
  return { text: text!, images: images!, tools: tools! }
}
