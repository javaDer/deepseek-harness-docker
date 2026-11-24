/**
 * Host-side GitLab delivery for tickets started by a pipeline failure: job traces, RED/GREEN verification, protected-change
 * checks, and an idempotent fix-branch push and Draft MR. Workers reach GitLab only through these functions; the project's write
 * token never enters a worker environment, and every write passes `guardWrite`.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { liveTicket, type Ticket, type Trigger } from '../core/index.ts'
import type { SourceContext } from '../sources/host.ts'
import { GitlabApi, projectOf, type GitlabConfig, type GitlabProject } from '../sources/gitlab.ts'
import { FIX_BRANCH_PREFIX, list } from '../sources/gitlab-pipeline.ts'
import { GITLAB_KV, MAX_FIX_ATTEMPTS, MAX_TICKET_MS, approvalState, audit, gitlabTicket, requestApproval, type Evidence, type GitlabTicket } from '../sources/gitlab-records.ts'

type State = SourceContext['state']
export interface GitlabDeliveryHost {
  /** The GitLab Source context: its configuration, KV state and ticket binding; people hear of results only through the Router. */
  readonly gitlab: Pick<SourceContext, 'config' | 'state' | 'atomic' | 'tickets' | 'triggers'>
  /** Root that every ticket workspace must lie inside. */
  readonly executionRoot: string
  /** Variables a toolchain profile reads from the host (such as JAVA8_HOME); everything else of the host environment stays out. */
  readonly hostEnv?: Record<string, string | undefined>
  readonly fetcher?: typeof fetch
  readonly now?: () => number
}

// ---------------------------------------------------------------------------------------------------------------- Policy

/** Thrown when Policy refuses an operation; the message is safe to show to the worker and people. */
export class Refused extends Error {}
const MR_CREATE = /^projects\/(\d+)\/merge_requests$/
const MR_NOTE = /^projects\/(\d+)\/merge_requests\/\d+\/notes$/
const FORBIDDEN_BODY = ['merge_when_pipeline_succeeds', 'auto_merge', 'should_remove_source_branch', 'squash', 'merge_commit_message']
/**
 * The only GitLab writes the host performs: creating a Draft MR from a fix branch and commenting on an MR, both in the ticket's
 * own project. Merging, approving, editing protection, variables or CI settings, and every other write are refused.
 */
export function guardWrite(projectId: string, method: string, path: string, body: Record<string, unknown> = {}): void {
  if (method !== 'POST') throw new Refused(`GitLab ${method} is not permitted`)
  if (/merge(?!_requests)|\/approv|\/rebase|protected|variables|\/hooks|\/members|\/repository\/files|\/pipeline/.test(path.replace(/^projects\/\d+\/merge_requests/, ''))) throw new Refused(`GitLab write ${path} is not permitted`)
  const target = MR_CREATE.exec(path) ?? MR_NOTE.exec(path)
  if (!target) throw new Refused(`GitLab write ${path} is not permitted`)
  if (target[1] !== projectId) throw new Refused('GitLab writes are limited to the ticket\'s own project')
  if (FORBIDDEN_BODY.some(name => name in body)) throw new Refused('Automatic merge options are not permitted')
  if (MR_CREATE.test(path)) {
    if (typeof body.source_branch !== 'string' || !body.source_branch.startsWith(FIX_BRANCH_PREFIX)) throw new Refused(`A fix MR must come from a ${FIX_BRANCH_PREFIX} branch`)
    if (typeof body.title !== 'string' || !/^(Draft|WIP):/i.test(body.title)) throw new Refused('A fix MR must be a Draft')
  }
}

/** A project-scoped GitLab client: reads with the read token, writes only through `guardWrite` with that project's own write token. */
export class GitlabWriter {
  constructor(private readonly config: GitlabConfig, private readonly project: GitlabProject, private readonly fetcher: typeof fetch = fetch) {}
  read(path: string): Promise<unknown> { return new GitlabApi(this.config, this.fetcher).request(path, { signal: AbortSignal.timeout(15_000) }) }
  async write(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    guardWrite(this.project.projectId, 'POST', path, body)
    const token = this.project.writeTokenEnv ? process.env[this.project.writeTokenEnv] : undefined
    if (!token) throw new Refused(`The project has no write token (${this.project.writeTokenEnv ?? 'writeTokenEnv unset'})`)
    const response = await this.fetcher(`${this.config.apiBaseUrl.replace(/\/$/, '')}/${path}`, { method: 'POST', signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/json', 'content-type': 'application/json', 'private-token': token }, body: JSON.stringify(body) })
    const value = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) throw Object.assign(new Error(`GitLab API HTTP ${response.status}`), { status: response.status })
    return value
  }
}

const DEFAULT_PROTECTED = ['.gitlab-ci.yml', '.gitlab-ci/**', '.gitlab/**', '**/.gitlab-ci.yml', 'Jenkinsfile', '.github/workflows/**',
  '**/db/migration/**', '**/migrations/**', '**/*.sql', '**/flyway/**', '**/liquibase/**', '**/bootstrap*.yml', '**/bootstrap*.yaml', '**/bootstrap*.properties',
  '**/*nacos*', '**/application-prod*', '**/application-production*', '**/*-prod.yml', '**/*-prod.yaml', '**/*.prod.*', 'AGENTS.md', 'CLAUDE.md', '**/AGENTS.md', '**/CLAUDE.md']
const globRegex = (glob: string): RegExp => new RegExp(`^${glob.split('**/').map(part => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('(?:.*/)?')}$`)
export const protectedPath = (path: string, extra: readonly string[] = []): boolean => [...DEFAULT_PROTECTED, ...extra].some(glob => globRegex(glob).test(path))
const DDL = /^\+(?!\+\+).*\b(CREATE|ALTER|DROP|TRUNCATE|RENAME)\s+(TABLE|INDEX|DATABASE|SCHEMA|VIEW|COLUMN)\b/im
const NACOS = /^\+(?!\+\+).*(nacos.*(publishConfig|\/nacos\/v[12]\/cs\/configs)|ConfigService\.publish)/im
const SKIP_TEST = /^\+(?!\+\+).*(@Disabled|@Ignore\b|\b(?:it|test|describe)\.skip\(|\bxit\(|\bxdescribe\(|@pytest\.mark\.skip|t\.Skip\(|-DskipTests|maven\.test\.skip|--passWithNoTests)/im
const TEST_FILE = /(^|\/)(src\/test\/|tests?\/|__tests__\/)|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|\/)test_[^/]+\.py$/i
/**
 * Refuses a change set that touches protected paths, deletes tests, or adds DDL, Nacos publication, or test skipping.
 * @param files `git diff --name-status` lines; @param patch the unified diff.
 */
export function checkChange(files: readonly { status: string; path: string }[], patch: string, extra: readonly string[] = []): string[] {
  const problems: string[] = []
  for (const file of files) {
    if (protectedPath(file.path, extra)) problems.push(`protected file ${file.path}`)
    if (file.status.startsWith('D') && TEST_FILE.test(file.path)) problems.push(`deleted test ${file.path}`)
  }
  if (DDL.test(patch)) problems.push('DDL statement')
  if (NACOS.test(patch)) problems.push('Nacos configuration publication')
  if (SKIP_TEST.test(patch)) problems.push('skipped or disabled test')
  return problems
}

// ------------------------------------------------------------------------------------------------------------- Processes

/** Toolchain profiles: the probe that proves the tools exist, and the host variables they need, without any global fallback. */
export const TOOLCHAINS: Record<string, { probe: string[][]; env: Record<string, string> }> = {
  minimal: { probe: [['git', '--version']], env: {} },
  'jdk8-maven': { probe: [['java', '-version'], ['mvn', '-v']], env: { JAVA_HOME: 'JAVA8_HOME' } },
  'jdk21-maven': { probe: [['java', '-version'], ['mvn', '-v']], env: { JAVA_HOME: 'JAVA21_HOME' } },
  node24: { probe: [['node', '--version']], env: {} },
  go: { probe: [['go', 'version']], env: {} },
  python312: { probe: [['python3.12', '--version']], env: {} },
}
interface Run { code: number | null; output: string; timedOut: boolean; missing: boolean }
/** Runs argv without a shell in a minimal environment: no host credential variables reach it, only PATH, HOME, locale and the toolchain's. */
export function runCommand(argv: readonly string[], cwd: string, env: Record<string, string>, timeoutMs: number): Promise<Run> {
  return new Promise(resolve => {
    execFile(argv[0]!, argv.slice(1), { cwd, env, timeout: timeoutMs, maxBuffer: 8 << 20, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      const output = `${stdout}${stderr}`
      if (!error) { resolve({ code: 0, output, timedOut: false, missing: false }); return }
      const failure = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean }
      resolve({ code: typeof failure.code === 'number' ? failure.code : null, output: output || String(error.message), timedOut: !!failure.killed, missing: failure.code === 'ENOENT' })
    })
  })
}
export const toolEnv = (host: GitlabDeliveryHost, toolchain: string): Record<string, string> | string => {
  const hostEnv = host.hostEnv ?? process.env
  const env: Record<string, string> = { PATH: hostEnv.PATH ?? '/usr/bin:/bin', HOME: hostEnv.HOME ?? '/tmp', LANG: 'C', LC_ALL: 'C', TMPDIR: hostEnv.TMPDIR ?? '/tmp',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  for (const [name, from] of Object.entries(TOOLCHAINS[toolchain]?.env ?? {})) {
    const value = hostEnv[from]
    if (!value) return `toolchain ${toolchain} needs ${from} on the host`
    env[name] = value
    env.PATH = `${value}/bin:${env.PATH}`
  }
  if (toolchain.endsWith('-maven')) {
    // The JVM takes user.home from passwd, not HOME, and the container's passwd home is read-only and /tmp noexec (jansi cannot
    // load its native library there): keep ~/.m2 and jansi under HOME, as the ticket workspace already is.
    const jansi = join(env.HOME!, '.cache', 'jansi')
    mkdirSync(jansi, { recursive: true })
    env.MAVEN_OPTS = `-Duser.home=${env.HOME} -Djansi.tmpdir=${jansi}`
  }
  return env
}
const git = async (cwd: string, env: Record<string, string>, ...args: string[]): Promise<string> => {
  const result = await runCommand(['git', ...args], cwd, env, 120_000)
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.output.trim().slice(0, 500)}`)
  return result.output.trim()
}
const normalizeRemote = (url: string): string => url.trim().replace(/^(https?:\/\/)[^@/]*@/, '$1').replace(/\.git$/, '').replace(/\/$/, '').toLowerCase()

// -------------------------------------------------------------------------------------------------------------- Evidence

// These read the output of a command this host ran itself, which is the evidence a fix is gated on: a failure that is not the code's is
// blocked at RED, before any change. They are not applied to a webhook's text, and they err toward blocking.
const CREDENTIAL = /\b401\b|\b403 Forbidden\b|Unauthorized|authentication failed|Permission denied \(publickey|could not read Username|access denied|invalid (?:api )?token|credentials? (?:missing|not found|are invalid)|Missing required (?:secret|variable)/i
// `sh: 1: mvn: not found` is how dash, Debian's /bin/sh, reports a missing command.
const ENVIRONMENT = /command not found|^[^:\n]+: \d+: [^:\n]+: not found$|JAVA_HOME is not|Could not resolve host|Temporary failure in name resolution|Connection refused|ETIMEDOUT|ECONNRESET|ENOSPC|No space left on device|Could not transfer artifact|npm ERR! network|Cannot connect to the Docker daemon|image pull|toomanyrequests|OutOfMemoryError: Java heap|killed by signal 9/im
const TEST_DATA = /fixture.*not found|test data|seed data|duplicate key value|Table .* doesn't exist|relation .* does not exist/i
/** Distinguishes a real code or test failure from environment, toolchain, credential, test-data and timeout failures. */
export function evidenceKind(run: Run): Evidence['kind'] {
  if (run.code === 0) return 'passed'
  if (run.timedOut) return 'timeout'
  if (run.missing) return 'toolchain'
  if (CREDENTIAL.test(run.output)) return 'credential'
  if (ENVIRONMENT.test(run.output)) return 'environment'
  if (TEST_DATA.test(run.output)) return 'test_data'
  return 'functional'
}
/** Test counts from Maven/Surefire, Jest/Vitest, go test and pytest summaries; zeros when none is printed. */
export function testCounts(output: string): Evidence['counts'] {
  const maven = [...output.matchAll(/Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)/g)].at(-1)
  if (maven) { const [run, failed, errors, skipped] = maven.slice(1).map(Number) as [number, number, number, number]; return { passed: run - failed - errors - skipped, failed: failed + errors, skipped } }
  const jest = /Tests?:?\s+(?:(\d+) failed[, |]+)?(?:(\d+) skipped[, |]+)?(\d+) passed/i.exec(output)
  if (jest) return { passed: Number(jest[3]), failed: Number(jest[1] ?? 0), skipped: Number(jest[2] ?? 0) }
  const pytest = /=+ (?:(\d+) failed, )?(\d+) passed(?:, (\d+) skipped)?/.exec(output)
  if (pytest) return { passed: Number(pytest[2]), failed: Number(pytest[1] ?? 0), skipped: Number(pytest[3] ?? 0) }
  const go = { passed: (output.match(/^--- PASS/gm) ?? []).length, failed: (output.match(/^--- FAIL/gm) ?? []).length, skipped: (output.match(/^--- SKIP/gm) ?? []).length }
  return go
}
const redact = (text: string): string => text.replace(/(private-token|authorization|password|secret|token)(["'\s:=]+)\S+/gi, '$1$2[redacted]')
  .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, 'https://[redacted]@')

// ----------------------------------------------------------------------------------------------------------------- Tools

interface Resolved { ticket: Ticket; record: GitlabTicket; project: GitlabProject; config: GitlabConfig; workspace: string }
/** Resolves a live GitLab ticket and proves its workspace is the project's: inside the execution root, with the configured origin. */
async function resolve(host: GitlabDeliveryHost, ticketId: string, env: Record<string, string>): Promise<Resolved> {
  const { gitlab } = host
  const ticket = gitlab.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) throw new Refused('The ticket has ended')
  const origin: Trigger | undefined = gitlab.triggers.get(ticket.origin.triggerId)
  const record = gitlab.atomic(() => gitlabTicket(gitlab.state, ticket, origin))
  const config = gitlab.config<GitlabConfig>('gitlab')
  const project = record && config ? projectOf(config, record.projectId) : undefined
  if (!record || !config || !project || project.autofix !== 'on') throw new Refused('The ticket is not a GitLab autofix ticket of a configured project')
  if (Date.parse(ticket.createdAt) + MAX_TICKET_MS < (host.now ?? Date.now)()) throw new Refused('attempts_exhausted: the ticket exceeded its maximum run time')
  const directory = ticket.execution?.directory ?? ''
  let workspace: string, root: string
  try { workspace = realpathSync(directory); root = realpathSync(host.executionRoot) } catch { throw new Refused('The ticket workspace does not exist') }
  const inside = relative(root, workspace)
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Refused('The ticket workspace is outside the execution root')
  if (!project.repoUrl) throw new Refused('The project has no repoUrl to verify the workspace against')
  const origins = await git(workspace, env, 'remote', 'get-url', 'origin').catch(() => '')
  if (normalizeRemote(origins) !== normalizeRemote(project.repoUrl)) throw new Refused('The workspace origin is not the project\'s repository')
  return { ticket, record, project, config, workspace }
}
const save = (host: GitlabDeliveryHost, ticketId: string, update: (record: GitlabTicket) => GitlabTicket): GitlabTicket =>
  host.gitlab.atomic(() => {
    const record = update(host.gitlab.state.get<GitlabTicket>(GITLAB_KV.ticket(ticketId))!)
    host.gitlab.state.set(GITLAB_KV.ticket(ticketId), record)
    return record
  })

/** Reads the tail of a failed job's trace; only the jobs of the ticket's pipeline can be read. */
export async function jobTrace(host: GitlabDeliveryHost, ticketId: string, jobId: string): Promise<{ job: string; trace: string }> {
  const ticket = host.gitlab.tickets.get(ticketId)
  const record = ticket ? host.gitlab.atomic(() => gitlabTicket(host.gitlab.state, ticket, host.gitlab.triggers.get(ticket.origin.triggerId))) : undefined
  const config = host.gitlab.config<GitlabConfig>('gitlab')
  if (!record || !config || !record.jobIds.includes(jobId)) throw new Refused('Only the failed jobs of this ticket\'s pipeline can be read')
  const trace = await new GitlabApi(config, host.fetcher).text(`projects/${encodeURIComponent(record.projectId)}/jobs/${encodeURIComponent(jobId)}/trace`, 20_000, AbortSignal.timeout(15_000))
  return { job: jobId, trace: redact(trace) }
}

export type VerifyResult = { status: 'recorded'; evidence: Evidence } | { status: 'rejected' | 'blocked' | 'attempts_exhausted'; reason: string; evidence?: Evidence }
/**
 * Runs the project's verification command on the host in the ticket workspace and records the result as evidence.
 * RED must be a functional failure at the pipeline's SHA; GREEN must pass on a clean, committed worktree; each GREEN counts
 * toward `MAX_FIX_ATTEMPTS`. Environment, toolchain and credential failures are blocked, never RED.
 */
export async function verify(host: GitlabDeliveryHost, ticketId: string, phase: 'red' | 'green', timeoutMs = 20 * 60_000): Promise<VerifyResult> {
  const probeEnv = toolEnv(host, 'minimal') as Record<string, string>
  const { record, project, workspace } = await resolve(host, ticketId, probeEnv)
  const toolchain = project.toolchain ?? 'minimal'
  const env = toolEnv(host, toolchain)
  if (typeof env === 'string') return { status: 'blocked', reason: env }
  if (!project.verify) return { status: 'blocked', reason: 'The project declares no verification command' }
  if (phase === 'green' && record.attempts >= MAX_FIX_ATTEMPTS) return { status: 'attempts_exhausted', reason: `GREEN was attempted ${record.attempts} times` }
  const versions: string[] = []
  for (const probe of TOOLCHAINS[toolchain]!.probe) {
    const run = await runCommand(probe, workspace, env, 60_000)
    if (run.code !== 0) return { status: 'blocked', reason: `toolchain ${toolchain}: ${probe[0]} is unavailable` }
    versions.push(run.output.trim().split('\n')[0] ?? '')
  }
  const sha = await git(workspace, env, 'rev-parse', 'HEAD')
  if (phase === 'red' && sha !== record.sha) return { status: 'rejected', reason: `RED must run at the pipeline commit ${record.sha}, not ${sha}` }
  if (phase === 'green') {
    if (sha === record.sha) return { status: 'rejected', reason: 'GREEN needs a committed fix on top of the pipeline commit' }
    if (await git(workspace, env, 'status', '--porcelain')) return { status: 'rejected', reason: 'GREEN needs a clean worktree; commit the fix first' }
  }
  const argv = project.verify.split(/\s+/).filter(Boolean)
  const run = await runCommand(argv, workspace, env, timeoutMs)
  const evidence: Evidence = { phase, command: project.verify, exitCode: run.code, kind: evidenceKind(run), counts: testCounts(run.output), sha, toolchain,
    versions: versions.join('; '), log: redact(run.output.slice(-8000)), at: new Date((host.now ?? Date.now)()).toISOString() }
  if (phase === 'red') {
    if (evidence.kind === 'passed') return { status: 'rejected', reason: 'The verification passed at the pipeline commit; there is no RED to fix', evidence }
    if (evidence.kind !== 'functional') { save(host, ticketId, item => ({ ...item, red: evidence })); return { status: 'blocked', reason: `The failure is ${evidence.kind}, not functional`, evidence } }
    save(host, ticketId, item => ({ ...item, red: evidence }))
    return { status: 'recorded', evidence }
  }
  const saved = save(host, ticketId, item => ({ ...item, attempts: item.attempts + 1, green: evidence }))
  if (evidence.kind === 'passed') return { status: 'recorded', evidence }
  if (saved.attempts >= MAX_FIX_ATTEMPTS) return { status: 'attempts_exhausted', reason: `GREEN failed ${saved.attempts} of ${MAX_FIX_ATTEMPTS} times; report failed`, evidence }
  return { status: evidence.kind === 'functional' ? 'rejected' : 'blocked', reason: `GREEN failed (${evidence.kind}, exit ${String(evidence.exitCode)})`, evidence }
}

const section = (evidence: Evidence | undefined): string => evidence
  ? [`- 命令：\`${evidence.command}\``, `- 退出码：${String(evidence.exitCode)}（${evidence.kind}）`, `- 通过/失败/跳过：${evidence.counts.passed}/${evidence.counts.failed}/${evidence.counts.skipped}`,
    `- 提交：${evidence.sha}`, `- 工具链：${evidence.toolchain}（${evidence.versions}）`, '', '<details><summary>日志尾部</summary>', '', '```', evidence.log.slice(-3000), '```', '</details>'].join('\n')
  : '- 无'
export interface DeliveryInput { summary: string; impact: string; risk: string; rollback: string; spec?: string; plan?: string }
/** Renders the Draft MR description with its source, ticket, pipeline, RED/FIX/GREEN evidence, risk, rollback and review requirement. */
export function mrDescription(ticketId: string, record: GitlabTicket, files: string[], input: DeliveryInput, pipelineUrl = ''): string {
  return [`## 任务来源`, `GitLab 全量 Pipeline ${record.pipelineId} 失败（${record.ref} @ ${record.sha}）${pipelineUrl ? `：${pipelineUrl}` : ''}`, `事件：${record.sourceEventId || '-'}`,
    `关联工单：${ticketId}`, input.spec ? `Spec：${input.spec}` : '', input.plan ? `Plan：${input.plan}` : '',
    `## 修改说明`, input.summary, `## 影响范围`, input.impact, `修改文件：`, ...files.map(file => `- ${file}`),
    `## RED 证据`, section(record.red), `## FIX 证据`, `- 修复提交：${record.commit ?? '-'}`, `- 分支：${record.branch ?? '-'}`, `## GREEN 证据`, section(record.green),
    `## 风险`, input.risk, `## 回滚说明`, input.rollback,
    `## 人工审核要求`, '本 MR 由 AI 自动生成，为 Draft 状态。必须经过人工代码审查、GitLab 审批规则与 CI 门禁后，由有权限的人员手动合并；Agent 不会也不能合并。'].filter(Boolean).join('\n\n')
}

export type DeliverResult = { status: 'delivered'; mr: string; iid: string; reused: boolean } | { status: 'approval_required' | 'blocked' | 'rejected'; reason: string }
/**
 * Pushes the verified fix commit to the ticket's fix branch and opens (or updates) its Draft MR. Requires RED and a GREEN on the
 * current HEAD, a change set `checkChange` accepts, the project's delivery mode and approval, and reconciles with GitLab before
 * creating, so a timed-out create is never repeated.
 */
export async function deliver(host: GitlabDeliveryHost, ticketId: string, input: DeliveryInput): Promise<DeliverResult> {
  const env = toolEnv(host, 'minimal') as Record<string, string>
  const { record, project, config, workspace } = await resolve(host, ticketId, env)
  const delivery = project.delivery ?? 'off'
  if (delivery === 'off') return { status: 'blocked', reason: 'MR delivery is off for this project' }
  const sha = await git(workspace, env, 'rev-parse', 'HEAD')
  if (record.red?.kind !== 'functional') return { status: 'rejected', reason: 'No functional RED evidence is recorded' }
  if (record.green?.kind !== 'passed' || record.green.sha !== sha) return { status: 'rejected', reason: 'No passing GREEN evidence on the current HEAD' }
  if (await git(workspace, env, 'status', '--porcelain')) return { status: 'rejected', reason: 'The worktree has uncommitted changes' }
  const names = (await git(workspace, env, 'diff', '--name-status', `${record.sha}..${sha}`)).split('\n').filter(Boolean)
    .map(line => { const [status = '', ...rest] = line.split('\t'); return { status, path: rest.at(-1) ?? '' } })
  const problems = checkChange(names, await git(workspace, env, 'diff', `${record.sha}..${sha}`), list(project.protected))
  if (problems.length) {
    audit(host.gitlab.state, { actor: 'agent', action: 'deliver', ticketId, projectId: record.projectId, outcome: 'refused', detail: problems.join('; ') })
    return { status: 'rejected', reason: `Policy refused the change: ${problems.join('; ')}` }
  }
  if (delivery === 'approval') {
    const state = approvalState(host.gitlab.state, ticketId, sha, (host.now ?? Date.now)())
    if (state !== 'approved') {
      const approval = host.gitlab.atomic(() => requestApproval(host.gitlab.state, ticketId, record.projectId, sha, (host.now ?? Date.now)()))
      return { status: 'approval_required', reason: state === 'rejected' ? 'A person rejected this delivery; report dropped'
        : `Report blocked and ask a person, in one sentence, to reply /approve ${ticketId} or /reject ${ticketId} before ${approval.expiresAt} for commit ${sha.slice(0, 12)} (${state})` }
    }
  }
  const branch = `${FIX_BRANCH_PREFIX}${ticketId.slice(0, 12)}`
  const token = project.writeTokenEnv ? process.env[project.writeTokenEnv] : undefined
  if (!token) return { status: 'blocked', reason: 'The project has no write token' }
  // The token reaches git as an environment-scoped header, never in argv, a remote URL or the workspace's config; no force push.
  const header = `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`
  const push = await runCommand(['git', 'push', project.repoUrl!, `${sha}:refs/heads/${branch}`], workspace,
    { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: header }, 300_000)
  if (push.code !== 0) return { status: 'blocked', reason: `git push failed: ${redact(push.output.split(token).join('[redacted]')).trim().slice(0, 400)}` }
  save(host, ticketId, item => ({ ...item, branch, commit: sha }))
  const writer = new GitlabWriter(config, project, host.fetcher)
  const projectPath = `projects/${record.projectId}`
  const existing = async (): Promise<Record<string, unknown> | undefined> =>
    ((await writer.read(`${projectPath}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`)) as Record<string, unknown>[] | undefined)?.[0]
  const files = names.map(name => name.path)
  const current = { ...host.gitlab.state.get<GitlabTicket>(GITLAB_KV.ticket(ticketId))!, branch, commit: sha }
  let mr = await existing()
  const reused = !!mr
  if (mr) {
    if (record.commit !== sha) await writer.write(`${projectPath}/merge_requests/${String(mr.iid)}/notes`, { body: `修复分支已更新到 ${sha}。\n\n${mrDescription(ticketId, current, files, input)}` })
  } else {
    save(host, ticketId, item => ({ ...item, operation: { kind: 'create_mr', branch, commit: sha, at: new Date().toISOString() } }))
    try {
      mr = await writer.write(`${projectPath}/merge_requests`, { source_branch: branch, target_branch: record.ref, title: `Draft: fix(ci): 修复 Pipeline ${record.pipelineId} 失败`,
        description: mrDescription(ticketId, current, files, input), remove_source_branch: false })
    } catch (error) {
      if (error instanceof Refused) throw error
      // A timed-out or failed create may still have succeeded: ask GitLab before reporting, and never create twice.
      mr = await existing().catch(() => undefined)
      if (!mr) return { status: 'blocked', reason: `Creating the Draft MR failed and GitLab has none for ${branch}; retry later` }
    }
  }
  const iid = String(mr.iid), url = String(mr.web_url ?? '')
  save(host, ticketId, item => { const { operation: _done, ...rest } = item; return { ...rest, mrIid: iid, mrUrl: url } })
  host.gitlab.atomic(() => {
    host.gitlab.tickets.bindThread(ticketId, { source: 'gitlab', id: `${record.projectId}:mr:${iid}` }, true)
    audit(host.gitlab.state, { actor: 'agent', action: 'deliver', ticketId, projectId: record.projectId, outcome: reused ? 'updated' : 'created', detail: url })
  })
  return { status: 'delivered', mr: url, iid, reused }
}

