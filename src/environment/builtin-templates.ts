/**
 * Templates every owner has without creating them: ready setups mostly on the isolated sandbox's standard
 * image (Debian, Python 3.11, Node 24, pnpm, git, pandas and the Office libraries), so each lists only what
 * that image lacks. "Web and browser" and "Desktop" are the exceptions: each names a separate image (the second adds a screen the browser runs on). "Coding agents" adds the Claude Code CLI for the Claude Code helper. They are served by
 * the API, not stored per owner: they cannot be edited or deleted, a change here reaches everyone, and they
 * work wherever a template id does (environments, `sandbox_create`).
 */
import type { EnvironmentTemplate } from '../environment-types.ts'
import { DEFAULT_CLAUDE_CODE_VERSION } from '../claude-code/host.ts'
import { BROWSER_SANDBOX_IMAGE, DESKTOP_SANDBOX_IMAGE } from './browser-image.ts'

const at = 1_795_000_000

const builtin = (key: string, name: string, config: EnvironmentTemplate['config']): EnvironmentTemplate => ({
  id: `tpl_builtin_${key}`,
  object: 'environment.template',
  name,
  provider: 'sandbox',
  config,
  created_at: at,
})

export const BUILTIN_TEMPLATES: readonly EnvironmentTemplate[] = [
  builtin('data_science', 'Data science', { packages: { python: ['matplotlib', 'seaborn', 'scipy', 'scikit-learn'], system: [], npm: [] } }),
  builtin('web_scraping', 'Web and scraping', { packages: { python: ['requests', 'beautifulsoup4', 'httpx'], system: [], npm: [] } }),
  builtin('web_browser', 'Web and browser', { image: BROWSER_SANDBOX_IMAGE }),
  // DISPLAY: commands the agent runs (not only the browser tool) draw on the desktop's screen. Google Chrome by default
  // (user's decision 2026-12-05); a desktop falls back to the bundled Chromium where the admin has not allowed Chrome.
  builtin('desktop', 'Desktop', { image: DESKTOP_SANDBOX_IMAGE, network: { access: 'enabled' }, env: { DISPLAY: ':99', AGENTRY_DESKTOP_BROWSER: 'chrome' } }),
  builtin('node_typescript', 'Node and TypeScript', { packages: { python: [], system: [], npm: ['typescript', 'tsx'] } }),
  builtin('coding_agents', 'Coding agents', { packages: { python: [], system: [], npm: [`@anthropic-ai/claude-code@${DEFAULT_CLAUDE_CODE_VERSION}`] } }),
  builtin('offline', 'Offline', { network: { access: 'disabled' } }),
]

export const isBuiltinTemplateId = (id: string): boolean => id.startsWith('tpl_builtin_')

/** The built-in template `id`, or undefined. */
export const builtinTemplate = (id: string): EnvironmentTemplate | undefined => BUILTIN_TEMPLATES.find((t) => t.id === id)
