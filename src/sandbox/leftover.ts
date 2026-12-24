/** The sandbox side of `collectLeftover` (`src/coding/leftover.ts`): runs its one script in a running sandbox through envd. */
import { createSandboxApi, runInEnvd } from '@agentry/sandbox/client'
import { collectLeftover } from '../coding/leftover.ts'
import { sandboxCredentials } from './presets.ts'

/** Collect a coding tool's leftover sign-in file in a running sandbox; a stopped one is not woken for it. */
export async function collectSandboxLeftover(owner: string, sandboxId: string, warn: (message: string) => void): Promise<void> {
  const credentials = sandboxCredentials(sandboxId)
  if (credentials === undefined) return
  const api = createSandboxApi({ ...credentials, owner })
  if ((await api.get(sandboxId)).state !== 'running') return
  const envd = api.envd(sandboxId)
  await collectLeftover({
    owner,
    sandboxId,
    warn,
    shell: async (script, env) => {
      const result = await runInEnvd(envd, 'agent', script, { env, timeoutMs: 30_000 })
      return { code: result.code, out: result.stdout }
    },
  })
}
