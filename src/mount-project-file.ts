/** `project_file_save`: put a file of a chat into its project's files, for the project's other chats. */
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Workspace } from './mount-convert-file.ts'
import type { ProjectFile } from './project-files.ts'

export const PROJECT_FILE_TOOL = 'project_file_save'

export interface ProjectFileDeps {
  workspace: Pick<Workspace, 'read'>
  project: string
  save: (name: string, bytes: Uint8Array, replace: boolean) => Promise<ProjectFile>
}

const nameOf = (args: { path?: unknown; name?: unknown }): string => typeof args.name === 'string' && args.name.trim() !== '' ? args.name.trim() : basename(String(args.path ?? '').replaceAll('\\', '/'))

export function mountProjectFile(agentCtx: Context, deps: ProjectFileDeps): void {
  agentCtx.tools.register({
    name: PROJECT_FILE_TOOL,
    description: 'Save a file of this chat in the project\'s files, where every other chat of the project can read it. Use it when the user asks for it, or for a result the project\'s next chats need. A name that is taken is refused unless replace is true.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The file, relative to the workspace.' },
        name: { type: 'string', description: 'The name in the project; the file\'s own when left out.' },
        replace: { type: 'boolean', description: 'Replace the project\'s file with that name.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
    async execute(args: unknown) {
      const { path, name, replace } = (args ?? {}) as { path?: unknown; name?: unknown; replace?: unknown }
      if (typeof path !== 'string' || path === '') throw new Error('path is required: the file to save')
      const bytes = await deps.workspace.read(path).catch((error: unknown) => { throw new Error(`"${path}" could not be read: ${(error as Error).message}`) })
      const saved = await deps.save(nameOf({ path, name }), bytes, replace === true)
      return { saved: saved.name, bytes: saved.bytes, project: deps.project }
    },
  } as ToolDefinition)
  if (typeof (agentCtx as { on?: unknown }).on !== 'function') return
  agentCtx.on('tools/pre-execute', (async (exec: { name: string; arguments: unknown }, next: () => Promise<unknown>): Promise<unknown> => {
    if (exec.name !== PROJECT_FILE_TOOL) return next()
    const args = (exec.arguments ?? {}) as { path?: unknown; name?: unknown; replace?: unknown }
    const text = `${args.replace === true ? 'Replace' : 'Add'} "${nameOf(args)}" in the files of project "${deps.project}"`
    return { kind: 'ask' as const, reason: text, displayReason: { en: text } }
  }) as never)
}
