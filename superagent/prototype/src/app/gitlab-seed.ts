/**
 * Offline seeding of a GitLab (wisgit) and TuiTui deployment into the orchestrator database, run by the container entrypoint
 * before DSH starts. The management API now requires a DSH session cookie, so the old `docker/configure.mjs`, which wrote the same
 * values through that API, cannot run unattended; this writes them through `Store` and `Prompts` instead, under the state
 * directory's lock, with the same rules: the environment names the Sources' endpoints and first project, and anything an operator
 * already configured in the panel (projects, rules, the gitlab skill, admission cells, a rewritten delivery section) is kept.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { LIMITS } from '../limits.ts'
import { SettingsSchema, policyVersion, type Settings, type SettingsBlock } from '../policy.ts'
import { gitlabKind } from '../sources/gitlab.ts'
import { tuituiKind } from '../sources/tuitui.ts'
import { Prompts, defaultPrompts } from './prompts.ts'
import { Store } from './store.ts'

/** Texts seeded where missing: the two GitLab CI Policy rules, the delivery paragraph and the `gitlab` team skill. */
export interface SeedTexts { ciFix: string; ciTriage: string; delivery: string; skill: string }
export type SeedEnv = Readonly<Record<string, string | undefined>>
/** What one run changed; empty when the database already held everything, so a restart writes nothing. */
export interface SeedResult { changed: string[] }

/** Reads the seed texts from a directory holding `gitlab-ci-fix.txt`, `gitlab-ci-triage.txt`, `gitlab-delivery.txt` and `gitlab-skill.md`. */
export function readSeedTexts(directory: string): SeedTexts {
  const read = (name: string) => readFileSync(join(directory, name), 'utf8').trim()
  return { ciFix: read('gitlab-ci-fix.txt'), ciTriage: read('gitlab-ci-triage.txt'), delivery: read('gitlab-delivery.txt'), skill: read('gitlab-skill.md') }
}

const value = (env: SeedEnv, name: string): string | undefined => env[name]?.trim() || undefined
const defined = (entries: Record<string, string | undefined>) => Object.fromEntries(Object.entries(entries).filter(([, item]) => item !== undefined))
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Seeds `store` from `env`. TuiTui is configured only when `TUITUI_APPID` is set and GitLab only when `GITLAB_PROJECT_ID` or
 * `GITLAB_API_BASE_URL` is set, so an image started without them stays exactly as initialized (every Source off).
 * @throws When the resulting Source configuration is invalid, such as a GitLab project without `TUITUI_GROUP_ID` to route it to.
 */
export function seedDeployment(store: Store, env: SeedEnv, texts: SeedTexts): SeedResult {
  const changed: string[] = []
  const save = (block: SettingsBlock, next: Settings) => {
    const old = store.settings(), parsed = SettingsSchema.parse(next)
    if (same(old, parsed)) return
    const before = policyVersion(old), after = policyVersion(parsed)
    store.saveSettings(parsed, { source: 'sync', block, policyVersion: after, policyChanged: before !== after, notified: [] })
    changed.push(block)
  }
  const source = (id: string) => store.settings().sources[id] ?? { enabled: false, config: {} }

  const groupId = value(env, 'TUITUI_GROUP_ID')
  if (value(env, 'TUITUI_APPID')) {
    const current = source('tuitui')
    const groups = (current.config.groups as { groupId: string }[] | undefined) ?? []
    const config = tuituiKind.schema.parse({ ...current.config, ...defined({ appid: value(env, 'TUITUI_APPID'), sendBaseUrl: value(env, 'TUITUI_SEND_BASE_URL'),
      websocketUrl: value(env, 'TUITUI_WEBSOCKET_URL') }), secretEnv: 'TUITUI_SECRET',
    // Keep every group a project already routes to; the environment names only the first.
    groups: groupId && !groups.some(group => group.groupId === groupId) ? [...groups, { groupId }] : groups })
    const settings = store.settings()
    save('source:tuitui', { ...settings, sources: { ...settings.sources, tuitui: { enabled: true, config } } })
  }

  const gitlab = !!(value(env, 'GITLAB_PROJECT_ID') || value(env, 'GITLAB_API_BASE_URL'))
  if (gitlab) {
    const current = source('gitlab')
    const existing = (current.config.projects as { projectId: string }[] | undefined) ?? []
    const projectId = value(env, 'GITLAB_PROJECT_ID')
    // Seed the first project from the environment, but never rewrite a project the panel already configured.
    const seeded = projectId && !existing.some(item => item.projectId === projectId) ? [{ projectId, groups: groupId, events: '' }] : []
    const config = gitlabKind.schema.parse({ ...current.config, ...defined({ apiBaseUrl: value(env, 'GITLAB_API_BASE_URL') }),
      webhookSecretEnv: 'GITLAB_WEBHOOK_SECRET', readTokenEnv: 'GITLAB_READ_TOKEN', projects: [...existing, ...seeded] })
    const settings = store.settings()
    save('source:gitlab', { ...settings, sources: { ...settings.sources, gitlab: { enabled: true, config } } })
  }

  // The rules that tell the model what to do with a failed pipeline, one admission cell for each project that asks for a fix or a
  // summary (a pipeline failure has no sender, so without its cell the Policy ignores it), and the TuiTui users who may originate work.
  const settings = store.settings(), policy = settings.policy
  const projects = ((settings.sources.gitlab?.config.projects as { projectId: string; autofix?: string; issueOnFailure?: string }[] | undefined) ?? [])
    .filter(project => project.autofix === 'on' || project.issueOnFailure === 'on')
  const rules = [...policy.rules]
  if (gitlab) for (const [id, name, instruction] of [['gitlab-ci-fix', 'GitLab CI silent fix', texts.ciFix], ['gitlab-ci-triage', 'GitLab CI failure summary', texts.ciTriage]] as const) {
    if (!rules.some(rule => rule.id === id)) rules.push({ id, name, enabled: true, instruction })
  }
  const sources = { ...policy.sources }
  if (projects.length) {
    const part = sources.gitlab ?? { allowed: [], admission: {} }
    const admission = { ...part.admission }
    for (const project of projects) admission[project.projectId] ??= { unlistedUnaddressed: 'inferred' }
    sources.gitlab = { ...part, admission }
  }
  const allowed = (env.TUITUI_ALLOWED_USER_IDS ?? '').split(/[\s,]+/).map(item => item.trim()).filter(Boolean)
  if (allowed.length) {
    const part = sources.tuitui ?? { allowed: [], admission: {} }
    sources.tuitui = { ...part, allowed: [...part.allowed, ...allowed.filter(id => !part.allowed.some(entry => entry.id === id)).map(id => ({ id }))] }
  }
  save('policy', { ...settings, policy: { ...policy, rules, sources } })

  if (gitlab) {
    // The built-in delivery section names GitHub pull requests; say where this deployment's work goes, in front of it, but only
    // while it is still the built-in text, so an operator's rewrite is kept and a restart never adds the paragraph twice.
    const prompts = new Prompts(store, () => LIMITS.promptMaxChars.max, () => undefined, () => false)
    const current = prompts.current(), config = current.config, builtIn = defaultPrompts().delivery
    const next = { ...config, ...config.delivery === builtIn ? { delivery: `${texts.delivery}\n\n${config.delivery}` } : {},
      skills: config.skills.gitlab ? config.skills : { ...config.skills, gitlab: texts.skill } }
    if (!same(next, config)) { prompts.save(next, current.revision, 'sync'); changed.push('prompts') }
  }
  return { changed }
}

/**
 * Seeds the orchestrator database in `stateDir` while holding the lock the Runtime takes, so it never writes beside a running
 * dsh-superagent; a missing database means the deployment was not initialized and is an error.
 */
export function seedStateDir(stateDir: string, env: SeedEnv, seedDir: string): SeedResult {
  const texts = readSeedTexts(seedDir), database = join(stateDir, 'orchestrator.sqlite')
  if (!existsSync(database)) throw new Error(`No orchestrator database at ${database}; initialize the deployment first`)
  const release = lockSync(stateDir, { stale: 30_000 })
  try {
    const store = new Store(database)
    try { return seedDeployment(store, env, texts) } finally { store.close() }
  } finally { release() }
}
