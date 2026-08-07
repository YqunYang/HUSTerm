<p align="center">
  <img src="build/icon-1024.png" width="104" height="104" alt="HUSTerm 图标">
</p>

<h1 align="center">HUSTerm</h1>

<p align="center">
  <strong>专为 macOS 打造的远程终端与服务器工作台</strong><br>
  在一个原生风格的窗口里完成 SSH、跳板连接、文件传输、分屏终端和 Linux 远程桌面。
</p>

<p align="center">
  <a href="https://github.com/YqunYang/HUSTerm/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/YqunYang/HUSTerm/ci.yml?branch=main&style=flat-square&label=build" alt="CI 状态"></a>
  <a href="https://github.com/YqunYang/HUSTerm/releases"><img src="https://img.shields.io/github/v/release/YqunYang/HUSTerm?style=flat-square&color=0a84ff" alt="最新版本"></a>
  <img src="https://img.shields.io/badge/macOS-13%2B-1d1d1f?style=flat-square&logo=apple&logoColor=white" alt="macOS 13+">
  <img src="https://img.shields.io/badge/Apple%20Silicon-arm64-34c759?style=flat-square" alt="Apple Silicon arm64">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/YqunYang/HUSTerm?style=flat-square&color=5856d6" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#下载与安装"><strong>下载 v1.0.1</strong></a>&nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#核心能力">功能</a>&nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#快速开始">快速开始</a>&nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#文档">文档</a>&nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="docs/README.en.md">English</a>
</p>

<p align="center">
  <img src="docs/images/husterm-workspace.png" alt="HUSTerm 终端、会话与分屏工作区">
</p>

HUSTerm 把日常远程运维中分散的终端、服务器会话、SFTP 文件、SSH 隧道和远程桌面整合进同一个 macOS 工作区。连接配置只维护一次，终端、文件面板和桌面控制都能复用相同的认证与跳板链路。

> [!NOTE]
> 当前稳定版为 **v1.0.1**，支持 macOS 13+ 和 Apple Silicon（M1/M2/M3/M4）。暂未提供 Intel Mac、Windows、Linux 或 iOS 客户端。

## 核心能力

| | 能力 | 适合的工作流 |
| --- | --- | --- |
| **终端工作区** | 本地与 SSH 终端、多标签、独立分屏组、跨组拖动、搜索、广播输入、日志与导出 | 同时观察日志、运行任务、管理多台服务器 |
| **SSH 与跳板** | 密钥/密码/Agent、多级跳板、直连优先、跳板回退、主机指纹确认、代理与算法配置 | 公网入口、内网主机、Tailscale 与复杂 SSH 链路 |
| **文件管理** | 跟随当前终端的 SFTP、路径补全、远程编辑、权限管理、递归传输、Finder 拖放与进度 | 不离开终端即可上传、下载和整理远程文件 |
| **远程桌面** | 物理 Xorg 桌面、XFCE/TigerVNC 无屏虚拟桌面、内置查看器与双向文本剪贴板 | 控制有屏或无 HDMI 的 Linux 服务器桌面 |
| **连接与转发** | 本地/远程/SOCKS 隧道、X11 转发、系统 RDP/VNC 客户端 | 安全访问内网服务和图形应用 |
| **会话与工具** | 分组、收藏、活动会话、拖拽整理、批量命令、宏、端口扫描、Ping、Wake-on-LAN、HTTP/TFTP | 管理大量连接并完成常见诊断任务 |

支持从 OpenSSH、PuTTY、CSV 和 `.mxtsessions` 导入已有会话。导入的可执行配置会先进入复核状态，确认后才允许连接。

## 界面预览

<table>
  <tr>
    <td width="50%"><img src="docs/images/husterm-workspace.png" alt="独立终端分屏与标签组"></td>
    <td width="50%"><img src="docs/images/husterm-files.png" alt="跟随当前会话的 SFTP 文件工作区"></td>
  </tr>
  <tr>
    <td align="center"><sub>独立分屏组：每组选择自己的终端标签，支持跨组拖动</sub></td>
    <td align="center"><sub>会话感知文件管理：上传、下载、编辑与传输进度</sub></td>
  </tr>
</table>

## 下载与安装

<p align="center">
  <a href="https://github.com/YqunYang/HUSTerm/releases/download/v1.0.1/HUSTerm-1.0.1-arm64.dmg"><img src="https://img.shields.io/badge/下载-DMG-0a84ff?style=for-the-badge&logo=apple&logoColor=white" alt="下载 HUSTerm DMG"></a>
  <a href="https://github.com/YqunYang/HUSTerm/releases/download/v1.0.1/HUSTerm-1.0.1-arm64.zip"><img src="https://img.shields.io/badge/下载-ZIP-34c759?style=for-the-badge" alt="下载 HUSTerm ZIP"></a>
  <a href="https://github.com/YqunYang/HUSTerm/releases/download/v1.0.1/SHA256SUMS.txt"><img src="https://img.shields.io/badge/校验-SHA--256-5856d6?style=for-the-badge" alt="下载 SHA-256 校验文件"></a>
</p>

1. 下载 DMG，打开后将 HUSTerm 拖入“应用程序”。
2. 首次启动时，在 Finder 中右键 HUSTerm 并选择“打开”。
3. 连接局域网或 Tailscale 主机时，在 macOS 的本地网络权限提示中选择“允许”。

> [!IMPORTANT]
> v1.0.1 修复了安装版未声明 macOS 本地网络访问、导致局域网 SSH/SFTP/远程桌面可能报告 `No route to host` 的问题。若曾拒绝权限，请前往“系统设置 > 隐私与安全性 > 本地网络”启用 HUSTerm。

当前社区包使用 ad-hoc 签名，未经 Apple 公证。请勿为了运行 HUSTerm 全局关闭 Gatekeeper；校验方法和完整安装说明见 [安装与校验](docs/INSTALL.md)。

## 快速开始

1. 点击“新建连接”保存 SSH 会话，也可以从应用菜单导入已有配置。
2. 需要跳板机时，以 `user@host:port` 填写“跳板主机”；多级跳板使用英文逗号分隔。
3. 打开 SSH 终端后，点击顶部“文件”，文件工作区会自动跟随当前会话。
4. 右键 Linux 会话可启动完整桌面、X11 终端或 `virt-manager`。

### Linux 有屏与无屏桌面

HUSTerm 会自动检查远端图形环境：存在活动 Xorg 桌面时镜像物理桌面；无显示器、Wayland 或没有可捕获桌面时，可准备独立的 XFCE/TigerVNC 虚拟桌面。VNC 服务只监听远端回环地址，并通过 SSH 或跳板机转发，不直接暴露到公网。

首次安装远程桌面组件可能需要服务器 `sudo` 权限，安装过程会持续显示进度和输出。

## 安全设计

- 渲染进程启用沙盒与上下文隔离，系统能力只通过受限 IPC 接口开放。
- 保存的密码和密钥口令使用 Electron `safeStorage`，可用时由 macOS Keychain 保护。
- 私钥不会复制进应用数据；HUSTerm 只保存用户选择的本地文件路径。
- SSH 主机密钥首次连接必须确认，导入的执行型会话必须复核。
- 远程桌面、临时服务和转发端点默认只监听回环地址。

终端日志、宏与批量命令可能含有敏感信息，分享前仍需人工检查。详见 [安全策略](SECURITY.md) 与 [隐私说明](docs/PRIVACY.md)。

## 开发与贡献

需要 macOS 13+ 和 Node.js 22.12+：

```bash
npm ci
npm start
npm run check:all
npm audit --omit=dev
```

生成经过完整测试、ad-hoc 签名并带校验文件的 arm64 发布包：

```bash
npm run release:mac
```

正式分发建议使用 Apple Developer ID 签名并完成 Apple 公证。提交代码前请阅读 [贡献指南](CONTRIBUTING.md)。

<details>
<summary><strong>项目结构</strong></summary>

```text
electron/   主进程、SSH/SFTP、隧道、远程桌面与安全策略
renderer/   沙盒化界面、终端、文件工作区与 VNC 查看器
tests/      Node.js 单元/集成测试与 Electron Playwright 端到端测试
build/      图标、macOS 权限与打包资源
scripts/    截图、图标、迁移与发布工具
docs/       安装、架构、隐私、排障与英文文档
```

</details>

## 文档

| 文档 | 内容 |
| --- | --- |
| [安装与校验](docs/INSTALL.md) | 系统要求、DMG/ZIP 安装、Gatekeeper 与可选依赖 |
| [故障排查](docs/TROUBLESHOOTING.md) | SSH、跳板、本地网络权限、X11、远程桌面与 SFTP |
| [架构说明](docs/ARCHITECTURE.md) | 进程边界、核心模块与安全模型 |
| [隐私说明](docs/PRIVACY.md) | 本地数据、凭据和网络行为 |
| [发布流程](docs/RELEASING.md) | 测试、签名、打包与发布清单 |
| [更新记录](CHANGELOG.md) | 各版本功能、修复与安全变更 |

## 项目声明

HUSTerm 由 **华中科技大学 医装院 杨钰群** 开发，是个人维护的开源项目，不代表华中科技大学官方软件或官方立场。

MobaXterm 是 Mobatek 的商标。HUSTerm 是独立项目，与 Mobatek 无关，也未获得其赞助或认可。`.mxtsessions` 仅用于导入用户自己的会话配置；本仓库不包含 MobaXterm 程序、安装包、帮助文档或其他专有资产。

项目以 [MIT License](LICENSE) 发布，第三方组件及许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
