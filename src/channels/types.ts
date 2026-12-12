import type { OwnerId } from '../auth/authenticator.ts'

export interface ChannelBinding {
  id: string
  ownerId: OwnerId
  provider: string
  platformUserId: string
  agentId: string | null
  sessionId: string | null
  createdAt: Date
  updatedAt: Date
}

export interface ChannelPairCode {
  id: string
  ownerId: OwnerId
  provider: string
  agentId: string | null
  codeHash: string
  expiresAt: Date
  consumedAt: Date | null
  createdAt: Date
}

export interface ChannelBindingStore {
  list(owner: OwnerId): Promise<ChannelBinding[]>
  find(provider: string, platformUserId: string): Promise<ChannelBinding | undefined>
  bind(owner: OwnerId, provider: string, platformUserId: string, agentId: string | null): Promise<ChannelBinding>
  setSession(owner: OwnerId, id: string, sessionId: string): Promise<void>
  setAgent(owner: OwnerId, id: string, agentId: string): Promise<void>
  delete(owner: OwnerId, id: string): Promise<boolean>
}

export interface ChannelCodeStore {
  create(code: ChannelPairCode): Promise<void>
  consume(codeHash: string, provider: string, platformUserId: string): Promise<ChannelBinding | undefined>
  deleteForOwner(owner: OwnerId, id: string): Promise<boolean>
}

/** Encrypted server-wide adapter config; `sealed` contains serialized options, never plaintext. */
export interface ChannelConfigRecord {
  provider: string
  sealed: string
  last4: string | null
  updatedBy: string
  updatedAt: Date
}

export interface ChannelConfigStore {
  list(): Promise<ChannelConfigRecord[]>
  get(provider: string): Promise<ChannelConfigRecord | undefined>
  put(value: ChannelConfigRecord): Promise<ChannelConfigRecord>
  delete(provider: string): Promise<boolean>
}
