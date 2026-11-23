# Vendored dsh-superagent prototype

Snapshot of the dsh-superagent-prototype application, vendored so `Dockerfile.superagent`
builds the Super Agent image from this repository instead of an upstream tarball.

- Source: `dsh-superagent-prototype`, branch `merge-harness-wechat`, commit `506e56e`
  (local checkout `~/Work/orca/dsh-superagent-prototype/mergen` at vendor time).
- Carries the GitLab (wisgit) and TuiTui Sources, the offline `gitlab-seed`, and the
  DSH 0.2.2 container compatibility formerly applied via `container-compat.patch`.
- Excluded from the snapshot: `harness/` (this packaging repo lives there as a subtree),
  `node_modules/`, `lib/` (build output), `.git/`, `.env*`, `._*`, `.DS_Store`,
  `.artifacts/`, `coverage/`.
- `docs/`, `examples/`, `scripts/`, `docker/` are test dependencies (`tests/docs.spec.ts`,
  `service-script.spec.ts`, `configure.spec.ts`), not dead weight — keep them.
- `.dockerignore` and `.gitignore` are test dependencies too: `tests/locales.spec.ts`
  reads both and requires the AppleDouble exclusion lines.

Do not edit this tree in place: `tests/docs.spec.ts` requires `docs/007-architecture.md`
to list every `src/` and `tests/` file exactly. To refresh, re-copy the items above from
the prototype checkout and update the commit recorded here.
## Local divergences (not upstream)

- GitHub deployment repository is optional when another work Source (GitLab/TuiTui) is enabled (`src/deployment.ts`, `src/app/setup.ts`).
- TuiTui transport uses `@qihoo/tuitui-bot-sdk` 1.0.28 (pinned; also in `superagent/runtime/package.json`) instead of hand-written REST/WebSocket (`src/sources/tuitui.ts`).
- Tool parameters are JSON round-tripped before registration (`src/app/sessions.ts`): zod 4.4.3 `toJSONSchema` adds a non-enumerable `~standard` key, which DSH rejects as "parameters must be lossless JSON before schema projection".
