/** `GET /agents/server`: who this server is. Public (no key), so a client can check an address before it sends a key. */

import type { ServerResponse } from 'node:http'
import type { Features } from '../features.ts'
import { json, notFound } from '../http.ts'
import type { ServerIdentity } from '../server-identity.ts'

/** Bump when the shape of the capabilities changes. */
export const DESCRIPTOR_VERSION = 1

export class ServerDescriptorRoutes {
  constructor(private readonly identity: ServerIdentity | undefined, private readonly features: Features, private readonly extra: () => { hostFolders: boolean; devices?: boolean } = () => ({ hostFolders: false })) {}

  show(res: ServerResponse): void {
    const identity = this.identity
    if (identity === undefined) {
      notFound(res, 'Cannot GET /agents/server')
      return
    }
    json(res, 200, {
      object: 'agentry.server',
      data: {
        id: identity.id,
        label: identity.label,
        version: identity.version,
        capabilities: { descriptor: DESCRIPTOR_VERSION, auth: { apiKey: identity.apiKeys !== false }, ...(this.extra().hostFolders ? { hostFolders: true } : {}), ...(this.extra().devices === true ? { devices: true } : {}), features: Object.fromEntries(Object.entries(this.features.list()).map(([id, f]) => [id, f.enabled])) },
      },
    })
  }
}
