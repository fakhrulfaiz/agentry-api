import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { matchRoute } from '../src/http.ts'
import { voiceRoutes } from '../src/gateway/voice.ts'
import { leashSpeech, onLeash } from '../src/voice/leash.ts'
import { Personal } from '../src/personal.ts'
import { MemoryStore } from './support/memory-store.ts'
import { plainWave, Voice, type SpeechLike } from '../src/voice/voice.ts'

function wave(seconds: number): Buffer {
  const data = Math.round(seconds * 16_000) * 2
  const b = Buffer.alloc(44 + data)
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16_000, 24); b.writeUInt32LE(32_000, 28)
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(data, 40)
  return b
}

function fake(phase = 'ready') {
  const calls: unknown[][] = []
  const state = { phase, chosen: 'local', error: undefined as Error | undefined }
  const speech: SpeechLike = {
    snapshot: () => ({ selection: { providerId: state.chosen }, providers: [
      { id: 'local', location: 'host-local', languages: ['auto', 'en'], preparation: { phase: state.phase } },
      { id: 'cloud', location: 'cloud', languages: ['auto'], preparation: { phase: 'ready' } }] }),
    configure: async ({ providerId }) => { state.chosen = providerId },
    prepare: (id) => { calls.push(['prepare', id]); setTimeout(() => { state.phase = 'downloading' }, 60) },
    cancelPreparation: async () => { state.phase = 'unprepared' },
    resolve: (request) => { calls.push([state.chosen, request.language]); return request },
    transcribe: async () => { if (state.error) throw state.error; return { text: 'Open the file.', audioSeconds: 1 } },
  }
  return { speech, calls, state }
}

const servers: Server[] = []
afterEach(() => { for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() } })

async function start(speech: SpeechLike | undefined, admin = true) {
  const routes = voiceRoutes({ voice: new Voice(() => speech), isAdmin: () => admin, personal: new Personal(() => new MemoryStore().opsSettings) })
  const server = createServer((req, res) => {
    const route = routes.find(r => r.method === req.method && matchRoute(r.pattern, req.url!) !== null)!
    void route.handler(req, res, new URL(req.url!, 'http://x'), {}, { owner: 'me' } as never)
  })
  servers.push(server)
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, path: string, body?: BodyInit) => {
    const res = await fetch(at + path, { method, ...(body === undefined ? {} : { body }) })
    return { status: res.status, body: await res.json() as Record<string, any> }
  }
  const say = (audio: Buffer, language = 'en') => {
    const form = new FormData()
    form.append('language', language)
    form.append('file', new Blob([new Uint8Array(audio)]), 'voice.wav')
    return call('POST', '/audio/transcriptions', form)
  }
  return { call, say }
}

describe('voice', () => {
  it('turns a recording into text', async () => {
    const f = fake()
    const { say } = await start(f.speech)
    expect(await say(wave(1))).toEqual({ status: 200, body: { text: 'Open the file.', usage: { type: 'duration', seconds: 1 } } })
    expect(f.calls).toEqual([['local', 'en']])
  })

  it('refuses other files, long recordings and a model that is not there', async () => {
    const f = fake()
    const { say, call } = await start(f.speech)
    expect((await say(Buffer.from('not a recording, only some words that are long enough'))).status).toBe(415)
    expect((await say(wave(121))).status).toBe(413)
    expect((await call('POST', '/audio/transcriptions', new FormData())).status).toBe(400)
    f.state.phase = 'unprepared'
    expect((await say(wave(1))).body['error'].code).toBe('voice_not_ready')
    expect(f.calls).toEqual([])
  })

  it('says why the cloud refused, without its words', async () => {
    const f = fake()
    f.state.error = Object.assign(new Error('secret detail'), { code: 'quota-exceeded' })
    const { say } = await start(f.speech)
    const refused = await say(wave(1))
    expect(refused.status).toBe(503)
    expect(JSON.stringify(refused.body)).not.toContain('secret')
  })

  it('lets only an admin set up and choose', async () => {
    const f = fake('unprepared')
    const person = await start(f.speech, false)
    expect((await person.call('GET', '/agents/voice')).body).toMatchObject({ status: 'setup', place: 'here', places: ['here', 'deepseek'], can_set_up: false })
    expect((await person.call('POST', '/agents/voice/setup')).status).toBe(403)
    expect((await person.call('POST', '/agents/voice', JSON.stringify({ place: 'deepseek' }))).status).toBe(403)
    expect(f.state.chosen).toBe('local')
    const admin = await start(f.speech)
    expect((await admin.call('POST', '/agents/voice/setup')).body['status']).toBe('preparing')
    expect((await admin.call('DELETE', '/agents/voice/setup')).body['status']).toBe('setup')
    expect((await admin.call('POST', '/agents/voice', JSON.stringify({ place: 'moon' }))).status).toBe(400)
    expect((await admin.call('POST', '/agents/voice', JSON.stringify({ place: 'deepseek' }))).body).toMatchObject({ status: 'ready', place: 'deepseek' })
  })

  it('is absent without the speech service', async () => {
    expect((await (await start(undefined)).call('GET', '/agents/voice')).status).toBe(404)
  })

  it('reads a WAV with a longer header and other parts, and no other sound', () => {
    const plain = wave(1)
    const long = Buffer.concat([plain.subarray(0, 16), Buffer.from([18, 0, 0, 0]), plain.subarray(20, 36), Buffer.from([0, 0]),
      Buffer.from('LIST'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc\0'), plain.subarray(36)])
    expect(plainWave(long)).toEqual(plain)
    expect(plainWave(wave(120))).toHaveLength(44 + 120 * 32_000)
    const stereo = wave(1)
    stereo.writeUInt16LE(2, 22)
    expect(plainWave(stereo)).toBeUndefined()
    expect(plainWave(plain.subarray(0, 44))).toBeUndefined()
  })

  it('never lets a DeepSeek key move recordings to the cloud by itself', () => {
    const profile = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(profile).toMatch(/id: speech-to-text\n.*\n\s+config:\n\s+defaultProvider: sensevoice-local\n/)
  })

  it('ends the speech program when the host is gone, and leaves other programs alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leash-'))
    const lib = join(dir, 'dsh-experimental-speech-to-text-sensevoice', 'lib')
    mkdirSync(lib, { recursive: true })
    writeFileSync(join(lib, 'worker.js'), 'setInterval(() => {}, 1000)')
    const host = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    const argv = [process.execPath, join(lib, 'worker.js'), '{}']
    const seen: (readonly string[])[] = []
    const service = { spawn(spec: { argv: readonly string[] }) { seen.push(spec.argv) } }
    const undo = leashSpeech(service)
    service.spawn({ argv: ['git', 'status'] })
    service.spawn({ argv })
    undo()
    service.spawn({ argv })
    expect(seen[0]).toEqual(['git', 'status'])
    expect(seen[1]!.slice(1, 2)).toEqual(['--import'])
    expect(seen[2]).toEqual(argv)
    const leashed = onLeash(argv, host.pid)
    const program = spawn(leashed[0]!, leashed.slice(1))
    const ended = new Promise(done => program.once('exit', done))
    await new Promise(done => setTimeout(done, 2500))
    expect(program.exitCode).toBeNull()
    host.kill('SIGKILL')
    expect(await ended).toBe(0)
    rmSync(dir, { recursive: true })
  }, 15_000)
})
