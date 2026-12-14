/** `{{input}}`, `{{Step name}}` and `{{Step name.field}}` in the texts of a step. */

export interface Refs {
  input: string
  /** The output of each step that has finished, by its name. */
  byName: ReadonlyMap<string, string>
}

/** @returns the field at `path` of JSON text, as text; `''` when there is none. */
export function fieldOf(json: string, path: string): string {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return ''
  }
  for (const key of path.split('.')) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return ''
    value = (value as Record<string, unknown>)[key]
  }
  return typeof value === 'string' ? value : JSON.stringify(value) ?? ''
}

/** Fills the references in `template`, in one pass: text that was put in is never read again. A name that is no step stays. */
export function fill(template: string, { input, byName }: Refs): string {
  const find = (name: string) => (name === 'input' ? input : byName.get(name))
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, reference: string) => {
    const direct = find(reference)
    if (direct !== undefined) return direct
    // A step name may itself hold dots: take the longest one that is a step.
    for (let at = reference.lastIndexOf('.'); at > 0; at = reference.lastIndexOf('.', at - 1)) {
      const output = find(reference.slice(0, at))
      if (output !== undefined) return fieldOf(output, reference.slice(at + 1))
    }
    return whole
  })
}

/** A JSON text as its value; anything else as the text it is. */
export function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** Like {@link fill}, but a template that is one reference alone keeps the value's type. */
export function fillValue(template: string, refs: Refs): unknown {
  const reference = /^\s*\{\{\s*([^{}]+?)\s*\}\}\s*$/.exec(template)?.[1]
  if (reference === undefined) return fill(template, refs)
  const find = (name: string) => (name === 'input' ? refs.input : refs.byName.get(name))
  const direct = find(reference)
  if (direct !== undefined) return parsed(direct)
  for (let at = reference.lastIndexOf('.'); at > 0; at = reference.lastIndexOf('.', at - 1)) {
    const output = find(reference.slice(0, at))
    if (output === undefined) continue
    let value = parsed(output)
    for (const key of reference.slice(at + 1).split('.')) {
      if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return ''
      value = (value as Record<string, unknown>)[key]
    }
    return value
  }
  return template
}
