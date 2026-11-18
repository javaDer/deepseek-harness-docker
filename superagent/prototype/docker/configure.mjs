// DEPRECATED: superseded by harness/compose.superagent.yaml (image built from harness/Dockerfile.superagent). Kept for reference and for existing deployments; do not extend.
import { readFile } from 'node:fs/promises'
const base = process.env.SUPERAGENT_URL ?? 'http://127.0.0.1:3082'
const api = `${base}/orchestrator/api`
const headers = { 'content-type': 'application/json', 'x-orchestrator-request': '1' }

async function request(path, init = {}) {
  const response = await fetch(`${api}/${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } })
  const text = await response.text()
  let value
  try { value = JSON.parse(text) } catch { value = text }
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path} -> ${response.status}: ${text}`)
  return value
}

/**
 * The management API answers before every plugin has registered, so a Source written too early is refused as
 * `sourceNotInstalled` and the entrypoint exits (restarting the container forever). Wait for the Sources this script
 * configures, not just for the API.
 */
async function waitForApi(sources = []) {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const settings = await request('settings')
      // Stored instances of kinds that are not installed are still listed; only `installed` ones can be written.
      const installed = new Set((settings.sources ?? []).filter(item => item.installed !== false).map(item => item.id))
      if (sources.every(id => installed.has(id))) return settings
    } catch { /* The API is not up yet. */ }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error(`dsh-superagent management API did not install ${sources.join(', ')}`)
}

async function saveSource(settings, id, enabled, config, reload = true) {
  const source = settings.sources.find(item => item.id === id)
  if (!source) throw new Error(`Source ${id} is not installed; check the profile overlay`)
  const value = { enabled, config: { ...source.value.config, ...config } }
  if (JSON.stringify(value) === JSON.stringify(source.value)) return settings
  await request(`settings/source:${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ value, revision: source.revision }),
  })
  return reload ? await request('settings') : settings
}

let settings = await waitForApi(['tuitui', 'gitlab'])
settings = await saveSource(settings, 'tuitui', true, {
  appid: process.env.TUITUI_APPID,
  secretEnv: 'TUITUI_SECRET',
  sendBaseUrl: process.env.TUITUI_SEND_BASE_URL,
  websocketUrl: process.env.TUITUI_WEBSOCKET_URL,
  // Keep every group a project already routes to; the environment names only the first.
  groups: [...new Map([
    ...(settings.sources.find(item => item.id === 'tuitui')?.value.config.groups ?? []),
    { groupId: process.env.TUITUI_GROUP_ID },
  ].map(group => [group.groupId, group])).values()],
})
// Seed the first project from the environment, but never rewrite a project the panel already configured: an operator's
// autofix, delivery and toolchain settings must survive a restart, and further projects are added in the panel or API.
const existing = settings.sources.find(item => item.id === 'gitlab')?.value.config.projects ?? []
const seeded = process.env.GITLAB_PROJECT_ID && !existing.some(item => item.projectId === process.env.GITLAB_PROJECT_ID)
  ? [{ projectId: process.env.GITLAB_PROJECT_ID, groups: process.env.TUITUI_GROUP_ID, events: '' }] : []
settings = await saveSource(settings, 'gitlab', true, {
  apiBaseUrl: process.env.GITLAB_API_BASE_URL,
  webhookSecretEnv: 'GITLAB_WEBHOOK_SECRET',
  readTokenEnv: 'GITLAB_READ_TOKEN',
  projects: [...existing, ...seeded],
})
// The deployment check still needs a GitHub account and repository (see entrypoint.sh): configure the Source when both are
// supplied, and otherwise leave it alone so the setup problem names exactly what is missing.
if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY) {
  await saveSource(settings, 'github', true, {
    repository: process.env.GITHUB_REPOSITORY,
    cli: '/usr/local/bin/gh-agent',
    observeIssues: false,
    observePulls: false,
    observeComments: false,
    observeCi: false,
  }, false)
}

const allowedIds = (process.env.TUITUI_ALLOWED_USER_IDS ?? '').split(/[\s,]+/).map(value => value.trim()).filter(Boolean)
const seed = name => readFile(new URL(`../seed/${name}`, import.meta.url), 'utf8').then(text => text.trim())
// Seed what a GitLab deployment needs and the operator may later edit in the panel, only where it is missing: the rules that tell
// the model what to do with a failed pipeline, and one admission cell for each project that asks for one (a pipeline failure has
// no sender, so without its cell the Policy ignores it).
const policy = settings.blocks.policy
const projects = (settings.sources.find(item => item.id === 'gitlab')?.value.config.projects ?? [])
  .filter(project => project.autofix === 'on' || project.issueOnFailure === 'on')
const gitlabPolicy = policy.value.sources.gitlab ?? { allowed: [] }
const admission = { ...(gitlabPolicy.admission ?? {}) }
for (const project of projects) admission[project.projectId] ??= { unlistedUnaddressed: 'inferred' }
const rules = [...policy.value.rules]
for (const [id, name, file] of [['gitlab-ci-fix', 'GitLab CI silent fix', 'gitlab-ci-fix.txt'], ['gitlab-ci-triage', 'GitLab CI failure summary', 'gitlab-ci-triage.txt']]) {
  if (!rules.some(rule => rule.id === id)) rules.push({ id, name, enabled: true, instruction: await seed(file) })
}
const policyValue = { ...policy.value, rules, sources: { ...policy.value.sources,
  tuitui: { ...(policy.value.sources.tuitui ?? {}), allowed: allowedIds.map(id => ({ id })) },
  ...projects.length || policy.value.sources.gitlab ? { gitlab: { ...gitlabPolicy, admission } } : {} } }
if (JSON.stringify(policyValue) !== JSON.stringify(policy.value)) {
  await request('settings/policy', { method: 'PUT', body: JSON.stringify({ value: policyValue, revision: policy.revision }) })
}
// The built-in team sections describe GitHub pull requests as the way work is delivered, so a worker given any task reaches for one. Say
// where this deployment's work goes, in front of the built-in text, but only while the section is still that built-in text: an operator who
// rewrote it keeps it, and a restart never adds the paragraph twice.
const prompts = await request('prompts')
const config = prompts.current.config
const gitlabDelivery = await seed('gitlab-delivery.txt')
const next = { ...config,
  ...config.delivery === prompts.defaults.delivery ? { delivery: `${gitlabDelivery}\n\n${config.delivery}` } : {},
  skills: config.skills.gitlab ? config.skills : { ...config.skills, gitlab: await seed('gitlab-skill.md') } }
if (JSON.stringify(next) !== JSON.stringify(config)) {
  await request('prompts', { method: 'PUT', body: JSON.stringify({ baseRevision: prompts.current.revision, config: next }) })
}
console.log('Source settings configured')
