/**
 * `publish_site`: put a folder of the chat's workspace online (Netlify, Vercel, or an Agentry link). The call always asks the
 * person first through the shared approval seam; nothing is uploaded before they approve. The Netlify and Vercel tokens
 * live in the Vault and is used only by the API.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { PublishError, siteName } from './publish/files.ts'
import type { FolderReader } from './publish/reader.ts'
import type { PublishArgs, PublishContext, PublishService } from './publish/service.ts'

export const PUBLISH_TOOL = 'publish_site'

export interface PublishToolDeps {
  service: PublishService
  context: PublishContext
  /** Reads the chat's workspace: a local folder or a sandbox. */
  reader: FolderReader
}

const DESCRIPTION = [
  'Put a website you built online at a public address: a folder of the workspace with an index.html at its top.',
  'Publish only when the person asks to put something online or share it publicly. Say the address in your answer.',
  'The person is always asked to approve first (they see the file count and what was left out). Files named .env*, *.pem, *.key, id_*, and the folders .git, node_modules and .agentry* are never uploaded; neither are files over 25 MB (at most 2,000 files and 50 MB in all).',
  'folder: the folder, relative to the workspace. name: a short name (letters, digits, hyphens); publishing the same name again updates the same address. destination: netlify, vercel or agentry; leave it out to use what the person has set up.',
  'Result: { id, name, url, destination, files, size_bytes, skipped, republished }.',
].join('\n')

/** Register `publish_site` on an agent scope. */
export function mountPublish(agentCtx: Context, deps: PublishToolDeps): void {
  const definition = {
    name: PUBLISH_TOOL,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'The folder to publish, relative to the workspace. It must contain index.html.' },
        name: { type: 'string', description: 'A short name for the site; the same name updates the same address.' },
        destination: { type: 'string', enum: ['netlify', 'vercel', 'agentry'], description: 'Where to publish. Omit to use what is set up.' },
      },
      required: ['folder'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(raw: unknown, exec: { agent?: unknown; callId?: string; signal?: AbortSignal }) {
      const args = (raw ?? {}) as Partial<PublishArgs> & Record<string, unknown>
      if (typeof args.folder !== 'string' || args.folder.trim() === '') throw new PublishError('folder is required: the folder of the workspace to publish.')
      if (args.name !== undefined && typeof args.name !== 'string') throw new PublishError('name must be a short text.')
      if (args.destination !== undefined && args.destination !== 'netlify' && args.destination !== 'vercel' && args.destination !== 'agentry') throw new PublishError('destination must be "netlify", "vercel" or "agentry".')
      const folder = args.folder.trim()
      const name = siteName(args.name ?? folder.split('/').filter(part => part !== '' && part !== '.').at(-1) ?? 'site')
      const destination = await deps.service.destinationFor(deps.context, args.destination)
      const selection = await deps.service.inspect(deps.reader, folder)
      const approval = agentCtx.get('approval') as unknown as { request: (request: Record<string, unknown>) => Promise<string> } | undefined
      if (approval === undefined || exec.agent === undefined) throw new PublishError('The person cannot be asked in this chat, so nothing was published.')
      const text = deps.service.prompt(name, destination, selection.kept.length, selection.bytes, selection.skipped)
      const outcome = await approval.request({
        agent: exec.agent, toolName: PUBLISH_TOOL, ...(exec.callId === undefined ? {} : { callId: exec.callId }),
        reason: text, displayReason: { en: text }, ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
      if (outcome !== 'allowed-once') throw new PublishError('The person did not approve publishing, so nothing was published.')
      return await deps.service.upload(deps.context, deps.reader, { folder, name, destination }, selection)
    },
  } as ToolDefinition
  agentCtx.tools.register(definition)
}
