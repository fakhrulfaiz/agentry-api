/** Wire and stored shapes of workflows (spec 2026-12-14-workflows-design §5-6). Timestamps are epoch seconds. */

import type { PublishedSnapshot } from './live.ts'

export type WorkflowNodeKind = 'trigger' | 'prompt' | 'agent' | 'llm' | 'code' | 'http' | 'set' | 'app' | 'addon' | 'tool' | 'condition' | 'switch' | 'wait' | 'approval' | 'output' | 'text' | 'note' | 'shape'
export type WorkflowTriggerType = 'manual' | 'schedule' | 'webhook' | 'message' | 'workflow'
export type WorkflowOutputTarget = 'notify'

export type WorkflowSchedule =
  | { kind: 'every'; minutes: number }
  | { kind: 'at'; at: number }
  | { kind: 'daily'; hour: number; minute: number; tz?: string }

export interface WorkflowNode {
  id: string
  kind: WorkflowNodeKind
  at: { x: number; y: number }
  size?: { width?: number; height?: number; font?: number }
  locked?: boolean
  fields: Record<string, string | number | boolean>
  /** Trigger nodes only. */
  schedule?: WorkflowSchedule
}

export interface WorkflowEdge {
  id: string
  from: string
  to: string
  type: 'text'
  /** `yes`/`no` of a condition, a case of a switch or `else`, or `error` for a step that failed. */
  branch?: string
}

export interface WorkflowStroke {
  id: string
  brush: string
  color: string
  width: number
  points: Array<{ x: number; y: number }>
}

export interface WorkflowGraph {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  strokes?: WorkflowStroke[]
}

export interface Workflow {
  id: string
  title: string
  graph: WorkflowGraph
  /** +1 per save; the optimistic concurrency token. */
  revision: number
  paused?: true
  /** What triggers run: a snapshot taken by Publish, `null` for a draft, absent for a workflow made before publishing (live as saved). */
  published?: PublishedSnapshot | null
  format: number
  created_at: number
  updated_at: number
  /** Stored only: when each scheduled trigger started counting. */
  armed?: Record<string, { at: number; spec: string }>
  /** Stored only: the secret of each webhook trigger's address. */
  hooks?: Record<string, string>
}

export type WorkflowVersionKind = 'auto' | 'manual' | 'restore' | 'run'

export interface WorkflowVersionRecord {
  id: string
  workflow_id: string
  revision: number
  kind: WorkflowVersionKind
  graph: WorkflowGraph
  created_at: number
}

export type WorkflowRunStatus = 'running' | 'approval' | 'stopping' | 'done' | 'failed' | 'stopped'
export type WorkflowStepStatus = 'running' | 'approval' | 'done' | 'failed' | 'stopped' | 'skipped'
export type WorkflowRunSource = 'manual' | 'schedule' | 'webhook' | 'message' | 'workflow'

/** Statuses of a run that still has something to do. */
export const ACTIVE_RUN_STATUSES: readonly WorkflowRunStatus[] = ['running', 'approval', 'stopping']

export interface WorkflowRun {
  id: string
  workflow_id: string
  /** 1-based, per workflow. */
  number: number
  trigger_node_id: string | null
  source: WorkflowRunSource
  status: WorkflowRunStatus
  error: string | null
  started_at: number
  ended_at: number | null
}

/** A run as stored: the wire record plus what the runner needs to walk it. */
export interface WorkflowRunRecord extends WorkflowRun {
  /** Snapshot taken at start; a run never follows later edits. */
  graph: WorkflowGraph
  revision: number
  from_node_id: string | null
  input: string | null
  idempotency_key: string | null
}

export interface WorkflowStep {
  id: string
  workflow_id: string
  /** `null` for a solo step run. */
  run_id: string | null
  node_id: string
  attempt: number
  agent_id: string | null
  session_id: string | null
  status: WorkflowStepStatus
  output: string | null
  branch: string | null
  /** The branches taken (a decide step can take several); `branch` stays the first for old readers. */
  branches?: string[]
  error: string | null
  started_at: number | null
  ended_at: number | null
  /** The text the steps wired into it gave it. */
  input: string | null
}

export type WorkflowStepRecord = WorkflowStep
