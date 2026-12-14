/** The fixed condition operators (spec §7.4). No expressions are evaluated. */

export function evalCondition(operator: string, value: string, input: string): 'yes' | 'no' {
  const text = input.trim()
  const holds = operator === 'equals' ? text === value
    : operator === 'contains' ? input.includes(value)
      : operator === 'empty' ? text === ''
        : operator === 'not_empty' ? text !== ''
          : operator === 'length_gt' && text.length > Number(value)
  return holds ? 'yes' : 'no'
}
