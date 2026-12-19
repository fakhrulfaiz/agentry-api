/** `GET /agents/features`: which optional features this server runs. */

import type { ServerResponse } from 'node:http'
import type { Features } from '../features.ts'
import { json } from '../http.ts'

export class FeatureRoutes {
  constructor(private readonly features: Features) {}

  list(res: ServerResponse): void {
    json(res, 200, { object: 'agentry.features', data: this.features.list() })
  }
}
