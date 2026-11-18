# ARCHITECTURE

```text
GitLab Webhook ──► gitlab.ts: Token(常量时间) → 实例校验 → 回执去重
                     │  失败 Pipeline 且 autofix=on
                     ├─► gitlab-pipeline.ts: 全量判定 → Trace(≤3 job, 4s) → 分类
                     │      可修复 ──► stash(Trigger) 与回执同事务 ──► drain → Engine.receive
                     │      不可修复 ─► BLOCKED 推推通知（Outbox）
                     └─► 普通通知 → Outbox → TuiTui
TuiTui WS ─► tuitui.ts: 回执 + stash(Trigger) 或 命令执行（同事务）→ ACK → drain
                                        └─► tuitui-commands.ts（授权 → Engine retry/stop、审批）
Engine: Gate(admission 行 = Project ID) → Eval(Assessor) → Decision → Ticket → Assignment
DshExecutor worker（无 GitLab 凭证）── 工具 ──► gitlab-delivery.ts
     gitlab_job_trace → gitlab_verify(red) → 修复并提交 → gitlab_verify(green) → gitlab_deliver
                                                         │ checkChange / 审批 / guardWrite
                                                         ▼
                                    git push <repoUrl> sha:refs/heads/ai/fix-<ticket>（无强推）
                                    POST merge_requests（Draft，超时后查询对账）
GitLab MR merged/closed Webhook ─► tickets.threadClosed(gitlab:<project>:mr:<iid>) ─► Ticket 结束
Worker ─ orchestrator_report ─► Router（主 Session）─► 推推回复（唯一对人出口）
```

## 模块

| 模块 | 职责 |
|---|---|
| `src/sources/inbox.ts` | Push Source 的持久化收件箱；`stash` 与事件回执同事务，`drain` 交给 Engine 后删除，启动时补投 |
| `src/sources/gitlab.ts` | Webhook 边界、项目配置、scope/policy/environment、Pipeline → Trigger、MR → Ticket 结束 |
| `src/sources/gitlab-pipeline.ts` | 纯函数：全量判定、失败分类、Trigger 构造与 worker 流程说明 |
| `src/sources/gitlab-records.ts` | KV：Ticket 外部引用与证据、审批、审计 |
| `src/sources/tuitui-commands.ts` | 推推命令解析、授权与执行 |
| `src/app/gitlab-delivery.ts` | 宿主侧写 Policy、受保护变更、验证与证据、推送与 Draft MR；结果只返回 Worker |

## 持久化

不新增表、不做 Schema 迁移，全部使用既有 `kv` 表（与原 `gitlab-event:` / `tuitui-event:` 回执相同方式）：

| Key 前缀 | 内容 |
|---|---|
| `integration-inbox:<triggerId>` | 尚未被 Engine 接收的 Trigger |
| `gitlab-ticket:<ticketId>` | Project / Pipeline / Job / SHA / 分支 / MR / RED / GREEN / 次数 / 进行中的外部操作 |
| `gitlab-approval:<ticketId>` | 审批请求：操作、SHA、状态、过期时间、审批人 |
| `gitlab-audit:<at>:<id>` | 命令、拒绝、交付的审计事件 |

## 与《Super-agent 设计探索》的对应

| 论文 | 本实现 |
|---|---|
| §2 双层架构：Router 对人，Worker 隔离执行、只向 Router 汇报 | 未改 Engine；`gitlab_*` 工具不发任何消息，结果经 Worker 报告由 Router 回复 |
| §3.1 两级过滤：程序层 Fast Path + 提示词语义层 Slow Path | Fast：Token、实例、项目白名单、全量判定、失败分类、admission 表；Slow：Eval + `gitlab-ci-fix` 规则（提示词，可在面板修改） |
| §3.2 Thread 订阅与直通 | `gitlab:<project>:ref:<ref>` 后续失败直通原工单；MR Thread 绑定工单，合并事件直通结束 |
| §3.3 Inline & Spill、链式召回 | Trigger 内联 Project / Pipeline / Job ID 与摘要，完整 Trace 经 `gitlab_job_trace` 按需读取（截断保留续读） |
| §3.4 投机执行：静默复现并修复 | 接单不通知、进度不通知；只在 BLOCKED、需审批、交付、失败时出声 |
| §4.2 IM 低打扰，异步信道结构化 | 推推短消息；MR 描述按 RED/FIX/GREEN、风险、回滚结构化 |
| §5.1 计算与状态分离 | 状态全部在 SQLite（收件箱、证据、审批、对账操作），进程可重启 |
| §8.4 使用凭证而不接触凭证 | 写 Token 只在宿主工具内，Worker 环境与上下文均无 GitLab 凭证 |

未覆盖（论文本身也列为方向或开放问题）：§4.1 异步 ReAct（Harness 默认未开启）、§5.2 端侧 daemon / BYOM、§6 Watchdog 模型巡检（本实现以 3 次 GREEN、4 小时硬上限兜底）。
