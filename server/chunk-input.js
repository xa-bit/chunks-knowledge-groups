"use strict";

/**
 * 阶段 A 输入契约：读取上游 md-chunks-factual 的 <stem>-chunk-knowledge.jsonl。
 * 每行一个 chunk 的整体知识概括（holisticKnowledgePoint）+ 关键概念（keyConcepts），
 * 不含 knowledge[] 明细——知识点明细属于阶段 B 的 -knowledge.jsonl。
 *
 * 真实行结构（上游新格式，schemaVersion 1）：
 *   { schemaVersion, documentId, textbook, chunkIndex, chunkId, chunkKind,
 *     sections:{chapter, chapterPath[], sectionPath[], headings[], part},
 *     charLen, contentHash, holisticKnowledgePoint, keyConcepts[],
 *     extractionStatus: success|failed|skipped, cached }
 */

const fs = require("fs");
const { shortHash } = require("./kgutil");
const { normText } = require("./kgutil");

/**
 * 读取单个 -chunk-knowledge.jsonl。
 * @returns {document} { documentId, textbook, stem, inputPath, chunks[], stats, issues }
 *   chunk profile = { chunkKey, documentId, chunkId, chunkIndex, chapter, chapterPath,
 *     holistic, keyConcepts[], chunkKind, contentHash, charLen, holisticHash }
 */
function loadChunkKnowledgeFile(inputPath, { stemHint = "" } = {}) {
  const issues = { parseErrors: [], emptyHolistic: [], duplicateChunkIds: [], statusCounts: { success: 0, failed: 0, skipped: 0 }, invalidRows: [] };
  const raw = fs.readFileSync(inputPath, "utf8");
  const stem = stemHint || inputPath.replace(/.*[\\/]/, "").replace(/-chunk-knowledge\.jsonl$/i, "").replace(/\.jsonl$/i, "");
  const fallbackDocumentId = stem;

  const chunks = [];
  const seenChunkKeys = new Set();
  let textbook = "";
  let lineCount = 0;

  for (let lineNo = 0; lineNo < raw.split(/\r?\n/).length; lineNo++) {
    const line = raw.split(/\r?\n/)[lineNo].trim();
    if (!line) continue;
    lineCount++;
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
    if (!textbook) textbook = String(row.textbook || "").trim() || documentId;
    const status = String(row.extractionStatus || "success").toLowerCase();
    if (status !== "success") {
      issues.statusCounts[status] = (issues.statusCounts[status] || 0) + 1;
      continue;
    }
    issues.statusCounts.success++;
    const chunkIndex = Number.isFinite(Number(row.chunkIndex)) ? Number(row.chunkIndex) : chunks.length + 1;
    const chunkId = String(row.chunkId || "").trim() || `chunk-${String(chunkIndex).padStart(3, "0")}`;
    const holistic = String(row.holisticKnowledgePoint || "").trim();
    if (!holistic) {
      issues.emptyHolistic.push({ documentId, chunkId });
      continue; // 阶段 A 唯一判据就是整体概括：缺概括的 chunk 不参与配对
    }
    const sections = row.sections && typeof row.sections === "object" ? row.sections : {};
    const chunkKey = `${documentId}::${chunkId}`;
    if (seenChunkKeys.has(chunkKey)) {
      issues.duplicateChunkIds.push({ chunkKey });
      continue;
    }
    seenChunkKeys.add(chunkKey);
    chunks.push({
      chunkKey,
      documentId,
      chunkId,
      chunkIndex,
      chapter: Array.isArray(sections.chapterPath) && sections.chapterPath.length ? sections.chapterPath.join(" > ") : String(sections.chapter || ""),
      chapterPath: Array.isArray(sections.chapterPath) ? sections.chapterPath.slice() : [],
      holistic,
      keyConcepts: Array.isArray(row.keyConcepts) ? row.keyConcepts.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 12) : [],
      chunkKind: String(row.chunkKind || ""),
      contentHash: String(row.contentHash || ""),
      charLen: Number(row.charLen) || holistic.length,
      holisticHash: shortHash(normText(holistic), 16),
    });
  }

  return {
    documentId: fallbackDocumentId,
    textbook,
    stem,
    inputPath,
    chunks,
    stats: {
      chunkRowCount: lineCount,
      successChunks: issues.statusCounts.success,
      failedOrSkipped: (issues.statusCounts.failed || 0) + (issues.statusCounts.skipped || 0),
      eligibleChunks: chunks.length,
      emptyHolistic: issues.emptyHolistic.length,
    },
    issues,
  };
}

/**
 * 聚合多文档输入（阶段 A：cross-document ≥2 份；within-document 恰 1 份）。
 * 同一教材重复输入报错；跨文档 chunkKey 冲突由 documentId 命名空间天然避免。
 */
function loadChunkInputs(entries, { mode }) {
  const documents = [];
  const issues = { parseErrors: [], emptyHolistic: [], duplicateChunkIds: [], statusCounts: { success: 0, failed: 0, skipped: 0 }, invalidRows: [], duplicateDocuments: [] };
  const seenDocumentIds = new Map();

  for (const entry of entries) {
    const doc = loadChunkKnowledgeFile(entry.inputPath, { stemHint: entry.stem });
    if (seenDocumentIds.has(doc.documentId)) {
      return { error: `同一教材重复输入：${doc.documentId}（${seenDocumentIds.get(doc.documentId)} 与 ${entry.inputPath}）` };
    }
    seenDocumentIds.set(doc.documentId, entry.inputPath);
    documents.push(doc);
    issues.parseErrors.push(...doc.issues.parseErrors);
    issues.emptyHolistic.push(...doc.issues.emptyHolistic);
    issues.duplicateChunkIds.push(...doc.issues.duplicateChunkIds);
    for (const k of Object.keys(doc.issues.statusCounts)) issues.statusCounts[k] = (issues.statusCounts[k] || 0) + doc.issues.statusCounts[k];
  }

  if (mode === "cross-document" && documents.length < 2) {
    return { error: "教材间模式（cross-document）至少需要两份 -chunk-knowledge.jsonl 输入" };
  }
  if (mode === "within-document" && documents.length !== 1) {
    return { error: "教材内模式（within-document）每次运行只接受一份 -chunk-knowledge.jsonl 输入" };
  }

  const chunks = documents.flatMap((d) => d.chunks);
  const chunksByKey = new Map(chunks.map((c) => [c.chunkKey, c]));
  return { documents, chunks, chunksByKey, issues };
}

module.exports = { loadChunkKnowledgeFile, loadChunkInputs };
