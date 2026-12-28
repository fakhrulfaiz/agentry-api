import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { browserProfileDir, createHostBrowserProvider, NO_BROWSER_MESSAGE } from '../src/browser/host-browser.ts'
import { NoBrowserError } from '../src/browser/provider.ts'
import { browserGuidanceText } from '../src/mount-browser.ts'
import { SessionSetup } from '../src/gateway/session-setup.ts'

const mountMcpTools = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../src/mount-mcp-tools.ts', async (original) => ({ ...(await original<typeof import('../src/mount-mcp-tools.ts')>()), mountMcpTools }))

const DATA = '/home/u/.config/Agentry'
const CHROME = '/usr/bin/google-chrome'
const deps = (over: Partial<Parameters<typeof createHostBrowserProvider>[0]> = {}) => ({
  platform: 'linux' as const, dataDir: DATA, exists: (p: string) => p === CHROME,
  env: { PATH: '/usr/bin', AGENTRY_HOST_PATH: '/usr/bin', AGENTRY_HOST_HOME: '/home/u', AGENTRY_SECRETS_KEY: 'sealed', DEEPSEEK_API_KEY: 'sk-x', DSH_HOME: '/dsh', AGENTRY_LOCAL_KEY_HASH: 'h' } as Record<string, string>,
  playwrightMcp: () => ['/usr/bin/node', '/app/playwright-mcp/cli.js'],
  ...over,
})

describe('host browser provider', () => {
  it('uses the desktop app\'s own browser when it offers one, with no browser installed', async () => {
    const provider = createHostBrowserProvider(deps({ exists: () => false, playwrightMcp: () => undefined, env: { AGENTRY_BROWSER_URL: 'http://127.0.0.1:5000/mcp', AGENTRY_BROWSER_TOKEN: 'tok' } }))
    const started = await provider.start({ owner: 'local', botOrChatId: 'bot_wren', chatId: 'sess_1', folder: '/home/u/wörk', profileDir: browserProfileDir(DATA, 'bot_wren') })
    expect(started.mcp.transport).toEqual({ type: 'http', server_url: 'http://127.0.0.1:5000/mcp/bot_wren/sess_1', headers: { authorization: 'Bearer tok', 'x-agentry-folder': '/home/u/wörk'.split('/').map(encodeURIComponent).join('%2F') } })
  })

  it('uses a per-bot profile folder inside the data folder and never the user\'s profile', async () => {
    const provider = createHostBrowserProvider(deps())
    const profile = browserProfileDir(DATA, 'bot_wren')
    expect(profile).toBe(join(DATA, 'browser', 'bot_wren'))
    const started = await provider.start({ owner: 'local', botOrChatId: 'bot_wren', profileDir: profile })
    const transport = started.mcp.transport as { command: string; args: string[]; env: Record<string, string> }
    expect(transport.args).toContain('--user-data-dir')
    expect(transport.args[transport.args.indexOf('--user-data-dir') + 1]).toBe(profile)
    expect(transport.args[transport.args.indexOf('--executable-path') + 1]).toBe(CHROME)
    expect(transport.args).toContain('--headless')
    expect(started.mcp.server_label).toBe('browser')
    // A profile that is the person's own browser data, another bot's parent, or the data folder itself is refused.
    for (const bad of ['/home/u/.config/google-chrome', '/home/u/.config/Agentry', join(DATA, 'browser'), join(DATA, 'browser', '..', 'data')]) {
      await expect(provider.start({ owner: 'local', botOrChatId: 'x', profileDir: bad })).rejects.toBeInstanceOf(NoBrowserError)
    }
    expect(() => browserProfileDir(DATA, '../x')).toThrow(/valid directory name/u)
  })

  it('starts the browser with a scrubbed environment: no Agentry, DSH or key variables', async () => {
    const started = await createHostBrowserProvider(deps()).start({ owner: 'local', botOrChatId: 'c1', profileDir: browserProfileDir(DATA, 'c1') })
    const env = (started.mcp.transport as { env: Record<string, string> }).env
    expect(Object.keys(env).filter(name => /AGENTRY|DSH|KEY|TOKEN|SECRET/iu.test(name))).toEqual([])
    expect(env['PATH']).toBe('/usr/bin')
    expect(env['HOME']).toBe('/home/u')
  })

  it('answers "no browser available" when none is installed, and says so when the tool is missing', async () => {
    await expect(createHostBrowserProvider(deps({ exists: () => false })).start({ owner: 'local', botOrChatId: 'c1', profileDir: browserProfileDir(DATA, 'c1') })).rejects.toThrow(NO_BROWSER_MESSAGE)
    expect(NO_BROWSER_MESSAGE).toMatch(/^no browser available/u)
    await expect(createHostBrowserProvider(deps({ playwrightMcp: () => undefined })).start({ owner: 'local', botOrChatId: 'c1', profileDir: browserProfileDir(DATA, 'c1') })).rejects.toThrow(/not installed/u)
  })
})

/** The chat-side mount: a fake `this` with only what the method reads. */
function setup(provider: object | undefined, browserDefault: 'auto' | 'on' | 'off' = 'auto') {
  const sections: Array<{ text(input: { scope: unknown }): string }> = []
  const ctx = {
    get: (name: string) => (name === 'systemPrompt' ? {} : undefined),
    systemPrompt: { section: (section: { text(input: { scope: unknown }): string }) => sections.push(section), getSectionOrder: () => 1 },
    // The probe tool exists once Playwright MCP was mounted.
    tools: { get: () => (mountMcpTools.mock.calls.length > 0 ? {} : undefined) },
  }
  const self = { host: { browserDefault, sandboxes: { get: () => provider }, ctx: { logger: { warn: vi.fn() } } } }
  const mount = (agent: object) => (SessionSetup.prototype as unknown as { mountHostBrowser(c: unknown, a: unknown, chat: unknown): Promise<void> }).mountHostBrowser.call(self, ctx, agent, { owner: 'local', environmentId: 'env_this_computer', workspace: '/home/u/proj', key: 'bot_wren' })
  return { mount, sections, self, ctx }
}

describe('mounting the host browser in a chat', () => {
  it('mounts Playwright MCP for the chat, and the chat continues without tools when no browser is installed', async () => {
    mountMcpTools.mockClear()
    const real = createHostBrowserProvider(deps())
    const withBrowser = setup({ browser: real, profilesDir: DATA })
    await withBrowser.mount({ browser: true })
    expect(mountMcpTools).toHaveBeenCalledTimes(1)
    expect(withBrowser.sections[0]!.text({ scope: {} })).toMatch(/headless browser on the user's computer/u)

    mountMcpTools.mockClear()
    const none = setup({ browser: createHostBrowserProvider(deps({ exists: () => false })), profilesDir: DATA })
    await expect(none.mount({ browser: true })).resolves.toBeUndefined()
    expect(mountMcpTools).not.toHaveBeenCalled()
    expect(none.sections[0]!.text({ scope: {} })).toMatch(/no browser available/u)
  })

  it('a bot with the browser switch off gets no browser tool', async () => {
    mountMcpTools.mockClear()
    const start = vi.fn()
    const { mount, sections } = setup({ browser: { start }, profilesDir: DATA })
    await mount({ browser: false })
    expect(start).not.toHaveBeenCalled()
    expect(mountMcpTools).not.toHaveBeenCalled()
    expect(sections).toHaveLength(0)
  })

  it('the server edition still answers the chat with no sandbox as before', () => {
    expect(browserGuidanceText('local', false)).toMatch(/runs only in sandbox chats/u)
    expect(browserGuidanceText('sandbox', false)).toMatch(/could not start in this sandbox/u)
    expect(browserGuidanceText('absent', false)).toMatch(/has no web browser/u)
  })
})
