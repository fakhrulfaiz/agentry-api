/**
 * Stored wrapper tools: a slim, per-owner tool around one Composio action (for example `gmail_list_labels`),
 * made by the Agentry assistant and usable by every agent that may use the app. A wrapper is a declarative
 * spec, never code: the model sees `inputs`; `defaults` fill what it leaves out; `fixed` is always sent; `limits`
 * clamp numbers; `map` renames an input to the Composio argument it feeds. The runner is the one in
 * `mount-composio-app-tools.ts` (a nested `COMPOSIO_MULTI_EXECUTE_TOOL` call, so grants and write approvals apply).
 */

/** The simple types a wrapper input may have. */
export type AppToolInputType = 'string' | 'integer' | 'number' | 'boolean' | 'string_list'

export interface AppToolInput {
  type: AppToolInputType
  description?: string
  /** Allowed values of a string input. */
  enum?: string[]
}

export interface AppToolSpec {
  /** What the model sees, by input name. */
  inputs: Record<string, AppToolInput>
  /** Inputs the model must give. */
  required: string[]
  /** Used when the model leaves an input out (keyed by input name). */
  defaults: Record<string, string | number | boolean | string[]>
  /** Composio arguments always sent; the model cannot change them. */
  fixed: Record<string, unknown>
  /** Largest value of a numeric input (keyed by input name). */
  limits: Record<string, number>
  /** Input name to the Composio argument name it feeds (default: the same name). */
  map: Record<string, string>
}

/** One stored wrapper. */
export interface AppToolRecord {
  id: string
  object: 'app_tool'
  /** `<app>_<action>`, lowercase. */
  name: string
  /** Toolkit slug, lowercase (`gmail`). */
  app: string
  /** The Composio tool slug it runs (`GMAIL_LIST_LABELS`). */
  slug: string
  description: string
  /** The Composio tool writes on the user's behalf; every run asks first. */
  write: boolean
  spec: AppToolSpec
  /** Epoch seconds. */
  created_at: number
  updated_at: number
}

/** Most wrappers one owner keeps. */
export const APP_TOOLS_MAX = 30
const INPUTS_MAX = 12
const SPEC_BYTES_MAX = 8 * 1024
const DESCRIPTION_MAX = 600
const NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u
const APP = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const TYPES = new Set<string>(['string', 'integer', 'number', 'boolean', 'string_list'])

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A refusal the model should read. */
export class AppToolError extends Error {}

/**
 * Check a name for a new wrapper.
 * @param name - proposed tool name.
 * @param app - its toolkit slug.
 * @param reserved - every other tool name (built-in tools, the Gmail and Calendar tools) it must not take.
 * @param taken - the owner's existing wrapper names.
 * @throws AppToolError when it is not usable.
 */
export function validateAppToolName(name: unknown, app: string, reserved: ReadonlySet<string>, taken: ReadonlySet<string>): string {
  if (typeof name !== 'string' || !NAME.test(name) || name.length > 64) throw new AppToolError('name must be lowercase words joined by underscores, like gmail_list_labels')
  if (!name.startsWith(`${app.replaceAll('-', '_')}_`)) throw new AppToolError(`name must start with the app, like ${app}_<action>`)
  if (reserved.has(name)) throw new AppToolError(`"${name}" is already a tool name; pick another`)
  if (taken.has(name)) throw new AppToolError(`you already have a tool named "${name}"`)
  return name
}

/**
 * Validate and normalise a wrapper spec from a model's input.
 * @param raw - `{ inputs, required, defaults, fixed, limits, map }`; every part optional.
 * @throws AppToolError naming the problem.
 */
export function parseAppToolSpec(raw: unknown): AppToolSpec {
  const src = isRecord(raw) ? raw : {}
  const part = (key: string): Record<string, unknown> => {
    const value = src[key]
    if (value === undefined || value === null) return {}
    if (!isRecord(value)) throw new AppToolError(`${key} must be an object`)
    return value
  }
  const inputsRaw = part('inputs')
  const names = Object.keys(inputsRaw)
  if (names.length > INPUTS_MAX) throw new AppToolError(`at most ${String(INPUTS_MAX)} inputs; keep the tool slim`)
  const inputs: Record<string, AppToolInput> = {}
  for (const name of names) {
    if (!FIELD.test(name) || name === 'account') throw new AppToolError(`"${name}" is not a usable input name`)
    const def = inputsRaw[name]
    if (!isRecord(def) || typeof def['type'] !== 'string' || !TYPES.has(def['type'])) throw new AppToolError(`input "${name}" needs a type: string, integer, number, boolean or string_list`)
    const input: AppToolInput = { type: def['type'] as AppToolInputType }
    if (typeof def['description'] === 'string') input.description = def['description'].slice(0, 300)
    if (def['enum'] !== undefined) {
      if (input.type !== 'string' || !Array.isArray(def['enum']) || def['enum'].length === 0 || def['enum'].length > 40 || !def['enum'].every(v => typeof v === 'string')) throw new AppToolError(`input "${name}": enum must be a list of strings on a string input`)
      input.enum = def['enum'] as string[]
    }
    inputs[name] = input
  }
  const required = src['required'] === undefined ? [] : src['required']
  if (!Array.isArray(required) || !required.every(r => typeof r === 'string' && r in inputs)) throw new AppToolError('required must list input names')
  const defaults: AppToolSpec['defaults'] = {}
  for (const [name, value] of Object.entries(part('defaults'))) {
    const input = inputs[name]
    if (input === undefined) throw new AppToolError(`defaults.${name} is not an input`)
    if (!matchesType(input.type, value)) throw new AppToolError(`defaults.${name} does not match its type (${input.type})`)
    defaults[name] = value as string | number | boolean | string[]
  }
  const limits: Record<string, number> = {}
  for (const [name, value] of Object.entries(part('limits'))) {
    const input = inputs[name]
    if (input === undefined || (input.type !== 'integer' && input.type !== 'number')) throw new AppToolError(`limits.${name} must name a numeric input`)
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) throw new AppToolError(`limits.${name} must be a number of at least 1`)
    limits[name] = value
  }
  const map: Record<string, string> = {}
  for (const [name, target] of Object.entries(part('map'))) {
    if (!(name in inputs)) throw new AppToolError(`map.${name} is not an input`)
    if (typeof target !== 'string' || !FIELD.test(target)) throw new AppToolError(`map.${name} must be a Composio argument name`)
    map[name] = target
  }
  const fixed = part('fixed')
  for (const key of Object.keys(fixed)) if (!FIELD.test(key)) throw new AppToolError(`fixed.${key} is not an argument name`)
  const spec: AppToolSpec = { inputs, required: required as string[], defaults, fixed, limits, map }
  if (JSON.stringify(spec).length > SPEC_BYTES_MAX) throw new AppToolError('the tool definition is too large; keep it slim')
  return spec
}

function matchesType(type: AppToolInputType, value: unknown): boolean {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'boolean': return typeof value === 'boolean'
    case 'string_list': return Array.isArray(value) && value.every(v => typeof v === 'string')
  }
}

/** @returns a validated app slug. */
export function validateApp(app: unknown): string {
  if (typeof app !== 'string' || !APP.test(app.toLowerCase())) throw new AppToolError('app must be an app slug such as gmail')
  return app.toLowerCase()
}

/** @returns a trimmed description. */
export function validateDescription(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw new AppToolError('description is required: say what the tool does and when to use it')
  return value.trim().slice(0, DESCRIPTION_MAX)
}

/** The JSON-schema `properties` the model sees for a wrapper's inputs. */
export function inputProperties(spec: AppToolSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, input] of Object.entries(spec.inputs)) {
    const limit = spec.limits[name]
    const fallback = spec.defaults[name]
    const hints = [
      input.description,
      fallback === undefined ? undefined : `Default ${JSON.stringify(fallback)}.`,
      limit === undefined ? undefined : `At most ${String(limit)}.`,
    ].filter(Boolean).join(' ')
    out[name] = {
      type: input.type === 'string_list' ? 'array' : input.type,
      ...(input.type === 'string_list' ? { items: { type: 'string' } } : {}),
      ...(input.enum ? { enum: input.enum } : {}),
      ...(hints ? { description: hints } : {}),
    }
  }
  return out
}

/**
 * The Composio arguments for a run.
 * @param spec - the wrapper's spec.
 * @param input - what the model sent.
 * @throws AppToolError when a required input is missing.
 */
export function buildArguments(spec: AppToolSpec, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, def] of Object.entries(spec.inputs)) {
    let value: unknown = input[name] ?? spec.defaults[name]
    if (value === undefined || value === null || value === '') {
      if (spec.required.includes(name)) throw new AppToolError(`${name} is required`)
      continue
    }
    switch (def.type) {
      case 'integer':
      case 'number': {
        const parsed: unknown = typeof value === 'string' ? Number(value) : value
        if (typeof parsed !== 'number' || !Number.isFinite(parsed)) throw new AppToolError(`${name} must be a number`)
        let n = parsed
        if (def.type === 'integer') n = Math.floor(n)
        const max = spec.limits[name]
        if (max !== undefined) n = Math.min(n, max)
        value = n
        break
      }
      case 'boolean': value = value === true || value === 'true'; break
      case 'string_list': value = (Array.isArray(value) ? value : String(value).split(',')).map(v => String(v).trim()).filter(Boolean); break
      case 'string': value = String(value); break
    }
    out[spec.map[name] ?? name] = value
  }
  return { ...out, ...spec.fixed }
}
