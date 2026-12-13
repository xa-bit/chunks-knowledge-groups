"use strict";

/**
 * 输入契约：读取并校验上游 md-chunks-factual 的 <stem>-knowledge.jsonl（必要输入），
 * 可选加载配对的 <stem>-chunks.jsonl（辅助正文上下文）。本模块不做任何知识点提取——
 * 提取完全属于上游项目；这里只做结构校验、标准化、显式关系导入与问题记录。
 *
 * 真实行结构（已按上游源码 knowledge-pipeline.js buildKnowledgeRow 与本地真实样例验证）：
 *   { schemaVersion, documentId, textbook, chunkIndex, chunkId, summary,
 *     sections:{chapter, chapterPath[], sectionPath[], headings[], part},
 *     charLen, contentHash, quota, chunkOverview:{mainPurpose,scope,mainTopics[]},
 *     knowledge[], relations[], extractionStatus: success|failed|skipped, cached }
 *   relations[] = { source, target, relationship, relationType, direction, evidence[], scope:"within_chunk" }
 */

const fs = require("fs");
const { createHash } = require("crypto");
const { nodeFromKnowledge } = require("./nodes");
const { pairKeyOf, relationIdOf } = require("./kgutil");

/** 上游显式关系 relationType 枚举（12 值，无效兜底 other） */
const UPSTREAM_RELATION_TYPES = new Set([
  "causal", "mechanistic", "mathematical_transformation", "quantitative", "dependency", "comparison",
  "sequence", "conditional", "scale_transition", "structural", "explanatory", "other",
]);
/** 上游显式关系 direction 枚举 */
const UPSTREAM_DIRECTIONS = new Set(["A_TO_B", "B_TO_A", "BIDIRECTIONAL", "UNDIRECTED"]);

/**
 * 读取单个 -knowledge.jsonl。
 * @returns {document, issues} document = { documentId, textbook, stem, inputPath, chunksPath,
 *   chunkRows(Map<chunkIndex,row>), nodes[], explicitRelations[], stats }
 */
function loadKnowledgeFile(inputPath, { stemHint = "" } = {}) {
  const issues = { parseErrors: [], missingFields: [], invalidKnowledge: [], duplicateKnowledgeIds: [], statusCounts: { success: 0, failed: 0, skipped: 0 }, relationIssues: [] };
  const raw = fs.readFileSync(inputPath, "utf8");
  const stem = stemHint || inputPath.replace(/.*[\\/]/, "").replace(/-knowledge\.jsonl$/i, "");
  const fallbackDocumentId = stem;

  const nodes = [];
  const explicitRelations = [];
  const chunkRows = new Map();
  const nodeIdsByChunk = new Map(); // `${documentId}::${chunkId}` → Set(nodeId)
  const seenNodeIds = new Set();
  const seenRelationKeys = new Set(); // pairKey（块内显式关系去重）
  let textbook = "";

  const lines = raw.split(/\r?\n/);
  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo].trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch (e) {
      issues.parseErrors.push({ line: lineNo + 1, error: e.message });
      continue;
    }
    if (!row || typeof row !== "object") {
      issues.parseErrors.push({ line: lineNo + 1, error: "行不是 JSON 对象" });
      continue;
    }
    const documentId = String(row.documentId || "").trim() || fallbackDocumentId;
    if (!row.documentId) issues.missingFields.push({ line: lineNo + 1, field: "documentId", fallback: fallbackDocumentId });
    const chunkIndex = Number.isFinite(Number(row.chunkIndex)) ? Number(row.chunkIndex) : 0;
    const chunkId = String(row.chunkId || "").trim() || `chunk-${String(chunkIndex).padStart(3, "0")}`;
    if (!String(row.chunkId || "").trim()) issues.missingFields.push({ line: lineNo + 1, field: "chunkId", fallback: chunkId });
    if (!textbook) textbook = String(row.textbook || "").trim();
    const status = String(row.extractionStatus || "success").toLowerCase();
    if (status !== "success") {
      issues.statusCounts[status] = (issues.statusCounts[status] || 0) + 1;
      continue; // failed/skipped 行 knowledge/relations 为空骨架，跳过并计数
    }
    issues.statusCounts.success++;

    const enrichedRow = { ...row, documentId, chunkIndex, chunkId };
    chunkRows.set(chunkIndex, enrichedRow);

    const chunkKey = `${documentId}::${chunkId}`;
    const chunkNodeIds = new Set();
    nodeIdsByChunk.set(chunkKey, chunkNodeIds);

    // ---- knowledge[] → 内部节点 ----
    const seenInChunk = new Set();
    for (const k of Array.isArray(row.knowledge) ? row.knowledge : []) {
      const { node, error } = nodeFromKnowledge(enrichedRow, k);
      if (error || !node) {
        issues.invalidKnowledge.push({ documentId, chunkId, knowledgeId: String(k && k.id || ""), error });
        continue;
      }
      if (seenNodeIds.has(node.nodeId)) {
        issues.duplicateKnowledgeIds.push({ nodeId: node.nodeId });
        continue; // 同 id 重复：保留首个
      }
      seenNodeIds.add(node.nodeId);
      seenInChunk.add(node.knowledgeId);
      chunkNodeIds.add(node.nodeId);
      nodes.push(node);
    }

    // ---- relations[] → source_explicit 显式关系边 ----
    for (const r of Array.isArray(row.relations) ? row.relations : []) {
      const src = String(r && r.source || "").trim();
      const tgt = String(r && r.target || "").trim();
      if (!src || !tgt || src === tgt) {
        issues.relationIssues.push({ documentId, chunkId, kind: "invalid_reference", source: src, target: tgt });
        continue;
      }
      if (!seenInChunk.has(src) || !seenInChunk.has(tgt)) {
        issues.relationIssues.push({ documentId, chunkId, kind: "dangling_node", source: src, target: tgt });
        continue; // 悬空引用：指向本块不存在的知识 id
      }
      const nodeA = `${documentId}::${chunkId}::${src}`;
      const nodeB = `${documentId}::${chunkId}::${tgt}`;
      const pairKey = pairKeyOf(nodeA, nodeB);
      if (seenRelationKeys.has(pairKey)) {
        issues.relationIssues.push({ documentId, chunkId, kind: "duplicate_relation", pairKey });
        continue;
      }
      seenRelationKeys.add(pairKey);
      const relationType = UPSTREAM_RELATION_TYPES.has(String(r.relationType || "")) ? String(r.relationType) : "other";
      const direction = UPSTREAM_DIRECTIONS.has(String(r.direction || "")) ? String(r.direction) : "UNDIRECTED";
      explicitRelations.push({
        relationId: relationIdOf(pairKey),
        pairKey,
        nodeA, // 字典序小的 nodeId
        nodeB,
        targets: sortedNodeIds(nodeA, nodeB),
        relationship: String(r.relationship || "").trim(),
        relationType,
        direction,
        evidence: Array.isArray(r.evidence) ? r.evidence.map((e) => String(e || "").trim()).filter(Boolean) : [],
        provenance: "source_explicit",
        scopeLevel: 1, // 上游显式关系恒为同块内（scope: within_chunk）
        relationScope: "same_chunk",
        sourceDocument: documentId,
        sourceChunkId: chunkId,
        sourceChunkIndex: chunkIndex,
      });
    }
  }

  if (!textbook) textbook = fallbackDocumentId;
  const document = {
    documentId: fallbackDocumentId,
    textbook,
    stem,
    inputPath,
    chunkRows,
    nodes,
    explicitRelations,
    stats: {
      chunkRowCount: lines.filter((l) => l.trim()).length,
      successChunks: issues.statusCounts.success,
      failedChunks: (issues.statusCounts.failed || 0) + (issues.statusCounts.skipped || 0),
      nodeCount: nodes.length,
      explicitRelationCount: explicitRelations.length,
    },
    issues,
  };
  return document;
}

function sortedNodeIds(a, b) {
  return [a, b].sort();
}

/**
 * 可选加载 -chunks.jsonl（辅助正文上下文）。
 * 返回 Map<`${documentId}::${chunkIndex}`, {content, charLen, summary}>；
 * 同时做 contentHash 对齐校验（md5(content) vs 行内 contentHash），mismatch 只记录不强拒。
 */
function loadOptionalChunks(chunksPath, documentId) {
  const map = new Map();
  const alignment = { matched: 0, mismatched: 0, checked: 0 };
  if (!chunksPath) return { map, alignment };
  let raw = "";
  try {
    raw = fs.readFileSync(chunksPath, "utf8");
  } catch {
    return { map, alignment };
  }
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let row;
    try {
      row = JSON.parse(s);
    } catch {
      continue;
    }
    const idx = Number.isFinite(Number(row.index)) ? Number(row.index) : NaN;
    if (!Number.isFinite(idx)) continue;
    const content = String(row.content || "");
    const key = `${documentId}::${idx}`;
    map.set(key, { content, charLen: Number(row.charLen) || content.length, summary: String(row.summary || "") });
    if (row.content && typeof row.contentHash === "string" && row.contentHash) {
      alignment.checked++;
      const md5 = createHash("md5").update(row.content).digest("hex");
      if (md5 === row.contentHash) alignment.matched++;
      else alignment.mismatched++;
    }
  }
  return { map, alignment };
}

/**
 * 聚合多文档输入（within-document：一个文件；cross-document：≥2 个文件）。
 * 同一文档重复输入 → 报错；不同文档 knowledge id 冲突由全局 nodeId 命名空间天然避免，
 * 但仍统计同 id 提示。合并后对全部节点应用确定性剔除标记。
 */
function loadInputs(entries, { mode }) {
  const documents = [];
  const issues = { parseErrors: [], missingFields: [], invalidKnowledge: [], duplicateKnowledgeIds: [], statusCounts: { success: 0, failed: 0, skipped: 0 }, relationIssues: [], duplicateDocuments: [], chunkAlignment: {} };
  const nodes = [];
  const explicitRelations = [];
  const chunksContext = new Map(); // `${documentId}::${chunkIndex}` → {content,...}
  const seenDocumentIds = new Map(); // documentId → inputPath

  for (const entry of entries) {
    const doc = loadKnowledgeFile(entry.inputPath, { stemHint: entry.stem });
    if (seenDocumentIds.has(doc.documentId)) {
      issues.duplicateDocuments.push({ documentId: doc.documentId, first: seenDocumentIds.get(doc.documentId), second: entry.inputPath });
      return { error: `同一教材重复输入：${doc.documentId}（${seenDocumentIds.get(doc.documentId)} 与 ${entry.inputPath}）` };
    }
    seenDocumentIds.set(doc.documentId, entry.inputPath);
    documents.push(doc);
    nodes.push(...doc.nodes);
    explicitRelations.push(...doc.explicitRelations);
    mergeIssues(issues, doc.issues);
    if (entry.chunksPath) {
      const { map, alignment } = loadOptionalChunks(entry.chunksPath, doc.documentId);
      for (const [k, v] of map) chunksContext.set(k, v);
      issues.chunkAlignment[doc.documentId] = alignment;
    }
  }

  if (mode === "cross-document" && documents.length < 2) {
    return { error: "教材间模式（cross-document）至少需要两份 -knowledge.jsonl 输入" };
  }
  if (mode === "within-document" && documents.length !== 1) {
    return { error: "教材内模式（within-document）每次运行只接受一份 -knowledge.jsonl 输入" };
  }

  const { deterministicExcludes } = require("./nodes");
  const excludes = deterministicExcludes(nodes);
  const nodesById = new Map(nodes.map((n) => [n.nodeId, n]));

  return {
    documents,
    nodes,
    nodesById,
    explicitRelations,
    chunksContext,
    excludes, // Map<nodeId, {reason, of}>：确定性剔除（保留节点，仅标记）
    issues,
  };
}

function mergeIssues(target, src) {
  for (const key of ["parseErrors", "missingFields", "invalidKnowledge", "duplicateKnowledgeIds", "relationIssues", "duplicateDocuments"]) {
    if (Array.isArray(src[key])) target[key].push(...src[key]);
  }
  for (const k of Object.keys(src.statusCounts || {})) {
    target.statusCounts[k] = (target.statusCounts[k] || 0) + (src.statusCounts[k] || 0);
  }
  if (src.chunkAlignment) Object.assign(target.chunkAlignment, src.chunkAlignment);
}

module.exports = {
  UPSTREAM_RELATION_TYPES,
  UPSTREAM_DIRECTIONS,
  loadKnowledgeFile,
  loadOptionalChunks,
  loadInputs,
};
