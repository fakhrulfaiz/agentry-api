/** `text` on one line, at most `max` characters; what is left out shows as "…", so nobody takes a part for the whole. */
export function excerpt(text: string, max: number): string {
  const line = text.trim().replace(/\s+/gu, ' ')
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
