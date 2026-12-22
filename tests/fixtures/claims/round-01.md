# 对外承诺投影（claims）

> 来源仅限用户可见文本：`README.md` 与 UI 文案（`web/src/**` 中用户可见字符串）。每条落成一个能变红的谓词；内部文档（`docs/`）不作为来源。
> 本表是投影，不是文档副本；席位如怀疑有承诺漏提，按 TPIR §2.5 在 C 席提出。

| claim_id | 承诺原文（节选） | 定位 | 可判定谓词 | 对应格 / 期望 |
|---|---|---|---|---|
| CL-01 | 要求：Node ≥ 22.5（内置 `node:sqlite`，启动脚本已带 `--no-warnings`） | `README.md:16` | `package.json` 声明 `engines.node` 要求 ≥22.5 且 `start` 脚本带 `--no-warnings`（或 README 与脚本一致） | M15 期望一致 |
| CL-02 | `npm start` 启动 `http://127.0.0.1:3000`（端口占用时自动递增） | `README.md:13` | 默认端口 3000；监听 EADDRINUSE 时递增重试并最终可用 | M12 期望成立 |
| CL-03 | `/run/:id` 工作流：3 阶段 × 18 节点，SSE 实时状态；重试/取消/跳过可用 | `README.md:25` | 工作流节点数=18；取消后的运行不得继续执行；重试/跳过不得与在途执行双跑 | M07、M18 期望成立 |
| CL-04 | `/graph` 关系图谱：语义 / 模型判定相关 / 引用 / 共享标签 / 同期交卷 五类边；默认隐藏孤立节点（可切换）；滚轮缩放 | `README.md:27` | API 与前端 kinds 均含五类（含 burst）；默认隐藏孤立节点可切换；滚轮缩放存在 | M16 期望成立 |
| CL-05 | `/exports` 导出中心：单篇 MD / JSON / HTML / DOCX / PPTX；批量 BibTeX / CSV / JSON；全库备份 zip | `README.md:28` | 路由与导出函数存在，输出可解析且内容正确 | M05 期望成立 |
| CL-06 | 多 Provider、多协议：`openai`、`anthropic`、`gemini` | `README.md:33` | `PROTOCOLS` 含三种协议且请求形状区分 | M03 期望成立 |
| CL-07 | 自动高低档调度：11 个板块节点走高档链（高→中→低降级），映射/评审/关系节点走低档链（低→中→高）；按上下文窗口重编译 | `README.md:35` | 节点→档位路由符合描述；每模型按窗口编译 | M03 期望成立 |
| CL-08 | 无模型 → Agent 接管：每个 LLM 节点生成自包含任务包，运行进入 `waiting_agent` 并释放并发槽 | `README.md:41` | 进入 waiting_agent 时释放并发名额，提交后恢复；任务包自包含 | M07、M08 期望成立 |
| CL-09 | `agent-bridge.mjs next` 领取任务（指令落盘 `D:/Agent/.tmp/paperflow/tasks/<id>.md`）；`submit` 与模型输出走相同校验；HTTP `GET /api/agent/next`、`POST /api/agent/tasks/:id/submit`；界面可复制指令、粘贴结果 | `README.md:44-45,48`、`web/src/pages/Settings.jsx:192-201` | 脚本与路由存在；submit 执行与模型输出同一校验；UI 面板可提交 | M08 期望成立 |
| CL-10 | 链接导入：`arxiv.org/abs/*`、arXiv PDF、DOI、OpenAlex 链接（自动抓元数据 + PDF + TeX 源码包，无需代理） | `README.md:52` | 四类链接均可解析；不依赖代理 | M06 期望成立 |
| CL-11 | TeX 源码：zip / tar.gz / 单 `.tex`；主文件只认 `.tex` 且 `\documentclass` 在非注释行；源码首行含 `arXiv:xxxx.xxxxx` 自动识别号；库里已有同一篇则挂源码不重复建档；没有则联网补全元数据（离线退回仅解析源码） | `README.md:54` | 上述分支均实现；已有同 arXiv 号不重复建档 | M11 期望成立 |
| CL-12 | 全量回填是幂等的：已入库的候选走快速去重，重复点击不会产生重复记录 | `README.md:60` | 重复调用回填对同一候选不插入重复行 | M11 期望成立 |
| CL-13 | 断点续跑：服务重启自动恢复未完成运行（已完成节点不重跑，文档从缓存加载）；等待 Agent 的节点会从头重跑，旧的待处理任务作废并重新生成 | `README.md:72` | 启动调用恢复逻辑；waiting_agent 重置且旧任务失效 | M09 期望成立 |
| CL-14 | 多 Agent 并行领取：`GET /api/agent/next` 带租约的原子领取——写 `claimed_at`，20 分钟内其他 Agent 不拿到同一任务；掉线租约到期后任务自动重新发放；多 Agent 安全 | `README.md:74` | 租约=20 分钟；领取原子；到期重发；submit 校验领取者 | M08 期望成立 |
| CL-15 | `tracker.schedule.autoDeepRead`（默认开）自动把已确认论文按并发 2 排入精读队列；`deepReadScope` 默认 `hub`（只精读集合仓库条目），`all` 才轮到机构署名论文 | `README.md:76` | 默认值与队列筛选逻辑符合 | M11 期望成立 |
| CL-16 | 首次「全量回填历史」；之后每日 `09:00` 定时增量扫描（回看 21 天）；三级分诊 `confirmed / rejected / needs_review`，理由可审计 | `README.md:87` | 调度时间、回看窗口、分诊取值符合 | M09 期望成立 |
| CL-17 | `tracker.githubToken` Token 只发往 `api.github.com`，界面只回显 `******` | `README.md:100` | Authorization 头只出现在 `api.github.com` 请求；界面不回显真实 Token | M14 期望成立 |
| CL-18 | 集合仓库条目与论文 1:1 建档（`papers.import_type='hub'`，集合 `tracker-ai` / `ai-breakthrough`），重扫幂等、不覆盖手改状态 | `README.md:102` | 重扫后手改状态保留、不重复建档 | M11 期望成立 |
| CL-19 | 启动时写入 13 个已核查事件（表 `tracker_events`） | `README.md:108` | 启动 seed 写入 13 条且幂等 | M09 期望成立 |
| CL-20 | 每日扫描里，超过 48 小时没复核的事件会自动排队复核任务（`eventAutoVerify` 默认开）；提交后写回；页面上超过 48 小时未复核的事件「复核于 …」标黄 | `README.md:116` | 超过 48h 触发且去重；提交写回；UI 标黄条件与 48h 一致 | M09 期望成立 |
| CL-21 | 外部 Agent 并行精读：`PAPERFLOW_PAPERS=<id,…> node scripts/agent-bridge.mjs next` 只领取指定论文的任务（`GET /api/agent/next?papers=…`），多个 Agent 各管一篇互不干扰 | `README.md:120` | `papers` 过滤生效且不干扰其他任务 | M08 期望成立 |
| CL-22 | 单篇：Markdown（`---` 分页）、JSON（完整 reading）、HTML（独立网页）、DOCX、PPTX（板块→页）；批量：BibTeX / CSV / JSON；全库备份 zip（`manifest.json` + 全部表 + PDF/TeX） | `README.md:124` | 各导出内容正确；备份包含全部业务表与 PDF/TeX 并带 manifest；HTML 独立可用 | M04、M05 期望成立 |
| CL-23 | `db.mjs` 为 SQLite 唯一事实源（19 表 + FTS5）；前端 React 18 + React Flow + d3-force + marked + pdf.js | `README.md:141,150` | 实际表数量/依赖与描述一致 | M03、M15 期望一致 |
| CL-24 | 设置页模型说明：「全链失败则生成 Agent 任务」 | `web/src/pages/Settings.jsx:43` | 非直连运行在模型链全部失败时生成 Agent 任务（或修正文案） | M03 期望成立 |
| CL-25 | 设置页备份说明：备份「含 SQLite 数据库、全部 PDF/TeX 文件与导出目录」；批量精读「最多 2000 篇」 | `web/src/pages/Settings.jsx:211-212` | 备份 zip 内容与说明一致；2000 篇上限实际生效（或修正文案） | M03、M04 期望成立 |
| CL-26 | 主题/交互承诺：`/library` 支持 FTS5 检索、分面筛选、批量精读/导出/分类/删除、卡片/表格视图；`/library/:id` 展示 11 板块解读 + 页码证据跳转、PDF 阅读器、运行历史、关系、追踪信息、编辑、导出 | `README.md:23-24` | 对应 UI 与 API 行为与描述一致；跨页批量操作不丢数据 | M01、M02 期望成立 |

## 未纳入 claims 的说明

- 内部文档（`docs/`）、`AGENTS.md`、代码注释与 CHANGELOG 类内容不属于行为承诺来源；不作为 finding 的期望。
- 已知限制类文字（如「精度有限约 20%」「Lean 代码本身无法当论文精读」「绝对零遗漏无法保证」）按其原意视为已声明限制，不要求"无缺陷"，但若实现比声明更差仍构成承诺不一致。
- 纯风格偏好（命名/排版/措辞）不进入 claims。
