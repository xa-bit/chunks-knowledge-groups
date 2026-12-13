"use strict";

/**
 * 知识点节点模型：上游 -knowledge.jsonl 的 knowledge[] 元素 → 统一内部节点。
 *
 * 设计约束（对应迁移指令 §4.1）：
 * - nodeId = documentId::chunkId::knowledgeId，多教材输入时全局唯一（chunkId 跨文档不唯一，
 *   不能单独作全局键；chunkIndex 是行主键，但同一文档内唯一性更强，故用 chunkId 组合）。
 * - 保留原始 knowledge id、原 proposition（不改写）、逐字 sourceEvidence、完整来源信息。
 * - 不做语义去重：两个教材中名称相同的变量/概念/过程绝不自动合并；只有"同一文档内
 *   proposition 完全相同"这类确定性重复才标记剔除（保留双方来源，原因可审计）。
 */

const { normText, shortHash } = require("./kgutil");

/** 全局唯一节点 id */
function makeNodeId(documentId, chunkId, knowledgeId) {
  return `${documentId}::${chunkId}::${knowledgeId}`;
}

/** 节点显示名（浏览/审计用）：documentId · chunk-001 · K3 */
function nodeLabel(node) {
  return `${node.documentId} · ${node.chunkId} · ${node.knowledgeId}`;
}

/**
 * 从上游 knowledge 元素构造内部节点。
 * 返回 { node } 或 { error }（结构性无效：缺 id / 缺 proposition）。
 */
function nodeFromKnowledge(row, k) {
  const knowledgeId = String(k && k.id || "").trim();
  const proposition = String(k && k.proposition || "").trim();
  if (!knowledgeId) return { error: "缺少知识 id" };
  if (!proposition) return { error: "proposition 为空" };
  const chunkOverview = row.chunkOverview && typeof row.chunkOverview === "object" ? row.chunkOverview : {};
  const sections = row.sections && typeof row.sections === "object" ? row.sections : {};
  const node = {
    nodeId: makeNodeId(row.documentId, row.chunkId, knowledgeId),
    knowledgeId, // 原始 id（如 K1），保留
    documentId: row.documentId,
    textbook: row.textbook || row.documentId,
    chunkId: row.chunkId,
    chunkIndex: row.chunkIndex,
    chapterPath: Array.isArray(sections.chapterPath) ? sections.chapterPath.slice() : [],
    sectionPath: Array.isArray(sections.sectionPath) ? sections.sectionPath.slice() : [],
    headings: Array.isArray(sections.headings) ? sections.headings.slice() : [],
    chapter: String(sections.chapter || ""),
    chunkOverview,
    proposition,
    knowledgeType: String(k.knowledgeType || "fact"),
    scientificSignificance: String(k.scientificSignificance || "medium"),
    generalizability: String(k.generalizability || "typical_empirical"),
    quantitativeStatus: String(k.quantitativeStatus || "qualitative"),
    independentValue: k.independentValue !== false,
    sourceEvidence: Array.isArray(k.sourceEvidence) ? k.sourceEvidence.map((e) => String(e || "").trim()).filter(Boolean) : [],
    keyEntities: strArray(k.keyEntities),
    keyVariables: strArray(k.keyVariables),
    keyProcesses: strArray(k.keyProcesses),
    contentHash: String(row.contentHash || ""),
    propositionHash: shortHash(normText(proposition), 16),
  };
  return { node };
}

function strArray(v) {
  return Array.isArray(v) ? v.map((x) => String(x || "").trim()).filter(Boolean) : [];
}

/**
 * 确定性剔除规则（不做 LLM 调用，原因可审计）：
 * - 同一文档内 proposition 归一化后完全相同的后续节点 → duplicate_proposition
 *   （首个节点保留；双方都保留在 nodes 里以便审计，仅重复方被标记 exclude）。
 * 返回 Map<nodeId, {reason, of}>。
 */
function deterministicExcludes(nodes) {
  const seen = new Map(); // propositionHash → 首个 nodeId
  const out = new Map();
  // 按输入顺序（文档、块、知识序）保证"首个"的确定性
  for (const n of nodes) {
    const first = seen.get(n.propositionHash);
    if (first) out.set(n.nodeId, { reason: "duplicate_proposition", of: first });
    else seen.set(n.propositionHash, n.nodeId);
  }
  return out;
}

/** 锚点集合：实体 + 变量 + 过程（归一化小写），供锚点倒排索引使用 */
function anchorSet(node) {
  const parts = [...node.keyEntities, ...node.keyVariables, ...node.keyProcesses];
  return new Set(parts.map((x) => normText(x).toLowerCase()).filter(Boolean));
}

/** 词法 token 集（proposition + 实体），供相似度分带。先分词再过滤（不能用 normText 压平后再切，否则只剩整串单 token） */
function tokenSet(node) {
  const text = `${node.proposition} ${(node.keyEntities || []).join(" ")}`.toLowerCase();
  return new Set(
    text
      .split(/[^a-z0-9ρσ]+/i)
      .filter((x) => x.length >= 3)
  );
}

module.exports = {
  makeNodeId,
  nodeLabel,
  nodeFromKnowledge,
  deterministicExcludes,
  anchorSet,
  tokenSet,
  strArray,
};
