# SPEC：有限自主 AI Native 研发工作台（增量）

本文是在 [009 GitLab and TuiTui](../009-gitlab-tuitui.md) 之上的增量规格。Engine、Ticket 状态机、Policy Gate、Effects、Outbox、DshExecutor 均保持原样；本次只在 Source 层、Executor 工具层和 KV 记录上增加能力。

## 一、源码审计结论（2026-11-04，基于 commit c21df7c）

### 已实现且有测试
- Engine：Trigger 去重（按 Trigger ID）、Eval、Decision、Ticket、Assignment、`retryTicket` / `stopTicket`、恢复中断的 Assignment。
- Store：SQLite WAL + `synchronous=FULL`，嵌套 SAVEPOINT 的 `atomic`，`effect` 持久化队列，Outbox 回执幂等。
- GitLab Source：Webhook Token 校验、按 Project ID 路由、事件回执去重、按群生成 Outbox 通知、只读 API 补充项目信息、积压通知重放（integration-events）。
- TuiTui Source：REST 发送（含部分失败重试）、WebSocket 重连与 ACK、事件回执去重、白名单群 @机器人 → Trigger。
- DshExecutor：每 Ticket 独立工作目录与 Session、prepare 命令、凭证形变量剥离（`KEY|PASSWORD|SECRET|TOKEN`）、worker git 隔离配置。
- 备份：`docker/backup.sh`（`VACUUM INTO` + `PRAGMA integrity_check`）。

### 已实现但存在缺陷（本次修复）
| 缺陷 | 位置 | 影响 |
|---|---|---|
| TuiTui 先写回执、ACK，再 `receive`；`receive` 失败或进程崩溃时回执已存在，重投被判重复 | `src/sources/tuitui.ts` | 已 ACK 的消息永久丢失 |
| GitLab Token 用 `!==` 比较 | `src/sources/gitlab.ts` | 时序侧信道 |
| Webhook 错误返回 `String(error)`，Body 超限返回 400，存储失败返回 400 | `src/sources/gitlab.ts` | 泄露解析细节；GitLab 不重试存储失败 |
| `GITLAB_CAPTURE_PAYLOADS_DIR` 原样落盘 Payload | `src/sources/gitlab.ts` | CI 变量等敏感值落盘 |
| 未校验 Payload 所属 GitLab 实例 | `src/sources/gitlab.ts` | 共享 Token 泄露后可伪造其他实例事件 |
| `GitlabApi.request` 接受任意路径 | `src/sources/gitlab.ts` | `../`、绝对 URL 可让只读 Token 发往他处 |
| TuiTui 健康信息与 Outbox 错误可能包含带 `secret=` / `auth=` 的 URL | `src/sources/tuitui.ts` | Secret 写入健康面板与 effect 表 |

### 未实现（本次新增）
GitLab Pipeline → Trigger、全量流水线识别、失败分类、BLOCKED 通知、Ticket 外部引用、RED/FIX/GREEN 证据、工具链 Profile、受保护文件 Policy、GitLab 写操作 Policy、修复分支推送、Draft MR 幂等创建与超时对账、MR 合并/关闭 → Ticket 结束、TuiTui 命令与审批、Ticket 生命周期推推通知、Push Source 持久化收件箱。

### 可直接复用
Engine 全部命令、Policy Gate 的 admission 表（CI 无发送者 → `unlistedUnaddressed` 单元格）、Outbox、Effects、`Tickets.bind` / `threadClosed`、SourceKind 的 `scope` / `policy.rows` / `environment` 扩展点、DshExecutor 工作区与 Session。

### 风险与测试缺口（审计时）
- 无 TuiTui 崩溃恢复测试、无未授权项目测试、无 Webhook HTTP 边界测试。
- 基线 `tests/environment.spec.ts` 在中文 locale 的 macOS 上失败（git 输出中文），与本次改动无关。

## 二、增量需求与约束映射

| 约束 | 落地方式 |
|---|---|
| 不重写 Engine / 不另建状态机 | Pipeline 失败成为普通 `Trigger`（`source: gitlab`），经 Gate → Eval → Decision → Ticket；Ticket 外部引用存 KV |
| 外部写操作经 Policy | 所有 GitLab 写调用经 `guardWrite`；推送只发往项目配置的 `repoUrl`；worker 无任何 GitLab 凭证 |
| 禁止自动合并 / 绕过审批与保护分支 | `guardWrite` 只允许创建 Draft MR 与 MR 评论，拒绝 merge/approve/protected/variables 及自动合并参数；不强推 |
| 禁止 DDL / Nacos / 改 CI / 弱化测试 | `checkChange` 拒绝受保护路径、DDL、Nacos 发布、删除或跳过测试 |
| 幂等 / 持久化 / 恢复 / 审计 | 收件箱 + 回执同事务；Trigger ID = 项目 + SHA；MR 创建前后对账；`gitlab-audit:` 审计 |
| 无验证证据不宣称完成 | GREEN 必须由宿主执行验证命令且在当前 HEAD 通过，交付前强制校验 |
| 未授权不写生产 | `delivery` 默认 `off`；真实 GitLab 写入需运维为项目配置写 Token 并开启 |
