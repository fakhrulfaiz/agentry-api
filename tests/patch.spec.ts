/** The experimental Agents API package's declared profile patch. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import '../src/index.ts'

describe('dsh-agents-api bundle', () => {
  it('registers agents-api on the profile webserver without inserting a second one', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { bundle?: { patch?: string } }
    }
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.dependencies).toEqual({ '@agentclientprotocol/sdk': '1.4.0', busboy: expect.any(String), exceljs: expect.any(String), fflate: expect.any(String), jose: expect.any(String), pg: expect.any(String), yaml: expect.any(String), linkedom: expect.any(String), marked: expect.any(String) })
    const patch = readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8')
    expect(patch).not.toContain('- id: webserver')
    expect(patch).toContain('id: agents-api')
    expect(patch).toContain("name: '@agentry/api'")
    expect(patch).toContain("prefix: '/v1'")
    expect(patch).toContain('mode: development')
    expect(patch).toContain('!!js process.env.AGENTRY_DEV_KEY')
    expect(patch).toContain('url: !!js process.env.AGENTRY_DATABASE_URL')
    expect(patch).toMatch(/^- id: skill-office\n\s+config:/mu)
    // The base working-directory row is replaced by ours, which checks a sandbox session's folder in its sandbox.
    expect(patch).toMatch(/^- id: working-directory\n\s+disabled: true$/mu)
    expect(patch).toMatch(/- id: agentry-working-directory\n\s+name: '@agentry\/api\/working-directory'/u)
    // DSH's fences are replaced by ours, which also hide the person's keys and Agentry's data.
    for (const id of ['sandbox', 'fs-sandbox']) expect(patch).toMatch(new RegExp(`^- id: ${id}\\n\\s+disabled: true$`, 'mu'))
    expect(patch).toContain("name: '@agentry/api/private-sandbox'")
    expect(patch).toContain("name: '@agentry/api/private-fs'")
    // DSH would send the whole log of a chat to DeepSeek with each request.
    expect(patch).toMatch(/^- id: session-log-deepseek\n\s+config:\n\s+enabled: false$/mu)
    // DSH offers agents the real mouse and keyboard by default; here the person turns them on.
    expect(patch).toMatch(/^- id: ui-cua\n\s+config:\n\s+blockSystemInput: true$/mu)
    // Titles and learning run on the chat's own model until somebody picks one; DSH's candidates would send them to DeepSeek.
    expect(patch).toMatch(/^- id: auxiliary-model\n\s+config:\n\s+candidates: \[\]$/mu)
    expect(patch).toMatch(/- id: auxiliary-model-self-learning\n\s+name: '@deepseek-ai\/dsh-auxiliary-model\/slot'/u)
    const exports = (JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { exports: Record<string, unknown> }).exports
    for (const name of ['working-directory', 'private-sandbox', 'private-fs']) expect(exports[`./${name}`]).toEqual({ default: `./lib/${name}.js` })
  })

  it.skipIf(process.env['DSH_ROOT'] === undefined)('inherits the command registry and the /compact, /goal, /feedback definitions from the pinned bundles', () => {
    const bundles = resolve(process.env['DSH_ROOT']!, 'packages/bundle')
    const read = (path: string) => readFileSync(resolve(bundles, path), 'utf8')
    const base = read('base/cordis.patch.yml')
    expect(base).toContain("name: '@deepseek-ai/dsh-commands'")
    expect(base).toContain("name: '@deepseek-ai/dsh-command-feedback'")
    // The web-app bundle disables the global goal and compact rows; each preset mounts them per agent.
    const standard = read('web-app/presets/standard.patch.yml')
    expect(standard).toContain("name: '@deepseek-ai/dsh-command-goal'")
    expect(standard).toContain("name: '@deepseek-ai/dsh-command-compact'")
    expect(read('web-app/presets/minimal.patch.yml')).toContain("name: '@deepseek-ai/dsh-command-compact'")
  })
})
