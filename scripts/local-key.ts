/**
 * Make (or read) the local edition's sign-in key and print `KEY=` and `HASH=` lines for the launcher.
 *
 * Usage: node scripts/local-key.ts <data-dir>
 */

import { ensureLocalKey } from '../src/local/bootstrap.ts'

const dir = process.argv[2]
if (dir === undefined || dir === '') {
  process.stderr.write('Usage: node scripts/local-key.ts <data-dir>\n')
  process.exit(2)
}
const { key, hash } = ensureLocalKey(dir)
process.stdout.write(`KEY=${key}\nHASH=${hash}\n`)
