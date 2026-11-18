# EXECUTOR

DshExecutor 不变：每个 Ticket 一个工作目录与 worker Session；prepare 命令通过新增的环境变量准备工作区：

| 变量 | 值 |
|---|---|
| `DSH_SUPERAGENT_GITLAB_PROJECT_ID` | 触发项目 |
| `DSH_SUPERAGENT_GITLAB_REPO_URL` | 项目 `repoUrl`（不含凭证） |
| `DSH_SUPERAGENT_GITLAB_SHA` | 失败流水线提交 |
| `DSH_SUPERAGENT_GITLAB_TOOLCHAIN` | 工具链 Profile |

示例 prepare（只读克隆，凭证由运维通过 SSH Deploy Key 或只读 Token 的 git credential 提供，不进入 worker 环境）：

```sh
git clone "$DSH_SUPERAGENT_GITLAB_REPO_URL" "$DSH_SUPERAGENT_NAME" && git -C "$DSH_SUPERAGENT_NAME" checkout -q "$DSH_SUPERAGENT_GITLAB_SHA"
```

## 工具（仅 GitLab 来源的 Ticket 可见）

| 工具 | 行为 |
|---|---|
| `gitlab_job_trace` | 只能读取本 Ticket 流水线的失败 Job，Trace 尾部 20KB，脱敏 |
| `gitlab_verify(red)` | HEAD 必须是流水线 SHA；在宿主执行 `verify`；仅 `functional` 失败记为 RED，环境/工具链/凭证/测试数据/超时记为对应类别并返回 blocked |
| `gitlab_verify(green)` | HEAD 必须是新提交且工作区干净；通过才记 GREEN；失败计入次数，最多 3 次 |
| `gitlab_deliver` | 见 [POLICY](POLICY.md) 与 [GITLAB-INTEGRATION](GITLAB-INTEGRATION.md) |

验证命令无 shell，按空格切分 argv，环境只含 `PATH/HOME/LANG/LC_ALL/TMPDIR`、git 隔离变量与 Profile 需要的变量，宿主的任何 Token 不会进入。

## 工具链 Profile

| Profile | 探测 | 需要的宿主变量 |
|---|---|---|
| `minimal` | `git --version` | - |
| `jdk8-maven` | `java -version`、`mvn -v` | `JAVA8_HOME`（作为 `JAVA_HOME` 并前置到 PATH） |
| `jdk21-maven` | 同上 | `JAVA21_HOME` |
| `node24` | `node --version` | - |
| `go` | `go version` | - |
| `python312` | `python3.12 --version` | - |

缺少变量或探测失败即 blocked，不回退到全局 JDK。探测输出写入证据的 `versions`。已知限制：除 JDK 外，Node / Go / Python 取自宿主 PATH，版本由探测结果记录而非强制；需要严格版本时应在宿主为对应用户配置 PATH 或改用容器化 Runner。

## 上限

| 项 | 值 |
|---|---|
| GREEN 尝试 | 3 次（`MAX_FIX_ATTEMPTS`） |
| Ticket 最长执行 | 4 小时（`MAX_TICKET_MS`，工具拒绝） |
| 单次验证 | 20 分钟，超时 SIGKILL，记为 `timeout` |
| 推送 | 5 分钟 |

中断恢复沿用 DshExecutor：宿主重启时运行中的 Assignment 带恢复说明重启，工作区与已提交修改保留；证据、审批、进行中的 MR 创建操作都在 KV 中，重启后继续对账。
