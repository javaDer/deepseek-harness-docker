/**
 * Host-side pass-through of `glab` for a ticket. The model composes glab's own commands; the host only decides which project the
 * ticket belongs to, hands glab that project's token, and keeps the call inside it. The token never reaches a worker: it lives in
 * the host's environment, and DSH strips credential-shaped variables from every worker process.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SourceContext } from '../sources/host.ts'
import { triggerProject, type GitlabConfig, type GitlabProject } from '../sources/gitlab.ts'
import { runCommand } from './gitlab-delivery.ts'

type Run = typeof runCommand
export interface GlabHost {
  readonly gitlab: Pick<SourceContext, 'config' | 'triggers' | 'tickets'>
  /** Runs argv without a shell; replaced in tests. */
  readonly run?: Run
}

/**
 * The command groups a ticket works in. Any command of them is the model's to compose, so a subcommand glab adds later needs no change
 * here; every other group is refused, which covers `api` (any REST call), `auth`, `config`, `repo`, `variable`, `token` and the keys.
 * This is a convenience wall: the real boundary is the token, a project access token that GitLab ties to one project.
 */
const GROUPS: readonly string[] = ['issue', 'ci', 'mr', 'label', 'milestone', 'snippet']
/** What moves code toward release or removes it stays out even though the token's role may allow it: no wall should be the only one. */
const OUT: Record<string, readonly string[]> = { mr: ['merge', 'approve', 'revoke', 'rebase', 'create', 'delete', 'close', 'reopen', 'update', 'checkout'] }
/** Flags that would aim a command at another repository, group, host or credential than the ticket's own. */
const AIMING = /^(?:-R|-g|--repo|--group|--hostname|--host|--token)(?:$|=)|^-R./
export const MAX_ARG_CHARS = 4000
const MAX_OUTPUT = 100_000

/** Returns why `args` may not run, or undefined when they may. */
export function checkGlabArgs(args: readonly string[]): string | undefined {
  const [group, sub] = args
  if (!group) return 'glab needs a command, such as `issue list`'
  if (!GROUPS.includes(group)) return `glab ${group} is not permitted; use ${GROUPS.join(', ')}`
  if (sub && OUT[group]?.includes(sub)) return `glab ${group} ${sub} is not permitted: it changes or releases code`
  if (args.some(arg => arg.length > MAX_ARG_CHARS)) return `an argument is too long (over ${MAX_ARG_CHARS} characters)`
  const end = args.indexOf('--')
  if (end >= 0 || args.some(arg => AIMING.test(arg))) return 'naming a repository, group, host or token is not permitted: glab already targets this ticket\'s project'
  return undefined
}

/** The name of the host environment variable that holds `projectId`'s token. One variable per project, by convention. */
export const glabTokenEnv = (projectId: string): string => `GITLAB_TOKEN_${projectId}`

const pathOf = (url: string): string => { try { return new URL(url).pathname.replace(/^\/+/, '').replace(/\.git$/, '') } catch { return '' } }
/** The project a ticket's Trigger belongs to, with the repository path glab targets and the host and token variable it needs. */
export function glabTarget(config: Pick<GitlabConfig, 'apiBaseUrl' | 'projects'>, trigger: Parameters<typeof triggerProject>[1]):
  { projectId: string; path: string; host: string; tokenEnv: string } | undefined {
  const project: GitlabProject | undefined = triggerProject(config, trigger)
  const path = pathOf(project?.repoUrl ?? project?.sshUrl ?? '')
  if (!project || !path) return undefined
  return { projectId: project.projectId, path, host: new URL(config.apiBaseUrl).host, tokenEnv: glabTokenEnv(project.projectId) }
}

export type GlabResult = { status: 'done'; exitCode: number | null; output: string } | { status: 'refused'; reason: string }
/** Runs `glab <args>` for the ticket in a clean environment holding only that project's host, repository and token. */
export async function runGlab(host: GlabHost, ticketId: string, args: readonly string[], timeoutMs = 60_000): Promise<GlabResult> {
  const refusal = checkGlabArgs(args)
  if (refusal) return { status: 'refused', reason: refusal }
  const { gitlab } = host
  const ticket = gitlab.tickets.get(ticketId), config = gitlab.config<GitlabConfig>('gitlab')
  const target = ticket && config ? glabTarget(config, gitlab.triggers.get(ticket.origin.triggerId)) : undefined
  if (!target) return { status: 'refused', reason: 'This ticket belongs to no configured GitLab project, so glab has no repository to act on' }
  const token = process.env[target.tokenEnv]
  if (!token) return { status: 'refused', reason: `Project ${target.projectId} has no token: ask the operator for a project access token and set ${target.tokenEnv} on the host` }
  // A fresh, empty configuration directory per call: nothing a command writes survives it, and no other project's login is read.
  const home = await mkdtemp(join(tmpdir(), 'glab-'))
  try {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: 'C', NO_COLOR: '1', GLAB_CONFIG_DIR: home, GLAB_NO_PROMPT: '1', GLAB_CHECK_UPDATE: 'false',
      GITLAB_HOST: target.host, GITLAB_REPO: target.path, GITLAB_TOKEN: token }
    const run = await (host.run ?? runCommand)(['glab', ...args], home, env, timeoutMs)
    if (run.missing) return { status: 'refused', reason: 'glab is not installed on the host' }
    const output = run.output.split(token).join('[redacted]')
    return { status: 'done', exitCode: run.timedOut ? null : run.code, output: output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}\n[output cut at ${MAX_OUTPUT} characters]` : output }
  } finally { await rm(home, { recursive: true, force: true }) }
}
