/**
 * Small staged-skill lint, adapted from Hermes' `tools/skill_linter.py`
 * (MIT, Nous Research). A finding is a correction for the review fork, not a
 * quarantine reason: the model can fix a shape problem and try again.
 */

/** The limits the plan fixes; kept named so prompt and tool errors agree. */
export const SKILL_LINT_LIMITS = {
  descriptionChars: 160,
} as const

/**
 * @param proposal - a proposal that already passed validation and the injection scan.
 * @returns messages the review agent can act on; empty when the skill may be staged.
 */
export function lintSkillProposal(proposal: { description: string; body: string }): string[] {
  const findings: string[] = []
  const description = proposal.description.trim()
  const lines = description.split(/\r?\n/u).filter(line => line.trim() !== '')
  if (lines.length > 1) findings.push('description must be one line')
  if (description.length > SKILL_LINT_LIMITS.descriptionChars) {
    findings.push(`description must be at most ${String(SKILL_LINT_LIMITS.descriptionChars)} characters`)
  }

  const body = proposal.body.trim()
  if (!/^#{1,6}\s+\S/um.test(body)) findings.push('body must have a title (a leading # heading)')
  if (!/(?:^|\n)\s*(?:[-*]|\d+[.)])\s+\S/u.test(body)) findings.push('body must have steps (a numbered or bulleted list)')

  // Ignore examples and headings: they can repeat a line without repeating a rule.
  const prose = body.replace(/```[\s\S]*?```/gu, '')
  const seen = new Set<string>()
  for (const line of prose.split(/\r?\n/u)) {
    const text = line.trim()
    if (text === '' || /^#{1,6}\s/u.test(text) || text.startsWith('```')) continue
    const normalized = text.replace(/^(?:[-*]|\d+[.)])\s+/u, '').replace(/\s+/gu, ' ').toLowerCase()
    if (normalized === '') continue
    if (seen.has(normalized)) {
      findings.push(`duplicated rule line: ${normalized}`)
      break
    }
    seen.add(normalized)
  }
  return findings
}
