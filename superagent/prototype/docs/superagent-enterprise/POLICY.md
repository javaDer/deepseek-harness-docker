# POLICY

授权分三层，均为默认拒绝：

1. **准入（Engine Gate）**：Pipeline Trigger 无发送者，只能经 admission 表 `policy.sources.gitlab.admission.<ProjectID>.unlistedUnaddressed = inferred` 成为推断候选，且仅在 `eval.mode = auto` 并命中启用规则时被接受。未配置该单元格的项目一律 `admission_ignored`。`autofix != on` 的项目不被监听（`project_not_autofix`）。
2. **执行（宿主工具）**：worker 只能通过 `gitlab_*` 工具接触 GitLab。工具在每次调用时重新读取项目配置并校验：Ticket 存活、未超 4 小时、工作区位于执行根目录内且 `origin` 等于项目 `repoUrl`。
3. **写入（`guardWrite` + `checkChange` + 审批）**

| 规则 | 实现 |
|---|---|
| 只允许 POST 创建 Draft MR（源分支 `ai/fix-*`、标题 `Draft:`）与 MR 评论 | `guardWrite` |
| 拒绝 merge / approve / rebase / protected / variables / hooks / members / repository files / pipeline 写接口 | `guardWrite` |
| 拒绝 `merge_when_pipeline_succeeds`、`auto_merge`、`squash` 等自动合并参数 | `guardWrite` |
| 写入只针对 Ticket 所属项目，只使用该项目的写 Token | `GitlabWriter` |
| 写 Token 变量名必须含 `TOKEN`/`SECRET`，因而被 DSH 从所有 worker 环境剥离 | `ProjectSchema.writeTokenEnv` |
| 推送只发往配置的 `repoUrl`，Token 以环境变量形式的 `http.extraHeader` 传给 git，不进 argv / 远端 URL / 仓库配置；不强推 | `deliver` |
| 拒绝修改 CI（`.gitlab-ci.yml` 等）、迁移/SQL、bootstrap/Nacos、生产配置、`AGENTS.md`/`CLAUDE.md` 及项目额外 glob | `checkChange` |
| 拒绝新增 DDL、Nacos 发布、删除测试、`@Disabled`/`it.skip`/`-DskipTests` 等 | `checkChange` |
| `delivery=approval` 时须推推 `/approve`，审批绑定 SHA，24 小时有效；HEAD 变化即失效 | `gitlab-records.ts` |
| 推推命令：`/help` 任何人；`/task /retry /stop /approve /reject` 仅项目 `approvers`；非 GitLab 工单一律拒绝 | `tuitui-commands.ts` |

项目内 `AGENTS.md` / `CLAUDE.md` 只会被 worker 当作额外约束读取：工具权限由宿主决定，项目文件无法扩大，且对这两份文件的修改会被 `checkChange` 拒绝。

审批不替代 GitLab 原生权限：MR 始终为 Draft，合并仍受 GitLab 保护分支、审批规则与 CI 门禁约束，由人工完成。
