import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { json } from '../src/http.ts'

/** The raw bytes and headers a client gets for one JSON answer. */
async function answer(data: unknown, acceptEncoding?: string) {
  const server = createServer((_req, res) => json(res, 200, data))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    return await new Promise<{ encoding: string | undefined, body: Buffer }>((resolve, reject) => {
      request({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', headers: acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding } }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ encoding: res.headers['content-encoding'], body: Buffer.concat(chunks) }))
      }).on('error', reject).end()
    })
  } finally {
    server.close()
  }
}

const big = { data: Array.from({ length: 50 }, () => ({ instructions: 'You are a helpful agent. '.repeat(20) })) }

describe('json compression', () => {
  it('gzips a large answer for a client that accepts it', async () => {
    const got = await answer(big, 'gzip, deflate')
    expect(got.encoding).toBe('gzip')
    expect(got.body.byteLength).toBeLessThan(JSON.stringify(big).length / 5)
    expect(JSON.parse(gunzipSync(got.body).toString('utf8'))).toEqual(big)
  })

  it('leaves it plain for a client that does not', async () => {
    const got = await answer(big)
    expect(got.encoding).toBeUndefined()
    expect(JSON.parse(got.body.toString('utf8'))).toEqual(big)
  })

  it('leaves a small answer plain', async () => {
    expect((await answer({ ok: true }, 'gzip')).encoding).toBeUndefined()
  })
})
