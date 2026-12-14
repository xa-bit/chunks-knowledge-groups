"use strict";

/**
 * 跨 chunk 综合知识点发现（Stage 2–5）的产物落盘与续跑读取：
 *   chunk-pair-assessments.jsonl   Stage 2/3 全量关系分析与二次筛选（含 reject/uncertain 与拒绝原因）
 *   synthesis-candidates.jsonl     Stage 4 全部候选（含修订后版本；revisionOf 指向原版本）
 *   synthesis-verdicts.jsonl       Stage 5 全部判定（含每维度结果与 judge 理由）
 *   qualified-knowledge.jsonl      最终合格综合知识点（可追溯：pair → themes → 双侧 K 节点 → 证据）
 *   rejected-synthesis.jsonl       不合格/待定候选与具体原因 + 解析层剔除记录
 *   statistics.json / audit.md / review.md / manifest.json / meta.json
 *   review-state.json              人工审阅状态（独立保存，重跑不覆盖）
 *
 * 与旧 relations/groups 产物并存于同一目录（不同文件名），互不覆盖、互不改变含义。
 */

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { readJsonlRecords } = require("./cachestore");
const { crossChunkOutputPaths } = require("./scanner");
const { PROMPT_REGISTRY } = require("./prompts");
const { SYNTH_STRATEGY_VERSION } = require("./enums");

const TOOL = "chunks-knowledge-groups";
const VERSION = 1;

function md5(s) {
  return createHash("md5").update(String(s)).digest("hex");
}

const mdText = (s) => String(s || "").replace(/\r?\n/g, " ").trim();
const clipText = (s, n) => {
  const t = mdText(s);
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

/** Stage 2/3 assessment → jsonl 行（含全部主题与 K 点全局 id） */
function assessmentRow(a, pair, bundlesByKey) {
  return {
    pairId: a.pairId,
    chunkA: pair ? pair.chunkA : a.chunkKeyA.split("::").pop(),
    chunkB: pair ? pair.chunkB : a.chunkKeyB.split("::").pop(),
    documentA: pair ? pair.documentA : a.chunkKeyA.split("::")[0],
    documentB: pair ? pair.documentB : a.chunkKeyB.split("::")[0],
    chapterA: pair ? pair.chapterA : "",
    chapterB: pair ? pair.chapterB : "",
    similarity: pair ? pair.similarity : null,
    stage1ConnectionBasis: pair ? pair.connectionBasis : [],
    stage1Reason: pair ? pair.stage1Reason : "",
    decision: a.decision,
    decisionOriginal: a.decisionOriginal || null,
    connectionThemes: (a.connectionThemes || []).map((t) => ({
      themeId: t.themeId,
      bridgeType: t.bridgeType,
      description: t.description,
      mechanisticBridge: t.mechanisticBridge,
      localIdsA: t.localIdsA,
      localIdsB: t.localIdsB,
      nodeIdsA: t.nodeIdsA,
      nodeIdsB: t.nodeIdsB,
      sharedVariables: t.sharedVariables,
      evidenceA: t.evidenceA,
      evidenceB: t.evidenceB,
      evidenceVerified: t.evidenceVerified,
      evidenceType: t.evidenceType,
      integrationValue: t.integrationValue,
      confidence: t.confidence,
      limitations: t.limitations,
    })),
    themeCount: (a.connectionThemes || []).length,
    reason: a.reason,
    rejectionReasons: a.rejectionReasons || [],
    issues: a.issues || [],
    inventoryCoverage: a.inventoryCoverage || null,
    strategyVersion: SYNTH_STRATEGY_VERSION,
    assessedAt: new Date().toISOString(),
  };
}

/** Stage 4 候选 → jsonl 行 */
function candidateRow(c) {
  return {
    synthesisId: c.synthesisId,
    revisionOf: c.revisionOf || null,
    revisionRound: c.revisionRound || 0,
    pairId: c.pairId,
    bridgeThemeIds: c.bridgeThemeIds,
    proposition: c.proposition,
    knowledgeType: c.knowledgeType,
    integratedFocus: c.integratedFocus,
    contributionA: c.contributionA,
    contributionB: c.contributionB,
    integrationMechanism: c.integrationMechanism,
    inferenceSteps: c.inferenceSteps,
    quantitativeRelations: c.quantitativeRelations,
    assumptions: c.assumptions,
    limitations: c.limitations,
    synthesisBasis: c.synthesisBasis,
    strategyVersion: SYNTH_STRATEGY_VERSION,
    generatedAt: new Date().toISOString(),
  };
}

/** Stage 5 判定 → jsonl 行 */
function verdictRow(v) {
  return {
    synthesisId: v.synthesisId,
    pairId: v.pairId || "",
    verdict: v.verdict,
    verdictOriginal: v.verdictOriginal || null,
    revisionRound: v.revisionRound || 0,
    dimensionResults: v.dimensionResults,
    failReasons: v.failReasons,
    revisionSuggestions: v.revisionSuggestions,
    judgeReason: v.judgeReason,
    confidence: v.confidence,
    cacheHit: v.cacheHit || false,
    strategyVersion: SYNTH_STRATEGY_VERSION,
    judgedAt: new Date().toISOString(),
  };
}

/** 最终合格知识点 → qualified-knowledge.jsonl 行（完整可追溯链） */
function qualifiedRow(c, v, pair, bundlesByKey, manualReview) {
  const bundleA = bundlesByKey.get(pair.chunkKeyA);
  const bundleB = bundlesByKey.get(pair.chunkKeyB);
  const kpInfo = (nodeId, bundle) => {
    const n = bundle && bundle.knowledgePoints.find((k) => k.nodeId === nodeId);
    return n ? { nodeId, localId: n.knowledgeId, proposition: n.proposition, documentId: n.documentId, chunkId: n.chunkId, chunkIndex: n.chunkIndex } : { nodeId, localId: "", proposition: "(missing)", documentId: bundle ? bundle.documentId : "", chunkId: bundle ? bundle.chunkId : "", chunkIndex: bundle ? bundle.chunkIndex : null };
  };
  return {
    synthesisId: c.synthesisId,
    revisionOf: c.revisionOf || null,
    revisionRound: c.revisionRound || 0,
    chunkPair: {
      pairId: pair.pairId,
      chunkA: { documentId: pair.documentA, chunkId: pair.chunkA, chunkIndex: pair.chunkAIndex, chapter: pair.chapterA, holistic: bundleA ? bundleA.holistic : "" },
      chunkB: { documentId: pair.documentB, chunkId: pair.chunkB, chunkIndex: pair.chunkBIndex, chapter: pair.chapterB, holistic: bundleB ? bundleB.holistic : "" },
    },
    bridgeThemeIds: c.bridgeThemeIds,
    proposition: c.proposition,
    knowledgeType: c.knowledgeType,
    integratedFocus: c.integratedFocus,
    contributionA: {
      knowledgePoints: (c.contributionA.nodeIds || []).map((id) => kpInfo(id, bundleA)),
      contribution: c.contributionA.contribution,
      evidence: c.contributionA.evidence,
      evidenceVerified: c.contributionA.evidenceVerified,
    },
    contributionB: {
      knowledgePoints: (c.contributionB.nodeIds || []).map((id) => kpInfo(id, bundleB)),
      contribution: c.contributionB.contribution,
      evidence: c.contributionB.evidence,
      evidenceVerified: c.contributionB.evidenceVerified,
    },
    integrationMechanism: c.integrationMechanism,
    inferenceSteps: c.inferenceSteps,
    quantitativeRelations: c.quantitativeRelations,
    assumptions: c.assumptions,
    limitations: c.limitations,
    synthesisBasis: c.synthesisBasis,
    qualification: {
      verdict: v.verdict,
      dimensionResults: v.dimensionResults,
      judgeReason: v.judgeReason,
      confidence: v.confidence,
    },
    involvedKpCount: (c.contributionA.nodeIds || []).length + (c.contributionB.nodeIds || []).length,
    strategyVersion: SYNTH_STRATEGY_VERSION,
    reviewStatus: manualReview ? manualReview.status : "pending",
    manualReview: manualReview || null,
    qualifiedAt: new Date().toISOString(),
  };
}

/** rejected/uncertain → rejected-synthesis.jsonl 行（结构化原因，供失败模式分析） */
function rejectedRow(c, v, pair, bundlesByKey) {
  const row = qualifiedRow(c, v, pair, bundlesByKey, null);
  return {
    ...row,
    verdict: v.verdict,
    verdictOriginal: v.verdictOriginal || null,
    failReasons: v.failReasons,
    revisionSuggestions: v.revisionSuggestions,
    judgeReason: v.judgeReason,
  };
}

/** 人工审阅状态应用（synthesis: 前缀，独立于 relation/group） */
function applyCrossChunkReviewState(qualifiedRows, reviewState) {
  for (const row of qualifiedRows) {
    const st = reviewState[`synthesis:${row.synthesisId}`];
    if (!st) continue;
    row.manualReview = { action: st.action, note: st.note || "", at: st.at || null };
    if (st.action === "accept") row.reviewStatus = "manual_accepted";
    else if (st.action === "reject") row.reviewStatus = "manual_rejected";
    else if (st.action === "mark_pending") row.reviewStatus = "manual_pending";
  }
  return qualifiedRows;
}

// ---------------------------------------------------------------------------
// 统计（指南 §11：四类统计对象严格分开）
// ---------------------------------------------------------------------------

function buildStatistics(run) {
  const { stats, candidates, verdicts, qualified, assessments, tokens, durationSec, perPairCoverage, selectedPairs, rejectedReasons, settings, data } = run;
  const verdictByPair = new Map();
  for (const v of verdicts) verdictByPair.set(v.pairId, (verdictByPair.get(v.pairId) || 0) + 1);
  const pairsWith0 = selectedPairs.filter((p) => !verdictByPair.get(p.pairId) && assessments.find((a) => a.pairId === p.pairId && a.decision === "retain")).length;
  const pairsWith1 = [...verdictByPair.values()].filter((n) => n === 1).length;
  const pairsWithMulti = [...verdictByPair.values()].filter((n) => n > 1).length;
  const themeCountDist = {};
  for (const a of assessments) {
    const n = (a.connectionThemes || []).length;
    themeCountDist[n] = (themeCountDist[n] || 0) + 1;
  }
  const kpCountDist = {};
  for (const q of qualified) kpCountDist[q.involvedKpCount] = (kpCountDist[q.involvedKpCount] || 0) + 1;
  const basisDist = {};
  for (const q of qualified) basisDist[q.synthesisBasis] = (basisDist[q.synthesisBasis] || 0) + 1;
  return {
    generatedAt: new Date().toISOString(),
    stage: "cross_chunk_synthesis",
    strategyVersion: SYNTH_STRATEGY_VERSION,
    inputs: (data.documents || []).map((d) => ({
      documentId: d.documentId,
      textbook: d.textbook,
      inputPath: d.inputPath,
      chunksPath: d.chunksPath || "",
      chunkKnowledgePath: d.chunkKnowledgePath || "",
      chunks: d.stats.successChunks,
      knowledgePoints: d.stats.nodeCount,
    })),
    stage1: {
      retainedPath: run.stage1.path,
      totalRetainedPairs: run.stage1.totalPairs,
      pairsSelectedThisRun: selectedPairs.length,
      selectionFilter: run.pairFilter || null,
    },
    stage2Analysis: {
      pairsAssessed: stats.pairsAssessed,
      pairsSkippedNoBundle: stats.pairsSkippedNoBundle,
      pairsAssessFailed: stats.pairsAssessFailed,
      pairsAssessCacheHit: stats.pairsAssessCacheHit,
      pairsBatchedInventory: stats.pairsBatchedInventory,
      inventoryCoverage: perPairCoverage,
    },
    stage3Screening: {
      retain: stats.pairsRetained,
      reject: stats.pairsRejected,
      uncertain: stats.pairsUncertain,
    },
    bridgeThemes: {
      total: stats.themesFound,
      pairsWithAtLeastOneTheme: stats.pairsWithTheme,
      byBridgeType: stats.themesByType,
      perPairThemeCountDistribution: themeCountDist,
    },
    stage4Synthesis: {
      candidates: stats.candidatesGenerated,
      pairsWithCandidates: stats.pairsWithCandidates,
      pairsWithZeroCandidates: stats.pairsWithZeroCandidates,
      candidatesCacheHit: stats.candidatesSynthCacheHit,
      perPairCandidateDistribution: { "0": pairsWith0, "1": pairsWith1, "multi": pairsWithMulti },
      droppedAtParse: rejectedReasons.filter((r) => r.kind === "candidate_dropped").length,
    },
    stage5Qualification: {
      qualified: stats.verdictsQualified,
      reject: stats.verdictsRejected,
      uncertain: stats.verdictsUncertain,
      reviseThenFinalized: stats.verdictsRevisedThen,
      revisionsAttempted: stats.revisionsAttempted,
      revisionsCacheHit: stats.revisionsCacheHit,
      verdictCacheHit: stats.verdictCacheHit,
      judgeModelFallback: stats.judgeModelFallback,
      perCandidateKpCountDistribution: kpCountDist,
      bySynthesisBasis: basisDist,
    },
    qualifiedKnowledgePoints: qualified.length,
    tokens: { calls: tokens.calls, promptTokens: tokens.promptTokens, completionTokens: tokens.completionTokens, totalTokens: tokens.totalTokens, missingUsage: tokens.missingUsage, byStage: tokens.byStage },
    durationSec,
    failuresAndSkips: {
      count: rejectedReasons.length,
      byKind: rejectedReasons.reduce((m, r) => ((m[r.kind] = (m[r.kind] || 0) + 1), m), {}),
    },
    settings: settings.crossChunk || {},
    note: "accepted chunk pairs / validated relationships(bridge themes) / synthesis candidates / qualified integrated knowledge points 是四类不同统计对象，不得混称。",
  };
}

// ---------------------------------------------------------------------------
// audit.md（完整链条可人工审查）
// ---------------------------------------------------------------------------

function buildAuditMarkdown(run, statistics) {
  const L = [];
  const { assessments, candidates, verdicts, qualified, rejectedReasons, selectedPairs, stats } = run;
  const verdictById = new Map(verdicts.map((v) => [v.synthesisId, v]));
  const candidatesByPair = new Map();
  for (const c of candidates) {
    if (!candidatesByPair.has(c.pairId)) candidatesByPair.set(c.pairId, []);
    candidatesByPair.get(c.pairId).push(c);
  }
  const assessmentByPair = new Map(assessments.map((a) => [a.pairId, a]));
  const pairById = new Map(selectedPairs.map((p) => [p.pairId, p]));
  const bundlesByKey = (run.data && run.data.bundlesByKey) || new Map();

  /** 单侧 chunk 的输入基本信息块：整体知识概括 + 全部单独知识点（+ 数学目标）——配对判断所依据的全部输入 */
  const bundleInputBlock = (tag, bundle) => {
    if (!bundle) {
      L.push(`**Chunk ${tag}**：（输入文件中找不到该 chunk——bundle 缺失）`);
      L.push("");
      return;
    }
    L.push(`**Chunk ${tag}（${bundle.documentId} · ${bundle.chapter || "无章节"} · ${bundle.chunkId}）**`);
    L.push("");
    L.push(`- 整体知识点：`);
    L.push(`  > ${mdText(bundle.holistic)}`);
    const kps = bundle.knowledgePoints || [];
    L.push(`- 单独知识点（${kps.length} 条）：`);
    for (const n of kps) {
      L.push(`  - **${n.knowledgeId}**（${n.knowledgeType}）：${clipText(n.proposition, 600)}`);
    }
    const mts = bundle.mathTargets || [];
    if (mts.length) {
      L.push(`- 数学目标（${mts.length} 条）：`);
      for (const m of mts) {
        const eq = (m.equations || []).map((x) => clipText(x, 80)).join("；");
        L.push(`  - **${m.id}** [${m.type}]：${clipText(m.statement, 200)}${eq ? ` · 公式：${eq}` : ""}`);
      }
    }
    L.push("");
  };

  L.push(`# 跨 chunk 综合知识点审计报告 — ${run.runName}`);
  L.push("");
  L.push(`- 模式：**${run.mode === "cross-document" ? "教材间（cross-document）" : "教材内（within-document）"}** · 策略 ${SYNTH_STRATEGY_VERSION} · 耗时 ${run.durationSec}s · tokens ${run.tokens.totalTokens}（${run.tokens.calls} 次）`);
  L.push(`- Stage 1 输入：保留对 ${run.stage1.totalPairs}（本次处理 ${selectedPairs.length}）· 相似度依据 ${run.stage1.path}`);
  L.push(`- Stage 2/3：判定 ${stats.pairsAssessed} 对 → retain **${stats.pairsRetained}** / reject ${stats.pairsRejected} / uncertain ${stats.pairsUncertain} · 桥接主题 ${stats.themesFound}`);
  L.push(`- Stage 4：候选 ${stats.candidatesGenerated}（有候选对 ${stats.pairsWithCandidates} / 零候选对 ${stats.pairsWithZeroCandidates}）`);
  L.push(`- Stage 5：合格 **${stats.verdictsQualified}** / 拒绝 ${stats.verdictsRejected} / 待定 ${stats.verdictsUncertain}（修订重审 ${stats.verdictsRevisedThen}${stats.judgeModelFallback ? " · ⚠ judge 与生成模型相同" : ""}）`);
  L.push("");
  L.push(`> 四类统计对象严格区分：accepted chunk pairs（Stage 1 初筛通过）≠ bridge themes（Stage 2 联系）≠ synthesis candidates（Stage 4 候选）≠ qualified integrated knowledge points（Stage 5 合格）。`);
  L.push("");

  // ---- 每对完整链条 ----
  L.push(`## 一、逐对链条（${selectedPairs.length} 对）`);
  L.push("");
  for (const [i, pair] of selectedPairs.entries()) {
    const a = assessmentByPair.get(pair.pairId);
    L.push(`### ${i + 1}. ${pair.chunkA} ⇄ ${pair.chunkB} · ${pair.pairId}`);
    L.push("");
    // 先列输入的基本信息（双方整体概括 + 全部单独知识点），再给配对判断——人工审阅无需翻其他文件
    L.push(`#### 输入的基本信息（本次配对判断的全部依据）`);
    L.push("");
    bundleInputBlock("A", bundlesByKey.get(pair.chunkKeyA));
    bundleInputBlock("B", bundlesByKey.get(pair.chunkKeyB));
    L.push(`#### 配对判断`);
    L.push("");
    L.push(`- Stage 1 初筛：相似度 ${pair.similarity ?? "-"} · 依据 ${(pair.connectionBasis || []).join("+") || "-"} · ${clipText(pair.stage1Reason, 220)}`);
    if (!a) {
      L.push(`- Stage 2/3：（未产出——bundle 缺失或调用失败，见 rejected-synthesis.jsonl）`);
      L.push("");
      continue;
    }
    L.push(`- Stage 2/3 判定：**${a.decision}**${a.decisionOriginal && a.decisionOriginal !== a.decision ? `（规范化自 ${a.decisionOriginal}）` : ""}${(a.inventoryCoverage || {}).batched ? ` · inventory 分 ${a.inventoryCoverage.batchCount} 批覆盖（零丢弃）` : ""}`);
    if (a.reason) L.push(`  - 总评：${clipText(a.reason, 300)}`);
    if ((a.rejectionReasons || []).length) L.push(`  - 拒绝原因：${a.rejectionReasons.map((r) => clipText(r, 200)).join("；")}`);
    for (const t of a.connectionThemes || []) {
      L.push(`  - 主题 ${t.themeId} [${t.bridgeType}]（证据 ${t.evidenceType}${t.evidenceType === "explicit" ? `，A ✓${t.evidenceVerified.A.length}/B ✓${t.evidenceVerified.B.length}` : ""} · 价值 ${t.integrationValue} · 置信 ${t.confidence}）`);
      L.push(`    - 描述：${clipText(t.description, 240)}`);
      L.push(`    - 机制：${clipText(t.mechanisticBridge, 260)}`);
      L.push(`    - A 侧 K：${(t.localIdsA || []).join(", ")} · B 侧 K：${(t.localIdsB || []).join(", ")}`);
      for (const sv of t.sharedVariables || []) L.push(`    - 共同变量 ${sv.name}：A=${clipText(sv.meaningInA, 120)} · B=${clipText(sv.meaningInB, 120)} · 关系=${clipText(sv.relationship, 160)}`);
      if ((t.limitations || []).length) L.push(`    - 限制：${clipText(t.limitations.join("；"), 200)}`);
    }
    if ((a.issues || []).length) L.push(`  - 规范化记录：${a.issues.map((x) => clipText(x, 160)).join("；")}`);
    const cands = candidatesByPair.get(pair.pairId) || [];
    if (a.decision !== "retain") {
      L.push(`- Stage 4/5：（二次筛选未通过，不进入综合生成）`);
    } else if (!cands.length) {
      L.push(`- Stage 4：候选 0（该 pair 值得尝试综合，但不存在合格的双侧整合，属合法结果）`);
    } else {
      L.push(`- Stage 4 候选 ${cands.length}：`);
      for (const c of cands) {
        const v = verdictById.get(c.synthesisId);
        L.push(`  - ${c.synthesisId}${c.revisionRound ? `（第 ${c.revisionRound} 轮修订${c.revisionOf ? `，原 ${c.revisionOf}` : ""}）` : ""} → Stage 5 **${v ? v.verdict : "(未判定)"}**`);
        L.push(`    - 命题：${clipText(c.proposition, 400)}`);
        L.push(`    - A 贡献 [${(c.contributionA.knowledgePointIds || []).join(", ")}]：${clipText(c.contributionA.contribution, 200)}`);
        L.push(`    - B 贡献 [${(c.contributionB.knowledgePointIds || []).join(", ")}]：${clipText(c.contributionB.contribution, 200)}`);
        if (v) {
          const dims = Object.entries(v.dimensionResults || {}).filter(([, r]) => r !== "pass").map(([d, r]) => `${d}:${r}`);
          if (dims.length) L.push(`    - 非通过维度：${dims.join(" · ")}`);
          if ((v.failReasons || []).length) L.push(`    - 失败原因：${v.failReasons.map((x) => clipText(x, 200)).join("；")}`);
          if ((v.revisionSuggestions || []).length) L.push(`    - 修改建议：${v.revisionSuggestions.map((x) => clipText(x, 200)).join("；")}`);
          L.push(`    - judge：${clipText(v.judgeReason, 240)}`);
        }
      }
    }
    L.push("");
  }

  // ---- 合格知识点 ----
  L.push(`## 二、合格综合知识点（${qualified.length} 条）`);
  L.push("");
  if (!qualified.length) {
    L.push(`（无——retain 对可能为零候选，或候选均未通过 Stage 5；不设固定产出数量）`);
  }
  for (const c of qualified) {
    const v = verdictById.get(c.synthesisId) || {};
    const pair = pairById.get(c.pairId);
    L.push(`### ${c.synthesisId}${pair ? ` · ${pair.chunkA} ⇄ ${pair.chunkB}` : ""}${c.revisionRound ? `（第 ${c.revisionRound} 轮修订）` : ""}`);
    L.push("");
    L.push(`> **${mdText(c.proposition)}**`);
    L.push("");
    L.push(`- 焦点：${clipText(c.integratedFocus, 200)} · 类型 ${c.knowledgeType} · 基础 ${c.synthesisBasis} · 涉及 K 节点 ${(c.contributionA.nodeIds || []).length + (c.contributionB.nodeIds || []).length}`);
    L.push(`- A 贡献${pair ? `（${pair.chunkA}）` : ""}：${clipText(c.contributionA.contribution, 220)} [${(c.contributionA.knowledgePointIds || []).join(", ")}]`);
    L.push(`- B 贡献${pair ? `（${pair.chunkB}）` : ""}：${clipText(c.contributionB.contribution, 220)} [${(c.contributionB.knowledgePointIds || []).join(", ")}]`);
    L.push(`- 整合机制：${clipText(c.integrationMechanism, 260)}`);
    if ((c.inferenceSteps || []).length) L.push(`- 推理链：${c.inferenceSteps.map((s, j) => `${j + 1}) ${clipText(s, 200)}`).join(" ")}`);
    if ((c.limitations || []).length) L.push(`- 限制：${clipText(c.limitations.join("；"), 240)}`);
    if ((c.assumptions || []).length) L.push(`- 假设：${clipText(c.assumptions.join("；"), 240)}`);
    if ((c.quantitativeRelations || []).length) L.push(`- 定量关系：${c.quantitativeRelations.map((x) => clipText(x, 200)).join("；")}`);
    L.push(`- Stage 5：${v.verdict || "-"} · 置信 ${v.confidence || "-"} · ${clipText(v.judgeReason, 200)}`);
    const rs = (run.reviewState || {})[`synthesis:${c.synthesisId}`];
    L.push(`- 人工审阅：${rs ? `${rs.action}${rs.note ? `：${clipText(rs.note, 160)}` : ""}` : "pending"}`);
    L.push("");
  }

  // ---- 剔除与跳过记录 ----
  L.push(`## 三、剔除与跳过记录（${rejectedReasons.length} 条，含解析层剔除）`);
  L.push("");
  if (!rejectedReasons.length) {
    L.push(`（无）`);
  } else {
    for (const r of rejectedReasons.slice(0, 200)) {
      const raw = r.rawCandidate ? ` · 原命题：${clipText(r.rawCandidate.proposition, 120)}` : "";
      L.push(`- [${r.kind}]${r.pairId ? ` ${r.pairId}` : ""}${r.synthesisId ? ` ${r.synthesisId}` : ""}：${clipText(r.reason, 260)}${raw}`);
    }
    if (rejectedReasons.length > 200) L.push(`…其余 ${rejectedReasons.length - 200} 条见 rejected-synthesis.jsonl`);
  }
  L.push("");
  L.push(`---`);
  L.push("");
  L.push(`阶段边界：Stage 3 retain 仅表示"值得尝试综合"；Stage 5 revise 至多修订一轮后终局，不允许生成模型无限自我修改。judge 与人工审阅相互独立，人工审阅状态保存于 review-state.json，重跑不覆盖。`);
  return L.join("\n");
}

// ---------------------------------------------------------------------------
// review.md（人工审阅摘要）
// ---------------------------------------------------------------------------

function buildReviewMarkdown(run, statistics) {
  const L = [];
  const { qualified, assessments, candidates, verdicts, selectedPairs, reviewState } = run;
  const pairById = new Map(selectedPairs.map((p) => [p.pairId, p]));
  const verdictById = new Map(verdicts.map((v) => [v.synthesisId, v]));
  L.push(`# 人工审阅摘要 — ${run.runName}（跨 chunk 综合知识点）`);
  L.push("");
  L.push(`最终审阅对象是 integrated knowledge point（不是关系边）。合格 ${qualified.length} 条 · 二次筛选 retain 对 ${assessments.filter((a) => a.decision === "retain").length} · 候选 ${candidates.length} · 判定 ${verdicts.length}。`);
  L.push("");
  if (!qualified.length) {
    L.push(`本次运行没有合格综合知识点（零候选/未通过审核均属合法结果）。可审阅 rejected-synthesis.jsonl 中的被拒候选。`);
    return L.join("\n");
  }
  for (const [i, c] of qualified.entries()) {
    const pair = pairById.get(c.pairId);
    const v = verdictById.get(c.synthesisId) || {};
    const rs = (reviewState || {})[`synthesis:${c.synthesisId}`];
    L.push(`## ${i + 1}. ${c.synthesisId}${pair ? ` · ${pair.chunkA} ⇄ ${pair.chunkB}` : ""}（${rs ? rs.action : "pending"}）`);
    L.push("");
    L.push(`> ${mdText(c.proposition)}`);
    L.push("");
    L.push(`- A：${clipText(c.contributionA.contribution, 200)} · B：${clipText(c.contributionB.contribution, 200)}`);
    L.push(`- 机制：${clipText(c.integrationMechanism, 220)}`);
    L.push(`- judge：${clipText(v.judgeReason, 200)}`);
    L.push("");
  }
  return L.join("\n");
}

// ---------------------------------------------------------------------------
// 写盘 / 续跑读取
// ---------------------------------------------------------------------------

function writeCrossChunkOutputs(run, { force = false, log = () => {} } = {}) {
  const paths = crossChunkOutputPaths(run.outDir);
  fs.mkdirSync(run.outDir, { recursive: true });
  fs.mkdirSync(paths.cacheDir, { recursive: true });

  if (force) {
    for (const key of ["assessments", "candidates", "verdicts", "qualified", "rejected", "statistics", "audit", "review", "manifest", "meta"]) {
      try {
        fs.rmSync(paths[key], { force: true });
      } catch { /* 不存在 */ }
    }
  }

  // 人工审阅状态：独立文件，永不覆盖
  if (!fs.existsSync(paths.reviewState)) {
    fs.writeFileSync(paths.reviewState, JSON.stringify(run.reviewState || {}, null, 1), "utf8");
  }

  const pairById = new Map(run.selectedPairs.map((p) => [p.pairId, p]));
  const bundlesByKey = run.data.bundlesByKey;
  const verdictById = new Map(run.verdicts.map((v) => [v.synthesisId, v]));

  const assessmentRows = run.assessments.map((a) => assessmentRow(a, pairById.get(a.pairId), bundlesByKey));
  const candidateRows = run.candidates.map(candidateRow);
  const verdictRows = run.verdicts.map(verdictRow);
  const qualifiedRows = run.qualified.map((c) => {
    const row = qualifiedRow(c, verdictById.get(c.synthesisId), pairById.get(c.pairId), bundlesByKey, null);
    return applyCrossChunkReviewState([row], run.reviewState)[0];
  });
  const rejectedRows = run.candidates
    .filter((c) => {
      const v = verdictById.get(c.synthesisId);
      return v && v.verdict !== "qualified";
    })
    .map((c) => rejectedRow(c, verdictById.get(c.synthesisId), pairById.get(c.pairId), bundlesByKey));

  const jsonl = (file, rows) => fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), "utf8");
  jsonl(paths.assessments, assessmentRows);
  jsonl(paths.candidates, candidateRows);
  jsonl(paths.verdicts, verdictRows);
  jsonl(paths.qualified, qualifiedRows);
  // rejected-synthesis = 未合格候选（结构化）+ 解析层剔除记录（含原文候选）
  const parseDrops = run.rejectedReasons
    .filter((r) => r.kind === "candidate_dropped")
    .map((r) => ({
      synthesisId: null,
      pairId: r.pairId,
      verdict: "dropped_at_parse",
      failReasons: [r.reason],
      rawCandidate: r.rawCandidate || null,
      droppedAt: new Date().toISOString(),
    }));
  jsonl(paths.rejected, [...rejectedRows, ...parseDrops]);

  const statistics = buildStatistics(run);
  fs.writeFileSync(paths.statistics, JSON.stringify(statistics, null, 2), "utf8");

  const promptMd5 = {};
  for (const p of PROMPT_REGISTRY) promptMd5[p.key] = md5(p.value);
  const meta = {
    tool: TOOL,
    version: VERSION,
    schemaVersion: 1,
    stage: "cross_chunk_synthesis",
    runName: run.runName,
    mode: run.mode,
    strategyVersion: SYNTH_STRATEGY_VERSION,
    inputs: run.inputs.map((i) => ({ inputPath: i.inputPath, stem: i.stem || "", chunksPath: i.chunksPath || "", chunkKnowledgePath: i.chunkKnowledgePath || "" })),
    stage1: { path: run.stage1.path, totalRetainedPairs: run.stage1.totalPairs, pairsSelected: run.selectedPairs.length, pairFilter: run.pairFilter || null },
    outDir: run.outDir,
    createdAt: new Date().toISOString(),
    durationSec: run.durationSec,
    models: {
      analysis: (run.settings.crossChunk && run.settings.crossChunk.analysisModelKey) || "primary",
      synthesis: (run.settings.crossChunk && run.settings.crossChunk.synthesisModelKey) || "primary",
      judge: (run.settings.crossChunk && run.settings.crossChunk.judgeModelKey) || "judge",
      judgeFallbackToPrimary: !!run.stats.judgeModelFallback,
    },
    promptMd5,
    crossChunk: run.settings.crossChunk || {},
    counts: {
      stage1Retained: run.stage1.totalPairs,
      pairsProcessed: run.stats.pairsAssessed,
      pairsRetained: run.stats.pairsRetained,
      pairsRejected: run.stats.pairsRejected,
      pairsUncertain: run.stats.pairsUncertain,
      bridgeThemes: run.stats.themesFound,
      candidates: run.candidates.length,
      qualified: run.qualified.length,
      rejected: run.stats.verdictsRejected,
      uncertain: run.stats.verdictsUncertain,
    },
    tokens: { calls: run.tokens.calls, totalTokens: run.tokens.totalTokens },
    files: {
      assessments: path.basename(paths.assessments),
      candidates: path.basename(paths.candidates),
      verdicts: path.basename(paths.verdicts),
      qualified: path.basename(paths.qualified),
      rejected: path.basename(paths.rejected),
      statistics: path.basename(paths.statistics),
      audit: path.basename(paths.audit),
      review: path.basename(paths.review),
      reviewState: path.basename(paths.reviewState),
    },
  };
  fs.writeFileSync(paths.manifest, JSON.stringify({ tool: TOOL, stage: meta.stage, runName: meta.runName, mode: meta.mode, createdAt: meta.createdAt, counts: meta.counts, stage1: meta.stage1, files: meta.files }, null, 2), "utf8");
  fs.writeFileSync(paths.audit, buildAuditMarkdown(run, statistics), "utf8");
  fs.writeFileSync(paths.review, buildReviewMarkdown(run, statistics), "utf8");
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2), "utf8");

  log(`statistics：对 ${run.stats.pairsAssessed} · retain ${run.stats.pairsRetained} · 主题 ${run.stats.themesFound} · 候选 ${run.candidates.length} · 合格 ${run.qualified.length}（reject ${run.stats.verdictsRejected} / uncertain ${run.stats.verdictsUncertain}）`);
  return ["assessments", "candidates", "verdicts", "qualified", "rejected", "statistics", "audit", "review", "manifest", "meta", "reviewState"].map((k) => paths[k]);
}

/** 读取上一轮跨 chunk 产物（断点续跑提示 + 人工审阅状态复用） */
function loadPreviousCrossChunk(outDir) {
  const paths = crossChunkOutputPaths(outDir);
  const assessments = readJsonlRecords(paths.assessments);
  const candidates = readJsonlRecords(paths.candidates);
  const verdicts = readJsonlRecords(paths.verdicts);
  const reviewState = (() => {
    try {
      return JSON.parse(fs.readFileSync(paths.reviewState, "utf8"));
    } catch {
      return {};
    }
  })();
  return { assessments, candidates, verdicts, reviewState };
}

module.exports = {
  writeCrossChunkOutputs,
  loadPreviousCrossChunk,
  buildStatistics,
  buildAuditMarkdown,
  buildReviewMarkdown,
  assessmentRow,
  candidateRow,
  verdictRow,
  qualifiedRow,
  rejectedRow,
  applyCrossChunkReviewState,
};
