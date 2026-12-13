"use strict";

/**
 * LLM 多知识组整合验证（§9.4）。
 * 重构自 chunks-q-factual Step 6（Multi-knowledge Integration Validation），
 * 剥离全部问题生成语义（question_value / distinct_from_pairwise_questions），
 * 判定目标改为：整体性、共同机制、节点必要性、非罗列、无矛盾、证据充分、超越配对的价值。
 *
 * 每批默认 4 组，批间错误隔离；组级缓存（节点+关系+结构+提示词+模型）；跨教材组
 * 必须包含 ≥2 个 documentId（结构性校验，LLM 裁剪后仍要满足）。可选 judge 复核。
 */

const { createHash } = require("crypto");
const fs = require("fs");
const path = require("path");
const { storePool } = require("./cachestore");
const { chatCompletion } = require("./llm");
const { extractJson, jsonBlock, fillTemplate, MULTI_GROUP_INTEGRATION_PROMPT_EN, MULTI_GROUP_REVIEW_PROMPT_EN } = require("./prompts");
const { batchesOf, shortHash } = require("./kgutil");
const { clip, sleep, nowIso } = require("./util");
const { GROUP_STRUCTURES, NODE_ROLES, LEVELS } = require("./enums");
const { modelSignature } = require("./validate-pairs");

const GROUP_STRATEGY_VERSION = "kg-groups-v1";

function md5(s) {
  return createHash("md5").update(String(s)).digest("hex");
}

/** 组级缓存键：节点 + 关系 + 结构 + prompt + 模型 + 策略版本（§12） */
function groupCacheKey({ cand, promptTemplate, model }) {
  return createHash("sha1")
    .update(
      JSON.stringify({
        v: "kg-gcache-v1",
        strategy: GROUP_STRATEGY_VERSION,
        nodes: cand.nodeIds,
        relations: cand.relationIds,
        pattern: cand.graphPattern,
        prompt: md5(promptTemplate),
        model: modelSignature(model),
      })
    )
    .digest("hex");
}

// 组级缓存：合并为 <cacheDir>/group-cache.jsonl（统一目录约定，不再产生 group-<key>.json 单文件）
const groupCacheStore = storePool();

function loadGroupCache(cacheDir, key) {
  try {
    const rec = groupCacheStore(cacheDir, "group-cache.jsonl", "cacheKey").get(key);
    return rec && rec.record ? rec.record : null;
  } catch {
    return null;
  }
}

function saveGroupCache(cacheDir, key, record) {
  try {
    groupCacheStore(cacheDir, "group-cache.jsonl", "cacheKey").put({ cacheKey: key, record });
  } catch {
    /* 缓存写失败不影响主流程 */
  }
}

/** 单组载荷：成员命题 + 验证边 + 来源信息（LLM 只看这些，不需要知道抽样细节） */
function groupPayload(cand, nodesById, edgeById) {
  const members = cand.nodeIds.map((id) => {
    const n = nodesById.get(id);
    return n
      ? {
          node_id: id,
          document_id: n.documentId,
          chapter_path: n.chapterPath,
          proposition: clip(n.proposition, 400),
          knowledge_type: n.knowledgeType,
          quantitative_status: n.quantitativeStatus,
          source_evidence: n.sourceEvidence.slice(0, 2).map((e) => clip(e, 200)),
        }
      : { node_id: id, proposition: "(missing)" };
  });
  const relations = cand.relationIds.map((rid) => {
    const e = edgeById.get(rid);
    return e
      ? {
          relation_id: rid,
          provenance: e.provenance,
          relation_type: e.relationType,
          direction: e.direction,
          relationship: clip(e.relationship || "", 300),
          mechanistic_bridge: clip(e.mechanisticBridge || "", 300),
          node_a: e.nodeA,
          node_b: e.nodeB,
        }
      : { relation_id: rid, missing: true };
  });
  return {
    group_id: cand.groupId,
    graph_pattern_hint: cand.graphPattern,
    mechanism_hint: cand.mechanismHint,
    cross_document: cand.documentIds.length >= 2,
    document_ids: cand.documentIds,
    members,
    validated_relations: relations,
  };
}

/** 组上下文正文：全部成员涉及的 chunk 去重聚合 */
function groupContextText(cands, nodesById, chunksContext, settings) {
  const maxChars = (settings.context && settings.context.maxChunkChars) || 6000;
  const include = settings.context && settings.context.includeChunkContent !== false;
  if (!include || !chunksContext || !chunksContext.size) return "(chunk context not available)";
  const seen = new Set();
  const parts = [];
  for (const cand of cands) {
    for (const id of cand.nodeIds) {
      const n = nodesById.get(id);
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
 * 校验组 verdict。结构性规则：
 * - approved_node_ids ⊆ 成员；approved_relation_ids ⊆ 供选关系
 * - 有效组需 ≥3 节点且 ≥2 关系，否则 approved=false（不降级为 pair——那是成对验证的产物）
 * - 跨教材候选裁剪后 documentId < 2 → approved=false（不得把教材内组标成跨教材组）
 */
function normalizeGroupVerdicts(parsed, candidates, { nodesById, edgeById, finalTry = false, log = () => {} } = {}) {
  if (!parsed || !Array.isArray(parsed.group_verdicts)) throw new Error("组整合验证输出缺少 group_verdicts");
  const byGroup = new Map(candidates.map((c) => [c.groupId, c]));
  const out = [];
  const byId = new Map();
  for (const v of parsed.group_verdicts) {
    const gid = String(v && v.group_id || "").trim();
    if (!byGroup.has(gid)) {
      log(`  组验证：忽略未知 group_id ${gid}`);
      continue;
    }
    if (byId.has(gid)) throw new Error(`组验证重复 group_id ${gid}`);
    byId.set(gid, v);
  }
  const missing = candidates.filter((c) => !byId.has(c.groupId));
  if (missing.length) throw new Error(`组验证缺少 ${missing.length} 个 verdict（如 ${missing[0].groupId}）`);

  for (const cand of candidates) {
    const v = byId.get(cand.groupId);
    let approved = v.approved === true;
    const level = (x, dflt = "medium") => (LEVELS.includes(String(x || "").toLowerCase()) ? String(x).toLowerCase() : dflt);
    let structure = String(v.group_structure || "").toLowerCase();
    if (!GROUP_STRUCTURES.includes(structure)) {
      if (!finalTry && approved) throw new Error(`组验证 ${cand.groupId} group_structure 无效: ${structure}`);
      structure = "other";
    }
    let nodeIds = Array.isArray(v.approved_node_ids) ? v.approved_node_ids.map((x) => String(x || "").trim()).filter(Boolean) : [];
    // 只保留候选内且真实存在的成员
    nodeIds = nodeIds.filter((id) => cand.nodeIds.includes(id) && nodesById.has(id));
    let relationIds = Array.isArray(v.approved_relation_ids) ? v.approved_relation_ids.map((x) => String(x || "").trim()).filter(Boolean) : [];
    relationIds = relationIds.filter((rid) => cand.relationIds.includes(rid) && edgeById.has(rid));

    const docIds = [...new Set(nodeIds.map((id) => id.split("::")[0]))].sort();
    // 结构性下限：≥3 节点且 ≥2 条边；跨教材组须 ≥2 个 documentId
    if (approved && (nodeIds.length < 3 || relationIds.length < 2)) {
      approved = false;
      log(`  组验证 ${cand.groupId}: 裁剪后 ${nodeIds.length} 节点/${relationIds.length} 边不足，拒绝（不降级为 pair）`);
    }
    if (approved && cand.documentIds.length >= 2 && docIds.length < 2) {
      approved = false;
      log(`  组验证 ${cand.groupId}: 跨教材组裁剪后只剩单教材成员，拒绝`);
    }

    const rolesRaw = Array.isArray(v.node_roles) ? v.node_roles : [];
    const nodeRoles = rolesRaw
      .map((r) => ({
        nodeId: String(r && r.node_id || "").trim(),
        role: NODE_ROLES.includes(String(r && r.role || "").toLowerCase()) ? String(r.role).toLowerCase() : "context",
        contribution: clip(String(r && r.contribution || ""), 200),
      }))
      .filter((r) => nodeIds.includes(r.nodeId))
      // 每个节点都必须有角色；缺的角色补 context（必要性问题已在 approved 判定里质询）
      .concat(
        nodeIds
          .filter((id) => !rolesRaw.some((r) => String(r && r.node_id || "") === id))
          .map((id) => ({ nodeId: id, role: "context", contribution: "(role not provided by model)" }))
      );

    out.push({
      groupId: cand.groupId,
      scope: cand.scopeLevel >= 3 ? "cross_document" : "within_document",
      scopeLevel: cand.scopeLevel,
      nodeIds,
      relationIds,
      groupSize: nodeIds.length,
      groupStructure: approved ? structure : null,
      groupTitle: clip(String(v.group_title || ""), 160),
      integratedExplanation: clip(String(v.integrated_explanation || ""), 900),
      centralMechanism: clip(String(v.central_mechanism || ""), 500),
      nodeRoles,
      integrationNecessity: clip(String(v.integration_necessity || ""), 500),
      evidence: Array.isArray(v.evidence) ? v.evidence.map((x) => clip(String(x || ""), 300)).slice(0, 8) : [],
      decision: approved ? "accepted" : "rejected",
      confidence: level(v.confidence),
      limitations: Array.isArray(v.limitations) ? v.limitations.map((x) => clip(String(x || ""), 200)).slice(0, 6) : [],
      reason: clip(String(v.reason || ""), 400),
      documentIds: docIds,
      candidateGraphPattern: cand.graphPattern,
      reviewStatus: "pending",
      reviewDecision: null,
      reviewReason: "",
      validatedAt: nowIso(),
      strategyVersion: GROUP_STRATEGY_VERSION,
    });
  }
  return out;
}

/**
 * 运行组整合验证（含缓存）。
 * @returns {records, cacheHits, failedBatches, status}
 */
async function runGroupIntegration({ candidates, nodesById, graph, chunksContext, settings, cacheDir, model, tokens, log = () => {}, signal, onBatch = () => {} } = {}) {
  const batchGroupSize = Math.max(2, Math.min(8, Number(settings.groups && settings.groups.batchGroupSize) || 4));
  const maxAttempts = Math.max(1, Number(settings.groups && settings.groups.maxRetriesPerBatch) || 2);
  const edgeById = new Map(graph.edges.map((e) => [e.relationId, e]));
  const records = [];
  let cacheHits = 0;
  let failedBatches = 0;

  // 1) 缓存
  const pending = [];
  for (const cand of candidates) {
    const key = groupCacheKey({ cand, promptTemplate: MULTI_GROUP_INTEGRATION_PROMPT_EN, model });
    const cached = cacheDir ? loadGroupCache(cacheDir, key) : null;
    if (cached && cached.decision) {
      records.push({ ...cached, fromCache: true });
      cacheHits++;
    } else {
      pending.push({ cand, cacheKey: key });
    }
  }
  if (cacheHits) log(`组整合验证：缓存命中 ${cacheHits}，待调用 ${pending.length}`);
  if (pending.length) onBatch(records.slice(), { kind: "cache" });

  // 2) LLM 批量
  const batches = batchesOf(pending, batchGroupSize);
  const callCfg = { ...model, maxTokens: Math.max(Number(model.maxTokens) || 8192, 1200 + batchGroupSize * 900) };
  log(`组整合验证：${pending.length} 个候选组，${batches.length} 批（每批 ${batchGroupSize} 组）`);
  for (let bi = 0; bi < batches.length; bi++) {
    if (signal && signal.aborted) throw new Error("已停止");
    const batch = batches[bi];
    const cands = batch.map((x) => x.cand);
    const prompt = fillTemplate(MULTI_GROUP_INTEGRATION_PROMPT_EN, {
      candidate_groups: jsonBlock(cands.map((c) => groupPayload(c, nodesById, edgeById))),
      contextText: groupContextText(cands, nodesById, chunksContext, settings),
    });
    let got = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const out = await chatCompletion(callCfg, prompt, { timeoutMs: 420000, retries: 0, signal, tokens, stage: "group_integration" });
        got = normalizeGroupVerdicts(extractJson(out), cands, { nodesById, edgeById, finalTry: attempt === maxAttempts - 1, log });
        break;
      } catch (e) {
        log(`  组验证批次 ${bi + 1}/${batches.length} 第 ${attempt + 1} 次失败：${clip(e.message, 200)}`);
        got = null;
        if (attempt < maxAttempts - 1 && !(signal && signal.aborted)) await sleep(2000);
      }
    }
    if (!got) {
      failedBatches++;
      log(`  组验证批次 ${bi + 1} 最终失败，该批 ${batch.length} 组保持未验证（重跑可续）`);
      continue;
    }
    if (cacheDir) got.forEach((r, i) => saveGroupCache(cacheDir, batch[i] && batch[i].cacheKey, r));
    records.push(...got);
    onBatch(got, { kind: "llm", batchIndex: bi + 1, batchTotal: batches.length });
    log(`  组验证批次 ${bi + 1}/${batches.length} 完成（${got.filter((r) => r.decision === "accepted").length}/${got.length} 通过）`);
  }

  const validated = records.length;
  return { records, cacheHits, failedBatches, status: failedBatches ? (validated === 0 ? "failed" : "partial") : "completed" };
}

/** 组复核载荷（只送已通过组） */
function groupReviewPayload(r, nodesById) {
  return {
    group_id: r.groupId,
    group_structure: r.groupStructure,
    group_title: r.groupTitle,
    integrated_explanation: r.integratedExplanation,
    central_mechanism: r.centralMechanism,
    members: r.nodeIds.map((id) => {
      const n = nodesById.get(id);
      return { node_id: id, proposition: n ? clip(n.proposition, 260) : "(missing)" };
    }),
    relation_ids: r.relationIds,
    node_roles: r.nodeRoles,
    integration_necessity: r.integrationNecessity,
    evidence: r.evidence,
  };
}

/** 应用组复核结论（确认/裁剪/拒绝/修订） */
function applyGroupReview(record, review, { log = () => {} } = {}) {
  const rd = String(review.review_decision || "").toLowerCase();
  const allowed = ["confirm", "trim_members", "reject", "revise"];
  if (!allowed.includes(rd)) {
    record.reviewStatus = "review_invalid";
    record.reviewReason = clip(String(review.reason || ""), 300);
    return record;
  }
  record.reviewStatus = `reviewed_${rd}`;
  record.reviewDecision = rd;
  record.reviewReason = clip(String(review.reason || ""), 300);
  if (rd === "trim_members") {
    const trimmed = Array.isArray(review.corrected_node_ids)
      ? review.corrected_node_ids.map((x) => String(x || "").trim()).filter((id) => record.nodeIds.includes(id))
      : [];
    if (trimmed.length >= 3) {
      record.nodeIds = trimmed;
      record.groupSize = trimmed.length;
      record.relationIds = record.relationIds.filter((rid) => {
        // 边的两端都被裁掉的边一并移除由调用方在图重建时处理；这里保守保留，标记说明
        return true;
      });
      record.limitations = [...(record.limitations || []), "review_trimmed_members"].slice(0, 8);
    } else {
      log(`  组复核 ${record.groupId}: 裁剪后成员不足 3，保持原成员并记为待验证`);
      record.decision = "rejected";
      record.reviewStatus = "reviewed_reject";
      record.reviewDecision = "reject";
    }
  } else if (rd === "reject") {
    record.decision = "rejected";
  } else if (rd === "revise") {
    const t = String(review.corrected_group_title || "").trim();
    if (t) record.groupTitle = clip(t, 160);
    const ex = String(review.corrected_integrated_explanation || "").trim();
    if (ex) record.integratedExplanation = clip(ex, 900);
    const cm = String(review.corrected_central_mechanism || "").trim();
    if (cm) record.centralMechanism = clip(cm, 500);
    const gs = String(review.corrected_group_structure || "").toLowerCase();
    if (gs && GROUP_STRUCTURES.includes(gs)) record.groupStructure = gs;
  }
  return record;
}

/** 可选 judge 组复核 */
async function runGroupReview({ records, nodesById, chunksContext, settings, model, tokens, log = () => {}, signal, onBatch = () => {} } = {}) {
  const targets = records.filter((r) => r.decision === "accepted");
  if (!targets.length) return { reviewed: 0, status: "skipped" };
  const batchSize = Math.max(2, Math.min(6, Number(settings.groups && settings.groups.batchGroupSize) || 4));
  const maxAttempts = 2;
  const batches = batchesOf(targets, batchSize);
  const callCfg = { ...model, maxTokens: Math.max(Number(model.maxTokens) || 4096, 1200 + batchSize * 800) };
  log(`组二次复核：${targets.length} 个已通过组（${batches.length} 批，judge 模型）`);
  let failedBatches = 0;
  for (let bi = 0; bi < batches.length; bi++) {
    if (signal && signal.aborted) throw new Error("已停止");
    const batch = batches[bi];
    const prompt = fillTemplate(MULTI_GROUP_REVIEW_PROMPT_EN, {
      groups: jsonBlock(batch.map((r) => groupReviewPayload(r, nodesById))),
      contextText: groupContextText(batch, nodesById, chunksContext, settings),
    });
    let parsed = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const out = await chatCompletion(callCfg, prompt, { timeoutMs: 300000, retries: 0, signal, tokens, stage: "group_review" });
        parsed = extractJson(out);
        if (!parsed || !Array.isArray(parsed.group_reviews)) throw new Error("组复核输出缺少 group_reviews");
        break;
      } catch (e) {
        log(`  组复核批次 ${bi + 1}/${batches.length} 第 ${attempt + 1} 次失败：${clip(e.message, 160)}`);
        parsed = null;
        if (attempt < maxAttempts - 1 && !(signal && signal.aborted)) await sleep(1500);
      }
    }
    if (!parsed) {
      failedBatches++;
      continue;
    }
    const byId = new Map(batch.map((r) => [r.groupId, r]));
    for (const rv of parsed.group_reviews) {
      const r = byId.get(String(rv && rv.group_id || ""));
      if (r) applyGroupReview(r, rv, { log });
    }
    onBatch(batch, { kind: "review", batchIndex: bi + 1, batchTotal: batches.length });
    log(`  组复核批次 ${bi + 1}/${batches.length} 完成`);
  }
  return { reviewed: targets.length, failedBatches, status: failedBatches ? "partial" : "completed" };
}

module.exports = {
  GROUP_STRATEGY_VERSION,
  groupCacheKey,
  loadGroupCache,
  saveGroupCache,
  groupPayload,
  normalizeGroupVerdicts,
  runGroupIntegration,
  runGroupReview,
  applyGroupReview,
  shortHash,
};
