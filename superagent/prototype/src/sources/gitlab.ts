/** GitLab webhook source and notification normalizer for the self-hosted wisgit instance. */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { key, type Trigger } from '../core/index.ts'
import { z } from 'zod'
import { sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
import { fullPipeline, inIssueScope, list, pipelineFacts, pipelineTrigger, type FailedJob } from './gitlab-pipeline.ts'
import { drain, stash } from './inbox.ts'

export const inject = ['orchestrator', 'webServer']
export const SOURCE = 'gitlab'
const DEFAULT_API_BASE_URL = 'https://wisgit.qihoo.net/api/v4'
const DEFAULT_EVENTS = ['merge_request:opened', 'merge_request:reopened', 'merge_request:merged', 'merge_request:closed',
  'merge_request:comment', 'issue:opened', 'issue:reopened', 'issue:closed', 'issue:comment', 'pipeline:failed'] as const
/** Keys retired from a project row. A stored configuration may still hold them, and the strict schema would refuse the whole Source over one. */
const RETIRED = ['repairable']
const withoutRetired = (value: unknown): unknown => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).filter(([name]) => !RETIRED.includes(name))) : value
const ProjectSchema = z.object({
  projectId: z.string().trim().regex(/^\d+$/),
  groups: z.string().trim().min(1),
  events: z.string().trim().default(''),
  secretEnv: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  /** `on` lets a failed full pipeline become a fix Trigger; everything else about the project stays notification-only. */
  autofix: z.enum(['on', 'off']).optional(),
  /** `on` hands every failed pipeline of the project to a Policy rule that summarizes it (an Issue, a message); it never changes code. */
  issueOnFailure: z.enum(['on', 'off']).optional(),
  /** Branches `issueOnFailure` covers, such as `master,uat`: a pipeline on one, or a merge request targeting one. Empty means all branches. */
  issueRefs: z.string().trim().optional(),
  /** Refs, trigger sources (default push,schedule,web) and stages that together identify the project's full pipeline. */
  fullRefs: z.string().trim().optional(),
  fullSources: z.string().trim().optional(),
  fullStages: z.string().trim().optional(),
  /** HTTP clone URL that a ticket workspace's origin must match, and the only URL a fix is pushed to. */
  repoUrl: z.string().trim().url().optional(),
  /** SSH clone URL the prepare command clones from with the deploy key; read-only access, never used to push. */
  sshUrl: z.string().trim().regex(/^ssh:\/\/[^\s]+$/).optional(),
  /** Project-scoped write token variable; the name must look like a credential so DSH strips it from every worker environment. */
  writeTokenEnv: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*(TOKEN|SECRET)[A-Za-z0-9_]*$/).optional(),
  /** `draft` opens Draft MRs, `approval` first waits for a TuiTui /approve of the exact commit, `off` never writes to GitLab. */
  delivery: z.enum(['off', 'approval', 'draft']).optional(),
  /** Host-run verification command (argv split on spaces) for RED and GREEN evidence, such as `mvn -B test`. */
  verify: z.string().trim().max(500).optional(),
  /** Toolchain profile the workspace and verification use: minimal, jdk8-maven, jdk21-maven, node24, go, python312. */
  toolchain: z.enum(['minimal', 'jdk8-maven', 'jdk21-maven', 'node24', 'go', 'python312']).optional(),
  /** TuiTui accounts that may /retry, /stop, /approve and /reject this project's tickets. */
  approvers: z.string().trim().optional(),
  /** Extra protected path globs beyond the built-in CI, migration, Nacos and production configuration set. */
  protected: z.string().trim().optional(),
}).strict()
export type GitlabProject = z.infer<typeof ProjectSchema>
const GitlabConfigSchema = z.object({
  apiBaseUrl: z.string().trim().url().default(DEFAULT_API_BASE_URL),
  webhookSecretEnv: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default('DSH_SUPERAGENT_GITLAB_WEBHOOK_SECRET'),
  readTokenEnv: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default('DSH_SUPERAGENT_GITLAB_READ_TOKEN'),
  projects: z.array(z.preprocess(withoutRetired, ProjectSchema)).refine(projects => new Set(projects.map(project => project.projectId)).size === projects.length, 'Duplicate Project IDs').default([]),
}).strict()
export type GitlabConfig = z.infer<typeof GitlabConfigSchema>
export type GitlabNotification = { eventId: string; projectId: string; kind: 'merge_request' | 'issue' | 'pipeline'; action: string; title: string; actor: string; url: string; detail: string }
const GitlabProjectSchema = z.looseObject({ id: z.union([z.string(), z.number()]), path_with_namespace: z.string().optional(), name: z.string().optional(), web_url: z.string().optional() })
const GitlabWebhookBaseSchema = z.looseObject({ object_kind: z.string(), project_id: z.union([z.string(), z.number()]).optional(), project: GitlabProjectSchema.optional(), object_attributes: z.record(z.string(), z.unknown()).optional() })
const GitlabMergeRequestWebhookSchema = GitlabWebhookBaseSchema.extend({ object_kind: z.literal('merge_request'), object_attributes: z.record(z.string(), z.unknown()) })
const GitlabIssueWebhookSchema = GitlabWebhookBaseSchema.extend({ object_kind: z.literal('issue'), object_attributes: z.record(z.string(), z.unknown()) })
const GitlabPipelineWebhookSchema = GitlabWebhookBaseSchema.extend({ object_kind: z.literal('pipeline'), object_attributes: z.record(z.string(), z.unknown()) })
const GitlabNoteWebhookSchema = GitlabWebhookBaseSchema.extend({ object_kind: z.literal('note'), object_attributes: z.record(z.string(), z.unknown()) })
export const GitlabWebhookSchema = z.union([GitlabMergeRequestWebhookSchema, GitlabIssueWebhookSchema, GitlabPipelineWebhookSchema, GitlabNoteWebhookSchema])
export type GitlabWebhook = z.infer<typeof GitlabWebhookSchema>

type Json = Record<string, unknown>
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const string = (value: unknown): string => typeof value === 'string' ? value : value == null ? '' : String(value)
const firstHeader = (value: string | string[] | undefined): string => Array.isArray(value) ? value[0] ?? '' : value ?? ''
/** Constant-time token comparison, so response timing reveals nothing about the configured Secret. */
export const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given), b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}
export const projectOf = (config: Pick<GitlabConfig, 'projects'>, projectId: string): GitlabProject | undefined => config.projects.find(item => item.projectId === projectId)
export const approversOf = (project: GitlabProject | undefined): string[] => list(project?.approvers)
const bodyField = (body: Json, name: string): Json => object(body[name])
const projectIdOf = (body: Json): string => string(bodyField(body, 'project').id ?? body.project_id)
const projectNameOf = (body: Json): string => string(bodyField(body, 'project').path_with_namespace ?? bodyField(body, 'project').name ?? projectIdOf(body))
const actorOf = (body: Json): string => string(body.user_username ?? body.user_name ?? bodyField(body, 'user').username ?? bodyField(body, 'user').name ?? '未知用户')
const actionOf = (value: string): string => ({ open: 'opened', reopen: 'reopened', close: 'closed', merge: 'merged', update: 'updated', approved: 'approved', approval: 'approved' }[value] ?? value)
const eventTypeOf = (body: Json, header: string): 'merge_request' | 'issue' | 'pipeline' | undefined => {
  if (body.object_kind === 'merge_request' || /merge request/i.test(header)) return 'merge_request'
  if (body.object_kind === 'issue' || /issue/i.test(header)) return 'issue'
  if (body.object_kind === 'pipeline' || /pipeline/i.test(header)) return 'pipeline'
  if (body.object_kind === 'note' || /note/i.test(header)) {
    const noteable = string(bodyField(body, 'object_attributes').noteable_type).toLowerCase()
    return noteable.includes('merge') ? 'merge_request' : noteable.includes('issue') ? 'issue' : undefined
  }
  return undefined
}
export function normalizeGitlabEvent(headers: Record<string, string | string[] | undefined>, body: unknown, raw: string): GitlabNotification | undefined {
  const parsed = GitlabWebhookSchema.safeParse(body)
  if (!parsed.success) return undefined
  const value = parsed.data
  const kind = eventTypeOf(value, firstHeader(headers['x-gitlab-event']))
  const projectId = projectIdOf(value)
  if (!kind || !projectId) return undefined
  const attributes = bodyField(value, 'object_attributes')
  const note = string(attributes.note)
  const pipelineStatus = string(attributes.status ?? value.build_status)
  const action = kind === 'pipeline' ? pipelineStatus : value.object_kind === 'note' ? 'comment' : actionOf(string(attributes.action ?? value.action))
  const subject = kind === 'pipeline' ? attributes : attributes
  const title = string(subject.title ?? `${kind === 'merge_request' ? 'Merge Request' : kind === 'issue' ? 'Issue' : 'Pipeline'} ${subject.iid ?? subject.id ?? ''}`).trim()
  const url = string(subject.url ?? subject.web_url ?? value.project_web_url ?? bodyField(value, 'project').web_url)
  const detail = kind === 'pipeline'
    ? `分支：${string(attributes.ref)}\n状态：${pipelineStatus || 'unknown'}`
    : kind === 'merge_request'
      ? `分支：${string(attributes.source_branch)} → ${string(attributes.target_branch)}`
      : note ? note.slice(0, 1000) : ''
  return { eventId: firstHeader(headers['x-gitlab-event-uuid']) || key('gitlab-event', firstHeader(headers['x-gitlab-event']), projectId, raw), projectId, kind, action, title,
    actor: actorOf(value), url, detail }
}
/** Minimal read-only GitLab REST client used for optional detail enrichment. */
export class GitlabApi {
  constructor(private readonly config: GitlabConfig, private readonly fetcher: typeof fetch = fetch) {}
  async request(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.send(path, init)
    const body = await response.json().catch(() => undefined) as unknown
    if (!response.ok) throw new Error(`GitLab API HTTP ${response.status}`)
    return body
  }
  /** Reads a plain-text resource such as a job trace, keeping at most its last `maxBytes`. */
  async text(path: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
    const response = await this.send(path, signal ? { signal } : {})
    if (!response.ok) throw new Error(`GitLab API HTTP ${response.status}`)
    const value = await response.text()
    return value.length > maxBytes ? value.slice(-maxBytes) : value
  }
  /** Only relative API paths reach the configured instance, so a crafted path can neither leave it nor carry the token elsewhere. */
  private send(path: string, init: RequestInit): Promise<Response> {
    if (/^[a-z]+:|^\/\/|(^|\/)\.\.(\/|$)/i.test(path)) throw new Error('Refused GitLab API path')
    const token = process.env[this.config.readTokenEnv]
    if (!token) throw new Error(`Missing ${this.config.readTokenEnv}`)
    return this.fetcher(`${this.config.apiBaseUrl.replace(/\/$/, '')}/${path.replace(/^\//, '')}`, {
      ...init, headers: { accept: 'application/json', 'private-token': token, ...init.headers },
    })
  }
}

export async function enrichGitlabProject(config: GitlabConfig, projectId: string, fallback: string, fetcher: typeof fetch = fetch): Promise<{ name: string; webUrl?: string; defaultBranch?: string; api: 'live' | 'fallback' }> {
  try {
    const project = await new GitlabApi(config, fetcher).request(`projects/${encodeURIComponent(projectId)}`, { signal: AbortSignal.timeout(1500) }) as Record<string, unknown>
    const name = string(project.name_with_namespace ?? project.path_with_namespace ?? project.name ?? fallback)
    return { name, ...(typeof project.web_url === 'string' ? { webUrl: project.web_url } : {}), ...(typeof project.default_branch === 'string' ? { defaultBranch: project.default_branch } : {}), api: 'live' }
  } catch {
    return { name: fallback, api: 'fallback' }
  }
}

/**
 * The configured project a ticket works on: a pipeline Trigger names its Project ID, and a TuiTui request names the group
 * it was asked in. A group that two projects claim resolves to none, so a ticket never lands in the wrong repository; give
 * each project its own group, or ask for the project by its pipeline.
 */
export function triggerProject(config: Pick<GitlabConfig, 'projects'>, trigger: Trigger | undefined): GitlabProject | undefined {
  if (!trigger) return undefined
  if (trigger.source === SOURCE) return typeof trigger.meta.projectId === 'string' ? projectOf(config, trigger.meta.projectId) : undefined
  if (trigger.source !== 'tuitui' || typeof trigger.meta.groupId !== 'string') return undefined
  const claimed = config.projects.filter(project => groupsOf(project).includes(trigger.meta.groupId as string))
  return claimed.length === 1 ? claimed[0] : undefined
}
const groupsOf = (project: z.infer<typeof ProjectSchema>): string[] => project.groups.split(/[\s,]+/).map(group => group.trim()).filter(Boolean)
const eventsOf = (project: z.infer<typeof ProjectSchema>): Set<string> => new Set((project.events ? project.events.split(/[\s,]+/) : DEFAULT_EVENTS).filter(Boolean))
const relevantComment = (notification: GitlabNotification, body: Json): boolean => notification.action !== 'comment' || /@\S+/.test(string(bodyField(body, 'object_attributes').note))
const messageOf = (notification: GitlabNotification, projectName: string): string => {
  const label = notification.kind === 'merge_request' ? 'Merge Request' : notification.kind === 'issue' ? 'Issue' : 'Pipeline'
  const action = { opened: '已创建', reopened: '已重新打开', merged: '已合并', closed: '已关闭', failed: '失败', comment: '有新评论', approved: '已审核' }[notification.action] ?? notification.action
  return [`[GitLab ${label}]`, `项目：${projectName}`, `事件：${action}`, `标题：${notification.title}`, `操作者：${notification.actor}`, notification.detail, notification.url ? `链接：${notification.url}` : ''].filter(Boolean).join('\n')
}

const SECRET_KEY = /token|secret|password|passwd|private|credential|authorization|cookie|^key$|_key$/i
/** Removes credential-shaped fields and CI variable values before a payload is written anywhere. */
export function redactPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactPayload)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([name, item]) =>
    [name, SECRET_KEY.test(name) ? '[redacted]' : name === 'variables' && Array.isArray(item) ? item.map(entry => ({ ...object(entry), value: '[redacted]' })) : redactPayload(item)]))
}
function captureGitlabPayload(headers: Record<string, string | string[] | undefined>, body: unknown): void {
  const directory = process.env.GITLAB_CAPTURE_PAYLOADS_DIR
  if (!directory) return
  const raw = JSON.stringify(redactPayload(body), null, 2)
  const id = firstHeader(headers['x-gitlab-event-uuid']) || key('gitlab-payload', raw)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  try { writeFileSync(join(directory, `${id.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`), raw, { flag: 'wx', mode: 0o600 }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/** A request the handler refuses with `status` and a fixed message, never echoing the parser's or the payload's text. */
class Refused extends Error { constructor(readonly status: number, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 1_000_000): Promise<{ raw: string; value: unknown }> {
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) throw new Refused(413, 'Payload too large')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > maxBytes) throw new Refused(413, 'Payload too large'); chunks.push(bytes) }
  const raw = Buffer.concat(chunks).toString('utf8')
  try { return { raw, value: JSON.parse(raw) as unknown } } catch { throw new Refused(400, 'Invalid JSON') }
}
const json = (res: ServerResponse, status: number, value: unknown): void => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }

const MAX_TRACED_JOBS = 3, TRACE_BYTES = 64_000, TRACE_BUDGET_MS = 4000
/** Reads the tail of failed jobs' traces within one bounded time budget; a job whose trace is unavailable keeps its metadata only. */
export async function traceJobs(config: GitlabConfig, projectId: string, jobs: FailedJob[], fetcher: typeof fetch = fetch): Promise<FailedJob[]> {
  const api = new GitlabApi(config, fetcher), signal = AbortSignal.timeout(TRACE_BUDGET_MS)
  return Promise.all(jobs.map(async (job, index) => index >= MAX_TRACED_JOBS ? job
    : { ...job, trace: await api.text(`projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(job.id)}/trace`, TRACE_BYTES, signal).catch(() => undefined) }))
}
const hostOf = (url: string): string => { try { return new URL(url).host } catch { return '' } }
type Autofix = { kind: 'triggered'; triggerId: string } | { kind: 'not_full'; reason: string }

export async function handleGitlabWebhook(ctx: Pick<SourceContext, 'config' | 'state' | 'atomic' | 'notify'> & Partial<Pick<SourceContext, 'receive' | 'tickets'>>,
  headers: Record<string, string | string[] | undefined>, body: unknown, raw: string, fetcher: typeof fetch = fetch): Promise<{ status: number; body: Record<string, unknown> }> {
  const config = ctx.config<GitlabConfig>(SOURCE)
  if (!config) return { status: 503, body: { error: 'GitLab Source is disabled' } }
  const projectId = projectIdOf(object(body))
  const project = projectOf(config, projectId)
  // A project's own Secret is the only one it accepts; the shared Secret covers only configured projects without their own.
  const secret = project?.secretEnv ? process.env[project.secretEnv] : process.env[config.webhookSecretEnv]
  if (!secret || !sameSecret(firstHeader(headers['x-gitlab-token']), secret)) return { status: 403, body: { error: 'Invalid GitLab webhook secret' } }
  // A payload naming another instance than the configured one is not from the trusted GitLab, whatever its token.
  const webUrl = string(bodyField(object(body), 'project').web_url)
  if (webUrl && hostOf(webUrl) !== hostOf(config.apiBaseUrl)) return { status: 403, body: { error: 'Untrusted GitLab instance' } }
  captureGitlabPayload(headers, body)
  const notification = normalizeGitlabEvent(headers, body, raw)
  if (!notification) {
    const eventId = firstHeader(headers['x-gitlab-event-uuid']) || key('gitlab-event', firstHeader(headers['x-gitlab-event']), projectId, raw)
    const eventKey = `gitlab-event:${eventId}`
    ctx.atomic(() => { if (!ctx.state.get(eventKey)) ctx.state.set(eventKey, { status: 'ignored', at: new Date().toISOString(), reason: 'unsupported_event' }) })
    return { status: 202, body: { accepted: true, ignored: 'unsupported_event' } }
  }
  const eventKey = `gitlab-event:${notification.eventId}`
  const eventKeyName = `${notification.kind}:${notification.action}`
  if (ctx.state.get(eventKey)) return { status: 202, body: { accepted: true, duplicate: true } }
  const projectDetails = await enrichGitlabProject(config, projectId, projectNameOf(object(body)), fetcher)
  const projectName = projectDetails.name
  // Only what may start work is read further: a failed pipeline of a project that wants it fixed (a configured full pipeline) or
  // summarized (a branch in scope). Neither is classified here: what kind of failure it is, and whether it can be repaired, are the
  // model's to judge from the facts, and a fix is gated by the real output of its verification.
  const failed = notification.kind === 'pipeline' && notification.action === 'failed' && project ? pipelineFacts(body) : undefined
  const facts = failed && project?.autofix === 'on' ? failed : undefined
  // A pipeline can fail with no failed job (a configuration error, rules that created none): that is the one a person most wants explained.
  const summarize = !!failed && project?.issueOnFailure === 'on' && inIssueScope(project, failed)
  const full = facts ? fullPipeline(facts, project!) : undefined
  const jobs = failed && (full?.full || summarize) ? await traceJobs(config, projectId, failed.jobs, fetcher) : []
  const stashed: Trigger[] = []
  const outcome = ctx.atomic((): { kind: 'duplicate' | 'project_not_configured' | 'ignored' | 'queued'; queued: number; autofix?: Autofix } => {
    if (ctx.state.get(eventKey)) return { kind: 'duplicate', queued: 0 }
    if (!project) {
      ctx.state.set(eventKey, { status: 'ignored', at: new Date().toISOString() })
      return { kind: 'project_not_configured', queued: 0 }
    }
    const groups = groupsOf(project)
    let autofix: Autofix | undefined
    if (facts && full && !full.full) autofix = { kind: 'not_full', reason: full.reason }
    else if (facts && full?.full) {
      const fix = pipelineTrigger({ ...facts, jobs }, groups[0], notification.eventId, projectName)
      stash(ctx, fix); stashed.push(fix)
      autofix = { kind: 'triggered', triggerId: fix.id }
    }
    // A project that wants failures summarized gets its own Trigger, independent of a fix: the ID carries the intent, so the Engine
    // never takes one for a repeat of the other.
    if (summarize) {
      const summary = pipelineTrigger({ ...failed!, jobs }, groups[0], notification.eventId, projectName, 'triage')
      stash(ctx, summary); stashed.push(summary)
    }
    // A merged or closed MR ends the ticket that opened it (a no-op for MRs no ticket follows).
    if (notification.kind === 'merge_request' && (notification.action === 'merged' || notification.action === 'closed') && ctx.tickets) {
      const iid = string(bodyField(object(body), 'object_attributes').iid)
      if (iid) ctx.tickets.threadClosed({ source: SOURCE, id: `${projectId}:mr:${iid}` }, notification.action, new Date().toISOString())
    }
    const audit = { ...autofix ? { autofix } : {}, ...summarize ? { summarize: true } : {} }
    if (!eventsOf(project).has(eventKeyName) || !relevantComment(notification, object(body))) {
      ctx.state.set(eventKey, { status: 'ignored', at: new Date().toISOString(), reason: eventKeyName, projectId, ...audit })
      return { kind: 'ignored', queued: 0, ...autofix ? { autofix } : {} }
    }
    const text = messageOf(notification, projectName)
    const messageIds = Object.fromEntries(groups.map(groupId => [groupId, key('gitlab-notice', notification.eventId, groupId)]))
    ctx.state.set(eventKey, { status: 'queued', at: new Date().toISOString(), projectId, event: eventKeyName, groups, messageIds, text, projectDetails, ...audit })
    for (const groupId of groups) ctx.notify({ id: messageIds[groupId]!, channel: { source: 'tuitui', thread: `tuitui:${groupId}`, address: { groupId } }, kind: 'notice', text })
    return { kind: 'queued', queued: groups.length, ...autofix ? { autofix } : {} }
  })
  // The receipt and the stashed Trigger committed together; the Engine takes the Trigger now, or the next drain does after a failure.
  if (stashed.length && ctx.receive) await drain({ state: ctx.state, receive: ctx.receive }).catch(() => 0)
  const autofix = outcome.autofix ? { autofix: outcome.autofix } : {}
  if (outcome.kind === 'duplicate') return { status: 202, body: { accepted: true, duplicate: true } }
  if (outcome.kind === 'project_not_configured') return { status: 202, body: { accepted: true, ignored: 'project_not_configured' } }
  if (outcome.kind === 'ignored') return { status: 202, body: { accepted: true, ignored: eventKeyName, ...autofix } }
  return { status: 202, body: { accepted: true, queued: outcome.queued, ...autofix } }
}

export const gitlabKind: SourceKind<GitlabConfig> = {
  kind: SOURCE,
  defaultEnabled: false,
  title: { zh: 'GitLab', en: 'GitLab' },
  description: { zh: '接收 wisgit.qihoo.net 的 Webhook，并将重要事件路由到推推群。', en: 'Receives wisgit.qihoo.net webhooks and routes important events to TuiTui groups.' },
  schema: GitlabConfigSchema,
  fields: [
    { key: 'projects', type: 'rows', label: { zh: '项目路由', en: 'Project routes' }, columns: [
      { key: 'projectId', type: 'text', label: { zh: 'Project ID', en: 'Project ID' }, pattern: '\\d+' },
      { key: 'groups', type: 'text', label: { zh: '推推群 ID（逗号分隔）', en: 'TuiTui group IDs (comma-separated)' } },
      { key: 'events', type: 'text', label: { zh: '事件（逗号分隔）', en: 'Events (comma-separated)' }, optional: true },
      { key: 'secretEnv', type: 'text', label: { zh: '项目 Secret 环境变量', en: 'Project secret environment variable' }, optional: true },
      { key: 'autofix', type: 'select', label: { zh: '自动修复', en: 'Autofix' }, options: [{ value: 'off', label: { zh: '关', en: 'Off' } }, { value: 'on', label: { zh: '开', en: 'On' } }] },
      { key: 'issueRefs', type: 'text', label: { zh: '建 Issue 的分支（逗号分隔，空为全部；MR 按目标分支）', en: 'Branches for Issues (comma-separated, empty for all; a merge request by its target)' }, optional: true },
      { key: 'issueOnFailure', type: 'select', label: { zh: '失败时交给规则总结', en: 'Summarize failures by rule' }, options: [{ value: 'off', label: { zh: '关', en: 'Off' } }, { value: 'on', label: { zh: '开', en: 'On' } }] },
      { key: 'fullRefs', type: 'text', label: { zh: '全量流水线分支', en: 'Full pipeline refs' }, optional: true },
      { key: 'fullSources', type: 'text', label: { zh: '全量流水线来源（默认 push,schedule,web）', en: 'Full pipeline sources (default push,schedule,web)' }, optional: true },
      { key: 'fullStages', type: 'text', label: { zh: '全量流水线必须包含的阶段', en: 'Stages a full pipeline must contain' }, optional: true },
      { key: 'repoUrl', type: 'text', label: { zh: '仓库 HTTP 地址', en: 'Repository HTTP URL' }, optional: true },
      { key: 'sshUrl', type: 'text', label: { zh: '仓库 SSH 地址（Deploy Key 克隆用）', en: 'Repository SSH URL (cloned with the deploy key)' }, optional: true },
      { key: 'writeTokenEnv', type: 'text', label: { zh: '项目写 Token 环境变量', en: 'Project write token variable' }, optional: true },
      { key: 'delivery', type: 'select', label: { zh: 'MR 交付', en: 'MR delivery' }, options: [{ value: 'off', label: { zh: '关', en: 'Off' } },
        { value: 'approval', label: { zh: '推推审批后 Draft MR', en: 'Draft MR after TuiTui approval' } }, { value: 'draft', label: { zh: 'Draft MR', en: 'Draft MR' } }] },
      { key: 'verify', type: 'text', label: { zh: '验证命令', en: 'Verification command' }, optional: true },
      { key: 'toolchain', type: 'select', label: { zh: '工具链', en: 'Toolchain' }, options: ['minimal', 'jdk8-maven', 'jdk21-maven', 'node24', 'go', 'python312'].map(value => ({ value, label: { zh: value, en: value } })) },
      { key: 'approvers', type: 'text', label: { zh: '可审批/操作的推推账号', en: 'TuiTui accounts that may approve and operate' }, optional: true },
      { key: 'protected', type: 'text', label: { zh: '额外受保护路径', en: 'Extra protected paths' }, optional: true },
    ] },
    { key: 'webhookSecretEnv', type: 'text', label: { zh: '全局 Webhook Secret 环境变量', en: 'Global webhook secret environment variable' } },
    { key: 'readTokenEnv', type: 'text', advanced: true, label: { zh: '只读 Token 环境变量', en: 'Read-only token environment variable' } },
    { key: 'apiBaseUrl', type: 'text', advanced: true, label: { zh: 'GitLab API 地址', en: 'GitLab API base URL' } },
  ],
  health: ['webhook'],
  // Only projects with autofix on are listened to; their senderless pipeline Triggers then need the admission table's cell.
  scope: ({ meta }, config) => {
    const projectId = typeof meta.projectId === 'string' ? meta.projectId : ''
    const project = projectOf(config, projectId)
    return project?.autofix === 'on' || project?.issueOnFailure === 'on' ? { listened: true, observed: true, row: projectId } : { listened: false, reason: 'project_not_autofix' }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().trim().min(1) }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: 'GitLab 账号（保留，流水线事件没有发送者）', en: 'GitLab accounts (reserved; pipeline events have no sender)' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' } }] }],
    explicit: { zh: '流水线失败没有发送者，只能成为推断的候选。', en: 'A pipeline failure has no sender and can only become an inferred candidate.' },
    rows(stored) {
      const projects = GitlabConfigSchema.partial().parse(stored).projects ?? []
      return projects.filter(project => project.autofix === 'on' || project.issueOnFailure === 'on').map(project => ({ id: project.projectId, label: `GitLab ${project.projectId}`,
        note: project.autofix === 'on' ? { zh: '全量流水线失败', en: 'Full pipeline failures' } : { zh: '流水线失败', en: 'Pipeline failures' }, cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: true } }))
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITLAB_PROJECT_ID', description: { zh: '触发工单的 GitLab Project ID；不是 GitLab 工单时为空', en: 'GitLab Project ID that started the ticket; empty otherwise' } },
      { key: 'DSH_SUPERAGENT_GITLAB_REPO_URL', description: { zh: '项目配置的仓库 HTTP 地址；不含凭证', en: 'Configured repository HTTP URL; carries no credential' } },
      { key: 'DSH_SUPERAGENT_GITLAB_SSH_URL', description: { zh: '项目配置的仓库 SSH 地址，prepare 命令用 Deploy Key 从这里克隆；为空表示这个工单不属于任何已配置项目', en: 'Configured repository SSH URL the prepare command clones with the deploy key; empty when the ticket belongs to no configured project' } },
      { key: 'DSH_SUPERAGENT_GITLAB_SHA', description: { zh: '失败流水线的提交 SHA，工作区应检出到它', en: 'Commit SHA of the failed pipeline the workspace checks out' } },
      { key: 'DSH_SUPERAGENT_GITLAB_TOOLCHAIN', description: { zh: '项目声明的工具链 Profile；未声明时为 minimal', en: 'Toolchain profile the project declares; minimal when undeclared' } },
    ],
    values: ({ config, trigger }) => {
      const project = triggerProject(config, trigger)
      return { DSH_SUPERAGENT_GITLAB_PROJECT_ID: project?.projectId ?? '', DSH_SUPERAGENT_GITLAB_REPO_URL: project?.repoUrl ?? '',
        DSH_SUPERAGENT_GITLAB_SSH_URL: project?.sshUrl ?? '',
        DSH_SUPERAGENT_GITLAB_SHA: project && trigger?.source === SOURCE && typeof trigger.meta.sha === 'string' ? trigger.meta.sha : '',
        DSH_SUPERAGENT_GITLAB_TOOLCHAIN: project?.toolchain ?? 'minimal' }
    },
  },
}

/** The `/webhooks/gitlab` HTTP handler: oversized bodies get 413, invalid JSON 400, and handler failures a detail-free 500 GitLab retries. */
export const gitlabHandler = (context: SourceContext) => async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
  if (req.method !== 'POST') { json(res, 405, { error: 'POST required' }); return }
  try {
    const { raw, value } = await readBody(req)
    const result = await handleGitlabWebhook(context, req.headers, value, raw)
    context.report('webhook', { state: 'ready', detail: `Last webhook: ${result.status}`, at: new Date().toISOString() })
    json(res, result.status, result.body)
  } catch (error) {
    // Refusals answer with their fixed message; anything else is a storage or handler failure GitLab should retry, without its details.
    const status = error instanceof Refused ? error.status : 500
    context.report('webhook', { state: 'error', detail: error instanceof Refused ? error.message : `Webhook handling failed (${error instanceof Error ? error.name : 'error'})`, at: new Date().toISOString() })
    json(res, status, { error: error instanceof Refused ? error.message : 'Webhook handling failed' })
  }
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gitlabKind), 'gitlab: source kind')
  ctx.effect(() => {
    const context = sourceContext(ctx.orchestrator, gitlabKind)
    // Triggers stashed before a crash or a failed hand-off reach the Engine once it is ready.
    void context.ready.then(() => drain(context)).catch(error => context.report('webhook', { state: 'error', detail: `Inbox drain failed: ${String(error)}`, at: new Date().toISOString() }))
    const handler = gitlabHandler(context)
    return ctx.webServer.register({ kind: 'prefix', path: '/webhooks/gitlab', handler })
  })
}
