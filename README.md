# PaperFlow · 可视化工作流形态的论文深读解读器

> AI 助手 / 新会话：先读 [`AGENTS.md`](AGENTS.md)，再在 `paperflow/` 下运行 `node scripts/context.mjs resume`（会话上下文落盘在 [`docs/AGENT-CONTEXT.md`](docs/AGENT-CONTEXT.md)；2026-12-14/15 历史文档已归档在 [`docs/archive/`](docs/archive/README.md)）。

> 以「无限上下文策略」（见 [`../UNBOUNDED_CONTEXT_STRATEGY.md`](../UNBOUNDED_CONTEXT_STRATEGY.md)）驱动的论文精读系统：论文 → 结构化 → 18 节点可视化工作流 → 11 板块精读解读 → 多格式导出；无模型时由 Agent 接管；内置 AI 学术追踪（OpenAI / Anthropic / Google DeepMind + GitHub）。

## 快速开始

```bash
cd paperflow
npm install --registry=https://registry.npmmirror.com   # 已安装可跳过
npm run build        # 构建前端到 web/dist
npm start            # 启动 http://127.0.0.1:3000（端口占用时自动递增）
```

要求：Node ≥ 22.5（内置 `node:sqlite`；启动脚本使用 `--disable-warning=ExperimentalWarning` 只静默该实验 API 告警，其余告警保留）。无任何外部数据库。

## 页面

| 路由 | 功能 |
|---|---|
| `/` 仪表盘 | 论文/精读/运行/Agent 待办指标、进行中的工作流、模型路由与降级链、来源/状态/领域/实验室/月度趋势/标签/评分多维看板、成本与预算与近 14 日用量、追踪器概览、活动流 |
| `/library` 论文库 | 检索（FTS5）、分面筛选（状态/来源/领域/实验室/分诊）、分类管理、导入（arXiv/DOI 链接、PDF、TeX zip/tar.gz）、批量精读/导出/分类/删除、卡片/表格视图 |
| `/library/:id` 论文详情 | 11 板块解读 + 页码证据点击跳转 PDF 原文、PDF 阅读器、原文结构、运行历史、关系、追踪信息、编辑、元数据补全、单篇导出（含 RIS / Zotero） |
| `/search` 检索与问答 | 本地混合检索（FTS5 关键词 + 哈希向量余弦 RRF 融合，可按来源/实验室/领域/状态/分类过滤）、RAG 问答（检索 topK → 模型生成；无模型或失败时回落抽取式摘要；带引用）、重建向量索引 |
| `/run/:id` 工作流 | React Flow 画布（3 阶段 × 18 节点，SSE 实时状态）、节点详情（产出 / 上下文账本 / 模型与用量）、Agent 接管面板、事件日志、重试/取消/跳过；流水线列表与画布可对运行中任务手动切换通道（模型 ↔ Agent） |
| `/tracker` AI 学术追踪 | 「🎯 AI 攻克开放难题」集合仓库通道（OpenAI / Anthropic / DeepMind 在 GitHub 集中发布的成果，标注贡献方式与验证状态）；五路发现源并集 → 三级分诊；时间线、同期交卷（burst）、GitHub 仓库、覆盖审计、精读队列；全量回填 / 每日扫描 |
| `/graph` 关系图谱 | d3-force 力导向图：语义 / 模型判定相关 / 引用 / 共享标签 / 同期交卷 五类边；默认隐藏无连接的孤立节点（可切换），滚轮缩放 |
| `/exports` 导出中心 | 单篇 MD / JSON / HTML / DOCX / PPTX / RIS / Zotero（CSL-JSON）；批量 BibTeX / CSV / JSON / RIS / Zotero；全库备份 zip |
| `/settings` 设置 | Provider（3 协议）/ 自动获取模型 / 档位与降级链、提示词编辑、技能导入与自动拆解、研究背景、流水线参数、成本预算（价格表/日-月上限/用量）、追踪源、Agent 接管面板（含「清理过期」）、展示同步（MathUniverse 目录/自动同步/立即同步/强制重建）、数据备份 |

## AI 配置

- **多 Provider、多协议**：`openai`（chat/completions，兼容 DeepSeek / Moonshot / Qwen / OpenRouter / Ollama / vLLM…）、`anthropic`（messages）、`gemini`（generateContent）。
- **自动获取模型**：`POST /api/providers/:id/fetch-models` 拉取 `/models`，按模型名自动推断档位（`mini|flash|lite|nano|haiku` → 低档；`opus|pro|o1|o3|reason|70b…` → 高档；其余中档），可手动覆盖。
- **自动高低档调度**：11 个板块节点走高档链（高→中→低降级），映射/评审/关系节点走低档链（低→中→高）。按各模型上下文窗口重新编译输入。
- **Prompt 与 Skill 管理**：提示词在设置页直接编辑；技能导入 `SKILL.md` 后按标题自动拆解为通用步骤节点（`/api/skills/:id` 返回 workflow）。
- **默认 Agent，手动操作走 provider**：见下。

### Agent 接管与通道切换

- **默认路由**：**默认由 Agent 处理**——后台自动任务（每日速读、追踪评审、自动深读、采集后的新论文与事件材料）生成 `digest` / `judge:*` 任务或等待节点任务，由 Agent（界面 / CLI / HTTP 桥接）认领；外部 provider 只处理**手动导入的论文**（直连通道）与**手动激活的运行/流水线队列**（点「精读 / 开始精读 / 批量精读 / 精读未读材料 / 手动解读」，`trigger` 为 `manual` / `tracker-manual`）。无可用模型或 Agent 会话租约有效时一律走 Agent；显式设置 `tracker.agentOnly=false`（追踪页「追踪调度 → 路由模式」开关，或 `PUT /api/settings`）才让后台自动任务也由 provider 执行。运行中可在流水线切换通道，显式 `force` 优先。模型调用输出被截断/流式空内容（推理预算耗尽）时会自动放宽 `max_tokens` 重试一次。
- **运行中切换通道**：`POST /api/runs/:id/route`（body `{route:'model'|'agent'}`，流水线每行「切模型 / 切 Agent」按钮）；对 `waiting_agent` 切回模型会把 pending 任务标 `handed_over` 并继续本节点与后续节点。
- **每日采集即消化**：`runScan` 完成后立刻触发 `pumpDigest`（后台单飞锁防止 tick / 手动并发重入）。**默认 Agent 模式**为未速读材料生成 `digest` Agent 任务（按 `maxDigestPending` 限流，配额按今日新建任务数计），等待 Agent 领取；显式设为模型模式（`tracker.agentOnly=false`）时把字段要求随 prompt 一并下发，逐篇调用低档模型写入 `briefs`（`via='model'`），每日配额按「今日实际写入 briefs 条数」计（默认 `dailyDigestBudget=200`，0=不限），选材只取**已确认** tracker 论文与 `event-materials`（今日新增优先），同时取消未领取的 `digest` 任务；模型输出缺必填字段的论文冷却 10 分钟避免重复烧额度。追踪页「每日材料速读（briefs）」卡片展示已速读 / 今日已速读 / 今日新增待速读 / 待认领速读任务与上次速读结果。
- **积压兜底**：调度器与 `POST /api/agent/cleanup`（body 可选 `{olderThanHours, all:true, handover:true}`）清理超过 `agent.taskTtlHours`（默认 24h）未领取的 pending 任务（无运行 → `cancelled`；绑定运行的默认保留给 Agent，仅显式 `handover:true` 时 → `handed_over`），并回收没有存活执行器的孤儿 `waiting_agent` 运行（转模型或重新入队）；`agent.fallbackMinutes` 默认 `0`（关闭自动交还 provider，需要时显式设为分钟数）；设置页 Agent 面板有「清理过期」按钮。

每个 LLM 节点生成**自包含任务包**（系统指令 + 板块规范 + 按预算编译的材料 + 输出要求），运行进入 `waiting_agent` 并释放并发槽。三种桥接：

```bash
node scripts/agent-bridge.mjs next                 # 领取任务（指令落盘到 PAPERFLOW_TMP（默认系统临时目录）/paperflow/tasks/<id>.md）
node scripts/agent-bridge.mjs submit <id> <文件>   # 提交 JSON 结果（与模型输出走相同校验）
```

HTTP：`POST /api/agent/next`（初版为 GET，兼容保留）、`POST /api/agent/tasks/:id/submit`；界面：运行页 / 设置 → Agent 接管面板可复制指令、粘贴结果。配置好模型后可「交接给模型」。

### MCP server（stdio）

`npm run mcp`（即 `node scripts/mcp-server.mjs`）启动按行 JSON-RPC 2.0 的 stdio MCP server（`initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`；协议版本 `2024-11-05`，serverInfo `paperflow 1.0.0`），不新增依赖，工具调用转发到本机 HTTP API（`PAPERFLOW_URL`，默认 `http://127.0.0.1:3000`），所以需先 `npm start`：

| 工具 | 作用 |
|---|---|
| `paperflow_search` | 本地混合检索（必填 `q`，可选 `limit/mode/source/lab/field/status/collection`） |
| `paperflow_rag_ask` | RAG 问答（必填 `question`，可选 `topK`） |
| `paperflow_get_paper` | 论文详情（必填 `id`） |
| `paperflow_stats` | 全局统计 |
| `paperflow_list_collections` | 分类列表 |
| `paperflow_tracker_overview` | 追踪器概览 |
| `paperflow_import_link` | 按 arXiv / DOI / OpenAlex 链接导入（必填 `url`） |
| `paperflow_export` | 单篇/批量导出（必填 `format` ∈ bibtex/csv/ris/zotero/json，可选 `ids`） |

未知方法返回 `-32601`，无效请求 `-32600`，工具错误以 `isError: true` 返回。公开仓 `p-r5` 探针以真实 stdio 子进程端到端校验 `initialize` / `ping` / `tools/list` / 各 `tools/call` / 未知工具与未知方法。

### MathUniverse 展示同步（单源）

`GET /api/mathuniverse/status`、`POST /api/mathuniverse/sync`（body `{force:true}` 强制重建）；展示页由服务端直接提供：`GET /math-universe/main.html` 与 `/math-universe/materials/<paper_id>.html`（`/math-universe` 302 到主页，该路径 CSP 单独放宽允许内联脚本/样式与 KaTeX 字体 CDN，PaperFlow 自身前端 CSP 不变）。

- **单一数据源**：`server/mathuniverse.mjs` 从当前数据库构建展示负载——`tracker_events`（`stage='verified'`）+ 里程碑 → `db-data` 的 `aiFrontier` / `aiTimeline` / `claimLog` / `materials` / `events` 与 `meta.{statusDate,generatedAt,counts}`；`main.html` 只保留原页面骨架键（`branches` / `millennium` / `verifyLinks` 等），不再维护独立的 `ai-progress.json`（目录中若存在旧文件会被移除）。
- **materials 同源重建**：按当前精选事件关联的论文集合重建 `materials/<paper_id>.html`（精读 markdown 消毒渲染 + 速读卡片），不在当前集合内的残留页自动清理；内容无变化不写盘（保留原 `generatedAt`），备份写到系统临时目录而非展示目录。
- **覆盖层**：`math-universe/overrides.json`（或兼容的 `ai-progress.overrides.json`）仅覆盖精选事件顺序与展示措辞（`featured` / `fields` / `timelineAdd`），不改台账事实；凭据防线拒绝含疑似 token/key 的负载。
- **触发**：`PUT /api/settings` 保存展示相关设置（`profile.*` / `tracker.labs` / `tracker.fields` / `tracker.userResearchFields` / `mathuniverse.dir` / `mathuniverse.autoSync`）后立即同步；调度器每 15s / 每分钟 tick 与设置页「立即同步 / 强制重建」按钮同样调用。`mathuniverse.dir` 可覆盖默认 `math-universe/`；`mathuniverse.autoSync=false` 关闭自动同步（手动仍可）。旧脚本 `scripts/export-ai-progress.mjs` / `scripts/inject-mathuniverse.mjs` 已改为同一同步逻辑的薄封装。

## 导入

- **链接**：`arxiv.org/abs/*`、arXiv PDF、DOI、OpenAlex 链接（自动抓元数据 + PDF + TeX 源码包，无需代理）。
- **PDF**：pdf.js 文本抽取，按字号/编号识别章节与图注。
- **TeX**：zip / tar.gz（arXiv e-print）/ 单 `.tex`；`\input` 展开、宏展开、数学符号 Unicode 化、交叉引用解析（`Figure n`）、章节层级继承。主文件只认 `.tex` 且 `\documentclass` 须在非注释行；源码首行含 `arXiv:xxxx.xxxxx` 时自动识别 arXiv 号——库里已有同一篇（如先传了 PDF）则把源码挂上去，不重复建档；库里没有则联网补全元数据（离线时退回仅按源码解析）。
- **元数据补全**（Crossref / Semantic Scholar / PubMed / DBLP / OpenReview）：`GET /api/metadata/lookup?doi=…` 或 `?q=…`（可用 `sources=…` 限定来源，单源失败隔离在 `errors[]`），论文页「补全元数据」对应 `POST /api/papers/:id/enrich`——只回填空白字段（标题/摘要/venue/DOI/年份/日期/作者/arXiv 号），不覆盖已有内容；五个来源均为纯解析函数 + 固定公网主机，离线单测不触网。

## 检索与 RAG 问答

- **混合检索**：`GET /api/search?q=…&limit=…&mode=hybrid|fts|vector`，可附带 `source/lab/field/status/collection` 过滤。关键词侧用 FTS5 `papers_fts` + `bm25()`；向量侧为 96 维确定性哈希嵌入（英文词 + 中文二元组，无外部 embedding 依赖），存于 `paper_vectors` 表，两路排名按 RRF（k=60）融合。`POST /api/search/reindex` 重建向量索引；论文写入/变更/删除自动增量同步。
- **RAG 问答**：`POST /api/rag/ask`（`{ question, topK? }`）先做混合检索取 topK 片段，模型模式走 `llmCall`（`nodeKey='rag-ask'`，低档），无模型或调用/解析失败时回落抽取式摘要；返回 `{ question, answer, mode: 'llm'|'extractive', citations, took_ms }`。检索为空时直接返回「库中没有命中」不调用模型。
- 页面 `/search` 提供检索结果与问答两个视图；空问题返回 400。

## AI 学术追踪

> OpenAlex 匿名访问只能翻第 1 页（游标翻页从第 2 页起返回 401「API key required for cursor paging」）。要真正全量回填历史，需在 **设置 → 追踪 → OpenAlex** 填免费 API Key：`POST https://api.openalex.org/api-keys`，请求体 `{"email":"你的邮箱"}`，OpenAlex 会把 Key 发到邮箱。未填 Key 时回填只覆盖每个查询的首页，覆盖审计页会如实显示。
>
> **填完 Key 之后必须再点一次「全量回填历史」**——系统不会自动重跑。回填是幂等的：已入库的候选走快速去重，重复点击不会产生重复记录。2026-11-29 实测：全量回填 12 个查询 + 花名册 + 进展短语 + GitHub 共约 35 分钟，OpenAlex 当日花费约 $0.28（免费额度 $1/日）。
>
> **实验室发现的四条通道**
> 1. OpenAlex 机构号（ROR）：最可靠，直接「确认」。
> 2. OpenAlex 原始机构串：每个别名**单独查询**后合并（多个别名写进同一个过滤器会变成 AND 条件，Google 四个别名同时满足的论文为 0）。只靠机构串命中的也记为「确认」，抽查 22 条全部属实。
> 3. arXiv 花名册：按已确认论文的作者查 arXiv，再下载首页 PDF 核验机构。作者查询必须写成 `au:姓 AND au:名`（`au:姓_首字母` 的写法永远 0 条，且会误匹配到同姓的别人）。
> 4. GitHub 组织仓库：记为 `repo` 类条目，在追踪页「GitHub」标签下。
>
> **「AI 署名」判定**：`GPT-x / ChatGPT（含拼写变体）/ Gemini / Copilot / Llama / DeepSeek / Qwen / Grok`，以及带型号或厂商后缀的 `Claude Opus / Sonnet / Haiku / Claude AI / Claude (Anthropic)`。**单独的 "Claude" 是常见法语人名，不判为 AI**——早期规则把它一律拒绝，误杀了约 140 篇真人署名的论文，已通过「重评等级与 AI 署名」按钮批量恢复。
>
> 未配置模型（Agent 模式）时没有打分环节，「重大进展 / 已解决」默认恒为 0。追踪页提供「重评等级与 AI 署名」按钮（`POST /api/tracker/rescore`）：按标题/摘要中的 solved / first proof / counterexample / breakthrough 等短语分级，三级及以上标为已解决，结果进入「评审待复核」，同时对「AI 署名」条目做双向重判（新命中改判拒绝、此前误判的真人作者恢复）。
>
> **断点续跑**：服务重启会自动恢复未完成运行（ingest 等已完成节点不重跑，文档从缓存加载）；正在等待 Agent 的节点会从头重跑，旧的待处理任务作废并重新生成。
>
> **多 Agent 并行领取**：`POST /api/agent/next`（GET 兼容保留）是带租约的原子领取——领取即写入 `claimed_at`，20 分钟内其他 Agent 不会拿到同一任务；领取者若中途掉线，租约到期后任务自动重新发放。所以同时开多个 Agent 是安全的，不会互相白做。
>
> **自动精读与 Agent 模式**：`tracker.schedule.autoDeepRead`（默认关；设为 `true` 才自动入队）开启后会把已确认的追踪论文按并发 2 自动排入精读队列。精读范围由 `tracker.schedule.deepReadScope` 决定：默认 `hub`——**只精读集合仓库条目**（主结果优先于配套手稿）；设为 `all` 才会在集合仓库条目排完后继续轮到机构署名论文。模型模式下无人值守即可推进；Agent 模式下每个节点都要等 Agent 领取任务，机构署名论文有上万篇、每篇约 14 个节点，无法在短时间做完，建议先配置模型 Key，或只精读关心的论文。
>
> **调试**：`PAPERFLOW_DEBUG=1 npm start` 会在每次模型调用时打印节点、模型、材料项数、预算与编译后的上下文长度，便于定位「输入为什么没进模型」这类问题。
| 源 | 内容 | 频率 |
|---|---|---|
| S1 OpenAlex 机构 ROR | 御三家机构论文（CS/数学/物理字段过滤） | 每日 |
| S2 OpenAlex 原始机构串 | 补收 ROR 未挂载的论文 | 每日 |
| S3 arXiv 花名册 + 首页核验 | 按作者花名册检索并下载首页 PDF 核验机构 | 每日（预算限制） |
| S4 arXiv 进展短语 | solved / first proof / breakthrough 等重大进展 | 每日（可关） |
| S5 GitHub 组织 | 仓库与推送动态 | 每日 |

首次点击「全量回填历史」按实验室起点游标分页拉取全部历史；之后每日 `09:00` 定时增量扫描（回看 21 天）。三级分诊 `confirmed / rejected / needs_review`，每条都有理由可审计（覆盖审计页）。「绝对零遗漏」无法保证（受上游索引覆盖与预算限制），策略是**多源并集召回最大化 + 可审计**。追踪论文默认不自动进入精读队列，需在页面手动触发或在调度设置开启自动精读（与手动论文分开分类、共享统计与图谱）。OpenAlex 无 Key 时共享 $0.10/日 额度，可在设置填写 `api_key`（免费申请）或 `mailto`。

### 集合仓库通道（AI 攻克开放难题）

S1–S5 搜的是「**机构署名的论文**」。但 2026 年「AI 攻克开放难题」的成果大多**不是论文、也不挂 arXiv**，而是由三家实验室集中放在各自的 GitHub 仓库里——用论文追踪器去搜，得到的只是上万篇普通署名论文（Google 一家就一万多篇），对「AI 解了什么难题」这个问题基本是跑偏的。为此单独开了一条通道（追踪页「🎯 AI 攻克开放难题」标签），直接解析三个仓库的目录：

| 仓库 | 内容 | 条目 |
|---|---|---|
| `openai/math` | `CONTENTS.md` 结果族目录 + 手稿 PDF + Lean 形式化目录 | 375 个结果族、730 份手稿（每族第 1 份记为主结果，其余 355 份为配套），日期取目录后缀 |
| `anthropics/formal-math` | 4 个 Lean 4 项目，各含 README，eth / vp-vnp 另有 paper.pdf | zeta23、3sum-apsp（对人类论文的形式化）；eth、vp-vnp（Claude 发现的结果） |
| `google-deepmind/alphaproof-nexus-results` | 71 个 Lean 证明文件 + 12 份自然语言证明 PDF | Erdős 问题 9、OEIS 38、Stacks Project 11、人机协作 13 |

- **口径**：条目里的「已解决 / 突破」**全部是仓库自述**，PaperFlow 只做转述并标注验证状态（`有 Lean 形式化` / `未形式化`），不替数学共同体背书。贡献方式分三类：`AI 发现的结果`、`AI 对人类论文的形式化`、`人机协作`——**形式化 ≠ 定理是 AI 发现的**（例：zeta23 形式化的是人类论文 Alpöge–Furman 的定理「超过三分之二的 zeta 零点单且在临界线上」，不是黎曼猜想；Claude 自己发现的是 eth 与 vp-vnp 两项，仓库自述后者「尚未经人类数学家核查」）。
- **成本**：目录解析走 tarball / `Contents` API，**不计入 GitHub 限额**；重扫三个仓库约 10 秒，ETag 协商命中 304 也不计限额。只有 OpenAI 手稿 PDF 在**首次精读时**才逐份下载（每份 1 次限额，之后缓存到 `data/hub-cache/`）。未认证限额 60 次/小时；在「调度设置」里填 `tracker.githubToken` 可提到 5000（Token 只发往 `api.github.com`，界面只回显 `******`）。
- **精读**：集合仓库条目在页面手动触发或开启自动精读（默认关，见上）后进入精读。有 PDF 的以 PDF 为主、README / Lean 以附加节并入；只有 Lean 证明没有自然语言文本的条目（如 zeta23 仅 README、部分 APN 题）只能读到陈述与定理签名，**Lean 代码本身无法当论文精读**。精读的每个板块会带上「仓库声称…」的上下文。
- **开关**：`tracker.schedule.hubs`（默认开）；`POST /api/tracker/hubs/scan` 立即重扫；`GET /api/tracker/hubs` 总览与列表。条目与论文 1:1 建档（`papers.import_type='hub'`，集合 `tracker-ai` / `ai-breakthrough`），重扫幂等、不覆盖手改状态。

### 事件台账（先定位事件，再核查确认）

集合仓库只覆盖「三家官方集中发布」的仓库。同一类事件还有别的发布形态：研究者个人网站（Alpöge × Claude 的黎曼猜想 Lean 代码挂在 `alpo.ge`，不在 anthropics 仓库里）、机构官网 + 独立仓库（OpenAI 的 Navier–Stokes、Yang–Mills）、数学家 / 物理学家借助模型写的 arXiv 预印本（Norin–Steiner × GPT-6 Astra、Aiger–Har-Peled–Žužić × Gemini 4 Carbon）、其他团队仓库（Google 的 Cogentic）。所以追踪页第一个标签「🧭 事件台账」以**事件**为单位：

1. **初始台账**：启动时写入 13 个已核查事件（表 `tracker_events`，含主导方 / AI / 关键日期 / 核验状态 / 剩余缺口 / 一手来源），对应「御三家 + 外部研究者」的 12 个公开事件 + 1 条待确认线索。
2. **自动定位**：每日扫描（`tracker.schedule.eventDiscovery`，默认开）用 arXiv API 检索「摘要同时提到 Lean / 形式化 / Mathlib 与具体模型，且模型名附近有发现 / 生成 / 证明类动词」的新论文，写入 `stage=candidate` 候选；也可在页面上「立即检索 arXiv」。**精度有限（实测约 20% 相关）**，候选只是线索。
3. **核查确认**：每条可点「核查」——无论当前路由模式都生成一个联网检索任务（模型本身没有联网能力，任务由 Agent 在会话/定时任务运行时领取；也可直接「编辑」手工填写 status / gap / verification / sources），提交后自动写回并转为「已核查」。
4. **关联**：每个事件有一个正则，自动在集合仓库条目（标题）和已精读论文（标题 + 摘要）里挂相关材料，点击即跳转精读；候选可一键导入论文库。

验证状态只描述「核验到了哪一步」：`certified` 社区认证 · `lean` 有 Lean 核验 · `review` 专家审读中 · `preprint` 仅预印本 · `unverified` 未验证 · `retracted` 部分撤回。接口：`GET/POST /api/tracker/event-ledger`（注意 `/api/tracker/events` 是 SSE 流）、`PUT/DELETE /api/tracker/events/:id`、`POST /api/tracker/events/:id/verify`、`POST /api/tracker/events/scan`。

**进展以天计，所以要主动复核**（例：黎曼猜想 11-20 发布 → 11-21 社区认证 → 11-26 出 7.6 万行精简版 → 11-28 MIT 全量复验通过）：
- 每日扫描里，超过 48 小时没复核的事件会自动排队复核任务（`tracker.schedule.eventAutoVerify`，默认开；`eventVerifyAgeH` / `eventVerifyLimit` 可调），Agent 模式下等待 Agent 领取，提交后写回；页面上超过 48 小时未复核的事件「复核于 …」标黄。
- WorkBuddy 里另有一条每日 09:40 的自动化「PaperFlow · AI 攻克难题事件台账每日核查」，由 Agent 联网检索每个事件的最新进展、发现清单外的新事件、处理 arXiv 候选并直接写回台账——这是真正带联网能力的主动核查，不依赖上面那条等待领取的任务。检索以英文为主、先定位一手来源；助手脚本 `scripts/exa-search.mjs`（`search "<query>" [n] [--text]` / `get <maxChars> <url…>`，密钥从 `D:/Code/search.md` 读取，不进仓库）。

**「📈 进展追踪」标签页**：同一事件从发布到被接受要经过五道关（发布主张 → 机器核验 → 社区认证 / 专家评审 → 人类可读材料 → 同行评议 / 机构认定）。页面用时间轴（2026-08 → 今天，按事件一行、里程碑按类型着色）呈现所有事件走到了哪一步，点选一行看核验阶梯、里程碑（`tracker_events.milestones`）、来源和关联论文的精读状态，可一键精读未读材料。核实到的一手论文与可读材料导入到集合 `event-materials`，精读队列把它们与集合仓库条目同等对待。
- 外部 Agent 并行精读：`PAPERFLOW_PAPERS=<id,…> node scripts/agent-bridge.mjs next` 只领取指定论文的任务（`POST /api/agent/next?papers=…`，GET 兼容保留），多个 Agent 各管一篇互不干扰。

## 导出

单篇：Markdown（`---` 分页）、JSON（完整 reading）、HTML（独立网页）、DOCX、PPTX（板块 → 页）、RIS（CRLF + 字段内换行折叠）、Zotero CSL-JSON；批量：BibTeX / CSV / JSON / RIS / Zotero（`/api/papers/export?format=ris|zotero`，支持 `ids`/筛选）；全库备份 zip（`manifest.json` + `paperflow.sqlite` 一致快照 + 全部业务表 JSON + PDF/TeX 附件 + `RESTORE.md` / `restore.mjs`；凭据脱敏，独立进程打包）。

## 成本预算与熔断

- 设置 → **成本预算**（也可 `PUT /api/settings` 写 `llm.pricing` / `llm.dailyBudgetUsd` / `llm.monthlyBudgetUsd`）：价格表为 USD / 1M tokens 的 JSON，键优先匹配 `provider/model`，其次 `model`，最后 `default`；非法/缺失按 0 计价（不阻塞调用）。
- 每次成功的 LLM 调用按当时价格表把费用记入 `llm_calls.cost`；`GET /api/usage` 返回 `calls.cost`、`byModel[].cost`、`byDay[].cost` 以及 `budget`（今日/本月费用与上限、`blocked` / `reason`）和 `pricing`；`GET /api/stats` 的 `llm` 段同样带 `cost`。
- 日/月上限 > 0 且累计费用达到上限时，`llmCall` 在发起任何模型调用前直接抛「预算熔断」错误（带 `budget` 字段，流水线按链路失败转 Agent）；上限设为 0 关闭限制。仪表盘「成本与预算」卡片与设置「成本预算」页展示用量与熔断状态。
- 注：费用按调用当时价格计算历史成本；达到上限时正在进行的调用不被中断，之后的调用被拒绝。

## 容器与桌面运行

- **Docker**：根目录 `Dockerfile`（`node:22-slim`、`npm ci --omit=dev`、`/data` 卷、非 root 无需外部数据库、healthcheck `/api/health`）与 `docker-compose.yml`（`docker compose up -d`，端口仅映射 `127.0.0.1:3000:3000`，数据挂载 `./data:/data`）。容器内设置 `HOST=0.0.0.0` 以便端口映射，但 compose 只绑定回环地址，Host 白名单仍生效。公开仓 GitHub Actions `ci.yml` 的 `docker` job 构建镜像、校验 `docker compose config` 并启动容器做 HTTP 冒烟（`/api/health`、`/`、`/api/search?q=…`、`/api/mathuniverse/status`、`/api/search/reindex`、`/api/agent/cleanup`、切通道 404），本机无 docker 时以该 job 为实测依据。
- **桌面启动器**：`npm run desktop`（`node scripts/desktop.mjs`，`--no-open` 只起服务、`--check` 自检）——若本机 3100（或 `PAPERFLOW_DESKTOP_PORT`）无健康服务则以隔离数据目录启动 `server/index.mjs`，再用 Edge/Chrome `--app` 打开独立窗口（临时用户目录），浏览器退出即结束服务。
- **便携包**：`npm run package:desktop`（`node scripts/package-desktop.mjs`）生成 `dist-desktop/paperflow-portable-<version>.zip`（server、web/dist、scripts、`PaperFlow.cmd` / `PaperFlow.sh`、`DESKTOP.md` 等），解压后首次运行 `PaperFlow.cmd`/`PaperFlow.sh` 会执行 `npm ci --omit=dev` 并启动桌面启动器。本机无 docker 时容器文件仅做静态/语法校验，镜像构建需在有 Docker 的环境验证。

## 脚本

| 脚本 | 用途 |
|---|---|
| `scripts/smoke.mjs` | 端到端冒烟：导入 → 启动精读 → 等待 Agent |
| `scripts/agent-bridge.mjs` | Agent 接管 CLI |
| `scripts/mcp-server.mjs` | MCP stdio server（`npm run mcp`，8 个工具） |
| `scripts/desktop.mjs` | 桌面启动器（`npm run desktop`，Edge/Chrome 应用窗口） |
| `scripts/package-desktop.mjs` | 便携包打包（`npm run package:desktop` → `dist-desktop/*.zip`） |
| `scripts/export-check.mjs` | 导出自检（OOXML 良构、备份结构） |
| `scripts/shots.mjs` | 无头 Edge (CDP) 逐页截图 + 控制台错误收集 |
| `scripts/tex-check.mjs` | TeX 解析自检（摘要、数学符号、交叉引用） |
| `scripts/peek.mjs` | 打印任意 API 响应结构 |
| `scripts/export-ai-progress.mjs` | 兼容入口：触发 MathUniverse 单源同步（`buildAiProgress` / `syncMathUniverse` 薄封装） |
| `scripts/inject-mathuniverse.mjs` | 兼容入口：把台账同步进 `main.html` 内嵌 db-data + materials（同 `POST /api/mathuniverse/sync`） |

## 边界与限制

- **本机单用户、无登录鉴权**：服务默认只监听 `127.0.0.1`（容器场景可用 `HOST` 覆盖，但 `docker-compose.yml` 只做回环端口映射），依赖 Host 白名单（防 DNS rebinding）、跨站 `Sec-Fetch-Site`/`Origin` 校验与 CSP；不要暴露到公网，也不要多人共用。
- **备份是显式手动操作**：全库备份只在点击「下载全库备份」或请求 `GET /api/backup` 时生成（独立 worker 进程打包 + `paperflow.sqlite` 快照 + 凭据脱敏），系统不做定时备份；恢复按 zip 内 `RESTORE.md` / `restore.mjs` 执行。
- **Agent 模式需外部领取**：默认路由即 Agent（后台自动任务进入任务队列），运行停在 `waiting_agent` 时需由 `scripts/agent-bridge.mjs`、`POST /api/agent/next` 或界面提交结果推进；没有外部 Agent 时不会自动完成。有可用模型时，手动导入的论文与手动激活的运行/队列走 provider 直连；可在流水线对单个运行手动切回模型通道，或调用 `POST /api/agent/cleanup`（`handover:true` 可交还绑定运行）清理过期待认领任务并回收孤儿等待运行。每日材料速读在默认 Agent 模式下生成 `digest` 任务等待 Agent 领取；若无人领取且希望由 provider 直接消化，可显式设置 `tracker.agentOnly=false`（模型模式），采集完成即写入 `briefs` 并取消未认领的 `digest` 任务。
- **PDF 仅解析文本层（无 OCR）**：扫描件、纯图片 PDF 没有可提取文本，无法精读；请先转成带文本层的 PDF，或提供 TeX / 文本来源。
- **OpenAlex 匿名仅首页**：未填 API Key 时每个查询只能取第 1 页（游标翻页从第 2 页起返回 401「API key required for cursor paging」）；全量历史回填需在设置中填写免费 `tracker.openalexKey`，否则只覆盖首页并在覆盖审计页如实标注。
- **硬件 GPU 渲染未实测**：关系图谱使用 Canvas 2D + DOM 节点，无头 / 虚拟显示环境走软件渲染与降级路径（帧耗时降级阈值）；硬件 GPU 下的性能数据尚未验证。
- **运行时依赖 Node 的 `node:sqlite` 实验 API**：要求 Node ≥ 22.5；启动脚本用 `--disable-warning=ExperimentalWarning` 仅静默该实验告警，其余告警保留。升级 Node 大版本前先复跑 `npm test`、`npm run lint` 与公开仓探针。

### 评估后明确不做的处置（2026-12-22）

- **不拆分 `server/api.mjs`**（当前 519 行、全部 REST 路由）：由路由契约测试（`test/routes.test.mjs`，91 条路由）与公开仓 HTTP 路由冒烟探针守护，拆分只会增加模块边界成本、无行为收益。
- **不做定时自动备份**：避免后台隐式产生大文件与凭据副本；备份保持用户显式触发，恢复流程文档化。
- **不做多用户 / 远程部署与登录鉴权**：与本地单机工具定位不符；当前安全边界依赖仅回环监听 + Host/Origin/CSP 校验。
- **不做 OCR / 扫描 PDF 视觉解析**：引入原生依赖且体积与维护成本高；短期由用户提供带文本层 PDF 或 TeX 源码替代，保留为后续拓展项。

## 架构

```
server/
  db.mjs            SQLite 唯一事实源（22 张业务表 + FTS5）
  http.mjs          路由 / multipart / SSE / fetch
  search.mjs        本地混合检索（FTS5 BM25 + 96 维哈希向量 RRF）与 RAG 问答
  ingest/           pdf.js · TeX · 导入去重
  llm/              多协议 Provider · 档位推断 · 降级链 · Agent 任务 · pricing（成本/预算）
  pipeline/         上下文编译器（预算 + 账本 + BM25）· 引擎（DAG/断点续跑/SSE）· 11 板块步骤
  skills.mjs        技能解析 → 工作流拆解 · 内置提示词
  tracker/          OpenAlex / arXiv / GitHub 发现源 · metasources（Crossref/S2/PubMed/DBLP/OpenReview）· 分诊 · 同期交卷 · 调度 · 精读队列
  mathuniverse.mjs  MathUniverse 展示单源同步（DB → main.html db-data + materials · overrides 覆盖层）
  export/           MD / JSON / HTML · 手写 OOXML（DOCX/PPTX）· BibTeX/CSV/RIS/Zotero · 备份
  api.mjs           全部 REST 路由
web/                React 18 + React Flow + d3-force + marked + pdf.js
scripts/            MCP server · 桌面启动器/打包 · Agent 桥 · 自检/截图/冒烟
```

扩展点：新增发现源只需在 `tracker/sources.mjs` 增加 `scanXxx` 并在 `runScan` 注册；新增技能导入后自动拆解为步骤节点；新增协议在 `llm/providers.mjs` 的 `PROTOCOLS` 注册。
