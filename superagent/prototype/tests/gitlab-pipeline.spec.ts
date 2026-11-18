import { describe, expect, it } from 'vitest'
import realPipeline from './fixtures/gitlab-real-pipeline-hook.json' with { type: 'json' }
import { fullPipeline, inIssueScope, pipelineFacts, pipelineTrigger, pipelineTriggerId } from '../src/sources/gitlab-pipeline.ts'

const full = { fullRefs: 'master', fullSources: 'push,schedule', fullStages: 'build,test' }
const facts = (overrides: Partial<ReturnType<typeof pipelineFacts>> = {}) => ({ projectId: '42', pipelineId: '9', ref: 'master', sha: 'abc', source: 'push', status: 'failed', tag: false,
  stages: ['build', 'test'], url: 'https://wisgit.qihoo.net/team/app/-/pipelines/9', jobs: [{ id: '1', name: 'unit', stage: 'test', failureReason: 'script_failure' }], ...overrides })

describe('GitLab pipeline rules', () => {
  it('reads verifiable metadata and drops failed jobs that may fail', () => {
    const value = pipelineFacts({ ...realPipeline, builds: [...realPipeline.builds, { id: 2, name: 'lint', stage: 'review', status: 'failed', allow_failure: true }] })
    expect(value).toMatchObject({ projectId: '1789', pipelineId: '113425', ref: 'master', source: 'merge_request_event', status: 'failed' })
    expect(value.jobs.map(job => job.id)).toEqual(['481746'])
  })
  it('recognizes a full pipeline only when ref, source and stages all match the project configuration', () => {
    expect(fullPipeline(facts(), full)).toEqual({ full: true })
    expect(fullPipeline(facts(), {})).toEqual({ full: false, reason: 'full_refs_not_configured' })
    expect(fullPipeline(facts({ ref: 'feature/x' }), full)).toMatchObject({ full: false, reason: 'ref_not_full' })
    expect(fullPipeline(facts({ source: 'merge_request_event' }), full)).toMatchObject({ full: false, reason: 'source_not_full' })
    expect(fullPipeline(facts({ source: '' }), full)).toMatchObject({ full: false, reason: 'source_not_full' })
    expect(fullPipeline(facts({ stages: ['build'] }), full)).toMatchObject({ full: false, reason: 'stages_missing' })
    expect(fullPipeline(facts({ tag: true }), full)).toMatchObject({ full: false, reason: 'tag_pipeline' })
    expect(fullPipeline(facts({ ref: 'ai/fix-abc' }), { ...full, fullRefs: 'master,ai/fix-abc' })).toMatchObject({ full: false, reason: 'fix_branch' })
    // The captured live pipeline is an MR pipeline, which is never a full pipeline under the default sources.
    expect(fullPipeline(pipelineFacts(realPipeline), { fullRefs: 'master' })).toMatchObject({ full: false, reason: 'source_not_full' })
  })
  it('reports what GitLab itself says about each failed job and guesses nothing from log text', () => {
    const value = pipelineFacts({ object_kind: 'pipeline', project: { id: 42 }, object_attributes: { id: 9, ref: 'master', sha: 'abc', status: 'failed' },
      builds: [{ id: 1, name: 'unit', stage: 'test', status: 'failed', failure_reason: 'script_failure' }, { id: 2, name: 'deploy', stage: 'deploy', status: 'failed', failure_reason: 'runner_system_failure' },
        { id: 3, name: 'lint', stage: 'test', status: 'failed', allow_failure: true, failure_reason: 'script_failure' }] })
    // Facts only: the reason GitLab reports, and no category derived from patterns in logs or names.
    expect(value.jobs).toEqual([{ id: '1', name: 'unit', stage: 'test', failureReason: 'script_failure' }, { id: '2', name: 'deploy', stage: 'deploy', failureReason: 'runner_system_failure' }])
    const trigger = pipelineTrigger({ ...facts(), jobs: [...facts().jobs, { id: '2', name: 'deploy', stage: 'deploy', failureReason: 'runner_system_failure' }] }, 'g1', 'evt-1', 'team/app')
    expect(trigger.meta).not.toHaveProperty('category')
    expect(trigger.text).toContain('job 1 test/unit: script_failure')
    expect(trigger.text).toContain('job 2 deploy/deploy: runner_system_failure')
    expect(trigger.text).not.toMatch(/\((compile|unit_test|runner|environment|credential|unknown)\)/)
  })
  it('keys the Trigger by project and SHA so repeated failure events of one commit share one ticket', () => {
    const trigger = pipelineTrigger(facts(), 'g1', 'evt-1', 'team/app')
    expect(trigger.id).toBe(pipelineTriggerId('42', 'abc'))
    expect(pipelineTrigger(facts({ pipelineId: '10' }), 'g1', 'evt-2', 'team/app').id).toBe(trigger.id)
    expect(trigger).toMatchObject({ source: 'gitlab', human: false, actor: { id: '' }, threads: [{ source: 'gitlab', id: '42:ref:master' }],
      channel: { source: 'tuitui', address: { groupId: 'g1' } }, meta: { projectId: '42', pipelineId: '9', jobIds: ['1'], sha: 'abc' } })
    // Facts and IDs only: the procedure is a Policy rule people edit, not text in code.
    expect(trigger.text).not.toContain('gitlab_verify')
    expect(trigger.text).toContain('job 1 test/unit')
  })
  it('reads the merge request a pipeline belongs to, so every failure of one merge request can be told apart from the next', () => {
    const value = pipelineFacts(realPipeline)
    expect(value.mr).toEqual({ iid: '2', title: 'chore: 同步 master 到 develop（AI Native L3 治理结构）', source: 'master', target: 'develop',
      url: 'https://wisgit.qihoo.net/mis-dev3/zqzt-mdm-monorepo/-/merge_requests/2' })
    expect(pipelineFacts({ ...realPipeline, merge_request: undefined }).mr).toBeUndefined()
    expect(pipelineFacts({ ...realPipeline, merge_request: null }).mr).toBeUndefined()
    const trigger = pipelineTrigger({ ...facts(), mr: value.mr! }, 'g1', 'evt-1', 'team/app', 'triage')
    expect(trigger.meta.mr).toEqual(value.mr)
    expect(trigger.text).toContain('merge request !2 (master → develop)')
    expect(pipelineTrigger(facts(), 'g1', 'evt-1', 'team/app').meta).not.toHaveProperty('mr')
  })
  it('puts a failure in scope by its branch, or by the branch its merge request targets; no list means every branch', () => {
    const mr = (target: string) => ({ ...facts({ ref: 'feature/x' }), mr: { iid: '7', title: 't', source: 'feature/x', target, url: 'u' } })
    expect(inIssueScope({ issueRefs: 'master,uat' }, facts({ ref: 'master' }))).toBe(true)
    expect(inIssueScope({ issueRefs: 'master,uat' }, facts({ ref: 'uat' }))).toBe(true)
    expect(inIssueScope({ issueRefs: 'master, uat' }, mr('uat'))).toBe(true)
    expect(inIssueScope({ issueRefs: 'master,uat' }, mr('master'))).toBe(true)
    expect(inIssueScope({ issueRefs: 'master,uat' }, facts({ ref: 'feature/x' }))).toBe(false)
    expect(inIssueScope({ issueRefs: 'master,uat' }, mr('develop'))).toBe(false)
    // A merge request's own branch name is not what scope looks at: a branch called master that targets develop is not master work.
    expect(inIssueScope({ issueRefs: 'master' }, { ...facts({ ref: 'master' }), mr: { iid: '2', title: 't', source: 'master', target: 'develop', url: 'u' } })).toBe(false)
    expect(inIssueScope({}, facts({ ref: 'anything' }))).toBe(true)
    expect(inIssueScope({ issueRefs: '' }, mr('develop'))).toBe(true)
  })
})
