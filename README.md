<p align="center">
  <img src="docs/images/codex-mobilelink-logo.png" width="112" height="112" alt="Codex MobileLink 图标">
</p>

<h1 align="center">Codex MobileLink</h1>

<p align="center">
  <strong>把多台 Windows Codex 电脑，安全连接到同一部手机。</strong><br>
  在手机、浏览器与桌面端之间同步任务切换、草稿、消息、回复和新建对话。
</p>

<p align="center">
  <a href="https://github.com/cquxl/codex-mobilelink/releases/latest"><img src="https://img.shields.io/github/v/release/cquxl/codex-mobilelink?style=flat-square&color=625BF6" alt="最新版本"></a>
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-1673D1?style=flat-square&logo=windows11&logoColor=white" alt="Windows 10/11">
  <img src="https://img.shields.io/badge/Android-8.0%2B-31A853?style=flat-square&logo=android&logoColor=white" alt="Android 8.0+">
  <img src="https://img.shields.io/badge/Node.js-18%2B-43853D?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 18+">
  <img src="https://img.shields.io/badge/License-Non--Commercial-F29D49?style=flat-square" alt="非商业许可">
</p>

<p align="center">
  <a href="https://github.com/cquxl/codex-mobilelink/releases/tag/v1.1.68"><strong>查看 v1.1.68</strong></a>
  ·
  <a href="https://github.com/cquxl/codex-mobilelink/releases/download/v1.1.68/CodexMobileLink-v1.1.68-debug.apk"><strong>下载通用 APK</strong></a>
  ·
  <a href="https://github.com/cquxl/codex-mobilelink/releases/download/v1.1.68/CodexMobileLink-Personal-v1.1.68-debug.apk"><strong>下载个人版 APK</strong></a>
</p>

> [!IMPORTANT]
> Codex MobileLink 是自托管工具，不是云端聊天服务。每台 Windows 电脑独立运行桥接服务、保存会话并使用独立访问令牌；手机只连接你选择的那台电脑。

## 它解决什么问题

Codex 的任务和项目通常保存在工作的 Windows 电脑上。当你离开电脑、在实验室和笔记本之间移动，或希望用手机继续跟进长任务时，Codex MobileLink 提供一个统一的移动入口。

- **一部手机管理多台电脑**：例如日常使用的笔记本和长期运行任务的实验室台式机。
- **按 session ID 精确同步**：两个任务即使同名，也不会因为标题相同而切错窗口。
- **双向实时跟随**：桌面端切换任务，手机/网页随之切换；手机/网页切换时，桌面端进入同一任务。
- **草稿和消息双向同步**：任一端输入、清空或发送，另一端都能跟随显示。
- **接收 Codex 回复与状态**：回复、运行状态、执行计划和附件记录持续更新。
- **随处新建任务**：支持任务栏下的新任务，也支持指定项目内的新任务。
- **防止重复发送**：提交锁、请求 ID 与服务端幂等保护共同避免网络重试造成重复消息。

<p align="center">
  <img src="docs/images/multi-device-architecture.svg" width="100%" alt="Codex MobileLink 多设备部署架构">
</p>

## 多设备不是“混在一起”

Codex MobileLink 的多设备模式，是让同一个手机 App 保存多个电脑入口，而不是把几台电脑的本地会话库强行合并。

| 设备 | 作用 | 数据与身份 |
| --- | --- | --- |
| 手机 / 平板 | 选择电脑、查看任务、输入草稿、发送消息 | 不保存电脑的完整 Codex 会话库 |
| 笔记本电脑 | 日常任务、移动办公、本地项目 | 独立桥接服务、独立令牌、独立 session ID 空间 |
| 实验室台式机 | 长任务、固定算力、实验项目 | 独立桥接服务、独立令牌、独立 session ID 空间 |

当前实际部署采用“**手机 App + 笔记本 + 实验室台式机**”的结构。手机切换设备入口后，再由该电脑上的桥接服务按不可变 session ID 对齐桌面窗口和移动页面。因此：

- 手机与**当前选中的电脑**双向同步；
- 笔记本和实验室台式机各自保留本地任务，不互相覆盖；
- 每台电脑使用不同令牌，一台设备的凭据不能访问另一台；
- 同名任务依靠 session ID 区分，不依赖窗口标题猜测。

<p align="center">
  <img src="docs/images/sync-capabilities.svg" width="100%" alt="Codex MobileLink 同步能力">
</p>

## 快速开始

### 1. 准备环境

- Windows 10 或 Windows 11；
- 已安装并登录最新版 Codex / ChatGPT Windows 桌面应用；
- Node.js 18 或更高版本；
- 手机与电脑位于同一局域网，或通过 Tailscale 等可信私有网络互通。

### 2. 在第一台 Windows 电脑部署

```powershell
git clone https://github.com/cquxl/codex-mobilelink.git
cd codex-mobilelink
powershell -ExecutionPolicy Bypass -File .\scripts\start-windows.ps1
```

首次启动会自动生成私有访问令牌，并显示类似下面的手机访问地址：

```text
http://192.168.1.20:8788/?token=YOUR_PRIVATE_TOKEN
```

令牌只保存在本机的 `.runtime/mobile-token.txt`，该目录已被 Git 忽略。不要把真实令牌提交到仓库、聊天记录或公开截图中。

如果 Codex 数据目录不在 `%USERPROFILE%\.codex`，请显式指定：

```powershell
.\scripts\start-windows.ps1 -CodexHome "D:\path\to\your\.codex"
```

### 3. 添加第二台或更多电脑

在每台 Windows 电脑上重复上面的部署步骤。请为每台电脑保留它自动生成的独立令牌，并配置不同的访问入口，例如：

```text
笔记本       https://notebook.example.com/
实验室台式机 https://lab-desktop.example.com/
```

推荐两种联网方式：

1. **Tailscale / 私有 VPN**：适合只给自己的设备访问，配置简单；
2. **带身份验证的 HTTPS 隧道**：把公网域名转发到电脑本机的 `http://localhost:8788`。

> [!WARNING]
> 不要把 8788 端口直接暴露到公网，也不要在 APK、源码或域名配置中写入访问令牌。URL 和令牌应由用户首次打开时分别配置。

## Android App

Android 工程位于 [`android/`](android/README.md)，本质上是一个轻量多设备 WebView 容器。它负责保存多个电脑入口、选择目标设备并安全打开对应网页；实际 Codex 会话仍留在各自的 Windows 电脑上。

### 直接下载

| 版本 | 适用场景 | 下载 |
| --- | --- | --- |
| 通用版 v1.1.68 | 第一次部署，打开后填写自己的电脑地址和令牌 | [CodexMobileLink-v1.1.68-debug.apk](https://github.com/cquxl/codex-mobilelink/releases/download/v1.1.68/CodexMobileLink-v1.1.68-debug.apk) |
| 个人版 v1.1.68 | 已预设笔记本与实验室台式机入口，仍需用户输入令牌 | [CodexMobileLink-Personal-v1.1.68-debug.apk](https://github.com/cquxl/codex-mobilelink/releases/download/v1.1.68/CodexMobileLink-Personal-v1.1.68-debug.apk) |

> 两个 APK 都不应内置任何访问令牌。个人版只预设设备入口，适合维护者自己的多设备环境。

### 构建自己的多设备 APK

需要 JDK 17+、Android SDK 35，以及 Gradle 8.10+ 或 Android Studio。

```powershell
cd android
$env:CODEX_MOBILELINK_NOTEBOOK_URL = "https://notebook.example.com/"
$env:CODEX_MOBILELINK_DESKTOP_URL = "https://lab-desktop.example.com/"
.\build-apk.ps1
```

调试 APK 会生成在：

```text
android/app/build/outputs/apk/debug/
```

正式分发时请创建自己的签名密钥并配置 release 签名，切勿公开私钥。完整说明见 [Android 构建文档](android/README.md)。

## 同步原理

```mermaid
sequenceDiagram
    participant M as 手机 / 网页
    participant B as 当前电脑的桥接服务
    participant D as Windows Codex 桌面端
    participant S as 本地 Codex 会话记录

    M->>B: 选择设备并通过独立令牌认证
    M->>B: 选择 session ID / 更新草稿 / 发送消息
    B->>D: 按 session ID 切换窗口并写入内容
    D-->>B: 当前任务、草稿和桌面状态
    S-->>B: 用户消息、Codex 回复、附件和运行状态
    B-->>M: 低延迟增量刷新
    Note over M,B: 请求 ID + 服务端幂等，避免重复提交
```

关键设计：

- **会话身份优先**：标题只用于展示，切换和发送始终校验 session ID；
- **桌面状态确认**：目标任务尚未真正打开时，不会把消息误发到旧窗口；
- **双向草稿镜像**：输入、Unicode 文本和主动清空都能同步；
- **低延迟轮询**：短周期检查状态变化，兼顾响应速度和桌面端稳定性；
- **本地记录回读**：消息历史与回复来自当前电脑的 Codex 会话记录；
- **多层去重**：连续点击、页面恢复和网络重试不会重复提交同一请求。

## 支持的能力

| 类别 | 能力 |
| --- | --- |
| 任务 | 置顶项目、项目列表、历史任务、同名任务识别、双向切换 |
| 对话 | 草稿镜像、消息发送、回复回读、排队跟进、停止运行 |
| 新建 | 全局新任务、项目内新任务、新任务首条消息投递 |
| 文件 | 文本、图片、文件附件、本地受限预览 |
| 状态 | 运行中、已完成、执行计划、文件变更和附件记录 |
| 稳定性 | 目标 session 校验、请求幂等、附件去重、桌面自动化兜底 |

## 验证

在项目根目录运行静态检查：

```powershell
npm run check
```

<details>
<summary>v1.1.68 已覆盖的联调场景</summary>

- 网页/手机与桌面端双向切换，并按不可变 session ID 区分同名任务；
- Unicode 草稿双向镜像及显式清空；
- 手机输入期间拒绝桌面旧草稿反向覆盖，发送后旧草稿不会再次回填输入框；
- 网页发送后桌面端只出现 1 条用户消息，并回读 1 条对应回复；
- 全局和项目内新建任务，以及首条消息投递；
- 桌面任务忙碌时排队发送，不产生 CLI 兜底重复；
- 同一个请求重复回放时，服务端不会第二次提交；
- 文本、附件路径、图片预览和历史记录去重；
- 手机选择附件会立即建立移动端草稿所有权，附件引用不会被序列化为正文；
- 带附件发送后，文字和缩略图均会清空，桌面旧快照不会把已发送附件恢复到输入框；
- 长标题被桌面截断时仍以不可变 session ID 确认目标，并在原任务收到对应回复；
- 服务重启后仍可读取本地历史；
- 同一个 session ID 存在于多套 Codex 配置目录时，始终读取最新写入的会话副本；
- Android 包名 `top.xionglang.codexassistant`、versionCode 68、APK Signature Scheme v2；
- 通用 APK 资源扫描不含个人域名或访问令牌。

</details>

## 安全与隐私

- Codex 会话、项目路径和历史记录保存在你自己的 Windows 电脑上；
- 每台电脑独立签发令牌，建议定期更换；
- 优先使用局域网、Tailscale 或带身份验证的 HTTPS 入口；
- 不要在 GitHub Issue、日志或截图中公开令牌；
- 如果令牌疑似泄露，停止服务、删除 `.runtime/mobile-token.txt` 并重新启动以生成新令牌；
- 发布 APK 前，应检查资源中不包含个人令牌、私钥或不希望公开的域名。

## 项目结构

```text
codex-mobilelink/
├─ server.js                  # Windows 桥接服务入口
├─ public/                    # 手机 / 浏览器界面与品牌资源
├─ scripts/start-windows.ps1  # Windows 一键启动脚本
├─ android/                   # Android 多设备容器
├─ docs/images/               # README 图示
└─ .runtime/                  # 本地运行文件与令牌（不提交 Git）
```

## 致谢与许可

本项目是在 **CoimgRain** 的 [Codex-Mini](https://github.com/CoimgRain/Codex-Mini) 基础上进行的非商业衍生开发，重点扩展了多设备入口、session ID 对齐、桌面/网页双向同步、草稿镜像和重复发送保护。

使用和再分发受仓库内 [Codex Mini Source-Available Non-Commercial License 1.0](LICENSE) 约束。商业使用需要另行获得原版权所有者许可。

---

<p align="center">
  <strong>Codex MobileLink</strong><br>
  让手机成为多台 Codex 电脑的可靠移动入口。
</p>
