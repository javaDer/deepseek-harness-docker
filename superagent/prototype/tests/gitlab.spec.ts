import { describe, expect, it, vi } from 'vitest'
import fixture from './fixtures/gitlab-merge-request-hook.json' with { type: 'json' }
import realMergeRequest from './fixtures/gitlab-real-merge-request-hook.json' with { type: 'json' }
import realPipeline from './fixtures/gitlab-real-pipeline-hook.json' with { type: 'json' }
import { enrichGitlabProject, handleGitlabWebhook, normalizeGitlabEvent, GitlabApi, type GitlabConfig } from '../src/sources/gitlab.ts'
import type { SourceContext } from '../src/sources/host.ts'

const config: GitlabConfig = { apiBaseUrl: 'https://wisgit.qihoo.net/api/v4', webhookSecretEnv: 'GITLAB_SECRET', readTokenEnv: 'GITLAB_READ', projects: [{ projectId: '42', groups: 'g1, g2', events: '', secretEnv: undefined }] }
const context = (overrides: Partial<SourceContext> = {}): SourceContext & { notifications: unknown[] } => {
  const records = new Map<string, unknown>()
  const notifications: unknown[] = []
  const base = {
    config: <C extends Record<string, unknown>>(_id: string) => config as unknown as C,
    state: { get: <V>(key: string) => records.get(key) as V | undefined, set: (key: string, value: unknown) => records.set(key, value), keys: () => [] },
    atomic: <T>(work: () => T) => work(), notify: (message: unknown) => notifications.push(message), report: vi.fn(), notifications,
  }
  return { ...base, ...overrides } as unknown as SourceContext & { notifications: unknown[] }
}
const payload = { object_kind: 'merge_request', project_id: 42, project: { id: 42, path_with_namespace: 'team/app', web_url: 'https://wisgit.qihoo.net/team/app' }, user_username: 'alice', object_attributes: { iid: 7, title: '修复登录', action: 'open', source_branch: 'fix', target_branch: 'main', url: 'https://wisgit.qihoo.net/team/app/-/merge_requests/7' } }

describe('GitLab', () => {
  it('accepts captured live GitLab Merge Request and Pipeline payloads', () => {
    expect(normalizeGitlabEvent({ 'x-gitlab-event': 'Merge Request Hook', 'x-gitlab-event-uuid': 'live-mr' }, realMergeRequest, JSON.stringify(realMergeRequest))).toMatchObject({ projectId: '1789', kind: 'merge_request' })
    expect(normalizeGitlabEvent({ 'x-gitlab-event': 'Pipeline Hook', 'x-gitlab-event-uuid': 'live-pipeline' }, realPipeline, JSON.stringify(realPipeline))).toMatchObject({ projectId: '1789', kind: 'pipeline', action: expect.any(String) })
  })
  it('strictly accepts the captured merge request webhook shape', () => {
    expect(normalizeGitlabEvent({ 'x-gitlab-event': 'Merge Request Hook', 'x-gitlab-event-uuid': 'fixture-1' }, fixture, JSON.stringify(fixture))).toMatchObject({ projectId: '1789', kind: 'merge_request', action: 'opened', title: '真实 API 补充验证' })
  })
  it('normalizes a merge request webhook into a notification', () => {
    expect(normalizeGitlabEvent({ 'x-gitlab-event': 'Merge Request Hook' }, payload, JSON.stringify(payload))).toMatchObject({ projectId: '42', kind: 'merge_request', action: 'opened', title: '修复登录', actor: 'alice' })
  })
  it('authenticates, routes, and deduplicates a webhook', async () => {
    process.env.GITLAB_SECRET = 'secret'
    const h = context()
    const headers = { 'x-gitlab-token': 'secret', 'x-gitlab-event': 'Merge Request Hook', 'x-gitlab-event-uuid': 'evt-1' }
    await expect(handleGitlabWebhook(h, headers, payload, JSON.stringify(payload))).resolves.toMatchObject({ status: 202, body: { queued: 2 } })
    await expect(handleGitlabWebhook(h, headers, payload, JSON.stringify(payload))).resolves.toMatchObject({ status: 202, body: { duplicate: true } })
    expect(h.notifications).toHaveLength(2)
    delete process.env.GITLAB_SECRET
  })
  it('enriches the project from the live GitLab API and falls back on failure', async () => {
    process.env.GITLAB_READ = 'token'
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ name_with_namespace: 'mis-dev3 / live', web_url: 'https://wisgit/live', default_branch: 'master' }), { status: 200 }))
    await expect(enrichGitlabProject(config, '42', 'fallback', fetcher)).resolves.toEqual({ name: 'mis-dev3 / live', webUrl: 'https://wisgit/live', defaultBranch: 'master', api: 'live' })
    const fallback = vi.fn(async () => new Response('nope', { status: 503 }))
    await expect(enrichGitlabProject(config, '42', 'fallback', fallback)).resolves.toEqual({ name: 'fallback', api: 'fallback' })
    delete process.env.GITLAB_READ
  })
  it('uses the GitLab read token for API requests', async () => {
    process.env.GITLAB_READ = 'token'
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: 1 }), { status: 200 }))
    await expect(new GitlabApi(config, fetcher).request('projects/42')).resolves.toEqual({ id: 1 })
    expect(fetcher).toHaveBeenCalledWith('https://wisgit.qihoo.net/api/v4/projects/42', expect.objectContaining({ headers: expect.objectContaining({ 'private-token': 'token' }) }))
    delete process.env.GITLAB_READ
  })
})
