/** Files of this package that something else reads by path. Here, one folder deep, because the built files are too. */
import { fileURLToPath } from 'node:url'

/** The patch over DSH's `cua-mcp` profile that keeps the real mouse and keyboard from an agent used as a brain. */
export const CUA_MCP_PATCH = fileURLToPath(new URL('../profiles/cua-mcp.patch.yml', import.meta.url))
