/** The opt-in sandbox image with Playwright MCP and Chromium, for agents with "Web browser" turned on. */
export const BROWSER_SANDBOX_IMAGE = 'ghcr.io/fakhrulfaiz/agentry-sandbox-browser:1'

/** The sandbox image with a screen (Xvfb on `:99`), a window manager and Chromium, for the built-in "Desktop" template. */
export const DESKTOP_SANDBOX_IMAGE = 'ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1'

/** The display the desktop image's browser opens on. */
export const DESKTOP_DISPLAY = ':99'

/** Where the Desktop image keeps its MCP server (`desktop-mcp`). */
export const DESKTOP_MCP_PATH = '/usr/local/lib/agentry/desktop-mcp.mjs'

/** MCP server label of the desktop tools; tools are `mcp__desktop__screenshot` and so on. */
export const DESKTOP_SERVER_LABEL = 'desktop'

/** The DevTools port of the desktop's persistent Chromium (sandbox loopback). */
export const DESKTOP_BROWSER_CDP_PORT = 9222

/** Whether an environment runs the Desktop image (from the built-in Desktop template, or its image by hand). */
export function isDesktopEnvironment(record: { template_id?: string | undefined; provider_metadata: Record<string, string> }): boolean {
  return record.template_id === 'tpl_builtin_desktop' || record.provider_metadata['image'] === DESKTOP_SANDBOX_IMAGE
}
