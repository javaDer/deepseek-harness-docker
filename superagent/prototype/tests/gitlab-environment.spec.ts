import { describe, expect, it } from 'vitest'
import type { Trigger } from '../src/core/index.ts'
import { gitlabKind, type GitlabConfig } from '../src/sources/gitlab.ts'

const config: GitlabConfig = { apiBaseUrl: 'https://wisgit.example/api/v4', webhookSecretEnv: 'X', readTokenEnv: 'Y', projects: [
  { projectId: '1', groups: 'g1', events: '', repoUrl: 'https://wisgit.example/team/app.git', sshUrl: 'ssh://git@wisgit.example:2222/team/app.git', toolchain: 'jdk8-maven' },
  { projectId: '2', groups: 'g2,g3', events: '', sshUrl: 'ssh://git@wisgit.example:2222/team/web.git' },
] }
const values = (trigger?: Trigger) => gitlabKind.environment!.values({ deployment: undefined as never, config, ...trigger ? { trigger } : {} })
const trigger = (source: string, meta: Record<string, unknown>): Trigger =>
  ({ id: 't', source, threads: [{ source, id: 'x' }], actor: { source, id: 'a' }, human: true, at: '2026-11-06T00:00:00Z', text: '', meta })

describe('GitLab execution environment', () => {
  it('resolves the project of a pipeline Trigger by its Project ID', () => {
    expect(values(trigger('gitlab', { projectId: '1', sha: 'abc' }))).toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT_ID: '1',
      DSH_SUPERAGENT_GITLAB_SSH_URL: 'ssh://git@wisgit.example:2222/team/app.git', DSH_SUPERAGENT_GITLAB_REPO_URL: 'https://wisgit.example/team/app.git',
      DSH_SUPERAGENT_GITLAB_SHA: 'abc', DSH_SUPERAGENT_GITLAB_TOOLCHAIN: 'jdk8-maven' })
  })
  it('resolves the project of a TuiTui ticket by the group it was asked in', () => {
    expect(values(trigger('tuitui', { groupId: 'g1' }))).toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT_ID: '1', DSH_SUPERAGENT_GITLAB_SHA: '' })
    expect(values(trigger('tuitui', { groupId: 'g3' }))).toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT_ID: '2',
      DSH_SUPERAGENT_GITLAB_SSH_URL: 'ssh://git@wisgit.example:2222/team/web.git', DSH_SUPERAGENT_GITLAB_TOOLCHAIN: 'minimal' })
  })
  it('leaves every variable empty for a group no project claims and for other Sources', () => {
    for (const given of [trigger('tuitui', { groupId: 'other' }), trigger('github', { number: 1 }), undefined])
      expect(values(given)).toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT_ID: '', DSH_SUPERAGENT_GITLAB_SSH_URL: '', DSH_SUPERAGENT_GITLAB_REPO_URL: '' })
  })
  it('never resolves a group that two projects both claim, so no ticket lands in the wrong repository', () => {
    const shared: GitlabConfig = { ...config, projects: [{ projectId: '1', groups: 'g1', events: '' }, { projectId: '2', groups: 'g1', events: '' }] }
    expect(gitlabKind.environment!.values({ deployment: undefined as never, config: shared, trigger: trigger('tuitui', { groupId: 'g1' }) }))
      .toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT_ID: '' })
  })
})

describe('a stored GitLab configuration from before a field was retired', () => {
  it('still loads, and the retired key is gone from what is read', () => {
    const stored = { apiBaseUrl: 'https://wisgit.example/api/v4', webhookSecretEnv: 'X', readTokenEnv: 'Y',
      projects: [{ projectId: '1', groups: 'g1', events: '', autofix: 'on', repairable: 'compile,unit_test' }] }
    const parsed = gitlabKind.schema.parse(stored) as GitlabConfig
    expect(parsed.projects[0]).toEqual({ projectId: '1', groups: 'g1', events: '', autofix: 'on' })
    // An unknown key that was never ours is still refused: only retired ones are forgiven.
    expect(() => gitlabKind.schema.parse({ ...stored, projects: [{ projectId: '1', groups: 'g1', events: '', surprise: 'x' }] })).toThrow()
  })
})
