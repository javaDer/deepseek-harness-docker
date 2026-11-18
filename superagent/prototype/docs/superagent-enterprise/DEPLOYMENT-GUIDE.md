# DSH SuperAgent 安装接入手册（可交付给其他 Agent 执行）

本文件是给**执行安装的 Agent** 看的操作手册：逐步执行、逐项验证、缺输入就停下来向用户申请。

- 全程使用占位符 `<...>`，任何环境相关的取值（IP、端口、项目 ID、群 ID、仓库路径）都必须由用户提供，不得沿用任何既有部署的值。
- 标注 **〔用户操作〕** 的步骤必须由用户在终端/网页完成，Agent 不代做、不在对话中索要密钥。
- 标注 **〔验证〕** 的步骤必须实际执行并检查输出，不得跳过或假设成功。

---

## 0. 执行约定

| 约定 | 说明 |
|---|---|
| 一次一个决定 | 需要用户决定的事，一次问一件，给出推荐项，等答复再继续 |
| 不在聊天里要密钥 | 需要密钥时，把要执行的命令整理成一条消息，让用户在自己终端里执行 |
| 不伪造验证 | 每一步的〔验证〕都要真实运行；失败就停，报告现象，不要继续下一步 |
| 不扩大权限 | 用户没给的权限不自行开通；需要就去申请 |
| 不改用户其它系统 | 只改本安装目录与本次新增的配置 |

---

## 1. 先向用户收集这些信息

在动手之前收集齐。缺哪项就停下来问，**不要用默认值猜**。

### 1.1 必填

| # | 信息 | 用途 | 缺失时 |
|---|---|---|---|
| 1 | 部署形态：本机 DSH profile / Docker | 决定第 3 节走哪条路径 | 问用户 |
| 2 | 模型服务的 Base URL、模型名、API Key | Agent 推理 | 问用户；Key 由用户自己写入环境，不要回传 |
| 3 | GitLab 实例地址（如 `https://gitlab.example.com`） | Source 配置 | 问用户 |
| 4 | GitLab **只读** Token（scope：`read_api`、`read_repository`） | 读项目/流水线/Trace | 让用户创建后填入环境变量 |
| 5 | 要接入的 GitLab 项目 ID（数字）与 `namespace/path` | 路由与仓库 | 问用户 |
| 6 | 推推机器人 AppID 与 Secret | 收发消息 | 问用户 |
| 7 | 推推群 ID（一个或多个） | 允许发送/接收的群 | 问用户 |
| 8 | 允许发起工作的推推账号（域账号） | Policy 白名单 | 问用户 |
| 9 | 项目工具链：JDK 版本、构建工具、验证命令 | RED/GREEN 证据 | 问用户；让用户给出项目实际使用的命令 |
| 10 | 一个专用的 GitHub 账号（Token）与它有推送权限的一个仓库 | 部署检查必需，**不用于交付** | 让用户创建；没有它编排器停在 `setupPending` |

### 1.2 仅在需要「自动创建 Draft MR」时

| # | 信息 | 缺失时 |
|---|---|---|
| 11 | GitLab **写** Token（项目级 Access Token，scope `write_repository` + `api`，角色 ≥ Developer） | 让用户创建；没有就先以 `delivery=off` 上线，只做分析与证据 |
| 12 | 仓库的 HTTPS clone 地址 | 问用户 |
| 13 | 克隆方式：Deploy Key（推荐，Worker 不持有 Token） | 需要用户把公钥加到项目 |
| 14 | 审批人列表（可 `/approve`、`/retry`、`/stop` 的账号） | 问用户 |

> **安全约束**：写 Token 只允许在宿主进程使用，绝不写入 Worker 环境变量、命令参数或仓库配置。变量名必须包含 `TOKEN` 或 `SECRET`，DSH 会自动把它从所有子进程环境中剥离。

---

## 2. 部署形态选择

三种形态，选其一；下文第 3 节对应给出。

| 形态 | 适用 | 进程管理 | 工具链 |
|---|---|---|---|
| **A. 本机 DSH profile** | 开发者单机、试运行 | `scripts/dsh-superagent`（tmux） | 用本机已装的 |
| **B. 独立服务器（裸机 / 虚拟机）** | 长期运行、团队共享，但没有容器平台 | systemd | 由本机包管理器安装 |
| **C. Docker** | 长期运行、要求环境可复现 | compose `restart: unless-stopped` | 固化在镜像里 |

> 先问用户：目标机器是个人电脑、独立服务器，还是有容器平台。有容器平台的优先 C（工具链可复现）；没有就 B（systemd 托管，重启自恢复）。

---

## 3. 部署

### 3.0 通用前置检查

〔验证〕

```sh
node -v            # 22.19+ 或 24+
pnpm -v
git --version      # 2.32+
python3 --version  # 3.8+
```

Docker 路径额外需要：可用的 Docker 引擎（本地或远程）、能访问 GitLab / 推推 / 模型服务。

任一不满足 → 停下来告诉用户缺什么，不要自行安装系统级组件，除非用户授权。

### 3.1 取代码

```sh
git clone <本仓库地址> dsh-superagent
cd dsh-superagent
```

〔验证〕`git log -1 --oneline` 有输出。

### 3.2 路径 A：本机 DSH profile

```sh
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

〔验证〕`~/.dsh/profiles/superagent/package.json` 存在，且 `node_modules/dsh-superagent` 指向本目录。

配置机器参数：

```sh
cp examples/profile.cordis.patch.yml ~/.dsh/profiles/superagent/cordis.patch.yml
```

替换其中全部 `<placeholder>`。必填 `stateDir`（绝对路径，存放数据库、锁、工作区，**必须纳入备份**）。

启动：

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`status` 退出码：`0` 正常；`1` 未运行/不可达；`2` 某组件报错（重启无效，需人处理）；`3` 等待 setup 完成。

### 3.3 路径 B：独立服务器（systemd）

适用：一台长期运行的 Linux 服务器，没有容器平台。

#### 3.3.1 建专用系统用户

不要让服务跑在运维自己的账号下：Worker 以服务账号的权限执行项目代码。

```sh
sudo useradd --create-home --shell /bin/bash superagent
sudo -iu superagent
```

〔验证〕`whoami` 输出 `superagent`，`echo $HOME` 有其家目录。

#### 3.3.2 安装运行时

以服务用户安装 Node（22.19+ 或 24+）、pnpm、git（2.32+）、python3、tmux：

```sh
# 例：用 nvm 或系统包管理器，按机器实际发行版选择
node -v && pnpm -v && git --version && python3 --version && tmux -V
```

〔验证〕上述命令全部成功。缺组件 → 停下来告诉用户缺什么、需要什么权限安装，不要自行 `sudo` 装系统包。

#### 3.3.3 取代码与构建

```sh
cd ~ && git clone <本仓库地址> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
```

〔验证〕`ls lib/index.js` 存在。

#### 3.3.4 创建 DSH profile

```sh
npm install -g @deepseek-ai/dsh@<与 package.json engines.dsh 匹配的版本>
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

> 只在**首次安装**执行 profile 创建命令；已有 profile 时该命令会覆盖并删掉它的 `cordis.patch.yml`。

#### 3.3.5 机器配置

```sh
cp examples/profile.cordis.patch.yml ~/.dsh/profiles/superagent/cordis.patch.yml
```

替换全部 `<placeholder>`。`stateDir` 用**绝对路径**，并且位于服务账号可写、纳入备份的位置：

```yaml
- id: webserver
  config:
    host: 127.0.0.1
    port: <管理端口>
- id: dsh-superagent
  config:
    stateDir: /home/superagent/.dsh/state/superagent
```

如需 GitLab / TuiTui Source，在本文件中启用对应条目（或在管理面板开启）。

#### 3.3.6 环境变量与密钥

服务账号的环境变量不要写进 shell rc 之外的地方。放到一个仅服务账号可读的文件：

```sh
install -m 600 /dev/null ~/.dsh/superagent.env
$EDITOR ~/.dsh/superagent.env
```

内容（值由用户提供，**不要把密钥贴进对话**）：

```ini
MODEL_API_KEY=...
MODEL_BASE_URL=<模型服务地址>
MODEL_NAME=<模型名>
GITLAB_WEBHOOK_SECRET=...
GITLAB_READ_TOKEN=...
TUITUI_SECRET=...
# 可选，仅开启 MR 交付时需要
# GITLAB_WRITE_TOKEN=...
```

〔验证〕`ls -l ~/.dsh/superagent.env` 权限为 `-rw-------`。

#### 3.3.7 systemd 单元

`/etc/systemd/system/dsh-superagent.service`：

```ini
[Unit]
Description=DSH SuperAgent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=superagent
WorkingDirectory=/home/superagent/dsh-superagent
EnvironmentFile=/home/superagent/.dsh/superagent.env
Environment=DSH_SUPERAGENT_PROFILE=superagent
ExecStart=/bin/sh -c 'exec /home/superagent/dsh-superagent/scripts/dsh-superagent --profile superagent start --no-tmux >=/dev/null'
Restart=on-failure
RestartSec=10
TimeoutStopSec=300
KillSignal=SIGTERM

[Install]
WantedBy=multi-user.target
```

> 进程管理有两种做法，二选一：
> - **用仓库自带脚本**（推荐）：`scripts/dsh-superagent start|stop|status` 负责等待就绪、拒绝重复实例、优雅停止。它默认用 tmux 承载会话，systemd 下可让 `ExecStart` 直接调用它并设置 `Type=forking`，或保持 tmux 并用 `KillMode=process`。
> - **让 systemd 直接托管**：`ExecStart=<dsh 绝对路径> --profile superagent --no-open`，配 `Restart=always`。此时健康检查改用 `scripts/dsh-superagent status` 只读查看，不要再用 `start`。
>
> 选哪种要先问用户对 tmux 的偏好；**不要两套同时开着**，仓库脚本会拒绝重复实例。

启用：

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-superagent
sudo systemctl status dsh-superagent --no-pager
```

〔验证〕`Active: active (running)`，且 `journalctl -u dsh-superagent -n 30` 无反复重启。

#### 3.3.8 前置反向代理（Webhook）

管理端口只监听 loopback。对外只暴露 Webhook 路径，用 nginx：

```nginx
server {
    listen <对外端口>;
    client_max_body_size 1m;
    location = /webhooks/gitlab {
        proxy_pass http://127.0.0.1:<管理端口>;
        proxy_http_version 1.1;
        proxy_set_header Host 127.0.0.1:<管理端口>;
        proxy_set_header X-Forwarded-For $remote_addr;
    }
    location / { return 404; }
}
```

〔验证〕`curl` 一个错误 token 的 POST 应返回 403；其它路径返回 404。

#### 3.3.9 工具链（供 verify 使用）

项目声明的工具链必须真实存在，否则 RED/GREEN 会判为 `blocked` 而不是静默回退到别的版本。

- 需要 JDK 8 而系统默认是 17/21 时，单独放一份并在 verify 命令里显式用，或给服务账号设 `JAVA8_HOME`/`JAVA21_HOME`（工具链 profile 会读）。
- Maven / Node / Go / Python 的版本由探测记录进证据，不强制；要强制版本就给服务账号一个固定的 `PATH`。

〔验证〕以服务账号执行该 profile 的探测命令（`java -version`、`mvn -v` 等）全部成功。

#### 3.3.10 备份

```sh
# 定时任务放在服务账号的 crontab，不要依赖 root
crontab -u superagent -e
0 3 * * * /home/superagent/dsh-superagent/docker/backup.sh /home/superagent/backups >> /home/superagent/backups/cron.log 2>&1
```

> `docker/backup.sh` 用 `docker compose exec` 取库，裸机部署需改成本地 `VACUUM INTO`：
>
> ```sh
> STAMP=$(date -u +%Y%m%dT%H%M%SZ)
> node --input-type=module -e '
>   import { DatabaseSync } from "node:sqlite"
>   const db = new DatabaseSync(process.env.DB)
>   db.exec("VACUUM INTO '" + process.env.OUT + "'")' DB=<stateDir>/orchestrator.sqlite OUT=/home/superagent/backups/$STAMP.sqlite
> ```
>
> `VACUUM INTO` 的目标文件必须不存在；重跑要换路径。

### 3.4 路径 C：Docker

> 仅在用户选择 Docker 时执行。以下 compose 与 entrypoint 是本仓库 `docker/` 下的通用文件，不含任何环境取值。

`docker-compose.yml`：

```yaml
services:
  dsh-superagent:
    build: { context: ., dockerfile: docker/Dockerfile }
    container_name: <容器名>
    env_file: [.env]
    environment:
      DSH_HOME: /root/.dsh
      DSH_SUPERAGENT_PROFILE: <profile 名>
    network_mode: host
    volumes:
      - dsh-home:/root/.dsh
    restart: unless-stopped

  webhook-proxy:
    image: nginx:1.27-alpine
    container_name: <webhook 容器名>
    network_mode: host
    volumes:
      - ./docker/nginx.conf:/etc/nginx/nginx.conf:ro
    restart: unless-stopped

volumes:
  dsh-home:
```

`docker/nginx.conf` 只放行 Webhook 路径，并限流大小：

```nginx
events {}
http {
  server {
    listen <webhook 端口>;
    client_max_body_size 1m;
    location = /webhooks/gitlab {
      proxy_pass http://127.0.0.1:<管理端口>;
      proxy_http_version 1.1;
      proxy_set_header Host 127.0.0.1:<管理端口>;
      proxy_set_header X-Forwarded-For $remote_addr;
    }
    location / { return 404; }
  }
}
```

`.env`（用户提供值，`chmod 600`）：

```ini
MODEL_API_KEY=...
MODEL_BASE_URL=<模型服务地址>
MODEL_NAME=<模型名>

GITLAB_HOST=<GitLab 实例地址>
GITLAB_API_BASE_URL=<GitLab 实例地址>/api/v4
GITLAB_PROJECT_ID=<项目 ID>
GITLAB_PROJECT_PATH=<namespace/path>
GITLAB_WEBHOOK_SECRET=...
GITLAB_READ_TOKEN=...
GITLAB_WEBHOOK_PORT=<webhook 端口>
# 可选：开启 MR 交付时
# GITLAB_WRITE_TOKEN=...

TUITUI_APPID=...
TUITUI_SECRET=...
TUITUI_SEND_BASE_URL=<推推发送地址>
TUITUI_WEBSOCKET_URL=<推推 WebSocket 地址>
TUITUI_GROUP_ID=<群 ID>
TUITUI_ALLOWED_USER_IDS=<账号1>,<账号2>

# 必填（见下方说明）：部署检查要求一个已登录的 GitHub 账号，以及它有推送权限的一个仓库
GITHUB_REPOSITORY=<owner/name>
GITHUB_TOKEN=...
```

> **GitHub 账号目前是必需的，即使只接 GitLab**。部署检查（`resolveDeployment`）要求一个已登录的 GitHub 账号和一个它有推送权限的仓库；缺少时容器仍会启动，但编排器停在 `paused / setupPending`，问题为 `repositoryUnset` 或 `agentCliSignedOut`，**什么都不会处理**（已用不带 GitHub 配置的隔离容器实测）。
>
> 向用户申请：一个专用的、权限最小的 GitHub 账号，以及一个它有推送权限的仓库（可以是闲置仓库；GitHub 上的 Issues 是否开启无所谓）。
>
> **它不是交付渠道**：启动脚本会在团队提示词的"交付"段落前补一段，告诉 Worker 这个部署的工作都在 GitLab、不要开 GitHub PR（只在该段仍是内置默认文本时补，运维改过的不碰）。不补的话，Worker 面对任何"做点事"的请求，都会按内置的 GitHub PR 流程去开 PR。

启动：

```sh
docker compose build dsh-superagent
docker compose up -d
docker compose logs --tail 20
```

〔验证〕日志出现 `Source settings configured`；`docker ps` 中容器状态为 `Up` 且**不处于反复重启**。

### 3.5 健康检查

〔验证〕

```sh
curl -s -H 'x-orchestrator-request: 1' -H 'host: 127.0.0.1:<管理端口>' \
  http://127.0.0.1:<管理端口>/orchestrator/api/state
```

要求：

| 字段 | 期望 |
|---|---|
| `health.runtime.state` | `ready` |
| `health.webhook.state` | `ready`（配置好 GitLab 后） |
| `health.websocket.state` | `ready`（配置好推推后） |
| `load` | 三个数字均存在 |

管理 API 只监听 loopback，且校验 `x-orchestrator-request: 1` 与 Host 为 loopback。

---

## 4. 接入 GitLab

### 4.1 配置 Source

在管理面板（Sources → GitLab）填写，或通过 API `PUT /orchestrator/api/settings/source:gitlab`。

最小可用配置：

```json
{
  "apiBaseUrl": "<GitLab>/api/v4",
  "webhookSecretEnv": "GITLAB_WEBHOOK_SECRET",
  "readTokenEnv": "GITLAB_READ_TOKEN",
  "projects": [{ "projectId": "<项目 ID>", "groups": "<推推群 ID>", "events": "" }]
}
```

开启自动修复时，为该项目补：

```json
{
  "projectId": "<项目 ID>",
  "groups": "<推推群 ID>",
  "autofix": "on",
  "fullRefs": "<全量流水线所在分支，逗号分隔>",
  "fullSources": "push,schedule,web",
  "fullStages": "<全量流水线必须包含的 stage>",
  "repairable": "compile,unit_test",
  "repoUrl": "<仓库 HTTPS 地址>",
  "writeTokenEnv": "GITLAB_WRITE_TOKEN",
  "delivery": "off",
  "verify": "<用户提供的验证命令>",
  "toolchain": "<minimal|jdk8-maven|jdk21-maven|node24|go|python312>",
  "approvers": "<账号1>,<账号2>"
}
```

字段语义见 `docs/superagent-enterprise/GITLAB-INTEGRATION.md`。
首次上线建议 `delivery=off`（只分析、给证据、不写 GitLab），验收通过后再打开。

### 4.2 创建 Webhook

〔用户操作〕在目标 GitLab 项目 → Settings → Webhooks：

| 字段 | 值 |
|---|---|
| URL | `http://<宿主机可达地址>:<webhook 端口>/webhooks/gitlab` |
| Secret token | 与 `.env` 的 `GITLAB_WEBHOOK_SECRET` 相同 |
| Trigger | Push events、Merge request events、Pipeline events、Comments（按需） |

〔验证〕用错误 token 请求应返回 403；用正确 token 发一条 `pipeline:success` 应返回 202 且 `ignored`。

### 4.3 允许 Worker 读取仓库

Worker 设计上不持有 GitLab 凭证，用 Deploy Key 通过 SSH 克隆：

1. 在持久目录生成密钥（不是 `~/.ssh`，容器重建会丢）：

   ```sh
   mkdir -p <持久目录>/keys && ssh-keygen -t ed25519 -N "" -C dsh-superagent -f <持久目录>/keys/gitlab_deploy
   ```

2. 〔用户操作〕把 `<持久目录>/keys/gitlab_deploy.pub` 添加到项目 **Deploy Keys**（read 即可；若推送也走 SSH 才需要 write）。

3. 设置 Executor 的 prepare 命令（面板 → Execution；该字段只能由面板修改）：

   ```sh
   if [ ! -d "$DSH_SUPERAGENT_NAME/.git" ]; then
     GIT_SSH_COMMAND="ssh -i <持久目录>/keys/gitlab_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=<持久目录>/keys/known_hosts" \
       git clone -q <SSH clone 地址> "$DSH_SUPERAGENT_NAME";
   fi; cd "$DSH_SUPERAGENT_NAME" && { [ -z "$DSH_SUPERAGENT_GITLAB_SHA" ] || git checkout -q "$DSH_SUPERAGENT_GITLAB_SHA"; } && git clean -qfd
   ```

〔验证〕发起一次测试工单，确认工作区被正确克隆到失败提交。

### 4.3.1 让模型使用 glab（多项目）

Worker 不持有任何 GitLab 凭据；模型通过宿主工具 `gitlab_cli` 组合 `glab` 命令，宿主按**工单所属项目**注入该项目的 host、仓库和 Token。

向用户申请（每个项目一份）：

- 一个**项目访问令牌**，角色 **Reporter**，scope 仅 `api`（Settings → Access tokens）。不要用组级令牌：项目令牌只对本项目有效，这是"一一映射"最可靠的保证。
- 由用户把值写入服务器环境变量 `GITLAB_TOKEN_<项目ID>`（例如 `GITLAB_TOKEN_603`），**不要在对话里贴出**，然后重启服务。

项目行里打开 `issueOnFailure`，该项目任何失败的流水线都会交给规则 `gitlab-ci-triage`：模型总结原因、先搜索有没有重复 Issue、再用 `gitlab_cli` 创建 Issue 并自己推荐标签。流程、标签、语言都写在规则和 skill 文本里，在面板修改即可，不用改代码。

一个推推群只能属于一个项目（宿主据群定位项目）；一个项目可以有多个群。

规则 `gitlab-ci-fix`、`gitlab-ci-triage`、skill `gitlab` 与准入单元格由启动脚本在缺失时写入（镜像已含 `glab`），之后不会被覆盖。需要 `eval.mode = auto`，否则流水线失败只会被记录、不会建单。

〔验证〕

```sh
# 用该项目自己的 Token 确认 glab 能用，且只对这个项目有效
docker exec <容器> sh -c 'GITLAB_HOST=<host> GITLAB_TOKEN=$GITLAB_TOKEN_<id> GITLAB_REPO=<path> GLAB_NO_PROMPT=1 glab issue list'
```

### 4.4 构建依赖的凭据

若项目的构建需要访问私有 Maven/Nexus：

- 不要把凭据放进 Worker 环境（会被剥离，且不安全）。
- 放在宿主侧配置文件（持久目录，`chmod 600`），verify 命令用 `-s <该文件>` 引用。

〔验证〕在工单工作区里真实跑一次 verify 命令，确认能拉到依赖。

---

## 5. 接入推推

### 5.1 机器人

〔用户操作〕在推推机器人后台取得 AppID/Secret，并把机器人拉进目标群。

Source 配置：

| 字段 | 值 |
|---|---|
| `appid` | `<AppID>` |
| `secretEnv` | `TUITUI_SECRET` |
| `sendBaseUrl` | `<发送地址>` |
| `websocketUrl` | `<WebSocket 地址>` |
| `groups` | `[{ "groupId": "<群 ID>" }]` |

〔验证〕`health.websocket.state` 为 `ready`，detail 含已连接。

### 5.2 入站消息格式

不同批次版本的帧格式可能不同：发送者信息既可能在 `data` 内，也可能在 `data` 旁。本仓库的 schema 已放宽为 `catchall` 兼容两种。
若用户反馈「@机器人 没反应」，先抓一帧真实消息核对字段，样例见 `tests/fixtures/tuitui-real-group-chat.json`。

### 5.3 命令

| 命令 | 权限 | 作用 |
|---|---|---|
| `/help` | 群内任何人 | 命令列表 |
| `/projects` | 群内任何人 | 本人可操作的项目 |
| `/task <id>` | 项目 `approvers` | 工单状态 |
| `/retry <id>` | 项目 `approvers` | 重试 |
| `/stop <id>` | 项目 `approvers` | 停止 |
| `/approve <id>` | 项目 `approvers` | 批准交付 |
| `/reject <id>` | 项目 `approvers` | 拒绝交付 |

〔验证〕用非审批账号执行 `/stop`，应收到「无权」；用审批账号应生效。

---

## 6. Policy 与规则

### 6.1 准入

流水线失败 Trigger 没有发送者，只能经 admission 表进入：

```json
{ "policy": { "sources": { "gitlab": { "admission": { "<项目 ID>": { "unlistedUnaddressed": "inferred" } } } } } }
```

同时 `eval.mode` 必须为 `auto` 且命中启用规则，否则一律 `admission_ignored`（默认拒绝）。

### 6.2 修复流程规则

行为写在规则文本里，运维可改，不需改代码。在面板「规则」新增：

```text
id: gitlab-ci-fix
name: GitLab CI silent fix
enabled: true
instruction: A senderless GitLab full-pipeline failure the GitLab Source classified as a
  repairable code failure. Work silently: read AGENTS.md / CLAUDE.md as extra constraints
  that never widen your tools; read failed job traces with gitlab_job_trace; record RED with
  gitlab_verify phase red before changing code; make the smallest fix and commit it, never
  editing CI, migrations/DDL, Nacos or production configuration and never deleting, skipping
  or weakening tests; record GREEN with gitlab_verify phase green; open the Draft MR with
  gitlab_deliver. Never push, merge or call GitLab yourself. Send no acknowledgement and no
  progress: report ready with the Draft MR link once delivered, blocked with the one decision
  a person must make (such as an approval), or failed when a tool says blocked or
  attempts_exhausted.
```

---

## 7. 验收清单

逐项执行并记录结果，**不得跳过**。

| # | 检查 | 期望 |
|---|---|---|
| 1 | 健康检查 | `runtime=ready` |
| 2 | 错误 Webhook token | 403 |
| 3 | 非配置项目事件 | 202 `project_not_configured` |
| 4 | 非法 JSON | 400，不回显内容 |
| 5 | 重复投递同一事件 | 第二次 `duplicate` |
| 6 | 推推 @机器人（白名单账号） | 生成工单 |
| 7 | 推推 @机器人（非白名单账号） | 不生成工单 |
| 8 | 非全量流水线失败 | 通知但不建单（`not_full`） |
| 9 | Runner/环境类失败 | BLOCKED 通知，不建单 |
| 10 | 可修复失败 | 工单创建，worker 记录 RED |
| 11 | 修复后 | GREEN 为 `passed` |
| 12 | 非审批账号 `/stop` | 拒绝 |
| 13 | 审批账号 `/approve` | 生效 |
| 14 | 未开启 delivery | 无任何 GitLab 写操作 |
| 15 | 手工重启进程 | 收件箱为空、工单可恢复 |

`delivery=on` 的额外验收（需用户明确授权后再做）：
凭据齐全 → 审批通过后生成 Draft MR → MR 描述含来源/工单/RED/FIX/GREEN/风险/回滚 → **不会自动合并**。

---

## 8. 运维

| 场景 | 操作 |
|---|---|
| 健康 | `GET /orchestrator/api/state` |
| 集成回执 | `GET /orchestrator/api/integrations/events?limit=50` |
| 重放通知 | `POST /orchestrator/api/integrations/events/<id>/retry` |
| 重试/停止工单 | `POST /orchestrator/api/tickets/<id>/{retry,stop}` |
| 暂停 | `POST /orchestrator/api/executor/pause` |
| 备份 | `docker/backup.sh` 或 `VACUUM INTO` + `PRAGMA integrity_check` |

收件箱残留（应为 0）：

```sql
SELECT COUNT(*) FROM kv WHERE key LIKE 'integration-inbox:%';
```

---

## 9. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 容器反复重启，日志 `sourceNotInstalled` | 管理 API 先就绪、插件未注册 | 等待 Source 真正 `installed` 再写配置（`configure.mjs` 已修） |
| prepare 失败 `Host key verification failed` | SSH 配置在临时层，容器重建丢失 | key 与 known_hosts 放持久目录，SSH 选项内联进 `GIT_SSH_COMMAND` |
| 构建拉不到依赖 `401` | 凭据没进到构建 | 用宿主侧 settings 文件 `-s` 引用 |
| Maven `Could not find the selected project` | `-pl` 在 monorepo 根无效 | 加 `-f <子项目 pom>` |
| 推推 @ 无反应 | 帧格式不符 / 群 ID 不在白名单 | 抓真实帧核对字段；检查 `groups` |
| 工单不创建 | admission 未配 / `eval.mode` 非 `auto` / 规则未启用 | 按 §6.1、§6.2 检查 |
| 清理凭据后所有新工单 prepare 失败（`Identity file ... not accessible`） | prepare 是**全局设置**，所有工单共用；删了它引用的私钥/Deploy Key，却没同步改 prepare | 见下方「变更前检查」 |
| prepare 报 `empty string is not a valid pathspec` | 非流水线工单没有 `DSH_SUPERAGENT_GITLAB_SHA`，`git checkout ""` 失败 | prepare 里对 SHA 判空再 checkout（§4.3 已给出） |

---

### 9.1 变更前检查（删除或轮换任何凭据之前）

`executor.prepare`、Source 配置、Policy 都是**全局设置**，对此后的所有工单生效，不只是当前工单。删除或轮换凭据前必须：

1. 列出引用它的全局设置：在面板或 `GET /orchestrator/api/settings` 里搜索该文件名/变量名（prepare、各 Source 的 `*Env` 字段、verify 命令）。
2. 先把这些设置改成不依赖它的形式，或先签发替代品并验证可用。
3. 再删除旧凭据。
4. 创建一张最简单的测试工单（只读问答即可），确认 prepare 能走通。

顺序反过来（先删后改）会让所有新工单在克隆这一步失败。

---

## 10. 参考文献

1. **《Super-agent 设计探索：迈向更自主的 Agent 系统》**（DeepSeek Harness 团队）
   本手册的架构依据：§2 双层架构、§3.1 两级过滤、§3.2 Thread 订阅直通、§3.4 静默修复、§4.2 多信道交互、§5 计算状态环境分离、§8.4 安全隐私。
2. 中文解读：<https://developer.aliyun.com/article/1778406>
3. 开源原型 `dsh-superagent-prototype`（MIT）：<https://github.com/deepseek-ai/dsh-superagent-prototype>

仓库内文档：

| 文档 | 内容 |
|---|---|
| `docs/006-deployment.md` | 原有部署说明（GitHub/Feishu 口径） |
| `docs/007-architecture.md` | 模块表与测试表 |
| `docs/009-gitlab-tuitui.md` | GitLab/TuiTui 基础接入 |
| `docs/superagent-enterprise/SPEC.md` | 增量规格与源码审计结论 |
| `docs/superagent-enterprise/ARCHITECTURE.md` | 架构与论文逐条对应 |
| `docs/superagent-enterprise/POLICY.md` | 三层授权与写入策略 |
| `docs/superagent-enterprise/GITLAB-INTEGRATION.md` | 项目字段、全量判定、MR 交付 |
| `docs/superagent-enterprise/TUITUI-INTEGRATION.md` | 可靠接收、命令、通知 |
| `docs/superagent-enterprise/EXECUTOR.md` | 工具链、RED/FIX/GREEN、上限 |
| `docs/superagent-enterprise/RECOVERY.md` | 故障恢复矩阵 |
| `docs/superagent-enterprise/ACCEPTANCE.md` | 验收项与测试映射 |

---

## 11. 可申请事项速查（交给用户时用）

需要用户提供或授权的事项，汇总如下，方便一次问清：

- [ ] 部署形态（本机 / Docker）与目标机器
- [ ] 模型服务地址、模型名、API Key
- [ ] GitLab 实例地址、目标项目 ID 与路径
- [ ] GitLab 只读 Token
- [ ] GitLab 写 Token（仅当需要自动建 Draft MR）
- [ ] Deploy Key 公钥添加到项目
- [ ] 项目的构建/验证命令与工具链版本
- [ ] 一个专用的 GitHub 账号 Token 与它有推送权限的仓库（部署检查必需，不用于交付）
- [ ] 推推机器人 AppID/Secret、群 ID
- [ ] 允许发起工作的推推账号
- [ ] 允许审批/操作的推推账号
- [ ] 是否允许 Agent 向 GitLab 推送分支与创建 Draft MR（首次必须明确授权）
- [ ] 备份目录与保留策略
