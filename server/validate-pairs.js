"use strict";

/**
 * LLM 成对科学关系验证（本项目最重要的模型调用阶段）。
 * 架构迁移自 chunks-q-factual Step 4（成对关系验证），判定标准全面重写：
 * 问题生成导向的 relation_exists / graph_eligible / pairwise_question_worthy 已废除，
 * 改为 explicit / derived / hypothesis / rejected 四判定（§8.3）。
 *
 * 每批默认 8 对，批间错误隔离；无效 JSON 只废该批并重试，绝不静默通过；
 * explicit 无逐字证据自动降级 hypothesis；可选 judge 二次复核（独立开关）；
 * 候选级缓存（内容哈希+提示词哈希+模型签名+模式+策略版本），重跑不重复计费。
 */

const { createHash } = require("crypto");
const fs = require("fs");
const path = require("path");
const { chatCompletion, newTokenStats, recordUsage } = require("./llm");
const { extractJson, jsonBlock, fillTemplate, PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN, PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN, MODE_WITHIN_DIRECTIVE_EN, MODE_CROSS_DIRECTIVE_EN } = require("./prompts");
const { batchesOf, pairKeyOf, relationIdOf, filterEvidence, shortHash } = require("./kgutil");
const { clip, sleep, nowIso } = require("./util");
const { PAIR_DECISIONS, PAIR_RELATION_TYPES, DIRECTIONS, BRIDGE_EVIDENCE_TYPES, LEVELS } = require("./enums");
const { createJsonlStore, storePool } = require("./cachestore");

const STRATEGY_VERSION = "kg-strategy-v1";
const CACHE_VERSION = "kg-cache-v1";

function md5(s) {
  return createHash("md5").update(String(s)).digest("hex");
}

/** 模型签名（进缓存键：模型变化 → 缓存失效；与 q-a/generation.js 约定一致） */
function modelSignature(model) {
  const m = model || {};
  return md5(JSON.stringify({ endpoint: m.endpoint || "", modelId: m.modelId || "", temperature: m.temperature ?? null, maxTokens: m.maxTokens ?? null }));
}

/** 候选级缓存键（§12）：双节点内容哈希 + prompt 哈希 + 模型 + 模式 + 策略版本 + chunk 上下文哈希 + 缓存版本 */
function pairCacheKey({ candidate, nodeA, nodeB, mode, promptTemplate, model, chunkContextHash }) {
  return createHash("sha1")
    .update(
      JSON.stringify({
        v: CACHE_VERSION,
        strategy: STRATEGY_VERSION,
        pairKey: candidate.pairKey,
        contentA: nodeA.propositionHash,
        contentB: nodeB.propositionHash,
        prompt: md5(promptTemplate),
        model: modelSignature(model),
        mode,
        chunkContextHash,
      })
    )
    .digest("hex");
}

// 候选级 verdict 缓存：合并为 <cacheDir>/pair-cache.jsonl（统一目录约定，不再产生 pair-<key>.json 单文件）
const pairCacheStore = storePool();

/** 读取候选级缓存 verdict；不存在/损坏返回 null */
function loadPairCache(cacheDir, key) {
  try {
    const rec = pairCacheStore(cacheDir, "pair-cache.jsonl", "cacheKey").get(key);
    return rec && rec.verdict ? rec.verdict : null;
  } catch {
    return null;
  }
}

function savePairCache(cacheDir, key, verdict) {
  try {
    pairCacheStore(cacheDir, "pair-cache.jsonl", "cacheKey").put({ cacheKey: key, verdict });
  } catch {
    /* 缓存写失败不影响主流程 */
  }
}

/** 单节点验证载荷（proposition/证据/章节/chunkOverview，全溯源字段） */
function nodePayload(node) {
  return {
    node_id: node.nodeId,
    document_id: node.documentId,
    textbook: node.textbook,
    chunk_id: node.chunkId,
    chunk_index: node.chunkIndex,
    chapter_path: node.chapterPath,
    section_path: node.sectionPath.slice(0, 4),
    chunk_overview: node.chunkOverview && node.chunkOverview.mainPurpose ? { main_purpose: clip(node.chunkOverview.mainPurpose, 200), scope: clip(node.chunkOverview.scope || "", 200) } : {},
    proposition: clip(node.proposition, 500),
    knowledge_type: node.knowledgeType,
    quantitative_status: node.quantitativeStatus,
    source_evidence: node.sourceEvidence.slice(0, 3).map((e) => clip(e, 240)),
    key_entities: node.keyEntities.slice(0, 8),
    key_variables: node.keyVariables.slice(0, 8),
    key_processes: node.keyProcesses.slice(0, 8),
  };
}

/** 一批候选的验证载荷 */
function pairCandidatesPayload(candidates, nodesById) {
  return candidates.map((c) => {
    const a = nodesById.get(c.nodeA);
    const b = nodesById.get(c.nodeB);
    return {
      candidate_id: c.candidateId,
      cross_document: a && b && a.documentId !== b.documentId,
      shared_anchors: c.anchorShared || [],
      sampling_channel: c.samplingChannel,
      sampling_stratum: c.samplingStratum,
      node_a: a ? nodePayload(a) : { node_id: c.nodeA, proposition: "(missing)" },
      node_b: b ? nodePayload(b) : { node_id: c.nodeB, proposition: "(missing)" },
    };
  });
}

/** 验证上下文正文：涉及到的 chunk 去重聚合，每块限长 */
function buildContextText(candidates, nodesById, chunksContext, settings) {
  const maxChars = (settings.context && settings.context.maxChunkChars) || 6000;
  const include = settings.context && settings.context.includeChunkContent !== false;
  if (!include || !chunksContext || !chunksContext.size) return "(chunk context not available)";
  const seen = new Set();
  const parts = [];
  for (const c of candidates) {
    for (const nodeId of [c.nodeA, c.nodeB]) {
      const n = nodesById.get(nodeId);
      if (!n) continue;
      const key = `${n.documentId}::${n.chunkIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rec = chunksContext.get(key);
      if (rec && rec.content) parts.push(`--- [${n.documentId} · chunk ${n.chunkIndex} · ${n.chapterPath.join(" > ") || "no chapter"}] ---\n${rec.content.slice(0, maxChars)}`);
    }
  }
  return parts.length ? parts.join("\n\n") : "(chunk context not available)";
}

/**
 * 证据逐字校验：引句能匹配 chunk 正文（归一化子串），
 * 或与该节点自身的 sourceEvidence 互为包含（模型可能引用节点清单里的引文）。
 */
function quoteVerified(quote, node, chunkContent) {
  const { normText } = require("./kgutil");
  const q = normText(quote);
  if (q.length < 15) return false;
  if (chunkContent && normText(chunkContent).includes(q)) return true;
  for (const ev of node.sourceEvidence || []) {
    const e = normText(ev);
    if (e && (q.includes(e) || e.includes(q))) return true;
  }
  return false;
}

/** 校验一批 verdict：每个 candidateId 恰好一条；枚举非法抛错触发批次重试；末次尝试兜底 */
function normalizePairVerdicts(parsed, candidates, { nodesById, chunksContext, finalTry = false, log = () => {} } = {}) {
  if (!parsed || !Array.isArray(parsed.pair_verdicts)) throw new Error("关系验证输出缺少 pair_verdicts");
  const byCandidate = new Map(candidates.map((c) => [c.candidateId, c]));
  const seen = new Set();
  const out = [];
  const verdictById = new Map();
  for (const v of parsed.pair_verdicts) {
    const id = String(v && v.candidate_id || "").trim();
    if (!byCandidate.has(id)) {
      log(`  关系验证：忽略未知 candidate_id ${id}`);
      continue;
    }
    if (verdictById.has(id)) throw new Error(`关系验证重复 candidate_id ${id}`);
    verdictById.set(id, v);
  }
  const missing = candidates.filter((c) => !verdictById.has(c.candidateId));
  if (missing.length) throw new Error(`关系验证缺少 ${missing.length} 个候选 verdict（如 ${missing[0].candidateId}）`);

  for (const c of candidates) {
    const v = verdictById.get(c.candidateId);
    const nodeA = nodesById.get(c.nodeA);
    const nodeB = nodesById.get(c.nodeB);
    let decision = String(v.decision || "").toLowerCase();
    if (!PAIR_DECISIONS.includes(decision)) {
      if (!finalTry) throw new Error(`关系验证 ${c.candidateId} decision 无效: ${decision}`);
      log(`  关系验证 ${c.candidateId}: 无效 decision "${decision}"，按 rejected 记录（可审计）`);
      decision = "rejected";
    }
    const level = (x, dflt = "medium") => (LEVELS.includes(String(x || "").toLowerCase()) ? String(x).toLowerCase() : dflt);
    let relationType = String(v.relation_type || "").toLowerCase();
    if (!PAIR_RELATION_TYPES.includes(relationType)) {
      if (!finalTry && decision !== "rejected") throw new Error(`关系验证 ${c.candidateId} relation_type 无效: ${relationType}`);
      relationType = decision === "rejected" ? null : "other";
    }
    let direction = String(v.direction || "").toUpperCase();
    if (!DIRECTIONS.includes(direction)) {
      if (!finalTry && decision !== "rejected") throw new Error(`关系验证 ${c.candidateId} direction 无效: ${direction}`);
      direction = decision === "rejected" ? null : "UNDIRECTED";
    }
    let bridgeType = String(v.bridge_evidence_type || "").toLowerCase();
    if (!BRIDGE_EVIDENCE_TYPES.includes(bridgeType)) bridgeType = decision === "rejected" ? null : "derived_chain";

    const evA = Array.isArray(v.evidence_a) ? v.evidence_a.map((x) => clip(String(x || "").trim(), 400)).filter(Boolean) : [];
    const evB = Array.isArray(v.evidence_b) ? v.evidence_b.map((x) => clip(String(x || ""), 400)).filter(Boolean) : [];
    const ctxA = nodeA && chunksContext ? chunksContext.get(`${nodeA.documentId}::${nodeA.chunkIndex}`) : null;
    const ctxB = nodeB && chunksContext ? chunksContext.get(`${nodeB.documentId}::${nodeB.chunkIndex}`) : null;
    const verifiedA = decision === "rejected" ? false : evA.some((q) => quoteVerified(q, nodeA || {}, ctxA && ctxA.content));
    const verifiedB = decision === "rejected" ? false : evB.some((q) => quoteVerified(q, nodeB || {}, ctxB && ctxB.content));

    const limitations = Array.isArray(v.limitations) ? v.limitations.map((x) => clip(String(x || ""), 200)).slice(0, 6) : [];
    const uncertainties = Array.isArray(v.uncertainties) ? v.uncertainties.map((x) => clip(String(x || ""), 200)).slice(0, 6) : [];

    // §8.3：explicit 必须有逐字原文证据，否则降级 hypothesis 并记录限制
    let effectiveDecision = decision;
    if (decision === "explicit" && !verifiedA && !verifiedB) {
      effectiveDecision = "hypothesis";
      limitations.push("explicit_downgraded: evidence not verifiable against source text");
      log(`  关系验证 ${c.candidateId}: explicit 证据未通过逐字校验，降级 hypothesis`);
    }

    out.push({
      relationId: relationIdOf(c.pairKey),
      candidateId: c.candidateId,
      pairKey: c.pairKey,
      nodeA: c.nodeA,
      nodeB: c.nodeB,
      scope: c.scope,
      scopeLevel: c.scopeLevel,
      relationScope: c.relationScope,
      decision: effectiveDecision,
      decisionOriginal: effectiveDecision === decision ? null : decision,
      relationType: effectiveDecision === "rejected" ? null : relationType,
      direction: effectiveDecision === "rejected" ? null : direction,
      relationship: effectiveDecision === "rejected" ? "" : clip(String(v.relationship || ""), 600),
      mechanisticBridge: effectiveDecision === "rejected" ? "" : clip(String(v.mechanistic_bridge || ""), 700),
      scientificRationale: clip(String(v.scientific_rationale || ""), 500),
      evidenceA: evA,
      evidenceB: evB,
      evidenceVerified: { A: verifiedA, B: verifiedB },
      bridgeEvidenceType: bridgeType,
      integrationValue: level(v.integration_value),
      confidence: level(v.confidence),
      limitations,
      uncertainties,
      reason: clip(String(v.reason || ""), 400),
      samplingChannel: c.samplingChannel,
      samplingStratum: c.samplingStratum,
      similarityBand: c.similarityBand,
      batchIndex: c.batchIndex,
      reviewStatus: "pending",
      reviewDecision: null,
      reviewReason: "",
      validatedAt: nowIso(),
      strategyVersion: STRATEGY_VERSION,
    });
  }
  return out;
}

/**
 * 运行成对关系验证（含缓存）。
 * @param {Object} p
 * @returns {verdicts, cacheHits, failedBatches, status}
 */
async function runPairValidation({ candidates, nodesById, chunksContext, mode, model, settings, cacheDir, tokens, log = () => {}, signal, onBatch = () => {} } = {}) {
  const pairBatchSize = Math.max(2, Math.min(12, Number(settings.validation && settings.validation.pairBatchSize) || 8));
  const maxAttempts = Math.max(1, Number(settings.validation && settings.validation.maxRetriesPerBatch) || 2);
  const verdicts = [];
  let cacheHits = 0;
  let failedBatches = 0;

  const promptTemplate = mode === "cross-document" ? MODE_CROSS_DIRECTIVE_EN + PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN : MODE_WITHIN_DIRECTIVE_EN + PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN;

  // 1) 候选级缓存命中直接出结果（重跑不重复计费）
  const pending = [];
  for (const c of candidates) {
    const a = nodesById.get(c.nodeA);
    const b = nodesById.get(c.nodeB);
    if (!a || !b) {
      log(`  关系验证跳过（节点缺失）：${c.candidateId}`);
      continue;
    }
    const ctxHash = shortHash(
      JSON.stringify([a.documentId + "::" + a.chunkIndex, b.documentId + "::" + b.chunkIndex].sort())
    );
    const key = pairCacheKey({ candidate: c, nodeA: a, nodeB: b, mode, promptTemplate, model, chunkContextHash: ctxHash });
    const cached = cacheDir ? loadPairCache(cacheDir, key) : null;
    if (cached && cached.decision) {
      verdicts.push({ ...cached, fromCache: true });
      cacheHits++;
    } else {
      pending.push({ candidate: c, cacheKey: key, cacheCtxHash: ctxHash });
    }
  }
  if (cacheHits) log(`关系验证：缓存命中 ${cacheHits}，待调用 ${pending.length}`);
  if (pending.length) onBatch(verdicts.slice(), { kind: "cache" });

  // 2) LLM 批量验证（批间错误隔离）
  const batches = batchesOf(pending, pairBatchSize);
  const callCfg = { ...model, maxTokens: Math.max(Number(model.maxTokens) || 8192, 1600 + pairBatchSize * 700) };
  log(`关系验证：${pending.length} 个候选，${batches.length} 批（每批 ${pairBatchSize} 对）`);
  for (let bi = 0; bi < batches.length; bi++) {
    if (signal && signal.aborted) throw new Error("已停止");
    const batch = batches[bi];
    const cands = batch.map((x) => x.candidate);
    const prompt = fillTemplate(promptTemplate, {
      mode_directive: "",
      pair_candidates: jsonBlock(pairCandidatesPayload(cands, nodesById)),
      contextText: buildContextText(cands, nodesById, chunksContext, settings),
    });
    let got = null;
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const out = await chatCompletion(callCfg, prompt, { timeoutMs: 420000, retries: 0, signal, tokens, stage: "pair_validation" });
        got = normalizePairVerdicts(extractJson(out), cands, {
          nodesById,
          chunksContext,
          finalTry: attempt === maxAttempts - 1,
          log,
        });
        break;
      } catch (e) {
        lastErr = e;
        log(`  关系验证批次 ${bi + 1}/${batches.length} 第 ${attempt + 1} 次失败：${clip(e.message, 200)}`);
        if (attempt < maxAttempts - 1 && !(signal && signal.aborted)) await sleep(2000);
      }
    }
    if (!got) {
      failedBatches++;
      log(`  关系验证批次 ${bi + 1} 最终失败，该批 ${batch.length} 个候选保持未验证（重跑可续）`);
      continue;
    }
    // 缓存写盘（批内逐条）
    if (cacheDir) {
      got.forEach((v, i) => savePairCache(cacheDir, batch[i] && batch[i].cacheKey, v));
    }
    verdicts.push(...got);
    onBatch(got, { kind: "llm", batchIndex: bi + 1, batchTotal: batches.length });
    log(`  关系验证批次 ${bi + 1}/${batches.length} 完成（explicit/derived/hypothesis/rejected = ${got.map((v) => v.decision[0].toUpperCase()).join("")}）`);
  }

  const validated = verdicts.length;
  return {
    verdicts,
    cacheHits,
    failedBatches,
    status: failedBatches ? (validated === 0 ? "failed" : "partial") : "completed",
  };
}

/** 二次复核载荷 */
function reviewPayload(v, nodesById) {
  const a = nodesById.get(v.nodeA);
  const b = nodesById.get(v.nodeB);
  return {
    candidate_id: v.candidateId,
    decision: v.decision,
    relation_type: v.relationType,
    direction: v.direction,
    relationship: v.relationship,
    mechanistic_bridge: v.mechanisticBridge,
    evidence_a: v.evidenceA,
    evidence_b: v.evidenceB,
    bridge_evidence_type: v.bridgeEvidenceType,
    node_a: a ? { proposition: clip(a.proposition, 300), source_evidence: a.sourceEvidence.slice(0, 2).map((e) => clip(e, 160)) } : { node_id: v.nodeA },
    node_b: b ? { proposition: clip(b.proposition, 300), source_evidence: b.sourceEvidence.slice(0, 2).map((e) => clip(e, 160)) } : { node_id: v.nodeB },
  };
}

/** 应用复核结论（确认/降级/拒绝/修订），原判定保留在 decisionOriginal */
function applyReview(verdict, review, { log = () => {} } = {}) {
  const rd = String(review.review_decision || "").toLowerCase();
  const allowed = ["confirm", "downgrade_to_hypothesis", "reject", "revise"];
  if (!allowed.includes(rd)) {
    verdict.reviewStatus = "review_invalid";
    verdict.reviewReason = clip(String(review.reason || ""), 300);
    return verdict;
  }
  verdict.reviewStatus = `reviewed_${rd}`;
  verdict.reviewDecision = rd;
  verdict.reviewReason = clip(String(review.reason || ""), 300);
  if (rd === "downgrade_to_hypothesis" && (verdict.decision === "explicit" || verdict.decision === "derived")) {
    if (!verdict.decisionOriginal) verdict.decisionOriginal = verdict.decision;
    verdict.decision = "hypothesis";
    verdict.limitations = [...(verdict.limitations || []), "review_downgraded_to_hypothesis"].slice(0, 8);
  } else if (rd === "reject") {
    if (!verdict.decisionOriginal) verdict.decisionOriginal = verdict.decision;
    verdict.decision = "rejected";
    verdict.relationType = null;
    verdict.direction = null;
  } else if (rd === "revise") {
    const rel = String(review.corrected_relationship || "").trim();
    if (rel) verdict.relationship = clip(rel, 600);
    const bridge = String(review.corrected_mechanistic_bridge || "").trim();
    if (bridge) verdict.mechanisticBridge = clip(bridge, 700);
    const rt = String(review.corrected_relation_type || "").toLowerCase();
    if (rt && PAIR_RELATION_TYPES.includes(rt)) verdict.relationType = rt;
    const dir = String(review.corrected_direction || "").toUpperCase();
    if (dir && DIRECTIONS.includes(dir)) verdict.direction = dir;
  }
  return verdict;
}

/**
 * 可选 judge 二次复核：对 accepted（explicit/derived）与 hypothesis 的关系复核
 * 过度因果/概念误解/方向错误/证据支持/类比当物理。
 */
async function runPairReview({ verdicts, nodesById, chunksContext, settings, model, tokens, log = () => {}, signal, onBatch = () => {} } = {}) {
  const targets = verdicts.filter((v) => v.decision === "explicit" || v.decision === "derived" || v.decision === "hypothesis");
  if (!targets.length) return { reviewed: 0, status: "skipped" };
  const batchSize = Math.max(2, Math.min(12, Number(settings.validation && settings.validation.reviewBatchSize) || 8));
  const maxAttempts = 2;
  const batches = batchesOf(targets, batchSize);
  const callCfg = { ...model, maxTokens: Math.max(Number(model.maxTokens) || 4096, 1200 + batchSize * 320) };
  log(`关系二次复核：${targets.length} 条（${batches.length} 批，judge 模型）`);
  let failedBatches = 0;
  for (let bi = 0; bi < batches.length; bi++) {
    if (signal && signal.aborted) throw new Error("已停止");
    const batch = batches[bi];
    const prompt = fillTemplate(PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN, {
      relations: jsonBlock(batch.map((v) => reviewPayload(v, nodesById))),
      contextText: buildContextText(batch, nodesById, chunksContext, settings),
    });
    let parsed = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const out = await chatCompletion(callCfg, prompt, { timeoutMs: 300000, retries: 0, signal, tokens, stage: "pair_review" });
        parsed = extractJson(out);
        if (!parsed || !Array.isArray(parsed.relation_reviews)) throw new Error("复核输出缺少 relation_reviews");
        break;
      } catch (e) {
        log(`  复核批次 ${bi + 1}/${batches.length} 第 ${attempt + 1} 次失败：${clip(e.message, 160)}`);
        parsed = null;
        if (attempt < maxAttempts - 1 && !(signal && signal.aborted)) await sleep(1500);
      }
    }
    if (!parsed) {
      failedBatches++;
      continue; // 复核失败不影响主结果，reviewStatus 保持 pending
    }
    const byId = new Map(batch.map((v) => [v.candidateId, v]));
    for (const r of parsed.relation_reviews) {
      const v = byId.get(String(r && r.candidate_id || ""));
      if (v) applyReview(v, r, { log });
    }
    onBatch(batch, { kind: "review", batchIndex: bi + 1, batchTotal: batches.length });
    log(`  复核批次 ${bi + 1}/${batches.length} 完成`);
  }
  return { reviewed: targets.length, failedBatches, status: failedBatches ? "partial" : "completed" };
}

module.exports = {
  STRATEGY_VERSION,
  CACHE_VERSION,
  modelSignature,
  pairCacheKey,
  loadPairCache,
  savePairCache,
  pairCandidatesPayload,
  buildContextText,
  quoteVerified,
  normalizePairVerdicts,
  runPairValidation,
  runPairReview,
  applyReview,
  reviewPayload,
  newTokenStats,
  recordUsage,
  filterEvidence,
  pairKeyOf,
};
