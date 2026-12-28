/**
 * A bot's settings as tools, over the bots' routes: for the Ask Agentry button, where Agentry sets things up, itself
 * included. How much a bot may do without asking (`approval_mode`, `always_allow`) is not here: that is the owner's to give.
 */
import { ok, RestToolError, text, type Call, type OnDemandTool } from './on-demand-tools.ts'
import { excerpt } from './excerpt.ts'

const ID = { bot_id: text('Bot id, from list_bots') }
const at = (id: unknown): string => `/bots/${encodeURIComponent(String(id))}`
const CROWN = 'agentry_bot'
/** Fields kept on the bot's agent row (`POST /agents/{id}`); the rest are the bot's own (`POST /bots/{id}/update`). */
const AGENT_FIELDS = ['name', 'description', 'instructions', 'browser', 'skills'] as const
const BOT_FIELDS = ['greeting', 'computer', 'tool_groups', 'mcp_servers', 'model', 'presence'] as const
/** Agentry's name and brief are its own. */
const FIXED_ON_CROWN: readonly string[] = ['name', 'description', 'instructions', 'greeting']

const short = (bot: Record<string, unknown>) => Object.fromEntries(['id', 'name', 'handle', 'description', 'presence', 'computer', 'crowned'].flatMap(key => bot[key] === undefined ? [] : [[key, bot[key]]]))

async function named(call: Call, id: unknown): Promise<string> {
  const { body } = await call('GET', at(id))
  return typeof body?.name === 'string' ? body.name : String(id)
}

export const BOT_SETTINGS: OnDemandTool = {
  name: 'agentry_bots',
  description: 'The settings of the user\'s bots and of yourself: computer, tools, MCP servers and add-ons, model, instructions.',
  guide: `Your own bot id is ${CROWN}; your name and instructions are fixed. How much a bot may do without asking is changed by the user in the bot's details, under Approvals.`,
  tools: {
    list_bots: { description: 'The bots, with where each one works.', reads: true, run: async (_args, call) => (await ok(call, 'GET', '/bots?limit=100')).data.map(short) },
    get_bot: {
      description: 'One bot\'s settings.',
      properties: ID,
      required: ['bot_id'],
      reads: true,
      run: async ({ bot_id }, call) => {
        const [bot, agent] = await Promise.all([ok(call, 'GET', at(bot_id)), ok(call, 'GET', `/agents/${encodeURIComponent(String(bot_id))}`)])
        return { ...bot, ...(bot_id === CROWN ? {} : { instructions: agent.instructions }), browser: agent.browser ?? null, skills: agent.skills ?? null, mcp_servers: agent.mcp_servers ?? null, tool_groups: agent.tool_groups ?? {} }
      },
    },
    list_choices: {
      description: 'What a setting can be: tool groups, connected MCP servers and add-ons, sandboxes.',
      reads: true,
      run: async (_args, call) => {
        const [groups, servers, sandboxes] = await Promise.all([ok(call, 'GET', '/agents/tool_groups'), ok(call, 'GET', '/agents/mcp_servers'), ok(call, 'GET', '/agents/environments?limit=100')])
        return {
          tool_groups: groups.data.map((group: { id: string; label: string; summary: string }) => ({ id: group.id, label: group.label, summary: group.summary })),
          mcp_servers: servers.data.map((one: { id: string; server_label: string; addon_id?: string; off?: boolean }) => ({ id: one.id, name: one.server_label, ...(one.addon_id === undefined ? {} : { is_addon: true }), ...(one.off === true ? { off: true } : {}) })),
          computers: { shared: 'the bots\' shared sandbox, a folder each', own: 'a sandbox of its own, no screen', desktop: 'a desktop of its own: a sandbox with a screen', sandbox: 'one of these sandboxes, with environment_id', server: 'where Agentry itself runs' },
          sandboxes: sandboxes.data.map((one: { id: string; name?: string }) => ({ environment_id: one.id, name: one.name })),
        }
      },
    },
    change_bot: {
      description: 'Change a bot. Send only what changes; it counts from the bot\'s next message.',
      properties: {
        ...ID, name: text('Name'), description: text('One line'), instructions: text('Its brief; replaces the whole text'), greeting: text('First line of a new chat'), model: text('Model name'),
        computer: { type: 'object', description: 'Where it works', properties: { kind: { type: 'string', enum: ['shared', 'own', 'desktop', 'sandbox', 'server'] }, environment_id: text('For kind "sandbox"') }, required: ['kind'] },
        tool_groups: { type: 'object', description: 'Group id to "loaded" or "off"; groups left out stay as they are', additionalProperties: { type: 'string', enum: ['loaded', 'off'] } },
        mcp_servers: { type: 'array', items: { type: 'string' }, description: 'Ids of the MCP servers and add-ons it uses; replaces the list' },
        browser: { type: ['boolean', 'null'], description: 'Whether it has a browser; null for the default' },
        skills: { type: ['array', 'null'], items: { type: 'string' }, description: 'Skill names; null for all' },
        presence: { type: 'string', enum: ['available', 'paused'] },
      },
      required: ['bot_id'],
      says: async ({ bot_id, ...rest }, call) => `Change ${await named(call, bot_id)}: ${Object.entries(rest).map(([key, value]) => `${key.replaceAll('_', ' ')} ${excerpt(typeof value === 'string' ? value : JSON.stringify(value), 120)}`).join(', ')}`,
      run: async ({ bot_id, ...args }, call) => {
        const pick = (keys: readonly string[]) => Object.fromEntries(keys.flatMap(key => args[key] === undefined ? [] : [[key, args[key]]]))
        const unknown = Object.keys(args).filter(key => ![...AGENT_FIELDS, ...BOT_FIELDS].includes(key as never))
        if (unknown.length > 0) throw new RestToolError(`cannot be changed here: ${unknown.join(', ')}`)
        if (bot_id === CROWN && FIXED_ON_CROWN.some(key => args[key] !== undefined)) throw new RestToolError('your own name, description, instructions and greeting are fixed')
        const agent = pick(AGENT_FIELDS), bot = pick(BOT_FIELDS)
        if (bot['tool_groups'] !== undefined) bot['tool_groups'] = { ...(await ok(call, 'GET', `/agents/${encodeURIComponent(String(bot_id))}`)).tool_groups, ...bot['tool_groups'] }
        if (Object.keys(bot).length > 0) await ok(call, 'POST', `${at(bot_id)}/update`, bot)
        if (Object.keys(agent).length > 0) await ok(call, 'POST', `/agents/${encodeURIComponent(String(bot_id))}`, agent)
        return { changed: Object.keys(args), bot: short(await ok(call, 'GET', at(bot_id))) }
      },
    },
  },
}
