# 快速开始与本地开发
Autonogrammer（仓库名仍为 OmpOS）的本地开发入口：用一条命令装好固定版本的 .NET SDK 并跑通完整门禁，或从源码直接启动桌面端、Web Demo 与“真实 Web 前端 + 本地 API”三条路径。开始前请先读清成熟度声明——这是一款 pre-1.0 软件，桌面端目前仅在 Linux 上、无模型回合（model turn）验证过，未在 Windows、macOS 或 Android 上运行验证过。

## Purpose and Scope
本页是面向贡献者与本地调试者的“上车指南”，覆盖从零克隆到首次启动、再到完整自检门禁（./bootstrap.sh）的端到端流程，以及与之直接相关的环境变量、项目布局与失败模式。
本页不覆盖以下主题，它们有各自的页面：
- 桌面与 Web 应用的功能细节（Agents 窗口、线程、Composer、Kanban、Settings 各页面如何工作）：看应用指南，索引在仓库的 docs/README.md。
- 模型提供商目录（103 个 provider / coding plan）的逐项说明与密钥配置：看提供商指南；本页只指出“在 Settings > Models 添加 key”这一步骤位置。
- 部署与回滚（Vercel 公开 URL、Railway 项目、模型密钥的提供）：这是负责人决策，见部署 runbook；本页只说明本地如何构建与启动。
- 四个 omp 插件（Ultrathink、Substrate、Swarm、GSD-Core）的内部机制：本页只说明子模块如何拉取、缺失时有何降级表现。
- 贡献规范（分支、commit 主题、DCO 签署、lock 文件更新）：看 CONTRIBUTING.md；本页只摘录其中与本地门禁命令直接对应的部分。

## Overview
Autonogrammer 是一个基于 omp 引擎的编码智能体工作区：桌面应用、Web 应用、云端智能体与远程环境并存，代码以 AGPL-3.0-or-later 开源。它的核心工作方式是：启动多个 agent、观察它们工作、在运行中随时纠偏（live steering）、并审查它们的文件变更。每个由 Autonogrammer 启动的 omp 进程都带有四个插件：Ultrathink、Substrate、Swarm 与 GSD-Core。产品本身不内置模型，模型由用户自备 provider 与 key。
对本地开发者而言，这意味着“快速开始”其实有三条不同成熟度的路径，必须先分清，否则很容易把 Demo 的模拟行为误认为真实引擎行为：
| 路径 | 入口 | 是否调用模型 | 是否需要后端 | 验证状态（仓库自述） |
|---|---|---|---|---|
| 桌面端（Linux） | dotnet run --project apps/Autonogrammer.Native | 启动时不调用；发送首个 prompt 后才启动 omp | 否，本地进程 | 已在 Linux 构建并验证（无模型回合） |
| Web Demo | scripts/vercel/build-demo.sh + scripts/web-demo/serve-demo.sh | 否，浏览器内模拟引擎 | 否，纯静态 | 已部署到公开 URL；无后端、无密钥 |
| 真实 Web 应用 + 本地 API | scripts/hosted/run-local.sh + scripts/vercel/build-web.sh 发布前端包 | 可用真实 omp acp（脚本化模型） | 是，本地 Autonogrammer.Api | 已在本机端到端跑通，但未部署 |
系统成熟度需要如实对待：自述明确写道“no live model turn has been run”，Windows / macOS / Android 均未验证，API 与可供用户启动的云端智能体均未部署到 Railway（只有一台私有预置 worker）。下面各节的所有命令都来自仓库 README.md 的 Quick start 与 bootstrap.sh 的实际实现，而非推测。

```
export DOTNET_ROOT=$HOME/.dotnet PATH=$HOME/.dotnet:$PATH DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1
git submodule update --init --recursive
dotnet run --project apps/Autonogrammer.Native
```
> Source: README.md

## Architecture
本地开发的“架构”是一条工具链，而不是运行时服务拓扑：bootstrap.sh 负责把固定 SDK、插件子模块、测试容器与各道门禁按顺序装配起来；三个应用头（桌面 / Web / API）则共享 src/ 下的库层，运行时再去拉起外部 omp 引擎进程。

```
flowchart TD
    subgraph sg_DevMachine["开发者机器 (Linux)"]
        Bootstrap["bootstrap.sh 门禁脚本"]
        Sdk["~/.dotnet 中的固定 SDK"]
        NativeHead["apps/Autonogrammer.Native 桌面端"]
        WebHead["apps/Autonogrammer.Web 前端"]
        ApiSvc["services/Autonogrammer.Api"]
    end
    subgraph sg_External["外部进程与插件"]
        Omp["omp 引擎 (PATH 上)"]
        Plugins["plugins/ 四个 omp 插件"]
        TestSvc["podman 测试容器对"]
    end
    Bootstrap -->|"缺失时安装到 DOTNET_ROOT"| Sdk
    Bootstrap -->|"锁定还原 + Release 构建"| NativeHead
    Bootstrap -->|"同一命令内启动并回收"| TestSvc
    NativeHead -->|"发送 prompt 或打开终端后才启动"| Omp
    WebHead -->|"真实 Web 路径的 HTTP 调用"| ApiSvc
    ApiSvc -->|"托管脚本拉起"| Omp
    Omp --> Plugins
```
> Source: bootstrap.sh
读图要点：
- .NET 不是前置条件。bootstrap.sh 会读取 global.json 中钉住的 SDK 版本（10.0.402，rollForward: disable，即禁止漂移），缺失时下载到 ~/.dotnet 并校验 SHA-512 摘要后才安装。这是刻意的“可复现构建”设计：任何人跑门禁，用的都是同一 SDK。
- 桌面端启动不等于引擎启动。README 明说应用在发送 prompt 或打开 omp 终端之前不会启动任何 omp 进程——所以“窗口能打开”只验证了外壳，验证不了引擎链路。
- Web Demo 与真实 Web 是同一前端头的两种构建。Demo 是静态构建、引擎在浏览器内模拟；真实构建剔除 Demo 代码，通过本地 API 与真实 omp 通信。两者不要混为一谈。
- 测试容器是门禁自带、跑完即回收的。bootstrap.sh 在测试前用 scripts/test-services.sh up 拉起一对一次性容器，退出时由 trap 清理，密钥导出文件一并删除。

## 先决条件
从源码检出运行需要：bash、curl、git、python3，以及 PATH 上的 omp（引擎本体，安装包内不包含它，也不包含 Bun）。插件以 git 子模块形式存在，需递归拉取；其中 plugins/agent-substrate 是私有仓库，无访问权限时克隆会失败，对应插件会报告 Unavailable（降级而非崩溃）。podman 为可选依赖，用于本地沙箱与测试容器。

```
git clone --recurse-submodules 
# 或在已有检出上补齐：
git submodule update --init --recursive
```
> Source: README.md
SDK 版本钉扎在 global.json 中，rollForward 被显式禁用——意味着本机装了更新的 SDK 也不会被静默借用，bootstrap.sh 只认这一个版本：

```
{
  "sdk": { "version": "10.0.402", "rollForward": "disable" },
  "test": { "runner": "Microsoft.Testing.Platform" }
}
```
> Source: global.json

## 三条启动路径

### 1. 桌面端（Linux）

```
export DOTNET_ROOT=$HOME/.dotnet PATH=$HOME/.dotnet:$PATH DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1
git submodule update --init --recursive
dotnet run --project apps/Autonogrammer.Native
```
> Source: README.md
要点：
- 工作区根目录就是当前目录，应用状态默认落在用户数据目录（见下文环境变量）。
- 应用启动后不会立即启动 omp 进程，只有发送 prompt 或打开 omp 终端时才拉起引擎。因此首次启动验证的是 Avalonia 外壳与会话目录，而不是模型链路。
- 按 Ctrl+, 打开 Settings，在 Models 页面添加 provider key 后才能进行真实模型回合；本仓库从未做过 live model turn 验证，请不要把“未报错”误读为“模型已验证”。

### 2. Web Demo（无后端）

```
scripts/vercel/build-demo.sh
scripts/web-demo/serve-demo.sh      # http://127.0.0.1:5190/
```
> Source: README.md
Demo 是纯静态构建：线程、审批、diff 全部由浏览器内模拟引擎产生，不调用模型、不存在真实文件、不需要任何密钥。仓库的公开部署 <https://ompos-web.vercel.app> 就是这个 Demo，“Keep / Undo”按钮只改内存状态。它的价值在于零成本预览 UI 与可访问性（axe 68 次运行 0 违规），而非验证引擎。

### 3. 真实 Web 应用 + 本地 API（真实 omp，脚本化模型）

```
bash scripts/hosted/run-local.sh --out 
AUTONOGRAMMER_API_ORIGIN=http://127.0.0.1:5187 AUTONOGRAMMER_API_ORIGIN_ALLOW_LOOPBACK=1 scripts/vercel/build-web.sh 
```
> Source: README.md
run-local.sh 本身不构建任何东西：需先以 Release 构建 services/Autonogrammer.Api；前端包用 build-web.sh 发布到 <dir>。这条路径曾在本机用真实 omp acp 与脚本化模型端到端跑通（owner-token 登录、流式回答、已批准的工具调用、续跑），但并未部署：更换公开 URL、创建 Railway 项目、注入模型密钥都是负责人决策。当前浏览器流程使用 Supabase 无密码登录，且尚无可脚本化的登录方式（OQ-312）。脚本细节见 scripts/hosted/README.md。

## ./bootstrap.sh：一条命令的完整门禁
bootstrap.sh 是仓库的“唯一可信按钮”。注释自述其职责：安装 global.json 钉住的 SDK、锁定还原、warnings-as-errors 的 Release 构建、完整测试套件、格式校验，最后是带 axe-core 检查的 Web 浏览器冒烟；任意一步失败都以非零码退出。它还先运行与 CI 共用的固定版本 gitleaks 密钥扫描（失败即关闭，离线亦然，除非显式 AUTONOGRAMMER_SKIP_SECRET_SCAN=1），并运行插件的 node 测试与仓库级检查（品牌、CHANGELOG 版本、文档结构、provider 参考与 Settings 一致性）。

```
SDK_VERSION=$(python3 -c 'import json;print(json.load(open("global.json"))["sdk"]["version"])' 2>/dev/null || sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' global.json | head -1)
export DOTNET_ROOT="${DOTNET_ROOT:-$HOME/.dotnet}"
export PATH="$DOTNET_ROOT:$PATH"
export DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1
```
> Source: bootstrap.sh
SDK 安装环节是 fail-closed 设计：仅当版本在内置 SHA-512 白名单内（目前只有 10.0.402）才下载安装，摘要不符或版本未登记直接退出报错，而不是“尽力而为”。这是为了避免供应链污染进入开发者机器。

```
bash scripts/ci/secret-scan.sh
bash scripts/ci/plugin-node-tests.sh
bash scripts/ci/repo-checks.sh
dotnet restore Autonogrammer.Linux.slnf --locked-mode
bash scripts/ci/check-licences.sh
dotnet build Autonogrammer.Linux.slnf -c Release --no-restore -warnaserror
```
> Source: bootstrap.sh
注意构建目标是 Autonogrammer.Linux.slnf（Linux/CI 过滤器，排除 Android 头），而不是完整解决方案 Autonogrammer.slnx。LICENSE 检查排在 restore 之后，因为它需要读取 NuGet 缓存。
测试环节的细节值得注意：门禁会给自己分配一对专属测试容器名（gate-$$），因为 test-services.sh up 会先执行 down——若多个会话共用同一主机、同一容器名，会互相删除对方的容器，表现为“连接被拒绝”。清理通过 trap cleanup EXIT 在所有退出路径触发（含失败与被杀场景的幂等清理，但被强杀时 trap 可能来不及执行，残留容器可用 podman ps -a 查看 autonogrammer-test-*-gate-<pid> 字样定位）。

```
export AUTONOGRAMMER_TEST_SERVICES_NAME="${AUTONOGRAMMER_TEST_SERVICES_NAME:-gate-$$}"
trap cleanup EXIT
TEST_SERVICES_ENV="$(bash scripts/test-services.sh up)"
dotnet test Autonogrammer.Linux.slnf -c Release --no-build -- --filter-not-trait "Category=Live"
dotnet format Autonogrammer.Linux.slnf --verify-no-changes --no-restore
OUT_DIR="$SMOKE_OUT" bash scripts/web-smoke/run-smoke.sh
```
> Source: bootstrap.sh
测试通过 --filter-not-trait "Category=Live" 排除需要真实 omp 的选择性实测；并行模块数默认 2（与 CI 一致，可用 AUTONOGRAMMER_TEST_PARALLEL_MODULES 覆盖），原因是驱动 UI 线程的测试程序集在主机繁忙时会被饿死。最后的浏览器冒烟会发布 Web 头与 API、用自有 headless Chrome 驱动，任一断言失败（含 axe 违规）都整门禁非零退出，证据写到临时目录、不污染仓库已跟踪的 evidence。

```
flowchart TD
    A["读取 global.json 版本"] --> B{"SDK 已在 DOTNET_ROOT?"}
    B -->|"否"| C["下载并 SHA-512 校验安装"]
    B -->|"是"| D["初始化插件子模块 (失败仅警告)"]
    C --> D
    D --> E["密钥扫描 + 插件 node 测试 + 仓库检查"]
    E --> F["锁定还原 + 许可证检查"]
    F --> G["Release 构建 (warnaserror)"]
    G --> H["拉起一次性测试容器"]
    H --> I["dotnet test (排除 Live)"]
    I --> J["格式校验"]
    J --> K["Web 冒烟 + axe"]
    K --> L["trap 清理容器并汇总结果"]
```
> Source: bootstrap.sh

## Core Flow：从克隆到首次启动

```
sequenceDiagram
    participant Dev as 开发者终端
    participant Bootstrap as bootstrap.sh
    participant Sdk as ~/.dotnet
    participant App as Native 桌面端
    participant Omp as omp 引擎进程
    Dev->>Bootstrap: ./bootstrap.sh
    Bootstrap->>Sdk: 缺失时下载并校验 10.0.402
    Bootstrap->>Bootstrap: 子模块初始化 (私有插件缺失仅警告)
    Bootstrap->>Bootstrap: 密钥扫描 / 插件测试 / 仓库检查
    Bootstrap->>Bootstrap: 锁定还原 + Release 构建
    Note over Bootstrap: 或者跳过门禁直接开发:
    Dev->>App: dotnet run --project apps/Autonogrammer.Native
    App-->>Dev: 窗口打开 (尚未启动 omp)
    Dev->>App: 在 Models 页面添加 provider key
    Dev->>App: 发送首个 prompt
    App->>Omp: 此时才拉起引擎进程
    Omp-->>App: 流式回合与工具调用
```
> Source: README.md
这条时序刻意把“应用外壳启动”与“引擎启动”分开：桌面端在用户发出首个 prompt 或打开 omp 终端前不启动任何 omp 进程。因此调试“连不上模型”类问题时，第一件事是确认 key 是否已在 Settings > Models 中添加，而不是怀疑外壳。

## 配置选项
桌面端读取以下环境变量（定义见 apps/Autonogrammer.Native/Agents/AgentLoopEnvironment.cs，README 以表格汇总）：
| 变量 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| AUTONOGRAMMER_STATE_DIR | 路径 | $XDG_DATA_HOME/Autonogrammer，否则 ~/.local/share/Autonogrammer | 全部应用状态根目录：会话目录、设置、provider 密钥存储 |
| AUTONOGRAMMER_PLUGINS_ROOT | 路径 | 仓库根旁的 plugins/ | 插件目录（四个 omp 插件所在） |
| AUTONOGRAMMER_SUBSTRATE_URL | URL | 未设置（不使用） | Substrate 服务器地址；仅允许 https 或环回地址上的 http |
| AUTONOGRAMMER_SUBSTRATE_TOKEN_ENV | 变量名 | SUBSTRATE_TOKEN_OMP | token 所在环境变量的名称；token 本身永不记录、不落盘 |
真实 Web 路径另有两个构建期变量：
| 变量 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| AUTONOGRAMMER_API_ORIGIN | URL | 无（发布前端包时需显式给出） | 前端连接的 API 源地址，如 http://127.0.0.1:5187 |
| AUTONOGRAMMER_API_ORIGIN_ALLOW_LOOPBACK | 开关 | 未设置 | 允许环回源；本地开发时置 1 |
门禁脚本自身的覆盖项：
| 变量 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| AUTONOGRAMMER_SKIP_SECRET_SCAN | 开关 | 未设置（执行扫描，失败即关） | 离线等场景可显式置 1 跳过密钥扫描 |
| AUTONOGRAMMER_TEST_SERVICES_NAME | 字符串 | gate-$$ | 本次门禁的测试容器名前缀；多会话共主机时避免互相删除 |
| AUTONOGRAMMER_TEST_PARALLEL_MODULES | 整数 | 2 | 同时运行的测试模块数上限（驱动 UI 线程的程序集需限流） |
| AUTONOGRAMMER_LIVE_OMP | 开关 | 未设置 | 置 1 才运行真实 omp 的选择性实测（trait Category=Live） |
| AUTONOGRAMMER_LIVE_PODMAN | 开关 | 未设置 | 置 1 才运行真实 podman 容器实测 |
项目布局速查（决定“该去哪改代码”）：apps/ 是三头（Autonogrammer.Native Avalonia 桌面、Autonogrammer.Web Blazor WebAssembly、Autonogrammer.Android Avalonia）；services/ 是 Autonogrammer.Api（ASP.NET Core API 与云端控制平面）与 Autonogrammer.AgentWorker（云端智能体 worker）；src/ 是 Contracts、Parser、各类 Harness.*（Acp、AgentLoop、Remote、Mcp、Providers、Workspace、Worktrees、Terminal 等）与 Presentation 等库；tests/ 为各项目测试套件与架构测试；scripts/ 含 CI/文档检查、Web 冒烟与 Vercel 构建脚本。
> Source: README.md

## 常用命令速查

```
# 单独环节（与门禁内部步骤一一对应）
dotnet restore Autonogrammer.Linux.slnf --locked-mode
dotnet build Autonogrammer.Linux.slnf -c Release --no-restore -warnaserror
dotnet test Autonogrammer.Linux.slnf -c Release --no-build
dotnet format Autonogrammer.Linux.slnf
bash scripts/ci/check-docs.sh
```
> Source: CONTRIBUTING.md
注意：dotnet test 需要测试服务先行启动（门禁自动处理；手动跑测试时可用 scripts/test-services.sh 自行拉起，并以 AUTONOGRAMMER_TEST_SERVICES_NAME 给当前运行分配独立容器名）。格式规则的唯一来源是 .editorconfig，CI 以 --verify-no-changes 校验，漂移即失败。需要更新锁文件时用 dotnet restore Autonogrammer.Linux.slnf --force-evaluate -p:RestoreLockedMode=false，不要手工编辑 packages.lock.json。
> Source: CONTRIBUTING.md

## Failure Modes, Edge Cases & Concurrency
- 私有插件子模块拉取失败：plugins/agent-substrate 无权限时 git submodule update 失败。bootstrap.sh 将此降级为警告（“warning: plugin submodules are not fully initialised…”)，门禁继续；运行时该插件向用户报告 Unavailable，而不是让整个应用不可用。设计意图：门禁不依赖插件内容即可运行，权限问题不应阻断 CI。
- SDK 版本不在白名单：bootstrap.sh 内置只有 10.0.402 的 SHA-512；若 global.json 升级了版本而脚本未同步，会直接报错退出。修复方式是按注释来源（channel 10.0 的 releases.json）补入新摘要。
- 密钥扫描失败即关：gitleaks 二进制无法下载或校验失败时门禁直接失败（离线亦然），除非显式设置 AUTONOGRAMMER_SKIP_SECRET_SCAN=1。这是有意的 fail-closed，避免“扫不了就当没问题”。
- 同机多门禁互相删容器：test-services.sh up 先做 down，若两会话共用同一机器与容器名，后启动者会删掉先启动者的测试容器，表现为测试集体“连接被拒绝”。对策：用 AUTONOGRAMMER_TEST_SERVICES_NAME 给每条运行隔离命名（门禁默认已按 PID 命名）。
- 门禁被强杀的残留：trap 在正常退出/失败路径回收容器；强杀可能来不及，残留容器以 autonogrammer-test-*-gate-<pid> 命名，可用 podman ps -a 查找清理。测试密码的导出文件同样在清理时删除。
- “桌面端在 Windows/macOS 也能跑构建”≠“验证过”：仓库自述从未在 Windows、macOS、Android 上构建运行，CI 也没有对应 runner。本地在非 Linux 上启动属未验证路径，遇到平台 API 差异属预期内风险。
- Demo 与真实 Web 的行为差异：Demo 的“审批通过、文件变更审查”只改内存状态，没有文件系统副作用；真实路径则会经 API 拉起真实 omp。排查问题先确认自己看的是哪种构建，不要拿 Demo 的结果推断真实链路。

## Performance / Operational notes 与 Extension Points
- 构建基线：全仓以 .NET 10 为目标框架（net10.0），包版本集中管理（Directory.Packages.props），global.json 禁止 SDK 前滚。依赖还原走 --locked-mode，锁文件与本地缓存不一致即失败，保证 CI 与本地依赖图一致。
- 测试并行上限默认 2：驱动 UI 线程的测试程序集在共享/繁忙主机上会被并行模块饿死，因此显式限流；本地机器空闲时可调大 AUTONOGRAMMER_TEST_PARALLEL_MODULES 加速。
- 证据不落盘到仓库：Web 冒烟的 JSON、日志、截图写到临时目录，门禁不写 tracked evidence，避免一次本地自检污染证据基线。
- 非 Linux 平台 CI 未覆盖：容器与 podman-compose 仅作提示（deploy/compose.yaml 需另行安装 podman 与 pipx install podman-compose==1.6.0，bootstrap 不会自动装容器工具）；Android 头仅在独立 CI job 做 restore + -warnaserror 构建，无设备/模拟器。
- 新增项目流程：在 src/、services/、apps/ 或 tests/ 下按对应 SDK/TFM 创建，切勿手改 Autonogrammer.Linux.slnf 的排除约定——Linux 过滤器排除 Android 头，需记得把新项目追加进去，并为其在 tests/Autonogrammer.ArchitectureTests/LayerMap.cs 补一行分层映射。细节见贡献指南。
- 选择性实测的开关：真实 omp 实测需 AUTONOGRAMMER_LIVE_OMP=1 且 trait 为 Category=Live，默认被门禁排除——这保证无 key、无引擎的机器上门禁仍可全绿。

## Tests
门禁内含 Autonogrammer.Linux.slnf 全部项目测试（排除 Category=Live）。README 记录的最终树结果可作量级参考：Presentation 约 2303、Native 2012（2 skipped）、AgentLoop 1221、Api.IntegrationTests 1027；另在一次性 podman 服务上跑过 Coordination 32 与 Sessions.Postgres 58。Web 冒烟脚本 scripts/web-smoke/run-smoke.sh 与 Demo 冒烟脚本负责浏览器层断言与 axe 检查（68 runs、0 violations）。完整口径见仓库的证据存档目录。

## Related Links
- 本地开发 runbook（完整门禁说明）
- Web Demo runbook
- 真实 Web 本地运行脚本说明
- 贡献指南（lock 文件、格式与提交规范）
- 安装指南（桌面安装包渠道说明）
- 部署与回滚 runbook
