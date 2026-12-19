/**
 * A live Session published into `ctx.sessions` over an in-memory `sessionData`, for tests that need a session without
 * an agent loop. DSH's own `createLiveSession` lives in its test kit, whose entry cannot be loaded under this
 * repository's Vite (a const-enum import), so this is the same few steps: build the header, create the data, prepare,
 * enter and announce.
 */
import type { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, type SessionHeaderMeta, type SessionId } from '@deepseek-ai/dsh-session'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The kit's `./src/*` export is not on the tsconfig paths, so load the data service from the pinned DSH checkout.
const kit = (await import(pathToFileURL(resolve(process.env['DSH_ROOT']!, 'packages/test-support/agent-loop-testkit/src/session-data.ts')).href)) as typeof import('@deepseek-ai/dsh-agent-loop-testkit')
export const MemorySessionDataService = kit.MemorySessionDataService

/**
 * @param ctx - context with `sessions` (the Session Store) and `sessionData` ({@link MemorySessionDataService}) mounted.
 * @param options - the session id and header metadata.
 * @returns the announced session; it leaves the store when `ctx` is disposed.
 */
export async function createLiveSession(ctx: Context, options: { id: SessionId; meta?: SessionHeaderMeta }) {
  const data = await ctx.sessionData.create(buildSessionHeader(options.id, options.meta), {})
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  ctx.effect(() => () => { void data.close(); detach() }, 'live-session')
  return session
}
