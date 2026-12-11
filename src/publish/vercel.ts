/**
 * A small Vercel client: deploy a folder of static files to a project, delete the project. A site is one project; its
 * first deploy creates it. `fetch` is injected so tests need no network.
 */

import { PublishError } from './files.ts'

const BASE = 'https://api.vercel.com'
const BAD_TOKEN = 'Vercel did not accept the VERCEL_TOKEN in the Vault. Ask the person for a new one.'

export interface VercelClient {
  /** Deploy these files to production. @returns the site's public address. */
  deploy(token: string, project: string, files: ReadonlyMap<string, Uint8Array>): Promise<string>
  deleteProject(token: string, project: string): Promise<void>
}

export function createVercelClient(doFetch: typeof fetch = fetch): VercelClient {
  const call = (token: string, path: string, init: RequestInit): Promise<Response> =>
    doFetch(`${BASE}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } })
  const refused = async (res: Response, what: string): Promise<PublishError> => {
    if (res.status === 401 || res.status === 403) return new PublishError(BAD_TOKEN)
    const body = await res.json().catch(() => undefined) as { error?: { message?: string } } | undefined
    const why = body?.error?.message
    return new PublishError(`Vercel could not ${what} (HTTP ${String(res.status)}${why === undefined ? '' : `: ${why}`}).`)
  }
  return {
    async deploy(token, project, files) {
      const res = await call(token, '/v13/deployments?skipAutoDetectionConfirmation=1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: project,
          target: 'production',
          // Plain files: no framework, no build step.
          projectSettings: { framework: null },
          files: [...files].map(([file, bytes]) => ({ file, data: Buffer.from(bytes).toString('base64'), encoding: 'base64' })),
        }),
      })
      if (!res.ok) throw await refused(res, 'deploy the files')
      const out = await res.json() as { alias?: unknown }
      // The project's own domain is public; the per-deployment URL may sit behind Vercel's sign-in.
      const aliases = Array.isArray(out.alias) ? out.alias.filter((alias): alias is string => typeof alias === 'string') : []
      const own = `${project}.vercel.app`
      const host = aliases.includes(own) ? own : [...aliases].sort((a, b) => a.length - b.length)[0] ?? own
      return `https://${host}`
    },
    async deleteProject(token, project) {
      const res = await call(token, `/v9/projects/${encodeURIComponent(project)}`, { method: 'DELETE' })
      if (!res.ok && res.status !== 404) throw await refused(res, 'delete the site')
    },
  }
}
