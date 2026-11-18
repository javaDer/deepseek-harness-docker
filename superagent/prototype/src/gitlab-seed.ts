/**
 * `node lib/gitlab-seed.js <stateDir> [seedDir]`: seeds the GitLab (wisgit) and TuiTui deployment named by the environment into an
 * initialized orchestrator database before DSH starts. Prints what changed; exits non-zero when the configuration is invalid.
 */
import { seedStateDir } from './app/gitlab-seed.ts'
import { packagePath } from './infra/paths.ts'

const [stateDir, seedDir = packagePath('seed')] = process.argv.slice(2)
if (!stateDir) {
  process.stderr.write('usage: gitlab-seed <stateDir> [seedDir]\n')
  process.exit(2)
}
try {
  const { changed } = seedStateDir(stateDir, process.env, seedDir)
  process.stdout.write(changed.length ? `dsh-superagent seed: updated ${changed.join(', ')}\n` : 'dsh-superagent seed: nothing to change\n')
} catch (error) {
  process.stderr.write(`dsh-superagent seed failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}
