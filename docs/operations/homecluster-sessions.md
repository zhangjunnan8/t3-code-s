# HomeCluster Sessions Lab（Windows）

`homecluster` 是基于 T3 上游的本地分支。首次集成的上游提交为 `66cc44d75b95b76933443b6864054a5354d52c27`。自建 Relay 在同一分支使用 OIDC 校验。Web 和 Electron 共享原有的账号、环境、配对、侧栏和会话操作入口。

## 构建

使用根目录 package.json 和锁文件固定的 Node、pnpm 安装依赖。Windows 便携版可复用同版 T3 的 Electron 运行时及原生依赖。构建脚本从当前检出编译桌面主进程、服务端与 Web 前端，校验嵌入包的入口文件，输出目录必须是新目录。

```powershell
node scripts/build-homecluster-windows.mjs <同版win-unpacked路径> <新输出目录>
```

启动输出目录中的 **HomeCluster Sessions Lab.exe**。服务端和客户端的默认端口是 13917，可用 `HOMECLUSTER_SESSIONS_PORT` 单独指定。T3 数据目录是 `%USERPROFILE%\.homecluster-sessions-lab`，Codex 使用其中的 `codex` 子目录。若要从 Codex CLI 接续此处创建的会话，请在专用终端设置 `$env:CODEX_HOME=Join-Path $env:USERPROFILE '.homecluster-sessions-lab/codex'`。Electron 使用独立的系统协议、Windows 应用 ID、用户配置目录并关闭自动更新。认证和 Relay 的公共地址在仓库根目录的 `homecluster.config.json`。登录要求相应的自建服务在线。

## 更新上游

1. 在本地创建集成分支并合并准备好的上游修订，保留 HomeCluster 的提交。检查上游变更涉及的 RPC、Codex 协议、原生域事件、认证入口和 Electron 版本。
2. 自建账号适配在 `apps/web/src/selfhost`，会话 RPC 合约在 `packages/contracts/src/homecluster.ts`，实现位于 `apps/server/src/homecluster`。服务通过环境能力字段发布功能；较旧服务仍使用原有会话菜单。新增界面复用 T3 的设置入口、菜单、按钮、弹窗和翻译目录。
3. 运行 server、web、desktop 的 typecheck 及各自的相关测试。若 Electron 或桌面应用版本发生变化，提供该修订对应的运行时重新构建。用两个临时会话验证刷新去重、取消删除、重新打开后的删除结果以及另一会话的保留情况。

## 会话操作

启动服务或重新打开客户端都会核对已绑定的 Codex 会话。侧栏的刷新图标对已连接且可写的兼容主机执行同步，会话菜单可单独刷新一条。历史轮次通过原有域事件发布到客户端，运行中的会话会跳过；历史分歧、冲突或目录缺失时保留原记录。唯一项目根、Codex 实际工作目录及磁盘目录一致，并且 T3 已登记目标项目时，可更新既有会话的项目归属。已有磁盘文件保持在原处。首次发现一个未绑定的原生会话仍使用 T3 的原生会话导入入口。

会话菜单中的“彻底删除”要求输入当前标题后确认。服务端核对运行状态与绑定所有权，通过 Codex 原生接口删除，核实原生记录消失后调用 T3 自身的删除与清理流程。独立分支可继续持有共享历史，这种情况会显示清理待完成。删除目标包括会话及其侧聊，保留项目文件、独立分支和备份。原有“从 T3 删除”可继续单独使用。
