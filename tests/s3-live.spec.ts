import { describe, expect, it } from 'vitest'
import { listS3Artifacts, type ArtifactS3Config } from '../src/artifacts.ts'
import { s3KeptFiles } from '../src/files/kept-files.ts'

/** Against a real S3 store: set AGENTRY_TEST_S3=http://127.0.0.1:8333 (a bucket `kept` must exist). */
const endpoint = process.env['AGENTRY_TEST_S3']
const config: ArtifactS3Config = { endpoint: endpoint ?? '', bucket: 'kept', prefix: 'test/', region: 'us-east-1', credentials: { accessKeyId: 'any', secretAccessKey: 'any' } }

describe.skipIf(!endpoint)('s3KeptFiles', () => {
  it('keeps, lists, returns and forgets the files of one chat', async () => {
    const kept = s3KeptFiles(config)
    await kept.put('sess_a', 'out/report.md', Buffer.from('done'))
    expect((await kept.get('sess_a', 'out/report.md'))?.toString()).toBe('done')
    expect((await listS3Artifacts(config, 'sess_a')).map(e => e.path)).toEqual(['out/report.md'])
    expect(await kept.get('sess_a', 'missing.md')).toBeUndefined()
    await kept.remove('sess_a')
    expect(await kept.get('sess_a', 'out/report.md')).toBeUndefined()
  })
})
