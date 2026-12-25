/** What a webhook was sent: text, one file as the body, or a form with files. */

import busboy from 'busboy'
import type { IncomingMessage } from 'node:http'

export interface HookBody {
  text: string
  files: Array<{ name: string; media_type: string; data: Buffer }>
  /** The other fields of a form. */
  fields: Record<string, string>
}

export class HookBodyError extends Error {
  constructor(message: string, readonly status: 400 | 413) { super(message) }
}

const MAX_FILES = 20
const IS_TEXT = /^(text\/|application\/(json|xml|x-www-form-urlencoded|[\w.-]+\+(json|xml))|$)/iu

/** The name in `Content-Disposition`, or one made from the type. */
function nameOf(req: IncomingMessage, type: string): string {
  const said = /filename\*?=(?:UTF-8'')?"?([^";]+)/iu.exec(String(req.headers['content-disposition'] ?? ''))?.[1]
  if (said !== undefined) {
    try { return decodeURIComponent(said) } catch { return said }
  }
  const ending = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' }[type] ?? (/^[\w-]+\/(\w+)$/u.exec(type)?.[1] ?? 'bin')
  return `file.${ending}`
}

/** @param limits - the most bytes of a text body, and of a body with files. */
export async function readHookBody(req: IncomingMessage, limits: { text: number; files: number }): Promise<HookBody> {
  const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
  const form = type === 'multipart/form-data'
  const most = form || !IS_TEXT.test(type) ? limits.files : limits.text
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const part of req) {
    const chunk = Buffer.from(part as Uint8Array)
    bytes += chunk.length
    if (bytes > most) throw new HookBodyError(`The body is larger than ${String(most)} bytes`, 413)
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks)
  if (!form) return IS_TEXT.test(type) || body.length === 0 ? { text: body.toString('utf8'), files: [], fields: {} } : { text: '', files: [{ name: nameOf(req, type), media_type: type, data: body }], fields: {} }
  return new Promise((resolve, reject) => {
    const bad = (): void => { reject(new HookBodyError('The form could not be read', 400)) }
    let parser: ReturnType<typeof busboy>
    try {
      parser = busboy({ headers: req.headers, limits: { files: MAX_FILES, fields: 50, fieldSize: limits.text }, defParamCharset: 'utf8' })
    } catch { bad(); return }
    const files: HookBody['files'] = []
    const fields = new Map<string, string>()
    parser.on('file', (_field, stream, info) => {
      const parts: Buffer[] = []
      stream.on('data', (chunk: Buffer) => { parts.push(chunk) })
      stream.on('error', bad)
      stream.on('end', () => { files.push({ name: info.filename ?? 'file', media_type: info.mimeType, data: Buffer.concat(parts) }) })
    })
    parser.on('field', (name, value) => { fields.set(name, value) })
    parser.on('filesLimit', () => { reject(new HookBodyError(`Send at most ${String(MAX_FILES)} files`, 400)) })
    parser.on('error', bad)
    parser.on('close', () => {
      const text = fields.get('text') ?? ''
      fields.delete('text')
      resolve({ text, files, fields: Object.fromEntries(fields) })
    })
    parser.end(body)
  })
}
