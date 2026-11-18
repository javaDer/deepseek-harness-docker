# ACCEPTANCE

| # | 验收项 | 自动化测试（`describe › it`） |
|---|---|---|
| 1 | GitLab Webhook 重复事件 | flow：`turns a full pipeline failure into one admissible Trigger, however often GitLab redelivers it`；gitlab：`authenticates, routes, and deduplicates a webhook` |
| 2 | TuiTui ACK 后崩溃恢复 | flow：`recovers a message acknowledged just before the process crashed`、`retries a stuck inbox entry when the next message arrives`、`sends no ACK when the receipt cannot be stored` |
| 3 | 未授权用户触发任务 | flow：`answers /help to anyone in the group and denies ticket operations to non-approvers`、`lets an approver approve only a pending, unexpired request`；原 tuitui：`ignores unmentioned or unconfigured group messages` |
| 4 | 未授权 GitLab 项目触发任务 | flow：`refuses unauthorized projects, tokens and instances`、`never admits a pipeline Trigger without the project's admission cell` |
| 5 | 全量 Pipeline 失败识别 | pipeline：`recognizes a full pipeline only when ref, source and stages all match` |
| 6 | 非全量 Pipeline 不自动修复 | flow：`notifies but does not repair a pipeline that is not full` |
| 7 | Runner / 环境错误进入 BLOCKED | flow：`turns a runner or environment failure into a BLOCKED TuiTui notice`；pipeline：`classifies failures…`；delivery：`never counts an environment failure as RED`、`blocks a missing toolchain` |
| 8 | Code Agent 修复成功 | delivery：`records real RED and GREEN evidence, pushes the fix branch and opens one Draft MR` |
| 9 | Code Agent 修复失败 | delivery：`stops after the maximum number of failed GREEN attempts`（工具返回 attempts_exhausted，不直接发消息） |
| 10 | RED/FIX/GREEN 证据真实性 | delivery：成功用例（真实子进程退出码、计数、SHA；未提交拒绝 GREEN；无 GREEN 拒绝交付）、`separates functional failures from environment…` |
| 11 | GitLab Draft MR 创建 | delivery：成功用例（`Draft:` 标题、`ai/fix-*` 分支、MR 描述必含章节、Ticket 绑定 MR Thread） |
| 12 | MR 创建超时后的幂等对账 | delivery：`reconciles a timed-out MR create with GitLab instead of creating a second MR`、`reports blocked, not delivered, when a create fails` |
| 13 | Agent 自动合并被拒绝 | delivery：`allows only Draft MR creation from a fix branch and MR notes`（merge / approve / 自动合并参数） |
| 14 | 修改 CI 保护文件被拒绝 | delivery：`refuses a fix that edits CI configuration`、`refuses CI, migration, Nacos and production changes…` |
| 15 | DDL 和 Nacos 操作被拒绝 | delivery：`refuses DDL and Nacos changes`、`refuses CI, migration, Nacos…` |
| 16 | TuiTui 审批失效 | delivery：`waits for a TuiTui approval of the exact commit, which a new commit invalidates`；flow：过期审批用例 |
| 17 | 多项目并发隔离 | delivery：`keeps concurrent tickets of two projects on their own workspace, token and project`、`refuses a workspace whose origin is not the project repository` |
| 18 | 进程重启后的任务恢复 | flow：`keeps the Trigger of an acknowledged webhook through a failed hand-off and a restart`、TuiTui 崩溃用例；原 runtime 测试覆盖 Assignment 中断恢复 |
| 19 | 原有 TuiTui 功能回归 | `tests/tuitui.spec.ts`（未修改，全部通过） |
| 20 | 原有 GitLab 功能回归 | `tests/gitlab.spec.ts`、`tests/integration-events.spec.ts`（未修改，全部通过） |

flow = `tests/gitlab-tuitui-flow.spec.ts`，pipeline = `tests/gitlab-pipeline.spec.ts`，delivery = `tests/gitlab-delivery.spec.ts`。

## 人工验收步骤（需要真实环境，未自动执行）

1. 在测试项目与测试推推群配置 GitLab 项目行：`autofix=on`、`fullRefs`、`repoUrl`、`verify`、`toolchain`、`approvers`，`delivery=off`。
2. Policy：GitLab 行该 Project ID 的 `unlistedUnaddressed=inferred`，`eval.mode=auto`，按 [GITLAB-INTEGRATION](GITLAB-INTEGRATION.md) 新增 `gitlab-ci-fix` 规则。
3. 在测试项目制造单元测试失败并推送到 `fullRefs` 分支，确认：推推只收到原有失败通知、没有“已接受任务”之类的打扰，`/task <id>` 可查看；worker 记录 RED。
4. 制造 Runner 故障（例如指定不存在的 tag），确认收到 BLOCKED 通知且无 Ticket。
5. **获得明确授权后**，为测试项目配置项目级写 Token 与 `delivery=approval`，确认 Router 转达审批请求 → `/approve` → 测试项目出现 Draft MR，描述含 RED/FIX/GREEN；`/approve` 前推新提交会使审批失效。
6. 在 GitLab 中人工合并 Draft MR，确认 Ticket 结束并收到“已合并，任务完成”通知。
7. 重启容器，确认 `/ready` 正常、收件箱为空（`integration-inbox:` 无残留）。
