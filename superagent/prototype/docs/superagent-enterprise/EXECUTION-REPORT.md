# EXECUTION-REPORT（2026-11-04）

分支 `fix`（基于 `c21df7c`），仅本地工作区改动；**未 Commit、未 Push、未对任何真实 GitLab / 推推写入**。

## 实际执行的命令与结果

| 命令 | 时点 | 退出码 | 结果 |
|---|---|---|---|
| `pnpm check` | 改动前基线 | 1 | typecheck 通过；测试 62 文件 / 1209 用例：1208 通过、1 失败、0 跳过；build 未执行（被测试失败中断） |
| `pnpm build` | 改动前基线 | 0 | 构建成功 |
| `pnpm vitest run tests/gitlab-tuitui-flow.spec.ts`（旧 `receiveTuiTuiEvent`） | RED | 1 | TuiTui 3 用例失败 |
| 同上（旧 `handleGitlabWebhook`） | RED | 1 | GitLab 7 用例失败 |
| `pnpm check` | 最终 | 1 | typecheck 通过；测试 65 文件 / 1244 用例：**1243 通过、1 失败、0 跳过**；build 未执行（被测试失败中断） |
| `pnpm typecheck` | 最终 | 0 | 通过 |
| `pnpm build` | 最终 | 0 | 构建成功 |

唯一失败用例 `tests/environment.spec.ts › agent git configuration › ignores the operator's global and system git configuration…` 在改动前已失败：本机系统语言 `zh-Hans-CN`，git 输出“作者身份未知…未提供邮件地址”，而断言匹配英文 `no email was given`。本次未修改该测试与 `src/infra/environment.ts`。在英文 locale 环境中应复核。

新增测试 35 个（pipeline 5、delivery 15、flow 15），原有 1209 个用例未修改。

## 实际修改文件

- 修改：`src/sources/gitlab.ts`、`src/sources/tuitui.ts`、`src/sources/host.ts`、`src/app/source-context.ts`、`src/app/runtime.ts`、`src/app/tools/executor.ts`、`docs/007-architecture.md`、`docs/009-gitlab-tuitui.md`
- 新增：`src/sources/inbox.ts`、`src/sources/gitlab-pipeline.ts`、`src/sources/gitlab-records.ts`、`src/sources/tuitui-commands.ts`、`src/app/gitlab-delivery.ts`、3 个测试文件、本目录 10 份文档
- Diff：26 个文件，+1840 / −49（`git diff --shortstat`，含未跟踪新文件）

## 新增功能
全量流水线识别；失败分类与 BLOCKED 通知；Pipeline → Trigger → 既有 Engine（修复流程以提示词规则 `gitlab-ci-fix` 配置）；Ticket 外部引用；宿主执行的 RED/GREEN 证据；工具链 Profile；受保护变更 Policy；GitLab 写 Policy；修复分支推送；Draft MR 幂等创建与超时对账；MR 合并/关闭结束 Ticket；推推 7 个命令；SHA 绑定、24 小时有效的审批；Push Source 持久化收件箱。

## 复用功能
Engine（receive / decide / retryTicket / stopTicket / bindThread / threadClosed）、Policy Gate admission 表、Store KV 与 SAVEPOINT 事务、Outbox、DshExecutor 工作区与 Session、SourceKind 的 scope / policy.rows / environment 扩展点、既有通知与 integration-events 重放。

## 安全整改
TuiTui ACK 丢失窗口；Token 常量时间比较；实例主机校验；413 / 400 / 500 不回显细节；Payload 落盘脱敏；只读 API 路径防逃逸；TuiTui Secret 在健康信息与 Outbox 错误中脱敏；写 Token 只在宿主、按项目隔离、不进入 argv；工作区路径与 origin 校验。

## 未实现 / 阻断事项
- **未对真实 GitLab 写入**：按授权边界，仅以本地 bare 仓库 + Mock API 验证；首次真实写入需明确授权后配置 `writeTokenEnv` 与 `delivery`。
- **端到端 LLM 修复未自动化验证**：worker 依赖模型按 `WORKER_PROCEDURE` 调用工具；工具本身的约束已测试，模型行为需按 [ACCEPTANCE](ACCEPTANCE.md) 人工验收。
- 面板（React）未新增专用视图；新字段通过既有 `rows` 表单编辑，`/task` 与 integration-events API 可查看状态。
- GitLab Issue / Note 事件仍只通知，不由人工授权启动任务（规格允许后续以 `/` 命令扩展）。
- MR 流水线状态未回写 Ticket，仅通知。

## 已知风险
- Node / Go / Python Profile 依赖宿主 PATH，只记录版本不强制版本（JDK 通过 `JAVAx_HOME` 强制）。
- 验证命令在宿主以运维 OS 用户执行项目代码（与原 DshExecutor 相同的信任边界，非沙箱）。
- 失败分类基于正则启发式，未知一律 BLOCKED（偏保守）；分类误判只会少修，不会多写。
- 审计 Key 使用时间戳 + 随机后缀，当前无 TTL，长期运行需定期归档清理。

## 2026-11-05 对照论文修正

依据《Super-agent 设计探索》调整两处偏离：
1. 删除宿主直接发往推推的“已接受任务 / 审批 / MR 创建 / 次数耗尽 / 结束”通知（§2.2 Worker 不直接对人、§3.4 静默）；工具结果只返回 Worker，由 Router 回复。
2. 修复流程从代码常量 `WORKER_PROCEDURE` 移出，改为面板可编辑的规则 `gitlab-ci-fix`（§3.1 语义层提示词策略）；未修改内置默认规则，避免改变现有部署的 Policy 版本。

复验：`pnpm vitest run` 1244 用例，1243 通过、1 失败（同一 locale 基线用例）；`pnpm typecheck` 0。
