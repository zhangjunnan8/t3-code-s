# T3 Code S（Windows）

`homecluster` 是首个修改分支。T3 Code S r4（`0.1.13-sessions.4+t3-code-s.3`）的官方基线为 `homecluster/base-r4`（`66cc44d75b95b76933443b6864054a5354d52c27`），构建源码为 `homecluster/r4-s3`（`e6bcd602f653171e9cd138be82d597fe3c377695`）。早期 HomeCluster Sessions Lab r4 的源码保留在 `homecluster/r4`。自建 Relay 在同一分支使用 OIDC 校验。Web 和 Electron 共享原有的账号、环境、配对、侧栏和会话操作入口。

## 构建

使用根目录 package.json 和锁文件固定的 Node、pnpm 安装依赖。Windows 便携版可复用同版 T3 的 Electron 运行时及原生依赖。构建脚本从当前检出编译桌面主进程、服务端与 Web 前端，校验嵌入包的入口文件，输出目录必须是新目录。

```powershell
node scripts/build-t3-code-s-windows.mjs <同版win-unpacked路径> <新输出目录>
```

用 `node scripts/package-t3-code-s-windows.mjs <已构建目录> <新安装包目录>` 生成当前用户的 Windows x64 安装包。产物和快捷方式显示为 **T3 Code S**，使用 T3 图标。应用 ID 为 `top.xinytech.t3codes`，协议为 `t3codes`，npm 名称为 `t3-code-s`。Windows s.3 起使用独立的 S 版更新源；Android s.3 的独立 APK 更新流程见下文，Mac s.4 起提供完整 DMG 下载并由用户手动安装。默认服务端口为 13917，公共自建服务地址见 `t3-code-s.config.json`。

## Windows 软件内更新（s.3 起）

先退出旧 S 版，手动安装一次 s.3。之后在「设置 → 关于」检查、下载更新并确认重启，或使用侧栏更新入口。不会自动合并官方源码，仍需维护者构建并发布新的 S 版。当前先下载完整安装包，不启用差分下载。

更新源为 `https://github.com/zhangjunnan8/t3-code-s/releases/download/update-feed/latest.yml`。`update-feed` 是固定的清单 Release；每个版本的安装包保存在自己的 `v<版本>` Release。清单使用绝对下载地址和 SHA-512，避免发布过程中把两版文件混在一起，也避免 Android/Mac 的 Release 改变 Windows 的更新目标。客户端仅接受 S 版版本号、拒绝降级，界面不提供官方 Stable/Nightly 切换。版本中的 `nightly` 记录上游基线，不代表加入官方 Nightly 通道。

维护者修改 `t3-code-s.config.json` 的 `windowsVersion` 后运行上述两个构建命令。打包器将 `app-update.yml` 写进已构建目录，并输出安装包、`latest.yml` 和 `.sha256`。先将安装包与校验文件上传到对应版本的草稿 Release，核对摘要后发布；最后更新 `update-feed` 的 `latest.yml`。旧版本附件保留。测试签名策略与之前一致，尚无 Windows 代码签名证书。

早期自建部署在 `C:\Program Files\T3Code\policy.json` 中以 `HomeCluster private` 关闭了官方更新。S 版只对这个文件中无镜像地址的旧禁更规则做兼容：继承遥测、提供商等其他限制，S 更新单独读取 `C:\Program Files\T3CodeS\update-policy.json`（不存在则使用产品默认更新源）。这不会改写原文件；其他组织、组策略以及其他平台的更新限制继续生效。独立文件使用原策略格式，但仅允许 `limits.updates`，例如：

```json
{
  "schemaVersion": 1,
  "organization": "HomeCluster private",
  "limits": { "updates": { "mode": "off" } }
}
```

`T3CODE_DISABLE_AUTO_UPDATE=true` 仍可明确禁用更新。管理员指定的镜像仍须提供 S 版清单，普通官方版本不会被安装。每次发布必须使用隔离安装身份和临时 `T3CODE_HOME` / `CODEX_HOME` 验证校验失败、下载、安装、重启和重复检查；不能在承载当前工作的日常实例上试更新。

## Android 软件内更新（2.4.0-s.3 起）

首次手动覆盖安装 ARM64 `2.4.0-s.3`（versionCode 4）；旧 s.2 没有 APK 更新器。之后在「设置 → 关于 → 应用更新」检查、下载和安装，并可修改 HTTPS 更新清单地址；留空恢复 GitHub。系统安装器需要用户确认，安装后重新打开应用。继续使用 `top.xinytech.t3codes.mobile` 和原签名，保留应用数据。

默认清单为 `https://github.com/zhangjunnan8/t3-code-s/releases/download/update-feed/android-latest.json`，与 Windows `latest.yml` 分开。清单字段为 `schemaVersion:1`、`applicationId`、`versionName`、递增的 `versionCode`、`minSdk`、可选 `notes` 和 `files`。每个文件含 `abi`、HTTPS `url`、`size`、`sha256`。仅发布已构建架构；本版为 ARM64。下载和安装前会核验 APK 包名、原签名、原生架构、版本和摘要，拒绝降级。Expo/官方 OTA 继续关闭。

维护版本号单一来源为本仓库根目录 `t3-code-s.config.json` 的 `androidVersion` / `androidVersionCode`（`prepare-mobile.mjs` 与 `sync-mobile-s-features.mjs` 均读取该文件，缺失或非法会直接报错退出）。**每次跟随上游新的 Stable 基线升级时，由于移动端 JS/TS 源码、Expo SDK 及本地原生模块（Kotlin/C++）均可能变化，严禁在旧版 `android-native` 副本上做增量覆盖，必须从本仓库对应源码提交全新重建副本并重新运行 `expo prebuild`**。沿用 `E:/AndroidProjects/T3CodeS` 目录联接入口和 `E:/AndroidDev` SDK/JBR/Gradle，标准步骤如下（`../t3-selfhost` 相对本仓库）：

1. **备份旧构建底稿**　归档旧副本并保留兼容入口，正式私钥只保存在 Windows 本机。测试证书仅供隔离验证。
2. **导出干净源码并安装依赖**：从目标源码标签/提交导出无 `.git` 的干净工作树到新 `android-native`（Windows 下可用 `git clone --no-checkout --local` 加 `git config core.symlinks false && git checkout -f <提交>` 后移除 `.git`），使用仓库锁定的 Node 与 pnpm 版本执行 `pnpm install --frozen-lockfile`。
3. **注入自建适配与校验翻译**：对全新副本**仅运行一次** `node ../t3-selfhost/scripts/prepare-mobile.mjs E:/AndroidProjects/T3CodeS <客户端公开配置.json>`（替换 Better Auth 原生登录适配、关闭官方 OTA 与崩溃遥测并排除 `expo-observe`、`expo-app-metrics`、`@clerk/expo`、`@clerk/expo-native-components` 原生自动链接），随后运行可重复的 `node ../t3-selfhost/scripts/sync-mobile-s-features.mjs` 与 `node ../t3-selfhost/scripts/patch-mobile-audit.mjs E:/AndroidProjects/T3CodeS`。本仓库在发布门禁中已由 `scripts/t3-code-s-i18n-sync.mjs` 生成完整翻译，无需再跑旧增量翻译脚本，直接运行 `node scripts/i18n-check.ts` 确认 0 差异即可。
4. **重新生成原生工程**：在副本 `apps/mobile` 目录（设置 `APP_VARIANT=production`、`EXPO_NO_TELEMETRY=1`）运行 `pnpm exec expo prebuild --platform android --clean --no-install`，写入 `local.properties` 并运行 `node ../t3-selfhost/scripts/patch-mobile-android.mjs E:/AndroidProjects/T3CodeS`。核对 `android/app/build.gradle` 的 `applicationId`、`versionCode`、`versionName`、`signingConfigs` 以及 `expo-modules-autolinking resolve -p android --json` 排除结果。
5. **构建与签名**　运行类型检查和 S 专项测试。对已审查的 ARM64 测试构建核对 SHA-256，在 Windows 本机运行 `t3-selfhost/scripts/sign-android-release.ps1` 正式签名。用 `apksigner verify --print-certs` 确认证书 SHA-256 为 `440315b0e6af0a4baf6a6ccbefef6284cbb84f5bcc0a35184d5a793718e3048d`，核对包名、递增的 versionCode 及 ABI。解包 JS Bundle 并运行 `pnpm t3s:privacy-check`，不得有违规。
6. **发布与切换清单**：若 APK 由桌面同一源码标签原样构建，使用 `python ../t3-selfhost/scripts/publishing/publish.py --platforms android --release-tag v<桌面版本>` 将 APK、`.sha256`、`-android-provenance.json` 附加至对应桌面 Release，核对 GitHub 返回摘要后原子切换 `update-feed/android-latest.json`，并复核其余平台清单摘要未变。

2026-12-05 的实现、66 项测试、模拟器删除/覆盖安装和构建来源见项目根目录 `diagnostics/android-s3-20261205/report.md`。UI/更新流程在 x86 模拟器验收，ARM64 手机包完成构建和签名核对，真实手机体验另行记录。

## macOS DMG 下载更新（s.4 起）

Mac ARM64 s.4 为 `0.1.14-nightly.20261130.5465-s.4`。现有 s.2 首次仍需手动下载新 DMG，退出旧版后将 `T3 Code S.app` 替换到原安装位置；当前用户的安装位置为 `/Volumes/T7-data/Applications/T3 Code S.app`。保留 `~/.t3` 和各 CLI 目录。

s.4 起可在「设置 → 关于」或 Mac 菜单栏检查更新。点击「下载 DMG」将完整安装包保存到 macOS 的 Downloads / 下载目录；大小和 SHA-256 校验通过后显示「在下载文件夹中显示」。打开磁盘映像，退出旧版并手动替换应用。下载和打开文件夹不会退出程序或停止运行中的后端。已有同名文件不会覆盖，新增文件会加编号。失败下载清理自己的临时文件。

固定清单为 `https://github.com/zhangjunnan8/t3-code-s/releases/download/update-feed/macos-latest.json`，配置由 `t3-code-s.config.json` 的 `macosVersion` / `macosUpdateFeedTag` 维护。清单 `schemaVersion: 1` 包含 `version`、`releaseNotes`、`releaseDate` 以及 `files.arm64` 的 HTTPS `url`、字节 `size` 和十六进制 `sha256`。只接受 S 版、对应架构和高于当前版本的包。管理策略的镜像 URL 可指向包含 `macos-latest.json` 的目录或该 JSON 文件，禁更策略及环境变量继续生效。

发布顺序：构建并验证 DMG → 上传到版本 Release → 核验 GitHub 大小和 SHA-256 → 上传独立校验与 provenance → 最后更新固定 Mac 清单。更新固定清单时保留原清单备份，不修改 Windows `latest.yml` 和 Android `android-latest.json`。本版没有 Developer ID 签名或 Apple 公证；不调用 Squirrel.Mac 自动安装，不安排退出后安装。远程批量更新遇到 Mac 的待升级包会提示在该 Mac 手动处理，不把下载当作安装成功。

本次构建和验证记录在 `diagnostics/macos-s4-20261205/report.md`。GUI 回归使用独立 HOME/T3/CLI 目录；临时 QA 副本仅开启 inspector fuse，源码包摘要与正式包相同。测试使用模拟钥匙串和内存中的版本/清单覆盖，正式发布包不包含这些设置，也不据此声称原 s.2 已有软件内更新功能。

## Linux 软件内更新（s.4 deb 起）

Linux x86_64 仅对 `.deb` 安装包启用软件内更新；`AppImage` 不配置内置更新，关于页明确提示手动下载新版替换。s.4 deb 可在「设置 → 关于 → 应用更新」检查更新、下载新版 `.deb` 并校验 SHA-512；点击安装后经系统 `pkexec`（polkit）请求管理员授权，调用 `dpkg -i` 覆盖安装并由原普通用户进程自动重启。若用户取消或系统无可用授权代理，仅单次失败并保留已下载包，不触发二次 `apt-get -f` 密码弹窗，后端自动恢复运行。2026-12-06 早期已安装无内置更新 s.4 deb 的机器，需手动执行一次 `sudo apt install --reinstall ./T3-Code-S-0.1.14-nightly.20261130.5465-s.4-amd64.deb` 才具备内置更新能力。

固定清单为 `https://github.com/zhangjunnan8/t3-code-s/releases/download/update-feed/latest-linux.yml`，由 `t3-code-s.config.json` 的 `linuxUpdateFeedTag` 配置，生成脚本为 `scripts/t3-code-s-linux-update-feed.mjs`。清单仅列出 `amd64.deb` 的绝对 Release 下载地址、字节大小和 Base64 `sha512`，不包含 `AppImage`。发布时先上传并核验新版 `.deb`、独立 `.sha256`、provenance 与安装说明，最后更新 `update-feed/latest-linux.yml`，保持其他平台附件及清单不变。验证记录见 `diagnostics/linux-deb-update-s4-20261206/report.md`。

## 从官方 T3 接续任务

先退出占用这个主目录的 T3 服务，再打开 T3 Code S。两者使用同一个 `%USERPROFILE%\.t3\userdata` 下的项目、会话、消息、提供商绑定和环境 ID。设置过 `T3CODE_HOME` 的用户需从同样的环境启动两者。数据库所有者锁保护同一主目录。S 提供 `.t3/bin/t3s.cmd`（Windows）或 `.t3/bin/t3s`。

Codex 继续使用现有 `CODEX_HOME` 或 `~/.codex`。Claude Code 等提供商也沿用各 CLI 以及对应实例的配置。桌面浏览器配置和自建 T3 Connect 的云端凭据按应用分别保存。切换到官方主目录后，如自建账号尚未绑定这个环境 ID，可登录该账号，在「设置 → 共享与访问」选择本机并开启 T3 Connect。

原先仅保存在旧 S 主目录中的会话留在原处。需要查看时，先关闭 S，再在单独的终端通过原版变量 `T3CODE_HOME` 指向该目录。若该旧包曾隔离 Codex，也将那个终端的 `CODEX_HOME` 指向对应的旧 `codex` 子目录。关闭该终端即恢复日常启动方式。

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

4. 运行 `git range-diff homecluster/base-r4..homecluster/r4-s3 <新基线SHA>..HEAD`，逐项核对旧功能。重点检查自建账号与 Relay、环境能力、会话 RPC、各 CLI 提供商和 Electron 入口。自建账号适配在 `apps/web/src/selfhost`，会话合约在 `packages/contracts/src/t3-code-s.ts`，实现位于 `apps/server/src/t3-code-s`。新增界面继续复用 T3 的设置、菜单、按钮、弹窗和翻译。
5. 运行受影响的 server、web、desktop 类型检查及相关测试。用对应官方版本的 Electron 运行时构建独立包。在本机和 6600H 验证登录、经自建 Relay 连接、项目内容和重开恢复。在启用 `homeclusterSessions` 的主机上，用临时会话验证启动同步、手动刷新去重、混合 CLI 删除的确认与取消，以及重开后另一条会话仍可读取。在旧主机上核对基础连接和原有菜单。功能由会话所在主机公布，客户端安装版本与远端能力分别记录。
6. 验收通过后，用 `git tag -a homecluster/base-rN <新基线SHA> -m "<官方版本及提交>"` 和 `git tag -a homecluster/rN <构建用SHA> -m "<包版本及验收记录>"` 固定本次发行。N 为本次修改版编号。记录两个完整 SHA、配套自建服务提交、安装包 SHA-256 及测试环境。保留旧分支与标签，修改版只在对应分支发行，`main` 继续跟随官方。

## 会话操作

启动服务或重新打开客户端都会核对已绑定的 Codex 会话。侧栏的刷新图标对已连接且可写的兼容主机执行同步，会话菜单可单独刷新一条。历史轮次通过原有域事件发布到客户端。同步会跳过仍在运行的会话，并在历史衔接点明确时追加已结束的轮次。首次发现原生会话时仍使用 T3 的会话导入入口。

维护分支从会话所属 Codex 主目录读取桌面项目设置。优先读取 `.codex-global-state.sqlite`，旧版桌面才使用 `.codex-global-state.json`。归属读取异常、多根目录或明确标为无项目时，刷新保留 T3 项目并报告差异。只有明确的单一项目根与 Codex 工作目录一致、磁盘目录存在且 T3 已登记对应项目时，才允许自动调整归属。仅有历史 `cwd` 时保留 T3 中已选的项目。已安装的 Windows s.2 使用更早的规则，在没有明确归属时仍会按 `cwd` 寻找项目。

会话菜单有“仅从 T3 删除”和“从 T3 和 CLI 彻底删除…”两个入口。Windows / Android s.4 起，后一项弹窗展示会话名与删除范围，点击“彻底删除”执行，不再要求输入标题；取消不删除。客户端提交弹窗展示的标题，服务端仍拒绝期间已改名的会话，兼容旧主机接口。服务端锁定对话及侧聊，检查运行状态、历史原生绑定，以及独立对话是否共用同一条原生记录。各实例先准备好删除操作，再按次序执行；某个原生操作失败时保留 T3 对话，并在弹窗列出已完成的数量和失败实例。全部原生操作完成后调用 T3 的删除与清理流程。独立分支继续引用共享历史时会显示清理待完成。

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

跨版本通信保留已发布的 `homecluster.*` RPC、错误标签及 `homeclusterSessions` 能力字段。历史事件 ID 用于重复刷新去重。新增代码模块使用 `t3-code-s` / `T3CodeS`。

自 `0.1.18-s.2` 起，Antigravity 恢复使用 T3 隔离实例目录（`<profile>/antigravity-acp`）及回滚后的上游上下文摘要交接；启动同步和手动刷新均跳过 Antigravity。旧版 `settings.json` 中的遗留 `storageMode` / `customDataDir` 字段会被安全忽略，其余有效配置照常保留。`0.1.18-s.1` 共享模式期间仅写入官方 `~/.gemini/antigravity-cli` 的新增会话或轮次需先离线迁回隔离目录；未迁回文件不会被自动读取、不会误报恢复，也不会被 T3 普通删除或彻底删除触碰。

彻底删除弹窗在执行前通过 `inspectThreadPurge` 核对当前及子会话关联的原生绑定（`0.1.18-s.2` 服务端不再下发 `storageMode` / `storePath` 字段）。多 CLI 删除通过 `PurgeJournal` 在删除前保存 T3 快照与可恢复文件副本并逐项记录状态；若出现部分失败、中途退出或崩溃，可在重启时或恢复入口依据日志继续清理或恢复原文件，并避免误删其他会话。
