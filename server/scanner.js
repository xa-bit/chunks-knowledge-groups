"use strict";

// 目录扫描（chunks-knowledge-groups 专用）：对指定文件夹做递归扫描——凡发现
// md-chunks-factual 的知识产物 <stem>-knowledge.jsonl 即加入任务队列；
// 同目录或 <stem>-chunks/ 子目录下的 <stem>-chunks.jsonl 作为可选辅助上下文。
//
// 甄别规则：chunks-q-factual 的 -q-knowledge.jsonl 结构完全不同（问题侧产物），
// 必须排除，绝不能当作本项目输入。

const fs = require("fs");
const path = require("path");

const KNOWLEDGE_SUFFIX = "-knowledge.jsonl"; // 上游 md-chunks-factual 知识清单（阶段 B 输入：知识点 + 显式关系）
const CHUNK_KNOWLEDGE_SUFFIX = "-chunk-knowledge.jsonl"; // 上游 chunk 级整体概括（阶段 A 输入：holisticKnowledgePoint）
const CHUNKS_SUFFIX = "-chunks.jsonl"; // 上游分块正文（可选辅助上下文）

/**
 * 阶段 B 输入 = 上游 md-chunks-factual 的 -knowledge.jsonl。
 * -q-knowledge.jsonl（chunks-q 问题侧产物）与 -chunk-knowledge.jsonl（chunk 级整体概括，
 * 阶段 A 输入，无 knowledge[] 明细）都不能当作阶段 B 输入回流。
 */
function isKnowledgeFile(inputPath) {
  const p = String(inputPath || "");
  return /-knowledge\.jsonl$/i.test(p) && !/-q-knowledge\.jsonl$/i.test(p) && !/-chunk-knowledge\.jsonl$/i.test(p);
}

/** 阶段 A 输入 = 上游 <stem>-chunk-knowledge.jsonl（每 chunk 一行整体知识概括） */
function isChunkKnowledgeFile(inputPath) {
  return /-chunk-knowledge\.jsonl$/i.test(String(inputPath || ""));
}

/** 从 -chunk-knowledge.jsonl 路径取 stem */
function chunkKnowledgeStem(inputPath) {
  return path.basename(inputPath).replace(/-chunk-knowledge\.jsonl$/i, "").replace(/\.jsonl$/i, "");
}

/** 从 -knowledge.jsonl 路径取 stem（<stem>-knowledge.jsonl → <stem>，即上游 documentId） */
function knowledgeStem(inputPath) {
  return path.basename(inputPath).replace(/-knowledge\.jsonl$/i, "").replace(/\.jsonl$/i, "");
}

/**
 * 为 -knowledge.jsonl 寻找可选配对的 -chunks.jsonl（辅助正文上下文）。
 * 支持两种真实布局：
 *   1) 同目录：<stem>-chunks.jsonl
 *   2) 子目录：<stem>-chunks/<stem>-chunks.jsonl
 * 找不到返回 ""（上下文可选，不阻塞运行）。
 */
function findChunksForKnowledge(knowledgePath) {
  const dir = path.dirname(knowledgePath);
  const stem = knowledgeStem(knowledgePath);
  const candidates = [
    path.join(dir, stem + CHUNKS_SUFFIX),
    path.join(dir, stem + "-chunks", stem + CHUNKS_SUFFIX),
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* 不存在，试下一布局 */
    }
  }
  return "";
}

/** 为 -knowledge.jsonl 寻找配对的 -chunk-knowledge.jsonl（整体知识概括） */
function findChunkKnowledgeForKnowledge(knowledgePath) {
  const dir = path.dirname(knowledgePath);
  const stem = knowledgeStem(knowledgePath);
  const candidates = [
    path.join(dir, stem + CHUNK_KNOWLEDGE_SUFFIX),
    path.join(dir, stem + "-chunks", stem + CHUNK_KNOWLEDGE_SUFFIX),
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* 不存在 */
    }
  }
  return "";
}

/** 跨 chunk 综合知识点发现产物路径（Stage 2–5）：独立子目录 cross-chunk-synthesis/，
 *  与旧 relations/groups 产物（根目录）和阶段 A（chunk-pairing/）并存，互不覆盖、互不改义 */
function crossChunkOutputPaths(outDir) {
  const base = path.join(outDir, "cross-chunk-synthesis");
  const join = (name) => path.join(base, name);
  return {
    base,
    manifest: join("manifest.json"),
    meta: join("meta.json"),
    assessments: join("chunk-pair-assessments.jsonl"),
    candidates: join("synthesis-candidates.jsonl"),
    verdicts: join("synthesis-verdicts.jsonl"),
    qualified: join("qualified-knowledge.jsonl"),
    rejected: join("rejected-synthesis.jsonl"),
    statistics: join("statistics.json"),
    audit: join("audit.md"),
    review: join("review.md"),
    reviewState: join("review-state.json"),
    partsDir: join("parts"),
    cacheDir: join("cache"),
    screeningDir: join("chunk-pairing"),
  };
}

/**
 * 递归扫描 root（含 root 自身）：收集所有 -knowledge.jsonl（排除 -q-knowledge.jsonl）。
 * 每个文件一条任务：输入 = -knowledge.jsonl，默认输出 = <root>/<stem>-kg/。
 */
function scanRoot(root) {
  const entries = [];
  const stack = [root];
  const seenDirs = new Set();
  while (stack.length) {
    const dir = stack.pop();
    const key = path.resolve(dir);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const j of names) {
      if (!j.isFile() || !isKnowledgeFile(j.name)) continue;
      const inputPath = path.join(dir, j.name);
      const stem = knowledgeStem(j.name);
      entries.push(buildEntry({ dir, root, inputPath, stem, outDir: path.join(dir, stem + "-kg") }));
    }
    for (const ent of names) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".")) continue;
      stack.push(path.join(dir, ent.name));
    }
  }
  entries.sort((a, b) => a.relDir.localeCompare(b.relDir) || a.stem.localeCompare(b.stem));
  entries.forEach((e, i) => (e.index = i + 1));
  return entries;
}

/** 文件模式：显式给出若干 -knowledge.jsonl 路径 */
function scanFiles(files, outputDir) {
  const entries = [];
  for (const inputPath of files) {
    const stem = knowledgeStem(inputPath);
    const exists = (() => {
      try {
        return fs.statSync(inputPath).isFile();
      } catch {
        return false;
      }
    })();
    const badInput = !isKnowledgeFile(inputPath);
    const dir = path.dirname(inputPath);
    entries.push(
      buildEntry({
        dir,
        root: dir,
        inputPath,
        stem,
        outDir: outputDir || path.join(dir, stem + "-kg"),
        badInput,
        exists,
      })
    );
  }
  entries.forEach((e, i) => (e.index = i + 1));
  return entries;
}

function buildEntry({ dir, root, inputPath, stem, outDir, badInput = false, exists = true }) {
  const chunksPath = badInput || !exists ? "" : findChunksForKnowledge(inputPath);
  return {
    dir,
    relDir: path.relative(root, dir) || ".",
    stem,
    documentId: stem,
    inputPath,
    chunksPath,
    outDir,
    status: badInput ? "error" : !exists ? "missing" : "ready",
    skipReason: badInput
      ? "请提供 md-chunks-factual 的 -knowledge.jsonl；chunks-q-factual 的 -q-knowledge.jsonl 等其他文件不能作为输入"
      : undefined,
  };
}

/** 运行产物目录中的全部产物路径（<run-name>-kg/ 布局） */
function outputPaths(outDir, runName) {
  const join = (name) => path.join(outDir, name);
  return {
    manifest: join("manifest.json"),
    relations: join("relations.jsonl"),
    groups: join("groups.jsonl"),
    candidates: join("candidates.jsonl"),
    statistics: join("statistics.json"),
    audit: join("audit.md"),
    review: join("review.md"),
    meta: join("meta.json"),
    reviewState: join("review-state.json"), // 人工审阅独立保存（重跑不覆盖）
    partsDir: join("parts"),
    cacheDir: join("cache"),
  };
}

module.exports = {
  KNOWLEDGE_SUFFIX,
  CHUNK_KNOWLEDGE_SUFFIX,
  CHUNKS_SUFFIX,
  isKnowledgeFile,
  isChunkKnowledgeFile,
  knowledgeStem,
  chunkKnowledgeStem,
  findChunksForKnowledge,
  findChunkKnowledgeForKnowledge,
  scanRoot,
  scanFiles,
  outputPaths,
  crossChunkOutputPaths,
};
