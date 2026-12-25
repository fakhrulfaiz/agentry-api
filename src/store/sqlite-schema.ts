/**
 * The first-install SQLite schema (version 1). The build copies `src/store/sqlite/schema.sql` to
 * `lib/sqlite/schema.sql`, which sits beside the bundled `lib/index.js` the way `sqlite/` sits beside this file.
 */

import { readFileSync } from 'node:fs'

/** @returns the text of `schema.sql`. */
export function loadSqliteSchema(): string {
  return readFileSync(new URL('./sqlite/schema.sql', import.meta.url), 'utf8')
}
