import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Engine, type Executor, type Trigger } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { sourceContextOf } from '../src/app/source-context.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { settingsPolicy } from '../src/policy.ts'
import { gitlabKind, handleGitlabWebhook, redactPayload, type GitlabConfig } from '../src/sources/gitlab.ts'
import { receiveTuiTuiEvent, redactSecret, tuituiKind, type TuiTuiConfig } from '../src/sources/tuitui.ts'
import { drain, inboxKey } from '../src/sources/inbox.ts'
import { pipelineTriggerId } from '../src/sources/gitlab-pipeline.ts'
import { GITLAB_KV, requestApproval, type AuditEvent } from '../src/sources/gitlab-records.ts'
import type { SourceContext } from '../src/sources/host.ts'

const gitlabConfig: GitlabConfig = { apiBaseUrl: 'https://wisgit.qihoo.net/api/v4', webhookSecretEnv: 'FLOW_GITLAB_SECRET', readTokenEnv: 'FLOW_GITLAB_READ',
  projects: [
    { projectId: '42', groups: 'g1', events: '', autofix: 'on', fullRefs: 'master', fullSources: 'push', approvers: 'alice', delivery: 'approval' },
    { projectId: '43', groups: 'g1', events: '', autofix: 'off' },
  ] }
const tuituiConfig: TuiTuiConfig = { appid: 'app', secretEnv: 'FLOW_TUITUI_SECRET', sendBaseUrl: 'https://alarm.im.qihoo.net', websocketUrl: 'wss://alarm.im.qihoo.net/callback/ws', groups: [{ groupId: 'g1' }] }
process.env.FLOW_GITLAB_SECRET = 'hook-secret'

/** A real SQLite Store, Source registry, Policy and Engine, with the Sources' contexts built as the Runtime builds them. */
function system(path = join(mkdtempSync(join(tmpdir(), 'gitlab-flow-')), 'db.sqlite'), receive?: (trigger: Trigger) => unknown) {
  const store = new Store(path)
  if (!store.settings().sources.gitlab) store.saveSettings({ sources: { gitlab: { enabled: true, config: gitlabConfig }, tuitui: { enabled: true, config: tuituiConfig } },
    eval: { mode: 'auto' }, policy: { sources: { gitlab: { allowed: [], admission: { 42: { unlistedUnaddressed: 'inferred' } } }, tuitui: { allowed: [{ id: 'alice' }, { id: 'mallory' }] } } } })
  const sources = new SourceRegistry(() => store.settings())
  sources.register(gitlabKind); sources.register(tuituiKind)
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const outbox = { send: (message: Parameters<Store['receipts']['add']>[0]) => { store.receipts.add(message) }, status: (id: string) => store.receipts.get(id)?.status, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor: { request: vi.fn() }, executor, outbox })
  const deps = { store, engine, outbox, commands: undefined as never, sources, deployment: undefined as never, ready: Promise.resolve(), configured: () => true,
    receive: receive ?? ((trigger: Trigger) => engine.receive(trigger)) }
  const gitlab = sourceContextOf(deps as never, { kind: 'gitlab', health: [] })
  const tuitui = sourceContextOf(deps as never, { kind: 'tuitui', health: [] })
  return { store, engine, sources, gitlab, tuitui, path }
}
const pipeline = (overrides: Record<string, unknown> = {}, builds: Record<string, unknown>[] = [{ id: 7, name: 'unit', stage: 'test', status: 'failed', failure_reason: 'script_failure' }]) => ({
  object_kind: 'pipeline', project: { id: 42, path_with_namespace: 'team/app', web_url: 'https://wisgit.qihoo.net/team/app' },
  object_attributes: { id: 900, ref: 'master', sha: 'abc123', source: 'push', status: 'failed', stages: ['test'], url: 'https://wisgit.qihoo.net/team/app/-/pipelines/900', ...overrides }, builds })
const headers = (uuid: string, token = 'hook-secret') => ({ 'x-gitlab-token': token, 'x-gitlab-event': 'Pipeline Hook', 'x-gitlab-event-uuid': uuid })
const noTrace = vi.fn(async () => new Response('Tests run: 4, Failures: 1, Errors: 0, Skipped: 0', { status: 200 })) as unknown as typeof fetch
const hook = (ctx: SourceContext, uuid: string, body: unknown, token?: string) => handleGitlabWebhook(ctx, headers(uuid, token), body, JSON.stringify(body), noTrace)

describe('GitLab pipeline → Ticket intake', () => {
  it('turns a full pipeline failure into one admissible Trigger, however often GitLab redelivers it', async () => {
    const { store, gitlab, sources } = system()
    await expect(hook(gitlab, 'evt-1', pipeline())).resolves.toMatchObject({ status: 202, body: { autofix: { kind: 'triggered' } } })
    await expect(hook(gitlab, 'evt-1', pipeline())).resolves.toMatchObject({ body: { duplicate: true } })
    // A second failure event of the same commit (such as a retried pipeline) does not start a second ticket.
    await hook(gitlab, 'evt-2', pipeline({ id: 901 }))
    const id = pipelineTriggerId('42', 'abc123')
    const trigger = store.triggers.get(id)!
    expect(trigger).toMatchObject({ source: 'gitlab', meta: { projectId: '42', pipelineId: '900', intent: 'fix' } })
    expect(trigger.meta).not.toHaveProperty('category')
    expect(store.read.threadTriggers('gitlab:42:ref:master', 10)).toHaveLength(1)
    expect(store.threads.get('gitlab:42:ref:master')?.pending).toEqual([id])
    expect(store.get(inboxKey(id))).toBeUndefined()
    const gate = settingsPolicy(store.settings(), sources).gate(trigger, store.threads.get('gitlab:42:ref:master')!, [])
    expect(gate).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', row: '42' } })
    store.close()
  })
  it('never admits a pipeline Trigger without the project\'s admission cell, so the default denies', async () => {
    const { store, gitlab, sources } = system()
    store.saveSettings({ ...store.settings(), policy: { ...store.settings().policy, sources: { gitlab: { allowed: [], admission: {} } } } })
    await hook(gitlab, 'evt-1', pipeline())
    const trigger = store.triggers.get(pipelineTriggerId('42', 'abc123'))!
    expect(settingsPolicy(store.settings(), sources).gate(trigger, store.threads.get('gitlab:42:ref:master')!, [])).toEqual({ admissible: false, reason: 'admission_ignored' })
    store.close()
  })
  it('refuses unauthorized projects, tokens and instances, and never starts work for them', async () => {
    const { store, gitlab } = system()
    await expect(hook(gitlab, 'evt-a', pipeline(), 'wrong')).resolves.toMatchObject({ status: 403 })
    await expect(hook(gitlab, 'evt-b', { ...pipeline(), project: { id: 99, web_url: 'https://wisgit.qihoo.net/x/y' } })).resolves.toMatchObject({ status: 202, body: { ignored: 'project_not_configured' } })
    await expect(hook(gitlab, 'evt-c', { ...pipeline(), project: { id: 42, web_url: 'https://evil.example.com/team/app' } })).resolves.toMatchObject({ status: 403, body: { error: 'Untrusted GitLab instance' } })
    await expect(hook(gitlab, 'evt-d', { ...pipeline(), project: { id: 43, web_url: 'https://wisgit.qihoo.net/team/other' } })).resolves.toMatchObject({ status: 202 })
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get()?.n).toBe(0)
    store.close()
  })
  it('notifies but does not repair a pipeline that is not full', async () => {
    const { store, gitlab } = system()
    await expect(hook(gitlab, 'evt-1', pipeline({ ref: 'feature/x' }))).resolves.toMatchObject({ body: { queued: 1, autofix: { kind: 'not_full', reason: 'ref_not_full' } } })
    await expect(hook(gitlab, 'evt-2', pipeline({ source: 'merge_request_event' }))).resolves.toMatchObject({ body: { autofix: { kind: 'not_full', reason: 'source_not_full' } } })
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get()?.n).toBe(0)
    store.close()
  })
  it('hands a runner failure to the same path as any other, with GitLab\'s own reason and no verdict, and sends no BLOCKED notice of its own', async () => {
    const { store, gitlab } = system()
    const result = await hook(gitlab, 'evt-1', pipeline({}, [{ id: 7, name: 'unit', stage: 'test', status: 'failed', failure_reason: 'runner_system_failure' }]))
    expect(result.body).toMatchObject({ autofix: { kind: 'triggered' } })
    const trigger = store.triggers.get(pipelineTriggerId('42', 'abc123'))!
    expect(trigger.text).toContain('job 7 test/unit: runner_system_failure')
    expect(trigger.meta).not.toHaveProperty('category')
    // Whether it can be repaired is not decided here: the verification gates the change (tests/gitlab-delivery.spec.ts), and the group
    // is spoken to only through the Router.
    const notices = store.db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(String(row.value)) as { text: string })
    expect(notices.some(notice => notice.text.includes('BLOCKED'))).toBe(false)
    store.close()
  })
  it('keeps the Trigger of an acknowledged webhook through a failed hand-off and a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gitlab-flow-')), path = join(dir, 'db.sqlite')
    const first = system(path, () => { throw new Error('Orchestrator is stopping') })
    await expect(hook(first.gitlab, 'evt-1', pipeline())).resolves.toMatchObject({ status: 202 })
    const id = pipelineTriggerId('42', 'abc123')
    expect(first.store.triggers.get(id)).toBeUndefined()
    expect(first.store.get(inboxKey(id))).toBeDefined()
    first.store.close()
    const second = system(path)
    await expect(drain(second.gitlab)).resolves.toBe(1)
    expect(second.store.triggers.get(id)).toBeDefined()
    await expect(drain(second.gitlab)).resolves.toBe(0)
    second.store.close()
  })
  it('ends the ticket that follows an MR once GitLab reports it merged', async () => {
    const threadClosed = vi.fn()
    const { gitlab, store } = system()
    const ctx = { ...gitlab, tickets: { ...gitlab.tickets, threadClosed } }
    const body = { object_kind: 'merge_request', project: { id: 42, web_url: 'https://wisgit.qihoo.net/team/app' }, object_attributes: { iid: 5, action: 'merge', title: 'Draft: fix' } }
    await handleGitlabWebhook(ctx, { ...headers('evt-mr'), 'x-gitlab-event': 'Merge Request Hook' }, body, JSON.stringify(body), noTrace)
    expect(threadClosed).toHaveBeenCalledWith({ source: 'gitlab', id: '42:mr:5' }, 'merged', expect.any(String))
    store.close()
  })
  it('redacts secrets before payloads are captured or errors reported', () => {
    expect(redactPayload({ object_attributes: { variables: [{ key: 'DB', value: 'p@ss' }] }, token: 't', user: { private_token: 'x', name: 'a' } }))
      .toEqual({ object_attributes: { variables: [{ key: 'DB', value: '[redacted]' }] }, token: '[redacted]', user: { private_token: '[redacted]', name: 'a' } })
    process.env.FLOW_TUITUI_SECRET = 'tt-secret'
    expect(redactSecret(tuituiConfig, 'fetch failed https://alarm.im.qihoo.net/message/custom/send?appid=app&secret=tt-secret')).not.toContain('tt-secret')
    expect(redactSecret(tuituiConfig, 'wss://x/callback/ws?auth=app.zzz')).toBe('wss://x/callback/ws?auth=[redacted]')
  })
})

const frame = (id: string, text: string, user = 'alice') => JSON.stringify({ event_id: id, header: {}, body: { event: 'group_chat', data: { group_id: 'g1', at_me: true, msgid: `m-${id}`, user_account: user, timestamp: '1700000000', text } } })
const replies = (store: Store) => store.db.prepare("SELECT value FROM outbox WHERE id LIKE '%'").all().map(row => JSON.parse(String(row.value)) as { text: string })

describe('TuiTui reliable receive and commands', () => {
  it('recovers a message acknowledged just before the process crashed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tuitui-flow-')), path = join(dir, 'db.sqlite')
    const first = system(path, () => { throw new Error('crash') })
    const socket = { send: vi.fn() }
    await expect(receiveTuiTuiEvent(first.tuitui, socket, frame('e1', '@bot 修复登录'), tuituiConfig)).rejects.toThrow('crash')
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ ack: 'e1' }))
    first.store.close()
    const second = system(path)
    expect(await drain(second.tuitui)).toBe(1)
    expect(second.store.read.threadTriggers('tuitui:g1:m-e1', 5)).toHaveLength(1)
    // TuiTui redelivering the acknowledged event stores nothing twice.
    await receiveTuiTuiEvent(second.tuitui, socket, frame('e1', '@bot 修复登录'), tuituiConfig)
    expect(second.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get()?.n).toBe(1)
    second.store.close()
  })
  it('retries a stuck inbox entry when the next message arrives, without a restart', async () => {
    let failing = true
    const box: { engine?: Engine } = {}
    const { tuitui, store, engine } = system(undefined, trigger => { if (failing) throw new Error('busy'); return box.engine!.receive(trigger) })
    box.engine = engine
    const socket = { send: vi.fn() }
    await expect(receiveTuiTuiEvent(tuitui, socket, frame('s1', '@bot first'), tuituiConfig)).rejects.toThrow('busy')
    failing = false
    await receiveTuiTuiEvent(tuitui, socket, frame('s2', '@bot second'), tuituiConfig)
    expect(store.read.threadTriggers('tuitui:g1:m-s1', 5)).toHaveLength(1)
    expect(store.read.threadTriggers('tuitui:g1:m-s2', 5)).toHaveLength(1)
    expect(store.keys(inboxKey)).toEqual([])
    store.close()
  })
  it('sends no ACK when the receipt cannot be stored, so TuiTui redelivers', async () => {
    const { tuitui, store } = system()
    const socket = { send: vi.fn() }
    const broken = { ...tuitui, atomic: () => { throw new Error('disk I/O error') } }
    await expect(receiveTuiTuiEvent(broken, socket, frame('e2', '@bot hi'), tuituiConfig)).rejects.toThrow('disk')
    expect(socket.send).not.toHaveBeenCalled()
    store.close()
  })
  it('answers /help to anyone in the group and denies ticket operations to non-approvers', async () => {
    const { tuitui, store, gitlab, engine } = system()
    await hook(gitlab, 'evt-1', pipeline())
    const triggerId = pipelineTriggerId('42', 'abc123')
    const decision = engine.decide(triggerId, { kind: 'accept', title: 'Fix unit test', scope: 'unit test', reason: 'CI failed', rules: ['copy'] })
    const ticketId = decision.ticketId!
    const socket = { send: vi.fn() }
    await receiveTuiTuiEvent(tuitui, socket, frame('c1', '@bot /help', 'mallory'), tuituiConfig)
    await receiveTuiTuiEvent(tuitui, socket, frame('c2', `@bot /stop ${ticketId}`, 'mallory'), tuituiConfig)
    await receiveTuiTuiEvent(tuitui, socket, frame('c3', `@bot /task ${ticketId}`, 'alice'), tuituiConfig)
    const texts = replies(store).map(reply => reply.text)
    expect(texts.some(text => text.startsWith('可用命令'))).toBe(true)
    expect(texts.some(text => text.includes(`无权对工单 ${ticketId} 执行 /stop`))).toBe(true)
    expect(texts.some(text => text.includes(`工单 ${ticketId}：Fix unit test`) && text.includes('Pipeline：900'))).toBe(true)
    expect(store.tickets.get(ticketId)?.ended).toBeUndefined()
    // Commands never become Triggers, and each denial is audited.
    expect(store.read.threadTriggers('tuitui:g1:m-c2', 5)).toHaveLength(0)
    const audits = store.keys(GITLAB_KV.audit).map(name => store.get<AuditEvent>(name)!)
    expect(audits).toContainEqual(expect.objectContaining({ actor: 'mallory', action: 'stop', outcome: 'denied' }))
    // An approver may stop it; a repeated command frame is not run twice.
    await receiveTuiTuiEvent(tuitui, socket, frame('c4', `@bot /stop ${ticketId}`, 'alice'), tuituiConfig)
    await receiveTuiTuiEvent(tuitui, socket, frame('c4', `@bot /stop ${ticketId}`, 'alice'), tuituiConfig)
    expect(store.tickets.get(ticketId)?.ended).toMatchObject({ outcome: 'stopped', by: 'human' })
    expect(store.keys(GITLAB_KV.audit).map(name => store.get<AuditEvent>(name)!).filter(item => item.action === 'stop' && item.outcome === 'done')).toHaveLength(1)
    store.close()
  })
  it('lets an approver approve only a pending, unexpired request for the ticket', async () => {
    const { tuitui, store, gitlab, engine } = system()
    await hook(gitlab, 'evt-1', pipeline())
    const ticketId = engine.decide(pipelineTriggerId('42', 'abc123'), { kind: 'accept', title: 'Fix', scope: 's', reason: 'r', rules: ['copy'] }).ticketId!
    const socket = { send: vi.fn() }
    await receiveTuiTuiEvent(tuitui, socket, frame('a1', `@bot /approve ${ticketId}`), tuituiConfig)
    expect(replies(store).at(-1)?.text).toContain('没有待审批的请求')
    store.atomic(() => requestApproval({ get: name => store.get(name), set: (name, value) => { store.set(name, value) } }, ticketId, '42', 'sha-1', Date.now() - 2 * 86_400_000))
    await receiveTuiTuiEvent(tuitui, socket, frame('a2', `@bot /approve ${ticketId}`), tuituiConfig)
    expect(replies(store).at(-1)?.text).toContain('已过期')
    store.atomic(() => requestApproval({ get: name => store.get(name), set: (name, value) => { store.set(name, value) } }, ticketId, '42', 'sha-2'))
    await receiveTuiTuiEvent(tuitui, socket, frame('a3', `@bot /approve ${ticketId}`, 'mallory'), tuituiConfig)
    expect(store.get<{ status: string }>(GITLAB_KV.approval(ticketId))?.status).toBe('pending')
    await receiveTuiTuiEvent(tuitui, socket, frame('a4', `@bot /approve ${ticketId}`), tuituiConfig)
    expect(store.get(GITLAB_KV.approval(ticketId))).toMatchObject({ status: 'approved', by: 'alice', sha: 'sha-2' })
    store.close()
  })
})

describe('GitLab webhook HTTP boundary', () => {
  const call = async (body: string, extra: Record<string, string> = {}) => {
    const { Readable } = await import('node:stream')
    const { gitlabHandler } = await import('../src/sources/gitlab.ts')
    const { store, gitlab } = system()
    const req = Object.assign(Readable.from([Buffer.from(body)]), { method: 'POST', headers: { ...headers('evt-http'), ...extra } })
    const res = { status: 0, body: '', writeHead(status: number) { this.status = status }, end(text: string) { this.body = text } }
    const report = vi.fn()
    await gitlabHandler({ ...gitlab, report })(req as never, res as never)
    store.close()
    return { status: res.status, body: JSON.parse(res.body) as Record<string, unknown>, report }
  }
  it('answers oversized bodies with 413 and invalid JSON with 400, without echoing the payload', async () => {
    await expect(call('x', { 'content-length': String(2_000_000) })).resolves.toMatchObject({ status: 413, body: { error: 'Payload too large' } })
    const invalid = await call('{"token":"leak-me"')
    expect(invalid).toMatchObject({ status: 400, body: { error: 'Invalid JSON' } })
    expect(JSON.stringify(invalid.report.mock.calls)).not.toContain('leak-me')
    await expect(call(JSON.stringify(pipeline()))).resolves.toMatchObject({ status: 202 })
  })
})

describe('Executor GitLab tools', () => {
  it('exist only for tickets that started on a GitLab pipeline', async () => {
    const { executorTools } = await import('../src/app/tools/executor.ts')
    const triggers = { get: (id: string) => ({ g: { source: 'gitlab', meta: { projectId: '42' } }, t: { source: 'tuitui', meta: { groupId: 'g1' } },
      u: { source: 'tuitui', meta: { groupId: 'nobody' } } } as Record<string, unknown>)[id] ?? { source: 'feishu', meta: {} } }
    const config = { ...gitlabConfig, projects: [{ ...gitlabConfig.projects[0]!, sshUrl: 'ssh://git@wisgit.qihoo.net:2222/team/app.git' }] }
    const host = { gitlab: { gitlab: { triggers, config: () => config }, executionRoot: '/tmp' }, github: { deployment: { github: { login: 'bot' } } } } as never
    const names = (triggerId: string) => executorTools(host, { id: 't', origin: { triggerId } } as never).map(tool => tool.name)
    // A pipeline ticket gets the fix tools and glab; a TuiTui question from a project's group gets glab only; an unmapped one nothing.
    expect(names('g')).toEqual(expect.arrayContaining(['gitlab_job_trace', 'gitlab_verify', 'gitlab_deliver', 'gitlab_cli']))
    expect(names('t')).toContain('gitlab_cli')
    expect(names('t')).not.toContain('gitlab_deliver')
    expect(names('u').filter(name => name.startsWith('gitlab_'))).toEqual([])
    expect(names('f').filter(name => name.startsWith('gitlab_'))).toEqual([])
  })
})

describe('GitLab pipeline failures summarized into an Issue', () => {
  const issueConfig = { projectId: '44', groups: 'g9', events: '', issueOnFailure: 'on' as const }
  const body = (overrides: Record<string, unknown> = {}, id = 44) => ({ ...pipeline(overrides), project: { id, web_url: 'https://wisgit.qihoo.net/team/other' } })
  const open = () => {
    const sys = system()
    sys.store.saveSettings({ ...sys.store.settings(), sources: { ...sys.store.settings().sources,
      gitlab: { enabled: true, config: { ...gitlabConfig, projects: [...gitlabConfig.projects, issueConfig, { projectId: '45', groups: 'g8', events: '', issueOnFailure: 'off' }] } } } })
    return sys
  }
  it('turns a failure on any branch into one Trigger that says so, with no autofix involved', async () => {
    const { store, gitlab } = open()
    await expect(hook(gitlab, 'iss-1', body({ ref: 'feature/x', source: 'merge_request_event' }))).resolves.toMatchObject({ status: 202 })
    const trigger = store.triggers.get(pipelineTriggerId('44', 'abc123', 'triage'))!
    expect(trigger).toMatchObject({ source: 'gitlab', human: false, meta: { projectId: '44', pipelineId: '900', intent: 'triage', groupId: 'g9' } })
    expect(trigger.meta).not.toHaveProperty('category')
    // Eval sees the text, not meta: it must say "summarize, don't repair", never read like a full-pipeline fix request.
    expect(trigger.text).toContain('Intent: triage')
    expect(trigger.text).not.toContain('full pipeline')
    expect(store.triggers.disposition(trigger.id)?.filtered).toBeUndefined()
    // A redelivered event, and the same commit's second pipeline, stay one Trigger.
    await hook(gitlab, 'iss-1', body({ ref: 'feature/x' })); await hook(gitlab, 'iss-2', body({ id: 901, ref: 'feature/x' }))
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get()?.n).toBe(1)
    store.close()
  })
  it('summarizes a runner or environment failure too, since a person should hear of those first', async () => {
    const { store, gitlab } = open()
    await hook(gitlab, 'iss-3', body({}, 44) && { ...body(), builds: [{ id: 7, name: 'unit', stage: 'test', status: 'failed', failure_reason: 'runner_system_failure' }] })
    expect(store.triggers.get(pipelineTriggerId('44', 'abc123', 'triage'))!.text).toContain('runner_system_failure')
    store.close()
  })
  it('does nothing for a project that left it off', async () => {
    const { store, gitlab } = open()
    await hook(gitlab, 'iss-4', body({}, 45))
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get()?.n).toBe(0)
    store.close()
  })
  it('still hands a failed pipeline with no failed job to the rule, as unknown, since that is the one a person most wants explained', async () => {
    const { store, gitlab } = open()
    // A pipeline can fail without a single job: a configuration error, or rules that created none.
    await hook(gitlab, 'iss-5', { ...body({ ref: 'uat' }), builds: [] })
    expect(store.triggers.get(pipelineTriggerId('44', 'abc123', 'triage'))).toMatchObject({ meta: { intent: 'triage', jobIds: [], ref: 'uat' } })
    // Jobs that may fail do not make a pipeline's failure interesting on their own, but the pipeline did fail: it is still passed on.
    await hook(gitlab, 'iss-6', { ...body({ id: 902, sha: 'def456' }), builds: [{ id: 7, name: 'lint', stage: 'test', status: 'failed', allow_failure: true }] })
    expect(store.triggers.get(pipelineTriggerId('44', 'def456', 'triage'))).toMatchObject({ meta: { intent: 'triage' } })
    store.close()
  })
  it('limits Issues to the branches a project names, counting a merge request by the branch it targets', async () => {
    const sys = open()
    sys.store.saveSettings({ ...sys.store.settings(), sources: { ...sys.store.settings().sources, gitlab: { enabled: true, config: { ...gitlabConfig,
      projects: [...gitlabConfig.projects, { ...issueConfig, issueRefs: 'master,uat' }] } } } })
    const mr = (target: string, sha: string, id: number) => ({ ...body({ ref: 'feature/x', sha, id }), merge_request: { iid: 7, title: '修复', source_branch: 'feature/x', target_branch: target, url: 'https://wisgit.qihoo.net/team/other/-/merge_requests/7' } })
    await hook(sys.gitlab, 'sc-1', body({ ref: 'master', sha: 'm1', id: 1 }))
    await hook(sys.gitlab, 'sc-2', mr('uat', 'm2', 2))
    await hook(sys.gitlab, 'sc-3', body({ ref: 'feature/x', sha: 'm3', id: 3 }))
    await hook(sys.gitlab, 'sc-4', mr('develop', 'm4', 4))
    const refs = sys.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(String(row.value)).meta)
    expect(refs.map((meta: any) => meta.sha).sort()).toEqual(['m1', 'm2'])
    expect(refs.find((meta: any) => meta.sha === 'm2')).toMatchObject({ intent: 'triage', mr: { iid: '7', target: 'uat', source: 'feature/x' } })
    expect(refs.find((meta: any) => meta.sha === 'm1')).not.toHaveProperty('mr')
    sys.store.close()
  })
  it('gives a project that wants both a fix and a summary one Trigger of each, since the Engine takes one ID only once', async () => {
    const sys = open()
    sys.store.saveSettings({ ...sys.store.settings(), sources: { ...sys.store.settings().sources, gitlab: { enabled: true, config: { ...gitlabConfig,
      projects: [{ ...gitlabConfig.projects[0]!, issueOnFailure: 'on' as const }] } } } })
    await hook(sys.gitlab, 'iss-6', pipeline())
    const intents = sys.store.db.prepare('SELECT value FROM trigger').all().map(row => JSON.parse(String(row.value)).meta.intent).sort()
    expect(intents).toEqual(['fix', 'triage'])
    expect(pipelineTriggerId('42', 'abc123', 'fix')).not.toBe(pipelineTriggerId('42', 'abc123', 'triage'))
    // Redelivery stays two, not four.
    await hook(sys.gitlab, 'iss-6', pipeline())
    expect(sys.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get()?.n).toBe(2)
    sys.store.close()
  })
})
