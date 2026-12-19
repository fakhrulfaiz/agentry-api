import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** Every `.ts` file under `dir`. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : []
  })
}

describe('Dockerfile and the sandbox runtime', () => {
  const imported = new Set<string>()
  for (const file of sources('src/sandbox')) {
    for (const m of readFileSync(file, 'utf8').matchAll(/from '(@deepseek-ai\/dsh-[a-z-]*ssh)(?:\/[^']*)?'/g)) imported.add(m[1]!)
  }
  const dockerfile = readFileSync('Dockerfile', 'utf8')

  it('finds the SSH-family packages the runtime imports', () => {
    expect([...imported].sort()).toEqual(expect.arrayContaining(['@deepseek-ai/dsh-fs-ssh', '@deepseek-ai/dsh-sandbox-ssh', '@deepseek-ai/dsh-ssh', '@deepseek-ai/dsh-subprocess-ssh']))
  })

  it('installs each of them into the image at the DSH version', () => {
    const loop = /for p in ([^;]+); do/.exec(dockerfile)?.[1]?.split(/\s+/) ?? []
    for (const name of imported) expect(loop, `${name} missing from the Dockerfile's sandbox package loop`).toContain(name.replace('@deepseek-ai/', ''))
  })

  it('makes @deepseek-ai resolvable from the plugin directory', () => {
    expect(dockerfile).toMatch(/ln -s \S+\/@deepseek-ai\/dsh\/node_modules\/@deepseek-ai \/opt\/agentry-plugin\/node_modules\/@deepseek-ai/)
  })
})
