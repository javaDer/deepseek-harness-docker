# RECOVERY

| 故障 | 行为 |
|---|---|
| TuiTui 事务失败 | 不 ACK，推推重投 |
| TuiTui ACK 后崩溃 / `receive` 失败 | Trigger 在 `integration-inbox:`，启动或下一条消息时 `drain` 补投；Engine 去重 |
| GitLab Webhook 存储失败 | 返回 500，GitLab 重试；回执未写入，不会被判重复 |
| GitLab 已 202 但 `receive` 失败 / 崩溃 | Trigger 与回执同事务写入收件箱，启动时或下一个 Webhook 时补投 |
| Webhook 重复投递 | 回执去重；同 SHA 的不同事件共用 Trigger ID |
| Draft MR 创建超时 | 记录 `operation`，立即按源分支查询；有则绑定，无则返回 blocked，重试前再次查询，绝不重复创建 |
| 修复推送失败 | 返回 blocked，不写 MR；重试时以同一 SHA 非强制推送，幂等 |
| 进程重启中的 worker | DshExecutor `resume` 规则（原有） |
| 推推发送失败 | Outbox 重试；Ticket 状态不受影响；可用 integration-events 重放 GitLab 通知 |
| 自动修复循环 | `ai/fix-*` 分支与 MR 流水线不触发修复；同 SHA 只一个 Trigger；GREEN 3 次上限；4 小时上限 |

## 数据库

- 仍为 SQLite WAL + `synchronous=FULL`；本次无 Schema 变更，无需迁移，旧数据不受影响。
- 备份与完整性检查沿用 `docker/backup.sh`（`VACUUM INTO` 后 `PRAGMA integrity_check`）。恢复：停止服务，用备份替换 `orchestrator.sqlite` 并删除同目录 `-wal` / `-shm`，再启动。
