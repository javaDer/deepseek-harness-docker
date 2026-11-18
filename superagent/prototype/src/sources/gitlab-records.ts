/** Durable GitLab records of a ticket kept in KV: its external references and evidence, the approval of its delivery, and an audit trail. */
import type { Ticket, Trigger } from '../core/index.ts'
import { family } from '../kv.ts'

/** A command's verifiable result: what ran, where, how it ended, and the tail of its output. */
export interface Evidence {
  phase: 'red' | 'green'
  command: string
  exitCode: number | null
  /** `functional` is a real code or test failure; any other kind never counts as RED, and GREEN needs `passed`. */
  kind: 'passed' | 'functional' | 'environment' | 'toolchain' | 'test_data' | 'credential' | 'timeout'
  counts: { passed: number; failed: number; skipped: number }
  sha: string
  toolchain: string
  versions: string
  log: string
  at: string
}
/** Everything the ticket links to outside the Engine: the pipeline that started it, its fix branch and MR, and its evidence. */
export interface GitlabTicket {
  projectId: string
  sourceEventId: string
  pipelineId: string
  jobIds: string[]
  sha: string
  ref: string
  groupId?: string
  branch?: string
  commit?: string
  mrIid?: string
  mrUrl?: string
  red?: Evidence
  green?: Evidence
  /** GREEN attempts so far, bounded by `MAX_FIX_ATTEMPTS`. */
  attempts: number
  /** An external write that started and has not been confirmed, reconciled against GitLab before any retry. */
  operation?: { kind: 'create_mr'; branch: string; commit: string; at: string }
}
export interface Approval {
  ticketId: string
  projectId: string
  operation: 'deliver'
  /** The commit the approval covers; any other HEAD makes it stale. */
  sha: string
  status: 'pending' | 'approved' | 'rejected'
  requestedAt: string
  expiresAt: string
  by?: string
  at?: string
}
export interface AuditEvent { at: string; actor: string; action: string; ticketId?: string; projectId?: string; outcome: string; detail?: string }

export const MAX_FIX_ATTEMPTS = 3
export const MAX_TICKET_MS = 4 * 60 * 60_000
export const APPROVAL_MS = 24 * 60 * 60_000

export const GITLAB_KV = {
  ticket: family<GitlabTicket>('gitlab-ticket:'),
  approval: family<Approval>('gitlab-approval:'),
  audit: family<AuditEvent, [at: string, id: string]>('gitlab-audit:'),
}

type State = { get<V>(key: string): V | undefined; set<V>(key: string, value: V | undefined): void }

/** The ticket's GitLab record, created from its origin Trigger on first use; undefined for a ticket that did not start on GitLab. */
export function gitlabTicket(state: State, ticket: Pick<Ticket, 'id' | 'origin'>, origin: Trigger | undefined): GitlabTicket | undefined {
  const stored = state.get<GitlabTicket>(GITLAB_KV.ticket(ticket.id))
  if (stored) return stored
  if (origin?.source !== 'gitlab' || typeof origin.meta.projectId !== 'string') return undefined
  const meta = origin.meta, text = (value: unknown) => typeof value === 'string' ? value : ''
  const record: GitlabTicket = { projectId: meta.projectId as string, sourceEventId: text(meta.eventId), pipelineId: text(meta.pipelineId),
    jobIds: Array.isArray(meta.jobIds) ? meta.jobIds.map(String) : [], sha: text(meta.sha), ref: text(meta.ref), attempts: 0,
    ...typeof meta.groupId === 'string' ? { groupId: meta.groupId } : {} }
  state.set(GITLAB_KV.ticket(ticket.id), record)
  return record
}

export function audit(state: State, event: Omit<AuditEvent, 'at'>): void {
  const at = new Date().toISOString()
  state.set(GITLAB_KV.audit(at, Math.random().toString(36).slice(2, 10)), { at, ...event })
}

/** Requests approval of delivering `sha`, keeping a pending or approved request for the same commit. */
export function requestApproval(state: State, ticketId: string, projectId: string, sha: string, now = Date.now()): Approval {
  const current = state.get<Approval>(GITLAB_KV.approval(ticketId))
  if (current && current.sha === sha && current.status !== 'rejected' && Date.parse(current.expiresAt) > now) return current
  const approval: Approval = { ticketId, projectId, operation: 'deliver', sha, status: 'pending', requestedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + APPROVAL_MS).toISOString() }
  state.set(GITLAB_KV.approval(ticketId), approval)
  return approval
}

/** Whether the ticket's delivery of `sha` is approved now: an approval of another commit, an expired or a rejected one does not hold. */
export function approvalState(state: State, ticketId: string, sha: string, now = Date.now()): 'approved' | 'pending' | 'rejected' | 'stale' | 'expired' | 'missing' {
  const approval = state.get<Approval>(GITLAB_KV.approval(ticketId))
  if (!approval) return 'missing'
  if (approval.sha !== sha) return 'stale'
  if (Date.parse(approval.expiresAt) <= now) return 'expired'
  return approval.status
}

/** Records a person's decision on the pending approval; only a pending, unexpired request can be decided. */
export function decideApproval(state: State, ticketId: string, by: string, status: 'approved' | 'rejected', now = Date.now()): Approval {
  const approval = state.get<Approval>(GITLAB_KV.approval(ticketId))
  if (!approval || approval.status !== 'pending') throw new Error('没有待审批的请求')
  if (Date.parse(approval.expiresAt) <= now) throw new Error('审批请求已过期')
  const decided: Approval = { ...approval, status, by, at: new Date(now).toISOString(), expiresAt: new Date(now + APPROVAL_MS).toISOString() }
  state.set(GITLAB_KV.approval(ticketId), decided)
  return decided
}
