# GitLab and TuiTui

This optional integration connects the self-hosted GitLab instance at `wisgit.qihoo.net` to TuiTui group notifications.
It is disabled by default and does not change the existing GitHub or Feishu Sources.

## Flow

```text
GitLab Project Webhook
        ↓ POST /webhooks/gitlab
GitLab Source: token check → durable event receipt → project/action filter
        ↓
Outbox
        ↓
TuiTui REST send API → configured group(s)

TuiTui WebSocket (outbound connection)
        ↓
ACK + durable event-id deduplication
```

The current version sends GitLab notifications and turns allowlisted @robot group messages into durable Triggers. TuiTui messages are acknowledged and deduplicated; GitLab write commands are still not executed.

## Enable the Sources

Enable both `gitlab` and `tuitui` Source plugins in the Cordis profile, then enable their Source cards in the panel.
The bundled patch keeps both plugins disabled by default.

### TuiTui configuration

Set the TuiTui Source fields:

- `appid`: the robot AppID.
- `secretEnv`: the environment variable containing the robot Secret.
- `sendBaseUrl`: SDK API base, default `https://im.live.360.cn:8282/robot` (`@qihoo/tuitui-bot-sdk` `apiBaseUrl`).
- `websocketUrl`: SDK WebSocket base, default `wss://im.live.360.cn:8282/robot` (`websocketBaseUrl`; the SDK appends `/callback/ws`).
- `groups`: group IDs the robot is allowed to send to. The robot must already be in each group.

The sender calls `POST /message/custom/send?appid=...&secret=...` and requires HTTP `200`, `errcode: 0`, and an empty `fails` list.

### GitLab configuration

Set the GitLab Source fields:

- `webhookSecretEnv`: environment variable containing the global `X-Gitlab-Token` value.
- `readTokenEnv`: optional read-only GitLab token variable for future detail enrichment.
- `apiBaseUrl`: default `https://wisgit.qihoo.net/api/v4`.
- `projects`: rows containing:
  - the numeric Project ID;
  - comma-separated TuiTui group IDs;
  - optional event keys such as `merge_request:merged` and `pipeline:failed`;
  - optional per-project Secret environment variable.

When the event list is empty, the default important-event set is enabled. Unknown events and projects without routes are recorded and acknowledged without sending a message.

## GitLab Webhook

Create a project webhook pointing to the public/reverse-proxied address of:

```text
POST /webhooks/gitlab
```

Enable the Merge Request, Issue, Pipeline and Comment/Note events needed by the project. Configure the same Secret in `X-Gitlab-Token` and the environment variable named by `webhookSecretEnv`.

The handler validates the request, persists the event receipt, queues one Outbox message per target group and returns `202 Accepted`. In the container deployment, add the `harness/compose.gitlab-webhook.yaml` overlay: it publishes only `POST /webhooks/gitlab` through a small proxy and never the panel, so management requests remain protected by loopback same-origin checks (see Container deployment below). Invalid JSON returns `400`; a body over 1 MB returns `413`; a missing or invalid Secret, or a payload from another instance than `apiBaseUrl`, returns `403`; a storage failure returns `500` without details so GitLab may retry. Secrets are compared in constant time.

## Health and operations

- `gitlab/webhook` reports the last webhook result.
- `tuitui/websocket` reports connection, reconnect and credential errors.
- `/health` reports process health; `/ready` should be checked together with the Source health entries.
- Use a test Project and test group first. Verify duplicate Webhooks, partial group failure, TuiTui reconnects and process restart before enabling more routes.

## Autofix, commands and Draft MR delivery

Full-pipeline autofix, TuiTui commands and approvals, RED/FIX/GREEN evidence and Draft MR delivery are specified in `docs/superagent-enterprise/` (start with `SPEC.md`). Read and write GitLab credentials remain separate, every GitLab write passes the host's write Policy, and no MR is ever merged automatically.

## Integration event operations

The management API exposes the durable integration receipts:

```text
GET  /orchestrator/api/integrations/events?limit=50
POST /orchestrator/api/integrations/events/<event-id>/retry
```

The retry endpoint requeues the GitLab event's per-group Outbox messages without changing already-sent message IDs.
It is intended for operator recovery after a TuiTui outage.

## Container deployment

The supported container deployment is the DeepSeek Harness Super Agent image under `harness/`. It is built from this repository, so it carries the GitLab and TuiTui Sources; the upstream image of the same tag does not:

```bash
cd harness
make superagent-build   # tags localhost/dsh-superagent:<version>
docker compose -p dsh-superagent -f compose.yaml -f compose.superagent.yaml up -d
```

- Put `TUITUI_*`, `GITLAB_*` and optional `MODEL_*` values in `harness/.env` (see `harness/.env.example`). Per-project secrets that a project row names in the panel (`secretEnv`, `writeTokenEnv`) go in the optional, git-ignored `harness/superagent.env`.
- On every start the entrypoint runs the seed step (`lib/gitlab-seed.js`): it writes the GitLab and TuiTui Source settings from those variables into the orchestrator database and adds the rules, the `gitlab` skill and the delivery paragraph from `seed/` only when they are missing, so panel edits survive restarts.
- `harness/superagent/sources.cordis.patch.yml` loads each Source plugin only when its variables are set (`GITLAB_PROJECT_ID` or `GITLAB_API_BASE_URL`; `TUITUI_APPID`). `MODEL_API_KEY` additionally loads the literal patch `harness/scripts/superagent-model-patch.cjs` renders as the default model.
- Add `-f compose.gitlab-webhook.yaml` to publish the webhook on `${GITLAB_WEBHOOK_BIND:-127.0.0.1}:${GITLAB_WEBHOOK_PORT:-3083}`; set the bind address to the interface GitLab reaches.
- The WeChat overlay (`harness/compose.wechat.yaml`) builds on the same local image, so GitLab and TuiTui stay available next to WeChat.
- The orchestrator still requires its GitHub repository settings; with only GitLab configured it reports `repositoryUnset`. A new orchestrator starts paused.

The older `docker-compose.yml` and `docker/` deployment is deprecated and kept only for existing installations.

## SQLite backup

In the container deployment the orchestrator database is `/home/node/.dsh/state/superagent/orchestrator.sqlite` in the `deepseek-harness` service of the `dsh-superagent` project. Take a consistent copy with SQLite's `VACUUM INTO` and copy it out:

```bash
cd harness
docker compose -p dsh-superagent -f compose.yaml -f compose.superagent.yaml exec -T deepseek-harness node --input-type=module \
  -e "import { DatabaseSync } from 'node:sqlite'; new DatabaseSync('/home/node/.dsh/state/superagent/orchestrator.sqlite').exec(\"VACUUM INTO '/tmp/orchestrator-backup.sqlite'\")"
docker compose -p dsh-superagent -f compose.yaml -f compose.superagent.yaml cp deepseek-harness:/tmp/orchestrator-backup.sqlite ./orchestrator-backup.sqlite
```

`docker/backup.sh` (deprecated) does the same for the old `docker-compose.yml` deployment, including an integrity check and seven-day retention. Keep the env files and the backup directory protected as they contain operational state.


## Protocol fixtures and strict validation

The repository keeps captured, redacted protocol fixtures under `tests/fixtures/`:

- `tuitui-group-chat.json`
- `tuitui-keepalive.json`
- `gitlab-real-merge-request-hook.json`
- `gitlab-real-pipeline-hook.json`

TuiTui frames validate the `{ event_id, header, body }` envelope and distinguish `keepalive` from `group_chat`. GitLab accepts the supported webhook kinds through the source schema before normalization. The deployment can temporarily set `GITLAB_CAPTURE_PAYLOADS_DIR` to capture new authenticated payloads for fixture updates; credential-shaped fields and CI variable values are redacted before writing.

## Live API enrichment

For each accepted GitLab webhook, the source calls the read-only GitLab API for project details when `GITLAB_READ_TOKEN` is available. The event receipt records whether enrichment used the live API or fell back to the webhook payload. Live acceptance was verified against Project `1789`, MR `!5`, and Pipeline `113425`.
