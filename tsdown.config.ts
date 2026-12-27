import { defineConfig } from 'tsdown'

// Every `@deepseek-ai/*` import and `@aws-sdk/client-s3` is a peer dependency
// supplied by the host DSH install, so the bundle must not inline them. `pg` is
// a runtime dependency installed beside the package. Migration files are read
// at runtime from `lib/migrations`, next to the bundle (see src/store/migrate.ts).
export default defineConfig({
  entry: { index: 'src/index.ts', 'sandbox-runtime': 'src/sandbox/remote/plugin.ts', 'delegate-runtime': 'src/delegate/runtime.ts', 'working-directory': 'src/working-directory.ts', 'private-sandbox': 'src/local/private-sandbox.ts', 'private-fs': 'src/local/private-fs.ts', 'self-learning': 'src/self-learning.ts', 'coding-sandbox': 'src/sandbox/coding.ts', 'sandbox-stdio-bridge': 'src/sandbox/remote/stdio-bridge-main.ts' },
  format: 'esm',
  platform: 'node',
  outDir: 'lib',
  dts: false,
  outExtensions: () => ({ js: '.js' }),
  deps: {
    neverBundle: [/^@deepseek-ai\//, /^@aws-sdk\//, /^@chat-adapter\//, /^chat$/, /^node:/, /^pg$/],
    // The Agentry Sandbox client ships as TypeScript source (a linked package); bundle it and its RPC runtime.
    alwaysBundle: [/^@agentry\/sandbox/, /^@connectrpc\//, /^@bufbuild\//, /^zod/],
  },
  // The built-in agent Library is read at runtime from `lib/agent-library` (see src/agent-import/builtin-library.ts).
  copy: [{ from: 'src/store/migrations/*.sql', to: 'lib/migrations' }, { from: 'src/store/sqlite/schema.sql', to: 'lib/sqlite' }, { from: 'src/agent-import/agent-library/*.md', to: 'lib/agent-library' }],
})
