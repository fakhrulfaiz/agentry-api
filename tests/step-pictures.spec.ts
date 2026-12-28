/** A screenshot Claude Code reads: kept once, named on its step, and only its chat's owner gets it. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { OwnerId } from '../src/auth/authenticator.ts'
import { ClaudeCodeStdoutParser } from '../src/coding/claude-steps.ts'
import { keepPictures, stepPictureSource } from '../src/coding/step-pictures.ts'
import { folderKeptFiles } from '../src/files/kept-files.ts'

it('keeps a picture of a step and serves it to the owner', async () => {
  const data = Buffer.from('a picture').toString('base64')
  const [told] = new ClaudeCodeStdoutParser('run-1').write(`${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }, { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data } }] }] } })}\n`)
  const kept = folderKeptFiles(mkdtempSync(join(tmpdir(), 'pictures-')))
  const step = keepPictures(told!, 'sess_1', kept, () => undefined)
  expect(JSON.stringify(step)).not.toContain(data)
  const images = step.kind === 'tool_output' ? step.images ?? [] : []
  expect(images).toHaveLength(1)

  const source = stepPictureSource({ owns: async owner => owner === 'me', kept: () => kept })
  const id = images[0]!.file_id!
  const file = await vi.waitFor(async () => { const found = await source.open('me' as OwnerId, id); expect(found).toBeDefined(); return found! })
  const parts = []
  for await (const part of file.body()) parts.push(part)
  expect([file.mediaType, Buffer.concat(parts).toString()]).toEqual(['image/png', 'a picture'])
  expect(await source.open('someone' as OwnerId, id)).toBeUndefined()
  expect(await source.open('me' as OwnerId, 'simg_sess_1_../../x_png')).toBeUndefined()
  await kept.remove('sess_1')
  expect(await source.open('me' as OwnerId, id)).toBeUndefined()
})
