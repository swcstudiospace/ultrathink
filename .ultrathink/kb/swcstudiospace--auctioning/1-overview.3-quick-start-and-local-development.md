# 快速开始与本地开发
auctioning.lol 本地开发：用 Docker Postgres、make api 后端运行器、Trunk 前端与 Next.js 营销站，在无验证器、无真实密钥的情况下跑通应用，并以 make check 作为提交前门禁。

## 目的与范围
本页只回答“在一台开发机上如何启动、验证与调试这个工作区”：前置工具、Makefile 目标、环境变量、本地端口与启动顺序、常见失败的定位方式。Rust 工作区有四个成员 crate 与两个 first-class 非工作区目录（marketing/、tools/seeder/），本地开发就是把其中与日常改动相关的部分组合起来。
本页有意不展开的内容：
- 部署到 Shuttle / Vercel / Solana mainnet 的上线流程、secrets 清单与发版检查表：见部署运行手册（docs/RUNBOOK.md），README 的 Deployment 一节亦指向该文件。
- Anchor 程序指令、PDA 派生与账户布局的完整说明，以及 HTTP 接口的请求/响应契约：属程序与后端 API 专题页。
- RP 经济模型（付费/免费 RP、FIFO lots、竞速窗口）的领域规则：属领域模型专题页；本页仅在“为何本地可离线运行”处引用其结论。

## 概述
本地环境的核心设计意图是分层可降级：纯逻辑测试不需要验证器、数据库甚至 Shuttle CLI 即可运行；需要数据库的集成测试在缺少 DATABASE_URL 时自行跳过；真实链上写入默认关闭（ON_CHAIN_ENABLED=false，见配置表）；APP_ENV=dev（默认）不强制要求 operator/ingest secrets 与 ALLOWED_ORIGINS，使本地心智负担最低。链条上每一层缺失时，开发者的可运行范围缩小一层，而不是整体失败。

```
flowchart TD
    subgraph sg_Local["本地开发机（Local Machine）"]
        Dev["开发者终端"]
        Make["Makefile 目标"]
        Pg[("Postgres 16<br/>docker compose")]
        Api["后端运行器<br/>auctioning-api-runner :8000"]
        App["Leptos CSR WASM<br/>trunk serve :3000"]
        Web["Next.js 营销站<br/>npm run dev"]
        Tests["cargo test<br/>纯逻辑测试（无验证器）"]
    end
    subgraph sg_Optional["可选外部依赖（Optional）"]
        Solana["Solana / Anchor<br/>localnet 或已部署程序"]
        ER["MagicBlock ER<br/>实时 tick"]
        Whop["Whop<br/>支付与会员 webhook"]
    end
    Dev --> Make
    Make -->|"db-up：等待 pg_isready"| Pg
    Make -->|"api：加载 .env 后 cargo run"| Api
    Api --> Pg
    Make -->|"app"| App
    Make -->|"web"| Web
    App -->|"HTTP JSON（AUCTIONING_API_BASE）"| Api
    Api -.->|"ON_CHAIN_ENABLED=true 时才走链上"| Solana
    Api -.->|"ER_WS 可选订阅"| ER
    Api -.->|"webhook 信用入账"| Whop
    Make --> Tests
```
图注：实线为本地默认路径，虚线为需额外配置才启用的外部依赖。后端永不持有用户私钥：它构建未签名交易由浏览器 Phantom 签名广播（见架构专题页），因此本地启动不需要任何钱包密钥。

## 前置工具
| 工具 | 是否必需 | 说明 |
|---|---|---|
| rustc / cargo | 必需 | stable 工具链（rust-toolchain.toml），所有 Rust crate 与测试的基线 |
| wasm32-unknown-unknown target | 前端需要 | Leptos CSR WASM 编译目标；可用 make wasm-check 仅做类型检查而不真正起服务 |
| Docker（compose v2） | 数据库需要 | make db-up 用 docker compose up -d postgres 拉起 Postgres 16 |
| Node / npm | 营销站需要 | marketing/ 的 npm install && npm run dev |
| Python 3 | seeder 需要 | tools/seeder/outbid_seed.py 种子导入（可 dry-run） |
| trunk | 前端需要 | make app 即在其子目录执行 trunk serve |
| anchor / solana / shuttle / sqlx-cli | 可选 | 源码明确标注这些工具“可能不存在”：缺失时纯逻辑测试仍覆盖程序与竞速引擎逻辑；仅程序构建（SBF）、Shuttle 部署式运行与 sqlx 数据库工具需要它们 |
这一“可选工具”设计很重要：它意味着新入职开发者只装 Rust 主工具链就能跑通第一组测试并读懂核心逻辑，把重型链上工具链推迟到真正改动 Anchor 程序时再装。

## 第一步：复制环境文件

```
cp .env.example .env
```
这一步的细节值得强调：.env.example 只包含环境变量名称（路径、开关、URL），真实值写入被 gitignore 的 .env 后由 make api 在启动时 source 加载。密钥对文件同理：AUTHORITY_KEYPAIR_PATH 是文件系统路径（默认 ./keys/auctioning-keypair.json），密钥字节永远不入库；须保持 ON_CHAIN_ENABLED=false 直至真实 program id 部署完成。
> Source: README.md

## 核心启动流程

```
sequenceDiagram
    participant Dev as 开发者
    participant Make as Makefile
    participant PG as Postgres (docker compose)
    participant API as auctioning-api-runner
    participant App as Leptos app (trunk)
    Dev->>Make: make db-up
    Make->>PG: docker compose up -d postgres
    Make->>Make: 循环等待 pg_isready
    PG-->>Dev: postgres ready at DATABASE_URL
    Dev->>Make: make api
    Make->>Make: source .env，注入 DATABASE_URL 默认值
    Make->>API: cargo run -p shuttle-auctioning --bin auctioning-api-runner
    API->>PG: 执行 migrations 并完成启动清扫
    App->>API: AUCTIONING_API_BASE 指向本地后端
    Dev->>Make: make check（提交前）
    Make-->>Dev: fmt 检查 + clippy + 三 crate 测试
```
启动顺序不能颠倒：先数据库就绪，再起后端（后端启动时跑迁移并播种内容窗口），最后前端通过 AUCTIONING_API_BASE 连到本地后端。若只改纯逻辑（竞速引擎、账本 FIFO、Whop HMAC），可跳过数据库整条链，直接以 cargo test 验证。

### Makefile 目标一览
make help 列出全部目标；make check 是 CI 门禁。其余目标按职责分组如下：
| 目标 | 作用 | 备注 |
|---|---|---|
| make help | 列出全部目标 | 默认目标 |
| make check | fmt-check + clippy + test | 与 CI 相同门禁，提交前必跑 |
| make fmt / make fmt-check | 格式化 / 仅校验格式 | cargo fmt --all，后者加 --check |
| make clippy | 工作区 lint | 排除 leptos-auctioning，-D warnings -A ambiguous_glob_reexports |
| make test | 三个原生 crate 的纯逻辑测试 | 显式 env -u DATABASE_URL，保证无库环境稳定通过 |
| make test-db | Postgres 集成与 HTTP 鉴权测试 | 需数据库（见下节） |
| make wasm-check | Leptos dApp 的 wasm32 类型检查 | 不起服务，适合快速/CI 校验 |
| make deny / make audit | cargo-deny 供应链检查 / RustSec+npm 审计 | 按需运行，不在 check 内 |
| make db-up / db-down / db-reset | Postgres 16 启停 | db-reset 会删卷，具破坏性 |
| make api | 后端运行器（非 Shuttle CLI 路径） | 监听 :8000，读取 .env |
| make app | Leptos dApp 开发服务器 | :3000 |
| make web / make web-build | 营销站 dev / 生产构建 | 后者用 npm ci 干净安装 |
| make seed | 以示例快照 dry-run 种子导入 | 默认不写库 |
| make program-build | anchor build | 需 anchor-cli 与 keys/ 下密钥对 |
| make program-test / program-sbf | 程序纯逻辑测试 / SBF+LiteSVM | 后者需 Agave 工具链，REQUIRE_SBF=1 |
| make clean | 清理构建产物 | 含前端 dist/ 与营销站输出 |
门禁的构成直接编码在 Makefile 中：check 依赖 fmt-check clippy test，执行顺序即仓库的质量基线。
> Source: Makefile
注意：工作区的第四个成员是 Leptos 前端（app/leptos-auctioning），不在 RUST_CRATES 内：它的门禁是 make wasm-check（类型检查）与 trunk serve，clippy 目标亦显式排除它；因此本页所称“三 crate”均指三个原生 crate。针对三 crate 的测试循环共享同一逻辑：RUST_CRATES := auctioning auctioning-magicblock shuttle-auctioning，test 目标逐 crate 在无 DATABASE_URL 环境下执行 cargo test --no-fail-fast。这样设计是为了让“默认测试套件永绿”成为可依赖的契约：数据库相关测试只有在显式提供 DATABASE_URL 时才参与，普通本地/CI 运行不会因为没装 Postgres 而红。
> Source: Makefile

## 使用示例

### 仅跑纯逻辑测试（最快路径）
不需要验证器、数据库与任何密钥即可验证程序 PDA 契约、竞速引擎与账本逻辑：

```
# Program tests (no validator needed for the pure-logic suites)
cargo test -p auctioning

# MagicBlock session client tests
cargo test -p auctioning-magicblock

# Backend tests (race engine + ledger + Whop HMAC). Postgres smoke:
#   DATABASE_URL=postgres://... cargo test -p shuttle-auctioning --test integration_rp
cargo test -p shuttle-auctioning
```
> Source: README.md
等价的聚合入口是 make check（含格式与 lint）与拆分后的 make test。若只关心某个 crate，按上例逐个运行即可：这也是 README 快速开始给出三条独立命令而非一条聚合命令的原因：定位失败 crate 更直接。

### 启动本地数据库

> **警告 — 先读这一段**：下面逐字引用的 Makefile `db-up` 目标用 `until pg_isready` 轮询等待 Postgres 就绪。这段轮询**没有超时上限**：轮询本身优于固定 sleep（避免容器未接受连接时迁移抢跑），但容器若始终无法就绪，`make db-up` 会无限挂起。长时间无输出时不要继续等轮询：中断后先检查 `docker compose ps` 与容器日志。**Timeout warning:** the `until` loop quoted below is unbounded and has no timeout — if Postgres never becomes ready, `make db-up` hangs forever; interrupt it and inspect `docker compose ps` and the container logs instead of waiting indefinitely.

```
db-up: ## Start local Postgres 16 (docker compose)
	docker compose up -d postgres
	@until docker compose exec -T postgres pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done
	@echo "postgres ready at $(DATABASE_URL)"
```
> Source: Makefile

**Timeout warning:** the quoted `until` loop is unbounded and has no timeout. If Postgres never becomes ready, `make db-up` can hang forever; interrupt it and inspect `docker compose ps` and the container logs instead of waiting indefinitely.

连接串由 Makefile 默认值提供：postgres://postgres:postgres@127.0.0.1:5432/auctioning。db-up 轮询 pg_isready 而不是固定 sleep，避免“容器起了但还没接受连接”时后端迁移抢跑；但如上文警告，这段轮询没有超时上限，容器若始终无法就绪，make db-up 会一直挂起，首次运行长时间无输出时先检查容器本身（docker compose ps 与容器日志），不要继续等轮询。需要全新数据时用 make db-reset（docker compose down -v 后重新 db-up）：注意该目标会删除数据卷。

### 启动后端（:8000，无 Shuttle CLI）

```
api: ## Run the backend without Shuttle on :8000 (reads .env)
	set -a && source .env && set +a && export DATABASE_URL=$${DATABASE_URL:-$(DATABASE_URL)} && \
	RUST_LOG=$${RUST_LOG:-info,sqlx=warn} cargo run -p shuttle-auctioning --bin auctioning-api-runner
```
> Source: Makefile
这是本地真正的路径分叉点：源码运行手册指出也可 shuttle run 在本地以同一 URL 运行服务，但日常开发推荐 Makefile 提供的 cargo 运行器路径，因为它不依赖 Shuttle CLI 安装，且把 .env 加载与 DATABASE_URL 默认值收敛在一处。日志默认级别 info,sqlx=warn，排查 SQL 噪声时可覆盖 RUST_LOG。

### 启动前端与营销站

```
# Leptos app dev server
cd app/leptos-auctioning && trunk serve

# Marketing site
cd marketing && npm install && npm run dev

# Seed the catalog from an outbid.lol snapshot (dry-run)
./tools/seeder/outbid_seed.py --snapshot tools/seeder/seed.sample.json
```
> Source: README.md
对应 Makefile 入口分别为 make app（:3000）与 make web；make seed 即上例第三条的 Python 等价写法。Leptos 为 CSR WASM，API 基址来自构建期环境变量 AUCTIONING_API_BASE（缺省时指向 Shuttle 生产 URL），本地联调时须将其指向本地后端（:8000），否则前端会绕过你刚启动的后端直接请求生产环境。仅需校验前端能编译时，用 make wasm-check 代替起服务：
> Source: Makefile

### 数据库集成测试
数据库就绪后，make test-db 依次运行三组需要真实 Postgres 的测试。它们与默认 make test 的区别在于显式注入 DATABASE_URL：

```
test-db: ## Postgres smoke + integration tests (needs DATABASE_URL, see db-up)
	DATABASE_URL=$(DATABASE_URL) cargo test -p shuttle-auctioning --test integration_rp --no-fail-fast
	DATABASE_URL=$(DATABASE_URL) cargo test -p shuttle-auctioning --test http_auth --no-fail-fast
	DATABASE_URL=$(DATABASE_URL) cargo test -p shuttle-auctioning --features sqlx-test --test smoke_db --no-fail-fast
```
> Source: Makefile
其中 integration_rp 覆盖双源 RP（付费/免费）、FIFO lots 与目录的端到端行为，缺 DATABASE_URL 时自跳过；http_auth 做路由级鉴权验证；smoke_db 为 Postgres 冒烟测试，需 --features sqlx-test 特性开关。这套命名（自跳过 vs 显式目标）保证了 CI 默认环境与有库环境行为可预测。

### Anchor 程序：本地构建与测试
根目录 Anchor.toml 将 provider 集群设为 localnet，且三个网络（localnet/devnet/mainnet）当前 program id 相同，皆为已声明的程序地址；测试脚本为 cargo test -p auctioning。但本地日常开发的默认建议仍是 make program-test（纯逻辑 + PDA 契约测试，无需验证器），只有真正改动程序代码时才升级到构建/SBF 路径：
> Source: Anchor.toml

```
program-build: ## anchor build (needs anchor-cli + keys/auctioning-keypair.json)
	mkdir -p programs/auctioning/target/deploy
	cp keys/auctioning-keypair.json programs/auctioning/target/deploy/auctioning-keypair.json
	cd programs/auctioning && anchor build
```
> Source: Makefile
密钥对默认位于 gitignore 的 keys/ 目录，相对路径 ./keys/auctioning-keypair.json；program-build 仅在构建时把它拷入 target/deploy，而 program-sbf 在跑完 LiteSVM 测试后会把该副本删除：这种“用时拷贝、用完即删”的处理避免密钥长期驻留在构建目录。这也正是 .env.example 注释强调不要提交密钥对字节的原因。

## 配置选项
| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| DATABASE_URL | string（URL） | postgres://postgres:postgres@127.0.0.1:5432/auctioning | Makefile 兜底值；make api 中 :- 展开保证 .env 未设时仍可用 |
| RUST_LOG | string | info,sqlx=warn | 后端日志级别，make api 注入 |
| APP_ENV | enum | dev | prod/staging 时强制要求 operator/ingest secrets 与 ALLOWED_ORIGINS；dev 不强制 |
| ON_CHAIN_ENABLED | bool | false（建议） | 真实 program id 部署前必须保持关闭 |
| AUTHORITY_KEYPAIR_PATH | path | ./keys/auctioning-keypair.json | 部署权威密钥路径，gitignore，不入库 |
| AUCTIONING_API_BASE | URL | Shuttle 生产 URL | Leptos 构建期变量；本地联调须指向 :8000 |
| ALLOWED_ORIGINS | list | 无（APP_ENV=prod/staging 必填） | CORS 允许来源 |
| OPERATOR_TOKEN / INGEST_SECRET | secret | 无（APP_ENV=prod/staging 必填） | operator / 机器路由的请求头凭据 |
| ER_WS | URL | 无 | MagicBlock ER tick 订阅端点，设置后才启用订阅 |
| PROGRAM_ID、Whop、RPC 等 | 见 .env.example | 无 | 后端从 SecretStore 读取的其余变量名清单 |
> Source: README.md

- Wallet writes need a session: `GET /v1/auth/nonce` → Phantom `signMessage` →
  `POST /v1/auth/verify` → `Authorization: Bearer …`. See `docs/RUNBOOK.md`.
- Operator routes take `X-Auctioning-Operator: $OPERATOR_TOKEN`; machine
  routes take `X-Auctioning-Ingest: $INGEST_SECRET`.
- `APP_ENV=prod|staging` makes those secrets and `ALLOWED_ORIGINS` mandatory
  at boot. `APP_ENV=dev` (default) keeps local development frictionless.
> Source: README.md
配置设计要点：.env.example 只列名称，真实值分两路：本地走 .env 文件（make api 加载），Shuttle 部署走 Secrets.toml（模板为 Secrets.toml.example，真实文件 gitignore）。APP_ENV 的分级强制是刻意取舍：本地开发零摩擦，生产启动时缺密钥直接失败而非带病运行。

## 本地启动的控制流（后端侧）
后端进程被拉起后，启动序列是固定的：跑完全部 SQL migrations（0001-0009：目录、FIFO lots、竞速窗口、tick 摄入、operator events 等）、播种内容、到期 lots 清理（expire_due_lots）、免费 RP 缓存对账（reconcile_free_rp_cache）、确保默认竞速窗口存在，最后拉起竞速 worker。理解此顺序有助于解释本地首次启动时为何能直接看到窗口数据、以及“为何改了迁移文件后旧库要 db-reset”。此为后端专题页细述的启动语义，本页仅定位其在本地流程中的位置。

```
flowchart TD
    Start(["make api 启动后端运行器"]) --> Mig["执行 SQL migrations 0001-0009"]
    Mig --> Seed["播种内容与默认竞速窗口"]
    Seed --> Sweep["expire_due_lots + reconcile_free_rp_cache"]
    Sweep --> Worker["拉起 race worker（15s 扫描循环）"]
    Worker --> Ready["监听 :8000（CORS / 超时 / 限流 / request-id 已挂载）"]
    Ready --> Serve["前端 trunk serve 经 AUCTIONING_API_BASE 调用"]
```

## 失败模式、边界与并发
- 缺少可选工具（anchor/solana/shuttle/trunk 不存在）：纯逻辑测试仍然可用，这是刻意的分层设计：不要把“未装 trunk”误判为代码错误，前端起不来时先查工具链安装状态。
- 未复制 .env：make api 在无 .env 时 source 会失败或后续变量缺失；标准动作是先 cp .env.example .env（本页第一步）。
- ON_CHAIN_ENABLED 误开：真实 program 未部署时打开会导致链上调用失败；保持 false 直至部署完成。生产环境则相反，APP_ENV=prod|staging 会强制 secret 与 ALLOWED_ORIGINS 齐全，缺一启动即失败。
- 前端连错环境：AUCTIONING_API_BASE 默认指向生产 Shuttle URL，本地起前端前不改它会出现“本地后端无请求日志”的假象。
- 数据库竞态：make api 若在 Postgres 未就绪时启动，迁移连接会失败：这正是 db-up 轮询 pg_isready 的目的。改动迁移后旧数据卷需 make db-reset。
- 密钥对误提交：keys/*.json 与 .env、Secrets.toml 均在 .gitignore；program-build 的拷贝只发生在构建时刻，program-sbf 结束后删除 target/deploy 内的副本。
- 测试环境隔离：make test 用 env -u DATABASE_URL 运行；若本机 shell 导出了 DATABASE_URL，直接跑 cargo test 可能触发本应跳过的数据库测试：优先用 Makefile 入口。

## 性能与运维说明
- make check 是 CI 同款门禁（fmt-check + clippy -D warnings + 三 crate 测试），应作为提交前固定动作；只想快速验证前端可编译时用 make wasm-check，比起 trunk serve 便宜得多。
- 默认测试循环带 --no-fail-fast，单 crate 失败不会掩盖其余 crate 的结果，适合一次性看全貌。
- 本地后端每次启动都跑迁移与启动清扫，冷启动有固定成本；频繁改迁移/SQL 时优先考虑独立的 test-db 验证而反复重启服务。竞速 worker 以 15 秒超时扫描节奏运行（后端专题页详述），本地调 narrative/race 逻辑时注意其时序。
- 可选订阅：设置 ER_WS 后后端才会订阅 MagicBlock ER tick；不设时本地竞速仍可由 allocations 派生，但无实时 tick 摄入。ERROR 级信号是缺 Secrets.toml 时 tick 订阅未启用（运行手册有说明），联调 tick 时先核对该项。

## 扩展点
- 新增本地目标：在 Makefile 对应分组下加 target（带 ## 注释即可被 make help 发现），保持 check 门禁只增不减。
- 新增环境变量：先在 .env.example 登记名称（不登记值），后端经 AppConfig 从 SecretStore 读取；生产必填项通过 APP_ENV 分级校验实现，而不是本地硬性要求。
- 接入真实链路：部署真实 program id 后，将 ON_CHAIN_ENABLED 置为 true，并按运行手册完成 anchor deploy；此前链上代码路径保持可编译、可测试但不执行。
- 前端目标切换：通过 AUCTIONING_API_BASE 在本地、预发、生产之间切换，无需改源码。

## 示例小结
一次典型的完整本地会话：

```
cp .env.example .env        # 第一次才需执行
make db-up                  # Postgres 16 就绪后会打印 DATABASE_URL
make api                    # 终端一：后端 :8000（source .env 后 cargo run）
make app                    # 终端二：Leptos dev server :3000
make check                  # 提交前：fmt + clippy + 三 crate 纯逻辑测试
make test-db                # 需要库验证时：集成 + 鉴权 + 冒烟测试
```
命令顺序对应本文流程图：先环境、再数据库、再后端、再前端，最后门禁。若仅修改竞速引擎或账本逻辑，make check 即可覆盖，前端与数据库整条链都可省略。

## 相关链接
- 项目文件地图（AUCTIONING.md） - 工作区构成与文件职责导览
- 根 Makefile - make help / make check 目标定义
- 根 Anchor.toml - program id 与 localnet provider 配置
- 部署运行手册 - Shuttle/Vercel 部署、secrets 与发版清单（本页范围外）
- README 快速开始 - 原始三条测试命令与环境文件说明
