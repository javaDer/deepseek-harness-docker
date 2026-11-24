/** Pure GitLab pipeline rules: what a webhook states about a failed pipeline, which pipelines are full ones, and the Trigger a failure becomes. */
import { key, type Trigger } from '../core/index.ts'

/** Branch prefix of agent fix branches; pipelines on it never start another automatic fix, so a fix cannot trigger itself. */
export const FIX_BRANCH_PREFIX = 'ai/fix-'

export interface PipelineRule { fullRefs?: string; fullSources?: string; fullStages?: string }
export interface FailedJob { id: string; name: string; stage: string; failureReason: string; trace?: string }
/** The merge request a pipeline ran for; a webhook names its source branch as `ref`, so the target is only here. */
export interface MergeRequestFacts { iid: string; title: string; source: string; target: string; url: string }
export interface PipelineFacts { projectId: string; pipelineId: string; ref: string; sha: string; source: string; status: string; tag: boolean; stages: string[]; url: string; jobs: FailedJob[]; mr?: MergeRequestFacts }

type Json = Record<string, unknown>
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const text = (value: unknown): string => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
export const list = (value: string | undefined): string[] => (value ?? '').split(/[\s,]+/).map(item => item.trim()).filter(Boolean)

/** Reads the verifiable pipeline metadata of a Pipeline Hook; failed jobs that may fail are not failures. */
export function pipelineFacts(body: unknown): PipelineFacts {
  const value = object(body), attributes = object(value.object_attributes), project = object(value.project)
  const builds = Array.isArray(value.builds) ? value.builds.map(object) : []
  const request = object(value.merge_request)
  const mr = text(request.iid) ? { iid: text(request.iid), title: text(request.title), source: text(request.source_branch), target: text(request.target_branch), url: text(request.url) } : undefined
  return {
    projectId: text(project.id ?? value.project_id), pipelineId: text(attributes.id), ref: text(attributes.ref), sha: text(attributes.sha),
    source: text(attributes.source), status: text(attributes.status), tag: attributes.tag === true,
    stages: Array.isArray(attributes.stages) ? attributes.stages.map(text) : [], url: text(attributes.url),
    jobs: builds.filter(build => build.status === 'failed' && build.allow_failure !== true)
      .map(build => ({ id: text(build.id), name: text(build.name), stage: text(build.stage), failureReason: text(build.failure_reason) })),
    ...mr ? { mr } : {},
  }
}

/**
 * Whether a failure is one a project wants Issues for: its branch, or for a merge request the branch it targets, is listed in
 * `issueRefs`. An empty list means every branch. A merge request is counted by its target alone: a source branch that happens to be
 * named `master` but targets `develop` is not master work.
 */
export const inIssueScope = (project: { issueRefs?: string }, facts: Pick<PipelineFacts, 'ref' | 'mr'>): boolean => {
  const refs = list(project.issueRefs)
  return !refs.length || refs.includes(facts.mr ? facts.mr.target : facts.ref)
}

/**
 * A pipeline is full only when every configured condition holds on verifiable metadata: a configured ref (never a tag or a fix
 * branch), a configured trigger source, and every configured stage. A project without `fullRefs` has no full pipeline at all.
 */
export function fullPipeline(facts: PipelineFacts, rule: PipelineRule): { full: true } | { full: false; reason: string } {
  const refs = list(rule.fullRefs), sources = list(rule.fullSources || 'push,schedule,web'), stages = list(rule.fullStages)
  if (!refs.length) return { full: false, reason: 'full_refs_not_configured' }
  if (facts.tag) return { full: false, reason: 'tag_pipeline' }
  if (facts.ref.startsWith(FIX_BRANCH_PREFIX)) return { full: false, reason: 'fix_branch' }
  if (!refs.includes(facts.ref)) return { full: false, reason: 'ref_not_full' }
  if (!facts.source || !sources.includes(facts.source)) return { full: false, reason: 'source_not_full' }
  if (stages.some(stage => !facts.stages.includes(stage))) return { full: false, reason: 'stages_missing' }
  return { full: true }
}

/** The Thread of a project's ref: every failure of one ref reaches the same ticket while it is open. */
export const pipelineThread = (projectId: string, ref: string): string => `${projectId}:ref:${ref}`
/** One Trigger per project and SHA, so repeated failure events of one commit never start a second ticket. */
export const pipelineTriggerId = (projectId: string, sha: string, intent: 'fix' | 'triage' = 'fix'): string =>
  intent === 'fix' ? key('gitlab-pipeline', projectId, sha) : key('gitlab-pipeline', projectId, sha, intent)

/**
 * The Trigger a failed pipeline becomes: senderless like other CI, scoped by Project ID, replying to the project's first TuiTui group. It
 * carries what GitLab states (each job's `failure_reason`, the merge request) and no verdict: what kind of failure it is, and whether it is
 * worth repairing, are judgements for the rule's model, and for a fix the verification's real output decides.
 */
export function pipelineTrigger(facts: PipelineFacts, groupId: string | undefined, eventId: string, projectName: string,
  intent: 'fix' | 'triage' = 'fix'): Trigger {
  const jobs = facts.jobs.map(job => `- job ${job.id} ${job.stage}/${job.name}: ${job.failureReason || 'failed'}`).join('\n')
  return {
    id: pipelineTriggerId(facts.projectId, facts.sha, intent), source: 'gitlab', threads: [{ source: 'gitlab', id: pipelineThread(facts.projectId, facts.ref) }],
    actor: { source: 'gitlab', id: '' }, human: false, at: new Date().toISOString(), url: facts.url,
    // Eval and the worker see this text, not `meta`, so it states the intent: identical wording sent every triage to the fix rule.
    text: [intent === 'triage'
      ? `GitLab pipeline ${facts.pipelineId} of ${projectName} failed on ${facts.ref} at ${facts.sha}. Intent: triage (summarize into a ci-failure Issue; do not repair).`
      : `GitLab full pipeline ${facts.pipelineId} of ${projectName} failed on ${facts.ref} at ${facts.sha}. Intent: fix.`,
      ...facts.mr ? [`It ran for merge request !${facts.mr.iid} (${facts.mr.source} → ${facts.mr.target}): ${facts.mr.title}`] : [], jobs].join('\n'),
    ...groupId ? { channel: { source: 'tuitui', thread: `tuitui:${groupId}`, address: { groupId } } } : {},
    // `intent` tells the Policy rules whether the project wants the failure repaired or only summarized into an Issue.
    meta: { ci: true, intent, projectId: facts.projectId, pipelineId: facts.pipelineId, ref: facts.ref, sha: facts.sha, jobIds: facts.jobs.map(job => job.id),
      eventId, ...facts.mr ? { mr: facts.mr } : {}, ...groupId ? { groupId } : {} },
  }
}
