// DEPRECATED: superseded by harness/compose.superagent.yaml (image built from harness/Dockerfile.superagent). Kept for reference and for existing deployments; do not extend.
// Shows whether the rules, the gitlab skill and the delivery paragraph the management API holds still match seed/, so a drift
// between what an operator edited live and what the repository would seed is visible. It changes nothing.
// Usage: SUPERAGENT_URL=http://127.0.0.1:3082 node docker/seed-diff.mjs
import { readFile } from 'node:fs/promises'
const base = process.env.SUPERAGENT_URL ?? 'http://127.0.0.1:3082'
const get = async path => (await fetch(`${base}/orchestrator/api/${path}`, { headers: { 'x-orchestrator-request': '1' } })).json()
const seed = name => readFile(new URL(`../seed/${name}`, import.meta.url), 'utf8').then(text => text.trim())
const [settings, prompts] = await Promise.all([get('settings'), get('prompts')])
const rules = Object.fromEntries(settings.blocks.policy.value.rules.map(rule => [rule.id, rule.instruction.trim()]))
const rows = [
  ['rule gitlab-ci-fix', rules['gitlab-ci-fix'], await seed('gitlab-ci-fix.txt')],
  ['rule gitlab-ci-triage', rules['gitlab-ci-triage'], await seed('gitlab-ci-triage.txt')],
  ['skill gitlab', prompts.current.config.skills.gitlab?.trim(), await seed('gitlab-skill.md')],
  ['delivery paragraph', prompts.current.config.delivery.split('\n\n')[0]?.trim(), await seed('gitlab-delivery.txt')],
]
let drift = 0
for (const [name, live, seeded] of rows) {
  const state = live === undefined ? 'missing live' : live === seeded ? 'same' : 'DIFFERS'
  if (state !== 'same') drift++
  console.log(`${name.padEnd(24)} ${state}${state === 'DIFFERS' ? ` (live ${live.length} chars, seed ${seeded.length})` : ''}`)
}
console.log(drift ? `\n${drift} differ: live is what runs. Copy a live text into seed/ to keep it, or edit it in the panel to match the seed.` : '\nlive matches the repository seed')
process.exitCode = drift ? 1 : 0
