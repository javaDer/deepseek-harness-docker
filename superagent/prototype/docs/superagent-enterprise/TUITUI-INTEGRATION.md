# TUITUI-INTEGRATION

## 可靠接收

```text
WebSocket 帧 → 解析 → atomic{ 回执 tuitui-event:<id>；Trigger 写入 integration-inbox；或执行命令并入队回复 } → ACK → drain → Engine
```

- 事务失败不 ACK，推推会重投。
- ACK 后 `receive` 失败或进程崩溃：Trigger 仍在收件箱，下一次 `drain`（启动时、下一条消息时）补投；Engine 按 Trigger ID 去重，补投不会重复。
- 重投已 ACK 的事件：回执已存在，不再处理。
- Secret 在健康信息与发送错误中脱敏（`secret=` / `auth=` 与 Secret 原值）。

## 命令

在白名单群中 @机器人 后以 `/` 开头即为命令，命令不会成为 Trigger：

| 命令 | 权限 | 作用 |
|---|---|---|
| `/help` | 群内任何人 | 命令列表 |
| `/projects` | 群内任何人 | 本人作为 approver 的项目 |
| `/task <id>` | 项目 approver | 状态、Pipeline、SHA、Draft MR、审批 |
| `/retry <id>` | 项目 approver | `Engine.retryTicket` |
| `/stop <id>` | 项目 approver | `Engine.stopTicket`（撤销 Mandate） |
| `/approve <id>` | 项目 approver | 批准待审批交付；若 worker 已报告 blocked 则自动 retry |
| `/reject <id>` | 项目 approver | 拒绝交付 |

所有拒绝与执行写入 `gitlab-audit:`。命令与回复在同一事务内，重复帧不会重复执行。

## 通知节点

遵循论文 §2.2 / §4.2：Worker 与宿主工具都不直接对人说话。工具只把结果返回给 Worker，Worker 用 `orchestrator_report` 汇报，由 Router（主 Session）统一决定是否在推推回复；IM 只在需要决策或验收时出声（静默复现并修复，§3.4）。

| 节点 | 谁发 |
|---|---|
| BLOCKED（环境 / 凭证 / Runner，未创建工单） | GitLab Source，确定性通知（Fast Path，无 Worker 参与） |
| 等待审批 | Worker 报告 blocked，Router 转达 `/approve` 请求 |
| Draft MR 已创建 | Worker 报告 ready，Router 回复结果 |
| 修复次数耗尽 / 执行失败 | Worker 报告 failed，Router 转达 |
| 任务接受、普通进度 | 不通知（静默） |
| 取消 / 完成 / 合并 | 原有 Ticket 结束逻辑与 Router |

推推发送失败只影响 Outbox 重试，不影响 Ticket 状态。
