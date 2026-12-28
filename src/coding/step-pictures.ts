/**
 * Pictures that an outside agent's tools gave it (Claude Code reading a screenshot): kept beside the chat's other kept
 * files, named on the step by a file id, and served to the chat's owner by that id. They go when the chat goes.
 */
import { createHash } from 'node:crypto'
import type { OwnerId } from '../auth/authenticator.ts'
import type { FileSource } from '../files/content.ts'
import type { KeptFiles } from '../files/kept-files.ts'
import type { CodingStep } from './runs.ts'

/** A picture as the program sent it, before it is kept. */
export interface StepPicture { media_type: string; /** Base64. */ data: string }

const TYPES: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
export const MAX_PICTURE_BYTES = 8 * 1024 * 1024
/** For one step; more says little in a chat. */
export const MAX_STEP_PICTURES = 6
const FOLDER = '.agentry-pictures'
const ID = /^simg_([A-Za-z0-9_-]{1,128})_([0-9a-f]{32})_(png|jpg|gif|webp)$/u

/** @returns the step as it is stored: its pictures kept and named, and never their bytes. */
export function keepPictures(step: CodingStep, sessionId: string, kept: Pick<KeptFiles, 'put'>, warn: (message: string) => void): CodingStep {
  if (step.kind !== 'tool_output' || step.pictures === undefined) return step
  const { pictures, ...rest } = step
  const images = pictures.slice(0, MAX_STEP_PICTURES).flatMap((picture) => {
    const type = TYPES[picture.media_type]
    if (type === undefined || picture.data.length > MAX_PICTURE_BYTES * 4 / 3 + 4) return []
    const bytes = Buffer.from(picture.data, 'base64')
    if (bytes.byteLength === 0) return []
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
    kept.put(sessionId, `${FOLDER}/${digest}.${type}`, bytes).catch((error: unknown) => { warn(`coding: a picture of ${sessionId} was not kept: ${error instanceof Error ? error.name : 'error'}`) })
    return [{ type: 'output_image' as const, file_id: `simg_${sessionId}_${digest}_${type}`, media_type: picture.media_type, bytes: bytes.byteLength }]
  })
  return images.length === 0 ? rest : { ...rest, images }
}

/** Serves them. Another owner's id, and one that was never kept, read as absent. */
export function stepPictureSource(deps: { owns(owner: OwnerId, sessionId: string): Promise<boolean>; kept(): Pick<KeptFiles, 'get'> }): FileSource {
  return {
    async open(owner, id) {
      const [, sessionId, digest, type] = ID.exec(id) ?? []
      if (sessionId === undefined || !await deps.owns(owner, sessionId)) return undefined
      const data = await deps.kept().get(sessionId, `${FOLDER}/${digest!}.${type!}`)
      if (data === undefined) return undefined
      return { name: `image.${type!}`, mediaType: Object.keys(TYPES).find(key => TYPES[key] === type)!, bytes: data.byteLength, body: async function* () { yield data } }
    },
  }
}
