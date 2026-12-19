import { expect, it } from 'vitest'
import { deckSlides, editDeck, isBlankDeck, parseStoredDeck, storedDeck } from '../src/deck-model.ts'

it('makes slides from Markdown and edits them by number, leaving the others exactly as they were', () => {
  const deck = parseStoredDeck('# Sleep\nA short talk\n\n---\n\n# Habits\n- Same bedtime\n- No phone\n\n---\n\n# End\n- Questions')
  expect(deckSlides(deck)).toBe('[1] Sleep\nA short talk\n\n[2] Habits\n- Same bedtime\n- No phone\n\n[3] End\n- Questions')
  const moved = deck.body.pages[deck.body.pageOrder[0]!]!
  Object.values(moved.pageElements)[0]!.left = 333
  const next = editDeck(deck, [{ op: 'replace', from: 2, markdown: '# Habits\n- Dark room' }, { op: 'delete', from: 3 }])
  expect(deckSlides(next)).toBe('[1] Sleep\nA short talk\n\n[2] Habits\n- Dark room')
  expect(next.body.pages[next.body.pageOrder[0]!]).toEqual(moved)
  expect(() => editDeck(deck, [{ op: 'delete', from: 9 }])).toThrow(/slide number from 1 to 3/u)
  expect(storedDeck(JSON.stringify(next))).toBe(JSON.stringify(next))
  expect(isBlankDeck('')).toBe(true)
  expect(isBlankDeck(JSON.stringify(next))).toBe(false)
})
