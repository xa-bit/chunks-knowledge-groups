"use strict";

/**
 * 主编排：知识关系与知识组发现流水线（Web 与 CLI 共用同一入口）。
 *
 * 流程：
 *   输入读取与校验 → 知识点标准化/确定性去重 →
 *   候选总体（教材内单一配对池 / 教材间按教材组合分层）→ 统计抽样（三通道混合，多轮）→
 *   LLM 配对验证 → 验证关系图 → 组候选发现 → LLM 组整合验证（可选复核）→ 产物落盘。
 * （知识点质量把关属于上游 md-chunks-factual；本项目不再做参与度评估。）
 *
 * 断点续跑：同一 outDir 重跑时——已验证 pair 不重复调用（候选级缓存 + knownPairs）、
 * 未完成候选优先续验、人工审阅状态（review-state.json）保留并重新应用。
 */

const fs = require("fs");
const path = require("path");
const { loadInputs } = require("./knowledge-input");
const { buildPairSpace } = require("./pair-space");
const { createSampler } = require("./sampler");
const { createBander, embedNodes, embeddingBandInput } = require("./similarity");
const { runPairValidation, runPairReview, newTokenStats } = require("./validate-pairs");
const { buildRelationGraph } = require("./graph");
const { discoverGroupCandidates } = require("./groups");
const { runGroupIntegration, runGroupReview } = require("./validate-groups");
const { writeRunOutputs, loadPreviousRun, applyReviewState } = require("./outputs");
const { clip, nowIso } = require("./util");
const { batchesOf } = require("./kgutil");

const MAX_SAMPLING_ROUNDS = 3;

function defaultRunName(inputs, mode) {
  // 运行名去掉上游 md-clean 的 -processed 后缀（产物目录如 Coastal-Dynamics-kg 而非 Coastal-Dynamics-processed-kg）
  const stems = inputs.map((i) => String(i.stem || "").replace(/-processed$/i, "")).filter(Boolean);
  if (stems.length === 1) return stems[0];
  const joined = stems.join("__").replace(/[^A-Za-z0-9._-]+/g, "-");
  return (joined || `kg-${mode}-${Date.now()}`).slice(0, 120);
}

function modelFor(settings, key) {
  const m = (settings.models && settings.models[key || "primary"]) || (settings.models && settings.models.primary);
  if (!m || !m.endpoint) throw new Error(`模型未配置：${key || "primary"}（请在设置页填写接口地址）`);
  return m;
}

/**
 * 零 LLM 候选总体预览（任务区"预览总体"按钮）：仅读取输入并统计分层规模。
 */
function previewPopulation({ inputs, mode, settings }) {
  const data = loadInputs(inputs, { mode });
  if (data.error) return { error: data.error };
  const eligible = data.nodes.filter((n) => !data.excludes.has(n.nodeId));
  const space = buildPairSpace({ nodes: eligible, mode });
  const strata = {};
  for (const [key, st] of space.strata) {
    strata[key] = { label: st.label, count: st.count, scopeLevel: st.scopeLevel };
  }
  return {
    documents: data.documents.map((d) => ({
      documentId: d.documentId,
      textbook: d.textbook,
      chunks: d.stats.successChunks,
      nodes: d.stats.nodeCount,
      explicitRelations: d.stats.explicitRelationCount,
      failedChunks: d.stats.failedChunks,
      issues: d.issues,
    })),
    totalNodes: data.nodes.length,
    deterministicExcluded: data.excludes.size,
    eligibleNodes: eligible.length,
    explicitRelations: data.explicitRelations.length,
    totalPairs: space.totalCount,
    strata,
    chunkAlignment: data.issues.chunkAlignment || {},
    note: "该预览不调用 LLM；确定性剔除仅限同文档 proposition 重复（知识点质量把关在上游 md-chunks-factual）。",
  };
}

/**
 * 主流程。
 * @param {Object} p
 * @param {Array}  p.inputs    [{inputPath, chunksPath, stem}]
 * @param {string} p.mode      "within-document" | "cross-document"
 * @param {string} p.outDir    运行输出目录（<run-name>-kg）
 * @param {Object} p.settings  sanitizeSettings 之后的设置
 * @param {Function} p.log     日志回调
 * @param {Function} p.onProgress 进度回调（快照）
 * @param {AbortSignal} p.signal
 */
async function runKnowledgeGroups(p) {
  const { inputs, mode, settings, log = () => {}, onProgress = () => {}, signal } = p;
  const startedAt = Date.now();
  const outDir = p.outDir;
  const runName = p.runName || path.basename(outDir).replace(/-kg$/i, "");
  const tokens = newTokenStats();
  const fsForce = p.force === true;

  log(`运行模式：${mode === "cross-document" ? "教材间（cross-document）" : "教材内（within-document）"}`);
  log(`输入：${inputs.map((i) => path.basename(i.inputPath)).join(", ")}`);

  // ---- Stage 0：输入读取与结构校验 ----
  onProgress({ stage: "loading" });
  const data = loadInputs(inputs, { mode });
  if (data.error) throw new Error(data.error);
  for (const d of data.documents) {
    const s = d.stats;
    log(`  文档 ${d.documentId}：${s.chunkRowCount} 行 / 成功 ${s.successChunks} / 失败跳过 ${s.failedChunks} / 知识点 ${s.nodeCount} / 显式关系 ${s.explicitRelationCount}`);
  }
  if (data.issues.parseErrors.length) log(`  ⚠ JSONL 解析错误 ${data.issues.parseErrors.length} 行（已跳过，详见审计）`);
  if (data.issues.relationIssues.length) log(`  ⚠ 显式关系导入问题 ${data.issues.relationIssues.length} 条（悬空/重复/无效，详见审计）`);

  // ---- Stage 1：确定性去重（知识点质量把关在上游，本项目不做参与度评估） ----
  onProgress({ stage: "dedupe" });
  const deterministicExcluded = new Set(data.excludes.keys());
  const eligible = data.nodes.filter((n) => !deterministicExcluded.has(n.nodeId));
  log(`有效知识点：${eligible.length}/${data.nodes.length}（确定性剔除 ${deterministicExcluded.size}，仅限同文档 proposition 重复）`);
  if (!eligible.length) throw new Error("无有效知识点可配对（全部被剔除）");

  // ---- Stage 2：候选总体（教材内单一配对池 / 教材间按教材组合分层） ----
  onProgress({ stage: "pair_space" });
  const space = buildPairSpace({ nodes: eligible, mode });
  for (const [key, st] of space.strata) log(`  抽样层 ${key}：${st.count} 理论候选`);
  log(`候选总体：${space.totalCount} 个理论配对（虚拟空间，不物化）`);

  // ---- 断点续跑：读取上一轮结果 ----
  const previous = loadPreviousRun(outDir);
  if (previous && (previous.verdicts.length || previous.candidates.length)) {
    log(`续跑：发现上一轮结果（已验证 ${previous.verdicts.length}，已抽样 ${previous.candidates.length}），已验证 pair 不再重复调用`);
  }
  const reviewState = previous ? previous.reviewState : {};

  // ---- Stage 3：统计抽样 + 配对验证（多轮） ----
  onProgress({ stage: "sampling" });
  const seed = settings.sampling.randomSeed;
  const bander = createBander(settings.sampling.similarityBands);
  let embeddings = null;
  if (settings.embeddings && settings.embeddings.enabled) {
    log("embeddings 已配置：构建语义特征（失败自动退回词法分带）");
    embeddings = await embedNodes(eligible, settings.embeddings, { onLog: log });
  }

  // 已验证 pair → 携带进 sampler（计入覆盖与统计，不重复调用）
  const knownPairs = previous.verdicts.map((v) => {
    const a = data.nodesById.get(v.nodeA);
    const b = data.nodesById.get(v.nodeB);
    return {
      pairKey: v.pairKey,
      decision: v.decision === "explicit" || v.decision === "derived" ? "accepted" : v.decision === "hypothesis" ? "hypothesis" : v.decision === "rejected" ? "rejected" : undefined,
      classify: a && b ? space.classifyPair(a, b)?.stratumKey : null,
      nodeA: a,
      nodeB: b,
    };
  });

  const sampler = createSampler({
    space,
    seed,
    settings: settings.sampling,
    bander,
    knownPairs,
    // embeddings 特征可用时优先用于相似度分带；缺特征自动退回词法（不因缺特征剔除候选）
    similarityFn: embeddings
      ? (a, b) => embeddingBandInput(embeddings.get(a.nodeId), embeddings.get(b.nodeId))
      : null,
    onLog: log,
  });

  // 上一轮未完成候选优先续验（§12：未完成的候选继续处理）
  const validatedKeys = new Set(previous.verdicts.map((v) => v.pairKey));
  const carryCandidates = previous.candidates.filter((c) => !validatedKeys.has(c.pairKey));
  if (carryCandidates.length) log(`续跑：上一轮未验证候选 ${carryCandidates.length} 个，将优先续验`);

  const verdicts = [...previous.verdicts];
  const candidatesAll = [...previous.candidates];
  const cacheDir = path.join(outDir, "cache");
  const partsDir = path.join(outDir, "parts");
  fs.mkdirSync(partsDir, { recursive: true });

  // 上一轮 verdict 的 sampler 计数补记（stop 条件基于累计值）
  for (const v of previous.verdicts) {
    const decision = v.decision === "explicit" || v.decision === "derived" ? "accepted" : v.decision;
    if (["accepted", "hypothesis", "rejected"].includes(decision)) {
      sampler.recordOutcome({ samplingStratum: v.samplingStratum || "", samplingChannel: "carried_over", similarityBand: v.similarityBand || "medium" }, decision);
    }
  }

  const validationModel = modelFor(settings, settings.validation.modelKey);
  const judgeModel = settings.models.judge && settings.models.judge.endpoint ? settings.models.judge : validationModel;
  let batchCounter = 0;
  let stopInfo = { stop: false, reason: "" };
  let acceptedTotal = verdicts.filter((v) => v.decision === "explicit" || v.decision === "derived").length;
  let groupsAccepted = 0;
  let lastGroupRecords = [];

  const validateCandidates = async (cands) => {
    if (!cands.length) return [];
    const res = await runPairValidation({
      candidates: cands,
      nodesById: data.nodesById,
      chunksContext: data.chunksContext,
      mode,
      model: validationModel,
      settings,
      cacheDir,
      tokens,
      log,
      signal,
      onBatch: (got, meta) => {
        // 逐批落盘 parts（崩溃安全）；candidates 一并记录
        for (const v of got) {
          sampler.recordOutcome(
            { samplingStratum: v.samplingStratum, samplingChannel: v.samplingChannel, similarityBand: v.similarityBand },
            v.decision === "explicit" || v.decision === "derived" ? "accepted" : v.decision === "hypothesis" ? "hypothesis" : v.decision === "rejected" ? "rejected" : undefined
          );
        }
        batchCounter++;
        // 合并落盘：追加写入 <partsDir>/batches.jsonl（统一目录约定，不再产生 batch-NNNN.json 单文件）
        try {
          fs.appendFileSync(path.join(partsDir, "batches.jsonl"), JSON.stringify({ kind: "pair_batch", batchFile: `batch-${String(batchCounter).padStart(4, "0")}`, meta, verdicts: got, at: nowIso() }) + "\n", "utf8");
        } catch { /* 落盘失败不中断主流程 */ }
        onProgress(progressSnapshot("pair_validation"));
      },
    });
    verdicts.push(...res.verdicts);
    acceptedTotal = verdicts.filter((v) => v.decision === "explicit" || v.decision === "derived").length;
    return res;
  };

  // 续验上一轮未完成候选
  if (carryCandidates.length) {
    log("续验上一轮未完成候选…");
    await validateCandidates(carryCandidates);
  }

  // 抽样-验证主循环（多轮：轮间有机会根据组目标缺口继续抽样）
  let round = 0;
  while (true) {
    round++;
    log(`—— 抽样轮次 ${round}/${MAX_SAMPLING_ROUNDS} ——`);
    while (true) {
      if (signal && signal.aborted) throw new Error("已停止");
      // maxCandidateChecks 按"已送验候选数"计（验证失败的批次也消耗预算，防止整池无效重试）
      stopInfo = sampler.stopCheck({
        acceptedTotal,
        validatedTotal: candidatesAll.length,
        tokensUsed: tokens.totalTokens,
        groupsAccepted,
        groupsEnabled: settings.groups.enabled,
      });
      if (stopInfo.stop) break;
      const { candidates, exhausted } = sampler.planBatch({
        size: settings.sampling.batchRoundSize,
        validatedTotal: candidatesAll.length,
      });
      if (!candidates.length) {
        if (exhausted) {
          stopInfo = { stop: true, reason: "pool_exhausted", coverageMet: sampler.coverageMet() };
        }
        break;
      }
      // 记录候选（含内存引用转纯数据在 outputs 落盘时做）
      candidatesAll.push(...candidates);
      await validateCandidates(candidates);
    }
    if (stopInfo.stop) {
      log(`抽样停止：${stopInfo.reason}${stopInfo.coverageMet ? "（覆盖达标）" : "（⚠ 覆盖未达标，如实记录）"}`);
    }

    // ---- Stage 4：关系图 + 组发现 + 组整合验证 ----
    if (!settings.groups.enabled) {
      log("组发现已关闭（settings.groups.enabled=false）");
      break;
    }
    onProgress({ stage: "groups" });
    const graph = buildRelationGraph({ explicitRelations: data.explicitRelations, verdicts, nodesById: data.nodesById, includeHypothesis: false });
    log(`关系图：验证边 ${graph.edges.length}（source_explicit ${graph.edges.filter((e) => e.provenance === "source_explicit").length} / explicit ${graph.edges.filter((e) => e.provenance === "explicit").length} / derived ${graph.edges.filter((e) => e.provenance === "derived").length}），假设边 ${graph.hypothesisEdges.length}（独立保存）`);
    const groupCands = discoverGroupCandidates(graph, {
      minGroupSize: settings.groups.minGroupSize,
      maxGroupSize: settings.groups.maxGroupSize,
      maxGroupCandidates: settings.groups.maxGroupCandidates,
      maxGroupsPerHub: settings.groups.maxGroupsPerHub,
    });
    log(`组候选：${groupCands.length} 个（3-${settings.groups.maxGroupSize} 节点结构，已去重/限枢纽）`);
    if (!groupCands.length) break;
    const groupModel = modelFor(settings, settings.groups.modelKey);
    const groupRes = await runGroupIntegration({
      candidates: groupCands,
      nodesById: data.nodesById,
      graph,
      chunksContext: data.chunksContext,
      settings,
      cacheDir,
      model: groupModel,
      tokens,
      log,
      signal,
      onBatch: (got, meta) => {
        batchCounter++;
        // 合并落盘：追加写入 <partsDir>/batches.jsonl（统一目录约定）
        try {
          fs.appendFileSync(
            path.join(partsDir, "batches.jsonl"),
            JSON.stringify({ kind: "group_batch", batchFile: `batch-${String(batchCounter).padStart(4, "0")}`, meta, records: got, at: nowIso() }) + "\n",
            "utf8"
          );
        } catch { /* 忽略 */ }
        onProgress(progressSnapshot("group_validation"));
      },
    });
    let groupRecords = groupRes.records;
    if (settings.groups.reviewEnabled) {
      const groupReviewModel = modelFor(settings, settings.groups.reviewModelKey);
      const rev = await runGroupReview({ records: groupRecords, nodesById: data.nodesById, chunksContext: data.chunksContext, settings, model: groupReviewModel, tokens, log, signal });
      log(`组复核：${rev.status}（${rev.reviewed} 个已通过组）`);
    }
    groupRecords = applyReviewState(groupRecords, reviewState, "group");
    lastGroupRecords = groupRecords;
    groupsAccepted = groupRecords.filter((r) => r.decision === "accepted").length;
    log(`组整合验证完成：通过 ${groupsAccepted}/${groupRecords.length}${groupRes.failedBatches ? `（${groupRes.failedBatches} 批失败）` : ""}`);

    // 组目标未达且仍有候选池 → 下一轮继续抽样；否则结束
    const groupTarget = Number(settings.sampling.targetIntegratedGroups) || 0;
    const poolLeft = [...Object.values(sampler.stats().strata)].reduce((a, st) => a + (st.remaining || 0), 0);
    const budgetLeft = (Number(settings.sampling.maxTokensBudget) || 0) === 0 || tokens.totalTokens < Number(settings.sampling.maxTokensBudget);
    if (!(round < MAX_SAMPLING_ROUNDS && groupTarget > 0 && groupsAccepted < groupTarget && poolLeft > 0 && budgetLeft && stopInfo.reason !== "pool_exhausted")) break;
    log(`组目标未达（${groupsAccepted}/${groupTarget}），候选池剩余 ${poolLeft}，继续下一轮抽样`);
  }

  // ---- 关系复核（可选 judge） ----
  if (settings.validation.reviewEnabled && verdicts.length) {
    onProgress({ stage: "pair_review" });
    const reviewModel = modelFor(settings, settings.validation.reviewModelKey);
    const rev = await runPairReview({ verdicts, nodesById: data.nodesById, chunksContext: data.chunksContext, settings, model: reviewModel, tokens, log, signal });
    log(`关系复核：${rev.status}（${rev.reviewed} 条候选关系）`);
  }
  const relationsFinal = applyReviewState(verdicts, reviewState, "relation");

  // ---- Stage 5：产物落盘 ----
  onProgress({ stage: "writing" });
  const durationSec = Math.round((Date.now() - startedAt) / 1000);
  const samplerStats = sampler.stats();
  const run = {
    runName,
    mode,
    outDir,
    inputs,
    settings,
    data,
    eligible,
    deterministicExcluded,
    space,
    samplerStats,
    candidates: candidatesAll,
    relations: relationsFinal,
    groups: lastGroupRecords,
    hypothesisEdges: buildRelationGraph({ explicitRelations: data.explicitRelations, verdicts, nodesById: data.nodesById, includeHypothesis: false }).hypothesisEdges,
    tokens,
    durationSec,
    stopReason: stopInfo.reason || "completed",
    coverageMet: stopInfo.coverageMet,
    reviewState,
    startedAt,
  };
  const files = writeRunOutputs(run, { force: fsForce, log });
  log(`产物已写入 ${outDir}（${files.length} 个文件）`);

  onProgress({ stage: "done" });
  return {
    runName,
    outDir,
    mode,
    durationSec,
    counts: {
      documents: data.documents.length,
      nodes: data.nodes.length,
      eligibleNodes: eligible.length,
      explicitRelations: data.explicitRelations.length,
      candidates: candidatesAll.length,
      validated: verdicts.length,
      accepted: acceptedTotal,
      hypothesis: relationsFinal.filter((v) => v.decision === "hypothesis").length,
      rejected: relationsFinal.filter((v) => v.decision === "rejected").length,
      groupCandidates: lastGroupRecords.length,
      groupsAccepted,
    },
    stopReason: run.stopReason,
    coverageMet: run.coverageMet,
    tokens: { calls: tokens.calls, totalTokens: tokens.totalTokens, byStage: tokens.byStage },
    files,
  };
}

function progressSnapshot(stage) {
  return { stage, at: nowIso() };
}

module.exports = { runKnowledgeGroups, previewPopulation, defaultRunName, MAX_SAMPLING_ROUNDS, clip, batchesOf };
