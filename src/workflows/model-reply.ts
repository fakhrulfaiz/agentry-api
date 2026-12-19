/** What a decide or structured model step asks for, and how its reply is read and checked. */
import { extractJsonObject } from '../self-learning/reviewer.ts'
import type { Choice, SchemaField } from './graph.ts'

export type Reading<T> = ({ ok: true } & T) | { ok: false; problem: string }

/** The system text that asks a model to answer with the names of the matching choices only. */
export function decisionInstruction(choices: Choice[], multiple: boolean): string {
  const list = choices.map(choice => (choice.description === '' ? choice.name : `${choice.name}: ${choice.description}`)).join('\n')
  const count = multiple ? 'every choice that fits (at least one)' : 'exactly one choice'
  return `Decide which of these choices fit the input.\n${list}\n\nReply with JSON only, no other text: {"choices": ["name"]}. Give ${count}, using the names exactly as written.`
}

/** The system text that asks a model for a JSON object with the given fields. */
export function structuredInstruction(fields: SchemaField[]): string {
  const list = fields.map(field => `- ${field.name} (${field.type === 'list' ? 'list of strings' : field.type})${field.description === '' ? '' : `: ${field.description}`}`).join('\n')
  return `Reply with a JSON object only, no other text, with these fields:\n${list}`
}

/** Reads the chosen names from a reply; names match ignoring case and spacing and come back as configured. */
export function parseDecision(text: string, choices: Choice[], multiple: boolean): Reading<{ names: string[] }> {
  const json = extractJsonObject(text)
  if (json === undefined || !Array.isArray(json.choices)) return { ok: false, problem: 'the reply was not JSON like {"choices": ["name"]}' }
  const names: string[] = []
  for (const value of json.choices) {
    const found = choices.find(choice => choice.name.toLowerCase() === String(value).trim().toLowerCase())
    if (found === undefined) return { ok: false, problem: `"${String(value)}" is not one of the choices: ${choices.map(choice => choice.name).join(', ')}` }
    if (!names.includes(found.name)) names.push(found.name)
  }
  if (names.length === 0) return { ok: false, problem: 'give at least one choice' }
  if (!multiple && names.length > 1) return { ok: false, problem: 'give exactly one choice' }
  return { ok: true, names }
}

/** Reads a JSON object and checks each field is present with its type. */
export function parseStructured(text: string, fields: SchemaField[]): Reading<{ json: Record<string, unknown> }> {
  const json = extractJsonObject(text)
  if (json === undefined) return { ok: false, problem: 'the reply was not a JSON object' }
  for (const field of fields) {
    const value = json[field.name]
    const fine = field.type === 'list' ? Array.isArray(value) && value.every(item => typeof item === 'string') : typeof value === field.type
    if (!fine) return { ok: false, problem: `field "${field.name}" must be ${field.type === 'list' ? 'a list of strings' : `a ${field.type}`}` }
  }
  return { ok: true, json }
}
