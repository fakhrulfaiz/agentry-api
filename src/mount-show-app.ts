/**
 * `show_app`: the agent shows a small interactive page (chart, calculator, dashboard, game) right in the chat.
 * Nothing is stored: the HTML lives in the call's arguments in the item log, and the web app renders it in a locked
 * frame. Calling again with the same `app_id` replaces the earlier version. The tool only checks and echoes.
 */
import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

export const SHOW_APP_TOOL = 'show_app'
export const SHOW_APP_TITLE_MAX = 120
export const SHOW_APP_HTML_MAX = 256 * 1024

interface Args { title?: unknown; html?: unknown; app_id?: unknown }

/** The result the model reads and the web card keys on. */
export interface ShowAppResult { app_id: string; title: string }

/** Thrown for arguments that cannot be shown; the message is what the model reads. */
export class ShowAppError extends Error {}

/** Check the arguments and return the app's id (the given one, else a new `app_<12 hex>`) and title. */
export function runShowApp(args: Args): ShowAppResult {
  if (typeof args.title !== 'string' || args.title.trim() === '') throw new ShowAppError('title is required: a short name for the app')
  if (args.title.length > SHOW_APP_TITLE_MAX) throw new ShowAppError(`title is too long (at most ${String(SHOW_APP_TITLE_MAX)} characters)`)
  if (typeof args.html !== 'string' || args.html.trim() === '') throw new ShowAppError('html is required: a full HTML document or a fragment')
  if (Buffer.byteLength(args.html, 'utf8') > SHOW_APP_HTML_MAX) throw new ShowAppError(`html is too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB); make the app smaller`)
  let id: string
  if (args.app_id === undefined || args.app_id === null || args.app_id === '') id = `app_${randomBytes(6).toString('hex')}`
  else if (typeof args.app_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(args.app_id)) id = args.app_id
  else throw new ShowAppError('app_id must be the id an earlier show_app call returned')
  return { app_id: id, title: args.title.trim() }
}

const DESCRIPTION = [
  'Show the person a small interactive app right in the chat: a mini app, chart, calculator, small dashboard, game or visual explainer. Plain data stays a Markdown table.',
  'html: one full HTML document or a fragment with inline <style> and <script> (at most 256 KB). Embed the data in it.',
  'Write the HTML straight into this call. Do not first save it to a file, open it in a browser, screenshot it or test it: the person sees it live in the chat and asks for changes there. No skill or plan is needed for a mini app.',
  'It runs locked: no network requests, no storage, no popups, no forms that post. Scripts, styles and fonts load only from cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com and Google Fonts; images must be data: URLs.',
  'Theme variables you can use (light and dark are set for you): --app-bg, --app-fg, --app-muted, --app-border, --app-accent, --app-font.',
  'To change an app you showed, call again with the same app_id; the new version replaces the old one. Without app_id a new app is made.',
  'Never put secrets or personal details in it.',
].join('\n')

/** Register `show_app` on an agent scope (every session, agents and bots alike). */
export function mountShowApp(agentCtx: Context): void {
  const definition = {
    name: SHOW_APP_TOOL,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name of the app, at most 120 characters.' },
        html: { type: 'string', description: 'A full HTML document or a fragment, with inline style and script. At most 256 KB.' },
        app_id: { type: 'string', description: 'The id returned by an earlier show_app call, to replace that app with a new version.' },
      },
      required: ['title', 'html'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      return runShowApp((args ?? {}) as Args)
    },
  } as ToolDefinition
  agentCtx.tools.register(definition)
}
