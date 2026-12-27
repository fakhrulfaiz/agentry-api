/** Settings for running the service: auto-delete per owner, and the server's logs, tracing and metrics. */

export interface OpsSetting<T = Record<string, unknown>> {
  body: T
  /** Sealed secret that belongs to the setting (tracing headers), or null. */
  sealed: string | null
}

/** The `ops_settings` table. Keys: `auto-delete:<owner>`, `logs`, `tracing`, `metrics`, `own-display`, `person:<owner>`. */
export interface OpsSettingsStore {
  get(key: string): Promise<OpsSetting | undefined>
  put(key: string, setting: OpsSetting): Promise<void>
  /** Every setting whose key starts with `prefix`. */
  list(prefix: string): Promise<Array<OpsSetting & { key: string }>>
}

/** A chat as the auto-delete sees it. */
export interface UnusedSession {
  id: string
  metadata: Record<string, string>
}
