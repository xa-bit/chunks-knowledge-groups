"use strict";

/**
 * 虚拟候选配对总体与分层（本项目核心之一）。
 *
 * 取代 chunks-q-factual 的"相似度评分→全局排序→Top-4N 截断"（complexity.js
 * generatePairwiseCandidates）。新方法：
 * - 不物化任何全量 pair：理论配对数用公式计算（C(k,2)、ΣNi·Nj），
 *   抽样用"加权叶子块 + 组合数 unrank"按需生成单个配对，内存 O(节点数)。
 * - 分层（2026-12 简化）：
 *     教材内：整本教材单一配对池（within_document，C(N,2)，不再按同 chunk /
 *             跨 chunk / 跨章分层抽样）；每条候选仍逐对记录 relationScope
 *             （same_chunk / cross_chunk）与 crossChapter（是否跨章），
 *             chunk 来源（chunkId/chunkIndex）在产物行中保留。
 *     教材间：每个教材组合一层（cross:<docA>::<docB>）。
 * - 抽样层只承担配额与覆盖统计；关系是否存在由 LLM 验证判定。
 */

const { sortedPair } = require("./kgutil");

const STRATA_WITHIN = [
  { key: "within_document", label: "教材内全文档配对池（不按 chunk/章节分层）", scopeLevel: 2, scope: "within_document" },
];

/** 教材间模式：每个教材组合一个独立抽样层 */
function crossStratumKey(docA, docB) {
  const [a, b] = sortedPair(docA, docB);
  return `cross:${a}::${b}`;
}

/** 组合数 C(n,2) */
function pairsCount(n) {
  return n > 1 ? (n * (n - 1)) / 2 : 0;
}

/**
 * 组合数 unrank：把 [0, C(k,2)) 中的序号 i 映射为节点列表下标对 (a,b)，a<b。
 * O(k) 循环，节点列表规模下完全可控。
 */
function unrankPair(nodes, i) {
  const k = nodes.length;
  let a = 0;
  let acc = 0;
  for (; a < k - 1; a++) {
    const cnt = k - 1 - a;
    if (i < acc + cnt) break;
    acc += cnt;
  }
  const b = a + 1 + (i - acc);
  return { nodeA: nodes[a], nodeB: nodes[Math.min(b, k - 1)] };
}

/** 笛卡尔积 unrank：序号 i → (x=i/lenB, y=i%lenB) */
function unrankProduct(listA, listB, i) {
  const lenB = Math.max(1, listB.length);
  return { nodeA: listA[Math.floor(i / lenB) % listA.length], nodeB: listB[i % lenB] };
}

/**
 * 构建虚拟配对空间。
 * @param {Object} p
 * @param {Array}  p.nodes     候选节点（调用方已剔除确定性重复节点）
 * @param {string} p.mode      "within-document" | "cross-document"
 * @returns 空间对象 {mode, eligibleCount, strata, stratumKeys, totalCount,
 *   sampleFromStratum(key, rand), classifyPair(nodeA, nodeB), stratumMeta(key)}
 */
function buildPairSpace({ nodes, mode }) {
  const eligible = nodes.slice();
  // 节点 → 文档/chunk/章节元信息（classifyPair 逐对判定 scope 与跨章用）
  const meta = new Map(); // nodeId → {docId, chunkKey, chapterKey}

  const chapterKeyOf = (n) => {
    const parts = Array.isArray(n.chapterPath) && n.chapterPath.length ? n.chapterPath : n.chapter ? [n.chapter] : [];
    return parts.length ? parts.join(" > ") : "(no chapter)";
  };

  for (const n of eligible) {
    meta.set(n.nodeId, {
      docId: n.documentId,
      chunkKey: `${n.documentId}::${n.chunkId}`,
      chapterKey: chapterKeyOf(n),
    });
  }

  // ---- 按 docId 分组，枚举叶子块（每块 count + sample(i)，全部虚拟） ----
  const byDoc = new Map();
  for (const n of eligible) {
    if (!byDoc.has(n.documentId)) byDoc.set(n.documentId, []);
    byDoc.get(n.documentId).push(n);
  }

  const leaves = []; // {stratum, kind, label, count, sample(i)}
  const leafByStratum = new Map();

  const addLeaf = (leaf) => {
    leaves.push(leaf);
    if (!leafByStratum.has(leaf.stratum)) leafByStratum.set(leaf.stratum, []);
    leafByStratum.get(leaf.stratum).push(leaf);
  };

  if (mode === "within-document") {
    // 教材内：每份教材一个配对池叶子（unrankPair 枚举该文档全部 C(N,2) 组合，
    // 不再按同 chunk / 跨 chunk / 跨章切层；每对的 scope 信息由 classifyPair 逐对记录）
    for (const [docId, docNodes] of byDoc) {
      const count = pairsCount(docNodes.length);
      if (!count) continue;
      addLeaf({
        stratum: "within_document",
        kind: "document_pool",
        label: `${docId} · 全文档配对池（${docNodes.length} 知识点）`,
        count,
        detail: { docId },
        sample: (i) => unrankPair(docNodes, i),
      });
    }
  } else {
    // cross-document：每个教材组合一叶
    const docIds = [...byDoc.keys()].sort();
    for (let i = 0; i < docIds.length; i++) {
      for (let j = i + 1; j < docIds.length; j++) {
        const a = byDoc.get(docIds[i]);
        const b = byDoc.get(docIds[j]);
        const key = crossStratumKey(docIds[i], docIds[j]);
        const count = a.length * b.length;
        if (!count) continue;
        addLeaf({
          stratum: key,
          kind: "cross_document_pair",
          label: `${docIds[i]} × ${docIds[j]}`,
          count,
          detail: { docPair: [docIds[i], docIds[j]] },
          sample: (idx) => unrankProduct(a, b, idx),
        });
      }
    }
  }

  // ---- 分层聚合 ----
  const strataDefs =
    mode === "within-document"
      ? STRATA_WITHIN
      : [...leafByStratum.keys()].sort().map((key) => {
          const [a, b] = key.slice("cross:".length).split("::");
          return { key, label: `教材间 ${a} × ${b}`, scopeLevel: 3, scope: "cross_document", relationScope: "cross_document" };
        });
  const strata = new Map();
  for (const def of strataDefs) {
    const ls = leafByStratum.get(def.key) || [];
    strata.set(def.key, { ...def, leaves: ls, count: ls.reduce((s, l) => s + l.count, 0) });
  }
  const stratumKeys = [...strata.keys()];
  const totalCount = [...strata.values()].reduce((s, st) => s + st.count, 0);

  /** 在指定层内均匀抽取一个候选（加权叶子 + 层内 unrank；可能返回已抽过的 pair，由 sampler 去重） */
  function sampleFromStratum(key, rand) {
    const st = strata.get(key);
    if (!st || !st.count) return null;
    // 加权选叶子（count 即权重；层叶子数可能上千，累积和法）
    let x = rand() * st.count;
    let leaf = st.leaves[st.leaves.length - 1];
    for (const l of st.leaves) {
      if (x < l.count) {
        leaf = l;
        break;
      }
      x -= l.count;
    }
    const idx = Math.floor(rand() * leaf.count);
    const { nodeA, nodeB } = leaf.sample(idx);
    if (!nodeA || !nodeB || nodeA.nodeId === nodeB.nodeId) return null;
    return { nodeA, nodeB, leaf };
  }

  /** 判定一对节点的抽样层与 scope 信息（不查叶子，直接由元信息推导，供记录与覆盖统计） */
  function classifyPair(nodeA, nodeB) {
    const ma = meta.get(nodeA.nodeId);
    const mb = meta.get(nodeB.nodeId);
    if (!ma || !mb) return null;
    if (mode === "cross-document" || ma.docId !== mb.docId) {
      const key = crossStratumKey(ma.docId, mb.docId);
      return {
        stratumKey: strata.has(key) ? key : crossStratumKey(ma.docId, mb.docId),
        scopeLevel: 3,
        scope: "cross_document",
        relationScope: "cross_document",
        chapterPair: [ma.chapterKey, mb.chapterKey],
        docPair: [ma.docId, mb.docId],
        crossChapter: null, // 跨教材时章节比较无意义（用 docPair 区分来源）
      };
    }
    const sameChunk = ma.chunkKey === mb.chunkKey;
    return {
      stratumKey: "within_document", // 教材内单一配对池；scope 信息逐对记录
      scopeLevel: sameChunk ? 1 : 2,
      scope: "within_document",
      relationScope: sameChunk ? "same_chunk" : "cross_chunk",
      chapterPair: [ma.chapterKey, mb.chapterKey],
      docPair: [ma.docId],
      crossChapter: ma.chapterKey !== mb.chapterKey,
    };
  }

  return {
    mode,
    eligibleCount: eligible.length,
    eligibleNodes: eligible, // 锚点索引/特征构建用（与 eligibleCount 同一数组）
    strata,
    stratumKeys,
    totalCount,
    sampleFromStratum,
    classifyPair,
  };
}

module.exports = { buildPairSpace, crossStratumKey, pairsCount, unrankPair, unrankProduct, STRATA_WITHIN };
