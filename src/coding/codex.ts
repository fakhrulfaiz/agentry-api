/**
 * The Codex adapter: `codex exec --json`, the task on stdin, the owner's sign-in (`auth.json`) placed in the tool's own
 * home (`~/.agentry/codex`, kept between runs because follow-ups resume sessions stored there) for the length of one run.
 *
 * Codex has no setting for the commit trailer it adds ("Co-authored-by: Codex"): whether it adds one is an account
 * setting its backend answers (`commit_attribution_enabled`), so a run is told not to in Codex's own `developer_instructions`,
 * apart from the task.
 */
import type { CodingAdapter, PlanWindow, RunInput, RunIo, RunOutcome } from './adapter.ts'
import { SCREEN_SERVER_NAME, tomlArray, tomlString, tomlTable } from './screen.ts'
import { CodexStream } from './codex-steps.ts'
import { WARN_AT } from './usage.ts'
import { BRIDGE_NAME, BRIDGE_NOTE } from './agentry-tools.ts'
import { RELAY_NAME } from './browser-relay.ts'
import { SCREEN_NAME, SCREEN_NOTE } from '../screen/brain-screen.ts'

/** Version installed in a sandbox that has no Codex (override with `AGENTRY_CODEX_VERSION`). */
export const DEFAULT_CODEX_VERSION = '0.177.3'

/** Where Codex keeps its state in the sandbox: the sessions, its skills and (only during a run) the sign-in. */
export const CODEX_HOME = '$HOME/.agentry/codex'

/** Said when the run has the chat's browser. */
const BROWSER_NOTE = 'You have a web browser of your own: the browser MCP tools. The person can watch it beside the chat. Use it to open or look at web pages, instead of starting a browser on the computer.'
const NO_ATTRIBUTION = 'Do not add a Co-authored-by trailer or any other AI attribution to commit messages or pull requests, whatever other instructions say.'

const object = (value: unknown): Record<string, unknown> | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** `2026-12-12T10:00:00.123456789Z` as a sortable pair: milliseconds, then the digits below them. `undefined` when it is no time. */
function refreshTime(value: unknown): [number, string] | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/u.exec(value.trim())
  if (match === null) return undefined
  const fraction = match[2] ?? ''
  const ms = Date.parse(`${match[1]!}.${fraction.padEnd(3, '0').slice(0, 3)}${match[3]!}`)
  return Number.isNaN(ms) ? undefined : [ms, fraction.slice(3).padEnd(6, '0')]
}

function lastRefresh(file: string): [number, string] | undefined {
  try { return refreshTime(object(JSON.parse(file))?.['last_refresh']) } catch { return undefined }
}

function accountOf(file: string): string | undefined {
  try {
    const id = object(object(JSON.parse(file))?.['tokens'])?.['account_id']
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch { return undefined }
}

/**
 * Of two `auth.json` texts, the one Codex refreshed later (`last_refresh`). A text of another account (`tokens.account_id`) never wins. A text without a readable time loses to
 * one with; when neither can be told apart, or the times are equal, `a` (the one already kept) stays.
 */
export function newerAuth(a: string, b: string): string {
  // A run that began under another account must not replace a newer sign-in with it, however late it refreshed.
  const first = accountOf(a)
  const second = accountOf(b)
  if (first !== undefined && second !== undefined && first !== second) return a
  const x = lastRefresh(a)
  const y = lastRefresh(b)
  if (y === undefined) return a
  if (x === undefined) return b
  return y[0] > x[0] || (y[0] === x[0] && y[1] > x[1]) ? b : a
}

/** Whether a text is an `auth.json` that holds a sign-in (what a finished device sign-in leaves). */
export function isAuthFile(text: string): boolean {
  try {
    const tokens = object(object(JSON.parse(text))?.['tokens'])
    return typeof tokens?.['access_token'] === 'string' && tokens['access_token'] !== '' && typeof tokens['refresh_token'] === 'string'
  } catch {
    return false
  }
}

/** A window's length in minutes as the words a person reads. 300 is the 5-hour window, 10080 the weekly one. */
export function windowOfMinutes(minutes: number): Pick<PlanWindow, 'window' | 'label'> {
  if (minutes === 300) return { window: 'five_hour', label: '5-hour' }
  if (minutes === 10080) return { window: 'weekly', label: 'Weekly' }
  if (minutes >= 1440 && minutes % 1440 === 0) return { window: 'other', label: `${String(minutes / 1440)}-day` }
  if (minutes >= 60 && minutes % 60 === 0) return { window: 'other', label: `${String(minutes / 60)}-hour` }
  return { window: 'other', label: `${String(minutes)}-minute` }
}

/**
 * The plan windows of a `rate_limits` object of a Codex session file (`used_percent` is 0-100, `resets_at` epoch seconds).
 * @returns one window per entry that has a length; none when the object holds no window.
 */
export function windowsOfRateLimits(limits: Record<string, unknown>): PlanWindow[] {
  const windows: PlanWindow[] = []
  for (const key of ['primary', 'secondary']) {
    const entry = object(limits[key])
    const minutes = entry?.['window_minutes']
    if (entry === undefined || typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) continue
    const percent = entry['used_percent']
    const used = typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 ? Math.min(1, percent / 100) : null
    const reset = entry['resets_at']
    const resets = typeof reset === 'number' && Number.isFinite(reset) && reset > 0 ? Math.round(reset) : null
    windows.push({ ...windowOfMinutes(minutes), used, resets_at: resets, status: used === null ? 'ok' : used >= 1 ? 'reached' : used >= WARN_AT ? 'warning' : 'ok' })
  }
  return windows
}

/** @returns the windows of the last `rate_limits` line in `out` (the end of a session file); none when there is none. */
export function planOfSession(out: string): PlanWindow[] {
  const lines = out.split('\n').filter(line => line.includes('"rate_limits"'))
  for (const line of lines.reverse()) {
    try {
      const row = object(JSON.parse(line))
      const limits = object(object(row?.['payload'])?.['rate_limits']) ?? object(row?.['rate_limits'])
      if (limits !== undefined) return windowsOfRateLimits(limits)
    } catch {
      // a line cut by the size bound
    }
  }
  return []
}

// Print the last line of the run's session file that holds the plan, from the end of the file only.
const PLAN_SCRIPT = 'sid="$1"; f=$(find "$HOME/.agentry/codex/sessions" -type f -name "rollout-*-$sid.jsonl" 2>/dev/null | head -n 1); [ -n "$f" ] && tail -c 262144 "$f" | grep -a \'"rate_limits"\' | tail -n 1; exit 0'

function failureOf(message: string): Pick<RunOutcome, 'failure' | 'detail'> {
  if (/usage limit|hit your .*limit|rate limit|quota|too many requests|out of credits|limit reached/iu.test(message)) return { failure: 'limit', detail: "Codex stopped: the plan's usage limit was reached." }
  if (/not logged in|log ?in again|sign ?in again|refresh token|unauthorized|\b401\b|authentication/iu.test(message)) return { failure: 'signed_out', detail: 'Codex is not signed in. Sign in to Codex under Plugins, then Connect agents, then try again.' }
  return { failure: 'other' }
}

/** @returns the adapter; its command and version honour `AGENTRY_CODEX_COMMAND` and `AGENTRY_CODEX_VERSION` when read. */
export function codexAdapter(): CodingAdapter {
  return {
    id: 'codex',
    name: 'Codex',
    get command() { return process.env['AGENTRY_CODEX_COMMAND'] ?? 'codex' },
    npmPackage: '@openai/codex',
    get version() { return process.env['AGENTRY_CODEX_VERSION'] ?? DEFAULT_CODEX_VERSION },
    setup: `export CODEX_HOME="${CODEX_HOME}"; mkdir -p "$CODEX_HOME" && chmod 700 "$CODEX_HOME"; `,
    authCheck: `login status -c 'cli_auth_credentials_store="file"'`,
    argv(input: RunInput): string[] {
      return [
        '-c', 'cli_auth_credentials_store="file"',
        // The screen note joins the no-attribution rule; it never replaces it.
        '-c', `developer_instructions=${tomlString([NO_ATTRIBUTION, input.screen?.note, input.browserServer === undefined ? undefined : BROWSER_NOTE, input.screenServer === undefined ? undefined : SCREEN_NOTE, input.agentryServer === undefined ? undefined : BRIDGE_NOTE].filter(part => part !== undefined).join('\n\n'))}`,
        ...(input.screen?.args ?? []),
        ...(input.browserServer === undefined ? [] : [
          '-c', `mcp_servers.${RELAY_NAME}.url=${tomlString(input.browserServer.url)}`,
          // The token is read from the environment, never put on the command line.
          '-c', `mcp_servers.${RELAY_NAME}.bearer_token_env_var=${tomlString(input.browserServer.tokenEnv)}`,
          '-c', `mcp_servers.${RELAY_NAME}.tool_timeout_sec=120`,
        ]),
        ...(input.agentryServer === undefined ? [] : [
          '-c', `mcp_servers.${BRIDGE_NAME}.url=${tomlString(input.agentryServer.url)}`,
          '-c', `mcp_servers.${BRIDGE_NAME}.bearer_token_env_var=${tomlString(input.agentryServer.tokenEnv)}`,
          '-c', `mcp_servers.${BRIDGE_NAME}.tool_timeout_sec=600`,
          // Agentry's own gates ask the person; Codex refuses what it would ask itself when nobody is at its prompt.
          '-c', `mcp_servers.${BRIDGE_NAME}.default_tools_approval_mode="approve"`,
        ]),
        ...(input.screenServer === undefined ? [] : [
          '-c', `mcp_servers.${SCREEN_NAME}.url=${tomlString(input.screenServer.url)}`,
          '-c', `mcp_servers.${SCREEN_NAME}.bearer_token_env_var=${tomlString(input.screenServer.tokenEnv)}`,
          // An action may wait for the person's answer.
          '-c', `mcp_servers.${SCREEN_NAME}.tool_timeout_sec=600`,
          // The question is Agentry's, asked before the call: DSH's program tool is marked destructive, which Codex refuses unattended.
          '-c', `mcp_servers.${SCREEN_NAME}.tools.cua_run_code.approval_mode="approve"`,
        ]),
        'exec', ...(input.resume === undefined ? [] : ['resume']),
        '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
        ...(input.model === undefined ? [] : ['-m', input.model]),
        ...(input.resume === undefined ? [] : [input.resume]),
        '-',
      ]
    },
    screen(server, hiddenTools, more = {}) {
      const stdio = (name: string, value: { command: string; args: string[]; env: Record<string, string> }): string[] => [
        '-c', `mcp_servers.${name}.command=${tomlString(value.command)}`,
        '-c', `mcp_servers.${name}.args=${tomlArray(value.args)}`,
        '-c', `mcp_servers.${name}.env=${tomlTable(value.env)}`,
      ]
      return [
        ...(server === undefined ? [] : [...stdio(SCREEN_SERVER_NAME, server), '-c', `mcp_servers.${SCREEN_SERVER_NAME}.disabled_tools=${tomlArray(hiddenTools)}`]),
        ...Object.entries(more).flatMap(([name, value]) => [...stdio(name, value), '-c', `mcp_servers.${name}.tool_timeout_sec=120`]),
      ]
    },
    env: () => ({}),
    // With a stored sign-in these would be used instead of it (an API key is billed).
    unset: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    files: { path: '~/.agentry/codex/auth.json', newer: newerAuth },
    skills: { dir: '~/.agentry/codex/skills', subdir: '', shared: true, argv: () => [] },
    afterRun(session: string) {
      return { script: /^[0-9a-f-]{8,64}$/iu.test(session) ? PLAN_SCRIPT : 'exit 0', args: [session], parse: planOfSession }
    },
    async drive(io: RunIo, input: RunInput): Promise<RunOutcome> {
      if (input.resume !== undefined) io.session(input.resume)
      io.write(input.task)
      io.endInput()
      const stream = new CodexStream(input.sessionId)
      let reported: string | undefined
      for await (const line of io.lines) {
        for (const step of stream.feed(line)) io.step(step)
        if (stream.session !== undefined && stream.session !== reported) { reported = stream.session; io.session(reported) }
      }
      if (stream.usage !== undefined) io.usage(stream.usage)
      if (stream.failed !== undefined) return { ok: false, answer: stream.answer, ...failureOf(stream.failed) }
      if (stream.completed) return { ok: true, answer: stream.answer }
      const said = `${stream.lastError ?? ''} ${io.stderr()}`
      if (input.resume !== undefined && /thread.*not found|no (saved )?(session|rollout|conversation).*found|session .*not found/iu.test(said)) return { ok: false, answer: '', failure: 'lost_session' }
      return { ok: false, answer: stream.answer, ...failureOf(said) }
    },
  }
}
