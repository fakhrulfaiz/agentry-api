/** Learning saves no key and no password, and leaves none on disk when it refuses one. */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createFileLearningBackend } from '../src/self-learning/backend.ts'
import { checkLearnArgs } from '../src/self-learning/learn.ts'
import { holdsSecret, redactSecrets } from '../src/self-learning/secrets.ts'
import { openLearningStore } from '../src/self-learning/store.ts'

// Put together here, so that no scanner takes this file for a leak.
const TOKEN = `ghp_${'a1B2'.repeat(9)}`
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlLW9mLXRoZS10b2tlbg'].join('.')

it('finds keys by their format and passwords by their label', () => {
  for (const text of [TOKEN, `use ${JWT} here`, `postgres://app:${'hunter22'}@db/x`, 'password: hunter22', 'The password is hunter22.', 'API key = q8w7e6r5t4', 'Authorization: Bearer abc123def456', '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----']) {
    expect(holdsSecret({ body: ['', { deep: text }] }), text).toBe(true)
  }
})

it('leaves words about keys and places for them alone', () => {
  for (const text of ['Read the token from $GITHUB_TOKEN.', 'password: <your password>', 'API key: OPENAI_API_KEY_2', 'token: ${TOKEN_1}', 'The password is stored in Bitwarden.', 'Never put a secret in a body.', 'Set api_key=your-key-1', 'Use sk-... from the page']) {
    expect(holdsSecret(text), text).toBe(false)
  }
})

it('covers them in what the reviewing model reads', () => {
  const covered = redactSecrets(`first ${TOKEN} then ${JWT}, password: hunter22 end`)
  expect(covered).toBe('first [REDACTED_CREDENTIAL] then [REDACTED_CREDENTIAL], password=[REDACTED_CREDENTIAL] end')
})

it('writes nothing to disk when a note or a skill holds one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'learn-secrets-'))
  try {
    const backend = createFileLearningBackend({ store: openLearningStore(root), skillsDir: join(root, 'skills'), review: false })
    const provenance = { sessionId: 's', model: 'm', at: '2026-12-28T00:00:00Z', trigger: 'user' as const }
    const note = await backend.stageNote({ kind: 'profile', id: 'me' }, { kind: 'work', content: `The token is ${TOKEN}`, provenance }, { agentId: 'a', memory: true, autoApprove: true } as never)
    expect(note).toMatchObject({ ok: false, message: expect.stringMatching(/key or a password/) })
    // Refused before any other rule: a skill that breaks one is kept aside with its text.
    const skill = checkLearnArgs({ name: 'deploy', description: 'Deploy it.', body: `# Deploy\n\n1. scripts/run.sh ${TOKEN}` }, provenance, { maxReviewInputChars: 24_000 })
    expect(skill).toEqual({ ok: false, error: expect.stringMatching(/key or a password/) })
    const files = existsSync(root) ? readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()) : []
    for (const file of files) expect(readFileSync(join(file.parentPath, file.name), 'utf8')).not.toContain(TOKEN)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
