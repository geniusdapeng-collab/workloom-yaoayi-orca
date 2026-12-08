# 姚阿姨系统完整视频运行时

姚阿姨系统主要通过 Codex 的 CLI 和 MCP 调用，根控制台保留自己的身份、内容状态和 GEO 数据。完整视频引擎来自仓库内的 `engines/video-edit`，默认 headless，只启动独立的本机 PostgreSQL、原生后端和工具进程。完整工作台源码一并保留，未来需要时可显式启用。源码固定版本和逐文件字节清单分别见 `upstreams/workloom-video-edit.pin.json`、`upstreams/workloom-video-edit.snapshot.json`。

## 安装与启动

从 GitHub 首次接入 Codex 或其他本机 Agent，先按[视频快速接入指南](CODEX-VIDEO-QUICKSTART.md)配置并运行预检。仅使用无界面的核心运行时，可以独立完成固定依赖、行业合约和私有工作区的准备：

```sh
node scripts/video-setup.mjs --core-only --install --postgres-root /absolute/postgresql-17-prefix
```

此入口在安装后返回 doctor 结果，无需启动 Web 工作台或安装可选媒体工位，也不会请求模型供应商。使用工作台或某项后期能力时，按对应路径完成构建或工具准备。

要求 Node.js 24 或以上。内置引擎有自己的完整 workspace 和锁文件；安装、构建使用它的 `packageManager` 精确版本，根仓的包管理器版本不代替该版本。`PENGMANAGER_PNPM_BIN` 可以指定相应 pnpm 可执行文件或 JavaScript 入口，运行时会先核对版本。

固定 UI 包从生产者的[官方公开 release](https://github.com/geniusdapeng-collab/workloom-im/releases/tag/ui-v0.1.19)下载，无需额外发布凭据。下载器核对固定 release、制品身份、大小、SHA-256 和 SRI，再预热本实例自己的私有依赖 store，按原始锁文件离线安装。历史 canonical 锁身份和原包字节不变；临时下载传输不会改写包版本、锁文件或 CAFS 身份。发布凭据不传给 pnpm、构建、工具或视频后端；安装期间只在内存中处理原包，不写入或上传仓库。显式 legacy CNB 下载接口仅用于兼容和边界回归，不是当前默认安装路径。

首次安装使用包含 pgvector 的 PostgreSQL 17 工具目录，目录中应有 `bin`、`lib` 和 `share`。工具被复制到姚阿姨系统私有数据目录；数据库数据不从其他项目导入。

```sh
node scripts/video-setup.mjs --postgres-root /absolute/postgresql-17-prefix --install
node scripts/video-doctor.mjs
node scripts/video-start.mjs
```

`--data-dir /absolute/private-directory` 可以选择新的私有数据目录。该目录必须在源码仓库以外，且只能由当前用户访问；安装不会接管现有的其他数据库端口。`video-setup` 默认安装本地媒体工具，模型及浏览器依赖通过固定版本配方获取，实际可用情况写入该私有目录的工具安装回执。

直接启动视频命令会保持前台监督，按 Ctrl-C 停止其自有后端、工具和数据库。CLI 和 MCP 管理同一运行时；同一数据目录的锁会拒绝第二个监督进程。默认 headless 模式不要求构建 Web、不占用 Web 端口，也不把工作台交互作为能力调用前置条件。

默认本机端口如下，可通过 `PENGMANAGER_VIDEO_*_PORT` 环境变量逐个修改，且各端口必须不同：

| 服务 | 默认端口 |
| --- | ---: |
| 视频 PostgreSQL | 16432 |
| 原生视频后端 | 18797 |
| 完整视频工作台（可选） | 14318 |
| Compositor | 19773 |
| 调色 / BGM / 字幕 / 后期 | 19774 / 19775 / 19776 / 19777 |
| 语音桥 / MLX 语音引擎 / CPU LoomMate | 19778 / 19779 / 19780 |

程序接口可用 `createVideoRuntime({serveWorkbench: true})`，或在启动进程前设置 `PENGMANAGER_VIDEO_WORKBENCH=1` 显式启用未来工作台。启用前用 `video-setup --build` 构建 Web；入口为 `http://127.0.0.1:14318/ai-video/assets`。后端和可选工作台均绑定 loopback。原生 API 会话通过本机专用启动密钥取得；网页使用同源会话、HttpOnly Cookie 和 CSRF 校验进入，启动密钥不会放进 HTML。

## 数据、凭据与装配

macOS 默认私有目录为 `~/Library/Application Support/YaoAyiORCA/video-runtime`。其中包括数据库、工作档案、媒体、工具安装、日志和凭据状态。Linux 使用 XDG 数据目录，Windows 使用本机应用数据目录。不要把这个目录提交到 Git。

数据库实例与凭据绑定，现有实例缺少原凭据、实例身份变化或端口被其他服务占用时，运行时会拒绝启动。不会为已有数据库静默生成替代凭据。已有姚阿姨系统 JSON/GEO 数据继续使用根控制台原有存储。

初始化只写入正式租户、主理人身份、原生行业包、岗位、围栏和技能元数据。它不导入上游演示任务、审批、渲染结果、经营指标或旧数据库。已有档案通过原生冲突处理保留，装配版本和策略变化会触发幂等升级。

完整装配显式启用两个内置模式：

- `WORKLOOM_PRESERVE_SHADOWED_ROLES=1` 保留 97 个原兼容岗位键，并把 4 个同名岗位各自保留为 `bundle--preset` 别名，共 101 个独立岗位。别名保留原岗位正文、工具、技能、风险和重试声明，来源可追溯。
- `WORKLOOM_DECLARED_SKILLS_REQUIRED=1` 要求岗位引用的技能有当前安装版本和非空正文，规划执行使用实际已安装技能内容；缺失或版本不符时拒绝继续。

当前原生初始化安装 109 个包内技能和 12 个官方技能。完整目录另列出 3 个可选 registry 技能，其代码随仓分发，依赖、签名和安装状态单独显示。以当前构建生成的目录和初始化回执为准；工具声明与能力目录只记录源码，运行依赖与实际产出分别核验。

## 模型设置与审批

模型供应商配置从当前进程环境取得。原生向导保存模型设置时会真实试调，但完整视频运行时把 `WORKLOOM_ENV_PERSIST_MODE` 固定为 `process-only`：配置仅在当前后端进程生效，不写 `.env`。重启后必须重新提供模型配置，且历史试调事件不能替代当前进程的成功试调证明。

文本生成与评审统一解析到 `deepseek-flash`（当前版本 `DeepSeek-V4.1-Flash-1017`，1,048,576-token 上下文、393,216-token 最大输出）。每个请求用仓内固定的官方 tokenizer 计算完整输入，再申请模型与上下文允许的最大输出；不得继续使用固定 8K/16K 或字符阈值。预生产与评审场景默认启用 `high` 思考，严格字段变换默认关闭思考，部署级 `LLM_THINKING_TYPE` 只作经审查的全局回滚开关。空 `content`、`finish_reason=length`、错误模型身份、缺失 usage、JSON 结构非法或跨供应商降级都按失败关闭。

原生“启用真实模式”仍检查当前经营主体、岗位、围栏、技能、装配与模型证明；已有 `dataMode=real` 字段本身不会通过该门槛。模型凭据不进入源码、浏览器 HTML 或完整日志；原生事件只保留原有脱敏掩码。

运行时固定 `WORKLOOM_RENDER_AUTO=0`，生成提交保留脚本审批、预算、资格签发、一次性消费与当前来源/字节校验。后台自动巡检、启动时线程自动恢复、档案自动恢复及云同步默认关闭。需要恢复已有任务时，通过原生任务/档案入口检查持久状态和未决供应商结果，再执行原生恢复流程。

虚构营销短片若只需展示商品名称、型号和已授权实物外观，可在原生 `video.studio.start` 请求中同时指定 `metadata.dataMining.claimScope: "product-identity-only"`、`metadata.dataMining.name`、`metadata.dataMining.model` 和 `metadata.brief.productionRequirements.visualMode: "verified_product_appearance"`，并用 `metadata.products[].referenceManifest.reference_images[].assetId` 选择已登记的商品原图。名称须含精确型号，已选图片及该型号须可在实际来源页核对。仍需通过原文语义审核、G1、商品原图绑定和逐镜事实审核。片中禁止价格、规格性能、卖点、口碑、竞品对比、真实赛事结果或背书。普通营销继续按完整事实范围运行。

已有营销项目变更此范围时，先核对原尝试终态和外部账本。使用带原 `projectId` 的 `video.studio.start` 提交明确的修订请求，原始意图和其他元数据继续携带，旧尝试保留。`video.studio.resume` 校验原合同，适合输入未变的恢复。

视频约束编译、逐镜修复、候选评价与灰度配置见[创作架构与操作边界](VIDEO-CREATIVE-ARCHITECTURE.md)。灰度与费用参数来自受控的进程启动配置，工具装配不能覆盖。

渲染查询、本地素材入库和成本入账分别留痕。供应商的查询限流、网络异常、未配置或缺少有效产物地址时，回填保留原任务 ID，显示 `poll_pending`；`RENDER_JOB_TIMEOUT_H` 只提示超龄待对账。取得成功回执后记录 `render.complete`；下载失败时，可通过再次轮询使用同一回执补做入库，成功才记录 `render.ingest` 和素材 ID。远端下载只连接核验后的公网地址，不跟随重定向。素材时长由实际视频探测，供应商回报的单位另存。回执地址若已失效，先向原供应商核对该任务，不能把入库失败当作重渲授权。已记录的金额可以用原时间补写流水，真实费用无法核实时仍保留未知状态；模拟结果始终单独标记。

受资格签发保护的远端视频请求只发送已审核的镜头、时长和供应商请求体，拒绝把图像模型、任意附加字段或帧数覆盖当成视频资格。实际派发前，服务在 PostgreSQL 同一工作区内重新核对费用上限和套餐秒数并记录预留。接受或计费未核实的请求继续占用相应额度；已知接受的原任务只能补写本地回执。固定影片工位也先保存已知的视频任务 ID；上一作业仍有未核实派发时，新作业不能再次派发生成请求，已在手的素材仍可做本地处理。

## 媒体工具与授权状态

工具监督进程只启动和停止自己的进程组；不会复用或终止其他 Edit 安装的服务。安装成功与当前服务健康分别展示，过去的健康状态不代替当前探测。工具启动失败、端口冲突、模型文件缺失或哈希变化会显示明确原因。

Compositor 集成使用仓内固定的 headless kit、MIT 许可和来源记录，属于兼容的 headless 作图/渲染路径。它不表示本机已构建或安装不兼容宿主系统版本的官方桌面 App。

TalkCraft/Remotion 保留完整安装、卡片和非商业评估入口。商业执行要求真实存在的 `LICENSE-GRANT.md`，没有该授权时商业状态保持未就绪。原生视频生成、口播剪辑、语音和白板入口分别保留自己的依赖与授权门槛，不把一次依赖烟测表述为商业内容授权。

## 检查与升级

启动和安装前先核对内置源码清单及其 pin 摘要，再检查依赖和构建。清单包含完整固定上游文件、显式目标适配和目标新增文件，逐文件核对 SHA-256；这是 B 级字节证据，不表示逐行语义审计。

上游升级应重新生成逐文件清单与适配理由，保留姚阿姨系统覆盖层，然后重新安装必要依赖、构建工作台、执行回归与独立运行验收。源码清单未封存、文件字节不符、依赖指向其他安装、必要的原生依赖构建缺失或私有目录权限不符时，诊断会显示失败原因；Web 构建只在显式启用工作台时要求。

仓库测试覆盖私有目录、凭据、锁、取消、进程失败、当前健康、同源会话、路径限制与快照篡改等边界。实际本机模型/媒体产出和源码不可读条件下的完整启停验收使用单独的脱敏回执；测试夹具的协议响应不作为真实供应商或真实经营证明。备份/恢复 UI 属于后续运营增强，当前私有数据库和原生档案持久化照常保留。
