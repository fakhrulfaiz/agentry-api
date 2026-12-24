/** What an add-on says about itself, and how it is stored. The contract is in `docs/add-ons.md`. */

export const FIELD_TYPES = ['text', 'long_text', 'number', 'yes_no', 'choice', 'file'] as const

export interface AddonField {
  name: string
  label: string
  type: typeof FIELD_TYPES[number]
  required?: true
  default?: string | number | boolean
  choices?: Array<{ value: string; label: string }>
  placeholder?: string
  help?: string
}

export interface AddonNode {
  name: string
  title: string
  description: string
  icon?: string
  fields: AddonField[]
  outputs: Array<{ name: string; type: string; description?: string }>
  ways?: Array<{ name: string; title: string }>
}

export interface AddonServer {
  label: string
  title: string
  path: string
}

export interface AddonManifest {
  /** The add-on's own name for itself, such as `tracepage`. */
  id: string
  name: string
  version: string
  description: string
  /** The page a person opens: an address, or a path at the add-on. */
  open: string | null
  servers: AddonServer[]
  nodes: AddonNode[]
}

export interface AddonRecord {
  id: string
  object: 'agent.addon'
  address: string
  /** Sent as a bearer key; never leaves the API. */
  key: string
  enabled: boolean
  manifest: AddonManifest
  /** The registry MCP server made for each chat server, by its label. */
  servers: Record<string, string>
  last_check: { ok: boolean; error: string | null; at: number }
  created_at: number
  updated_at: number
}
