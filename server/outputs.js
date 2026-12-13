"use strict";

/**
 * 运行产物落盘：<run-name>-kg/ 布局（§11）。
 *   manifest.json / relations.jsonl / groups.jsonl / candidates.jsonl /
 *   statistics.json / audit.md / review.md / meta.json / review-state.json / parts/ / cache/
 *
 * 断点续跑：loadPreviousRun 从上一轮产物恢复（已完成运行读 jsonl，中断运行读 parts/）；
 * 人工审阅独立保存在 review-state.json，重跑不覆盖并在结束后重新应用。
 */

const fs = require("fs");
const { readJsonlRecords } = require("./cachestore");
const path = require("path");
const { createHash } = require("crypto");
const { outputPaths } = require("./scanner");
const { PROMPT_REGISTRY } = require("./prompts");
const { STRATEGY_VERSION } = require("./validate-pairs");
const { GROUP_STRATEGY_VERSION } = require("./validate-groups");
const { buildAuditMarkdown } = require("./audit");
const { buildReviewMarkdown } = require("./review");

const TOOL = "chunks-knowledge-groups";
const VERSION = 1;

function md5(s) {
  return createHash("md5").update(String(s)).digest("hex");
}

/** chunk 来源信息（chunkId + chunkIndex；教材内配对不再分层但必须可溯源） */
function chunkSource(node) {
  if (!node) return { documentId: "", chunkId: "", chunkIndex: null };
  return {
    documentId: node.documentId || "",
    chunkId: node.chunkId || "",
    chunkIndex: Number.isFinite(node.chunkIndex) ? node.chunkIndex : null,
  };
}

/** 是否跨章：仅同文档内可比（chapter 非空时按章节字符串判定）；跨教材返回 null（用 documentPair 区分） */
function crossChapterOf(a, b) {
  if (!a || !b || a.documentId !== b.documentId) return null;
  const ca = String(a.chapter || "").trim();
  const cb = String(b.chapter || "").trim();
  if (!ca || !cb) return null;
  return ca !== cb;
}

/** 候选记录 → 纯数据行（剥离内存引用；附两节点命题快照，便于独立阅读） */
function candidateRow(c, nodesById) {
  const a = nodesById.get(c.nodeA);
  const b = nodesById.get(c.nodeB);
  const verdict = c._verdict || null;
  const srcA = chunkSource(a);
  const srcB = chunkSource(b);
  return {
    candidateId: c.candidateId,
    pairKey: c.pairKey,
    nodeA: c.nodeA,
    nodeB: c.nodeB,
    nodeAProposition: a ? a.proposition : "",
    nodeBProposition: b ? b.proposition : "",
    nodeADocument: srcA.documentId,
    nodeBDocument: srcB.documentId,
    nodeAChunkId: srcA.chunkId,
    nodeAChunkIndex: srcA.chunkIndex,
    nodeBChunkId: srcB.chunkId,
    nodeBChunkIndex: srcB.chunkIndex,
    scope: c.scope,
    scopeLevel: c.scopeLevel,
    relationScope: c.relationScope, // same_chunk / cross_chunk / cross_document
    crossChapter: crossChapterOf(a, b), // true 跨章 / false 同章 / null 跨教材或章节缺失
    samplingChannel: c.samplingChannel,
    samplingStratum: c.samplingStratum,
    samplingSeed: c.samplingSeed,
    batchIndex: c.batchIndex,
    similarityBand: c.similarityBand,
    anchorShared: c.anchorShared || [],
    chapterPair: c.chapterPair || null,
    documentPair: c.documentPair || null,
    candidateStatus: verdict ? `validated_${verdict.decision}` : "sampled",
    sampledAt: c.sampledAt,
  };
}

/** 关系记录 → relations.jsonl 行（含 rejected，全量审计；review 状态已应用） */
function relationRow(v, nodesById) {
  const a = nodesById.get(v.nodeA);
  const b = nodesById.get(v.nodeB);
  const srcA = chunkSource(a);
  const srcB = chunkSource(b);
  return {
    relationId: v.relationId,
    candidateId: v.candidateId,
    pairKey: v.pairKey,
    nodeA: v.nodeA,
    nodeB: v.nodeB,
    nodeAProposition: a ? a.proposition : "",
    nodeBProposition: b ? b.proposition : "",
    nodeADocument: srcA.documentId,
    nodeBDocument: srcB.documentId,
    nodeAChunkId: srcA.chunkId,
    nodeAChunkIndex: srcA.chunkIndex,
    nodeBChunkId: srcB.chunkId,
    nodeBChunkIndex: srcB.chunkIndex,
    nodeAChapter: a ? a.chapterPath : [],
    nodeBChapter: b ? b.chapterPath : [],
    scope: v.scope,
    scopeLevel: v.scopeLevel,
    relationScope: v.relationScope, // same_chunk / cross_chunk / cross_document
    crossChapter: crossChapterOf(a, b), // true 跨章 / false 同章 / null 跨教材或章节缺失
    decision: v.decision,
    decisionOriginal: v.decisionOriginal || null,
    relationType: v.relationType,
    direction: v.direction,
    relationship: v.relationship,
    mechanisticBridge: v.mechanisticBridge,
    scientificRationale: v.scientificRationale,
    evidenceA: v.evidenceA,
    evidenceB: v.evidenceB,
    evidenceVerified: v.evidenceVerified,
    bridgeEvidenceType: v.bridgeEvidenceType,
    integrationValue: v.integrationValue,
    confidence: v.confidence,
    limitations: v.limitations,
    uncertainties: v.uncertainties,
    reason: v.reason,
    samplingChannel: v.samplingChannel,
    samplingStratum: v.samplingStratum,
    similarityBand: v.similarityBand,
    reviewStatus: v.reviewStatus,
    reviewDecision: v.reviewDecision,
    reviewReason: v.reviewReason,
    manualReview: v.manualReview || null,
    validatedAt: v.validatedAt,
  };
}

/** 组记录 → groups.jsonl 行（含 rejected/pending） */
function groupRow(r, nodesById) {
  return {
    groupId: r.groupId,
    scope: r.scope,
    scopeLevel: r.scopeLevel,
    documentIds: r.documentIds,
    nodeIds: r.nodeIds,
    groupSize: r.groupSize,
    members: r.nodeIds.map((id) => {
      const n = nodesById.get(id);
      return { nodeId: id, proposition: n ? n.proposition : "", documentId: n ? n.documentId : "" };
    }),
    relationIds: r.relationIds,
    groupStructure: r.groupStructure,
    groupTitle: r.groupTitle,
    integratedExplanation: r.integratedExplanation,
    centralMechanism: r.centralMechanism,
    nodeRoles: r.nodeRoles,
    integrationNecessity: r.integrationNecessity,
    evidence: r.evidence,
    decision: r.decision,
    confidence: r.confidence,
    limitations: r.limitations,
    reason: r.reason,
    candidateGraphPattern: r.candidateGraphPattern,
    reviewStatus: r.reviewStatus,
    reviewDecision: r.reviewDecision,
    reviewReason: r.reviewReason,
    manualReview: r.manualReview || null,
    validatedAt: r.validatedAt,
  };
}

/** 人工审阅状态应用：accept/reject/mark_pending/note（独立保存，重跑重新应用） */
function applyReviewState(records, reviewState, kind) {
  if (!reviewState || typeof reviewState !== "object") return records;
  const prefix = kind === "group" ? "group:" : "relation:";
  for (const r of records) {
    const key = prefix + (kind === "group" ? r.groupId : r.relationId);
    const st = reviewState[key];
    if (!st) continue;
    r.manualReview = { action: st.action, note: st.note || "", at: st.at || null };
    if (st.action === "accept") r.reviewStatus = "manual_accepted";
    else if (st.action === "reject") r.reviewStatus = "manual_rejected";
    else if (st.action === "mark_pending") r.reviewStatus = "manual_pending";
    else if (st.action === "note") r.reviewStatus = r.reviewStatus; // 仅备注，不覆盖状态
  }
  return records;
}

/** 统计汇总（statistics.json）：观察值与估计值分开，停止原因如实 */
function buildStatistics(run) {
  const { data, samplerStats, relations, groups, tokens, durationSec, stopReason, coverageMet } = run;
  const relationsFinal = relations;
  const nodesById = data.nodesById;
  const accepted = relationsFinal.filter((v) => v.decision === "explicit" || v.decision === "derived");
  const hypothesis = relationsFinal.filter((v) => v.decision === "hypothesis");
  const rejected = relationsFinal.filter((v) => v.decision === "rejected");
  const relationTypeCounts = {};
  for (const v of accepted) {
    if (v.relationType) relationTypeCounts[v.relationType] = (relationTypeCounts[v.relationType] || 0) + 1;
  }
  const docPairCounts = {};
  for (const v of relationsFinal) {
    const key = v.scope === "cross_document" ? `${v.nodeADocument} × ${v.nodeBDocument}` : v.nodeADocument;
    docPairCounts[key] = docPairCounts[key] || { validated: 0, accepted: 0, hypothesis: 0, rejected: 0 };
    docPairCounts[key].validated++;
    if (v.decision === "hypothesis") docPairCounts[key].hypothesis++;
    else if (v.decision === "rejected") docPairCounts[key].rejected++;
    else docPairCounts[key].accepted++;
  }
  const groupSizeDist = {};
  for (const g of groups) {
    if (g.decision !== "accepted") continue;
    groupSizeDist[g.groupSize] = (groupSizeDist[g.groupSize] || 0) + 1;
  }
  return {
    generatedAt: new Date().toISOString(),
    inputs: data.documents.map((d) => ({
      documentId: d.documentId,
      textbook: d.textbook,
      chunkRows: d.stats.chunkRowCount,
      successChunks: d.stats.successChunks,
      failedOrSkippedChunks: d.stats.failedChunks,
      knowledgePoints: d.stats.nodeCount,
      explicitRelations: d.stats.explicitRelationCount,
    })),
    importIssues: data.issues,
    chunkAlignment: data.issues.chunkAlignment || {},
    knowledgePoints: {
      total: data.nodes.length,
      deterministicExcluded: run.deterministicExcluded.size,
      eligible: run.eligible.length,
    },
    candidatePopulation: {
      totalTheoreticalPairs: samplerStats.totalPopulation,
      eligibleNodes: samplerStats.eligibleNodes,
      strata: samplerStats.strata, // N_s / n_s / k_s / 观察通过率 / 估计值 / 动态因子
      channels: samplerStats.channels,
      similarityBands: samplerStats.bands,
      sampledTotal: samplerStats.sampledTotal,
      poolLeft: samplerStats.poolLeft,
      coverageMet: samplerStats.coverageMet,
      note: "estimatedAccepted = N_s·(k_s/n_s) 为简单分层无放回估计；动态调整轮次中该值仅为近似（各层 dynamicFactor 已记录）。",
    },
    relations: {
      validated: relationsFinal.length,
      accepted: accepted.length,
      acceptedByDecision: {
        explicit: relationsFinal.filter((v) => v.decision === "explicit").length,
        derived: relationsFinal.filter((v) => v.decision === "derived").length,
      },
      hypothesis: hypothesis.length,
      rejected: rejected.length,
      byRelationType: relationTypeCounts,
      byDocumentPair: docPairCounts,
      byRelationScope: countBy(relationsFinal, "relationScope"),
      // verdict 上没有 crossChapter（写行时才计算），统计须从节点元信息现算
      byCrossChapter: countByScopeFlag(
        relationsFinal.map((v) => ({ ...v, crossChapter: crossChapterOf(nodesById.get(v.nodeA), nodesById.get(v.nodeB)) })),
        "crossChapter"
      ),
      byChannel: countBy(relationsFinal, "samplingChannel"),
      bySimilarityBand: countBy(relationsFinal, "similarityBand"),
      review: reviewCounts(relationsFinal),
    },
    groups: {
      candidates: groups.length,
      accepted: groups.filter((g) => g.decision === "accepted").length,
      rejected: groups.filter((g) => g.decision === "rejected").length,
      acceptedSizeDistribution: groupSizeDist,
      crossDocumentAccepted: groups.filter((g) => g.decision === "accepted" && (g.documentIds || []).length >= 2).length,
      review: reviewCounts(groups),
    },
    hypothesisEdges: (run.hypothesisEdges || []).length,
    sampling: { seed: samplerStats.seed, batches: samplerStats.batchIndex, batchHistory: samplerStats.batchHistory, strategyVersion: STRATEGY_VERSION, groupStrategyVersion: GROUP_STRATEGY_VERSION },
    tokens: { calls: tokens.calls, promptTokens: tokens.promptTokens, completionTokens: tokens.completionTokens, totalTokens: tokens.totalTokens, missingUsage: tokens.missingUsage, truncatedCalls: tokens.truncatedCalls || 0, byStage: tokens.byStage },
    durationSec,
    stopReason,
    coverageMet,
    partial: stopReason !== "targets_and_coverage_met" && stopReason !== "completed",
  };
}

function countBy(rows, field) {
  const out = {};
  for (const r of rows) {
    const k = r[field] || "(none)";
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/** 布尔标记计数（crossChapter：true/false/null 三态分开统计） */
function countByScopeFlag(rows, field) {
  const out = { true: 0, false: 0, null: 0 };
  for (const r of rows) {
    const v = r[field];
    out[v === true ? "true" : v === false ? "false" : "null"]++;
  }
  return out;
}

function reviewCounts(rows) {
  const out = { pending: 0 };
  for (const r of rows) {
    const s = r.reviewStatus || "pending";
    out[s] = (out[s] || 0) + 1;
  }
  return out;
}

/**
 * 写全部产物。force=true 时清理旧产物（保留 cache/、review-state.json、parts/）。
 * @returns {string[]} 写出的文件路径列表
 */
function writeRunOutputs(run, { force = false, log = () => {} } = {}) {
  const { outDir, runName, mode, data, settings } = run;
  const paths = outputPaths(outDir, runName);
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(paths.cacheDir, { recursive: true });

  if (force) {
    for (const f of ["manifest", "relations", "groups", "candidates", "statistics", "audit", "review", "meta"]) {
      try {
        fs.rmSync(paths[f], { force: true });
      } catch { /* 不存在 */ }
    }
    try {
      fs.rmSync(paths.partsDir, { recursive: true, force: true });
    } catch { /* 不存在 */ }
    fs.mkdirSync(paths.partsDir, { recursive: true });
  }

  // 人工审阅状态：独立文件，永不覆盖
  if (!fs.existsSync(paths.reviewState)) {
    fs.writeFileSync(paths.reviewState, JSON.stringify(run.reviewState || {}, null, 1), "utf8");
  }

  const nodesById = data.nodesById;
  const relationRows = run.relations.map((v) => relationRow(v, nodesById));
  const groupRows = run.groups.map((r) => groupRow(r, nodesById));
  // 候选行：validated 的候选带结论
  const verdictByPair = new Map(run.relations.map((v) => [v.pairKey, v]));
  const candidateRows = run.candidates.map((c) => candidateRow({ ...c, _verdict: verdictByPair.get(c.pairKey) }, nodesById));

  const jsonl = (file, rows) => fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), "utf8");
  jsonl(paths.relations, relationRows);
  jsonl(paths.groups, groupRows);
  jsonl(paths.candidates, candidateRows);

  const statistics = buildStatistics(run);
  fs.writeFileSync(paths.statistics, JSON.stringify(statistics, null, 2), "utf8");

  const promptMd5 = {};
  for (const p of PROMPT_REGISTRY) promptMd5[p.key] = md5(p.value);
  const meta = {
    tool: TOOL,
    version: VERSION,
    schemaVersion: 1,
    runName,
    mode,
    pipeline: "statistical-sampling",
    stem: runName,
    inputs: run.inputs.map((i) => ({ inputPath: i.inputPath, chunksPath: i.chunksPath || "", stem: i.stem || "" })),
    outDir,
    createdAt: new Date().toISOString(),
    durationSec: run.durationSec,
    models: {
      validation: settings.validation.modelKey,
      pairReview: settings.validation.reviewEnabled ? settings.validation.reviewModelKey : "disabled",
      groups: settings.groups.modelKey,
      groupReview: settings.groups.reviewEnabled ? settings.groups.reviewModelKey : "disabled",
    },
    promptMd5,
    sampling: { ...settings.sampling, strategyVersion: STRATEGY_VERSION },
    groups: { ...settings.groups, strategyVersion: GROUP_STRATEGY_VERSION },
    counts: statistics.relations.accepted
      ? {
          nodes: data.nodes.length,
          eligible: run.eligible.length,
          candidates: candidateRows.length,
          validated: relationRows.length,
          accepted: statistics.relations.accepted,
          hypothesis: statistics.relations.hypothesis,
          rejected: statistics.relations.rejected,
          groupsAccepted: statistics.groups.accepted,
        }
      : {},
    tokens: { calls: run.tokens.calls, totalTokens: run.tokens.totalTokens },
    stopReason: run.stopReason,
    coverageMet: run.coverageMet,
    files: {},
  };
  fs.writeFileSync(paths.manifest, JSON.stringify({ tool: TOOL, runName, mode, createdAt: meta.createdAt, counts: meta.counts, stopReason: run.stopReason, inputs: meta.inputs }, null, 2), "utf8");

  fs.writeFileSync(paths.audit, buildAuditMarkdown(run, statistics), "utf8");
  fs.writeFileSync(paths.review, buildReviewMarkdown(run, statistics), "utf8");

  meta.files = {
    manifest: path.basename(paths.manifest),
    relations: path.basename(paths.relations),
    groups: path.basename(paths.groups),
    candidates: path.basename(paths.candidates),
    statistics: path.basename(paths.statistics),
    audit: path.basename(paths.audit),
    review: path.basename(paths.review),
    reviewState: path.basename(paths.reviewState),
  };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2), "utf8");
  log(`statistics：候选 ${candidateRows.length} / 已验证 ${relationRows.length} / 有效 ${statistics.relations.accepted} / 假设 ${statistics.relations.hypothesis} / 拒绝 ${statistics.relations.rejected} / 组通过 ${statistics.groups.accepted}`);

  return ["manifest", "relations", "groups", "candidates", "statistics", "audit", "review", "meta", "reviewState"].map((k) => paths[k]);
}

/**
 * 读取上一轮运行结果（断点续跑）。
 * 已完成运行读 relations/candidates.jsonl；中断运行回退读 parts/batch-*.json。
 * review-state.json 永远读取（人工审阅跨重跑保留）。
 */
function loadPreviousRun(outDir) {
  const paths = outputPaths(outDir, path.basename(outDir).replace(/-kg$/i, ""));
  const readJsonl = (file) => {
    const rows = [];
    try {
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const s = line.trim();
        if (!s) continue;
        try {
          rows.push(JSON.parse(s));
        } catch { /* 跳过坏行 */ }
      }
    } catch { /* 文件不存在 */ }
    return rows;
  };

  let relations = readJsonl(paths.relations);
  let candidates = readJsonl(paths.candidates);
  if (!relations.length) {
    // 中断运行：从 parts 恢复 verdicts（candidates 从 candidates.jsonl 或 parts 皆可）
    // 合并布局优先（batches.jsonl），回退旧版 batch-NNNN.json 单文件
    for (const rec of readJsonlRecords(path.join(paths.partsDir, "batches.jsonl"))) {
      if (rec && rec.kind === "pair_batch" && Array.isArray(rec.verdicts)) relations.push(...rec.verdicts);
    }
    if (!relations.length) {
      try {
        const batchFiles = fs.readdirSync(paths.partsDir).filter((f) => /^batch-\d+\.json$/.test(f)).sort();
        for (const f of batchFiles) {
          const data = JSON.parse(fs.readFileSync(path.join(paths.partsDir, f), "utf8"));
          if (data.kind === "pair_batch" && Array.isArray(data.verdicts)) relations.push(...data.verdicts);
        }
      } catch { /* 无 parts */ }
    }
  }
  // relations.jsonl 行带 proposition 字段，verdict 消费端只需要判定字段；保持行结构即可
  const reviewState = (() => {
    try {
      return JSON.parse(fs.readFileSync(paths.reviewState, "utf8"));
    } catch {
      return {};
    }
  })();
  return { verdicts: relations, candidates, reviewState };
}

module.exports = { writeRunOutputs, loadPreviousRun, applyReviewState, buildStatistics, relationRow, groupRow, candidateRow, TOOL, VERSION };
