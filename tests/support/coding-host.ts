import type { CodingHost } from '../../src/coding/host.ts'
import { RunBudget } from '../../src/coding/budget.ts'
import { OpenDelegations } from '../../src/delegation/open.ts'

/** A host with the parts these tests do not care about filled in. */
export const hostWith = (over: Partial<CodingHost>): CodingHost => ({
  timeoutMs: 60_000,
  credential: async () => undefined,
  saveCredential: async () => undefined,
  record: async () => undefined,
  rootSession: id => id,
  tools: ['claude-code'],
  signedIn: async () => ['claude-code'],
  findRun: async () => undefined,
  preferred: async () => undefined,
  defaultModel: async () => undefined,
  gitIdentity: async () => undefined,
  desktop: async () => false,
  skills: async () => [],
  callerAgents: new Map(),
  open: new OpenDelegations(),
  chats: new Map(),
  budget: new RunBudget(),
  revision: async () => 'r1',
  mounted: new Map(),
  ...over,
})
