/**
 * The feature set the suite runs with. `pnpm test:no-bots` sets `AGENTRY_FEATURES_DISABLE=bots`; specs of the
 * bot areas use `describe.skipIf(!botsEnabled)` and gateways built through `testGatewayOptions` follow it.
 */
import { resolveFeatures } from '../../src/features.ts'

/** The features of this run, from `AGENTRY_FEATURES_DISABLE`. */
export const testFeatures = resolveFeatures({ env: process.env['AGENTRY_FEATURES_DISABLE'] })

/** Whether the `bots` feature is on in this run. */
export const botsEnabled: boolean = testFeatures.enabled('bots')
