# chunks-knowledge-groups · 科学知识点关系与知识组发现

读取上游 **md-chunks-factual** 的知识产物 `<stem>-knowledge.jsonl`（分块 + 知识点 + 块内显式关系），用**统计分层混合抽样**广泛探索知识点之间的潜在科学联系，经 **LLM 成对关系验证**后构建关系图，并整合出 **3–5 点知识组**。本项目不做知识提取（上游完成）、不生成问题与答案（下游 chunks-q-factual / q-a-factual 完成）。

```
md-chunks-factual (3219，切分+知识提取)
        │  <stem>-knowledge.jsonl（必要） + <stem>-chunks.jsonl（可选上下文）
        ▼
【chunks-knowledge-groups (3221)：关系与知识组发现】
        │  relations/groups/candidates JSONL + statistics + audit/review md
        ▼
chunks-q-factual (3218) / q-a-factual (3220)
```

## 两阶段流水线

**阶段 A · chunk 整体概括配对**（`<stem>-chunk-knowledge.jsonl` 输入，产物 `chunk-pairing/` 过程量文件夹，中间结果）：
每 chunk 只用一段整体知识概括（holisticKnowledgePoint）。全组合相似度（embeddings 优先，未配置自动退回词法 jaccard）→ 阈值 τ 分高/低池 → 高池按相似度优先送 LLM 判定（retain / reject / uncertain，只输入两段概括）→ 保留组满配额或高池尽后低池随机无放回探索。动态配额：pairCap = ⌈ρ·min(Ca,Cb)⌉；单 chunk 出现上限 = ⌈γ·pairCap/本侧 chunk 数⌉，达到上限即时剪枝其剩余候选。判定与 embeddings 均按内容哈希缓存，重跑零成本。

**阶段 B · 知识点配对**（`<stem>-knowledge.jsonl` 输入，产物 `chunks-knowledge-groups/` 项目文件夹）：读取阶段 A 保留的 chunk 对内部知识点明细，节点级统计抽样 + LLM 成对关系验证 + 知识组发现（即下文全部机制）。

## 两种运行模式（两阶段通用）

| 模式 | 输入 | 配对空间 |
|---|---|---|
| **within-document** 教材内 | 一份 | 阶段 A：教材内全部 chunk 对（跳过相同源）；阶段 B：整本教材单一配对池 C(N,2) |
| **cross-document** 教材间 | 两份及以上 | 阶段 A：每两本教材一个组合独立配额；阶段 B：每个教材组合一层 |

> 抽样不分跨 chunk/章层，但每条候选/关系仍**逐对记录 chunk 来源**（nodeA/BChunkId、nodeA/BChunkIndex、chapterPair）与**是否跨 chunk / 跨章**（relationScope、crossChapter），下游可按这些字段过滤。scopeLevel 表示**关系来源范围**，与旧项目 L1/L2/L3 问题复杂度无关。

## 核心机制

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

# 阶段 B · 知识点配对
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

1. 选择模式（教材内 / 教材间）；
2. 扫描知识库目录后在**下拉框选择输入**（教材内：选中即设为唯一输入；教材间：逐个「添加为输入」≥2 份；也可直接填路径或点「选择文件…」浏览；会自动寻找配对的 `-chunks.jsonl` 上下文，同目录或 `<stem>-chunks/` 子目录两种布局）；
3. 点「预览候选总体」（零 LLM）：查看文档知识点数、理论配对数、各抽样层规模；
4. 配置抽样参数（seed / 通道权重 / 目标数 / 预算）后「开始发现」；运行中显示候选抽样数、模型验证数、有效关系数（三者严格区分）、各层覆盖与 token 消耗；设置卡顶部的「简易流程速览」标注了每个参数负责的阶段与任务；
5. 完成后「浏览」：按教材/章节/scope/判定/关系类型/通道/置信/审阅状态筛选关系与知识组，逐条人工审阅（接受 / 拒绝 / 待验证 / 备注）。

## 输出文件（统一目录约定）

默认输出目录（`--out` / `outDir` 未指定时，见 `server/outdirs.js`）：

- **教材内**：`<教材文件夹>/chunks-knowledge-groups/`（输入位于 `md-chunks-factual/`、`md-clean/` 或旧版 `<stem>-chunks/` 内时，取其同级教材文件夹）；
- **教材间**：`<公共父目录>/cross book/chunks-knowledge-groups/<教材A__教材B>/`；
- **阶段 A 过程量**：以上项目文件夹下的 `chunk-pairing/` 子文件夹（旧版 `<run-name>-chunk-pairing/` 平铺布局仍可读取）。

阶段 B 产物文件（`chunks-knowledge-groups/` 下）：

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

每行一个 chunk：`{ schemaVersion, documentId, textbook, chunkIndex, chunkId, summary, sections{chapter,chapterPath,sectionPath,headings,part}, charLen, contentHash, quota, chunkOverview, knowledge[], relations[], extractionStatus, cached }`；`knowledge[]` 元素含 `id("K1")/proposition/knowledgeType/scientificSignificance/generalizability/quantitativeStatus/independentValue/sourceEvidence/keyEntities/keyVariables/keyProcesses`；`relations[]` 元素含 `source/target/relationship/relationType/direction/evidence/scope:"within_chunk"`。`extractionStatus` 为 failed/skipped 的行自动跳过计数。`-q-knowledge.jsonl`（chunks-q 问题侧产物）不会被误认。

内部节点 id = `<documentId>::<chunkId>::<knowledgeId>`（与下游 chunks-q 的 input 适配器同一约定），多教材全局唯一；不做语义合并——同文档 proposition 完全相同才确定性剔除（保留双方来源可审计）。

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
