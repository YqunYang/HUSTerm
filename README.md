<p align="center">
  <img src="build/icon-1024.png" width="112" height="112" alt="HUSTerm 图标">
</p>

<h1 align="center">HUSTerm</h1>

<p align="center">
  <strong>为 macOS 打造的一体化远程运维工作台</strong><br>
  终端、SSH 跳板、SFTP、隧道、X11 与 Linux 远程桌面，一个应用完成。
</p>

<p align="center">
  <a href="https://github.com/YqunYang/HUSTerm/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/YqunYang/HUSTerm/ci.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="https://github.com/YqunYang/HUSTerm/releases"><img src="https://img.shields.io/github/v/release/YqunYang/HUSTerm?style=flat-square" alt="GitHub Release"></a>
  <img src="https://img.shields.io/badge/macOS-13%2B-111827?style=flat-square&logo=apple&logoColor=white" alt="macOS 13+">
  <img src="https://img.shields.io/badge/Apple%20Silicon-arm64-2563eb?style=flat-square" alt="Apple Silicon arm64">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/YqunYang/HUSTerm?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#功能亮点">功能亮点</a> ·
  <a href="#安装">安装</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#开发与测试">参与开发</a> ·
  <a href="docs/README.en.md">English</a>
</p>

<p align="center">
  <img src="docs/images/husterm-workspace.png" alt="HUSTerm 终端与分屏工作区">
</p>

HUSTerm 将日常远程运维中分散的终端、文件传输、网络工具和桌面控制整合进统一的 macOS 工作区。会话、文件面板和远程桌面共享同一套 SSH 与跳板机配置，减少重复连接和上下文切换。

> [!NOTE]
> 当前稳定版为 `v1.0.0`，正式支持 macOS 13+ 与 Apple Silicon（M1/M2/M3/M4）。当前版本不是 iOS 应用，尚未提供 Intel Mac、Windows 或 Linux 客户端。

## 功能亮点

| 工作流 | 能力 |
| --- | --- |
| **终端工作区** | 本地终端与 SSH、多标签、独立分屏分组、标签拖动、广播输入、搜索、重连、日志和输出导出 |
| **SSH 与跳板机** | 多级跳板、密钥/密码/Agent 认证、主机指纹确认、代理与算法设置、直连优先和跳板回退 |
| **文件管理** | 跟随当前 SSH 终端的 SFTP、路径补全、远程编辑、权限管理、递归上传下载、Finder 拖放和传输进度 |
| **远程桌面** | Linux 物理 Xorg 桌面、无显示器/Wayland 环境下的 XFCE + TigerVNC 虚拟桌面、内置 VNC 查看器和双向文本剪贴板 |
| **连接与转发** | 本地、远程和 SOCKS 动态隧道，X11 转发，以及系统 RDP/VNC 客户端调用 |
| **会话管理** | 分组、收藏、活动会话、拖拽整理，以及 OpenSSH、PuTTY、CSV、`.mxtsessions` 导入 |
| **运维工具** | 批量命令、宏、端口扫描、Ping、Netstat、Wake-on-LAN、HTTP 和 TFTP 服务 |

### 适配有屏与无屏 Linux

HUSTerm 会根据远端环境选择桌面方案：存在活动 Xorg 桌面时优先镜像物理桌面；无显示器、Wayland 或没有可捕获桌面时，可准备独立的 XFCE/TigerVNC 虚拟桌面。VNC 服务默认只监听远端回环地址，并通过 SSH 或跳板机转发到本机。

## 界面预览

### 会话感知的文件工作区

文件面板默认跟随当前 SSH 终端，也可以锁定到指定服务器。上传、下载和远程编辑不会打断终端布局。

![HUSTerm 文件工作区](docs/images/husterm-files.png)

### 独立终端分组

每个分屏组都可以选择自己的标签页，标签可在组内排序，也能跨组拖动；空分组仍可接收新的终端标签。

![HUSTerm 会话与终端工作区](docs/images/husterm-workspace.png)

## 安装

| 发布包 | 下载 |
| --- | --- |
| macOS DMG | [HUSTerm-1.0.0-arm64.dmg](https://github.com/YqunYang/HUSTerm/releases/download/v1.0.0/HUSTerm-1.0.0-arm64.dmg) |
| macOS ZIP | [HUSTerm-1.0.0-arm64.zip](https://github.com/YqunYang/HUSTerm/releases/download/v1.0.0/HUSTerm-1.0.0-arm64.zip) |
| SHA-256 | [SHA256SUMS.txt](https://github.com/YqunYang/HUSTerm/releases/download/v1.0.0/SHA256SUMS.txt) |

1. 下载 DMG 并将 HUSTerm 拖入“应用程序”，或解压 ZIP 后移动 `HUSTerm.app`。
2. 首次打开若 macOS 提示无法验证开发者，请在 Finder 中右键 HUSTerm 并选择“打开”。
3. 仍被拦截时，前往“系统设置 > 隐私与安全性”明确允许本次打开。

`v1.0.0` 社区包使用 ad-hoc 签名，未经 Apple 公证。请勿为了运行 HUSTerm 全局关闭 Gatekeeper。完整校验、依赖与卸载说明见 [安装文档](docs/INSTALL.md)。

## 快速开始

1. 点击“新建连接”创建 SSH 会话，或从应用菜单导入已有配置。导入的可执行配置必须复核后才能运行。
2. 需要跳板机时，在会话中按 `user@host:port` 填写“跳板主机”；多级跳板使用英文逗号分隔。
3. 连接 SSH 后点击顶部“文件”，打开与当前终端关联的 SFTP 工作区。
4. 右键 Linux SSH 会话可选择完整桌面、X11 终端或 `virt-manager`。首次准备远程桌面可能需要服务器 `sudo` 权限。

## 数据与安全

- 渲染进程启用沙盒和上下文隔离，只通过受限 preload API 访问系统能力。
- 保存的密码和密钥口令使用 Electron `safeStorage`，可用时由 macOS Keychain 保护。
- 私钥文件不会复制进应用数据，HUSTerm 仅保存用户选择的本地路径。
- 导入的执行型会话必须经过复核；SSH 主机密钥首次连接需要明确确认。
- 远程桌面与转发端点默认仅监听回环地址，不直接向公网暴露服务端口。

宏、批量命令和终端日志可能包含敏感内容，分享前仍需人工检查。安全边界与漏洞报告方式见 [SECURITY.md](SECURITY.md)，本地数据和网络行为见 [隐私说明](docs/PRIVACY.md)。

## 开发与测试

开发环境需要 macOS 13+ 与 Node.js 22.12+：

```bash
npm ci
npm start
```

运行完整测试与生产依赖审计：

```bash
npm run check:all
npm audit --omit=dev
```

生成经过测试、ad-hoc 签名并带校验文件的 arm64 发布包：

```bash
npm run release:mac
```

正式分发建议使用 Apple Developer ID 签名并完成 Apple 公证。贡献代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 项目结构

```text
electron/   主进程、SSH/SFTP、隧道、远程桌面与安全策略
renderer/   沙盒化界面、终端、文件工作区与 VNC 查看器
tests/      Node.js 单元/集成测试与 Electron Playwright 端到端测试
build/      图标、macOS 权限与打包资源
scripts/    截图、图标、迁移与发布工具
docs/       安装、架构、隐私、排障与英文文档
```

| 文档 | 内容 |
| --- | --- |
| [安装与校验](docs/INSTALL.md) | 系统要求、DMG/ZIP 安装、Gatekeeper 与可选依赖 |
| [架构说明](docs/ARCHITECTURE.md) | 进程边界、核心模块和安全模型 |
| [隐私说明](docs/PRIVACY.md) | 本地数据、凭据与网络行为 |
| [故障排查](docs/TROUBLESHOOTING.md) | SSH、跳板机、X11、远程桌面和 SFTP 常见问题 |
| [发布流程](docs/RELEASING.md) | 维护者的测试、签名、打包与发布清单 |
| [更新记录](CHANGELOG.md) | 版本功能与安全变更 |

## 项目声明

HUSTerm 由 **华中科技大学 医装院 杨钰群** 开发，是个人维护的开源项目，不代表华中科技大学官方软件或官方立场。

MobaXterm 是 Mobatek 的商标。HUSTerm 是独立项目，与 Mobatek 无关，也未获得其赞助或认可。`.mxtsessions` 仅用于导入用户自己的会话配置；本仓库不包含 MobaXterm 程序、安装包、帮助文档或其他专有资产。

项目以 [MIT License](LICENSE) 发布，第三方组件及许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
