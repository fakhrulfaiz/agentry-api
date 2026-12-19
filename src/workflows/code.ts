/**
 * The `code` step: the owner's program, run in one of their isolated sandboxes. Data reaches it as
 * files (stdin and `steps.json`), never by being written into the program.
 */

import type { OwnerId } from '../auth/authenticator.ts'
import type { StepContext } from './runner.ts'

export const CODE_TIMEOUT_MS = 600_000
const OUTPUT_CAP = 100_000
const ERROR_TAIL = 2_000

export interface CodeStepDeps {
  /** Writes `files` into a fresh directory of the owner's sandbox and runs `command` there. */
  run(owner: OwnerId, sandboxId: string, files: Record<string, string>, command: string, opts: { stepId: string; timeoutMs: number; signal: AbortSignal }): Promise<{ code: number; stdout: string; stderr: string }>
}

const LANGUAGES: Record<string, { file: string; command: string }> = {
  python: { file: 'main.py', command: 'python3 main.py < input.txt' },
  javascript: { file: 'main.js', command: 'node main.js < input.txt' },
}

export async function runCodeStep(deps: CodeStepDeps, step: StepContext): Promise<{ output: string }> {
  const { fields } = step.node
  const language = LANGUAGES[String(fields.language)]
  if (language === undefined) throw new Error('choose a language')
  const sandboxId = String(fields.sandboxId ?? '')
  if (sandboxId === '') throw new Error('choose a sandbox to run the code in')
  const result = await deps.run(step.owner, sandboxId, {
    [language.file]: String(fields.code ?? ''),
    'input.txt': step.input,
    'steps.json': JSON.stringify(Object.fromEntries(step.refs.byName)),
  }, language.command, { stepId: step.stepId, timeoutMs: Number(fields.timeoutSeconds ?? 0) * 1000 || CODE_TIMEOUT_MS, signal: step.signal })
  if (result.code !== 0) throw new Error(`the code failed (exit ${String(result.code)}): ${result.stderr.trim().slice(-ERROR_TAIL)}`)
  return { output: result.stdout.trimEnd().slice(0, OUTPUT_CAP) }
}
