/**
 * The whole of a file a person opened as a spreadsheet, when it has more rows than a sheet holds: kept as CSV beside the
 * chat's other files, for `run_python` to read. The sheet itself shows only the first rows.
 */
import type { KeptFiles } from './kept-files.ts'

export interface SheetData {
  /** The file's name as the person had it. */
  name: string
  /** Data rows, without the header. */
  rows: number
}

export interface SheetDataStore {
  info(sessionId: string, appId: string): Promise<SheetData | undefined>
  csv(sessionId: string, appId: string): Promise<Uint8Array | undefined>
  put(sessionId: string, appId: string, info: SheetData, csv: Uint8Array): Promise<void>
}

const at = (appId: string, extension: string) => `.agentry-sheet-data/${appId}.${extension}`

export function sheetDataOf(files: KeptFiles): SheetDataStore {
  return {
    async info(sessionId, appId) {
      const bytes = await files.get(sessionId, at(appId, 'json'))
      return bytes === undefined ? undefined : JSON.parse(bytes.toString('utf8')) as SheetData
    },
    csv: (sessionId, appId) => files.get(sessionId, at(appId, 'csv')),
    async put(sessionId, appId, info, csv) {
      await files.put(sessionId, at(appId, 'csv'), csv)
      await files.put(sessionId, at(appId, 'json'), new TextEncoder().encode(JSON.stringify(info)))
    },
  }
}
