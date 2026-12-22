# Round-02 对外承诺投影（claims · 补全版）

> 版本：round-02（2026-12-21 生成）。来源仅限用户可见文本：`README.md` 与 `web/src/**` 中用户可见字符串（内部文档 `docs/`、`AGENTS.md`、代码注释不作为来源）。
> 与 round-01 的关系：`_tpir/round-01/bundle/claims.md` 是冻结证据，**保持原样不改**；本文件是 round-02 重新生成的完整投影：
> - **CL-01..CL-26**：继承 round-01 条目并按 B-01 / R2 后的当前实现与文案更新（`POST /api/agent/next` 正门、`autoDeepRead` 默认关、21 张业务表、备份含 `paperflow.sqlite` 快照等）；
> - **CL-27..CL-59**：补全条目，逐条覆盖 R1-C-17（F-31：追踪器/事件台账/成本限额）、R1-C-18（F-32：AI 配置/导入/调试/脚本）、R1-C-19（F-33：UI 行为断言）指出的全部漏提承诺；
> - 每条给出可判定谓词（可被独立断言判 FAIL）；「已知限制」类文字不要求零缺陷，但实现不得比声明更差。

## A. Round-01 继承条目（按当前实现/文案更新）

| claim_id | 承诺原文（节选） | 定位 | 可判定谓词 | 现状核对（round-02） |
|---|---|---|---|---|
| CL-01 | 要求 Node ≥ 22.5（内置 `node:sqlite`，启动脚本已带 `--no-warnings`） | `README.md:16`、`package.json` | `engines.node` 要求 ≥22.5 且 `scripts.start` 带 `--no-warnings`（或 README 与脚本一致） | 一致（B-01 F-30 / p-g5） |
| CL-02 | `npm start` 启动 `http://127.0.0.1:3000`（端口占用时自动递增） | `README.md:13` | 默认端口 3000；`EADDRINUSE` 时递增重试并最终可用 | 一致（`server/index.mjs` `start(port, tries)`） |
| CL-03 | `/run/:id` 工作流：3 阶段 × 18 节点，SSE 实时状态；重试/取消/跳过可用 | `README.md:25` | 节点数=18；取消后的运行不得继续执行；重试/跳过不得与在途执行双跑 | 一致（B-01 F-03/F-15 / p-engine-*） |
| CL-04 | `/graph` 关系图谱：语义 / 模型判定相关 / 引用 / 共享标签 / 同期交卷 五类边；默认隐藏孤立节点（可切换）；滚轮缩放 | `README.md:27` | API 与前端 kinds 均含五类（含 burst）；默认隐藏孤立节点可切换；滚轮缩放存在；默认 `topk=4` 抽样时响应含 `edgesTotal` 且 UI 标题注明全量条数 | 一致（B-01 F-23；R2-3/R2-4 探针 `p-r2-graph-browser`） |
| CL-05 | `/exports` 导出中心：单篇 MD / JSON / HTML / DOCX / PPTX；批量 BibTeX / CSV / JSON；全库备份 zip | `README.md:28` | 路由与导出函数存在，输出可解析且内容正确 | 一致（B-01 F-05/F-06/F-07/F-20） |
| CL-06 | 多 Provider、多协议：`openai`、`anthropic`、`gemini` | `README.md:33` | `PROTOCOLS` 含三种协议且请求形状区分 | 一致 |
| CL-07 | 自动高低档调度：11 个板块节点走高档链（高→中→低降级），映射/评审/关系节点走低档链（低→中→高）；按上下文窗口重编译 | `README.md:35` | 节点→档位路由符合描述；每模型按窗口编译；链顺序与文案一致 | 一致（B-01 F-08 / p-g3） |
| CL-08 | 无模型 → Agent 接管：每个 LLM 节点生成自包含任务包，运行进入 `waiting_agent` 并释放并发槽 | `README.md:41`、`Dashboard.jsx:53`、`Settings.jsx:206` | 进入 waiting_agent 时释放并发名额，提交后恢复；任务包自包含 | 一致 |
| CL-09 | Agent 三桥接：UI（运行页/设置页粘贴）、CLI（`agent-bridge.mjs next/submit`，指令落盘 `PAPERFLOW_TMP/paperflow/tasks/<id>.md`）、HTTP（`POST /api/agent/next`，GET 兼容保留；`POST /api/agent/tasks/:id/submit`）；submit 与模型输出走相同校验 | `README.md:44-48`、`Settings.jsx:206` | 脚本与路由存在；submit 执行与模型输出同一校验；UI 面板可提交；`POST /api/agent/next` 正门 200 且写 `claimed_by`，GET 仍兼容 | 一致（B-01 G7 S-5 / p-g7） |
| CL-10 | 链接导入：`arxiv.org/abs/*`、arXiv PDF、DOI、OpenAlex 链接（自动抓元数据 + PDF + TeX 源码包，无需代理）；重复导入识别为已存在 | `README.md:52`、`ImportModal.jsx:21-22` | 四类链接均可解析；不依赖代理；内网/回环/重定向到私网被拒（4xx）；重复导入返回 `existing:true` | 一致（B-01 F-04/F-12/F-28） |
| CL-11 | TeX 源码：zip / tar.gz / 单 `.tex`；主文件只认 `.tex` 且 `\documentclass` 在非注释行；源码首行含 `arXiv:xxxx.xxxxx` 自动识别号；库里已有同一篇则挂源码不重复建档；没有则联网补全元数据（离线退回仅解析源码） | `README.md:54` | 上述分支均实现；已有同 arXiv 号不重复建档 | 一致（B-01 G4） |
| CL-12 | 全量回填是幂等的：已入库的候选走快速去重，重复点击不会产生重复记录 | `README.md:60` | 重复调用回填对同一候选不插入重复行 | 一致 |
| CL-13 | 断点续跑：服务重启自动恢复未完成运行（已完成节点不重跑，文档从缓存加载）；等待 Agent 的节点从头重跑，旧的待处理任务作废并重新生成 | `README.md:72` | 启动调用恢复逻辑；waiting_agent 重置且旧任务失效 | 一致（待 R2-7 离线探针复核，见 `verification/r2-offline.json`） |
| CL-14 | 多 Agent 并行领取：`POST /api/agent/next`（GET 兼容保留）带租约的原子领取——写 `claimed_at`，20 分钟内其他 Agent 不拿到同一任务；掉线租约到期后自动重新发放；多 Agent 安全 | `README.md:74` | 租约=20 分钟；领取原子；到期重发；submit 校验领取者（非领取者 409） | 一致（B-01 F-13 / p-g3） |
| CL-15 | `tracker.schedule.autoDeepRead`（默认关；设为 `true` 才自动入队）开启后把已确认追踪论文按并发 2 排入精读队列；`deepReadScope` 默认 `hub`，`all` 才轮到机构署名论文 | `README.md:76`、`Tracker.jsx:373,407,414-415` | 默认值与队列筛选逻辑符合；`autoDeepRead !== true` 时 `pumpDeepRead` 不入队；`hub` 含集合仓库条目与 `event-materials`，`all` 追加机构署名论文 | 一致（B-01 F-22 / p-g5 / p-misc；R2-1 并发默认 2） |
| CL-16 | 每日 `09:00` 定时增量扫描（回看 21 天）；首次「全量回填历史」；三级分诊 `confirmed / rejected / needs_review` 且理由可审计 | `README.md:87` | 调度默认值、回看窗口、分诊取值符合；每日扫描不被 `backfilled` 闸住 | 一致（B-01 F-24） |
| CL-17 | `tracker.githubToken` Token 只发往 `api.github.com`，界面只回显 `******` | `README.md:100`、`Tracker.jsx:440-441` | Authorization 头只出现在 `api.github.com` 请求；界面不回显真实 Token，占位符回传不覆盖 | 一致（待 R2-7 离线探针复核，见 `verification/r2-offline.json`） |
| CL-18 | 集合仓库条目与论文 1:1 建档（`papers.import_type='hub'`，集合 `tracker-ai` / `ai-breakthrough`），重扫幂等、不覆盖手改状态 | `README.md:102` | 重扫后手改状态保留、不重复建档 | 一致 |
| CL-19 | 启动时写入 13 个已核查事件（表 `tracker_events`） | `README.md:108` | 启动 seed 写入 13 条且幂等 | 一致 |
| CL-20 | 每日扫描里超过 48 小时没复核的事件自动排队复核任务（`eventAutoVerify` 默认开；`eventVerifyAgeH` / `eventVerifyLimit` 可调）；提交后写回；页面超 48 小时未复核「复核于 …」标黄 | `README.md:116`、`Tracker.jsx:155` | 超 48h 触发且去重；提交写回；UI 标黄条件与 48h 一致 | 一致（待 R2-7 离线探针复核，见 `verification/r2-offline.json`） |
| CL-21 | 外部 Agent 并行精读：`PAPERFLOW_PAPERS=<id,…> node scripts/agent-bridge.mjs next` 只领取指定论文任务（`POST /api/agent/next?papers=…`，GET 兼容保留），多 Agent 各管一篇互不干扰 | `README.md:120` | `papers` 过滤生效且不干扰其他任务 | 一致 |
| CL-22 | 导出：单篇 Markdown（`---` 分页）、JSON（完整 reading）、HTML（独立网页）、DOCX、PPTX（板块→页）；批量 BibTeX / CSV / JSON；全库备份 zip（`manifest.json` + `paperflow.sqlite` 一致快照 + 全部业务表 JSON + PDF/TeX 附件 + `RESTORE.md` / `restore.mjs`；凭据脱敏，独立进程打包） | `README.md:124`、`Settings.jsx:217` | 各导出内容正确；备份含 21 张业务表与 `paperflow.sqlite` 且凭据脱敏；解压到新 data 重启可恢复；HTML 独立可用无脚本 | 一致（B-01 F-02/F-14/F-19/F-06） |
| CL-23 | `db.mjs` 为 SQLite 唯一事实源（21 张业务表 + FTS5）；前端 React 18 + React Flow + d3-force + marked + pdf.js | `README.md:141,150` | 实际表数量/依赖与描述一致；图谱页与 d3-force 按路由懒加载仍为同一依赖集合 | 一致（B-01 F-36；R2-4） |
| CL-24 | 设置页模型说明：「全链失败则生成 Agent 任务」 | `Settings.jsx:43` | 非直连运行在模型链（含全链）失败时生成 pending Agent 任务并进入 waiting_agent（或修正文案） | 一致（B-01 F-09 / p-engine-fail） |
| CL-25 | 设置页备份说明：备份含 `paperflow.sqlite` 快照（凭据已清空）、全部业务表 JSON（凭据已脱敏）、PDF/TeX、`RESTORE.md` 与 `restore.mjs`；批量导出「最多 2000 篇」（不按筛选） | `Settings.jsx:217-218` | 备份 zip 内容与说明一致；批量导出实际上限 2000 且不按筛选 | 一致（B-01 F-26；p-lib / p-backup） |
| CL-26 | `/library` 支持 FTS5 检索、分面筛选、批量精读/导出/分类/删除、卡片/表格视图；`/library/:id` 展示 11 板块解读 + 页码证据跳转、PDF 阅读器、运行历史、关系、追踪信息、编辑、导出 | `README.md:23-24` | 对应 UI 与 API 行为与描述一致；跨页批量操作不丢数据 | 一致（B-01 F-11/F-17/F-35） |

## B. 补全条目 · 追踪器 / 事件台账 / 成本限额（R1-C-17 → F-31）

| claim_id | 承诺原文（节选） | 定位 | 可判定谓词 | 现状核对（round-02） |
|---|---|---|---|---|
| CL-27 | 集合仓库通道：追踪页「🎯 AI 攻克开放难题」标签；解析三家仓库目录（`openai/math` CONTENTS 结果族/手稿 PDF/Lean；`anthropics/formal-math` 4 个 Lean 4 项目；`google-deepmind/alphaproof-nexus-results` 71 个 Lean 文件 + 12 份自然语言证明 PDF） | `README.md:91-97`、`Tracker.jsx:71` | 标签存在且排序在事件台账/进展追踪之后；hub 扫描器覆盖三个仓库并把结果写入 `tracker_items(kind='hub')` 与 1:1 论文 | 一致（读码 `server/tracker/hub.mjs`） |
| CL-28 | 仓库口径：条目里的「已解决 / 突破」全部是仓库自述，PaperFlow 只转述并标注验证状态（`有 Lean 形式化` / `未形式化`）；贡献方式三类（AI 发现的结果 / AI 对人类论文的形式化 / 人机协作）；「形式化 ≠ 定理是 AI 发现的」 | `README.md:99` | 页面/API 展示仓库自述声明与验证状态，不把仓库自述当作已认证事实；贡献方式分类字段存在 | 一致（读码/文案） |
| CL-29 | 集合仓库成本限额：目录解析走 tarball / `Contents` API，不计入 GitHub 限额；重扫约 10 秒，ETag 协商命中 304 不计限额；只有 OpenAI 手稿 PDF 在首次精读时逐份下载（每份 1 次限额，缓存到 `data/hub-cache/`）；未认证 60 次/小时，填 `tracker.githubToken` 提到 5000 | `README.md:100` | 目录扫描不调用消耗限额的接口或按 ETag 304 跳过；PDF 按需下载且落盘缓存；Token 只在 GitHub API 请求携带 | 一致（读码；限额数字为 GitHub 官方声明，不作为本地缺陷判定） |
| CL-30 | 集合仓库精读：页面手动触发或开启自动精读后进入精读；有 PDF 的以 PDF 为主、README / Lean 以附加节并入；只有 Lean 的条目只能读到陈述与定理签名（Lean 代码本身无法当论文精读）；每个板块带「仓库声称…」上下文 | `README.md:101` | 精读输入拼装规则符合（PDF 优先、README/Lean 附加节、非自然语言限制、板块上下文含「仓库声称」） | 一致（读码 `server/pipeline/steps.mjs`/hub 相关） |
| CL-31 | 集合仓库开关与接口：`tracker.schedule.hubs` 默认开；`POST /api/tracker/hubs/scan` 立即重扫；`GET /api/tracker/hubs` 总览与列表；条目与论文 1:1 建档、重扫幂等、不覆盖手改状态（同 CL-18） | `README.md:102`、`Tracker.jsx:432` | 默认值 `hubs !== false`；两个路由存在（200）；重扫幂等且保留手改状态 | 一致（B-01 F-10；读码 api.mjs） |
| CL-32 | 事件台账：追踪页第一个标签「🧭 事件台账」；以事件为单位（stage 含 verified/seed/candidate/dismissed）；事件字段含主导方 / AI / 关键日期 / 核验状态 / 剩余缺口 / 一手来源 | `README.md:106,108`、`Tracker.jsx:71,155` | tabs 首项为 `events` 且文案「事件台账」；事件行展示主导/AI/库内相关/复核时间/状态/缺口/来源 | 一致（R2-1 修正 README:91 措辞为不称「第一个」） |
| CL-33 | 自动定位：`tracker.schedule.eventDiscovery` 默认开，每日用 arXiv API 检索「摘要同时含 Lean / 形式化 / Mathlib 与具体模型，且模型名附近有发现/生成/证明类动词」的新论文写 `stage=candidate`；页面有「立即检索 arXiv」按钮（`POST /api/tracker/events/scan`）；精度有限（约 20%）候选只是线索 | `README.md:109`、`Tracker.jsx:124,129` | 默认开；扫描条件与写入 stage 符合；接口存在并返回 `found/fresh`；候选区显示精度限制说明 | 一致（读码 `server/tracker/events.mjs` + `api.mjs`） |
| CL-34 | 核查确认：每条可点「核查」，**无论当前路由模式**都生成联网检索任务（`POST /api/tracker/events/:id/verify`，返回 `taskId` 或 `reason`）；也可「编辑」手工填写 status / gap / verification / sources；提交后自动写回并转「已核查」；候选可「成为事件 / 导入论文库并关联 / 忽略」 | `README.md:110`、`Tracker.jsx:125,133-141,162` | 核查路由在 agent/model 两种模式下都创建 Agent 任务；手工编辑 API `PUT /api/tracker/events/:id` 可写回并转 verified；候选操作三按钮行为符合 | 一致（读码 `events.mjs verifyTask/saveEvent/applyVerify`；R2-1 已修正 README 文案） |
| CL-35 | 事件关联：每个事件有一个正则，自动在集合仓库条目（标题）和已精读论文（标题 + 摘要）里挂相关材料，点击跳转精读；候选可一键导入论文库 | `README.md:111` | 事件查询/接口返回 `papers`（tkind hub/paper）与正则匹配结果；点击跳转 `/library/:id` | 一致（读码） |
| CL-36 | 验证状态枚举：`certified` 社区认证 · `lean` 有 Lean 核验 · `review` 专家审读中 · `preprint` 仅预印本 · `unverified` 未验证 · `retracted` 部分撤回 | `README.md:113` | API 标签/文案覆盖六种取值且 UI 按枚举着色 | 一致（读码 `events.mjs` labels） |
| CL-37 | 事件台账接口：`GET/POST /api/tracker/event-ledger`（`/api/tracker/events` 是 SSE 流）、`PUT/DELETE /api/tracker/events/:id`、`POST /api/tracker/events/:id/verify`、`POST /api/tracker/events/scan`；`POST /api/tracker/events` 等价新建/更新 | `README.md:113` | 各路由存在且方法/响应符合；`POST /api/tracker/event-ledger` 不再 404 | 一致（B-01 F-25 / p-core） |
| CL-38 | 「📈 进展追踪」标签：五关时间轴（2026-08 → 今天，按事件一行、里程碑按类型着色）；点选一行看核验阶梯、里程碑（`tracker_events.milestones`）、来源与关联论文精读状态、可一键精读未读材料；核实到的材料导入集合 `event-materials`，精读队列把其与集合仓库条目同等对待 | `README.md:119`、`Tracker.jsx:71` | 标签存在；时间轴/里程碑数据来自 `tracker_events`；`pumpDeepRead` 的 `hub` 范围同时捞取 `event-materials` 集合；一键精读接口存在 | 一致（读码 `tracker/index.mjs pumpDeepRead`、Tracker 页面） |
| CL-39 | OpenAlex 限额与覆盖审计：匿名访问只能翻第 1 页（游标翻页第 2 页起 401「API key required for cursor paging」）；无 Key 共享 $0.10/日额度；填 Key 后必须再点「全量回填历史」；未填 Key 时回填只覆盖各查询首页、覆盖审计页如实显示；设置可填 `api_key` 或 `mailto` | `README.md:58,60,87`、`Tracker.jsx:360` | 无 Key 时游标分页受限且覆盖审计/预算卡如实显示；设置字段存在；回填不自动重跑 | 一致（读码 `sources.mjs`/`openalex.mjs`，外部响应行为不联网验证） |
| CL-40 | 发现源与调度默认值：五路发现源 S1 OpenAlex ROR / S2 OpenAlex 原始机构串 / S3 arXiv 花名册+首页核验 / S4 arXiv 进展短语 / S5 GitHub 组织，每日运行；默认 `09:00`、回看 21 天；调度设置含 `enabled`（默认开）、`time`、`lookbackDays`、`deepReadConcurrency`（默认 2）、`hubs`/`progressFeed`/`github` 开关（默认开）、`verifyBudget`（默认 40）、`progressCap`（默认 40） | `README.md:79-87`、`Tracker.jsx:403-407,432-435` | 种子默认值与 UI `??` 回退一致；扫描器实现 S1–S5；设置页开关可保存生效 | 一致（B-01 F-22；R2-1 并发默认 2；读码 `skills.mjs`) |
| CL-41 | 每日材料速读与队列口径：每日更新的材料（`event-materials`、已确认 tracker 论文）生成 `digest` Agent 任务写入 `briefs` 表（由 `agent-bridge next` 领取），不走 18 节点精读管线；2026-12-17 起默认取消自动深读入队（默认关闭，可在调度设置打开）；队列卡「调度」行显示 enabled/time/lookbackDays 与自动入队「已关闭 / 开启（并发 N）」 | `README.md:76,87`、`Tracker.jsx:373-374,380,390,412-415` | `pumpDigest` 生成下载任务、`autoDeepRead` 默认 false、UI 状态行与设置一致 | 一致（B-01 F-22；R2-1） |
| CL-42 | 每日 09:40 自动化所用的助手脚本 `scripts/exa-search.mjs`（`search "<query>" [n] [--text]` / `get <maxChars> <url…>`，密钥从 `D:/Code/search.md` 读取，不进仓库） | `README.md:117` | 脚本文件存在且支持 `search`/`get` 两个子命令；密钥不写死在仓库文件 | 一致（读码 `scripts/exa-search.mjs`） |

## C. 补全条目 · AI 配置 / 导入 / 调试 / 脚本（R1-C-18 → F-32）

| claim_id | 承诺原文（节选） | 定位 | 可判定谓词 | 现状核对（round-02） |
|---|---|---|---|---|
| CL-43 | 自动获取模型：`POST /api/providers/:id/fetch-models` 拉取 `/models`，按模型名自动推断档位（`mini|flash|lite|nano|haiku` → 低档；`opus|pro|o1|o3|reason|70b…` → 高档；其余中档），可手动覆盖；UI 卡片有「获取模型」「测试连通」按钮 | `README.md:34`、`Settings.jsx:48` | 路由存在且返回模型列表并分档；`inferTier` 对 mini/opus/o1/o3 等名称分档正确；手动改档持久化 | 一致（B-01 F-27；`server/llm/index.mjs inferTier`） |
| CL-44 | Prompt 与 Skill 管理：提示词在设置页直接编辑；技能导入 `SKILL.md` 后按标题自动拆解为通用步骤节点（`GET /api/skills/:id` 返回 workflow） | `README.md:36` | 提示词可编辑保存；技能导入返回拆解节点；`/api/skills/:id` 返回含 `workflow`；内置技能不可被 POST 覆盖（400） | 一致（B-01 G6） |
| CL-45 | 配置好模型后可「交接给模型」：把 pending 任务交还模型重试（`POST /api/agent/handover`） | `README.md:48`、`Settings.jsx:206`、`Workflow.jsx:154-159` | 路由存在；运行页/设置页有「交接给模型」入口；交接后 pending 任务状态变化并触发模型重试 | 一致（读码 api.mjs/Workflow.jsx） |
| CL-46 | PDF 导入：pdf.js 文本抽取，按字号/编号识别章节与图注 | `README.md:53` | 上传 PDF 走 `server/ingest/pdf.mjs` 文本抽取与章节/图注启发式；重复 PDF 内容去重 | 一致（B-01 F-12） |
| CL-47 | 「AI 署名」判定：GPT-x / ChatGPT（含拼写变体）/ Gemini / Copilot / Llama / DeepSeek / Qwen / Grok，以及带型号或厂商后缀的 Claude Opus / Sonnet / Haiku / Claude AI / Claude (Anthropic)；单独的 "Claude" 不判为 AI；「重评等级与 AI 署名」按钮（`POST /api/tracker/rescore`）按 solved/first proof/counterexample/breakthrough 分级，三级及以上标已解决并进入「评审待复核」，同时双向重判（新命中改判拒绝、此前误判恢复） | `README.md:68`、`README.md:70`、`Tracker.jsx:47` | 判定正则与名单一致（单独 Claude 不命中）；rescore 路由存在且返回 `rescored/scanned/aiRejected/restored`；≥3 置 `is_solved=1`；按钮名与文案一致 | 一致（R2-1 已修正 README 按钮名与双向重判；读码 `server/tracker/events.mjs`/`index.mjs`） |
| CL-48 | 调试：`PAPERFLOW_DEBUG=1 npm start` 在每次模型调用时打印节点、模型、材料项数、预算与编译后的上下文长度 | `README.md:78` | `PAPERFLOW_DEBUG` 开启时模型调用日志包含上述字段；关闭时无输出 | 一致（读码 `server/llm/index.mjs:182,185,200`） |
| CL-49 | 脚本清单：`scripts/smoke.mjs` 端到端冒烟（导入→启动精读→等待 Agent）；`agent-bridge.mjs` Agent 接管 CLI；`export-check.mjs` 导出自检（OOXML 良构、备份结构）；`shots.mjs` 无头 Edge (CDP) 逐页截图 + 控制台错误收集；`tex-check.mjs` TeX 解析自检（摘要、数学符号、交叉引用）；`peek.mjs` 打印任意 API 响应结构 | `README.md:128-135` | 六个脚本文件均存在；`export-check.mjs` 检查 OOXML/备份；`shots.mjs` 走 CDP 截图并收集错误；其他脚本入口可运行（`--help` 或语法解析） | 一致（B-01 G6 修复 shots/agent-bridge/export-check 健壮性） |
| CL-50 | 扩展点：新增发现源只需在 `tracker/sources.mjs` 增加 `scanXxx` 并在 `runScan` 注册；新增技能导入后自动拆解为步骤节点；新增协议在 `llm/providers.mjs` 的 `PROTOCOLS` 注册 | `README.md:153` | `sources.mjs` 有集中 `runScan` 注册点；`providers.mjs` 有 `PROTOCOLS` 表；技能导入走同一拆解函数 | 一致（读码） |

## D. 补全条目 · 用户可见 UI 行为断言（R1-C-19 → F-33）

| claim_id | 承诺原文（节选） | 定位 | 可判定谓词 | 现状核对（round-02） |
|---|---|---|---|---|
| CL-51 | 仪表盘模型路由卡：未配置模型时显示「所有 LLM 节点生成自包含任务包，由 Agent 通过 UI / CLI / HTTP 三种桥接之一接管；等待期间释放并发槽」与「打开 Agent 接管面板」按钮；已配置时显示高/低档链、启用 Provider 数与模型计数、按窗口编译/失败沿链降级说明 | `Dashboard.jsx:45-55` | 两分支文案与按钮存在；档位链读 `/api/models` 的 `chainHigh/chainLow`；点击按钮跳 `/settings?tab=agent` | 一致（B-01 G5/G7） |
| CL-52 | 流水线页解读路由说明：手动导入的论文走直连通道由外部 provider 直接解读；其余（追踪器收录、事件台账材料、AI 攻克难题）交给 Agent；自动精读范围默认只捞「AI 攻克开放难题」与「事件台账材料」，三家实验室普通论文只收录不主动精读（仅当范围设为全部时才轮到），需要时手动点「手动解读」 | `Pipeline.jsx:79-81` | 文案与路由实现（`routeFor`）一致；`pumpDeepRead` 默认范围 `hub` 含这两类 | 一致（R2-1 措辞修正；B-01 F-22） |
| CL-53 | 设置页「流水线与上下文编译」：直通阈值（全文 ≤ 阈值跳过分片精读零信息损失）、QA 模型评审（模型模式第二道评审）、板块 6 图表分批大小、Agent 任务包预算、最大同时等待 Agent 的运行数（超出排入队列）；「编译策略」说明：按优先级（元数据/摘要=1、主相关章节=2、次相关=3、参考文献=4）装入，软上限截断，剩余预算二次扩展被截断项，每项写入账本（tokens / of / truncated / dropped），令牌估算 CJK ×1.1 + 其他字符 /3.4 | `Settings.jsx:166-173` | 五个字段可保存并作用于引擎/编译器；编译器优先级、软上限、二次扩展、账本字段与估算公式与说明一致 | 一致（读码 `compiler.mjs`/`steps.mjs`/`engine.mjs`；B-01 G6 覆盖账本） |
| CL-54 | 设置页路由状态与 Agent 接管说明：模式（Provider / Agent 接管）、Agent 会话租约时间、Provider 启用/配置数、高/中/低模型数；「高档节点（11 个板块）沿高→中→低降级；低档节点沿低→中→高；按模型窗口编译；全链失败生成 Agent 任务」；接管机制三桥接（页面粘贴 / CLI `agent-bridge.mjs next|list|submit` / HTTP `POST /api/agent/next`〔GET 兼容〕+ `POST /api/agent/tasks/:id/submit`），等待期间释放并发槽，可「交接给模型」 | `Settings.jsx:43,206` | 文案与 `chainFor`/`routerState`/引擎行为一致；面板按钮与路由存在 | 一致（B-01 F-08/F-09/G7） |
| CL-55 | 设置页数据卡：备份 zip 含 `paperflow.sqlite` 快照（凭据已清空）、全部业务表 JSON（凭据已脱敏）、PDF/TeX 附件、`RESTORE.md` 与 `restore.mjs`，解压到 data 目录运行 `restore.mjs` 后重启恢复，凭据需重填；批量导出「全部论文（最多 2000 篇，按导入时间倒序；不按筛选）」的 BibTeX/CSV/JSON | `Settings.jsx:217-218` | 备份按钮下载 zip 内容与说明逐项一致；批量导出接口 `LIMIT 2000` 且不按筛选；导出按钮传 `format=bibtex|csv|json` | 一致（B-01 F-02/F-14/F-26） |
| CL-56 | 追踪页队列/调度设置/发现源文案：调度状态显示 enabled/time/lookbackDays 与自动入队「已关闭」或「开启（并发 N）」；口径说明（2026-12-17 起默认不自动入队，材料由 Agent 处理）；「自动深读与队列」默认关闭，开关「自动对已确认论文启动精读（会提交给 provider 队列；默认关闭）」，「自动精读范围」默认「仅集合仓库条目（推荐）」/可选「全部」；「并发精读数」输入框默认显示 2；发现源开关（集合仓库、进展短语、GitHub 组织默认开）、花名册核验预算 40、进展条目上限 40；GitHub Token 密码框只发 `api.github.com` | `Tracker.jsx:373-374,380,399,407,414-415,432-441` | UI 默认值与 `skills.mjs` 种子一致；保存后 `/api/settings` 持久化；Token 输入框为 `type=password` 且回显 `******` | 一致（R2-1 默认并发 8→2；B-01 F-22/F-29） |
| CL-57 | 追踪页事件与候选 UI：事件行显示主导/AI/库内相关数/复核时间（超过 48 小时或未复核标黄并提示）/状态/剩余缺口/来源链接（仅合法 http/https 可点）；操作按钮「重评等级与 AI 署名」「立即检索 arXiv」「＋ 新增事件」「评审待复核条目」「调度设置」「核查」「编辑」「忽略」；候选区提供「核查 / 成为事件 / 导入 / 忽略」与精度说明 | `Tracker.jsx:47,124-162` | 标黄条件 `> 48*3600e3` 或 `checked_at` 为空；非法 URL 渲染为纯文本；按钮均触发对应 API | 一致（B-01 G7 S-7；R2-1 按钮名） |
| CL-58 | 导入对话框：链接支持 `arxiv.org/abs`、arXiv PDF、DOI 或 OpenAlex 地址，无需代理；导入后自动抓取元数据（作者、摘要、发表信息）、PDF 全文与 TeX 源码包，重复导入识别为已存在；上传支持拖拽 PDF 或 TeX 源码包（.tex / .zip / .tar.gz）或点击选择，可选填标题/作者（逗号分隔）/DOI/年份；结果区显示「已存在（去重命中）/导入成功」、作者数/年份/venue/arXiv/DOI 与已获取文件列表 | `ImportModal.jsx:19-40` | 四类链接解析分支存在；`existing:true` 时结果区显示「已存在（去重命中）」；文件 `accept` 含 `.pdf,.tex,.zip,.tar.gz,.tgz,.gz` | 一致（B-01 F-04/F-12/F-28） |
| CL-59 | 关系图谱页交互：悬停高亮/聚焦相邻节点与连线，点击查看关系卡片（连接列表含边类型），双击进入论文；滚轮缩放、拖拽空白平移、「重置」恢复 100%；默认隐藏孤立节点可切换显示；边类型五个开关；节点大小=重要性+连接数、颜色优先实验室色；边较多时基础层按权重抽样并提示（`baseEdges.length < shown.length`）；后端 top-4 抽样时标题注明「每节点每类保留权重前 4 条（全量 N 条）」 | `README.md:27`、`Graph.jsx` | 手势/按钮/开关行为存在；标题与提示文案条件正确；双击跳 `/library/:id` | 一致（R2-2/R2-3/R2-4 探针 `p-r2-graph-browser`） |

## 与 R1-C-17/18/19 锚点对照（补全覆盖证据）

| finding | round-01 锚点 | round-02 对应条目 |
|---|---|---|
| R1-C-17（F-31） | `README.md:102` hub 开关/接口/1:1 建档 | CL-31、CL-18 |
| R1-C-17（F-31） | `README.md:109` eventDiscovery 默认开 + 立即检索 | CL-33 |
| R1-C-17（F-31） | `README.md:110` 核查任务任何模式 + 编辑手填 | CL-34（R2-1 修正文案） |
| R1-C-17（F-31） | `README.md:113` 事件台账接口清单 | CL-37、CL-36 |
| R1-C-17（F-31） | `README.md:119` 进展追踪 + event-materials 同等精读 | CL-38 |
| R1-C-17（F-31） | `README.md:60,100` 成本限额（OpenAlex / GitHub） | CL-39、CL-29、CL-12 |
| R1-C-18（F-32） | `README.md:34` fetch-models + 档位推断 | CL-43 |
| R1-C-18（F-32） | `README.md:36` 技能拆解 | CL-44 |
| R1-C-18（F-32） | `README.md:48` 交接给模型 | CL-45 |
| R1-C-18（F-32） | `README.md:53` pdf.js 抽取 | CL-46 |
| R1-C-18（F-32） | `README.md:58` OpenAlex 匿名限页与覆盖审计 | CL-39 |
| R1-C-18（F-32） | `README.md:68,70` AI 署名与重评、按钮名 | CL-47（R2-1 修正按钮名） |
| R1-C-18（F-32） | `README.md:78` `PAPERFLOW_DEBUG` | CL-48 |
| R1-C-18（F-32） | `README.md:128-135` 脚本表（smoke/agent-bridge/export-check/shots/tex-check/peek） | CL-49、CL-42 |
| R1-C-19（F-33） | `Dashboard.jsx:53` 任务包/三桥接/释放并发槽 | CL-51（及 CL-08/CL-09） |
| R1-C-19（F-33） | `Pipeline.jsx:81` 自动精读范围 | CL-52（R2-1 修正措辞） |
| R1-C-19（F-33） | `Settings.jsx:167` 编译策略 | CL-53（及 CL-54/CL-55） |
| R1-C-19（F-33） | `Tracker.jsx:386` 路由规则与 `:361` 新口径 | CL-56、CL-57 |
| R1-C-19（F-33） | `ImportModal.jsx:22` 抓取承诺 | CL-58 |

## 未纳入 claims 的说明

- 内部文档（`docs/`）、`AGENTS.md`、代码注释与 CHANGELOG 类内容不属于行为承诺来源；不作为 finding 的期望。
- 已知限制类文字（如「精度有限约 20%」「Lean 代码本身无法当论文精读」「绝对零遗漏无法保证」「开脱敏后的备份不含凭据」）按其原意视为已声明限制，不要求「无缺陷」，但若实现比声明更差仍构成承诺不一致。
- 纯风格偏好（命名/排版/措辞）不进入 claims。
- README 中的一次性实测数字（如「全量回填约 35 分钟」「OpenAlex 当日花费约 $0.28」「误杀约 140 篇」）是历史观测记录，不作为可重复判定谓词；仅其对应的机制（分页、配额、限额、重评/恢复行为）进入判定。
