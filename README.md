# chunks-knowledge-groups · 跨 chunk 科学知识综合发现

从教材不同 chunks 中发现有科学意义的联系，并产出**必须综合利用两个 chunk 知识才能成立的跨 chunk 综合知识点**。阶段 A 用 chunk 整体概括做低成本配对初筛；主流程 Stage 2–5 对每个保留对一次性输入双方**完整知识包**（整体概括 + 全部单块知识点 + 数学目标），LLM 识别真实桥接主题 → 生成综合知识点候选 → 独立 judge 七维度审核。旧节点级配对 + 3–5 点知识组保留为兼容探索模式。本项目不做知识提取（上游完成）、不生成问题与答案（下游完成）。

```
md-chunks-factual (3219，切分+知识提取)
        │  <stem>-chunk-knowledge.jsonl（阶段 A）+ <stem>-knowledge.jsonl（阶段 B）
        ▼
【chunks-knowledge-groups (3221)：跨 chunk 知识发现】
        │  阶段 A: chunk-pairing/ 保留对
        │  Stage 2–5: cross-chunk-synthesis/ 桥接主题 + 综合知识点 + 判定 + 审计
        │  兼容模式: relations/groups JSONL（旧节点级配对）
        ▼
chunks-q-factual (3218) / q-a-factual (3220)
```

## 流水线

**阶段 A · chunk 整体概括配对初筛**（`<stem>-chunk-knowledge.jsonl` 输入，产物 `chunk-pairing/` 过程量文件夹）：
每 chunk 只用一段整体知识概括（holisticKnowledgePoint）。全组合相似度（embeddings 优先，未配置自动退回词法 jaccard）→ 阈值 τ 分高/低池 → 高池按相似度优先送 LLM 判定（retain / reject / uncertain，只输入两段概括）→ 保留组满配额或高池尽后低池随机无放回探索。动态配额：pairCap = ⌈ρ·min(Ca,Cb)⌉；单 chunk 出现上限 = ⌈γ·pairCap/本侧 chunk 数⌉。判定与 embeddings 均按内容哈希缓存，重跑零成本。

**阶段 B 主流程 · 跨 chunk 综合知识点发现（Stage 2–5）**（`<stem>-knowledge.jsonl` + 阶段 A 保留对输入，产物 `cross-chunk-synthesis/` 子文件夹）：

| Stage | 内容 | 输入 |
|---|---|---|
| **Stage 2 关系分析** | 对每个保留对**一次性输入双方完整知识包**（holistic + 全部单块知识点含变量/过程/证据 + mathTargets 数学目标），从完整知识集合中识别真实跨 chunk 桥接主题（共同变量/共同机制/共同驱动/驱动-响应/互补焦点/方法联系/约束参数），每条主题必须落到双侧具体 K 节点 | 保留对 + 双方 chunk bundle |
| **Stage 3 二次筛选** | 同一次 LLM 调用内完成：retain（≥1 可信主题 + 双方实质贡献 + 值得尝试综合）/ reject（仅术语重合、强行拼接，记录拒绝原因）/ uncertain（机制或证据不足） | Stage 2 主题 |
| **Stage 4 综合生成** | 以桥接主题为引导生成 0..N 个综合知识点候选；双侧贡献必须可追溯到具体 K 节点；同 pair 内命题确定性去重；反事实检验（移除一侧后命题仍完整 → 不算综合） | Stage 3 retain 对 |
| **Stage 5 质量验证** | **独立 judge** 七维度审核（科学正确/双侧证据/真实整合/独立价值/命题质量/非重复/范围限制）+ 硬性条件强制（judge 虚报 qualified 但硬维度 fail → 代码强制 reject）；revise 至多 1 轮修订重审终局，不允许生成模型无限自我修改 | Stage 4 候选 |

**阶段 B 兼容模式 · 旧节点级配对**（`run-knowledge-groups.js` / Web「自动」阶段）：全书知识点统计抽样 + 成对关系验证 + 关系图 + 3–5 点知识组（保留为可选探索模式，不再作为主流程；详见下文「核心机制（兼容模式）」）。

## 两种运行模式（各阶段通用）

| 模式 | 输入 | 配对空间 |
|---|---|---|
| **within-document** 教材内 | 一份 | 阶段 A：教材内全部 chunk 对（跳过相同源）；Stage 2–5：阶段 A 保留对（同教材内） |
| **cross-document** 教材间 | 两份及以上 | 阶段 A：每两本教材一个组合独立配额；Stage 2–5：阶段 A 保留对（可跨教材） |

## 跨 chunk 综合发现的关键设计

- **严格区分三类产物**：chunk 对有联系（Stage 2 主题）≠ 能形成综合知识点（Stage 4 候选）≠ 值得独立保留（Stage 5 合格）。Stage 3 retain 只表示"值得尝试综合"，零候选、候选被拒均为合法结果，不设固定产出数量。
- **短 ID 全局还原**：模型只看到 K1/K2 等块内短 id，解析层全部还原为全局唯一 `nodeId`（documentId::chunkId::K1）；悬空/跨块引用被剔除并留档，绝不静默伪造。
- **证据逐字校验**：explicit 主题/候选证据必须逐字出现在该 chunk 语料（正文 + 该块知识点与数学目标的 sourceEvidence）中，否则自动降级 derived；judge 审核亦在语料上核对。
- **超长 inventory 不截断**：单次调用字符预算超限时自动把较大一侧切片分批覆盖 + 批间主题聚合去重，所有知识点恰好被分析一次（coverage 统计落盘），绝不静默丢弃后面的知识点。
- **三层内容寻址缓存**：assessment / synthesis / verdict（修订重审同样缓存），键含 inventoryHash、prompt md5、模型签名与策略版本（`cross-chunk-synthesis-v1`），改提示词或改策略自动失效；重跑全命中零 LLM 调用。
- **人工审阅独立**：`review-state.json`（键前缀 `synthesis:`）重跑不覆盖；审阅对象是综合知识点本身（accept/reject/mark_pending/note）。

## 核心机制（兼容模式：旧节点级配对）

1. **统计配对抽样**（替代旧项目"相似度排序 → Top-N 截断"）：
   - 三通道混合：`uniform_random` 50%（全空间均匀随机）+ `anchor_guided` 25%（共享实体/变量/过程锚点随机）+ `diversity` 25%（相似度分带，保中低相似带预算）；比例可配置。
   - 分层配额：每个非空抽样层最低探索量，剩余预算按 √剩余候选分配；动态调整只做有界加权（0.5–2.0），保留探索底线，不退化为接受率优化器。
   - 虚拟候选空间：理论配对数用公式计算（N(N-1)/2、ΣNi·Nj），抽样按需生成，从不物化全量 pair（300 节点 = 44850 对毫秒级可抽样）。
   - 无放回 + 固定 seed 可复现；候选记录完整抽样出处（通道/层/批次/seed/锚点/相似度带）。
2. **LLM 成对关系验证**：四判定 `explicit / derived / hypothesis / rejected`；受控 13 类关系类型；explicit 必须逐字证据（否则自动降级 hypothesis）；批间错误隔离；候选级缓存（内容哈希+提示词+模型+模式），重跑不重复计费；可选 judge 二次复核（过度因果/概念误解/方向错误/类比当物理）。
3. **关系图与知识组**：`source_explicit`（上游显式关系）+ `explicit` + `derived` 为验证边；`hypothesis` 独立保存不混淆。组候选只从验证边发现（路径/汇聚/发散/反馈环，3–5 点），子图签名去重 + 每枢纽组数上限；LLM 整合验证要求节点必要性、共同机制、超越配对的价值；跨教材组必须 ≥2 个 documentId。
4. **产物与审计**：全部被验证候选（含 rejected）落盘，统计观察值与估计值分开，停止原因如实记录；`audit.md` 可回答"为何被抽中/为何通过/为何拒绝/为何成组"。

## 运行

```bash
npm start          # http://localhost:3221（PORT=xxxx 可换）
npm test           # 离线自测（不联网、不调 LLM）
npm run e2e        # 端到端（本地 mock LLM，完全离线）
```

模型配置在设置页（primary / judge，OpenAI 兼容接口），保存在 `server/state.json`（含 API Key，已 gitignore，勿提交）。设置页支持「从其他项目迁移模型设置」：自动检测同级项目（md-chunks-factual / chunks-q-factual / q-a-factual 等）的 `server/state.json`，按槽位映射导入 endpoint / API Key / 模型 ID / temperature / maxTokens。

### CLI

```bash
# 阶段 A · chunk 整体概括配对（教材间，多本）
node scripts/run-chunk-pairing.js --mode cross-document \
  --input /path/to/A-chunk-knowledge.jsonl \
  --input /path/to/B-chunk-knowledge.jsonl \
  --seed 20261213 --threshold 0.35 --rho 1.5 --gamma 1.5

# 教材内（单本）
node scripts/run-chunk-pairing.js --mode within-document --input /path/to/A-chunk-knowledge.jsonl

# 阶段 B 主流程 · 跨 chunk 综合知识点发现（Stage 2–5）
node scripts/run-cross-chunk.js \
  --stage1 "/path/to/<教材>/chunks-knowledge-groups/chunk-pairing" \
  --input "/path/to/<教材>/md-chunks-factual/<stem>-knowledge.jsonl" \
  --lowest 5        # 只跑初筛保留对中相关性最低的 5 组（实验弱关联）
# 其他过滤：--top N（最高相似 N 对）/ --pairs <pairId,...> / --chunk-pairs <A:B,...> / --limit N
# 可选：--judge-model <id>（Stage 5 独立审核模型）/ --budget <tokens> / --force / --run-name
# --input 缺省时从 --stage1 的 manifest 自动推导同目录 -knowledge.jsonl

# 阶段 B 兼容模式 · 旧节点级配对
# 教材内
node scripts/run-knowledge-groups.js \
  --mode within-document \
  --input /path/to/book-knowledge.jsonl \
  --out /path/to/output

# 教材间（多本）
node scripts/run-knowledge-groups.js \
  --mode cross-document \
  --input /path/to/book-A-knowledge.jsonl \
  --input /path/to/book-B-knowledge.jsonl \
  --out /path/to/output

# 常用可选参数
#   --seed 20261207 --target-accepted 40 --target-groups 6 --max-checks 400
#   --batch-size 24 --pair-batch 8 --run-name <name> --force
#   --groups=false --review=true
#   --endpoint <url> --api-key <key> --model <id>   （覆盖 primary 模型；默认读 state.json）
```

Web 与 CLI 调用同一套核心 pipeline（`server/pipeline.js`）。

## 任务区用法

1. 选择模式（教材内 / 教材间）与**运行阶段**：
   - **自动**：输入 `-chunk-knowledge.jsonl` → 阶段 A 初筛；输入 `-knowledge.jsonl` → 旧节点级配对（兼容模式）；
   - **跨 chunk 综合知识点发现（Stage 2–5）**：额外填写 Stage 1 保留对路径（留空 = 输出目录下 `chunk-pairing/`），可选 pair 过滤（相关性最低/最高 N 对、指定 pairId / chunk 对、上限）；「查看 Stage 1 保留对（零 LLM）」可先预览将处理哪些对及其 bundle 可用性。
2. 扫描知识库目录后在**下拉框选择输入**（教材内：选中即设为唯一输入；教材间：逐个「添加为输入」≥2 份；会自动寻找配对的 `-chunks.jsonl` 与 `-chunk-knowledge.jsonl`）；
3. 点「预览候选总体」（零 LLM，兼容模式）或「生成提示词预览」（零 LLM 实例化全部 9 条提示词，含 Stage 2–5 真实 payload 样例）；
4. 「开始发现」；运行中显示阶段进度（stage1_input / stage2_analysis / stage4_synthesis / stage5_qualification / stage5_revision）、各阶段计数与 token 消耗；
5. 完成后「浏览」：综合发现运行展示三层视图（合格知识点 → Stage 2/3 chunk 对判定 → 主题/候选/judge 判定），兼容模式展示关系/组列表；人工审阅（接受 / 拒绝 / 待验证 / 备注）独立保存于 `review-state.json`。

## 输出文件（统一目录约定）

默认输出目录（`--out` / `outDir` 未指定时，见 `server/outdirs.js`）：

- **教材内**：`<教材文件夹>/chunks-knowledge-groups/`（输入位于 `md-chunks-factual/`、`md-clean/` 或旧版 `<stem>-chunks/` 内时，取其同级教材文件夹）；
- **教材间**：`<公共父目录>/cross book/chunks-knowledge-groups/<教材A__教材B>/`；
- **阶段 A 过程量**：以上项目文件夹下的 `chunk-pairing/` 子文件夹（旧版 `<run-name>-chunk-pairing/` 平铺布局仍可读取）；
- **Stage 2–5 综合发现**：以上项目文件夹下的 `cross-chunk-synthesis/` 子文件夹（与旧阶段 B 产物、阶段 A 过程量并存，互不覆盖、互不改义）。

Stage 2–5 综合发现产物文件（`cross-chunk-synthesis/` 下）：

| 文件 | 内容 |
|---|---|
| `chunk-pair-assessments.jsonl` | Stage 2/3 全量关系分析与二次筛选：decision（retain/reject/uncertain）+ 每条桥接主题（类型/机制/双侧 K 节点全局 id/共同变量/证据与逐字校验/证据等级）+ 拒绝原因 + inventory 覆盖统计 |
| `synthesis-candidates.jsonl` | Stage 4 全部候选（含修订后版本，revisionOf 指向原版本、revisionRound 标记轮次）：命题 + 双侧贡献（K 点 id + 说明 + 证据）+ 整合机制 + 推理链 + 基础（explicit/derived） |
| `synthesis-verdicts.jsonl` | Stage 5 全部判定：verdict（qualified/revise/reject/uncertain）+ 七维度逐项结果 + judge 理由 + 硬性条件强制记录 |
| `qualified-knowledge.jsonl` | **最终合格综合知识点**：完整可追溯链（pair → bridge themes → 双侧 K 节点 → 证据 → judge 判定），含人工审阅状态 |
| `rejected-synthesis.jsonl` | 不合格/待定候选（结构化失败原因）+ 解析层剔除记录（含模型原始输出，供失败模式分析） |
| `statistics.json` | 四类统计对象分节：stage1/stage2Analysis/stage3Screening/bridgeThemes/stage4Synthesis/stage5Qualification + 修订重审计数 + token + 失败分类 |
| `audit.md` | 逐对完整链条，**先列输入的基本信息再给配对判断**：每对先展示双方整体知识概括全文 + 全部单独知识点（含数学目标），随后才是 Stage 1 初筛理由 → Stage 2 主题 → Stage 3 判定 → Stage 4 候选 → Stage 5 各维度与理由；后附合格知识点与全部剔除记录（人工审阅无需翻其他文件） |
| `review.md` | 人工审阅摘要（最终审阅对象是综合知识点本身） |
| `manifest.json` / `meta.json` | 运行概览 / 模型槽位（analysis/synthesis/judge）+ prompt md5 + 策略版本 |
| `review-state.json` | 人工审阅独立保存（键前缀 `synthesis:`），重跑不覆盖 |
| `cache/synthesis-assess-cache.jsonl` 等 4 个 | Stage 2/4/5/修订 内容寻址缓存（合并 JSONL；inventoryHash + promptMd5 + 模型签名 + 策略版本进键） |

阶段 B 兼容模式产物文件（项目文件夹根，`chunks-knowledge-groups/` 下）：

| 文件 | 内容 |
|---|---|
| `manifest.json` | 运行概览（输入/计数/停止原因） |
| `relations.jsonl` | **全部**被验证候选（accepted / hypothesis / rejected），含双命题、双方 chunk 来源（chunkId/chunkIndex）、是否跨章（crossChapter）、证据、桥接机制、复核与人工审阅状态 |
| `groups.jsonl` | 全部组候选验证结果（通过/拒绝），含成员角色与整合解释 |
| `candidates.jsonl` | 抽样记录（通道/层/seed/批次/相似度带/锚点）——解释每对为何进入验证 |
| `statistics.json` | 分层统计（理论 N_s / 已抽 n_s / 通过 k_s / 观察率 / 估计值 M̂）、跨章/同章与 scope 分布、通道与分带效果、token 用量、停止原因、导入问题 |
| `audit.md` | 完整审计：为何被抽中 → 来源 → 验证 → 通过/拒绝 → 成组 → 保留/拒绝 |
| `review.md` | 人工快速审阅（9 节：文献摘要/统计概览/教材内/教材间/显式/推导/假设/知识组/待复核） |
| `meta.json` | 模型、prompt md5、抽样配置、策略版本 |
| `review-state.json` | 人工审阅独立保存，重跑不覆盖 |
| `cache/pair-cache.jsonl` / `cache/group-cache.jsonl` | 候选级/组级 LLM 缓存（合并 JSONL，按 `cacheKey` 索引；不再产生 `pair-<key>.json`/`group-<key>.json` 单文件；旧单文件只读兼容；重跑续跑不重复计费） |
| `parts/batches.jsonl` | 逐批落盘（合并 JSONL，每行一个批次含 `batchFile`；不再产生 `batch-NNNN.json` 单文件；旧单文件只读兼容；中断恢复，成功后保留供运行中浏览） |

## 输入契约（md-chunks-factual）

**阶段 B（`-knowledge.jsonl`，Stage 2–5 与兼容模式共用）** 每行一个 chunk：`{ schemaVersion, documentId, textbook, chunkIndex, chunkId, summary, sections{chapter,chapterPath,sectionPath,headings,part}, charLen, contentHash, quota, chunkOverview, knowledge[], mathTargets[], relations[], extractionStatus, cached }`；`knowledge[]` 元素含 `id("K1")/proposition/knowledgeType/scientificSignificance/generalizability/quantitativeStatus/independentValue/sourceEvidence/keyEntities/keyVariables/keyProcesses`；`mathTargets[]` 元素含 `id("M1")/type/statement/equations/variables/assumptions/applicability/derivationSteps/linkedPoints/sourceEvidence`（Stage 2 分析载荷一并输入，定量目标不被丢弃）；`relations[]` 元素含 `source/target/relationship/relationType/direction/evidence/scope:"within_chunk"`。`extractionStatus` 为 failed/skipped 的行自动跳过计数。`-q-knowledge.jsonl`（chunks-q 问题侧产物）不会被误认。

**阶段 A（`-chunk-knowledge.jsonl`）** 每行一个 chunk：`holisticKnowledgePoint / keyConcepts / sections / contentHash / extractionStatus`（无 knowledge[] 明细）。Stage 2–5 的整体概括优先取自该文件，缺失时回退 `chunkOverview.mainPurpose` 并在 issues 留痕。

内部节点 id = `<documentId>::<chunkId>::<knowledgeId>`（与下游 chunks-q 的 input 适配器同一约定），多教材全局唯一；模型只接触块内短 id，落盘前全部还原为全局 id。不做语义合并——同文档 proposition 完全相同才确定性剔除（保留双方来源可审计）。

## 推荐验证路径（真实教材）

```bash
# 测试 A：教材内（先小后大）
node scripts/run-knowledge-groups.js --mode within-document \
  --input "/Users/xsc/d/try/MarineCarbonBGC/Middleburg2019_book_marineCarbonBGC-knowledge.jsonl" \
  --seed 20261207 --target-accepted 30 --max-checks 200

node scripts/run-knowledge-groups.js --mode within-document \
  --input "/Users/xsc/d/try/Coastal Dynamics/bosboomAndStive_coastalDynamics-processed-knowledge.jsonl" \
  --seed 20261207 --target-accepted 40 --max-checks 400

# 测试 B：教材间（海洋生物地球化学 × 海岸动力学）
node scripts/run-knowledge-groups.js --mode cross-document \
  --input "/Users/xsc/d/try/MarineCarbonBGC/Middleburg2019_book_marineCarbonBGC-knowledge.jsonl" \
  --input "/Users/xsc/d/try/Coastal Dynamics/bosboomAndStive_coastalDynamics-processed-knowledge.jsonl" \
  --seed 20261207 --target-accepted 25 --max-checks 250

# 测试 C：抽样策略对比——同输入同预算，改 seed 跑三次 + 关闭通道改纯随机
#   对比 statistics.json 的 accepted/hypothesis/rejected、分章覆盖、低相似带有效关系数、每条有效关系 token 成本；
#   并人工审阅部分结果（不能只靠模型自评）。
```

判定结果后请人工审阅 `review.md` / 浏览页，重点检查：hypothesis 是否标注推测、跨教材桥接机制是否真实、`structural_analogy` 是否被误当物理机制相同。

## 迁移说明

以 `chunks-q-factual` 为代码基础（详见 `docs/migration-report.md`）：复用其 LLM 客户端/设置/Job/Web 框架与校验器思路；**替换**其"相似度 Top-N"候选入口为统计抽样；**删除**全部问题生成业务（Step 7–10、Q 检查、格式自查、重合度、追问、GA 视角等）；知识提取不再属于本项目（上游 md-chunks-factual 负责）。

## 端口约定

| 项目 | 端口 |
|---|---|
| md-chunks-factual | 3219 |
| chunks-q-factual | 3218 |
| q-a-factual | 3220 |
| **chunks-knowledge-groups（本项目）** | **3221** |
