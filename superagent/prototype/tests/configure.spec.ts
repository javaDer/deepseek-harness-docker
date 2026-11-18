import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const exec = promisify(execFile)
let server: Server | undefined
afterEach(async () => { await new Promise(resolve => server ? server.close(resolve) : resolve(undefined)); server = undefined })

/** A management API holding just what docker/configure.mjs reads and writes, recording every PUT. */
async function fake(initial: { projects?: unknown[]; rules?: unknown[]; skills?: Record<string, string>; gitlabPolicy?: unknown; delivery?: string } = {}) {
  const puts: { path: string; body: any }[] = []
  const state = {
    sources: { tuitui: { enabled: false, config: {}, revision: 0 }, gitlab: { enabled: false, config: { projects: initial.projects ?? [] }, revision: 0 },
      github: { enabled: false, config: {}, revision: 0 } } as Record<string, { enabled: boolean; config: any; revision: number }>,
    policy: { value: { rules: initial.rules ?? [{ id: 'copy', name: 'Copy', enabled: true, instruction: 'x' }],
      sources: { ...initial.gitlabPolicy ? { gitlab: initial.gitlabPolicy } : {} } }, revision: 0 },
    prompts: { revision: 0, config: { communication: 'c', scope: 's', delivery: initial.delivery ?? 'built-in delivery text', skills: initial.skills ?? {} } },
    defaults: { communication: 'c', scope: 's', delivery: 'built-in delivery text' },
  }
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk)).on('end', () => {
      const path = (req.url ?? '').replace('/orchestrator/api/', ''), body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
      const send = (value: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (req.method === 'GET' && path === 'settings') return send({ sources: Object.entries(state.sources).map(([id, item]) => ({ id, kind: id, installed: true, value: { enabled: item.enabled, config: item.config }, revision: item.revision })),
        blocks: { policy: state.policy } })
      if (req.method === 'GET' && path === 'prompts') return send({ current: state.prompts, defaults: state.defaults })
      if (req.method === 'PUT') {
        puts.push({ path, body })
        if (path.startsWith('settings/source:')) { const item = state.sources[decodeURIComponent(path.slice('settings/source:'.length))]!; Object.assign(item, { enabled: body.value.enabled, config: body.value.config, revision: item.revision + 1 }) }
        else if (path === 'settings/policy') state.policy = { value: body.value, revision: state.policy.revision + 1 }
        else if (path === 'prompts') state.prompts = { revision: state.prompts.revision + 1, config: body.config }
        return send({ saved: true })
      }
      res.writeHead(404); res.end()
    })
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  const run = () => exec('node', ['docker/configure.mjs'], { env: { PATH: process.env.PATH ?? '', SUPERAGENT_URL: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`,
    TUITUI_APPID: 'app', TUITUI_GROUP_ID: 'g1', TUITUI_ALLOWED_USER_IDS: 'alice', TUITUI_SEND_BASE_URL: 'https://t.example', TUITUI_WEBSOCKET_URL: 'wss://t.example/ws',
    GITLAB_API_BASE_URL: 'https://wisgit.example/api/v4', GITLAB_PROJECT_ID: '1' } })
  return { state, puts, run }
}

describe('docker/configure.mjs', () => {
  it('seeds the rules, the skill and one admission cell for each project that asks for a fix or a summary', async () => {
    const { state, run } = await fake({ projects: [{ projectId: '1', groups: 'g1', events: '', issueOnFailure: 'on' }, { projectId: '2', groups: 'g2', events: '', autofix: 'on' },
      { projectId: '3', groups: 'g3', events: '' }] })
    await run()
    expect(state.policy.value.rules.map((rule: any) => rule.id)).toEqual(['copy', 'gitlab-ci-fix', 'gitlab-ci-triage'])
    expect(state.policy.value.rules.every((rule: any) => rule.instruction.length > 0 && rule.instruction.length <= 2000)).toBe(true)
    // A merge request keeps one Issue and later failures are added to it: the rule says so, since the model is what tells them apart.
    const triage = (state.policy.value.rules.find((rule: any) => rule.id === 'gitlab-ci-triage') as { instruction: string }).instruction
    expect(triage).toContain('One Issue per merge request')
    expect(triage).toContain('meta.mr')
    expect(triage).toContain('Never open a second Issue for the same merge request')
    expect((state.policy.value.sources as any).gitlab.admission).toEqual({ 1: { unlistedUnaddressed: 'inferred' }, 2: { unlistedUnaddressed: 'inferred' } })
    expect(state.prompts.config.skills.gitlab).toContain('gitlab_cli')
    // The delivery section is where every worker learns where work goes; the default says GitHub pull requests, so it is told otherwise.
    expect(state.prompts.config.delivery).toMatch(/^This deployment works on GitLab projects/)
    expect(state.prompts.config.delivery).toContain('never open a GitHub pull request')
    expect(state.prompts.config.delivery.endsWith('built-in delivery text')).toBe(true)
    expect((state.policy.value.sources as any).tuitui).toEqual({ allowed: [{ id: 'alice' }] })
  })
  it('writes nothing the second time, so a restart never overwrites what an operator edited', async () => {
    const { puts, run } = await fake({ projects: [{ projectId: '1', groups: 'g1', events: '', issueOnFailure: 'on' }] })
    await run(); puts.length = 0
    await run()
    expect(puts).toEqual([])
  })
  it('leaves a delivery section an operator already rewrote exactly as it is', async () => {
    const { state, run } = await fake({ delivery: 'my own delivery rules' })
    await run()
    expect(state.prompts.config.delivery).toBe('my own delivery rules')
  })
  it('adds the delivery paragraph once, however many times it starts', async () => {
    const { state, run } = await fake()
    await run(); await run(); await run()
    expect(state.prompts.config.delivery.match(/This deployment works on GitLab projects/g)).toHaveLength(1)
  })
  it('keeps an operator\'s edited rule, skill and admission cell, and every project already configured', async () => {
    const { state, run } = await fake({ projects: [{ projectId: '1', groups: 'g1', events: '', issueOnFailure: 'on', writeTokenEnv: 'KEEP_ME' }, { projectId: '9', groups: 'g9', events: '', autofix: 'on' }],
      rules: [{ id: 'gitlab-ci-triage', name: 'mine', enabled: false, instruction: 'my own words' }], skills: { gitlab: 'my own skill' },
      gitlabPolicy: { allowed: [], admission: { 1: { unlistedUnaddressed: 'ignore' } } } })
    await run()
    expect(state.policy.value.rules.find((rule: any) => rule.id === 'gitlab-ci-triage')).toEqual({ id: 'gitlab-ci-triage', name: 'mine', enabled: false, instruction: 'my own words' })
    expect(state.prompts.config.skills.gitlab).toBe('my own skill')
    expect((state.policy.value.sources as any).gitlab.admission[1]).toEqual({ unlistedUnaddressed: 'ignore' })
    expect(state.sources.gitlab!.config.projects.map((project: any) => [project.projectId, project.writeTokenEnv])).toEqual([['1', 'KEEP_ME'], ['9', undefined]])
  })
  it('leaves a deployment with no GitLab project that wants anything without a gitlab policy part', async () => {
    const { state, run } = await fake({ projects: [{ projectId: '1', groups: 'g1', events: '' }] })
    await run()
    expect(state.policy.value.sources).not.toHaveProperty('gitlab')
  })
})
