import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readSeedTexts, seedDeployment, seedStateDir } from '../src/app/gitlab-seed.ts'
import { Prompts, defaultPrompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { LIMITS } from '../src/limits.ts'
import { SettingsSchema } from '../src/policy.ts'

const texts = readSeedTexts(join(import.meta.dirname, '..', 'seed'))
const env = { TUITUI_APPID: 'app', TUITUI_GROUP_ID: 'g1', TUITUI_ALLOWED_USER_IDS: 'alice', TUITUI_SEND_BASE_URL: 'https://t.example',
  TUITUI_WEBSOCKET_URL: 'wss://t.example/ws', GITLAB_API_BASE_URL: 'https://wisgit.example/api/v4', GITLAB_PROJECT_ID: '1' }

/** An initialized database, every Source off as the image's defaults are, holding what an operator may already have configured. */
function deployment(initial: { projects?: unknown[]; rules?: unknown[]; skills?: Record<string, string>; gitlabPolicy?: unknown; delivery?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'gitlab-seed-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  const settings = store.settings()
  store.saveSettings(SettingsSchema.parse({ ...settings, paused: true, sources: { github: { enabled: false, config: {} }, feishu: { enabled: false, config: {} },
    tuitui: { enabled: false, config: {} }, gitlab: { enabled: false, config: initial.projects ? { projects: initial.projects } : {} } },
  policy: { ...settings.policy, rules: initial.rules ?? settings.policy.rules, sources: initial.gitlabPolicy ? { gitlab: initial.gitlabPolicy } : {} } }))
  const prompts = new Prompts(store, () => LIMITS.promptMaxChars.max, () => undefined, () => false)
  if (initial.skills || initial.delivery) {
    const config = defaultPrompts()
    prompts.save({ ...config, ...initial.delivery ? { delivery: initial.delivery } : {}, skills: { ...config.skills, ...initial.skills } }, 0, 'panel')
  }
  return { directory, store, settings: () => store.settings(), prompts: () => prompts.current().config, seed: () => seedDeployment(store, env, texts) }
}

describe('gitlab-seed', () => {
  it('turns on TuiTui and GitLab and seeds the rules, the skill and one admission cell for each project that asks for a fix or a summary', () => {
    const { settings, prompts, seed } = deployment({ projects: [{ projectId: '1', groups: 'g1', events: '', issueOnFailure: 'on' },
      { projectId: '2', groups: 'g2', events: '', autofix: 'on' }, { projectId: '3', groups: 'g3', events: '' }] })
    const before = settings().policy.rules.map(rule => rule.id)
    expect(seed().changed).toEqual(['source:tuitui', 'source:gitlab', 'policy', 'prompts'])
    const { sources, policy, paused } = settings()
    expect(paused).toBe(true)
    expect(sources.tuitui).toMatchObject({ enabled: true, config: { appid: 'app', secretEnv: 'TUITUI_SECRET', sendBaseUrl: 'https://t.example', groups: [{ groupId: 'g1' }] } })
    expect(sources.gitlab).toMatchObject({ enabled: true, config: { apiBaseUrl: 'https://wisgit.example/api/v4', webhookSecretEnv: 'GITLAB_WEBHOOK_SECRET', readTokenEnv: 'GITLAB_READ_TOKEN' } })
    expect((sources.gitlab!.config.projects as { projectId: string }[]).map(project => project.projectId)).toEqual(['1', '2', '3'])
    expect(sources.github?.enabled).toBe(false)
    expect(policy.rules.map(rule => rule.id)).toEqual([...before, 'gitlab-ci-fix', 'gitlab-ci-triage'])
    expect(policy.rules.find(rule => rule.id === 'gitlab-ci-triage')!.instruction).toContain('One Issue per merge request')
    expect(policy.sources.gitlab!.admission).toEqual({ 1: { unlistedUnaddressed: 'inferred' }, 2: { unlistedUnaddressed: 'inferred' } })
    expect(policy.sources.tuitui!.allowed).toEqual([{ id: 'alice' }])
    expect(prompts().skills.gitlab).toContain('gitlab_cli')
    expect(prompts().delivery).toMatch(/^This deployment works on GitLab projects/)
    expect(prompts().delivery.endsWith(defaultPrompts().delivery)).toBe(true)
  })
  it('adds the environment\'s project when the panel has none', () => {
    const { settings, seed } = deployment()
    seed()
    expect(settings().sources.gitlab!.config.projects).toEqual([{ projectId: '1', groups: 'g1', events: '' }])
  })
  it('writes nothing the second time, so a restart never overwrites what an operator edited', () => {
    const { store, seed } = deployment({ projects: [{ projectId: '1', groups: 'g1', events: '', issueOnFailure: 'on' }] })
    seed()
    const revision = store.settingsHistory(1)[0]!.revision
    expect(seed().changed).toEqual([])
    expect(store.settingsHistory(1)[0]!.revision).toBe(revision)
  })
  it('leaves a delivery section an operator already rewrote exactly as it is', () => {
    const { prompts, seed } = deployment({ delivery: 'my own delivery rules' })
    seed()
    expect(prompts().delivery).toBe('my own delivery rules')
  })
  it('adds the delivery paragraph once, however many times it starts', () => {
    const { prompts, seed } = deployment()
    seed(); seed(); seed()
    expect(prompts().delivery.match(/This deployment works on GitLab projects/g)).toHaveLength(1)
  })
  it('keeps an operator\'s edited rule, skill and admission cell, and every project already configured', () => {
    const { settings, prompts, seed } = deployment({ projects: [{ projectId: '1', groups: 'g1', events: '', issueOnFailure: 'on', secretEnv: 'KEEP_ME' },
      { projectId: '9', groups: 'g9', events: '', autofix: 'on' }],
    rules: [{ id: 'gitlab-ci-triage', name: 'mine', enabled: false, instruction: 'my own words' }], skills: { gitlab: 'my own skill' },
    gitlabPolicy: { allowed: [], admission: { 1: { unlistedUnaddressed: 'ignore' } } } })
    seed()
    expect(settings().policy.rules.find(rule => rule.id === 'gitlab-ci-triage')).toEqual({ id: 'gitlab-ci-triage', name: 'mine', enabled: false, instruction: 'my own words' })
    expect(prompts().skills.gitlab).toBe('my own skill')
    expect(settings().policy.sources.gitlab!.admission[1]).toEqual({ unlistedUnaddressed: 'ignore' })
    expect((settings().sources.gitlab!.config.projects as { projectId: string; secretEnv?: string }[]).map(project => [project.projectId, project.secretEnv]))
      .toEqual([['1', 'KEEP_ME'], ['9', undefined]])
  })
  it('leaves a deployment with no GitLab project that wants anything without a gitlab policy part', () => {
    const { settings, seed } = deployment({ projects: [{ projectId: '1', groups: 'g1', events: '' }] })
    seed()
    expect(settings().policy.sources).not.toHaveProperty('gitlab')
  })
  it('changes nothing when neither TuiTui nor GitLab is named', () => {
    const { store, settings, prompts } = deployment()
    const before = settings(), delivery = prompts().delivery
    expect(seedDeployment(store, {}, texts).changed).toEqual([])
    expect(settings()).toEqual(before)
    expect(prompts().delivery).toBe(delivery)
  })
  it('refuses a state directory that was never initialized', () => {
    expect(() => seedStateDir(mkdtempSync(join(tmpdir(), 'gitlab-seed-')), env, join(import.meta.dirname, '..', 'seed'))).toThrow('No orchestrator database')
  })
  it('seeds an initialized state directory under its lock', () => {
    const { directory, store } = deployment()
    store.close()
    expect(seedStateDir(directory, env, join(import.meta.dirname, '..', 'seed')).changed).toContain('source:gitlab')
  })
})
