/**
 * Files in a workflow. A run's data only holds a reference (`{ file, name, media_type, bytes }`); the
 * bytes are kept beside the chats' kept files until the workflow is deleted, so a retry or a later
 * step can still read them.
 */

import { randomUUID } from 'node:crypto'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import type { KeptFiles } from '../files/kept-files.ts'
import { sanitizeFileName } from '../files/names.ts'
import { classifyUpload, SNIFF_BYTES } from '../files/sniff.ts'
import type { Store } from '../store/store.ts'

export interface WorkflowFile {
  /** `<workflow id>/<random>/<name>`. */
  file: string
  name: string
  media_type: string
  bytes: number
}

export const MAX_RUN_FILES = 20

export interface WorkflowFilesDeps {
  /** The bytes of a file the owner uploaded for a message (`POST /agents/files`), and forgets the upload. */
  uploaded?: (owner: OwnerId, id: string) => Promise<{ name: string; media_type: string; data: Buffer }>
  store: () => Store
  kept: () => KeptFiles
  limits: { maxFileBytes: number; allowedMediaTypes: readonly string[] }
}

const folder = (workflowId: string): string => `workflow-${workflowId}`

export const isWorkflowFile = (value: unknown): value is WorkflowFile =>
  typeof value === 'object' && value !== null && /^wf_[^/]+\/[^/]+\/[^/]+$/u.test(String((value as WorkflowFile).file)) && typeof (value as WorkflowFile).name === 'string'

/** The files a step was given: a file itself, a list of them, or data with `files`. */
export function filesIn(value: unknown): WorkflowFile[] {
  if (isWorkflowFile(value)) return [value]
  if (Array.isArray(value)) return value.filter(isWorkflowFile)
  return typeof value === 'object' && value !== null && Array.isArray((value as { files?: unknown }).files) ? (value as { files: unknown[] }).files.filter(isWorkflowFile) : []
}

export class WorkflowFiles {
  constructor(private readonly deps: WorkflowFilesDeps) {}

  get maxBytes(): number {
    return this.deps.limits.maxFileBytes
  }

  /** @throws UploadRejection when the type is not one a chat takes either. */
  async keep(workflowId: string, file: { name: string; media_type?: string | undefined; data: Buffer }): Promise<WorkflowFile> {
    const name = sanitizeFileName(file.name) ?? 'file'
    const media = classifyUpload({ head: file.data.subarray(0, SNIFF_BYTES), name, declaredType: file.media_type, allowed: this.deps.limits.allowedMediaTypes })
    const path = `${randomUUID()}/${name}`
    await this.deps.kept().put(folder(workflowId), path, file.data)
    return { file: `${workflowId}/${path}`, name, media_type: media, bytes: file.data.byteLength }
  }

  /** Moves uploads into the workflow. */
  async take(owner: OwnerId, workflowId: string, ids: readonly string[]): Promise<WorkflowFile[]> {
    const { uploaded } = this.deps
    if (uploaded === undefined) throw new AgentsApiRequestError('File uploads are not enabled on this server (set uploads.dir)', 501, 'uploads_disabled')
    const taken: WorkflowFile[] = []
    for (const id of ids) taken.push(await this.keep(workflowId, await uploaded(owner, id)))
    return taken
  }

  /** The bytes behind a reference. A file of another owner's workflow does not exist here. */
  async read(owner: OwnerId, { file, name, media_type }: WorkflowFile): Promise<{ name: string; media_type: string; data: Buffer }> {
    const [workflowId = '', ...path] = file.split('/')
    const data = await this.deps.store().workflows.get(owner, workflowId) === undefined ? undefined : await this.deps.kept().get(folder(workflowId), path.join('/'))
    if (data === undefined) throw new Error(`the file ${name} is not there any more`)
    return { name, media_type: String(media_type ?? ''), data }
  }

  async forget(workflowId: string): Promise<void> {
    await this.deps.kept().remove(folder(workflowId))
  }
}

/** What a trigger hands on when it got files. */
export const runInput = (text: string, files: WorkflowFile[], fields: Record<string, string> = {}): string =>
  (files.length === 0 && Object.keys(fields).length === 0 ? text : JSON.stringify({ text, files, ...(Object.keys(fields).length === 0 ? {} : { fields }) }))
