"use strict";

/**
 * 跨 chunk 综合知识点发现（Stage 2–5）的输入数据契约：
 * 读取 Stage 1 保留对（retained-pairs.jsonl）+ 双方完整单块知识包（ChunkBundle）：
 *   - -chunk-knowledge.jsonl：holisticKnowledgePoint / keyConcepts
 *   - -knowledge.jsonl：chunkOverview + 全部单独 knowledge points（含变量/过程/证据全字段）+ mathTargets
 *   - -chunks.jsonl（可选）：原始正文作为辅助证据校验源（不替代完整 inventory）
 *
 * 严格约束：
 *   1. Stage 2–5 必须受 Stage 1 保留对约束，不再构建全书全局 K×K 配对池；
 *   2. 任何短 ID（K1/K2）都经 kpByLocalId 还原为全局唯一 nodeId（documentId::chunkId::K1）；
 *   3. 超长 inventory 绝不静默截断丢弃知识点——按字符预算切批覆盖并记录实际覆盖统计。
 */

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { loadKnowledgeFile, loadOptionalChunks } = require("./knowledge-input");
const { loadChunkKnowledgeFile } = require("./chunk-input");
const { findChunksForKnowledge, findChunkKnowledgeForKnowledge, knowledgeStem } = require("./scanner");
const { readJsonlRecords } = require("./cachestore");
const { shortHash } = require("./kgutil");

function sha1(s) {
  return createHash("sha1").update(String(s || "")).digest("hex");
}

/** 标准化上游 v5 mathTargets（如存在，精简保留方程/变量/假设/适用条件与关联 KP） */
function normalizeMathTargets(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((m) => m && typeof m === "object" && (m.id || m.statement))
    .map((m) => ({
      id: String(m.id || "").trim(),
      type: String(m.type || "").trim(),
      statement: String(m.statement || "").trim(),
      equations: Array.isArray(m.equations) ? m.equations.map((x) => String(x || "").trim()).filter(Boolean) : [],
      variables: Array.isArray(m.variables)
        ? m.variables
            .filter((v) => v && (v.symbol || v.meaning))
            .map((v) => ({ symbol: String(v.symbol || "").trim(), meaning: String(v.meaning || "").trim() }))
        : [],
      assumptions: Array.isArray(m.assumptions) ? m.assumptions.map((x) => String(x || "").trim()).filter(Boolean) : [],
      applicability: String(m.applicability || "").trim(),
      linkedPoints: Array.isArray(m.linkedPoints) ? m.linkedPoints.map((x) => String(x || "").trim()).filter(Boolean) : [],
      sourceEvidence: Array.isArray(m.sourceEvidence) ? m.sourceEvidence.map((x) => String(x || "").trim()).filter(Boolean) : [],
    }));
}

/**
 * 读取 Stage 1 产物目录或 retained-pairs.jsonl 文件。
 * 返回 { screeningDir, retainedPath, manifest, pairs[], stage1Stats }。
 */
function loadStage1RetainedPairs(stage1Path) {
  if (!stage1Path) return { error: "缺少 Stage 1 保留对路径（retained-pairs.jsonl 或 chunk-pairing 目录）" };
  const resolved = path.resolve(String(stage1Path));
  let screeningDir = resolved;
  let retainedPath = resolved;
  try {
    const st = fs.statSync(resolved);
    if (st.isDirectory()) {
      retainedPath = path.join(resolved, "retained-pairs.jsonl");
      if (!fs.existsSync(retainedPath) && fs.existsSync(path.join(resolved, "chunk-pairing", "retained-pairs.jsonl"))) {
        screeningDir = path.join(resolved, "chunk-pairing");
        retainedPath = path.join(screeningDir, "retained-pairs.jsonl");
      }
    } else {
      screeningDir = path.dirname(resolved);
    }
  } catch {
    return { error: `Stage 1 路径不存在：${resolved}` };
  }
  if (!fs.existsSync(retainedPath)) {
    return { error: `未找到 Stage 1 保留对文件：${retainedPath}（请先运行阶段 A chunk 配对初筛）` };
  }
  const rawPairs = readJsonlRecords(retainedPath);
  const pairs = [];
  const invalid = [];
  for (const r of rawPairs) {
    if (!r || !r.documentA || !r.chunkA || !r.documentB || !r.chunkB) {
      invalid.push(r);
      continue;
    }
    const pairId = String(r.pairId || `pair-${r.chunkA}-${r.chunkB}`).trim();
    const chunkKeyA = `${r.documentA}::${r.chunkA}`;
    const chunkKeyB = `${r.documentB}::${r.chunkB}`;
    pairs.push({
      pairId,
      pairKey: String(r.pairKey || `${chunkKeyA}::${chunkKeyB}`),
      bookPair: String(r.bookPair || ""),
      documentA: String(r.documentA),
      documentB: String(r.documentB),
      chunkA: String(r.chunkA),
      chunkB: String(r.chunkB),
      chunkAIndex: Number.isFinite(Number(r.chunkAIndex)) ? Number(r.chunkAIndex) : parseChunkIndex(r.chunkA),
      chunkBIndex: Number.isFinite(Number(r.chunkBIndex)) ? Number(r.chunkBIndex) : parseChunkIndex(r.chunkB),
      chunkKeyA,
      chunkKeyB,
      chapterA: String(r.chapterA || ""),
      chapterB: String(r.chapterB || ""),
      similarity: typeof r.similarity === "number" && Number.isFinite(r.similarity) ? r.similarity : null,
      connectionBasis: Array.isArray(r.connectionBasis) ? r.connectionBasis.map(String) : [],
      stage1Reason: String(r.reason || ""),
      stage1Confidence: String(r.confidence || ""),
    });
  }
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(screeningDir, "manifest.json"), "utf8"));
  } catch { /* 可选 */ }
  let stage1Stats = null;
  try {
    stage1Stats = JSON.parse(fs.readFileSync(path.join(screeningDir, "statistics.json"), "utf8"));
  } catch { /* 可选 */ }
  return { screeningDir, retainedPath, manifest, stage1Stats, pairs, invalidCount: invalid.length };
}

function parseChunkIndex(chunkId) {
  const m = /(\d+)$/.exec(String(chunkId || ""));
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * 筛选 Stage 1 保留对（支持按 pairIds / chunkPairs / lowestSimilarity / topSimilarity / limit 过滤）。
 * 排序稳定性：similarity 相同按 pairId 字典序。
 */
function selectStage1Pairs(pairs, filter = {}) {
  let out = pairs.slice();
  if (Array.isArray(filter.pairIds) && filter.pairIds.length) {
    const want = new Set(filter.pairIds.map((x) => String(x).trim()).filter(Boolean));
    out = out.filter((p) => want.has(p.pairId));
  }
  if (Array.isArray(filter.chunkPairs) && filter.chunkPairs.length) {
    const normPair = (s) => {
      const parts = String(s || "").split(/[:⇄↔,]+/).map((x) => x.trim()).filter(Boolean);
      return parts.length >= 2 ? [parts[0], parts[1]].sort().join("::") : "";
    };
    const want = new Set(filter.chunkPairs.map(normPair).filter(Boolean));
    out = out.filter((p) => want.has([p.chunkA, p.chunkB].sort().join("::")));
  }
  if (Number(filter.lowestSimilarity) > 0) {
    const n = Math.floor(Number(filter.lowestSimilarity));
    out.sort((a, b) => {
      const sa = a.similarity == null ? Infinity : a.similarity;
      const sb = b.similarity == null ? Infinity : b.similarity;
      return sa !== sb ? sa - sb : a.pairId.localeCompare(b.pairId);
    });
    out = out.slice(0, n);
  } else if (Number(filter.topSimilarity) > 0) {
    const n = Math.floor(Number(filter.topSimilarity));
    out.sort((a, b) => {
      const sa = a.similarity == null ? -Infinity : a.similarity;
      const sb = b.similarity == null ? -Infinity : b.similarity;
      return sa !== sb ? sb - sa : a.pairId.localeCompare(b.pairId);
    });
    out = out.slice(0, n);
  }
  if (Number(filter.limit) > 0) {
    out = out.slice(0, Math.floor(Number(filter.limit)));
  }
  return out;
}

/**
 * 构建所有输入文档的 ChunkBundle 索引（chunkKey → ChunkBundle）。
 * inputs: [{ inputPath, stem?, chunksPath?, chunkKnowledgePath? }]
 */
function loadChunkBundles(inputs) {
  const documents = [];
  const bundlesByKey = new Map();
  const nodesById = new Map();
  const issues = {
    parseErrors: [],
    missingFields: [],
    invalidKnowledge: [],
    missingHolisticChunks: [],
    chunkAlignment: {},
    duplicateDocuments: [],
  };
  const seenDocs = new Map();

  for (const entry of inputs || []) {
    const inputPath = path.resolve(String(entry.inputPath || ""));
    if (!fs.existsSync(inputPath)) return { error: `知识文件不存在：${inputPath}` };
    const stem = entry.stem || knowledgeStem(inputPath);
    const doc = loadKnowledgeFile(inputPath, { stemHint: stem });
    if (seenDocs.has(doc.documentId)) {
      issues.duplicateDocuments.push({ documentId: doc.documentId, first: seenDocs.get(doc.documentId), second: inputPath });
      return { error: `同一教材重复输入：${doc.documentId}` };
    }
    seenDocs.set(doc.documentId, inputPath);

    // 整体知识概括（-chunk-knowledge.jsonl）：显式指定优先，否则自动在同目录探测
    const ckPath = entry.chunkKnowledgePath || findChunkKnowledgeForKnowledge(inputPath);
    const ckByChunkKey = new Map();
    if (ckPath && fs.existsSync(ckPath)) {
      const ckDoc = loadChunkKnowledgeFile(ckPath, { stemHint: stem });
      for (const c of ckDoc.chunks) ckByChunkKey.set(c.chunkKey, c);
    }

    // 原始 chunk 正文（-chunks.jsonl，可选辅助证据源）
    const chunksPath = entry.chunksPath !== undefined ? entry.chunksPath : findChunksForKnowledge(inputPath);
    let chunksMap = new Map();
    if (chunksPath && fs.existsSync(chunksPath)) {
      const { map, alignment } = loadOptionalChunks(chunksPath, doc.documentId);
      chunksMap = map;
      issues.chunkAlignment[doc.documentId] = alignment;
    }

    // 按 chunkKey 聚合知识点节点与显式关系
    const nodesByChunkKey = new Map();
    for (const n of doc.nodes) {
      nodesById.set(n.nodeId, n);
      const ck = `${n.documentId}::${n.chunkId}`;
      if (!nodesByChunkKey.has(ck)) nodesByChunkKey.set(ck, []);
      nodesByChunkKey.get(ck).push(n);
    }
    const relsByChunkKey = new Map();
    for (const r of doc.explicitRelations) {
      const ck = `${r.sourceDocument}::${r.sourceChunkId}`;
      if (!relsByChunkKey.has(ck)) relsByChunkKey.set(ck, []);
      relsByChunkKey.get(ck).push(r);
    }

    for (const [, row] of doc.chunkRows) {
      const chunkKey = `${row.documentId}::${row.chunkId}`;
      const ckInfo = ckByChunkKey.get(chunkKey) || null;
      const kpList = nodesByChunkKey.get(chunkKey) || [];
      const mathTargets = normalizeMathTargets(row.mathTargets);
      const sections = row.sections && typeof row.sections === "object" ? row.sections : {};
      const chunkOverview = row.chunkOverview && typeof row.chunkOverview === "object" ? row.chunkOverview : {};
      const ctx = chunksMap.get(`${row.documentId}::${row.chunkIndex}`) || null;
      const holistic = (ckInfo && ckInfo.holistic) || String(chunkOverview.mainPurpose || "").trim();
      if (!ckInfo || !ckInfo.holistic) {
        issues.missingHolisticChunks.push({ chunkKey, fallbackUsed: !!holistic });
      }
      const kpByLocalId = new Map();
      for (const n of kpList) kpByLocalId.set(n.knowledgeId, n);

      // 构造用于逐字证据校验的语料：优先正文 + 全部 KP/mathTarget 的 sourceEvidence（即使无 chunks.jsonl 也可核验）
      const corpusParts = [];
      if (ctx && ctx.content) corpusParts.push(ctx.content);
      for (const n of kpList) {
        for (const e of n.sourceEvidence || []) corpusParts.push(e);
      }
      for (const m of mathTargets) {
        for (const e of m.sourceEvidence || []) corpusParts.push(e);
      }
      const evidenceCorpus = corpusParts.join("\n");

      const inventoryHash = sha1(
        JSON.stringify({
          holistic,
          overview: chunkOverview,
          kps: kpList.map((n) => ({
            id: n.knowledgeId,
            p: n.proposition,
            t: n.knowledgeType,
            ev: n.sourceEvidence,
            v: n.keyVariables,
            pr: n.keyProcesses,
          })),
          mts: mathTargets.map((m) => ({ id: m.id, eq: m.equations, st: m.statement })),
        })
      ).slice(0, 20);

      const bundle = {
        chunkKey,
        documentId: row.documentId,
        textbook: row.textbook || doc.textbook,
        chunkId: row.chunkId,
        chunkIndex: row.chunkIndex,
        chapter: Array.isArray(sections.chapterPath) && sections.chapterPath.length ? sections.chapterPath.join(" > ") : String(sections.chapter || ""),
        chapterPath: Array.isArray(sections.chapterPath) ? sections.chapterPath.slice() : [],
        sectionPath: Array.isArray(sections.sectionPath) ? sections.sectionPath.slice() : [],
        headings: Array.isArray(sections.headings) ? sections.headings.slice() : [],
        holistic,
        holisticSource: ckInfo && ckInfo.holistic ? "chunk_knowledge" : "chunk_overview_fallback",
        holisticHash: shortHash(holistic, 16),
        keyConcepts: (ckInfo && ckInfo.keyConcepts) || [],
        chunkOverview: {
          mainPurpose: String(chunkOverview.mainPurpose || "").trim(),
          scope: String(chunkOverview.scope || "").trim(),
          mainTopics: Array.isArray(chunkOverview.mainTopics) ? chunkOverview.mainTopics.map(String) : [],
        },
        knowledgePoints: kpList,
        kpByLocalId,
        mathTargets,
        explicitRelations: relsByChunkKey.get(chunkKey) || [],
        content: ctx ? ctx.content : "",
        contentHash: String(row.contentHash || (ckInfo && ckInfo.contentHash) || ""),
        charLen: Number(row.charLen) || (ctx ? ctx.charLen : 0),
        inventoryHash,
        evidenceCorpus,
      };
      bundlesByKey.set(chunkKey, bundle);
    }

    documents.push({
      documentId: doc.documentId,
      textbook: doc.textbook,
      stem: doc.stem,
      inputPath,
      chunksPath: chunksPath && fs.existsSync(chunksPath) ? chunksPath : "",
      chunkKnowledgePath: ckPath && fs.existsSync(ckPath) ? ckPath : "",
      stats: doc.stats,
    });
    issues.parseErrors.push(...doc.issues.parseErrors);
    issues.missingFields.push(...doc.issues.missingFields);
    issues.invalidKnowledge.push(...doc.issues.invalidKnowledge);
  }

  return { documents, bundlesByKey, nodesById, issues };
}

/**
 * 将单个 knowledge point 序列化为喂给 LLM 的完整字段对象（指南 §4.1 全保留，不丢变量/过程/证据）。
 */
function serializeKnowledgePoint(n) {
  return {
    id: n.knowledgeId,
    proposition: n.proposition,
    knowledge_type: n.knowledgeType,
    scientific_significance: n.scientificSignificance,
    generalizability: n.generalizability,
    quantitative_status: n.quantitativeStatus,
    independent_value: n.independentValue,
    source_evidence: n.sourceEvidence || [],
    key_entities: n.keyEntities || [],
    key_variables: n.keyVariables || [],
    key_processes: n.keyProcesses || [],
  };
}

/** 序列化单个 chunk 的分析载荷（支持传入子集 kpSubset 用于超大 chunk 分批覆盖） */
function serializeChunkSide(bundle, kpSubset = null) {
  const kps = kpSubset || bundle.knowledgePoints;
  const side = {
    document_id: bundle.documentId,
    textbook: bundle.textbook,
    chunk_id: bundle.chunkId,
    chunk_index: bundle.chunkIndex,
    chapter: bundle.chapter,
    section_path: bundle.sectionPath.slice(0, 6),
    holistic_summary: bundle.holistic,
    chunk_overview: bundle.chunkOverview,
    knowledge_points: kps.map(serializeKnowledgePoint),
  };
  if (bundle.mathTargets && bundle.mathTargets.length) {
    const subsetIds = kpSubset ? new Set(kpSubset.map((n) => n.knowledgeId)) : null;
    const relevantMts = subsetIds
      ? bundle.mathTargets.filter((m) => !m.linkedPoints.length || m.linkedPoints.some((id) => subsetIds.has(id)))
      : bundle.mathTargets;
    if (relevantMts.length) {
      side.math_targets = relevantMts.map((m) => ({
        id: m.id,
        type: m.type,
        statement: m.statement,
        equations: m.equations,
        variables: m.variables,
        assumptions: m.assumptions,
        applicability: m.applicability,
        linked_points: m.linkedPoints,
      }));
    }
  }
  return side;
}

/**
 * 按字符预算规划 Stage 2 批次（指南 §10.3）：
 * - 正常规模（≤ charBudget）：单批完整覆盖双方全部知识点（不拆）；
 * - 超长规模：不截断丢弃任何知识点，而是将较大一侧的 knowledgePoints 均分切片，
 *   保证 100% 知识点被分析，并显式返回 coverage 记录。
 */
function planInventoryBatches(bundleA, bundleB, charBudget = 24000) {
  const fullA = serializeChunkSide(bundleA);
  const fullB = serializeChunkSide(bundleB);
  const fullSize = JSON.stringify(fullA).length + JSON.stringify(fullB).length;
  if (fullSize <= charBudget || (bundleA.knowledgePoints.length <= 2 && bundleB.knowledgePoints.length <= 2)) {
    return {
      batched: false,
      batches: [{ batchIndex: 1, totalBatches: 1, kpsA: bundleA.knowledgePoints, kpsB: bundleB.knowledgePoints }],
      coverage: {
        totalKpsA: bundleA.knowledgePoints.length,
        totalKpsB: bundleB.knowledgePoints.length,
        coveredKpsA: bundleA.knowledgePoints.length,
        coveredKpsB: bundleB.knowledgePoints.length,
        fullChars: fullSize,
        batched: false,
        batchCount: 1,
      },
    };
  }
  // 切较大的一侧（保证每批至少 2 条 KP，且所有 KP 精确覆盖一次）
  const splitA = JSON.stringify(fullA).length >= JSON.stringify(fullB).length && bundleA.knowledgePoints.length > 2;
  const targetSide = splitA ? bundleA.knowledgePoints : bundleB.knowledgePoints;
  const fixedSize = splitA ? JSON.stringify(fullB).length : JSON.stringify(fullA).length;
  const avail = Math.max(4000, charBudget - fixedSize);
  const slices = [];
  let cur = [];
  let curLen = 0;
  for (const kp of targetSide) {
    const kpLen = JSON.stringify(serializeKnowledgePoint(kp)).length;
    if (cur.length && curLen + kpLen > avail) {
      slices.push(cur);
      cur = [kp];
      curLen = kpLen;
    } else {
      cur.push(kp);
      curLen += kpLen;
    }
  }
  if (cur.length) slices.push(cur);
  const batches = slices.map((slice, idx) => ({
    batchIndex: idx + 1,
    totalBatches: slices.length,
    kpsA: splitA ? slice : bundleA.knowledgePoints,
    kpsB: splitA ? bundleB.knowledgePoints : slice,
  }));
  return {
    batched: batches.length > 1,
    batches,
    coverage: {
      totalKpsA: bundleA.knowledgePoints.length,
      totalKpsB: bundleB.knowledgePoints.length,
      coveredKpsA: bundleA.knowledgePoints.length,
      coveredKpsB: bundleB.knowledgePoints.length,
      fullChars: fullSize,
      batched: batches.length > 1,
      batchCount: batches.length,
      splitSide: splitA ? "A" : "B",
    },
  };
}

/**
 * 将本地短 ID（K1）或完整 nodeId 还原为本 chunk 内合法的 { localId, nodeId, node }；
 * 无效/跨块/悬空 ID 被过滤并记录，绝不静默伪造。
 */
function resolveLocalKpIds(ids, bundle) {
  const valid = [];
  const invalid = [];
  const seen = new Set();
  for (const raw of Array.isArray(ids) ? ids : []) {
    const s = String(raw || "").trim();
    if (!s) continue;
    let node = bundle.kpByLocalId.get(s) || null;
    if (!node && s.includes("::")) {
      // 容错：若模型返回完整 nodeId 且属于本 chunk，也识别还原
      const tail = s.split("::").pop();
      const cand = bundle.kpByLocalId.get(tail);
      if (cand && cand.nodeId === s) node = cand;
    }
    if (!node) {
      invalid.push(s);
      continue;
    }
    if (seen.has(node.nodeId)) continue;
    seen.add(node.nodeId);
    valid.push({ localId: node.knowledgeId, nodeId: node.nodeId, node });
  }
  return { valid, invalid };
}

/** 从 Stage 1 manifest 自动推导对应的 -knowledge.jsonl 输入列表（便捷 CLI/Web） */
function inferKnowledgeInputsFromStage1(stage1) {
  const out = [];
  const manifestInputs = (stage1 && stage1.manifest && Array.isArray(stage1.manifest.inputs)) ? stage1.manifest.inputs : [];
  for (const item of manifestInputs) {
    const ckPath = String(item && item.inputPath || "").trim();
    if (!ckPath) continue;
    const kPath = ckPath.replace(/-chunk-knowledge\.jsonl$/i, "-knowledge.jsonl");
    if (kPath !== ckPath && fs.existsSync(kPath)) {
      out.push({
        inputPath: kPath,
        stem: item.stem || knowledgeStem(kPath),
        chunkKnowledgePath: fs.existsSync(ckPath) ? ckPath : "",
        chunksPath: findChunksForKnowledge(kPath),
      });
    }
  }
  return out;
}

module.exports = {
  loadStage1RetainedPairs,
  selectStage1Pairs,
  loadChunkBundles,
  serializeKnowledgePoint,
  serializeChunkSide,
  planInventoryBatches,
  resolveLocalKpIds,
  inferKnowledgeInputsFromStage1,
  normalizeMathTargets,
};
