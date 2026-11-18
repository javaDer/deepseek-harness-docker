import { describe, expect, it, vi } from 'vitest'
import type { Trigger } from '../src/core/index.ts'
import { checkGlabArgs, glabTarget, glabTokenEnv, runGlab, type GlabHost } from '../src/app/gitlab-cli.ts'
import type { GitlabConfig } from '../src/sources/gitlab.ts'

const config: GitlabConfig = { apiBaseUrl: 'https://wisgit.example/api/v4', webhookSecretEnv: 'X', readTokenEnv: 'Y', projects: [
  { projectId: '1', groups: 'g1', events: '', sshUrl: 'ssh://git@wisgit.example:2222/team/app.git' },
  { projectId: '2', groups: 'g2,g3', events: '', repoUrl: 'https://wisgit.example/team/web.git' },
  { projectId: '3', groups: 'g1', events: '' },
] }
const trigger = (source: string, meta: Record<string, unknown>): Trigger =>
  ({ id: `t-${source}`, source, threads: [{ source, id: 'x' }], actor: { source, id: 'a' }, human: true, at: '2026-11-06T00:00:00Z', text: '', meta })

describe('glab arguments', () => {
  it('lets the model compose glab\'s issue, CI and MR-reading commands, and nothing outside them', () => {
    // The model composes any command of the groups it works in; a subcommand glab adds later needs no change here.
    for (const args of [['issue', 'list', '--search', 'Pipeline #88'], ['issue', 'create', '-t', 'CI 失败', '-d', 'x', '-l', 'ci-failure,compile', '--no-editor', '-y'],
      ['issue', 'note', '7', '-m', 'again'], ['issue', 'update', '7', '--label', 'runner'], ['issue', 'a-command-glab-adds-next-year'], ['ci', 'status'], ['ci', 'trace', '123'],
      ['ci', 'list'], ['ci', 'retry', '5'], ['mr', 'view', '3'], ['mr', 'diff', '3'], ['mr', 'note', '3', '-m', 'x'], ['label', 'list'], ['issue']])
      expect(checkGlabArgs(args), args.join(' ')).toBeUndefined()
    // Whole groups that reach beyond the ticket's project or the credential itself are refused, whatever their subcommand.
    for (const group of ['api', 'auth', 'config', 'repo', 'variable', 'token', 'ssh-key', 'gpg-key', 'alias', 'cluster', 'user', 'duo', 'opentofu', 'stack', 'deploy-key', 'securefile', 'runner', 'mcp', 'unknown-group'])
      expect(checkGlabArgs([group, 'list']), group).toMatch(/not permitted/)
    expect(checkGlabArgs([])).toMatch(/needs/)
    // Merging and approving move code toward release: they stay out because the token's role cannot be trusted to be the only wall.
    for (const args of [['mr', 'merge', '3'], ['mr', 'approve', '3'], ['mr', 'rebase', '3'], ['mr', 'create'], ['mr', 'delete', '3'], ['mr', 'close', '3'], ['mr', 'revoke', '3']])
      expect(checkGlabArgs(args), args.join(' ')).toMatch(/not permitted/)
  })
  it('refuses every way of naming another repository, group, host or token', () => {
    for (const flag of [['--repo', 'a/b'], ['-R', 'a/b'], ['--repo=a/b'], ['-Ra/b'], ['--group', 'g'], ['-g', 'g'], ['--hostname', 'h'], ['--token', 't']])
      expect(checkGlabArgs(['issue', 'list', ...flag]), flag.join(' ')).toMatch(/not permitted/)
    expect(checkGlabArgs(['issue', 'list', '--', '--repo', 'a/b'])).toMatch(/not permitted/)
    expect(checkGlabArgs(['issue', 'list', 'x'.repeat(5000)])).toMatch(/too long/)
  })
})

describe('the project a ticket works on', () => {
  it('is found from the pipeline\'s Project ID or the TuiTui group, and names its own token variable', () => {
    expect(glabTarget(config, trigger('gitlab', { projectId: '1' }))).toEqual({ projectId: '1', path: 'team/app', host: 'wisgit.example', tokenEnv: 'GITLAB_TOKEN_1' })
    expect(glabTarget(config, trigger('tuitui', { groupId: 'g3' }))).toEqual({ projectId: '2', path: 'team/web', host: 'wisgit.example', tokenEnv: 'GITLAB_TOKEN_2' })
    expect(glabTokenEnv('603')).toBe('GITLAB_TOKEN_603')
  })
  it('is none for a group two projects claim, an unknown group, other Sources, and a project without a repository URL', () => {
    for (const given of [trigger('tuitui', { groupId: 'g1' }), trigger('tuitui', { groupId: 'zz' }), trigger('github', { number: 1 }), trigger('gitlab', { projectId: '3' }), undefined])
      expect(glabTarget(config, given)).toBeUndefined()
  })
})

describe('running glab for a ticket', () => {
  const setup = (given: Trigger | undefined, output = 'ok') => {
    process.env.GITLAB_TOKEN_1 = 'secret-one'; process.env.GITLAB_TOKEN_2 = 'secret-two'; delete process.env.GITLAB_TOKEN_3
    process.env.MODEL_API_KEY = 'host-model-key'
    const run = vi.fn(async () => ({ code: 0, output, timedOut: false, missing: false }))
    const host: GlabHost = { run, gitlab: { config: <C extends Record<string, unknown>>() => config as unknown as C,
      triggers: { get: () => given, latest: () => undefined }, tickets: { get: () => ({ id: 'tk', origin: { triggerId: 't', triggerIds: ['t'] } }) as never } } as unknown as GlabHost['gitlab'] }
    return { host, run }
  }
  it('pins the host, the repository and that project\'s own token, and nothing else of the host environment', async () => {
    const { host, run } = setup(trigger('tuitui', { groupId: 'g2' }))
    await expect(runGlab(host, 'tk', ['issue', 'list'])).resolves.toMatchObject({ status: 'done', exitCode: 0 })
    const [argv, cwd, env] = run.mock.calls[0] as unknown as [string[], string, Record<string, string>]
    expect(argv).toEqual(['glab', 'issue', 'list'])
    expect(env).toMatchObject({ GITLAB_TOKEN: 'secret-two', GITLAB_HOST: 'wisgit.example', GITLAB_REPO: 'team/web', GLAB_NO_PROMPT: '1' })
    expect(Object.keys(env).filter(name => /^(MODEL|TUITUI|GITHUB|GITLAB_(WEBHOOK|READ|WRITE))/.test(name) || name === 'GITLAB_TOKEN_2')).toEqual([])
    expect(env.GLAB_CONFIG_DIR).toBeTruthy()
    expect(cwd).not.toContain('work')
  })
  it('gives two projects two tokens, so a ticket can never act with another project\'s credential', async () => {
    const one = setup(trigger('gitlab', { projectId: '1' })), two = setup(trigger('gitlab', { projectId: '2' }))
    await runGlab(one.host, 'tk', ['issue', 'list']); await runGlab(two.host, 'tk', ['issue', 'list'])
    expect((one.run.mock.calls[0] as unknown as [string[], string, Record<string, string>])[2]).toMatchObject({ GITLAB_TOKEN: 'secret-one', GITLAB_REPO: 'team/app' })
    expect((two.run.mock.calls[0] as unknown as [string[], string, Record<string, string>])[2]).toMatchObject({ GITLAB_TOKEN: 'secret-two', GITLAB_REPO: 'team/web' })
  })
  it('runs nothing for a refused command, a ticket of no project, or a project without a token, and says what to ask the operator for', async () => {
    const a = setup(trigger('gitlab', { projectId: '1' }))
    await expect(runGlab(a.host, 'tk', ['mr', 'merge', '1'])).resolves.toMatchObject({ status: 'refused' })
    const b = setup(trigger('github', {}))
    await expect(runGlab(b.host, 'tk', ['issue', 'list'])).resolves.toMatchObject({ status: 'refused', reason: expect.stringContaining('no configured GitLab project') })
    const c = setup(trigger('tuitui', { groupId: 'g2' })); delete process.env.GITLAB_TOKEN_2
    await expect(runGlab(c.host, 'tk', ['issue', 'list'])).resolves.toMatchObject({ status: 'refused', reason: expect.stringContaining('GITLAB_TOKEN_2') })
    expect(a.run.mock.calls.length + b.run.mock.calls.length + c.run.mock.calls.length).toBe(0)
  })
  it('keeps the token out of what it returns, bounds the output and reports a failing command as a result, not a crash', async () => {
    const { host } = setup(trigger('gitlab', { projectId: '1' }), `Authorization: secret-one ${'x'.repeat(300_000)}`)
    const result = await runGlab(host, 'tk', ['issue', 'list'])
    expect(result).toMatchObject({ status: 'done' })
    expect(JSON.stringify(result)).not.toContain('secret-one')
    expect(JSON.stringify(result).length).toBeLessThan(120_000)
    const failing: GlabHost = { ...host, run: async () => ({ code: 1, output: 'HTTP 403 Forbidden', timedOut: false, missing: false }) }
    await expect(runGlab(failing, 'tk', ['issue', 'create', '-t', 'x'])).resolves.toMatchObject({ status: 'done', exitCode: 1, output: expect.stringContaining('403') })
    const absent: GlabHost = { ...host, run: async () => ({ code: null, output: '', timedOut: false, missing: true }) }
    await expect(runGlab(absent, 'tk', ['issue', 'list'])).resolves.toMatchObject({ status: 'refused', reason: expect.stringContaining('glab is not installed') })
  })
})
