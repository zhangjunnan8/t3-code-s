# T3 Code S（Windows）

`homecluster` 是首个修改分支。T3 Code S r4（`0.1.13-sessions.4+t3-code-s.3`）的官方基线为 `homecluster/base-r4`（`66cc44d75b95b76933443b6864054a5354d52c27`），构建源码为 `homecluster/r4-s3`（`e6bcd602f653171e9cd138be82d597fe3c377695`）。早期 HomeCluster Sessions Lab r4 的源码保留在 `homecluster/r4`。自建 Relay 在同一分支使用 OIDC 校验。Web 和 Electron 共享原有的账号、环境、配对、侧栏和会话操作入口。

## 构建

使用根目录 package.json 和锁文件固定的 Node、pnpm 安装依赖。Windows 便携版可复用同版 T3 的 Electron 运行时及原生依赖。构建脚本从当前检出编译桌面主进程、服务端与 Web 前端，校验嵌入包的入口文件，输出目录必须是新目录。

```powershell
node scripts/build-homecluster-windows.mjs <同版win-unpacked路径> <新输出目录>
```

启动输出目录中的 **T3 Code S.exe**。Windows 程序、快捷方式及包使用 T3 Code S 名称及仓库内 T3 图标，npm 标识为 `t3-code-s`。默认端口是 13917，可用 `HOMECLUSTER_SESSIONS_PORT` 单独指定。T3 数据目录是 `%USERPROFILE%\.homecluster-sessions-lab`，Codex 使用其中的 `codex` 子目录。若要从 Codex CLI 接续此处创建的会话，请在专用终端设置 `$env:CODEX_HOME=Join-Path $env:USERPROFILE '.homecluster-sessions-lab/codex'`。Electron 沿用独立的系统协议、Windows 应用 ID 和用户配置目录，自动更新关闭。认证和 Relay 的公共地址在仓库根目录的 `homecluster.config.json`。

PC-6600H 的 Windows 登录任务 `T3 Code S Host` 直接启动便携版。该机的隔离主目录联接到原 Stage7 私有数据，保留项目、环境 ID 和公网绑定。升级该主机时先核对并备份现有数据及任务，确认对话没有运行，再交接给新程序。采用同一数据目录的新旧后端应依次运行。客户端打开后应通过原公网连接读回已保存设备上的项目与消息，并在认证服务短时离线后保留原连接记录。

## 更新上游

每个官方基线对应一条修改分支。官方已发布新版时，按下列顺序在本地升级。文中的尖括号表示要替换的值。

1. 在干净的检出中切换到 `main`。运行 `git fetch --no-tags upstream refs/heads/main:refs/remotes/upstream/main` 和 `git merge --ff-only upstream/main`，用 `git rev-parse main upstream/main` 核对两行 SHA 相同。快进失败时保留现有引用并检查分歧。
2. 选定官方发布标签或精确提交。需要取单个官方标签时，运行 `git fetch --no-tags upstream refs/tags/<官方标签>:refs/tags/<官方标签>`。用 `git rev-parse "<官方标签>^{commit}"` 取得新基线的完整 SHA。确认 `git merge-base --is-ancestor <新基线SHA> upstream/main` 退出码为 0，再用 `git switch -c custom/<官方版本> <新基线SHA>` 开分支。无标签时可用短 SHA 命名。
3. 在新分支对照三份差异。下表以当前 T3 Code S r4 为上次发行版本。`git log --reverse --oneline homecluster/base-r4..homecluster/r4-s3` 可列出逐项改动。按依赖顺序，对仍需要的提交执行 `git cherry-pick -x <提交>`。如果官方已提供同等功能，记录对应的上游实现和验证结果。如果接口改变，在新分支调用新版接口。发行后补充的维护文档另从旧修改分支核对。

   | 要回答的问题                     | 命令                                             |
   | -------------------------------- | ------------------------------------------------ |
   | r4 在旧官方基线上改过什么？      | `git diff homecluster/base-r4 homecluster/r4-s3` |
   | 官方从旧基线到新基线改过什么？   | `git diff homecluster/base-r4 <新基线SHA>`       |
   | 移植完成后，新版还需要哪些定制？ | `git diff <新基线SHA> HEAD`                      |

4. 运行 `git range-diff homecluster/base-r4..homecluster/r4-s3 <新基线SHA>..HEAD`，逐项核对旧功能。重点检查自建账号与 Relay、环境能力、会话 RPC、各 CLI 提供商和 Electron 入口。自建账号适配在 `apps/web/src/selfhost`，会话合约在 `packages/contracts/src/homecluster.ts`，实现位于 `apps/server/src/homecluster`。新增界面继续复用 T3 的设置、菜单、按钮、弹窗和翻译。
5. 运行受影响的 server、web、desktop 类型检查及相关测试。用对应官方版本的 Electron 运行时构建独立包。在本机和 6600H 验证登录、经自建 Relay 连接、项目内容和重开恢复。在启用 `homeclusterSessions` 的主机上，用临时会话验证启动同步、手动刷新去重、混合 CLI 删除的确认与取消，以及重开后另一条会话仍可读取。在旧主机上核对基础连接和原有菜单。功能由会话所在主机公布，客户端安装版本与远端能力分别记录。
6. 验收通过后，用 `git tag -a homecluster/base-rN <新基线SHA> -m "<官方版本及提交>"` 和 `git tag -a homecluster/rN <构建用SHA> -m "<包版本及验收记录>"` 固定本次发行。N 为本次修改版编号。记录两个完整 SHA、配套自建服务提交、安装包 SHA-256 及测试环境。保留旧分支与标签，修改版只在对应分支发行，`main` 继续跟随官方。

## 会话操作

启动服务或重新打开客户端都会核对已绑定的 Codex 会话。侧栏的刷新图标对已连接且可写的兼容主机执行同步，会话菜单可单独刷新一条。历史轮次通过原有域事件发布到客户端，运行中的会话会跳过；历史分歧、冲突或目录缺失时保留原记录。唯一项目根、Codex 实际工作目录及磁盘目录一致，并且 T3 已登记目标项目时，可更新既有会话的项目归属。已有磁盘文件保持在原处。首次发现一个未绑定的原生会话仍使用 T3 的原生会话导入入口。

会话菜单有“仅从 T3 删除”和“从 T3 和 CLI 彻底删除…”两个入口。后一项要求输入当前标题。服务端锁定对话及侧聊，检查运行状态、历史原生绑定，以及独立对话是否共用同一条原生记录。各实例先准备好删除操作，再按次序执行；某个原生操作失败时保留 T3 对话，并在弹窗列出已完成的数量和失败实例。全部原生操作完成后调用 T3 的删除与清理流程。独立分支继续引用共享历史时会显示清理待完成。

| CLI                    | 原生操作及边界                                                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Codex                  | 调用 app-server 的 `thread/delete`，通过 `thread/read` 复核。                                                                             |
| Claude Code            | 在绑定实例的 `CLAUDE_CONFIG_DIR` 调用 Claude Agent SDK 的 `deleteSession`，检查目标转录和子代理目录。                                     |
| Cursor 本地 Agent      | 按绑定时的工作区打开 SDK 存储，调用 `Agent.delete` 并回读。                                                                               |
| Pi                     | 在该实例的会话目录内验证 JSONL 文件头并移除绑定文件。                                                                                     |
| OpenCode 1 / 2         | 调用对应版本的会话 API；递归检查原生子会话，若级联删除会波及独立分支则停止。                                                              |
| Antigravity            | 让 `agy conversations clean` 在临时主目录中仅访问本实例的 ACP 存储。预检必须精确匹配一个完整 UUID，删除后复核会话文件及按 ID 保存的附件。 |
| Grok / Kiro            | 优先使用 ACP `session/delete`。只提供原生 CLI 删除命令的版本通过该命令指定 ID，再通过 ACP 的会话列表复核。                                |
| 其他 ACP 实例（含 fx） | 按握手能力使用 `session/delete`。提供列表的 CLI 还会逐页复核。                                                                            |
| Muse Code              | 当前 MSP 没有单会话删除方法。服务端会保留对话并提示原因。                                                                                 |

跨设备操作始终在会话所属的服务端执行。需要能解析原有提供商实例及工作区；失联、活动写入或不明确的绑定会在界面提示。项目文件、独立分支和备份均保留。
