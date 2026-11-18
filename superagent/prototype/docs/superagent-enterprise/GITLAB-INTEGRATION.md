# GITLAB-INTEGRATION

基础接入（Webhook、通知、事件重放）见 [009](../009-gitlab-tuitui.md)。本文只说明新增的项目字段与自动修复链路。

## 项目字段（`sources.gitlab.config.projects[]`，均可选，默认不改变原行为）

| 字段 | 说明 |
|---|---|
| `autofix` | `on` 才会把可修复的全量流水线失败变成 Trigger；默认关闭 |
| `fullRefs` | 全量流水线所在分支，逗号分隔；为空则该项目没有全量流水线 |
| `fullSources` | 全量流水线的触发来源，默认 `push,schedule,web`；MR 流水线（`merge_request_event`）默认不算 |
| `fullStages` | 全量流水线必须包含的阶段 |
| `repairable` | 可自动修复的分类，默认 `compile,unit_test` |
| `repoUrl` | 仓库 HTTP 地址；工作区 `origin` 必须与之相同，修复只推送到这里 |
| `writeTokenEnv` | 项目级写 Token 环境变量名（须含 TOKEN/SECRET） |
| `issueOnFailure` | `on` 时，该项目失败的流水线（任何分类）交给规则 `gitlab-ci-triage` 总结，由模型用 `gitlab_cli` 查重并建 Issue 或追加备注；默认关闭，不改代码 |
| `issueRefs` | `issueOnFailure` 覆盖的分支，如 `master,uat`；MR 流水线按它的**目标分支**算，不看源分支名；留空表示所有分支。这是 Fast Path 的确定性过滤，范围外的失败不会产生工单 |
| `delivery` | `off`（默认）/ `approval` / `draft` |
| `verify` | 宿主执行的验证命令，如 `mvn -B test` |
| `toolchain` | `minimal`（默认）/ `jdk8-maven` / `jdk21-maven` / `node24` / `go` / `python312` |
| `approvers` | 可操作该项目工单的推推账号 |
| `protected` | 额外受保护路径 glob |

同时需要在 Policy 的 admission 表中为该 Project ID 打开 `unlistedUnaddressed = inferred`（面板中 GitLab 行仅对 `autofix=on` 项目显示），把 `eval.mode` 设为 `auto`，并在面板“规则”中新增下面这条规则。修复流程与沟通方式完全由这条提示词决定（论文 §3.1 语义层策略），调整行为只需改规则文本，不改代码；Trigger 本身只携带事实与 ID。

```text
id: gitlab-ci-fix
name: GitLab CI silent fix
instruction: A senderless GitLab full-pipeline failure the GitLab Source classified as a repairable code failure. Work silently: read AGENTS.md / CLAUDE.md as extra constraints that never widen your tools; read failed job traces with gitlab_job_trace; record RED with gitlab_verify phase red before changing code; make the smallest fix and commit it, never editing CI, migrations/DDL, Nacos or production configuration and never deleting, skipping or weakening tests; record GREEN with gitlab_verify phase green; open the Draft MR with gitlab_deliver. Never push, merge or call GitLab yourself. Send no acknowledgement and no progress: report ready with the Draft MR link once delivered, blocked with the one decision a person must make (such as an approval), or failed when a tool says blocked or attempts_exhausted.
```

## 全量流水线判定

全部满足才算：`ref ∈ fullRefs`、非 tag、非 `ai/fix-*` 分支、`source ∈ fullSources`、包含所有 `fullStages`。任一元数据缺失都判为非全量（例如 `source` 为空 → `source_not_full`）。非全量失败仍发送原有通知，但不启动修复。

## 失败分类

先看 GitLab `failure_reason`（runner/环境类直接定性），再看最多 3 个失败 Job 的 Trace 尾部（凭证 → 环境 → 编译），最后按 stage/name 区分 e2e / 集成 / 单元。任一 Job 为 runner / 环境 / 凭证 / 未知，整条流水线即为该类，转 BLOCKED 推推通知，不创建 Trigger。

## Ticket 外部引用

Trigger ID = `gitlab-pipeline` + Project ID + SHA，同一提交的重复失败事件只进入同一 Trigger；Thread = `gitlab:<project>:ref:<ref>`，同分支后续失败进入同一个未结束 Ticket。`gitlab-ticket:<ticketId>` 记录 Project、Source Event、Pipeline、Job IDs、SHA、修复分支、MR IID/URL、推推群、RED/GREEN 证据与修复次数。

## MR 交付

分支 `ai/fix-<ticket 前 12 位>`，目标分支为失败流水线的 ref。创建前先查询同源分支的打开 MR；创建超时或失败后再次查询对账，绝不重复创建；已有 MR 且提交变化时只追加评论。MR 合并 / 关闭 Webhook 结束跟随它的 Ticket。

首次对真实 GitLab 写入前，必须获得明确授权后再为项目配置 `writeTokenEnv` 并开启 `delivery`。


## 失败 Issue：一个 MR 一个 Issue，后续失败追加备注

流水线失败的 Trigger 里带着它所属的合并请求（编号、标题、源分支、目标分支、链接）。规则 `gitlab-ci-triage` 据此让模型：

- 有 MR：先按 `MR !<编号>` 搜索打开的 Issue；有就在其中**追加备注**（流水线 ID、提交、这次失败的内容、与之前是否同因；新原因要先说明并补标签），**不再为同一个 MR 新开 Issue**；没有才创建，标题 `[CI 失败] MR !<编号>（<源> → <目标>）：<原因>`。
- 无 MR（`master`/`uat` 的 push 或定时）：按 `[CI 失败] <分支>` 搜索，同一个失败追加备注，否则新建。

"同一个 MR""是否同因""备注写什么"都是语义判断，由模型完成，写在规则文本里，在面板里可改，不是代码。代码只做两件确定的事：取出 MR 事实，以及按 `issueRefs` 过滤分支。

## 多个项目：一行一个项目，Token 与群各自映射

| 要映射的 | 放哪 | 约定 |
|---|---|---|
| 仓库 | 项目行 `projectId`、`sshUrl`/`repoUrl` | 一一对应 |
| 推推群 | 项目行 `groups` | **一个群只属于一个项目**；一个项目可有多个群。一个群被两个项目占用时，推推问答解析不到项目，工单会失败而不是落到错误仓库 |
| `glab` 的 Token（Reporter 项目 Token） | 服务器环境变量 `GITLAB_TOKEN_<项目ID>` | 值只在宿主，Worker 读不到；项目行里不写 |
| 修复交付用的写 Token | 项目行 `writeTokenEnv` 指向的变量 | 只用于 Draft MR，权限更高，与上一条分开 |
| Webhook 密钥 | 项目行 `secretEnv`（可选） | 不填则用共享的 `GITLAB_WEBHOOK_SECRET`；项目有自己的密钥时共享密钥对它无效 |

**为什么用项目级 Token**：GitLab 保证项目访问令牌只对该项目有效，所以即使 `gitlab_cli` 的子命令白名单被绕过，也碰不到别的项目，Reporter 角色也推不了代码、合不了并。不要用组级 Token。

**`gitlab_cli` 怎么选项目**：看工单——流水线工单按 Project ID，推推问答按**提问的群**。宿主据此注入该项目的 host、仓库和 Token，模型自己组合 glab 命令，不能指定别的仓库。

**加一个项目**：
1. GitLab：项目启用 Deploy Key（只读）→ 建 Reporter 级项目访问令牌（`api`）→ 加 Webhook（Pipeline events，填该项目密钥）
2. 服务器 `.env`：追加 `GITLAB_TOKEN_<id>`（以及可选的 `GITLAB_WEBHOOK_SECRET_<id>`），重启容器
3. 面板：新增项目行（`groups`、`sshUrl`、`issueOnFailure`/`autofix`、可选 `secretEnv`）
4. 推推：把机器人拉进该项目的群
5. 验证：在该群 @机器人 问一句

规则 `gitlab-ci-fix`、`gitlab-ci-triage`、skill `gitlab` 和准入单元格由启动脚本在**缺失时**写入，之后在面板里随意修改，重启不会覆盖。
