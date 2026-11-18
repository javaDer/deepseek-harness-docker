# PLAN

| 阶段 | 内容 | 状态 | 证据 |
|---|---|---|---|
| 审计 | 阅读 core / sources / app / executor / tests，建立基线 | 完成 | [SPEC](SPEC.md) §一；基线 `pnpm check`：1208 通过 / 1 失败（locale） |
| P0 | TuiTui 收件箱与 ACK 顺序、GitLab Token/实例/Body/错误/落盘整改、Secret 脱敏 | 完成 | `tests/gitlab-tuitui-flow.spec.ts` |
| P1 | 全量流水线识别、失败分类、Pipeline Trigger、BLOCKED 通知、Ticket 外部引用 | 完成 | `tests/gitlab-pipeline.spec.ts`、flow spec |
| P2 | `gitlab_job_trace` / `gitlab_verify`，工具链 Profile、RED/GREEN 证据、次数与时长上限、工作区身份校验 | 完成 | `tests/gitlab-delivery.spec.ts` |
| P3 | `gitlab_deliver`：受保护变更检查、修复分支推送、Draft MR 幂等创建与对账、MR 合并结束 Ticket | 完成 | delivery spec、flow spec |
| P4 | TuiTui `/help /projects /task /retry /stop /approve /reject`，审批绑定 SHA 与有效期，生命周期通知 | 完成 | flow spec、delivery spec |
| P5 | 多项目隔离（工作区/Token/项目）、崩溃恢复、KV 持久化（无新表、无迁移） | 完成 | delivery spec 并发用例、flow spec 恢复用例 |

每阶段均先写测试，用旧实现取得 RED（TuiTui 3 个用例、GitLab 7 个用例在旧代码上失败），再实现到 GREEN。详见 [EXECUTION-REPORT](EXECUTION-REPORT.md)。
