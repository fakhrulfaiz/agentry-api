/**
 * How each coding tool signs in, as a small registry. A tool with an entry here signs in through the API (`code`:
 * the person pastes a code back; `device`: the person enters a code on the tool's page and the API waits); a tool with
 * none signs in in the sandbox's own terminal (`terminal`). Adding a tool's sign-in means adding one entry.
 */
import type { CodingToolId } from './adapter.ts'
import type { ClaudeSignIn } from '../claude-code/signin.ts'
import type { CodexSignIn } from './codex-signin.ts'

/** What the browser is told to do for a started sign-in. */
export interface SignInStart {
  id: string
  /** The page to open. */
  url: string
  /** The code to enter on the page (`device` only). */
  user_code?: string
}

export interface SignInFlow {
  kind: 'code' | 'device'
  /** Begin; an earlier unfinished sign-in of the owner is cancelled. @throws SignInError */
  start(owner: string): Promise<SignInStart>
  /**
   * Finish. A `code` flow takes the pasted code; a `device` flow ignores it and answers `pending` until the person has
   * finished on the page (the browser asks again).
   * @returns the credential to seal, or `pending`.
   * @throws SignInError
   */
  complete(owner: string, id: string, code: string | undefined): Promise<{ credential: string } | { pending: true }>
  cancel(owner: string, id: string): Promise<void>
  dispose?(): Promise<void>
}

export type SignInRegistry = ReadonlyMap<CodingToolId, SignInFlow>

/** Claude Code: `claude setup-token`, the person pastes the code Anthropic's page shows. */
export function claudeFlow(signIn: ClaudeSignIn): SignInFlow {
  return {
    kind: 'code',
    start: owner => signIn.start(owner),
    complete: async (owner, id, code) => ({ credential: await signIn.complete(owner, id, code ?? '') }),
    cancel: (owner, id) => signIn.cancel(owner, id),
    dispose: () => signIn.dispose(),
  }
}

/** Codex: `codex login --device-auth`; the person enters a code on OpenAI's page and the credential is the `auth.json` it writes. */
export function codexFlow(signIn: CodexSignIn): SignInFlow {
  return {
    kind: 'device',
    start: owner => signIn.start(owner),
    complete: (owner, id) => signIn.complete(owner, id),
    cancel: (owner, id) => signIn.cancel(owner, id),
    dispose: () => signIn.dispose(),
  }
}

/**
 * The deployment's registry.
 * @param claude - the Claude sign-in runner.
 * @param codex - the Codex sign-in runner.
 */
export function signInRegistry(claude: ClaudeSignIn, codex: CodexSignIn): Map<CodingToolId, SignInFlow> {
  return new Map<CodingToolId, SignInFlow>([['claude-code', claudeFlow(claude)], ['codex', codexFlow(codex)]])
}
