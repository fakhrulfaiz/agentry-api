import type { Context } from '@deepseek-ai/cordis'

export const name = 'self-learning'

export interface SelfLearningConfig {
  enabled?: boolean
  profileId?: string
  memoryDir?: string
  model?: string
  cadence?: {
    turns?: number
    toolIterations?: number
  }
  limits?: {
    maxCharsPerMemory?: number
    maxUserChars?: number
    maxReviewInputChars?: number
    maxReviewCallsPerHour?: number
  }
}

export interface SelfLearningService {
  isEnabled(): boolean
}

class SelfLearning implements SelfLearningService {
  constructor(private readonly enabled: boolean) {}

  isEnabled(): boolean {
    return this.enabled
  }
}

export function apply(ctx: Context, config: SelfLearningConfig = {}): () => void {
  const enabled = config.enabled === true
  const service: SelfLearningService = new SelfLearning(enabled)
  return ctx.provide('selfLearning', service)
}

const plugin: typeof apply & { name: string; apply: typeof apply } = Object.assign(apply, { apply })
Object.defineProperty(plugin, 'name', { value: name, configurable: true })
export default plugin
