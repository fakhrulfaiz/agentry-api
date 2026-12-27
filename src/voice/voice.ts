/**
 * Speech becomes text with DSH's own speech service (`ctx.speechToText`): a model on this machine, or DeepSeek's cloud when
 * an admin picks it. A recording is held in memory for its one request; no log, chat or file gets it.
 */
import { AgentsApiRequestError } from '../errors.ts'

/** The parts of DSH's `SpeechToText` that are used here. */
export interface SpeechLike {
  snapshot(): { providers: readonly SpeechProviderState[]; selection: { providerId: string } }
  configure(patch: { providerId: string }): Promise<void>
  prepare(id: never): void
  cancelPreparation(id: never): Promise<void>
  resolve(request: { audio: Uint8Array; language?: string }): unknown
  transcribe(spec: never, signal: AbortSignal): Promise<{ text: string; audioSeconds: number }>
}
export interface SpeechProviderState {
  readonly id: string
  readonly location: 'host-local' | 'cloud'
  readonly languages: readonly string[]
  readonly preparation: { readonly phase: string; readonly completedBytes?: number; readonly totalBytes?: number; readonly message?: string }
}

export const PLACES = ['here', 'deepseek'] as const
export type VoicePlace = (typeof PLACES)[number]
export interface VoiceState {
  /** `setup`: the model is not downloaded yet; `sign_in`: the cloud has no DeepSeek key. */
  status: 'ready' | 'setup' | 'preparing' | 'failed' | 'sign_in'
  place: VoicePlace
  places: VoicePlace[]
  /** Bytes of the download that runs now. */
  progress: { done: number; total: number | null } | null
  problem: string | null
  max_seconds: number
}

export const MAX_SECONDS = 120
const MAX_SOUND = MAX_SECONDS * 32_000
/** The longest sound and room for a long header. */
export const MAX_BYTES = MAX_SOUND + 64 * 1024
const RECORDS = new Set(['ready', 'standby', 'waking'])
const BUSY = new Set(['downloading', 'checking', 'loading', 'cancelling'])
const placeOf = (provider: Pick<SpeechProviderState, 'location'>): VoicePlace => (provider.location === 'cloud' ? 'deepseek' : 'here')

/**
 * Reads a WAV of 16 kHz, one channel, 16 bit. Programs write extra parts or a longer header; DSH takes only the 44-byte one.
 * @returns the same sound with the plain header, or undefined for any other file.
 */
export function plainWave(file: Buffer): Buffer | undefined {
  if (file.length < 46 || file.toString('latin1', 0, 4) !== 'RIFF' || file.toString('latin1', 8, 12) !== 'WAVE') return undefined
  let fits = false
  for (let at = 12; at + 8 <= file.length;) {
    const name = file.toString('latin1', at, at + 4)
    const size = file.readUInt32LE(at + 4)
    const body = at + 8
    if (name === 'fmt ') {
      fits = size >= 16 && body + 16 <= file.length && file.readUInt16LE(body) === 1 && file.readUInt16LE(body + 2) === 1
        && file.readUInt32LE(body + 4) === 16_000 && file.readUInt16LE(body + 14) === 16
    }
    if (name === 'data') {
      const sound = file.subarray(body, body + size)
      const even = sound.subarray(0, sound.length - (sound.length % 2))
      if (!fits || even.length === 0) return undefined
      const header = Buffer.alloc(44)
      header.write('RIFF', 0); header.writeUInt32LE(36 + even.length, 4); header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16)
      header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16_000, 24); header.writeUInt32LE(32_000, 28)
      header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(even.length, 40)
      return Buffer.concat([header, even])
    }
    at = body + size + (size % 2)
  }
  return undefined
}

const REFUSALS: Record<string, [message: string, status: 422 | 429 | 503]> = {
  'sign-in-required': ['DeepSeek has no key here. Add one under Models, or let speech stay on this Agentry.', 503],
  'api-key-invalid': ['DeepSeek refused its key.', 503],
  'quota-exceeded': ['The DeepSeek account has no balance left.', 503],
  'rate-limited': ['Too many recordings at once. Try again in a moment.', 429],
  'invalid-audio': ['This recording could not be read. Try again.', 422],
}

export class Voice {
  constructor(private readonly speech: () => SpeechLike | undefined) {}

  #service(): SpeechLike {
    const speech = this.speech()
    if (speech === undefined || speech.snapshot().providers.length === 0) throw new AgentsApiRequestError('Voice is not offered here.', 404, 'voice_unavailable')
    return speech
  }

  #chosen(speech: SpeechLike): SpeechProviderState {
    const { providers, selection } = speech.snapshot()
    const provider = providers.find(p => p.id === selection.providerId)
    if (provider === undefined) throw new AgentsApiRequestError('Voice is not offered here.', 404, 'voice_unavailable')
    return provider
  }

  state(): VoiceState {
    const speech = this.#service()
    const chosen = this.#chosen(speech)
    const { phase, completedBytes, totalBytes, message } = chosen.preparation
    return {
      status: RECORDS.has(phase) ? 'ready' : BUSY.has(phase) ? 'preparing' : phase === 'failed' ? 'failed' : phase === 'unavailable' ? 'sign_in' : 'setup',
      place: placeOf(chosen),
      places: [...new Set(speech.snapshot().providers.map(placeOf))],
      progress: phase === 'downloading' && completedBytes !== undefined ? { done: completedBytes, total: totalBytes ?? null } : null,
      problem: phase === 'failed' ? (message ?? 'The speech model could not be set up.').slice(0, 300) : null,
      max_seconds: MAX_SECONDS,
    }
  }

  /** Downloads the model and gets it ready; goes on when nobody watches. */
  async setUp(): Promise<VoiceState> {
    const speech = this.#service()
    const before = this.#chosen(speech).preparation.phase
    if (RECORDS.has(before)) return this.state()
    speech.prepare(this.#chosen(speech).id as never)
    // DSH starts a moment later; until then it gives the old state, and a page that reads it would not follow the download.
    for (let i = 0; i < 40 && this.#chosen(speech).preparation.phase === before; i += 1) await new Promise(done => setTimeout(done, 25))
    return this.state()
  }

  async cancel(): Promise<VoiceState> {
    const speech = this.#service()
    await speech.cancelPreparation(this.#chosen(speech).id as never)
    return this.state()
  }

  async use(place: unknown): Promise<VoiceState> {
    const speech = this.#service()
    const provider = speech.snapshot().providers.find(p => placeOf(p) === place)
    if (provider === undefined) throw new AgentsApiRequestError(`place must be one of ${this.state().places.join(', ')}`)
    await speech.configure({ providerId: provider.id })
    return this.state()
  }

  /** @returns the words of one recording; an empty string when nobody spoke. */
  async transcribe(file: Buffer, language: string | undefined, signal: AbortSignal): Promise<{ text: string; seconds: number }> {
    const speech = this.#service()
    const audio = plainWave(file)
    if (audio !== undefined && audio.length - 44 > MAX_SOUND) throw new AgentsApiRequestError(`A recording can be ${MAX_SECONDS} seconds long at most.`, 413, 'recording_too_long')
    if (audio === undefined) throw new AgentsApiRequestError('file must be a WAV recording: 16 kHz, one channel, 16 bit.', 415, 'unsupported_audio')
    const chosen = this.#chosen(speech)
    if (!RECORDS.has(chosen.preparation.phase)) throw new AgentsApiRequestError('The speech model is not set up yet.', 503, 'voice_not_ready')
    // A provider that finds the language itself lists only `auto`.
    const hint = language !== undefined && chosen.languages.includes(language) ? language : 'auto'
    try {
      const { text } = await speech.transcribe(speech.resolve({ audio, language: hint }) as never, signal)
      return { text, seconds: (audio.length - 44) / 32_000 }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      const refusal = REFUSALS[(error as { code?: string }).code ?? '']
      if (refusal !== undefined) throw new AgentsApiRequestError(refusal[0], refusal[1], 'voice_refused')
      if (/queue is full/.test(String((error as Error).message))) throw new AgentsApiRequestError('Too many recordings at once. Try again in a moment.', 429, 'voice_busy')
      throw new AgentsApiRequestError('The recording could not be turned into text. Try again.', 503, 'voice_failed')
    }
  }
}
