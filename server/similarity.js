"use strict";

/**
 * 候选辅助特征：词法相似度分带 + 科学锚点倒排索引 + 可选 embedding。
 *
 * 定位（迁移指令 §6.1/§6.3）：相似度不再承担"决定候选能否进入验证"的职责，
 * 只用于多样性通道分带、候选描述与统计分析。没有 embedding 服务时全部功能可用。
 */

const { normText, pairKeyOf } = require("./kgutil");
const { anchorSet, tokenSet } = require("./nodes");

/** 词法 jaccard（tokenSet 来自 nodes.tokenSet） */
function jaccardSimilarity(nodeA, nodeB, tokenSets) {
  const a = tokenSets.get(nodeA.nodeId) || tokenSet(nodeA);
  const b = tokenSets.get(nodeB.nodeId) || tokenSet(nodeB);
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** 相似度分带：按 settings.sampling.similarityBands 的 [min,max) 区间判定 */
function createBander(bands) {
  const defs = [
    { band: "low", range: (bands && bands.low) || [0, 0.08] },
    { band: "medium", range: (bands && bands.medium) || [0.08, 0.25] },
    { band: "high", range: (bands && bands.high) || [0.25, 1.01] },
  ];
  return (sim) => {
    for (const d of defs) {
      if (sim >= d.range[0] && sim < d.range[1]) return d.band;
    }
    return "high";
  };
}

/**
 * 锚点倒排索引：科学锚点（实体/变量/过程，归一化）→ 拥有该锚点的节点列表。
 * 供 anchor_guided 通道随机抽取共享锚点候选（不作必要条件、不取 Top）。
 */
function buildAnchorIndex(nodes) {
  const index = new Map(); // term → nodeId[]
  for (const n of nodes) {
    for (const term of anchorSet(n)) {
      if (!index.has(term)) index.set(term, []);
      index.get(term).push(n);
    }
  }
  // 权重 = 该锚点下可构成的配对数 C(len,2)（用于按锚点加权随机）
  const terms = [...index.keys()];
  const weights = terms.map((t) => pairsCount(index.get(t).length));
  const total = weights.reduce((s, w) => s + w, 0);
  return { index, terms, weights, total };
}

function pairsCount(n) {
  return n > 1 ? (n * (n - 1)) / 2 : 0;
}

/**
 * 随机抽一个"共享至少一个科学锚点"的候选对。
 * 加权随机选锚点 → 该锚点 posting list 内随机配对。返回 {nodeA, nodeB, shared} | null。
 */
function sampleAnchorPair(anchorIdx, rand) {
  const { index, terms, weights, total } = anchorIdx;
  if (!total) return null;
  let x = rand() * total;
  let term = terms[terms.length - 1];
  for (let i = 0; i < terms.length; i++) {
    if (x < weights[i]) {
      term = terms[i];
      break;
    }
    x -= weights[i];
  }
  const posting = index.get(term);
  if (!posting || posting.length < 2) return null;
  const i = Math.floor(rand() * posting.length);
  let j = Math.floor(rand() * (posting.length - 1));
  if (j >= i) j += 1;
  const a = posting[i];
  const b = posting[j];
  if (!a || !b || a.nodeId === b.nodeId) return null;
  const [nodeA, nodeB] = [a, b].sort((p, q) => p.nodeId.localeCompare(q.nodeId));
  return { nodeA, nodeB, shared: [term] };
}

/** 两节点的共享锚点（记录进候选，供审计"为什么被抽中"） */
function sharedAnchors(nodeA, nodeB) {
  const a = anchorSet(nodeA);
  const b = anchorSet(nodeB);
  const out = [];
  for (const t of a) if (b.has(t)) out.push(t);
  return out.slice(0, 12);
}

// ---------------------------------------------------------------------------
// 可选 embedding 特征（OpenAI 兼容 /embeddings）。未配置时 diversity 通道退回词法分带。
// ---------------------------------------------------------------------------

async function embedNodes(nodes, cfg, { onLog = () => {} } = {}) {
  if (!cfg || !cfg.enabled || !cfg.endpoint || !cfg.modelId) return null;
  const { requestJson } = require("./util");
  const vectors = new Map();
  const texts = nodes.map((n) => n.proposition);
  const batchSize = 32;
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize).map((t) => String(t || "").slice(0, 2000));
    try {
      const res = await requestJson(`${String(cfg.endpoint).replace(/\/+$/, "")}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
        body: { model: cfg.modelId, input: batch },
        timeoutMs: 60000,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = res.json && res.json.data;
      if (!Array.isArray(data) || data.length !== batch.length) throw new Error("embeddings 响应数量不匹配");
      data.forEach((d, j) => {
        if (Array.isArray(d.embedding)) vectors.set(nodes[i + j].nodeId, Float32Array.from(d.embedding));
      });
    } catch (e) {
      onLog(`  embeddings 批次失败（退回词法分带）: ${e.message}`);
      return null;
    }
  }
  onLog(`  embeddings 完成：${vectors.size}/${nodes.length} 个知识点`);
  return vectors;
}

function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length) return null;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < vecA.length; i++) {
    dot += vecA[i] * vecB[i];
    na += vecA[i] * vecA[i];
    nb += vecB[i] * vecB[i];
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

/** embedding 相似度 → [0,1) 分带输入（cosine ∈ [-1,1]，映射 (x+1)/2） */
function embeddingBandInput(vecA, vecB) {
  const c = cosineSimilarity(vecA, vecB);
  return c === null ? null : (c + 1) / 2;
}

module.exports = {
  jaccardSimilarity,
  createBander,
  buildAnchorIndex,
  sampleAnchorPair,
  sharedAnchors,
  embedNodes,
  cosineSimilarity,
  embeddingBandInput,
  pairKeyOf,
  normText,
};
