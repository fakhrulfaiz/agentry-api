/** Published sites: what the owner put online with `publish_site`. Times are unix seconds. */

import type { OwnerId } from '../auth/authenticator.ts'

export type PublishDestination = 'netlify' | 'vercel' | 'agentry'

export interface PublishedSiteRow {
  id: string
  owner: OwnerId
  name: string
  destination: PublishDestination
  url: string
  /** Netlify site id, Vercel project name, or the Agentry link slug. */
  siteRef: string
  files: number
  sizeBytes: number
  createdAt: number
  updatedAt: number
  sessionId: string | null
  /** The app of the chat this site was published from (canvas Publish); `null` for `publish_site`. */
  appId: string | null
  agentId: string | null
  botId: string | null
}

export interface PublishedCollection {
  list(owner: OwnerId): Promise<PublishedSiteRow[]>
  get(owner: OwnerId, id: string): Promise<PublishedSiteRow | undefined>
  /** The site of this owner with this name and destination. */
  findByName(owner: OwnerId, name: string, destination: PublishDestination): Promise<PublishedSiteRow | undefined>
  /** Public lookup by slug for the Agentry link destination (any owner). */
  findBySlug(slug: string): Promise<PublishedSiteRow | undefined>
  /** Insert or replace by id. */
  put(row: PublishedSiteRow): Promise<void>
  delete(owner: OwnerId, id: string): Promise<boolean>
}
