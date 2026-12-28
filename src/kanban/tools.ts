/** The Kanban board as tools, over the board's routes (`gateway/kanban.ts`). */
import { ok, text, type Call, type OnDemandTool } from '../on-demand-tools.ts'
import type { KanbanCard } from './card.ts'

const CARD = { card_id: text('Card id') }
const at = (id: unknown): string => `/agents/kanban/cards/${encodeURIComponent(String(id))}`
const FIELDS = {
  body: text('What to do and what "done" means; the one who works on it sees only this and the cards it waits for'),
  assignee: { type: ['string', 'null'], description: 'Id of the saved agent or bot that works on it (list_assignees); null for nobody' },
  parents: { type: 'array', items: { type: 'string' }, description: 'Ids of cards that must be done first; their summaries are handed on' },
  priority: { type: 'integer', description: 'Higher goes first; default 0' },
  labels: { type: 'array', items: { type: 'string' }, description: 'Short words to group cards by; use the ones on the board where they fit. Replaces all labels of the card' },
  due_on: { type: ['string', 'null'], description: 'The day it should be done, YYYY-MM-DD; null for none. It does not start the card' },
}

/** A card without its long parts. */
const brief = (card: KanbanCard & { needs_you?: boolean }) => ({
  id: card.id, title: card.title, status: card.status, assignee: card.assignee, ...(card.coding ? { coding: card.coding } : {}),
  ...(card.labels?.length ? { labels: card.labels } : {}), ...(card.due_on ? { due_on: card.due_on } : {}),
  ...(card.parents.length > 0 ? { parents: card.parents } : {}), ...(card.needs_you === true ? { needs_you: true } : {}),
  ...(card.blocked_reason === null ? {} : { blocked_reason: card.blocked_reason }), ...(card.runs.at(-1)?.summary ? { summary: card.runs.at(-1)!.summary } : {}),
})

async function titled(call: Call, id: unknown): Promise<string> {
  const { body } = await call('GET', at(id))
  return typeof body?.title === 'string' ? `"${body.title}"` : String(id)
}

/** Change a card at the revision it has now: the model works on what it just read, one call at a time. */
async function changed(call: Call, id: unknown, path: string, body: Record<string, unknown>): Promise<unknown> {
  const { revision } = await ok(call, 'GET', at(id)) as KanbanCard
  const answer = await ok(call, 'POST', `${at(id)}${path}`, { ...body, revision }) as KanbanCard | { card: KanbanCard }
  return brief('card' in answer ? answer.card : answer)
}

export const KANBAN_BOARD: OnDemandTool = {
  name: 'agentry_kanban',
  description: 'The user\'s Kanban board: cards that saved agents, bots, Claude Code or Codex work on by themselves.',
  guide: 'A card runs by itself once it is "ready" and has someone to do it; "todo" waits for the cards it depends on. Split a big job into cards that each have one outcome, and join them with parents. The board is at /kanban.',
  tools: {
    list_cards: { description: 'The cards, newest work included; archived ones only when asked for.', properties: { status: text('Only this status: triage, todo, scheduled, ready, running, blocked, review, done, archived'), label: text('Only cards with this label'), search: text('Only cards with all these words in their title, text, labels, comments or results') }, reads: true, run: async ({ status, label, search }, call) => {
      const asked = new URLSearchParams(Object.entries({ status, label, q: search }).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]))
      return (await ok(call, 'GET', `/agents/kanban/cards${asked.size === 0 ? '' : `?${asked.toString()}`}`)).data.map(brief)
    } },
    get_card: { description: 'One card with its text, comments and runs.', properties: CARD, required: ['card_id'], reads: true, run: ({ card_id }, call) => ok(call, 'GET', at(card_id)) },
    list_assignees: {
      description: 'Who can work on a card: saved agents, bots and the user\'s sandboxes (for a coding card).',
      reads: true,
      run: async (_args, call) => {
        const [agents, bots, sandboxes] = await Promise.all([ok(call, 'GET', '/agents?limit=100'), call('GET', '/bots?limit=100'), ok(call, 'GET', '/agents/environments?limit=100')])
        const row = (one: { id: string; name?: string; description?: string }) => ({ id: one.id, name: one.name, description: one.description })
        return { agents: agents.data.map(row), bots: bots.status < 400 ? bots.body.data.map(row) : [], sandboxes: sandboxes.data.map((one: { id: string; name?: string }) => ({ environment_id: one.id, name: one.name })) }
      },
    },
    add_card: {
      description: 'Put a card on the board. With status "ready" and someone to do it, work starts at once.',
      properties: { title: text('Short name'), ...FIELDS, coding: { type: 'object', description: 'Instead of assignee: an agent that writes code in a sandbox', properties: { tool: text('claude-code or codex'), environment_id: text('Sandbox id') }, required: ['tool', 'environment_id'] }, status: { type: 'string', enum: ['triage', 'todo', 'ready'], description: 'Default todo' } },
      required: ['title'],
      says: async ({ title, status }) => `Add the card "${String(title)}"${status === 'ready' ? ' and start it' : ''}`,
      run: async (args, call) => brief(await ok(call, 'POST', '/agents/kanban/cards', args)),
    },
    change_card: {
      description: 'Change a card\'s text, who does it, or what it waits for. Send only what changes.',
      properties: { ...CARD, title: text('Short name'), ...FIELDS },
      required: ['card_id'],
      says: async ({ card_id }, call) => `Change the card ${await titled(call, card_id)}`,
      run: ({ card_id, ...rest }, call) => changed(call, card_id, '', rest),
    },
    move_card: {
      description: 'Move a card. "ready" starts it, "done" and "review" take a summary, "blocked" a reason, "scheduled" a time.',
      properties: { ...CARD, status: text('The status to move it to'), summary: text('What was delivered'), reason: text('Why it is blocked'), at: { type: 'integer', description: 'When a scheduled card starts, in epoch seconds' } },
      required: ['card_id', 'status'],
      says: async ({ card_id, status }, call) => `Move the card ${await titled(call, card_id)} to ${String(status)}`,
      run: ({ card_id, ...rest }, call) => changed(call, card_id, '/move', rest),
    },
    send_back: {
      description: 'Send a card in review or blocked back to work, with what to do differently.',
      properties: { ...CARD, text: text('What to change') },
      required: ['card_id', 'text'],
      says: async ({ card_id, text: words }, call) => `Send the card ${await titled(call, card_id)} back to work: ${String(words).slice(0, 160)}`,
      run: ({ card_id, text: words }, call) => changed(call, card_id, '/send-back', { text: words }),
    },
    comment: { description: 'Add a comment to a card.', properties: { ...CARD, text: text('The comment') }, required: ['card_id', 'text'], says: async ({ card_id }, call) => `Comment on the card ${await titled(call, card_id)}`, run: ({ card_id, text: words }, call) => changed(call, card_id, '/comments', { text: words }) },
    delete_card: { description: 'Delete a card in triage or archived. This cannot be undone.', properties: CARD, required: ['card_id'], says: async ({ card_id }, call) => `Delete the card ${await titled(call, card_id)}`, run: ({ card_id }, call) => ok(call, 'DELETE', at(card_id)) },
  },
}
