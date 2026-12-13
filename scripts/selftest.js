#!/usr/bin/env node
"use strict";

/**
 * 离线自测（npm test）：不联网、不调用 LLM。被测对象是纯函数与校验器。
 * 端到端（mock LLM HTTP 服务）见 scripts/e2e-mock-llm.js（npm run e2e）。
 *
 * 覆盖（迁移指令 §16）：
 *   输入契约（正常/异常/重复/状态分支/多文档冲突/重复输入）
 *   候选总体（理论计数/分层/范围约束/剔除/大 N 不物化）
 *   抽样（可复现/无放回/跨教材约束/覆盖/通道/band/停止条件/携带已验证）
 *   LLM 输出校验器（explicit/derived/hypothesis/rejected/缺项/无效枚举/证据降级/复核）
 *   组（最小规模/结构/去重/枢纽上限/假设边隔离/跨教材约束）
 *   产物与回归（jsonl 行构造/审阅应用/提示词单一事实源/扫描器甄别）
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = "") {
  if (cond) {
    passed++;
  } else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function checkThrows(name, fn, expect) {
  try {
    fn();
    check(name, false, "未抛错");
  } catch (e) {
    check(name, !expect || String(e.message).includes(expect), expect ? `错误信息不含 "${expect}"：${e.message}` : "");
  }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "kg-selftest-"));
}

// ---------------------------------------------------------------------------
// 测试数据构造
// ---------------------------------------------------------------------------

function knowledgeRow({ documentId, chunkIndex, chapter = "Chapter 1", section = "1.1", knowledge, relations = [], status = "success", textbook = "" }) {
  const chunkId = `chunk-${String(chunkIndex).padStart(3, "0")}`;
  return {
    schemaVersion: 1,
    documentId,
    textbook: textbook || documentId,
    chunkIndex,
    chunkId,
    summary: `${chapter} > ${section}`,
    sections: { chapter, chapterPath: [chapter], sectionPath: [`${section}: Section`], headings: [`${section} Heading`], part: null },
    charLen: 4000,
    contentHash: `hash-${documentId}-${chunkIndex}`,
    quota: 4,
    chunkOverview: { mainPurpose: `purpose of ${chunkId}`, scope: "scope", mainTopics: ["topic"] },
    knowledge,
    relations,
    extractionStatus: status,
    cached: false,
  };
}

function kp(i, { prefix = "K", doc = "", chunk = "" } = {}) {
  return {
    id: `${prefix}${i}`,
    proposition: `Knowledge point ${doc}${chunk}${i}: sediment transport depends on wave energy and grain size in coastal systems.`,
    knowledgeType: "mechanism",
    scientificSignificance: "high",
    generalizability: "general",
    quantitativeStatus: "qualitative",
    independentValue: true,
    sourceEvidence: [`Evidence sentence ${doc}${chunk}${i} appears verbatim in the chunk text.`],
    keyEntities: [`entity-${i % 5}`],
    keyVariables: [`wave-energy-${i % 3}`],
    keyProcesses: [`sediment-transport-${i % 2}`],
  };
}

function chunkKnowledgeRow({ documentId, chunkIndex, holistic, chapter = "Chapter 1", concepts = [], status = "success", contentHash = "" }) {
  return {
    schemaVersion: 1,
    documentId,
    textbook: documentId,
    chunkIndex,
    chunkId: `chunk-${String(chunkIndex).padStart(3, "0")}`,
    chunkKind: "framing",
    sections: { chapter, chapterPath: [chapter], sectionPath: [], headings: [], part: null },
    charLen: 3000,
    contentHash: contentHash || `h-${documentId}-${chunkIndex}`,
    holisticKnowledgePoint: holistic,
    keyConcepts: concepts,
    extractionStatus: status,
    cached: false,
  };
}

function writeChunkKnowledgeFile(dir, name, rows) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  return file;
}

function writeKnowledgeFile(dir, name, rows) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  return file;
}

// ---------------------------------------------------------------------------
// 1. 输入契约
// ---------------------------------------------------------------------------

function testInputs() {
  console.log("① 输入契约");
  const dir = tmpDir();
  const k1 = [kp(1), kp(2), kp(3)];
  const k2 = [kp(4), kp(5)];
  const k3 = [kp(6, { doc: "B" })];
  const good = writeKnowledgeFile(dir, "bookA-knowledge.jsonl", [
    knowledgeRow({ documentId: "bookA", chunkIndex: 1, knowledge: k1, relations: [{ source: "K1", target: "K2", relationship: "K2 governs K1", relationType: "causal", direction: "A_TO_B", evidence: [] }] }),
    knowledgeRow({ documentId: "bookA", chunkIndex: 2, chapter: "Chapter 2", knowledge: k2, relations: [{ source: "K4", target: "NOPE", relationship: "dangling", relationType: "causal", direction: "A_TO_B", evidence: [] }, { source: "K4", target: "K5", relationship: "dup later", relationType: "other", direction: "A_TO_B", evidence: [] }, { source: "K5", target: "K4", relationship: "dup reversed", relationType: "other", direction: "A_TO_B", evidence: [] }] }),
    knowledgeRow({ documentId: "bookA", chunkIndex: 3, knowledge: [], relations: [], status: "failed" }),
    knowledgeRow({ documentId: "bookA", chunkIndex: 4, knowledge: [], relations: [], status: "skipped" }),
  ]);
  const { loadKnowledgeFile, loadInputs } = require("../server/knowledge-input");

  const doc = loadKnowledgeFile(good, { stemHint: "bookA" });
  check("正常读取：成功块计数", doc.stats.successChunks === 2 && doc.stats.failedChunks === 2, JSON.stringify(doc.stats));
  check("正常读取：知识点计数", doc.stats.nodeCount === 5, String(doc.stats.nodeCount));
  check("正常读取：nodeId 命名空间", doc.nodes[0].nodeId === "bookA::chunk-001::K1", doc.nodes[0].nodeId);
  check("正常读取：悬空关系被拒", doc.explicitRelations.length === 2 && doc.issues.relationIssues.some((r) => r.kind === "dangling_node"), JSON.stringify({ n: doc.explicitRelations.length, issues: doc.issues.relationIssues }));
  check("正常读取：同块重复关系去重（方向无关）", doc.issues.relationIssues.some((r) => r.kind === "duplicate_relation"), "重复 K4-K5/K5-K4 应去重其一");
  check("正常读取：显式关系 provenance", doc.explicitRelations[0].provenance === "source_explicit" && doc.explicitRelations[0].scopeLevel === 1);
  check("正常读取：failed/skipped 行不产节点", !doc.nodes.some((n) => n.chunkId === "chunk-003" || n.chunkId === "chunk-004"));

  // 确定性去重：同文档同 proposition（不同 id）→ 后者剔除
  const dupFile = writeKnowledgeFile(dir, "dup-knowledge.jsonl", [
    knowledgeRow({ documentId: "dupdoc", chunkIndex: 1, knowledge: [kp(1), { ...kp(2), proposition: kp(1).proposition }] }),
  ]);
  const dupDoc = loadKnowledgeFile(dupFile, { stemHint: "dupdoc" });
  const { deterministicExcludes } = require("../server/nodes");
  const ex = deterministicExcludes(dupDoc.nodes);
  check("确定性去重：同文档重复 proposition 标记剔除（保留首个）", ex.size === 1 && [...ex.keys()][0].endsWith("::K2"), JSON.stringify([...ex.entries()]));

  // 缺 documentId/chunkId 回退
  const fallbackRow = { ...knowledgeRow({ documentId: "", chunkIndex: 7, knowledge: k3 }), documentId: "", chunkId: "" };
  const fbFile = writeKnowledgeFile(dir, "fallback-knowledge.jsonl", [fallbackRow]);
  const fbDoc = loadKnowledgeFile(fbFile, { stemHint: "stemfallback" });
  check("缺 documentId 回退 stem", fbDoc.nodes[0].documentId === "stemfallback", fbDoc.nodes[0].documentId);
  check("缺 chunkId 回退 chunk-007", fbDoc.nodes[0].chunkId === "chunk-007" && fbDoc.issues.missingFields.length >= 2);

  // 坏 JSONL 行
  const badFile = path.join(dir, "bad-knowledge.jsonl");
  fs.writeFileSync(badFile, `${JSON.stringify(knowledgeRow({ documentId: "bd", chunkIndex: 1, knowledge: [kp(1)] }))}\n{broken json\n`, "utf8");
  const badDoc = loadKnowledgeFile(badFile, { stemHint: "bad" });
  check("坏 JSONL 行跳过并记录", badDoc.issues.parseErrors.length === 1 && badDoc.stats.nodeCount === 1);

  // loadInputs：模式校验 + 重复文档
  const entryA = { inputPath: good, stem: "bookA", chunksPath: "" };
  const ok1 = loadInputs([entryA], { mode: "within-document" });
  check("loadInputs 单文档模式通过", !ok1.error && ok1.nodes.length === 5);
  const errMulti = loadInputs([entryA, entryA], { mode: "cross-document" });
  check("同一教材重复输入报错", !!errMulti.error && errMulti.error.includes("重复输入"));
  const errWithin = loadInputs([entryA, { inputPath: writeKnowledgeFile(dir, "bookB-knowledge.jsonl", [knowledgeRow({ documentId: "bookB", chunkIndex: 1, knowledge: k3 })]), stem: "bookB", chunksPath: "" }], { mode: "within-document" });
  check("教材内模式拒绝多文档", !!errWithin.error);
  const cross = loadInputs([entryA, { inputPath: path.join(dir, "bookB-knowledge.jsonl"), stem: "bookB", chunksPath: "" }], { mode: "cross-document" });
  check("教材间模式接受两文档", !cross.error && cross.nodes.length === 6);
  // 跨文档 chunkId 冲突（同为 chunk-001）不冲突：nodeId 含 documentId
  check("跨文档同 chunkId 不冲突", new Set(cross.nodes.map((n) => n.nodeId)).size === cross.nodes.length);

  // 无效知识点记录
  const invFile = writeKnowledgeFile(dir, "inv-knowledge.jsonl", [
    knowledgeRow({ documentId: "iv", chunkIndex: 1, knowledge: [kp(1), { id: "", proposition: "no id" }, { id: "KX", proposition: "" }] }),
  ]);
  const invDoc = loadKnowledgeFile(invFile, { stemHint: "iv" });
  check("无效知识点剔除并记录", invDoc.stats.nodeCount === 1 && invDoc.issues.invalidKnowledge.length === 2, JSON.stringify(invDoc.issues.invalidKnowledge));

  // 可选 chunks.jsonl 对齐
  const chunksFile = path.join(dir, "bookA-chunks.jsonl");
  fs.writeFileSync(chunksFile, JSON.stringify({ index: 1, content: "Chunk one full text.", contentHash: require("crypto").createHash("md5").update("Chunk one full text.").digest("hex") }) + "\n" + JSON.stringify({ index: 2, content: "other", contentHash: "mismatch" }) + "\n", "utf8");
  const { loadOptionalChunks } = require("../server/knowledge-input");
  const { map, alignment } = loadOptionalChunks(chunksFile, "bookA");
  check("可选 chunks 上下文加载", map.get("bookA::1") && map.get("bookA::1").content === "Chunk one full text.");
  check("contentHash 对齐校验（1 匹配 1 失配）", alignment.checked === 2 && alignment.matched === 1 && alignment.mismatched === 1, JSON.stringify(alignment));
}

// ---------------------------------------------------------------------------
// 2. 候选总体与分层
// ---------------------------------------------------------------------------

function testPairSpace() {
  console.log("② 候选总体与分层");
  const { buildPairSpace, pairsCount } = require("../server/pair-space");
  const { loadInputs } = require("../server/knowledge-input");

  // 构造：doc A 有 3 章（各 2 chunk），doc B 1 章 1 chunk
  const dir = tmpDir();
  const mk = (doc, ci, ch, sec) => knowledgeRow({ documentId: doc, chunkIndex: ci, chapter: ch, section: sec, knowledge: [kp(1, { doc, chunk: `c${ci}` }), kp(2, { doc, chunk: `c${ci}` }), kp(3, { doc, chunk: `c${ci}` })] });
  const fileA = writeKnowledgeFile(dir, "A-knowledge.jsonl", [mk("A", 1, "Chapter 1", "1.1"), mk("A", 2, "Chapter 1", "1.2"), mk("A", 3, "Chapter 2", "2.1"), mk("A", 4, "Chapter 2", "2.2"), mk("A", 5, "Chapter 3", "3.1"), mk("A", 6, "Chapter 3", "3.2")]);
  const fileB = writeKnowledgeFile(dir, "B-knowledge.jsonl", [mk("B", 1, "Chapter X", "X.1")]);
  const within = loadInputs([{ inputPath: fileA, stem: "A", chunksPath: "" }], { mode: "within-document" });
  const eligible = within.nodes;
  check("候选总体：节点数 18", eligible.length === 18, String(eligible.length));

  const spaceW = buildPairSpace({ nodes: eligible, mode: "within-document" });
  // 教材内单一配对池：不再按同 chunk / 跨 chunk / 跨章分层，理论总数 = N(N-1)/2
  check("教材内单一配对池（一个抽样层）", spaceW.strata.size === 1 && spaceW.stratumKeys[0] === "within_document", spaceW.stratumKeys.join(","));
  check("配对池计数 = N(N-1)/2 = 153", spaceW.strata.get("within_document").count === (18 * 17) / 2 && spaceW.totalCount === 153, String(spaceW.totalCount));

  // classifyPair 逐对 scope 信息：抽样不分层，但来源与跨章标记必须逐对保留
  const a1 = eligible.find((n) => n.chunkId === "chunk-001");
  const a2 = eligible.find((n) => n.chunkId === "chunk-001" && n !== a1);
  const cls = spaceW.classifyPair(a1, a2);
  check("classifyPair 同 chunk（scopeLevel 1 / same_chunk / 同章）", cls.stratumKey === "within_document" && cls.scopeLevel === 1 && cls.relationScope === "same_chunk" && cls.crossChapter === false, JSON.stringify(cls));
  const b1 = eligible.find((n) => n.chunkId === "chunk-005"); // Chapter 3 → 跨章跨 chunk
  const cls2 = spaceW.classifyPair(a1, b1);
  check("classifyPair 跨 chunk（cross_chunk / 跨章）", cls2.stratumKey === "within_document" && cls2.relationScope === "cross_chunk" && cls2.scopeLevel === 2 && cls2.crossChapter === true, JSON.stringify(cls2));
  const c3 = eligible.find((n) => n.chunkId === "chunk-002"); // 同章 Chapter 1 的另一 chunk
  const cls3 = spaceW.classifyPair(a1, c3);
  check("classifyPair 同章跨 chunk（cross_chunk / 同章）", cls3.relationScope === "cross_chunk" && cls3.crossChapter === false, JSON.stringify(cls3));

  // cross-document 空间：无同教材层
  const cross = loadInputs([{ inputPath: fileA, stem: "A", chunksPath: "" }, { inputPath: fileB, stem: "B", chunksPath: "" }], { mode: "cross-document" });
  const spaceX = buildPairSpace({ nodes: cross.nodes, mode: "cross-document" });
  check("教材间分层 = 每教材组合一层", spaceX.strata.size === 1 && spaceX.stratumKeys[0] === "cross:A::B", spaceX.stratumKeys.join(","));
  check("教材间理论数 = N_A×N_B = 18×3", spaceX.totalCount === 18 * 3, String(spaceX.totalCount));
  const xcls = spaceX.classifyPair(cross.nodes[0], cross.nodes[cross.nodes.length - 1]);
  check("教材间 scopeLevel=3", xcls.scopeLevel === 3 && xcls.scope === "cross_document");

  // 大 N 不物化：300 节点 → 理论 44850，抽样仍瞬时
  const bigNodes = [];
  for (let i = 0; i < 300; i++) {
    bigNodes.push({ ...kp(i % 20, { doc: "big", chunk: `c${Math.floor(i / 20)}` }), nodeId: `big::chunk-${String(Math.floor(i / 20) + 1).padStart(3, "0")}::K${(i % 20) + 1}`, documentId: "big", chunkId: `chunk-${String(Math.floor(i / 20) + 1).padStart(3, "0")}`, chunkIndex: Math.floor(i / 20) + 1 });
  }
  const t0 = Date.now();
  const spaceBig = buildPairSpace({ nodes: bigNodes, mode: "within-document" });
  const rand = require("../server/kgutil").mulberry32(42);
  let drawn = 0;
  for (let i = 0; i < 500; i++) {
    const p = spaceBig.sampleFromStratum("within_document", rand);
    if (p) drawn++;
  }
  check("大 N（300 节点/44850 对）构建+抽样 <300ms 且可用", spaceBig.totalCount === (300 * 299) / 2 && drawn === 500 && Date.now() - t0 < 300, `${spaceBig.totalCount} 对 / ${Date.now() - t0}ms`);

  // 剔除节点不进入空间
  const filtered = eligible.filter((n) => !n.nodeId.includes("chunk-001"));
  const spaceF = buildPairSpace({ nodes: filtered, mode: "within-document" });
  check("exclude 节点不进入候选总体", spaceF.totalCount === pairsCount(15) && spaceF.eligibleCount === 15, `${spaceF.totalCount}/${spaceF.eligibleCount}`);
}

// ---------------------------------------------------------------------------
// 3. 抽样
// ---------------------------------------------------------------------------

function testSampler() {
  console.log("③ 统计抽样");
  const { buildPairSpace } = require("../server/pair-space");
  const { createSampler } = require("../server/sampler");
  const { loadInputs } = require("../server/knowledge-input");
  const { createBander, buildAnchorIndex, sampleAnchorPair } = require("../server/similarity");
  const { mulberry32 } = require("../server/kgutil");

  const dir = tmpDir();
  // 命题多样化：让词法相似度覆盖 low/medium/high 三带（同主题变体 → high；部分共享词 → medium；跨主题 → low）
  const TOPICS = [
    "Sediment transport depends on wave energy and grain size.",
    "Photosynthesis converts carbon dioxide and nutrients into organic biomass.",
    "Tidal currents dominate sediment resuspension in shallow basins.",
    "Wave energy controls sediment transport rates.",
    "Nitrogen fixation requires specific enzymatic pathways in microbes.",
    "Sediment transport and tidal currents determine coastal morphology.",
    "Stratification controls vertical mixing of heat and salt.",
    "Particle aggregation enhances organic carbon burial efficiency.",
  ];
  const mk = (doc, ci, ch) =>
    knowledgeRow({
      documentId: doc,
      chunkIndex: ci,
      chapter: ch,
      knowledge: [1, 2, 3, 4].map((j) => {
        const t = TOPICS[((ci - 1) * 2 + (j - 1)) % TOPICS.length];
        return { ...kp(j, { doc, chunk: `c${ci}` }), proposition: `${t} [${doc} chunk ${ci} point ${j}]` };
      }),
    });
  const fileA = writeKnowledgeFile(dir, "A-knowledge.jsonl", [mk("A", 1, "Chapter 1"), mk("A", 2, "Chapter 1"), mk("A", 3, "Chapter 2"), mk("A", 4, "Chapter 3")]);
  const fileB = writeKnowledgeFile(dir, "B-knowledge.jsonl", [mk("B", 1, "Chapter X")]);
  const data = loadInputs([{ inputPath: fileA, stem: "A", chunksPath: "" }, { inputPath: fileB, stem: "B", chunksPath: "" }], { mode: "cross-document" });
  const space = buildPairSpace({ nodes: data.nodes, mode: "cross-document" });
  const settings = {
    randomSeed: "s1",
    channelWeights: { uniformRandom: 0.5, anchorGuided: 0.25, diversity: 0.25 },
    minSamplesPerStratum: 6,
    batchRoundSize: 16,
    targetAcceptedPairs: 3,
    targetIntegratedGroups: 0,
    maxCandidateChecks: 0,
    explorationFloor: 0.3,
    dynamicAdjustment: true,
  };

  // 可复现：同 seed 同批 → 同候选序列
  const s1 = createSampler({ space, seed: "s1", settings, bander: createBander(null) });
  const s2 = createSampler({ space, seed: "s1", settings, bander: createBander(null) });
  const b1 = s1.planBatch({ size: 8 });
  const b2 = s2.planBatch({ size: 8 });
  const keySeq = (b) => b.candidates.map((c) => c.pairKey).join("|");
  check("同 seed 可复现候选顺序", keySeq(b1) === keySeq(b2) && b1.candidates.length === 8);
  const s3 = createSampler({ space, seed: "s2", settings, bander: createBander(null) });
  const b3 = s3.planBatch({ size: 8 });
  check("不同 seed 产生不同候选", keySeq(b1) !== keySeq(b3));

  // 无放回 + 教材间约束 + 记录字段
  const allKeys = new Set();
  let dup = 0;
  let crossOnly = true;
  let fieldsOk = true;
  const channels = new Set();
  const bands = new Set();
  const big = createSampler({ space, seed: "s1", settings, bander: createBander(null) });
  for (let round = 0; round < 60; round++) {
    const { candidates, exhausted } = big.planBatch({ size: 12, validatedTotal: 0 });
    if (exhausted) break;
    for (const c of candidates) {
      if (allKeys.has(c.pairKey)) dup++;
      allKeys.add(c.pairKey);
      if (c.scope !== "cross_document" || c.scopeLevel !== 3) crossOnly = false;
      if (!c.candidateId || !c.samplingStratum || !c.samplingSeed || c.batchIndex === undefined || !c.similarityBand || !c.candidateStatus) fieldsOk = false;
      channels.add(c.samplingChannel);
      bands.add(c.similarityBand);
      big.recordOutcome(c, ["accepted", "hypothesis", "rejected"][c.pairKey.length % 3]);
    }
  }
  check("无放回：无重复 pairKey", dup === 0, `${dup} 个重复`);
  check("教材间模式只产跨教材对", crossOnly);
  check("候选记录字段齐全（§6.5）", fieldsOk);
  check("三通道均有产出", channels.has("uniform_random") && channels.has("anchor_guided") && channels.has("diversity"), [...channels].join(","));
  check("相似度分带多带覆盖", bands.size >= 2, [...bands].join(","));

  // 携带已验证 pair：不再抽样
  const firstKey = b1.candidates[0].pairKey;
  const carried = createSampler({ space, seed: "s1", settings, bander: createBander(null), knownPairs: [{ pairKey: firstKey, decision: "accepted", classify: "cross:A::B" }] });
  const cb = carried.planBatch({ size: 30 });
  check("已知已验证 pair 不重复抽样", !cb.candidates.some((c) => c.pairKey === firstKey));
  check("携带 pair 计入分层覆盖", carried.stats().strata["cross:A::B"].sampled >= 1);

  // 停止条件
  const stopFast = createSampler({ space, seed: "s1", settings: { ...settings, targetAcceptedPairs: 2, minSamplesPerStratum: 2 }, bander: createBander(null) });
  let accepted = 0;
  let validated = 0;
  let stopped = null;
  for (let i = 0; i < 40 && !stopped; i++) {
    const sc = stopFast.stopCheck({ acceptedTotal: accepted, validatedTotal: validated, groupsEnabled: false });
    if (sc.stop) { stopped = sc; break; }
    const { candidates } = stopFast.planBatch({ size: 10, validatedTotal: validated });
    for (const c of candidates) {
      validated++;
      if (c.pairKey.length % 2 === 0) accepted++;
      stopFast.recordOutcome(c, c.pairKey.length % 2 === 0 ? "accepted" : "rejected");
    }
    if (!candidates.length) break;
  }
  check("停止条件：目标+覆盖达标即停", stopped && stopped.stop && stopped.reason === "targets_and_coverage_met" && stopped.coverageMet, stopped && stopped.reason);
  const stopChecks = createSampler({ space, seed: "s1", settings: { ...settings, maxCandidateChecks: 5 }, bander: createBander(null) });
  const sc2 = stopChecks.stopCheck({ acceptedTotal: 0, validatedTotal: 5, groupsEnabled: false });
  check("停止条件：max_checks 达到即停", sc2.stop && sc2.reason === "max_checks_reached");
  const stopTok = createSampler({ space, seed: "s1", settings: { ...settings, maxTokensBudget: 1000 }, bander: createBander(null) });
  const sc3 = stopTok.stopCheck({ acceptedTotal: 0, validatedTotal: 0, tokensUsed: 1500, groupsEnabled: false });
  check("停止条件：token 预算耗尽即停", sc3.stop && sc3.reason === "token_budget_exhausted");

  // 耗尽：小空间抽完
  const smallSpace = buildPairSpace({ nodes: data.nodes.slice(0, 2).map((n) => ({ ...n, documentId: "A" })), mode: "cross-document" });
  // 构造 2 文档微空间
  const tinyA = { ...data.nodes[0], documentId: "TA", nodeId: "TA::c1::K1" };
  const tinyB = { ...data.nodes[1], documentId: "TB", nodeId: "TB::c1::K1" };
  const tinySpace = buildPairSpace({ nodes: [tinyA, tinyB], mode: "cross-document" });
  const tiny = createSampler({ space: tinySpace, seed: "x", settings: { ...settings, minSamplesPerStratum: 1 }, bander: createBander(null) });
  let exhausted = false;
  let rounds = 0;
  while (!exhausted && rounds++ < 20) {
    const r = tiny.planBatch({ size: 1, validatedTotal: 0 });
    if (r.exhausted || !r.candidates.length) exhausted = true;
  }
  check("候选耗尽正确报告（不无限循环）", exhausted && tiny.stats().poolLeft === 0);

  // 锚点抽样
  const anchorIdx = buildAnchorIndex(data.nodes);
  const rand = mulberry32(7);
  const hit = sampleAnchorPair(anchorIdx, rand);
  check("锚点通道：共享锚点随机对", hit && hit.nodeA.nodeId !== hit.nodeB.nodeId && hit.shared.length >= 1);
  check("锚点索引：posting list 存在", anchorIdx.terms.length > 0 && anchorIdx.total > 0);

  // 分带函数
  const bander = createBander({ low: [0, 0.1], medium: [0.1, 0.3], high: [0.3, 1] });
  check("分带：low/medium/high 边界", bander(0.05) === "low" && bander(0.2) === "medium" && bander(0.5) === "high");
}

// ---------------------------------------------------------------------------
// 4. LLM 输出校验器（关系验证 + 复核 + 组验证 + 组复核）
// ---------------------------------------------------------------------------

function testValidators() {
  console.log("④ LLM 输出校验器");
  const { normalizePairVerdicts, quoteVerified, applyReview } = require("../server/validate-pairs");
  const { normalizeGroupVerdicts, applyGroupReview } = require("../server/validate-groups");
  const { buildRelationGraph } = require("../server/graph");
  const { discoverGroupCandidates } = require("../server/groups");

  const nodes = new Map();
  for (let i = 1; i <= 4; i++) {
    const id = `d::chunk-001::K${i}`;
    nodes.set(id, { nodeId: id, documentId: "d", chunkId: "chunk-001", chunkIndex: 1, proposition: `Proposition ${i} about sediment transport.`, sourceEvidence: [`Evidence sentence ${i} appears verbatim in the chunk text.`] });
  }
  const mkCand = (i, j, id) => ({ candidateId: id, pairKey: `d::chunk-001::K${i}::d::chunk-001::K${j}`, nodeA: `d::chunk-001::K${i}`, nodeB: `d::chunk-001::K${j}`, scope: "within_document", scopeLevel: 1, relationScope: "same_chunk", samplingChannel: "uniform_random", samplingStratum: "within_document", similarityBand: "low", batchIndex: 1 });

  const cands = [mkCand(1, 2, "C1"), mkCand(2, 3, "C2"), mkCand(3, 4, "C3")];
  const goodParsed = {
    pair_verdicts: [
      { candidate_id: "C1", decision: "explicit", relation_type: "material_transfer", direction: "A_TO_B", relationship: "A feeds B.", mechanistic_bridge: "sediment flux", scientific_rationale: "r", evidence_a: ["Evidence sentence 1 appears verbatim in the chunk text."], evidence_b: ["Evidence sentence 2 appears verbatim in the chunk text."], bridge_evidence_type: "source_text", integration_value: "high", confidence: "high", limitations: [], uncertainties: [], reason: "ok" },
      { candidate_id: "C2", decision: "derived", relation_type: "causal_mechanism", direction: "B_TO_A", relationship: "B modulates A.", mechanistic_bridge: "energy cascade", scientific_rationale: "r", evidence_a: [], evidence_b: [], bridge_evidence_type: "derived_chain", integration_value: "medium", confidence: "medium", limitations: [], uncertainties: [], reason: "ok" },
      { candidate_id: "C3", decision: "hypothesis", relation_type: "structural_analogy", direction: "UNDIRECTED", relationship: "Possible analogy.", mechanistic_bridge: "similar equation form", scientific_rationale: "r", evidence_a: [], evidence_b: [], bridge_evidence_type: "background_knowledge", integration_value: "low", confidence: "low", limitations: ["incomplete"], uncertainties: ["unclear transfer"], reason: "ok" },
    ],
  };
  const verdicts = normalizePairVerdicts(goodParsed, cands, { nodesById: nodes, chunksContext: new Map() });
  check("关系验证：三条 verdict 齐全", verdicts.length === 3);
  check("关系验证：explicit 证据逐字通过", verdicts[0].decision === "explicit" && verdicts[0].evidenceVerified.A && verdicts[0].evidenceVerified.B);
  check("关系验证：relationId/reviewStatus 初始化", verdicts[0].relationId.startsWith("R-") && verdicts[0].reviewStatus === "pending");
  check("关系验证：枚举保全", verdicts[1].relationType === "causal_mechanism" && verdicts[2].bridgeEvidenceType === "background_knowledge");

  // explicit 无有效证据 → 降级 hypothesis
  const noEv = { pair_verdicts: [{ ...goodParsed.pair_verdicts[0], evidence_a: ["fabricated quote not in text anywhere"], evidence_b: [] }] };
  const downgraded = normalizePairVerdicts(noEv, [cands[0]], { nodesById: nodes, chunksContext: new Map(), finalTry: true, log: () => {} });
  check("explicit 证据不可验证 → 降级 hypothesis 并记录", downgraded[0].decision === "hypothesis" && downgraded[0].decisionOriginal === "explicit" && downgraded[0].limitations.some((l) => l.includes("explicit_downgraded")));

  // 缺 verdict → 抛错（触发批次重试）
  checkThrows("缺候选 verdict 整批抛错", () => normalizePairVerdicts({ pair_verdicts: [goodParsed.pair_verdicts[0]] }, cands, { nodesById: nodes, finalTry: false }), "缺少");
  // 无效 JSON 形态 → 抛错
  checkThrows("无效输出形态抛错", () => normalizePairVerdicts({ foo: 1 }, cands, { nodesById: nodes }), "pair_verdicts");
  // 无效枚举：末次尝试回退 rejected（可审计）
  const badEnum = { pair_verdicts: [{ candidate_id: "C1", decision: "totally-bogus", relation_type: "x", direction: "Y" }] };
  const fallback = normalizePairVerdicts(badEnum, [cands[0]], { nodesById: nodes, finalTry: true, log: () => {} });
  check("无效 decision 末次回退 rejected（不静默通过）", fallback[0].decision === "rejected");

  // quoteVerified：chunk 正文或节点自身证据
  check("quoteVerified：正文子串", quoteVerified("Evidence sentence 1 appears verbatim in the chunk text.", nodes.get("d::chunk-001::K1"), "Full text mentions that Evidence sentence 1 appears verbatim in the chunk text."));
  check("quoteVerified：节点证据包含", quoteVerified("Evidence sentence 2 appears verbatim in the chunk text.", nodes.get("d::chunk-001::K2"), ""));
  check("quoteVerified：不匹配拒绝", !quoteVerified("random unrelated words here", nodes.get("d::chunk-001::K1"), "Full text mentions that Evidence sentence 1 appears verbatim in the chunk text."));

  // 复核
  const v = { ...verdicts[0] };
  applyReview(v, { review_decision: "downgrade_to_hypothesis", reason: "over-claimed" });
  check("复核：derived → hypothesis 降级", v.decision === "hypothesis" && v.decisionOriginal === "explicit" && v.reviewStatus === "reviewed_downgrade_to_hypothesis");
  const v2 = { ...verdicts[1] };
  applyReview(v2, { review_decision: "revise", corrected_relationship: "Revised relation.", corrected_relation_type: "dependency", corrected_direction: "A_TO_B", reason: "" });
  check("复核：revise 应用字段修订", v2.relationship === "Revised relation." && v2.relationType === "dependency" && v2.direction === "A_TO_B");
  const v3 = { ...verdicts[2] };
  applyReview(v3, { review_decision: "reject", reason: "forced analogy" });
  check("复核：reject 清空关系字段", v3.decision === "rejected" && v3.relationType === null);

  // 组验证校验
  const { groupIdOf } = require("../server/kgutil");
  const edges = [
    { relationId: "R1", pairKey: "p1", nodeA: "d::chunk-001::K1", nodeB: "d::chunk-001::K2", relationType: "causal_mechanism", direction: "A_TO_B", relationship: "r", mechanisticBridge: "m", provenance: "derived", confidence: "high", scopeLevel: 1, relationScope: "same_chunk" },
    { relationId: "R2", pairKey: "p2", nodeA: "d::chunk-001::K2", nodeB: "d::chunk-001::K3", relationType: "material_transfer", direction: "A_TO_B", relationship: "r", mechanisticBridge: "m", provenance: "derived", confidence: "high", scopeLevel: 1, relationScope: "same_chunk" },
  ];
  const graph = buildRelationGraph({ explicitRelations: [], verdicts: edges.map((e) => ({ ...e, decision: "derived", evidenceA: [], evidenceB: [] })), nodesById: nodes });
  const gCands = discoverGroupCandidates(graph, { minGroupSize: 3, maxGroupSize: 5, maxGroupCandidates: 10, maxGroupsPerHub: 12 });
  check("组发现：路径结构被发现", gCands.length >= 1 && gCands.some((g) => g.nodeIds.length >= 3), JSON.stringify(gCands.map((g) => g.nodeIds)));
  const gid = gCands[0].groupId;
  const gParsed = {
    group_verdicts: [
      { group_id: gid, approved: true, approved_node_ids: gCands[0].nodeIds, approved_relation_ids: gCands[0].relationIds, group_structure: "mechanistic_chain", group_title: "T", integrated_explanation: "E", central_mechanism: "M", node_roles: gCands[0].nodeIds.map((id) => ({ node_id: id, role: "mediator", contribution: "c" })), integration_necessity: "N", evidence: [], confidence: "high", limitations: [], reason: "ok" },
    ],
  };
  const edgeById = new Map(graph.edges.map((e) => [e.relationId, e]));
  const gVerdicts = normalizeGroupVerdicts(gParsed, gCands, { nodesById: nodes, edgeById, finalTry: true, log: () => {} });
  check("组验证：通过且结构合法", gVerdicts[0].decision === "accepted" && gVerdicts[0].groupStructure === "mechanistic_chain" && gVerdicts[0].nodeRoles.length === gCands[0].nodeIds.length);
  // 裁剪到 <3 节点 → 拒绝（不降级为 pair）
  const trimParsed = { group_verdicts: [{ ...gParsed.group_verdicts[0], approved_node_ids: gCands[0].nodeIds.slice(0, 2), approved_relation_ids: gCands[0].relationIds.slice(0, 1) }] };
  const trimmed = normalizeGroupVerdicts(trimParsed, gCands, { nodesById: nodes, edgeById, finalTry: true, log: () => {} });
  check("组验证：裁剪后 <3 节点拒绝（不降级 pair）", trimmed[0].decision === "rejected");
  checkThrows("组验证：缺 verdict 抛错", () => normalizeGroupVerdicts({ group_verdicts: [] }, gCands, { nodesById: nodes, edgeById }), "缺少");
  checkThrows("组验证：无效结构抛错", () => normalizeGroupVerdicts({ group_verdicts: [{ ...gParsed.group_verdicts[0], group_structure: "not-a-structure" }] }, gCands, { nodesById: nodes, edgeById, finalTry: false }), "无效");

  // 组复核
  const gRec = { ...gVerdicts[0] };
  applyGroupReview(gRec, { review_decision: "trim_members", corrected_node_ids: gRec.nodeIds.slice(0, 3), reason: "decorative member" });
  check("组复核：trim_members 裁剪成员", gRec.groupSize === 3 && gRec.reviewStatus === "reviewed_trim_members");
  const gRec2 = { ...gVerdicts[0] };
  applyGroupReview(gRec2, { review_decision: "reject", reason: "over-integration" });
  check("组复核：reject 生效", gRec2.decision === "rejected");
}

// ---------------------------------------------------------------------------
// 5. 图与组边界
// ---------------------------------------------------------------------------

function testGraphGroups() {
  console.log("⑤ 图与组边界");
  const { buildRelationGraph } = require("../server/graph");
  const { discoverGroupCandidates } = require("../server/groups");
  const { relationIdOf, groupIdOf } = require("../server/kgutil");
  const { UPSTREAM_DIRECTIONS, UPSTREAM_RELATION_TYPES } = require("../server/knowledge-input");

  check("上游枚举完整性", UPSTREAM_DIRECTIONS.has("A_TO_B") && UPSTREAM_RELATION_TYPES.has("mathematical_transformation"));

  const nodes = new Map();
  ["A", "B", "C", "D"].forEach((x) => nodes.set(`n${x}`, { nodeId: `n${x}` }));
  const v = (a, b, decision) => ({ relationId: relationIdOf(`${a}|${b}`), pairKey: `${a}|${b}`, nodeA: a, nodeB: b, decision, relationType: "causal_mechanism", direction: "A_TO_B", relationship: "r", mechanisticBridge: "m", evidenceA: [], evidenceB: [], confidence: "high", scopeLevel: 2, relationScope: "cross_chunk" });
  // hypothesis 不进验证图
  const g1 = buildRelationGraph({ explicitRelations: [], verdicts: [v("nA", "nB", "derived"), v("nB", "nC", "hypothesis"), v("nC", "nD", "explicit")], nodesById: nodes, includeHypothesis: false });
  check("hypothesis 边不混入验证图", g1.edges.length === 2 && g1.hypothesisEdges.length === 1, `${g1.edges.length}/${g1.hypothesisEdges.length}`);
  const g2 = buildRelationGraph({ explicitRelations: [], verdicts: [v("nA", "nB", "derived"), v("nB", "nC", "hypothesis")], nodesById: nodes, includeHypothesis: true });
  check("includeHypothesis 可选并入", g2.edges.length === 2 && g2.hypothesisEdges.length === 0);
  // rejected 不是边；source_explicit 优先
  const g3 = buildRelationGraph({
    explicitRelations: [{ relationId: "RE", pairKey: "nA|nB", nodeA: "nA", nodeB: "nB", relationship: "explicit from upstream", relationType: "causal", direction: "A_TO_B", evidence: [], provenance: "source_explicit", scopeLevel: 1, relationScope: "same_chunk" }],
    verdicts: [v("nA", "nB", "derived"), v("nA", "nC", "rejected")],
    nodesById: nodes,
  });
  check("rejected 不成边；source_explicit 优先于模型边", g3.edges.length === 1 && g3.edges[0].provenance === "source_explicit", JSON.stringify(g3.edges.map((e) => e.provenance)));

  // 两节点关系不成组（min 3）
  const gTwo = buildRelationGraph({ explicitRelations: [], verdicts: [v("nA", "nB", "derived")], nodesById: nodes });
  check("两节点关系不产 3 点组", discoverGroupCandidates(gTwo).length === 0);
  // 星形 + 枢纽上限
  const hub = buildRelationGraph({ explicitRelations: [], verdicts: ["B", "C", "D", "E"].map((x) => v("nA", `n${x}`, "derived")), nodesById: new Map([...["A", "B", "C", "D", "E"].map((x) => [`n${x}`, { nodeId: `n${x}` }])]) });
  const capped = discoverGroupCandidates(hub, { maxGroupsPerHub: 2, maxGroupCandidates: 50 });
  const hubCount = capped.reduce((acc, g) => { acc.nA = (acc.nA || 0) + (g.nodeIds.includes("nA") ? 1 : 0); return acc; }, {}).nA || 0;
  check("每枢纽组数上限生效", hubCount <= 2, String(hubCount));
  // 子图签名去重：同一节点集不同边序只保留一条
  const gDup = buildRelationGraph({ explicitRelations: [], verdicts: [v("nA", "nB", "derived"), v("nB", "nC", "derived"), v("nC", "nD", "derived")], nodesById: nodes });
  const ids = discoverGroupCandidates(gDup).map((g) => g.groupId);
  check("子图签名去重（组 id 唯一）", new Set(ids).size === ids.length);
  // groupIdOf 稳定
  check("groupIdOf 与节点顺序无关", groupIdOf(["b", "a", "c"]) === groupIdOf(["c", "b", "a"]));
}

// ---------------------------------------------------------------------------
// 6. 产物 / 审阅 / 提示词 / 扫描器回归
// ---------------------------------------------------------------------------

function testOutputsAndRegression() {
  console.log("⑥ 产物与回归");
  const { relationRow, groupRow, candidateRow, applyReviewState, loadPreviousRun } = require("../server/outputs");
  const { outputPaths, isKnowledgeFile, knowledgeStem, findChunksForKnowledge, scanFiles } = require("../server/scanner");
  const { listPromptLibrary, placeholders } = require("../server/promptlibrary");
  const { PROMPT_REGISTRY, fillTemplate, jsonBlock } = require("../server/prompts");
  const { buildAuditMarkdown } = require("../server/audit");
  const { buildReviewMarkdown } = require("../server/review");
  const { previewPopulation, defaultRunName } = require("../server/pipeline");
  const { createSampler } = require("../server/sampler");
  const { createBander } = require("../server/similarity");

  // 扫描器甄别
  check("isKnowledgeFile：接受 -knowledge.jsonl", isKnowledgeFile("/x/bookA-knowledge.jsonl"));
  check("isKnowledgeFile：拒绝 -q-knowledge.jsonl（chunks-q 产物）", !isKnowledgeFile("/x/bookA-q-knowledge.jsonl"));
  check("knowledgeStem 提取", knowledgeStem("/x/bookA-knowledge.jsonl") === "bookA");
  const dir = tmpDir();
  const kf = writeKnowledgeFile(dir, "bookA-knowledge.jsonl", [knowledgeRow({ documentId: "bookA", chunkIndex: 1, knowledge: [kp(1)] })]);
  fs.mkdirSync(path.join(dir, "bookA-chunks"));
  fs.writeFileSync(path.join(dir, "bookA-chunks", "bookA-chunks.jsonl"), JSON.stringify({ index: 1, content: "x" }), "utf8");
  check("findChunksForKnowledge：子目录布局", findChunksForKnowledge(kf) === path.join(dir, "bookA-chunks", "bookA-chunks.jsonl"));
  const entries = scanFiles([kf], "");
  check("scanFiles 状态 ready 且带 chunksPath", entries.length === 1 && entries[0].status === "ready" && entries[0].chunksPath.endsWith("bookA-chunks.jsonl"));
  check("outputPaths 布局（§11）", ["manifest", "relations", "groups", "candidates", "statistics", "audit", "review", "meta", "reviewState"].every((k) => outputPaths(dir, "r")[k]));

  // 行构造（含 chunk 来源与跨章标记：教材内配对不分层但必须可溯源）
  const nodesById = new Map([
    ["d::chunk-001::K1", { nodeId: "d::chunk-001::K1", proposition: "P1", documentId: "d", chapterPath: ["C1"], chapter: "C1", chunkId: "chunk-001", chunkIndex: 1 }],
    ["d::chunk-002::K2", { nodeId: "d::chunk-002::K2", proposition: "P2", documentId: "d", chapterPath: ["C2"], chapter: "C2", chunkId: "chunk-002", chunkIndex: 2 }],
  ]);
  const rel = relationRow({ relationId: "R1", candidateId: "C1", pairKey: "pk", nodeA: "d::chunk-001::K1", nodeB: "d::chunk-002::K2", decision: "derived", reviewStatus: "pending", evidenceA: [], evidenceB: [], evidenceVerified: { A: false, B: false }, limitations: [], uncertainties: [], relationScope: "cross_chunk", scope: "within_document", scopeLevel: 2 }, nodesById);
  check("relationRow 保留溯源命题", rel.nodeAProposition === "P1");
  check("relationRow 记录 chunk 来源与跨章标记", rel.nodeAChunkId === "chunk-001" && rel.nodeAChunkIndex === 1 && rel.nodeBChunkId === "chunk-002" && rel.nodeBChunkIndex === 2 && rel.crossChapter === true && rel.relationScope === "cross_chunk", JSON.stringify({ a: rel.nodeAChunkId, b: rel.nodeBChunkId, cc: rel.crossChapter }));
  const cand = candidateRow({ candidateId: "C1", pairKey: "pk", nodeA: "d::chunk-001::K1", nodeB: "d::chunk-002::K2", samplingChannel: "uniform_random", samplingStratum: "within_document", samplingSeed: "s", batchIndex: 1, similarityBand: "low", candidateStatus: "sampled", anchorShared: [] }, nodesById);
  check("candidateRow 含全部抽样记录字段 + chunk 来源", (cand.candidateStatus === "validated_derived" || cand.candidateStatus === "sampled") && cand.nodeAChunkId === "chunk-001" && cand.nodeBChunkId === "chunk-002" && cand.crossChapter === true);
  const grp = groupRow({ groupId: "G1", nodeIds: ["d::chunk-001::K1"], groupSize: 1, relationIds: [], documentIds: ["d"], decision: "accepted", nodeRoles: [], reviewStatus: "pending", evidence: [], limitations: [] }, nodesById);
  check("groupRow 含成员命题", grp.members[0].proposition === "P1");

  // 审阅应用
  const rs = { "relation:R1": { action: "reject", note: "bad", at: "now" }, "group:G1": { action: "accept", note: "", at: "now" } };
  applyReviewState([rel], rs, "relation");
  applyReviewState([grp], rs, "group");
  check("人工审阅状态应用（relation）", rel.reviewStatus === "manual_rejected" && rel.manualReview.note === "bad");
  check("人工审阅状态应用（group）", grp.reviewStatus === "manual_accepted");

  // 提示词单一事实源
  check("提示词注册表 5 条", PROMPT_REGISTRY.length === 5, String(PROMPT_REGISTRY.length));
  const lib = listPromptLibrary({});
  check("提示词库与运行时常量同源", lib.every((p, i) => p.content === PROMPT_REGISTRY[i].value && p.key === PROMPT_REGISTRY[i].key));
  check("占位符提取", placeholders("{{a}} {{ b }} {{a}} {{c}}").join(",") === "a,b,c", placeholders("{{a}} {{ b }} {{a}} {{c}}").join(","));
  check("fillTemplate 与执行共用", fillTemplate("x{{k}}y", { k: 1 }) === "x1y");
  check("jsonBlock 序列化", JSON.parse(jsonBlock({ a: 1 })).a === 1);

  // audit/review 生成（合成 run 对象）
  const mkRow = knowledgeRow({ documentId: "d", chunkIndex: 1, knowledge: [kp(1), kp(2)], relations: [{ source: "K1", target: "K2", relationship: "r", relationType: "causal", direction: "A_TO_B", evidence: [] }] });
  const file = writeKnowledgeFile(dir, "d-knowledge.jsonl", [mkRow]);
  const { loadInputs } = require("../server/knowledge-input");
  const data = loadInputs([{ inputPath: file, stem: "d", chunksPath: "" }], { mode: "within-document" });
  const eligible = data.nodes;
  const space = buildPairSpaceSafe(eligible);
  const sampler = createSampler({ space, seed: "t", settings: { channelWeights: { uniformRandom: 0.5, anchorGuided: 0.25, diversity: 0.25 }, minSamplesPerStratum: 1, targetAcceptedPairs: 0, targetIntegratedGroups: 0, maxCandidateChecks: 0, explorationFloor: 0.3, dynamicAdjustment: false }, bander: createBander(null) });
  const { candidates } = sampler.planBatch({ size: 2, validatedTotal: 0 });
  // 合成两条已验证关系（不依赖候选池大小）
  const mkRel = (c, decision, i) => ({ ...c, relationId: "R" + i, decision, relationType: "dependency", direction: "A_TO_B", relationship: "rr", mechanisticBridge: "mb", scientificRationale: "sr", evidenceA: [], evidenceB: [], evidenceVerified: { A: false, B: false }, bridgeEvidenceType: "derived_chain", integrationValue: "medium", confidence: "medium", limitations: [], uncertainties: [], reason: "why", reviewStatus: "pending", reviewDecision: null, reviewReason: "", validatedAt: "now" });
  const relations = candidates.map((c, i) => mkRel(c, i === 0 ? "derived" : "hypothesis", i));
  if (!relations.length) relations.push(mkRel({ candidateId: "CX", pairKey: "pk", nodeA: eligible[0].nodeId, nodeB: eligible[1].nodeId, samplingChannel: "uniform_random", samplingStratum: "within_document", similarityBand: "low", batchIndex: 1, scope: "within_document", scopeLevel: 1, relationScope: "same_chunk" }, "derived", 0));
  const run = {
    runName: "d",
    mode: "within-document",
    outDir: dir,
    inputs: [{ inputPath: file, stem: "d", chunksPath: "" }],
    settings: { sampling: { randomSeed: "t" }, validation: {}, groups: {}, context: {} },
    data,
    eligible,
    deterministicExcluded: new Set(),
    space,
    samplerStats: sampler.stats(),
    candidates,
    relations,
    groups: [],
    hypothesisEdges: [],
    tokens: { calls: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15, missingUsage: 0, byStage: { pair_validation: { calls: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15, truncated: 0 } } },
    durationSec: 3,
    stopReason: "pool_exhausted",
    coverageMet: true,
    reviewState: {},
    startedAt: Date.now(),
  };
  const { buildStatistics } = require("../server/outputs");
  const statistics = buildStatistics(run);
  check("statistics 结构完整", statistics.relations.validated === relations.length && statistics.candidatePopulation.totalTheoreticalPairs === space.totalCount && statistics.stopReason === "pool_exhausted", `validated=${statistics.relations.validated}/${relations.length} pairs=${space.totalCount}`);
  const bcc = statistics.relations.byCrossChapter;
  check("statistics.byCrossChapter 覆盖全部验证关系（verdict 无该字段时须从节点现算）", bcc && ["true", "false", "null"].every((k) => k in bcc) && ["true", "false", "null"].reduce((a, k) => a + bcc[k], 0) === statistics.relations.validated, JSON.stringify(bcc));
  const auditMd = buildAuditMarkdown(run, statistics);
  check("audit.md 可回答为何抽中/为何通过", auditMd.includes("为何被抽中") && auditMd.includes("samplerStats") === false && auditMd.includes("uniform_random"));
  const reviewMd = buildReviewMarkdown(run, statistics);
  check("review.md 9 节结构", ["1. 输入文献摘要", "2. 统计概览", "3. 教材内关系", "4. 教材间关系", "5. 显式关系", "6. 推导关系", "7. 潜在假设关系", "8. 多知识点组", "9. 待复核与低置信度项目"].every((h) => reviewMd.includes(h)));
  check("审计不泄露 apiKey", !auditMd.includes("sk-") && !JSON.stringify(statistics).includes("apiKey"));

  // 零 LLM 预览
  const preview = previewPopulation({ inputs: [{ inputPath: file, stem: "d", chunksPath: "" }], mode: "within-document", settings: {} });
  check("previewPopulation 零 LLM 配对池预览", !preview.error && preview.eligibleNodes === 2 && preview.strata.within_document.count === 1, JSON.stringify(preview.strata));

  // runName
  check("defaultRunName 单输入用 stem", defaultRunName([{ stem: "bookA" }], "within-document") === "bookA");
  check("defaultRunName 去掉 -processed 后缀", defaultRunName([{ stem: "Coastal Dynamics-processed" }], "within-document") === "Coastal Dynamics" && defaultRunName([{ stem: "A-processed" }, { stem: "B-processed" }], "cross-document") === "A__B");

  // loadPreviousRun 空目录不抛错
  const prev = loadPreviousRun(path.join(dir, "nonexistent-kg"));
  check("loadPreviousRun 空目录安全", prev && Array.isArray(prev.verdicts) && Array.isArray(prev.candidates));

  function buildPairSpaceSafe(nodes) {
    const { buildPairSpace } = require("../server/pair-space");
    return buildPairSpace({ nodes, mode: "within-document" });
  }
}

// ---------------------------------------------------------------------------
// 7. 真实样例回归（本地存在时）
// ---------------------------------------------------------------------------

function testRealSamples() {
  const realFiles = [
    "/Users/xsc/d/try/Coastal Dynamics/md-chunks-factual/Coastal Dynamics-processed-knowledge.jsonl",
    "/Users/xsc/d/try/Marine Carbon/md-chunks-factual/Marine Carbon-knowledge.jsonl",
  ].filter((f) => fs.existsSync(f));
  if (!realFiles.length) {
    console.log("⑦ 真实样例（本地无 -knowledge.jsonl，跳过）");
    return;
  }
  console.log("⑦ 真实样例契约回归");
  const { loadInputs } = require("../server/knowledge-input");
  const { buildPairSpace } = require("../server/pair-space");
  for (const f of realFiles) {
    const data = loadInputs([{ inputPath: f, stem: require("../server/scanner").knowledgeStem(f), chunksPath: "" }], { mode: "within-document" });
    check(`${path.basename(f)}：解析成功`, !data.error && data.nodes.length > 0, data.error || "");
    check(`${path.basename(f)}：节点唯一`, new Set(data.nodes.map((n) => n.nodeId)).size === data.nodes.length);
    const eligible = data.nodes.filter((n) => !data.excludes.has(n.nodeId));
    const space = buildPairSpace({ nodes: eligible, mode: "within-document" });
    const expected = (eligible.length * (eligible.length - 1)) / 2;
    check(`${path.basename(f)}：总体计数守恒（${eligible.length} 点 → ${expected} 对）`, space.totalCount === expected, `${space.totalCount} vs ${expected}`);
  }
}


// ---------------------------------------------------------------------------
// 8. 阶段 A：chunk 整体概括配对（离线：配额公式/输入契约/扫描器甄别/词法相似度/判定缓存键）
// ---------------------------------------------------------------------------

function testChunkPairing() {
  console.log("⑧ chunk 配对（阶段 A）");
  const { pairCapOf, degreeCapOf, decisionCacheKey, jaccard, LEXICAL_THRESHOLD_SCALE } = require("../server/chunk-pairing");
  const { loadChunkKnowledgeFile, loadChunkInputs } = require("../server/chunk-input");
  const { isKnowledgeFile, isChunkKnowledgeFile, chunkKnowledgeStem } = require("../server/scanner");

  // 配额公式（design §5）
  check("pairCap：min(候选, ⌈ρ·min⌉)", pairCapOf(65, 68, 1.5, 4225) === 98 && pairCapOf(65, 68, 1.5, 50) === 50);
  check("pairCap：ρ=1.5 → 65×68 组合 98", pairCapOf(65, 68, 1.5, 4420) === 98);
  check("degreeCap：γ=1.5 → A 侧 3 次", degreeCapOf(98, 65, 68, 1.5) === 3, String(degreeCapOf(98, 65, 68, 1.5)));
  check("degreeCap：B 侧 3 次", degreeCapOf(98, 68, 65, 1.5) === 3, String(degreeCapOf(98, 68, 65, 1.5)));
  check("degreeCap：小候选空间下界 1", degreeCapOf(2, 100, 100, 1.5) === 1);
  check("degreeCap：不超过对侧 chunk 数（pairCap 2 时=1）", degreeCapOf(2, 100, 100, 1.5) === 1 && degreeCapOf(98, 65, 68, 1.5) <= 68);

  // 扫描器甄别：阶段 A / 阶段 B 文件区分
  check("isChunkKnowledgeFile：接受 -chunk-knowledge.jsonl", isChunkKnowledgeFile("/x/A-chunk-knowledge.jsonl"));
  check("isChunkKnowledgeFile：拒绝 -knowledge.jsonl", !isChunkKnowledgeFile("/x/A-knowledge.jsonl"));
  check("isKnowledgeFile：拒绝 -chunk-knowledge.jsonl（阶段 A 文件不回流阶段 B）", !isKnowledgeFile("/x/A-chunk-knowledge.jsonl"));
  check("chunkKnowledgeStem 提取", chunkKnowledgeStem("/x/A-chunk-knowledge.jsonl") === "A");

  // 输入契约
  const dir = tmpDir();
  const mkH = (i, tag) => `Holistic summary ${i} about ${tag}: describes ocean waves, sediment transport and morphodynamic feedback in coastal systems.`;
  const rowsA = [1, 2, 3].map((i) => chunkKnowledgeRow({ documentId: "bookA", chunkIndex: i, holistic: mkH(i, `topicA${i}`), chapter: `Chapter ${i}` }));
  rowsA.push(chunkKnowledgeRow({ documentId: "bookA", chunkIndex: 4, holistic: "", status: "success" })); // 缺概括 → 跳过
  rowsA.push(chunkKnowledgeRow({ documentId: "bookA", chunkIndex: 5, holistic: "x", status: "failed" })); // failed → 跳过
  const fileA = writeChunkKnowledgeFile(dir, "bookA-chunk-knowledge.jsonl", rowsA);
  const docA = loadChunkKnowledgeFile(fileA, {});
  check("chunk 输入：有效 3 / 缺概括 1 / failed 1", docA.chunks.length === 3 && docA.stats.emptyHolistic === 1 && docA.stats.failedOrSkipped === 1);
  check("chunk 输入：holisticHash 稳定", docA.chunks[0].holisticHash && docA.chunks[0].holisticHash.length === 16);
  check("chunk 输入：keyConcepts 保留", docA.chunks[0].keyConcepts !== undefined);

  const rowsB = [1, 2].map((i) => chunkKnowledgeRow({ documentId: "bookB", chunkIndex: i, holistic: mkH(i, `topicB${i}`), chapter: `Chapter ${i}` }));
  const fileB = writeChunkKnowledgeFile(dir, "bookB-chunk-knowledge.jsonl", rowsB);
  const dup = loadChunkInputs([{ inputPath: fileA }, { inputPath: fileA }], { mode: "cross-document" });
  check("chunk 输入：同一教材重复输入报错", !!dup.error && dup.error.includes("重复输入"));
  const okCross = loadChunkInputs([{ inputPath: fileA }, { inputPath: fileB }], { mode: "cross-document" });
  check("chunk 输入：教材间两份通过", !okCross.error && okCross.chunks.length === 5);
  const errWithin = loadChunkInputs([{ inputPath: fileA }, { inputPath: fileB }], { mode: "within-document" });
  check("chunk 输入：教材内拒绝多文档", !!errWithin.error);
  const errCross = loadChunkInputs([{ inputPath: fileA }], { mode: "cross-document" });
  check("chunk 输入：教材间至少两份", !!errCross.error);

  // 词法 jaccard 与阈值缩放
  check("jaccard：恒等 = 1", jaccard(new Set(["a", "b"]), new Set(["a", "b"])) === 1);
  check("jaccard：不相交 = 0", jaccard(new Set(["a"]), new Set(["b"])) === 0);
  check("jaccard：半重叠 = 1/3", jaccard(new Set(["a", "b"]), new Set(["b", "c"])) === 1 / 3);
  check("词法阈值缩放常量 = 0.2", LEXICAL_THRESHOLD_SCALE === 0.2);

  // 判定缓存键：内容键（与教材组合无关）
  const fakeModel = { endpoint: "http://x", modelId: "m", temperature: 0.2, maxTokens: 4096 };
  const ca1 = { holisticHash: "aaa" };
  const cb1 = { holisticHash: "bbb" };
  const k1 = decisionCacheKey(ca1, cb1, "prompt", fakeModel);
  const k2 = decisionCacheKey(cb1, ca1, "prompt", fakeModel);
  const k3 = decisionCacheKey(ca1, { holisticHash: "ccc" }, "prompt", fakeModel);
  check("判定缓存键：无方向性", k1 === k2);
  check("判定缓存键：不同内容不同键", k1 !== k3);
  const k4 = decisionCacheKey(ca1, cb1, "prompt2", fakeModel);
  check("判定缓存键：prompt 变化键变化", k1 !== k4);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

try {
  testInputs();
  testPairSpace();
  testSampler();
  testValidators();
  testGraphGroups();
  testOutputsAndRegression();
  testMergedCaches();
  testChunkPairing();
  testRealSamples();
} catch (e) {
  failed++;
  failures.push(`未捕获异常：${e.stack || e.message}`);
  console.error(e);
}

console.log(`\n自测结果：${passed} 通过 / ${failed} 失败`);
if (failures.length) {
  console.error("失败清单：");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
process.exit(0);

// ⑧ 合并缓存（统一目录约定）：JSONL 合并存储 + 批次合并落盘
function testMergedCaches() {
  console.log("⑧ 合并缓存（cachestore / batches.jsonl / verdicts.jsonl）");
  const { createJsonlStore, readJsonlRecords } = require("../server/cachestore");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-cache-selftest-"));
  const store = createJsonlStore(path.join(dir, "pair-cache.jsonl"), "cacheKey");
  store.put({ cacheKey: "k1", verdict: { pairKey: "p1", decision: "explicit" } });
  store.put({ cacheKey: "k2", verdict: { pairKey: "p2", decision: "rejected" } });
  store.put({ cacheKey: "k1", verdict: { pairKey: "p1", decision: "hypothesis" } }); // 覆盖同键
  check("合并缓存：put/get 覆盖同键", store.get("k1").verdict.decision === "hypothesis" && store.get("k2").verdict.decision === "rejected" && store.get("kx") === null);
  // 坏行容忍：手工插一行坏数据后仍可读回全部合法行
  fs.appendFileSync(path.join(dir, "pair-cache.jsonl"), "{broken json\n", "utf8");
  const recs = readJsonlRecords(path.join(dir, "pair-cache.jsonl"));
  check("合并缓存：坏行跳过，合法行全读回", recs.length === 2 && recs.every((r) => r.cacheKey));
  // 批次合并落盘：batches.jsonl 逐行可读（kind/batchFile 字段）
  fs.appendFileSync(path.join(dir, "batches.jsonl"), JSON.stringify({ kind: "pair_batch", batchFile: "batch-0001", verdicts: [1, 2], at: "t" }) + "\n", "utf8");
  const batches = readJsonlRecords(path.join(dir, "batches.jsonl"));
  check("合并落盘：batches.jsonl 追加行可读回", batches.length === 1 && batches[0].kind === "pair_batch" && batches[0].verdicts.length === 2);
}
