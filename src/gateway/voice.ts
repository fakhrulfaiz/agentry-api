/** `GET`/`POST /agents/voice`, `GET`/`POST /agents/voice/words`, `POST`/`DELETE /agents/voice/setup`, and `POST /audio/transcriptions` in OpenAI's shape. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import busboy from 'busboy'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { json, readBody, writeRequestError } from '../http.ts'
import type { Personal } from '../personal.ts'
import { applyWords } from '../voice/words.ts'
import { MAX_BYTES, MAX_SECONDS, type Voice } from '../voice/voice.ts'
import type { Route } from './types.ts'

/** Reads the one recording of a multipart body into memory. */
function recordingOf(req: IncomingMessage): Promise<{ audio: Buffer; language?: string }> {
  return new Promise((resolve, reject) => {
    const refuse = (message: string, status?: 413): void => { req.unpipe(); req.resume(); reject(new AgentsApiRequestError(message, status)) }
    let parser: ReturnType<typeof busboy>
    try {
      parser = busboy({ headers: req.headers, limits: { fileSize: MAX_BYTES + 1, files: 1, fields: 8, fieldSize: 256 } })
    } catch {
      return refuse('send multipart/form-data with one "file" part')
    }
    let audio: Buffer | undefined
    let language: string | undefined
    parser.on('file', (name, stream) => {
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => { if (name === 'file') chunks.push(chunk) })
      stream.on('limit', () => { refuse(`A recording can be ${MAX_SECONDS} seconds long at most.`, 413) })
      stream.on('end', () => { if (name === 'file') audio = Buffer.concat(chunks) })
    })
    parser.on('field', (name, value) => { if (name === 'language') language = value })
    parser.on('error', () => { refuse('The upload is broken.') })
    parser.on('close', () => { audio === undefined ? refuse('send the recording as "file"') : resolve({ audio, ...(language === undefined ? {} : { language }) }) })
    req.on('aborted', () => { reject(new AgentsApiRequestError('The upload was stopped.')) })
    req.pipe(parser)
  })
}

export function voiceRoutes(options: { voice: Voice; isAdmin: (owner: OwnerId) => boolean; personal: Pick<Personal, 'words' | 'setWords'> }): Route[] {
  const { voice, isAdmin, personal } = options
  const answer = async (res: ServerResponse, work: () => unknown): Promise<void> => {
    try {
      json(res, 200, await work())
    } catch (error: unknown) {
      if (!(error instanceof AgentsApiRequestError)) throw error
      writeRequestError(res, error)
    }
  }
  const shown = (owner: OwnerId, state = voice.state()) => ({ object: 'agent.voice', ...state, can_set_up: isAdmin(owner) })
  const admin = (work: (req: IncomingMessage) => Promise<ReturnType<Voice['state']>>): Route['handler'] => async (req, res, _url, _params, p) => {
    if (!isAdmin(p.owner)) return json(res, 403, { error: { type: 'invalid_request_error', code: 'forbidden', message: 'An admin is needed.' } })
    await answer(res, async () => shown(p.owner, await work(req)))
  }
  const root = '/agents/voice'
  return [
    { method: 'GET', pattern: root, handler: (_req, res, _url, _params, p) => answer(res, () => shown(p.owner)) },
    { method: 'POST', pattern: root, handler: admin(async req => voice.use((await readBody(req))['place'])) },
    { method: 'POST', pattern: `${root}/setup`, handler: admin(async () => voice.setUp()) },
    { method: 'DELETE', pattern: `${root}/setup`, handler: admin(() => voice.cancel()) },
    { method: 'GET', pattern: `${root}/words`, handler: (_req, res, _url, _params, p) => answer(res, async () => ({ object: 'list', data: await personal.words(p.owner) })) },
    { method: 'POST', pattern: `${root}/words`, handler: (req, res, _url, _params, p) => answer(res, async () => ({ object: 'list', data: await personal.setWords(p.owner, (await readBody(req))['words']) })) },
    { method: 'POST', pattern: '/audio/transcriptions', handler: (req, res, _url, _params, p) => answer(res, async () => {
      const gone = new AbortController()
      res.on('close', () => { if (!res.writableEnded) gone.abort() })
      const { audio, language } = await recordingOf(req)
      try {
        const { text, seconds } = await voice.transcribe(audio, language, gone.signal)
        // Without the person's words the text is still good.
        const words = await personal.words(p.owner).catch(() => [])
        return { text: applyWords(text, words), usage: { type: 'duration', seconds: Math.ceil(seconds) } }
      } catch (error: unknown) {
        // Nobody reads the answer any more.
        if (gone.signal.aborted) throw new AgentsApiRequestError('The request was stopped.')
        throw error
      }
    }) },
  ]
}
