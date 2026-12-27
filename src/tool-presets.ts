/**
 * Agentry presets: named bundles of tool-group modes an agent starts from (server default, then preset,
 * then the agent's own changes, then the chat's).
 *
 * Not to be confused with DSH agent presets (`ctx.agentPresets`, `AGENTRY_PRESET_ID`), which choose
 * which plugins a session mounts. An Agentry preset only says which groups of tools are loaded.
 *
 * Shipped presets and server defaults live in the plugin config (`tools:` in the Cordis YAML); an
 * operator can change or add presets there. Owners add their own through `/v1/agents/presets`.
 */
import { randomUUID } from 'node:crypto'
import type { OwnerId } from './auth/authenticator.ts'
import type { Store } from './store/store.ts'
import { BUILTIN_TOOL_GROUPS, registerExternalToolGroups, shippedDefaults, TOOL_GROUP_IDS, TOOL_KINDS, validateToolGroups, type ToolGroup, type ToolGroupModes, type ToolKind, type ToolMode } from './tool-groups.ts'
import type { AgentryPreset } from './types.ts'

/** The preset an agent or bot with no `preset` follows: exactly the tools agents had before presets existed. */
export const STANDARD_PRESET_ID = 'standard'
export const PRESET_NAME_MAX = 60
export const PRESET_DESCRIPTION_MAX = 300
export const PRESET_LIMIT = 50

/** A shipped preset as written in config. */
export interface ShippedPresetConfig {
  id: string
  name: string
  description: string
  tool_groups: ToolGroupModes
  /** Modes that differ by kind of agent, over `tool_groups`. */
  kind_groups?: Partial<Record<ToolKind, ToolGroupModes>>
}

/**
 * The presets shipped in config by default. Wave 1 has two loading modes only (`loaded`, `off`): where the
 * design says "listed" a group stays `loaded` (the capability is kept), except Routines in General, Coding and
 * Research, which the design also leaves off for new agents. Wave 2 moves the "loaded for now" groups to `listed`.
 */
export const SHIPPED_PRESETS: readonly ShippedPresetConfig[] = [
  {
    id: STANDARD_PRESET_ID,
    name: 'Standard',
    description: 'The tools agents always had (the default). Plain agents leave out the bot-only tools; bots have everything but the department tools.',
    tool_groups: {},
  },
  {
    id: 'general',
    name: 'General',
    description: 'Files, shell, web, connected apps and helpers. No management, sandbox or schedule tools.',
    tool_groups: { apps: 'loaded', helpers: 'loaded', routines: 'off', manage: 'off', sandboxes: 'off', mcp_resources: 'off' },
  },
  {
    id: 'coding',
    name: 'Coding',
    description: 'Sandboxes, helpers and workspace dependencies for software work.',
    tool_groups: { sandboxes: 'loaded', helpers: 'loaded', workspace_deps: 'loaded', routines: 'off', apps: 'off', manage: 'off', mcp_resources: 'off' },
  },
  {
    id: 'assistant',
    name: 'Assistant',
    description: 'Connected apps and routines for everyday help.',
    tool_groups: { apps: 'loaded', routines: 'loaded', helpers: 'loaded', sandboxes: 'off', manage: 'off', mcp_resources: 'off' },
  },
  {
    id: 'research',
    name: 'Research',
    description: 'Web research with workflows; no schedules, sandboxes or management.',
    tool_groups: { helpers: 'loaded', apps: 'loaded', routines: 'off', sandboxes: 'off', manage: 'off', mcp_resources: 'off' },
  },
  {
    id: 'lean',
    name: 'Lean',
    description: 'Core and document tools only, for cheap high-volume use. Everything else is off until loading modes arrive.',
    tool_groups: Object.fromEntries(TOOL_GROUP_IDS.filter(id => id !== 'core' && id !== 'documents').map(id => [id, 'off' as ToolMode])),
  },
  {
    id: 'manager',
    name: 'Manager',
    description: 'Manage Agentry, workflows, the Kanban board, sandboxes and routines: the Agentry assistant\'s set.',
    tool_groups: { manage: 'loaded', workflows: 'loaded', kanban: 'loaded', sandboxes: 'loaded', routines: 'loaded', apps: 'loaded', helpers: 'loaded' },
  },
]

/** The tools settings after validation. */
export interface ToolsConfig {
  /** Group modes per kind of agent, before any preset. */
  defaults: Record<ToolKind, Record<string, ToolMode>>
  /** Shipped presets by id (read-only for owners). */
  presets: ReadonlyMap<string, AgentryPreset>
  /** The preset an agent with none follows. */
  defaultPreset: string
}

/** An external MCP/gateway tool source declared in config. Becomes a tool group. */
export interface ExternalToolGroupConfig {
  id: string
  /** `mcp` or `gateway` (labeling only; behavior is the same: match by tool names/prefixes). */
  kind?: 'mcp' | 'gateway'
  label: string
  summary: string
  /** Exact tool names. */
  tools?: string[]
  /** Tool name prefixes (e.g. `mcp__myserver__`). */
  prefixes?: string[]
  /** Where in the tool list it sits. Defaults to `agent`. */
  block?: ToolGroup['block']
  /** Default mode per kind when config gives none. Defaults to `off`. */
  defaults?: Partial<Record<ToolKind, ToolMode>>
}

/** What `tools:` may hold in the plugin config. */
export interface ToolsConfigInput {
  defaults?: Partial<Record<ToolKind, ToolGroupModes>>
  /** Added to the shipped presets; one with a shipped id replaces it. */
  presets?: ShippedPresetConfig[]
  defaultPreset?: string
  /** External MCP/gateway tool groups (each becomes a manageable group). */
  external?: ExternalToolGroupConfig[]
}

/** A config problem; startup fails with it. */
export class ToolsConfigError extends Error {
  constructor(message: string) {
    super(`tools config: ${message}`)
    this.name = 'ToolsConfigError'
  }
}

function shipped(entry: ShippedPresetConfig): AgentryPreset {
  return { id: entry.id, object: 'agent.preset', name: entry.name, description: entry.description, tool_groups: { ...entry.tool_groups }, ...(entry.kind_groups === undefined ? {} : { kind_groups: entry.kind_groups }), built_in: true, created_at: 0, updated_at: 0 }
}

/**
 * Validate the `tools:` config and fill in the shipped values.
 * @param input - the raw config, or absent.
 * @throws ToolsConfigError for unknown groups, kinds or modes, and a default preset that does not exist.
 */
function parseExternalGroups(input: ExternalToolGroupConfig[] | undefined): ToolGroup[] {
  const out: ToolGroup[] = []
  const seen = new Set<string>(BUILTIN_TOOL_GROUPS.map((g) => g.id))
  for (const entry of input ?? []) {
    if (typeof entry.id !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/u.test(entry.id)) throw new ToolsConfigError(`external: id "${String(entry.id)}" must be 1 to 32 lowercase letters, digits, _ or -`)
    if (seen.has(entry.id)) throw new ToolsConfigError(`external: duplicate group id "${entry.id}"`)
    if (entry.kind !== undefined && entry.kind !== 'mcp' && entry.kind !== 'gateway') throw new ToolsConfigError(`external.${entry.id}: kind must be "mcp" or "gateway"`)
    if (typeof entry.label !== 'string' || entry.label.trim() === '') throw new ToolsConfigError(`external.${entry.id}: label is required`)
    if (typeof entry.summary !== 'string' || entry.summary.trim() === '') throw new ToolsConfigError(`external.${entry.id}: summary is required`)
    const tools = Array.isArray(entry.tools) ? entry.tools.filter((t): t is string => typeof t === 'string' && t.length > 0) : []
    const prefixes = Array.isArray(entry.prefixes) ? entry.prefixes.filter((p): p is string => typeof p === 'string' && p.length > 0) : []
    if (tools.length === 0 && prefixes.length === 0) throw new ToolsConfigError(`external.${entry.id}: provide tools and/or prefixes`)
    const block = entry.block ?? 'agent'
    if (block !== 'shared' && block !== 'kind' && block !== 'agent') throw new ToolsConfigError(`external.${entry.id}: block must be shared, kind or agent`)
    for (const kind of Object.keys(entry.defaults ?? {})) {
      if (!(TOOL_KINDS as readonly string[]).includes(kind)) throw new ToolsConfigError(`external.${entry.id}.defaults: unknown kind "${kind}"`)
      const mode = (entry.defaults as Record<string, unknown>)[kind]
      if (mode !== 'loaded' && mode !== 'off') throw new ToolsConfigError(`external.${entry.id}.defaults.${kind}: use loaded or off`)
    }
    seen.add(entry.id)
    out.push({ id: entry.id, label: entry.label.trim(), summary: entry.summary.trim(), tools, ...(prefixes.length > 0 ? { prefixes } : {}), block })
  }
  return out
}

export function resolveToolsConfig(input?: ToolsConfigInput | null): ToolsConfig {
  const external = parseExternalGroups(input?.external)
  registerExternalToolGroups(external)

  const defaults = shippedDefaults()
  // External groups default to off unless configured.
  for (const group of external) {
    for (const kind of TOOL_KINDS) {
      const configured = (input?.external ?? []).find((e) => e.id === group.id)?.defaults?.[kind]
      defaults[kind][group.id] = configured ?? 'off'
    }
  }
  for (const [kind, groups] of Object.entries(input?.defaults ?? {})) {
    if (!(TOOL_KINDS as readonly string[]).includes(kind)) throw new ToolsConfigError(`defaults.${kind}: unknown kind; use ${TOOL_KINDS.join(', ')}`)
    const problem = validateToolGroups(groups, `defaults.${kind}`)
    if (problem !== undefined) throw new ToolsConfigError(problem)
    Object.assign(defaults[kind as ToolKind], groups)
  }
  const presets = new Map<string, AgentryPreset>()
  for (const entry of [...SHIPPED_PRESETS, ...(input?.presets ?? [])]) {
    if (typeof entry.id !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/u.test(entry.id)) throw new ToolsConfigError(`presets: id "${String(entry.id)}" must be 1 to 32 lowercase letters, digits, _ or -`)
    const problem = validateToolGroups(entry.tool_groups ?? {}, `presets.${entry.id}.tool_groups`)
    if (problem !== undefined) throw new ToolsConfigError(problem)
    for (const [kind, groups] of Object.entries(entry.kind_groups ?? {})) {
      if (!(TOOL_KINDS as readonly string[]).includes(kind)) throw new ToolsConfigError(`presets.${entry.id}.kind_groups: unknown kind "${kind}"`)
      const kindProblem = validateToolGroups(groups, `presets.${entry.id}.kind_groups.${kind}`)
      if (kindProblem !== undefined) throw new ToolsConfigError(kindProblem)
    }
    presets.set(entry.id, shipped({ ...entry, tool_groups: entry.tool_groups ?? {} }))
  }
  const defaultPreset = input?.defaultPreset ?? STANDARD_PRESET_ID
  if (!presets.has(defaultPreset)) throw new ToolsConfigError(`defaultPreset "${defaultPreset}" is not a preset`)
  return { defaults, presets, defaultPreset }
}

/** @returns the preset's group modes for one kind of agent (`tool_groups`, then that kind's own). */
export function presetModesFor(preset: AgentryPreset, kind: ToolKind): ToolGroupModes {
  return { ...preset.tool_groups, ...(preset.kind_groups?.[kind] ?? {}) }
}

/** @returns the preset by id for an owner (shipped first, then the owner's own), or `undefined`. */
export async function findPreset(store: Store, owner: OwnerId, config: ToolsConfig, id: string): Promise<AgentryPreset | undefined> {
  return config.presets.get(id) ?? await store.agentryPresets.get(owner, id)
}

/**
 * The preset an agent follows. An unknown id (the owner's preset was deleted) falls back to the server's default
 * preset; the agent keeps its own changes.
 */
export async function presetFor(store: Store, owner: OwnerId, config: ToolsConfig, id: string | null | undefined): Promise<AgentryPreset> {
  const wanted = id ?? config.defaultPreset
  return await findPreset(store, owner, config, wanted) ?? config.presets.get(config.defaultPreset)!
}

/** A rejected preset input (HTTP 400). */
export class PresetInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PresetInputError'
  }
}

function checkFields(body: Record<string, unknown>, partial: boolean): { name?: string; description?: string; tool_groups?: ToolGroupModes } {
  const out: { name?: string; description?: string; tool_groups?: ToolGroupModes } = {}
  if (body['name'] !== undefined || !partial) {
    const name = body['name']
    if (typeof name !== 'string' || name.trim() === '' || name.trim().length > PRESET_NAME_MAX) throw new PresetInputError(`name must be 1 to ${String(PRESET_NAME_MAX)} characters`)
    out.name = name.trim()
  }
  if (body['description'] !== undefined) {
    const description = body['description']
    if (typeof description !== 'string' || description.length > PRESET_DESCRIPTION_MAX) throw new PresetInputError(`description must be a string of at most ${String(PRESET_DESCRIPTION_MAX)} characters`)
    out.description = description.trim()
  }
  if (body['tool_groups'] !== undefined) {
    if (body['tool_groups'] === null) throw new PresetInputError('tool_groups must be an object')
    const problem = validateToolGroups(body['tool_groups'])
    if (problem !== undefined) throw new PresetInputError(problem)
    out.tool_groups = { ...(body['tool_groups'] as ToolGroupModes) }
  } else if (!partial) out.tool_groups = {}
  return out
}

/** Create an owner preset. @throws PresetInputError for a bad body or too many presets. */
export async function createOwnerPreset(store: Store, owner: OwnerId, body: Record<string, unknown>): Promise<AgentryPreset> {
  const fields = checkFields(body, false)
  if ((await store.agentryPresets.list(owner, { limit: PRESET_LIMIT })).data.length >= PRESET_LIMIT) throw new PresetInputError(`preset limit reached (${String(PRESET_LIMIT)})`)
  const at = Math.floor(Date.now() / 1000)
  return store.agentryPresets.create(owner, {
    id: `preset_${randomUUID().replaceAll('-', '')}`,
    object: 'agent.preset',
    name: fields.name!,
    description: fields.description ?? '',
    tool_groups: fields.tool_groups ?? {},
    built_in: false,
    created_at: at,
    updated_at: at,
  })
}

/** Update an owner preset; `tool_groups` replaces the stored map. @returns the preset, or `undefined` when the owner has none with this id. */
export async function updateOwnerPreset(store: Store, owner: OwnerId, id: string, body: Record<string, unknown>): Promise<AgentryPreset | undefined> {
  const existing = await store.agentryPresets.get(owner, id)
  if (existing === undefined) return undefined
  const fields = checkFields(body, true)
  return store.agentryPresets.update(owner, id, { ...existing, ...fields, updated_at: Math.floor(Date.now() / 1000) })
}

/**
 * Check the tool fields of an agent, bot, preset-using chat or update body.
 * @param store - owner-scoped store.
 * @param owner - calling principal.
 * @param config - server tools config.
 * @param body - anything with optional `tool_groups` and `preset`.
 * @returns a message to answer 400 with, or `undefined`.
 */
export async function validateToolFields(store: Store, owner: OwnerId, config: ToolsConfig, body: { tool_groups?: unknown; app_tool_groups?: unknown; preset?: unknown }): Promise<string | undefined> {
  const groups = validateToolGroups(body.tool_groups) ?? validateToolGroups(body.app_tool_groups)
  if (groups !== undefined) return groups
  if (body.preset === undefined || body.preset === null) return undefined
  if (typeof body.preset !== 'string' || body.preset === '') return 'preset must be a preset id or null'
  return await findPreset(store, owner, config, body.preset) === undefined ? `unknown preset "${body.preset}"; see GET /v1/agents/presets` : undefined
}
