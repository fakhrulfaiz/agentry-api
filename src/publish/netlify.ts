/** A small Netlify client: create a site, deploy a zip to it, delete it. `fetch` is injected so tests need no network. */

import { PublishError } from './files.ts'

const BASE = 'https://api.netlify.com/api/v1'

export interface NetlifySite { id: string; url: string }

export interface NetlifyClient {
  createSite(token: string, name: string): Promise<NetlifySite>
  /** Deploy a zip to the site. @throws NetlifyGone when the site no longer exists. */
  deploy(token: string, siteId: string, zip: Uint8Array): Promise<void>
  deleteSite(token: string, siteId: string): Promise<void>
}

/** The site is gone on Netlify (404). */
export class NetlifyGone extends Error {}
/** The site name is taken (422). */
export class NetlifyNameTaken extends Error {}

export function createNetlifyClient(doFetch: typeof fetch = fetch): NetlifyClient {
  const call = async (token: string, path: string, init: RequestInit): Promise<Response> => {
    const res = await doFetch(`${BASE}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } })
    return res
  }
  return {
    async createSite(token, name) {
      const res = await call(token, '/sites', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) })
      if (res.status === 422) throw new NetlifyNameTaken()
      if (res.status === 401) throw new PublishError('Netlify did not accept the NETLIFY_TOKEN in the Vault. Ask the person for a new one.')
      if (!res.ok) throw new PublishError(`Netlify could not create the site (HTTP ${String(res.status)}).`)
      const site = await res.json() as { id?: string; ssl_url?: string; url?: string; name?: string }
      if (typeof site.id !== 'string') throw new PublishError('Netlify answered without a site id.')
      return { id: site.id, url: site.ssl_url ?? site.url ?? `https://${site.name ?? name}.netlify.app` }
    },
    async deploy(token, siteId, zip) {
      const res = await call(token, `/sites/${encodeURIComponent(siteId)}/deploys`, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: new Blob([new Uint8Array(zip)]) })
      if (res.status === 404) throw new NetlifyGone()
      if (res.status === 401) throw new PublishError('Netlify did not accept the NETLIFY_TOKEN in the Vault. Ask the person for a new one.')
      if (!res.ok) throw new PublishError(`Netlify could not deploy the files (HTTP ${String(res.status)}).`)
    },
    async deleteSite(token, siteId) {
      const res = await call(token, `/sites/${encodeURIComponent(siteId)}`, { method: 'DELETE' })
      if (!res.ok && res.status !== 404) throw new PublishError(`Netlify could not delete the site (HTTP ${String(res.status)}).`)
    },
  }
}
