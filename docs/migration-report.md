# 迁移报告：chunks-q-factual → chunks-knowledge-groups

日期：2026-12-07 · 基准：`chunks-q-factual` 工作区（HEAD 7545c91 + 用户未提交重构）· 产出：独立项目 `chunks-knowledge-groups`（零外部依赖，端口 3221）

## 1. 重要的基准变化说明

探索期间发现 chunks-q-factual 工作区存在**用户未提交的重构**：`server/complexity.js`、`server/knowledge.js`、`server/pipeline.js` 已删除，新增 `server/generation.js` 与 `server/input/`（知识提取职责移至上游 md-chunks-factual，chunks-q 转为纯问题生成器）。这与迁移指令的前提一致（"上游已经负责知识提取"）。本项目以工作区现状 + git 历史中的十步架构（`generatePairwiseCandidates` 等）为共同基准；迁移指令中引用的旧模块以 git 历史版本为准。

另发现两个与指令文档不一致、以**真实上游数据为准**修正的点：

1. `-knowledge.jsonl` 每行为 `{schemaVersion, documentId, textbook, chunkIndex, chunkId, summary, sections{...}, charLen, contentHash, quota, chunkOverview, knowledge[], relations[], extractionStatus, cached}`（已按 md-chunks-factual `server/knowledge-pipeline.js buildKnowledgeRow` + 本地两份真实样例双重验证）；`knowledge[]` 元素用 `id`（非 knowledgeId）、`proposition`（非 text）。
2. 可选 `-chunks.jsonl` 存在两种真实布局：同目录 `<stem>-chunks.jsonl` 与子目录 `<stem>-chunks/<stem>-chunks.jsonl`（Coastal Dynamics 为后者），扫描器两种都支持。

## 2. 复用清单（原样或近原样）

| 模块 | 来源 | 说明 |
|---|---|---|
| `server/llm.js` | 原样复制 | OpenAI 兼容直连、token 统计、preflight、模型列表 |
| `server/llm-util.js` | 原样复制 | LLM 输出 JSON 提取/修复/思维链剥离 |
| `server/util.js` | 原样复制 | HTTP/模板替换/并行/截断 |
| `web/vendor/katex/` | 原样复制 | 本地公式渲染 |
| `server/kgutil.js` | 改写自 `qutil.js` | 保留 normText/verifyEvidence/seededShuffle/batchesOf，新增 mulberry32 PRNG、pairKey/candidateId/relationId/groupId 构造；删除问题侧函数（autoEvidence/premiseAppendix/questionChunkContent/splitSentencesProtected） |
| `server/state.js` | 结构复用 | 白名单深合并 + 类型收敛；业务键全部换为抽样/验证/组设置；模型签名约定与用户新 `generation.js` 一致 |
| `server/index.js` | 骨架复用 | 静态服务 + 单任务异步 job（jobId/1s 轮询/AbortController 停止/409 互斥）+ `/api/list-dir` 弹窗 + `/api/test-model` `/api/list-models` `/api/settings` `/api/prompts` `/api/open-dir` |
| `web/` 前端 | 模式复用 | api() 封装、防抖自动保存、服务端目录弹窗、卡片布局、启动前强制同步设置；页面内容全新（任务/运行状态/结果浏览筛选/人工审阅/设置/日志） |
| `scripts/e2e-mock-llm.js` | 模式复用 | 本地 mock OpenAI 服务按提示词角色标记路由阶段 |
| `server/promptlibrary.js` | 结构复用 | 模板+占位符+启用状态只读库；**新增**「恢复默认=改 prompts.js 常量」约定（本项目全部内置、单一事实源，selftest 守护同源） |
| `server/reviewops.js` | 思路复用 | 人工审阅动作 + 独立 `review-state.json`（旧项目把审阅写回问题行；本项目改为独立状态文件 + 回写 jsonl 行，重跑不覆盖） |

## 3. 重写清单（保留思路、换掉语义与数据源）

| 新模块 | 替代/灵感来源 | 重写内容 |
|---|---|---|
| `server/knowledge-input.js` | 旧 `pipeline.loadChunksInput` + 旧 Step 1 | **不做知识提取**；读取校验上游 `-knowledge.jsonl`（failed/skipped 跳过、坏行记录、悬空/重复显式关系处理）、可选 chunks 上下文与 contentHash 对齐校验 |
| `server/nodes.js` | 旧 inventory 结构 | 节点 id = `documentId::chunkId::knowledgeId`（与用户新 `input/knowledge-adapter.js` 同约定）；确定性 proposition 去重（保留来源）；不做语义合并 |
| `server/pair-space.js` | **替换** `complexity.generatePairwiseCandidates`（相似度评分→排序→slice(4N)） | 虚拟候选总体：分层计数公式 + 加权叶子块 + 组合数 unrank，按需生成不物化；教材内 S1/S2/S3（章节邻近按 chapterPath 序）、教材间每组合一层 |
| `server/similarity.js` | 旧 anchor/jaccard | 相似度降级为辅助特征：diversity 分带 + 锚点倒排索引随机抽样（不再是入口门槛）；可选 OpenAI 兼容 embeddings，缺特征自动退回词法（修复了旧 tokenSet 先归一化后分词导致整串单 token 的实现缺陷） |
| `server/sampler.js` | 全新（指令 §6） | 三通道混合 + 分层配额 + √剩余分配 + 有界动态调整 + explorationFloor；无放回/可复现/携带已验证；停止条件五类；每条候选记录完整抽样出处 |
| `server/participation.js` | 旧 Step 2 个体可问性评估 | 判定目标改为关系参与角色（core/supporting_only/exclude）；不得因独立问答价值低剔除；批次失败按 supporting 兜底 |
| `server/prompts.js` | 全新 5 条 | 参与度评估/成对验证/关系复核/组整合/组复核；四判定 explicit/derived/hypothesis/rejected；13 类受控关系类型；教材间模式指令；证据严格性共用块；`{{mode_directive}}` 与运行时拼接（预览同一 builder） |
| `server/validate-pairs.js` | 旧 Step 4 | 批量验证 + 错误隔离 + 重试；evidence 逐字校验（chunk 正文或节点自身证据）；explicit 无证据自动降级；judge 复核（confirm/downgrade/revise/reject）；候选级缓存 key = 双节点内容哈希+prompt md5+模型签名+模式+策略版本+chunk 上下文哈希+缓存版本 |
| `server/graph.js` | 旧 `buildRelationshipGraph` | 边来源分层：source_explicit > explicit > derived（同 pair 去重优先级）；hypothesis 独立集合默认不入图 |
| `server/groups.js` | 旧 Step 5 `generateMultiGroupCandidates` | 保留路径/汇聚发散 DFS；新增反馈环检测、共同机制/多过程耦合提示、每枢纽组数上限、组间重合度（≥0.8 跳过）、子图签名去重 |
| `server/validate-groups.js` | 旧 Step 6 | 判定目标改为整体性/共同机制/节点必要性/非罗列/矛盾；剥离 question_value/distinct_from_pairwise_questions；结构性下限（≥3 节点 ≥2 边）不满足即拒绝不降级；跨教材组须 ≥2 documentId；组级缓存 + 可选 judge 复核 |
| `server/pipeline.js` | 旧 `pipeline.processDocument` | 全新编排：装载→参与度→虚拟空间→多轮"抽样-验证"→图/组→整合验证→落盘；多轮续抽（组目标未达且有池）；断点续跑（上一轮 verdicts/candidates 携带、未完成候选优先续验） |
| `server/outputs.js` | 旧产物写盘 | `<run-name>-kg/` 布局：relations（含 rejected 全量）/groups/candidates/statistics（观察 vs 估计分开）/manifest/meta（prompt md5/策略版本）/review-state |
| `server/audit.js` / `review.js` | 旧审计/审阅框架 | 内容全新：audit 按"为何抽中→来源→验证→判定→成组→保留/拒绝"链路；review 9 节结构（指令 §11） |
| `server/scanner.js` | 旧 scanner | 改扫 `-knowledge.jsonl`（**甄别排除 `-q-knowledge.jsonl`**）；双布局配对 chunks；`<run-name>-kg/` 产物路径契约 |
| `scripts/run-knowledge-groups.js` | 旧 run-files/run-knowledge | CLI：--mode/--input 可重复/--out/--seed/--target-*/--max-checks/--endpoint 覆盖；与 Web 同一 pipeline |

## 4. 删除清单（问题生成专用，全部未迁移）

- Step 7/8/9 三分支问题生成、`normalizeGenerated` 问题行、GA 三视角与 math 轨（`ga.js` 整个）、`PERSPECTIVE_PLANNING_PROMPT_EN` 等旧路径提示词
- 系列合并、多轮追问（FOLLOWUP）、Q 检查、LLM/规则格式自查、块内/跨块重合度、抽样对比、自查修正（selfcorrect/correction/overlapcheck）
- `pipelineref.js` 十步参考文件、`statusfile.js` 问题状态表、旧 `-q*.jsonl` 产物契约（`toQuestionRow`、`byComplexity`、`pairwiseQuestionWorthy` 等）
- 旧 Step 1 知识提取提示词与 `normalizeInventory`/配额（上游负责）
- 旧 state.json 未复制（内含明文 API key）；新项目 `.gitignore` 自己的 state.json

## 5. L1/L2/L3 语义替换对照

| 旧语义 | 新语义 |
|---|---|
| `complexityLevel 1/2/3`（问题复杂度） | `scopeLevel 1/2/3`（关系来源范围：within_chunk / within_document / cross_document）+ `structureLevel`（pair / multi）两个独立维度 |
| `pairwiseQuestionWorthy / questionValue` | 删除；改 `integrationValue`（后续组整合潜力）与 `decision`（explicit/derived/hypothesis/rejected） |
| `individualQuestionEligible` | `relationshipRole`（core/supporting_only/exclude，supporting 默认参与） |
| `relation_exists/graph_eligible` | 四判定 + 受控 `relationType/direction/bridgeEvidenceType` |
| L1 individual / L2 pairwise / L3 multi 生成计划 | 不存在生成计划；组候选 = 图子结构（groupId），关系 = 验证边（relationId） |

## 6. 验证结果

- `npm test`（离线自测）：**110 通过 / 0 失败**——输入契约（坏行/缺字段/重复/状态分支/多文档冲突）、总体计数守恒（含 300 节点不物化）、抽样（同 seed 复现/无放回/跨教材约束/通道/分带/停止条件/携带已验证）、LLM 校验器（四判定/缺项抛错/证据降级/复核/组结构性下限）、图与组边界、产物行构造、提示词单一事实源、扫描器甄别、真实样例契约（两份本地教材）。
- `npm run e2e`（mock LLM）：**26 通过 / 0 失败**——教材内全链路产物断言、教材间约束、断点续跑缓存命中（二次运行 tokens 调用大幅下降）、人工审阅跨重跑保留、验证全失败时 partial 如实不崩溃、真实教材（MarineCarbonBGC，7 块 67 点）小预算冒烟。
- Web 冒烟：`/api/info` `/api/settings` `/api/scan` `/api/preview-population`（67 点 → 2211 对，三层 349/719/1143 守恒）`/api/browse` `/api/review` `/api/prompts` `/api/prompt-preview`（零 LLM 实例化 5 条提示词）全部通过；CLI 冒烟（真实教材 + mock endpoint）exit 0。
- 上游回归：md-chunks-factual `npm test` 181 通过、工作区无变动；chunks-q-factual 工作区无变动（其 `npm test` 当前失败系用户未提交重构删除了 selftest 依赖的旧模块所致，与本项目无关，未代为修复）。

## 7. 已知边界与后续建议

- 估计值 `M̂ = N_s·k_s/n_s` 在动态调整轮次为近似（各层 dynamicFactor 已记录）；如需严格设计权重估计，可在统计中记录逐轮抽样概率并改用 Horvitz-Thompson。
- hypothesis 组探索（假设型知识组单独成图）当前仅保存假设边，未默认展开成组探索；如需可开启 `includeHypothesis` 通道。
- 测试 C（新旧抽样策略对比）的旧策略基线可临时借 chunks-q-factual git 历史中的 `generatePairwiseCandidates` 复现；对比口径见 README「推荐验证路径」。
