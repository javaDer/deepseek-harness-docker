import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, Ticket, Trigger } from '../src/core/index.ts'
import { checkChange, deliver, evidenceKind, guardWrite, protectedPath, Refused, testCounts, toolEnv, verify, type GitlabDeliveryHost } from '../src/app/gitlab-delivery.ts'
import { decideApproval, GITLAB_KV, MAX_FIX_ATTEMPTS, type GitlabTicket } from '../src/sources/gitlab-records.ts'
import type { GitlabConfig, GitlabProject } from '../src/sources/gitlab.ts'
import { gitEnv } from './fixtures/git.ts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }) as NodeJS.ProcessEnv, encoding: 'utf8' }).trim()
const commit = (cwd: string, message: string) => sh(cwd, '-c', 'user.name=Agent', '-c', 'user.email=agent@example.com', 'commit', '-qam', message)
// The verification fails like a Maven unit test until `fixed` exists in calc.js.
const CHECK = `const ok = require('fs').readFileSync('calc.js', 'utf8').includes('fixed');
console.log(ok ? 'Tests run: 3, Failures: 0, Errors: 0, Skipped: 1' : 'Tests run: 3, Failures: 1, Errors: 0, Skipped: 0\\nAssertionError: expected 2');
process.exit(ok ? 0 : 1)`

interface World { host: GitlabDeliveryHost; state: Map<string, unknown>; notices: OutboundMessage[]; bound: unknown[]; calls: { method: string; url: string; token: string; body?: unknown }[]; workspace: string; origin: string; sha: string; ticket: Ticket }
function world(options: { project?: Partial<GitlabProject>; projectId?: string; ticketId?: string; mrs?: () => unknown[]; post?: () => Promise<Response>; files?: Record<string, string> } = {}): World {
  const projectId = options.projectId ?? '42', ticketId = options.ticketId ?? `ticket-${projectId}-aaaaaaaaaaaa`
  const root = mkdtempSync(join(tmpdir(), 'gitlab-delivery-'))
  const origin = join(root, 'origin.git'), work = join(root, 'work'), workspace = join(work, 'fix')
  mkdirSync(work)
  execFileSync('git', ['init', '-q', '--bare', origin], { env: gitEnv() as NodeJS.ProcessEnv })
  execFileSync('git', ['clone', '-q', `file://${origin}`, workspace], { env: gitEnv() as NodeJS.ProcessEnv, stdio: 'ignore' })
  writeFileSync(join(workspace, 'calc.js'), 'module.exports = 1\n')
  writeFileSync(join(workspace, 'check.js'), CHECK)
  for (const [name, text] of Object.entries(options.files ?? {})) writeFileSync(join(workspace, name), text)
  sh(workspace, 'add', '.')
  commit(workspace, 'init')
  sh(workspace, 'push', '-q', 'origin', 'HEAD:master')
  const sha = sh(workspace, 'rev-parse', 'HEAD')
  const project: GitlabProject = { projectId, groups: 'g1', events: '', autofix: 'on', fullRefs: 'master', repoUrl: `file://${origin}`, writeTokenEnv: `WRITE_TOKEN_${projectId}`,
    delivery: 'draft', verify: 'node check.js', toolchain: 'node24', ...options.project }
  process.env[`WRITE_TOKEN_${projectId}`] = `secret-write-${projectId}`
  process.env.GITLAB_READ_TEST = 'secret-read'
  const config: GitlabConfig = { apiBaseUrl: 'https://wisgit.qihoo.net/api/v4', webhookSecretEnv: 'X', readTokenEnv: 'GITLAB_READ_TEST', projects: [project] }
  const trigger: Trigger = { id: 'trigger-1', source: 'gitlab', threads: [{ source: 'gitlab', id: `${projectId}:ref:master` }], actor: { source: 'gitlab', id: '' }, human: false,
    at: new Date().toISOString(), text: 'failed', meta: { projectId, pipelineId: '900', ref: 'master', sha, jobIds: ['7'], eventId: 'evt-1', groupId: 'g1' } }
  const ticket = { id: ticketId, title: 'fix', origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, createdAt: new Date().toISOString(), execution: { name: 'fix', directory: workspace, assignment: '' } } as unknown as Ticket
  const state = new Map<string, unknown>(), notices: OutboundMessage[] = [], bound: unknown[] = []
  const calls: World['calls'] = []
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({ method: init?.method ?? 'GET', url: String(url), token: headers['private-token'] ?? '', ...init?.body ? { body: JSON.parse(String(init.body)) } : {} })
    if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify(options.mrs?.() ?? []), { status: 200 })
    return options.post ? options.post() : new Response(JSON.stringify({ iid: 5, web_url: `https://wisgit.qihoo.net/p/${projectId}/-/merge_requests/5` }), { status: 201 })
  }) as unknown as typeof fetch
  const host: GitlabDeliveryHost = {
    executionRoot: work, fetcher,
    gitlab: {
      config: <C extends Record<string, unknown>>() => config as unknown as C,
      state: { get: <V>(name: string) => state.get(name) as V | undefined, set: (name: string, value: unknown) => { if (value === undefined) state.delete(name); else state.set(name, value) }, keys: () => [] },
      atomic: work => work(),
      tickets: { get: id => id === ticketId ? ticket : undefined, open: () => [ticket], bindThread: (...args) => { bound.push(args) }, threadClosed: () => {}, retry: () => ticket, stop: () => ticket },
      triggers: { get: id => id === trigger.id ? trigger : undefined, latest: () => undefined },
    } as GitlabDeliveryHost['gitlab'],
  }
  return { host, state, notices, bound, calls, workspace, origin, sha, ticket }
}
const fix = (w: World, file = 'calc.js', text = 'module.exports = 2 // fixed\n') => { writeFileSync(join(w.workspace, file), text); sh(w.workspace, 'add', '.'); commit(w.workspace, 'fix') }
const input = { summary: 'Fix calc', impact: 'calc.js only', risk: 'Low', rollback: 'Revert the commit' }
const record = (w: World) => w.state.get(GITLAB_KV.ticket(w.ticket.id)) as GitlabTicket

describe('GitLab write Policy', () => {
  it('allows only Draft MR creation from a fix branch and MR notes, in the ticket\'s own project', () => {
    expect(() => guardWrite('42', 'POST', 'projects/42/merge_requests', { source_branch: 'ai/fix-1', title: 'Draft: fix' })).not.toThrow()
    expect(() => guardWrite('42', 'POST', 'projects/42/merge_requests/5/notes', { body: 'x' })).not.toThrow()
    expect(() => guardWrite('42', 'PUT', 'projects/42/merge_requests/5/merge')).toThrow(Refused)
    expect(() => guardWrite('42', 'POST', 'projects/42/merge_requests/5/merge')).toThrow('not permitted')
    expect(() => guardWrite('42', 'POST', 'projects/42/merge_requests/5/approve')).toThrow('not permitted')
    expect(() => guardWrite('42', 'POST', 'projects/42/protected_branches', {})).toThrow('not permitted')
    expect(() => guardWrite('42', 'POST', 'projects/42/variables', {})).toThrow('not permitted')
    expect(() => guardWrite('42', 'POST', 'projects/43/merge_requests', { source_branch: 'ai/fix-1', title: 'Draft: fix' })).toThrow('own project')
    expect(() => guardWrite('42', 'POST', 'projects/42/merge_requests', { source_branch: 'main', title: 'Draft: fix' })).toThrow('ai/fix- branch')
    expect(() => guardWrite('42', 'POST', 'projects/42/merge_requests', { source_branch: 'ai/fix-1', title: 'fix' })).toThrow('Draft')
    expect(() => guardWrite('42', 'POST', 'projects/42/merge_requests', { source_branch: 'ai/fix-1', title: 'Draft: fix', merge_when_pipeline_succeeds: true })).toThrow('merge')
  })
  it('refuses CI, migration, Nacos and production changes, DDL, and deleted or skipped tests', () => {
    expect(protectedPath('.gitlab-ci.yml')).toBe(true)
    expect(protectedPath('ci/.gitlab-ci.yml')).toBe(true)
    expect(protectedPath('src/main/resources/db/migration/V2__add.sql')).toBe(true)
    expect(protectedPath('src/main/resources/bootstrap.yml')).toBe(true)
    expect(protectedPath('config/nacos-prod.yaml')).toBe(true)
    expect(protectedPath('src/main/resources/application-prod.yml')).toBe(true)
    expect(protectedPath('src/main/java/App.java')).toBe(false)
    expect(protectedPath('deploy/values.yaml', ['deploy/**'])).toBe(true)
    expect(checkChange([{ status: 'M', path: 'src/App.java' }], '+int a = 1;')).toEqual([])
    expect(checkChange([{ status: 'D', path: 'src/test/java/AppTest.java' }], '')).toEqual(['deleted test src/test/java/AppTest.java'])
    expect(checkChange([{ status: 'M', path: 'src/Dao.java' }], '+ jdbc.execute("ALTER TABLE users ADD COLUMN age int")')).toEqual(['DDL statement'])
    expect(checkChange([{ status: 'M', path: 'src/Cfg.java' }], '+ configService.publishConfig(id, group, content) // nacos')).toEqual(['Nacos configuration publication'])
    expect(checkChange([{ status: 'M', path: 'src/AppTest.java' }], '+  @Disabled\n')).toEqual(['skipped or disabled test'])
    expect(checkChange([{ status: 'M', path: 'a.spec.ts' }], '+ it.skip("x", () => {})')).toEqual(['skipped or disabled test'])
  })
  it('separates functional failures from environment, toolchain, credential, test-data and timeout failures', () => {
    const run = (code: number | null, output: string, extra = {}) => ({ code, output, timedOut: false, missing: false, ...extra })
    expect(evidenceKind(run(0, 'ok'))).toBe('passed')
    expect(evidenceKind(run(1, 'Tests run: 1, Failures: 1, Errors: 0, Skipped: 0'))).toBe('functional')
    expect(evidenceKind(run(127, 'sh: mvn: command not found'))).toBe('environment')
    // Debian's /bin/sh is dash, which reports a missing command in its own words.
    expect(evidenceKind(run(127, 'sh: 1: mvn: not found'))).toBe('environment')
    expect(evidenceKind(run(1, 'fatal: Authentication failed for https://x'))).toBe('credential')
    expect(evidenceKind(run(1, 'ERROR: relation "users" does not exist'))).toBe('test_data')
    expect(evidenceKind(run(null, '', { missing: true }))).toBe('toolchain')
    expect(evidenceKind(run(null, '', { timedOut: true }))).toBe('timeout')
    expect(testCounts('Tests run: 10, Failures: 1, Errors: 1, Skipped: 2')).toEqual({ passed: 6, failed: 2, skipped: 2 })
    expect(testCounts('Tests:       1 failed, 2 skipped, 7 passed, 10 total')).toEqual({ passed: 7, failed: 1, skipped: 2 })
    expect(testCounts('===== 1 failed, 4 passed, 1 skipped in 0.1s =====')).toEqual({ passed: 4, failed: 1, skipped: 1 })
  })
})

describe('GitLab RED / FIX / GREEN and Draft MR delivery', () => {
  beforeEach(() => { vi.useRealTimers() })
  afterEach(() => { for (const name of Object.keys(process.env)) if (name.startsWith('WRITE_TOKEN_')) delete process.env[name] })

  it('records real RED and GREEN evidence, pushes the fix branch and opens one Draft MR', async () => {
    const w = world()
    await expect(verify(w.host, w.ticket.id, 'green')).resolves.toMatchObject({ status: 'rejected', reason: expect.stringContaining('committed fix') })
    const red = await verify(w.host, w.ticket.id, 'red')
    expect(red).toMatchObject({ status: 'recorded', evidence: { phase: 'red', exitCode: 1, kind: 'functional', sha: w.sha, counts: { failed: 1 }, toolchain: 'node24' } })
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'rejected', reason: expect.stringContaining('GREEN') })
    writeFileSync(join(w.workspace, 'calc.js'), 'module.exports = 2 // fixed\n')
    await expect(verify(w.host, w.ticket.id, 'green')).resolves.toMatchObject({ status: 'rejected', reason: expect.stringContaining('committed fix') })
    sh(w.workspace, 'add', '.'); commit(w.workspace, 'fix')
    const green = await verify(w.host, w.ticket.id, 'green')
    expect(green).toMatchObject({ status: 'recorded', evidence: { phase: 'green', exitCode: 0, kind: 'passed', counts: { passed: 2, failed: 0, skipped: 1 } } })
    const head = sh(w.workspace, 'rev-parse', 'HEAD')
    const result = await deliver(w.host, w.ticket.id, input)
    expect(result).toMatchObject({ status: 'delivered', iid: '5', reused: false })
    expect(sh(w.origin, 'rev-parse', `refs/heads/ai/fix-${w.ticket.id.slice(0, 12)}`)).toBe(head)
    const posts = w.calls.filter(call => call.method === 'POST')
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({ url: 'https://wisgit.qihoo.net/api/v4/projects/42/merge_requests', token: 'secret-write-42',
      body: { source_branch: `ai/fix-${w.ticket.id.slice(0, 12)}`, target_branch: 'master', title: expect.stringMatching(/^Draft:/) } })
    const description = String((posts[0]!.body as { description: string }).description)
    for (const heading of ['任务来源', '关联工单', 'RED 证据', 'FIX 证据', 'GREEN 证据', '风险', '回滚说明', '人工审核要求']) expect(description).toContain(heading)
    expect(description).toContain(w.sha)
    expect(description).toContain(head)
    expect(record(w)).toMatchObject({ mrIid: '5', branch: `ai/fix-${w.ticket.id.slice(0, 12)}`, commit: head, red: { sha: w.sha }, green: { sha: head } })
    expect(record(w).operation).toBeUndefined()
    expect(w.bound).toEqual([[w.ticket.id, { source: 'gitlab', id: '42:mr:5' }, true]])
    // Tools only answer the Worker; people hear of the result from the Router (Worker 不直接与人交互).
    expect(w.notices).toEqual([])
    // Neither the read nor the write token reaches the verification command's environment or evidence.
    expect(JSON.stringify(record(w))).not.toContain('secret-')
  })
  it('reconciles a timed-out MR create with GitLab instead of creating a second MR', async () => {
    let created = false
    const w = world({ mrs: () => created ? [{ iid: 8, web_url: 'https://wisgit.qihoo.net/p/42/-/merge_requests/8' }] : [],
      post: async () => { created = true; throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) } })
    await verify(w.host, w.ticket.id, 'red'); fix(w); await verify(w.host, w.ticket.id, 'green')
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'delivered', iid: '8' })
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'delivered', iid: '8', reused: true })
    expect(w.calls.filter(call => call.method === 'POST' && call.url.endsWith('/merge_requests'))).toHaveLength(1)
  })
  it('reports blocked, not delivered, when a create fails and GitLab has no MR', async () => {
    const w = world({ post: async () => new Response('{}', { status: 500 }) })
    await verify(w.host, w.ticket.id, 'red'); fix(w); await verify(w.host, w.ticket.id, 'green')
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'blocked' })
    expect(record(w).operation).toMatchObject({ kind: 'create_mr' })
  })
  it('refuses a fix that edits CI configuration', async () => {
    const w = world()
    await verify(w.host, w.ticket.id, 'red')
    writeFileSync(join(w.workspace, '.gitlab-ci.yml'), 'test: { script: [true] }\n')
    writeFileSync(join(w.workspace, 'calc.js'), 'module.exports = 2 // fixed\n')
    sh(w.workspace, 'add', '.'); commit(w.workspace, 'weaken ci')
    await verify(w.host, w.ticket.id, 'green')
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'rejected', reason: expect.stringContaining('protected file .gitlab-ci.yml') })
    expect(w.calls.filter(call => call.method === 'POST')).toHaveLength(0)
  })
  it('refuses DDL and Nacos changes', async () => {
    const w = world()
    await verify(w.host, w.ticket.id, 'red')
    fix(w, 'calc.js', 'module.exports = 2 // fixed\ndb.run("DROP TABLE users")\n')
    await verify(w.host, w.ticket.id, 'green')
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'rejected', reason: expect.stringContaining('DDL') })
  })
  it('never counts an environment failure as RED and blocks it', async () => {
    const w = world({ project: { verify: 'sh -c echo_missing_tool' } })
    writeFileSync(join(w.workspace, 'check.sh'), '')
    const red = await verify(w.host, w.ticket.id, 'red')
    expect(red).toMatchObject({ status: 'blocked', evidence: { kind: 'environment' } })
    expect(record(w).red?.kind).toBe('environment')
    fix(w); await verify(w.host, w.ticket.id, 'green')
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'rejected', reason: expect.stringContaining('RED') })
  })
  it('stops every kind of non-code failure at RED, since no classifier upstream sends only code failures any more', async () => {
    // Each is what a runner, network, credential or data fault looks like in a verification's real output.
    // A command is split on whitespace and run without a shell, so each fault is a script file that writes what it would really print.
    const cases: [string, string, number][] = [
      ['environment', 'bash: mvn: command not found', 127], ['environment', 'Could not resolve host: nexus.internal', 1],
      ['credential', 'remote: HTTP Basic: Access denied', 1], ['credential', '401 Unauthorized', 1], ['test_data', 'ERROR: relation users does not exist', 1],
    ]
    for (const [kind, line, code] of cases) {
      // The fault is part of the commit the pipeline failed on, as a real one would be.
      const w = world({ project: { verify: 'node fault.js' }, files: { 'fault.js': `console.error(${JSON.stringify(line)}); process.exit(${code})\n` } })
      const verifyCommand = line
      const red = await verify(w.host, w.ticket.id, 'red')
      expect(red, verifyCommand).toMatchObject({ status: 'blocked', evidence: { kind } })
      // With no functional RED, nothing may be delivered, however the worker changes the code afterwards.
      fix(w)
      await expect(deliver(w.host, w.ticket.id, input), verifyCommand).resolves.toMatchObject({ status: 'rejected', reason: expect.stringContaining('RED') })
      expect(w.calls.filter(call => call.method === 'POST'), verifyCommand).toHaveLength(0)
    }
    // A real test failure still counts, so the gate lets through exactly what it should.
    const w = world()
    await expect(verify(w.host, w.ticket.id, 'red')).resolves.toMatchObject({ status: 'recorded', evidence: { kind: 'functional' } })
  })
  it('blocks a missing toolchain instead of falling back to a global one', async () => {
    const w = world({ project: { toolchain: 'jdk8-maven' } })
    w.host = { ...w.host, hostEnv: { PATH: process.env.PATH } }
    await expect(verify(w.host, w.ticket.id, 'red')).resolves.toMatchObject({ status: 'blocked', reason: expect.stringContaining('JAVA8_HOME') })
  })
  it('points Maven at a writable home and an executable temp directory, which passwd and a noexec /tmp do not give', () => {
    const home = mkdtempSync(join(tmpdir(), 'maven-home-'))
    const env = toolEnv({ hostEnv: { PATH: '/usr/bin', HOME: home, JAVA21_HOME: '/opt/jdk21' } } as never, 'jdk21-maven') as Record<string, string>
    expect(env.MAVEN_OPTS).toBe(`-Duser.home=${home} -Djansi.tmpdir=${home}/.cache/jansi`)
    expect(existsSync(`${home}/.cache/jansi`)).toBe(true)
    expect((toolEnv({ hostEnv: { PATH: '/usr/bin', HOME: home } } as never, 'minimal') as Record<string, string>).MAVEN_OPTS).toBeUndefined()
  })
  it('stops after the maximum number of failed GREEN attempts', async () => {
    const w = world()
    await verify(w.host, w.ticket.id, 'red')
    for (let attempt = 1; attempt <= MAX_FIX_ATTEMPTS; attempt++) {
      fix(w, "calc.js", `module.exports = ${attempt + 10}\n`)
      const result = await verify(w.host, w.ticket.id, 'green')
      expect(result.status).toBe(attempt < MAX_FIX_ATTEMPTS ? 'rejected' : 'attempts_exhausted')
    }
    await expect(verify(w.host, w.ticket.id, 'green')).resolves.toMatchObject({ status: 'attempts_exhausted' })
    expect(w.notices).toEqual([])
  })
  it('refuses a workspace whose origin is not the project repository', async () => {
    const w = world()
    sh(w.workspace, 'remote', 'set-url', 'origin', 'https://wisgit.qihoo.net/other/project.git')
    await expect(verify(w.host, w.ticket.id, 'red')).rejects.toThrow('origin')
  })
  it('waits for a TuiTui approval of the exact commit, which a new commit invalidates', async () => {
    const w = world({ project: { delivery: 'approval' } })
    await verify(w.host, w.ticket.id, 'red'); fix(w); await verify(w.host, w.ticket.id, 'green')
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'approval_required', reason: expect.stringContaining(`/approve ${w.ticket.id}`) })
    decideApproval(w.host.gitlab.state, w.ticket.id, 'alice', 'approved')
    fix(w, 'calc.js', 'module.exports = 3 // fixed\n')
    await verify(w.host, w.ticket.id, 'green')
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'approval_required', reason: expect.stringContaining('stale') })
    decideApproval(w.host.gitlab.state, w.ticket.id, 'alice', 'approved')
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'delivered' })
  })
  it('keeps concurrent tickets of two projects on their own workspace, token and project', async () => {
    const a = world({ projectId: '42' }), b = world({ projectId: '77' })
    await Promise.all([a, b].map(async w => { await verify(w.host, w.ticket.id, 'red'); fix(w); await verify(w.host, w.ticket.id, 'green') }))
    const results = await Promise.all([deliver(a.host, a.ticket.id, input), deliver(b.host, b.ticket.id, input)])
    expect(results.map(result => result.status)).toEqual(['delivered', 'delivered'])
    expect(a.calls.filter(call => call.method === 'POST').map(call => [call.url, call.token])).toEqual([['https://wisgit.qihoo.net/api/v4/projects/42/merge_requests', 'secret-write-42']])
    expect(b.calls.filter(call => call.method === 'POST').map(call => [call.url, call.token])).toEqual([['https://wisgit.qihoo.net/api/v4/projects/77/merge_requests', 'secret-write-77']])
    // Ticket A cannot act on project B's workspace: its record names project 42, and B's workspace has another origin.
    a.ticket.execution!.directory = b.workspace
    await expect(verify(a.host, a.ticket.id, 'red')).rejects.toThrow()
  })
  it('does nothing on GitLab when delivery is off', async () => {
    const w = world({ project: { delivery: 'off' } })
    await expect(deliver(w.host, w.ticket.id, input)).resolves.toMatchObject({ status: 'blocked', reason: expect.stringContaining('off') })
    expect(w.calls).toHaveLength(0)
  })
})
