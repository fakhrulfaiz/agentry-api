import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig, type Plugin } from 'vitest/config'

const dshRoot = process.env['DSH_ROOT']
if (!dshRoot) throw new Error('DSH_ROOT is not set. Run `export DSH_ROOT=/path/to/dsh-pinned` (a checkout of the tag in dsh.pin).')

// DSH sources use standard decorators, which Vite's parser cannot read; DSH's own
// test configuration transforms them with this shared plugin.
const { standardDecoratorPlugin } = (await import(pathToFileURL(resolve(dshRoot, 'vitest.shared.ts')).href)) as {
  standardDecoratorPlugin: () => Plugin
}

// Self-learning's core is a package in node_modules, where the path mapping below does not look:
// resolve its DSH imports as ours are resolved.
const fromOurSource: Plugin = {
  name: 'dsh-imports-of-self-learning',
  enforce: 'pre',
  resolveId(id, importer) {
    if (!id.startsWith('@deepseek-ai/') || !importer?.includes('/node_modules/dsh-self-learning/')) return null
    return this.resolve(id, resolve('src/self-learning.ts'), { skipSelf: true })
  },
}

export default defineConfig({
  // `tsconfig.dsh.json` extends DSH's tsconfig.base.json, which has no `include`:
  // the plugin applies its `paths` to every file, including this repository's tests.
  plugins: [standardDecoratorPlugin(), fromOurSource, tsconfigPaths({ projects: ['./tsconfig.dsh.json'] })],
  // The service keeps its id and log in DSH's home; a test must not write in the person's own.
  // Self-learning's core is a package: read it like our own source, with DSH's sources behind its imports.
  test: { server: { deps: { inline: ['dsh-self-learning'] } }, include: ['tests/**/*.spec.ts'], env: { DSH_HOME: process.env['DSH_HOME'] ?? join(tmpdir(), 'agentry-api-tests-home') } },
})
