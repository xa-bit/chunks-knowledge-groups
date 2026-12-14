"use strict";

/**
 * 跨 chunk 综合知识点发现（Stage 2–5，主流程）：
 *   Stage 2+3  对每个 Stage 1 保留的 chunk pair 一次性输入双方完整知识包（holistic +
 *              全部单块知识点 + 数学目标），LLM 识别真实跨 chunk 联系（bridge themes）
 *              并直接完成二次筛选（retain / reject / uncertain）；
 *   Stage 4    以桥接主题为引导生成 0..N 个跨 chunk 综合知识点候选（双侧贡献必须可追溯）；
 *   Stage 5    独立 judge 审核每个候选（七维度 + 硬性条件），revise 至多触发 1 轮修订
 *              重审，其余判定终局；最终合格知识点写入 qualified-knowledge.jsonl。
 *
 * 缓存与续跑：三个内容寻址缓存（assess / synth / verdict），键含 inventoryHash、
 * promptMd5、模型签名与策略版本；重跑自动命中，人工审阅状态（review-state.json）不覆盖。
 */

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { chatCompletion, newTokenStats } = require("./llm");
const {
  extractJson,
  jsonBlock,
  fillTemplate,
  CROSS_CHUNK_ANALYSIS_PROMPT_EN,
  CROSS_CHUNK_SYNTHESIS_PROMPT_EN,
  CROSS_CHUNK_QUALIFICATION_PROMPT_EN,
  CROSS_CHUNK_REVISION_PROMPT_EN,
  SYNTH_MODE_WITHIN_DIRECTIVE_EN,
  SYNTH_MODE_CROSS_DIRECTIVE_EN,
} = require("./prompts");
const {
  PAIR_ASSESSMENT_DECISIONS,
  BRIDGE_THEME_TYPES,
  SYNTH_EVIDENCE_LEVELS,
  SYNTH_VERDICTS,
  SYNTH_CHECK_DIMS,
  LEVELS,
  SYNTH_STRATEGY_VERSION,
} = require("./enums");
const { createJsonlStore, storePool } = require("./cachestore");
const { loadStage1RetainedPairs, selectStage1Pairs, loadChunkBundles, serializeChunkSide, planInventoryBatches, resolveLocalKpIds } = require("./chunk-bundle");
const { normText, shortHash } = require("./kgutil");
const { clip, nowIso } = require("./util");
const { writeCrossChunkOutputs, loadPreviousCrossChunk } = require("./cross-chunk-outputs");
const { crossChunkOutputPaths } = require("./scanner");

function md5(s) {
  return createHash("md5").update(String(s)).digest("hex");
}

function sha1(s) {
  return createHash("sha1").update(String(s)).digest("hex");
}

function modelSignature(model) {
  const m = model || {};
  return md5(JSON.stringify({ endpoint: m.endpoint || "", modelId: m.modelId || "", temperature: m.temperature ?? null, maxTokens: m.maxTokens ?? null }));
}

/** 确定性综合知识点 id：SYN-<pairId+主题+命题哈希前 12 位> */
function synthesisIdOf(pairId, bridgeThemeIds, proposition) {
  return "SYN-" + sha1(`${pairId}|${[...bridgeThemeIds].sort().join(",")}|${normText(proposition)}`).slice(0, 12);
}

const synthCacheStore = storePool();

// ---------------------------------------------------------------------------
// 载荷构造
// ---------------------------------------------------------------------------

function analysisPairPayload(pair, bundleA, bundleB, kpsA, kpsB, batchIndex, totalBatches) {
  const side = (bundle, kps) => serializeChunkSide(bundle, kps);
  return {
    pair_id: pair.pairId,
    mode: bundleA.documentId === bundleB.documentId ? "within_document" : "cross_document",
    stage1_screening: {
      similarity: pair.similarity,
      connection_basis: pair.connectionBasis,
      reason: pair.stage1Reason,
      note: "coarse summary-level screening decision; verify it against the full inventories below, do not assume it is correct",
    },
    chunk_a: side(bundleA, kpsA),
    chunk_b: side(bundleB, kpsB),
    inventory_coverage: totalBatches > 1
      ? { batch_index: batchIndex, total_batches: totalBatches, note: "This chunk pair is large; this batch shows ALL knowledge points of one side and a SLICE of the other. Themes may span multiple batches; the final aggregated themes are computed across batches." }
      : null,
  };
}

function contextTextForPair(bundleA, bundleB, settings) {
  const include = settings.crossChunk && settings.crossChunk.includeChunkContent !== false;
  const maxChars = (settings.crossChunk && settings.crossChunk.maxChunkChars) || 6000;
  if (!include) return "(chunk source text not attached)";
  const parts = [];
  for (const [tag, b] of [["A", bundleA], ["B", bundleB]]) {
    if (b.content) parts.push(`# Chunk ${tag} (${b.chunkId}) source text\n${clip(b.content, maxChars)}`);
  }
  return parts.length ? parts.join("\n\n") : "(chunk source text not available; use the knowledge points' source_evidence as authoritative)";
}

function bridgePayload(pair, assessment, bundleA, bundleB) {
  return {
    pair_id: pair.pairId,
    themes: (assessment.connectionThemes || []).map((t) => ({
      theme_id: t.themeId,
      bridge_type: t.bridgeType,
      description: t.description,
      mechanistic_bridge: t.mechanisticBridge,
      evidence_type: t.evidenceType,
      integration_value: t.integrationValue,
      confidence: t.confidence,
      limitations: t.limitations,
      shared_variables: t.sharedVariables,
      knowledge_points_a: t.nodeIdsA.map((id) => {
        const n = bundleA.kpByLocalId.get(id.split("::").pop()) || bundleA.knowledgePoints.find((k) => k.nodeId === id);
        return { id: id.split("::").pop(), proposition: n ? n.proposition : "(missing)" };
      }),
      knowledge_points_b: t.nodeIdsB.map((id) => {
        const n = bundleB.kpByLocalId.get(id.split("::").pop()) || bundleB.knowledgePoints.find((k) => k.nodeId === id);
        return { id: id.split("::").pop(), proposition: n ? n.proposition : "(missing)" };
      }),
    })),
  };
}

function candidatePayloadForJudge(candidate, pair, bundleA, bundleB) {
  const sideContribution = (c, bundle) => ({
    knowledge_points: (c.knowledgePointIds || []).map((id) => {
      const n = bundle.kpByLocalId.get(id.split("::").pop()) || bundle.knowledgePoints.find((k) => k.nodeId === id);
      return {
        id: id.split("::").pop(),
        proposition: n ? n.proposition : "(missing)",
        source_evidence: n ? (n.sourceEvidence || []) : [],
      };
    }),
    contribution: c.contribution,
    evidence: c.evidence,
  });
  return {
    synthesis_id: candidate.synthesisId,
    chunk_pair: {
      pair_id: pair.pairId,
      chunk_a: { document_id: bundleA.documentId, chunk_id: bundleA.chunkId, chapter: bundleA.chapter, holistic_summary: bundleA.holistic },
      chunk_b: { document_id: bundleB.documentId, chunk_id: bundleB.chunkId, chapter: bundleB.chapter, holistic_summary: bundleB.holistic },
    },
    bridge_theme_ids: candidate.bridgeThemeIds,
    proposition: candidate.proposition,
    knowledge_type: candidate.knowledgeType,
    integrated_focus: candidate.integratedFocus,
    contribution_a: sideContribution(candidate.contributionA, bundleA),
    contribution_b: sideContribution(candidate.contributionB, bundleB),
    integration_mechanism: candidate.integrationMechanism,
    inference_steps: candidate.inferenceSteps,
    quantitative_relations: candidate.quantitativeRelations,
    assumptions: candidate.assumptions,
    limitations: candidate.limitations,
    synthesis_basis: candidate.synthesisBasis,
  };
}

// ---------------------------------------------------------------------------
// 解析与校验
// ---------------------------------------------------------------------------

const str = (v) => String(v ?? "").trim();
const strArr = (v) => (Array.isArray(v) ? v.map((x) => String(x ?? "").trim()).filter(Boolean) : []);
const enumOr = (v, allowed, dflt) => (allowed.includes(str(v)) ? str(v) : dflt);

/** Stage 2/3 解析：主题 K 点还原、显式证据逐字校验、retain 需至少一个有效主题 */
function parsePairAssessment(out, pair, bundleA, bundleB, opts = {}) {
  const parsed = extractJson(out);
  if (!parsed || typeof parsed !== "object") return { error: "Stage 2/3 输出不是合法 JSON" };
  const rawDecision = enumOr(parsed.decision, PAIR_ASSESSMENT_DECISIONS, "");
  const issues = [];
  const themes = [];
  for (const t of Array.isArray(parsed.connection_themes) ? parsed.connection_themes : []) {
    if (!t || typeof t !== "object") continue;
    const themeId = str(t.theme_id) || `bridge-${themes.length + 1}`;
    const resA = resolveLocalKpIds(t.knowledge_points_a, bundleA);
    const resB = resolveLocalKpIds(t.knowledge_points_b, bundleB);
    if (resA.invalid.length || resB.invalid.length) {
      issues.push(`主题 ${themeId} 含无法解析的知识点引用：A 侧 ${resA.invalid.join("/") || "-"} · B 侧 ${resB.invalid.join("/") || "-"}（已剔除）`);
    }
    if (!resA.valid.length || !resB.valid.length) {
      issues.push(`主题 ${themeId} 缺少有效 ${!resA.valid.length ? "A" : "B"} 侧知识点参与，整主题剔除`);
      continue;
    }
    let evidenceType = enumOr(t.evidence_type, SYNTH_EVIDENCE_LEVELS, "derived");
    const normCorpusA = normText(bundleA.evidenceCorpus);
    const normCorpusB = normText(bundleB.evidenceCorpus);
    const verifyQuotes = (arr, normCorpus) =>
      arr.filter((q) => {
        const nq = normText(q);
        return nq.length >= 10 && normCorpus.includes(nq);
      });
    const evA = strArr(t.evidence_a);
    const evB = strArr(t.evidence_b);
    const verifiedA = verifyQuotes(evA, normCorpusA);
    const verifiedB = verifyQuotes(evB, normCorpusB);
    // explicit 主题证据必须逐字出现在对应 chunk 语料中（正文 + 该块知识点/数学目标证据），否则降级 derived
    if (evidenceType === "explicit") {
      if (!verifiedA.length && !verifiedB.length) {
        evidenceType = "derived";
        issues.push(`主题 ${themeId} 声称 explicit 但证据未逐字命中，降级 derived`);
      } else {
        if (verifiedA.length !== evA.length) issues.push(`主题 ${themeId} A 侧 ${evA.length - verifiedA.length} 条证据未逐字命中`);
        if (verifiedB.length !== evB.length) issues.push(`主题 ${themeId} B 侧 ${evB.length - verifiedB.length} 条证据未逐字命中`);
      }
    }
    themes.push({
      themeId,
      bridgeType: enumOr(t.bridge_type, BRIDGE_THEME_TYPES, "other"),
      description: str(t.description),
      mechanisticBridge: str(t.mechanistic_bridge),
      localIdsA: resA.valid.map((r) => r.localId),
      localIdsB: resB.valid.map((r) => r.localId),
      nodeIdsA: resA.valid.map((r) => r.nodeId),
      nodeIdsB: resB.valid.map((r) => r.nodeId),
      sharedVariables: (Array.isArray(t.shared_variables) ? t.shared_variables : [])
        .filter((v) => v && typeof v === "object")
        .map((v) => ({
          name: str(v.name),
          meaningInA: str(v.meaning_in_a),
          meaningInB: str(v.meaning_in_b),
          relationship: str(v.relationship),
        }))
        .filter((v) => v.name),
      evidenceA: evA,
      evidenceB: evB,
      evidenceVerified: { A: verifiedA, B: verifiedB },
      evidenceType,
      integrationValue: enumOr(t.integration_value, LEVELS, "medium"),
      confidence: enumOr(t.confidence, LEVELS, "medium"),
      limitations: strArr(t.limitations),
    });
  }
  let decision = rawDecision;
  if (decision === "retain" && !themes.length) {
    decision = "uncertain";
    issues.push("模型判定 retain 但没有可追溯的有效主题，自动降级 uncertain");
  }
  if (!decision) {
    decision = themes.length ? "retain" : "uncertain";
    issues.push(`模型 decision 缺失/非法（${str(parsed.decision)}），按主题存在性回填 ${decision}`);
  }
  return {
    assessment: {
      pairId: pair.pairId,
      chunkKeyA: pair.chunkKeyA,
      chunkKeyB: pair.chunkKeyB,
      decision,
      decisionOriginal: rawDecision || null,
      connectionThemes: themes,
      reason: str(parsed.reason),
      rejectionReasons: strArr(parsed.rejection_reasons),
      issues,
    },
    issues,
  };
}

/** Stage 4 解析：主题/双侧 K 点可追溯、确定性命题去重；被剔除候选原文留档（不静默丢弃） */
function parseSynthesisCandidates(out, pair, assessment, bundleA, bundleB, opts = {}) {
  const parsed = extractJson(out);
  if (!parsed || typeof parsed !== "object") return { error: "Stage 4 输出不是合法 JSON" };
  const themesById = new Map((assessment.connectionThemes || []).map((t) => [t.themeId, t]));
  const rawCandidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  const candidates = [];
  const dropped = [];
  const issues = [];
  const seenProps = new Set();
  for (const c of rawCandidates) {
    if (!c || typeof c !== "object") continue;
    const themeIds = strArr(c.bridge_theme_ids).filter((id) => themesById.has(id));
    const droppedThemes = strArr(c.bridge_theme_ids).length - themeIds.length;
    if (droppedThemes > 0) {
      issues.push(`候选被剔除：引用了 ${droppedThemes} 个不存在的主题（${strArr(c.bridge_theme_ids).join("/")}）`);
      dropped.push({ reason: `引用了不存在的主题（${strArr(c.bridge_theme_ids).join("/")}）`, raw: c });
      continue;
    }
    if (!themeIds.length) {
      dropped.push({ reason: "未引用任何有效桥接主题", raw: c });
      continue;
    }
    const resA = resolveLocalKpIds(c.contribution_a && c.contribution_a.knowledge_point_ids, bundleA);
    const resB = resolveLocalKpIds(c.contribution_b && c.contribution_b.knowledge_point_ids, bundleB);
    if (!resA.valid.length || !resB.valid.length) {
      issues.push(`候选被剔除：双侧贡献中 ${!resA.valid.length ? "A" : "B"} 侧无可追溯知识点`);
      dropped.push({ reason: `${!resA.valid.length ? "A" : "B"} 侧贡献无可追溯知识点`, raw: c });
      continue;
    }
    const proposition = str(c.proposition);
    if (!proposition) {
      dropped.push({ reason: "命题为空", raw: c });
      continue;
    }
    const norm = normText(proposition);
    if (seenProps.has(norm)) {
      issues.push(`候选被剔除：与同 pair 内已有候选命题归一化重复`);
      dropped.push({ reason: "同 pair 内命题重复（同轮候选去重）", raw: c });
      continue;
    }
    seenProps.add(norm);
    const contributionSide = (raw, res, corpus) => {
      const normCorpus = normText(corpus);
      const ev = strArr(raw && raw.evidence);
      return {
        knowledgePointIds: res.valid.map((r) => r.localId),
        nodeIds: res.valid.map((r) => r.nodeId),
        contribution: str(raw && raw.contribution),
        evidence: ev,
        evidenceVerified: ev.filter((q) => {
          const nq = normText(q);
          return nq.length >= 10 && normCorpus.includes(nq);
        }),
      };
    };
    candidates.push({
      synthesisId: synthesisIdOf(pair.pairId, themeIds, proposition),
      pairId: pair.pairId,
      bridgeThemeIds: themeIds,
      proposition,
      knowledgeType: str(c.knowledge_type) || "mechanism",
      integratedFocus: str(c.integrated_focus),
      contributionA: contributionSide(c.contribution_a, resA, bundleA.evidenceCorpus),
      contributionB: contributionSide(c.contribution_b, resB, bundleB.evidenceCorpus),
      integrationMechanism: str(c.integration_mechanism),
      inferenceSteps: strArr(c.inference_steps),
      quantitativeRelations: strArr(c.quantitative_relations),
      assumptions: strArr(c.assumptions),
      limitations: strArr(c.limitations),
      synthesisBasis: enumOr(c.synthesis_basis, ["explicit", "derived"], "derived"),
    });
  }
  return { candidates, dropped, issues };
}

/** Stage 5 解析：枚举校验 + 硬性条件强制（judge 虚报 qualified 时按失败维度强制 reject） */
function parseSynthesisVerdicts(out, candidates) {
  const parsed = extractJson(out);
  if (!parsed || typeof parsed !== "object") return { error: "Stage 5 输出不是合法 JSON" };
  const candById = new Map(candidates.map((c) => [c.synthesisId, c]));
  const verdicts = [];
  const issues = [];
  const seen = new Set();
  for (const v of Array.isArray(parsed.synthesis_verdicts) ? parsed.synthesis_verdicts : []) {
    if (!v || typeof v !== "object") continue;
    const id = str(v.synthesis_id);
    if (!candById.has(id)) {
      issues.push(`Stage 5 返回了未知 synthesis_id：${id || "(空)"}（忽略）`);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const dims = {};
    for (const d of SYNTH_CHECK_DIMS) dims[d] = enumOr(v.dimension_results && v.dimension_results[d], ["pass", "fail", "uncertain"], "uncertain");
    let verdict = enumOr(v.verdict, SYNTH_VERDICTS, "uncertain");
    if (!verdict) {
      verdict = "uncertain";
      issues.push(`候选 ${id} verdict 非法（${str(v.verdict)}），回填 uncertain`);
    }
    // 硬性条件（指南 §7.2）：核心五项硬维度任一 fail → 强制 reject；核心三项任一 uncertain → 保守降级 uncertain
    const hardFailDims = ["scientific_correctness", "evidence_both_chunks", "genuine_integration", "scientific_value", "non_duplication"];
    const hardUncertainDims = ["scientific_correctness", "evidence_both_chunks", "genuine_integration"];
    if (verdict === "qualified" && hardFailDims.some((d) => dims[d] === "fail")) {
      verdict = "reject";
      issues.push(`候选 ${id} 被判 qualified 但硬性维度失败（${hardFailDims.filter((d) => dims[d] === "fail").join("/")}` + `），强制 reject`);
    } else if (verdict === "qualified" && hardUncertainDims.some((d) => dims[d] === "uncertain")) {
      verdict = "uncertain";
      issues.push(`候选 ${id} 被判 qualified 但硬性维度 uncertain，保守降级 uncertain`);
    }
    if (verdict === "revise" && (!strArr(v.revision_suggestions).length || !str(v.judge_reason))) {
      verdict = "reject";
      issues.push(`候选 ${id} 被判 revise 但缺少具体建议，无法修订，按 reject 处理`);
    }
    verdicts.push({
      synthesisId: id,
      verdict,
      verdictOriginal: enumOr(v.verdict, SYNTH_VERDICTS, null),
      dimensionResults: dims,
      failReasons: strArr(v.fail_reasons),
      revisionSuggestions: strArr(v.revision_suggestions),
      judgeReason: str(v.judge_reason),
      confidence: enumOr(v.confidence, LEVELS, "medium"),
    });
  }
  // judge 漏判的候选 → uncertain（如实记录，不静默通过）
  for (const c of candidates) {
    if (!seen.has(c.synthesisId)) {
      verdicts.push({
        synthesisId: c.synthesisId,
        verdict: "uncertain",
        verdictOriginal: null,
        dimensionResults: Object.fromEntries(SYNTH_CHECK_DIMS.map((d) => [d, "uncertain"])),
        failReasons: [],
        revisionSuggestions: [],
        judgeReason: "judge 未返回该候选的判定",
        confidence: "low",
      });
      issues.push(`候选 ${c.synthesisId} 未被 judge 判定，按 uncertain 保留`);
    }
  }
  return { verdicts, issues };
}

/** Stage 5 单候选修订解析（revise 轮；abandoned=true 表示模型放弃修订） */
function parseRevision(out, candidate, pair, bundleA, bundleB) {
  const parsed = extractJson(out);
  if (!parsed || typeof parsed !== "object") return { error: "修订输出不是合法 JSON" };
  if (parsed.abandoned === true) return { abandoned: true, reason: str(parsed.reason) || "模型判定建议无法在不编造事实的前提下满足" };
  const c = parsed.candidate;
  if (!c || typeof c !== "object") return { error: "修订输出缺少 candidate 字段" };
  // 贡献 K 点 id 兼容两种载荷：knowledge_point_ids（综合输出格式）/ knowledge_points（judge 回放格式）
  const idsOf = (raw) => {
    if (!raw || typeof raw !== "object") return [];
    if (Array.isArray(raw.knowledge_point_ids)) return raw.knowledge_point_ids;
    if (Array.isArray(raw.knowledge_points)) return raw.knowledge_points.map((k) => (k && typeof k === "object" ? k.id : k));
    return [];
  };
  const resA = resolveLocalKpIds(idsOf(c.contribution_a), bundleA);
  const resB = resolveLocalKpIds(idsOf(c.contribution_b), bundleB);
  const proposition = str(c.proposition);
  if (!proposition || !resA.valid.length || !resB.valid.length) return { error: "修订候选缺少命题或双侧可追溯贡献" };
  const themeIds = strArr(c.bridge_theme_ids);
  const contributionSide = (raw, res, corpus) => {
    const normCorpus = normText(corpus);
    const ev = strArr(raw && raw.evidence);
    return {
      knowledgePointIds: res.valid.map((r) => r.localId),
      nodeIds: res.valid.map((r) => r.nodeId),
      contribution: str(raw && raw.contribution),
      evidence: ev,
      evidenceVerified: ev.filter((q) => {
        const nq = normText(q);
        return nq.length >= 10 && normCorpus.includes(nq);
      }),
    };
  };
  return {
    abandoned: false,
    candidate: {
      ...candidate,
      proposition,
      bridgeThemeIds: themeIds.length ? themeIds : candidate.bridgeThemeIds,
      knowledgeType: str(c.knowledge_type) || candidate.knowledgeType,
      integratedFocus: str(c.integrated_focus) || candidate.integratedFocus,
      contributionA: contributionSide(c.contribution_a, resA, bundleA.evidenceCorpus),
      contributionB: contributionSide(c.contribution_b, resB, bundleB.evidenceCorpus),
      integrationMechanism: str(c.integration_mechanism) || candidate.integrationMechanism,
      inferenceSteps: strArr(c.inference_steps).length ? strArr(c.inference_steps) : candidate.inferenceSteps,
      quantitativeRelations: strArr(c.quantitative_relations).length ? strArr(c.quantitative_relations) : candidate.quantitativeRelations,
      assumptions: strArr(c.assumptions).length ? strArr(c.assumptions) : candidate.assumptions,
      limitations: strArr(c.limitations).length ? strArr(c.limitations) : candidate.limitations,
      synthesisBasis: enumOr(c.synthesis_basis, ["explicit", "derived"], candidate.synthesisBasis),
      revisionOf: candidate.synthesisId,
    },
  };
}

// ---------------------------------------------------------------------------
// 缓存键
// ---------------------------------------------------------------------------

function assessmentCacheKey(pair, bundleA, bundleB, opts) {
  return sha1(
    JSON.stringify({
      v: "cc-assess-v1",
      strategy: SYNTH_STRATEGY_VERSION,
      pairId: pair.pairId,
      invA: bundleA.inventoryHash,
      invB: bundleB.inventoryHash,
      prompt: md5(CROSS_CHUNK_ANALYSIS_PROMPT_EN),
      model: modelSignature(opts.model),
      mode: opts.mode,
    })
  );
}

function synthesisCacheKey(pair, assessment, bundleA, bundleB, opts) {
  return sha1(
    JSON.stringify({
      v: "cc-synth-v1",
      strategy: SYNTH_STRATEGY_VERSION,
      pairId: pair.pairId,
      invA: bundleA.inventoryHash,
      invB: bundleB.inventoryHash,
      themes: (assessment.connectionThemes || []).map((t) => [t.themeId, t.bridgeType, t.mechanisticBridge, t.nodeIdsA, t.nodeIdsB]),
      prompt: md5(CROSS_CHUNK_SYNTHESIS_PROMPT_EN),
      model: modelSignature(opts.model),
    })
  );
}

function verdictCacheKey(candidate, pair, bundleA, bundleB, opts) {
  return sha1(
    JSON.stringify({
      v: "cc-verdict-v1",
      strategy: SYNTH_STRATEGY_VERSION,
      synthesisId: candidate.synthesisId,
      proposition: candidate.proposition,
      contribA: candidate.contributionA,
      contribB: candidate.contributionB,
      mechanism: candidate.integrationMechanism,
      invA: bundleA.inventoryHash,
      invB: bundleB.inventoryHash,
      prompt: md5(CROSS_CHUNK_QUALIFICATION_PROMPT_EN),
      model: modelSignature(opts.model),
    })
  );
}

function revisionCacheKey(candidate, pair, suggestions, opts) {
  return sha1(
    JSON.stringify({
      v: "cc-revise-v1",
      strategy: SYNTH_STRATEGY_VERSION,
      synthesisId: candidate.synthesisId,
      proposition: candidate.proposition,
      suggestions,
      prompt: md5(CROSS_CHUNK_REVISION_PROMPT_EN),
      model: modelSignature(opts.model),
    })
  );
}

// ---------------------------------------------------------------------------
// 主编排
// ---------------------------------------------------------------------------

function modelFor(settings, key) {
  const m = (settings.models && (settings.models[key] || settings.models.primary)) || (settings.models && settings.models.primary);
  if (!m || !m.endpoint) throw new Error(`模型未配置：${key}（请在设置页填写接口地址）`);
  return m;
}

function budgetExceeded(settings, tokens) {
  const cap = Number(settings.crossChunk && settings.crossChunk.maxTokensBudget) || 0;
  return cap > 0 && tokens.totalTokens >= cap;
}

/**
 * 运行跨 chunk 综合知识点发现（Stage 2–5）。
 * @param {Object} p { inputs, mode, outDir, runName, stage1Path, settings, force, pairFilter,
 *                     log, onProgress, signal }
 */
async function runCrossChunkSynthesis(p) {
  const {
    inputs,
    mode,
    outDir,
    runName,
    stage1Path,
    settings,
    pairFilter = {},
    force = false,
    log = () => {},
    onProgress = () => {},
    signal,
  } = p;
  const startedAt = Date.now();
  const tokens = newTokenStats();
  const cc = settings.crossChunk || {};

  log(`跨 chunk 综合知识点发现（Stage 2–5）· 模式：${mode === "cross-document" ? "教材间" : "教材内"}`);
  onProgress({ stage: "stage1_input" });

  // ---- Stage 1 输入：保留对 + 双方完整知识包 ----
  const stage1 = loadStage1RetainedPairs(stage1Path);
  if (stage1.error) throw new Error(stage1.error);
  log(`Stage 1 保留对：${stage1.pairs.length} 对（来自 ${stage1.retainedPath}）`);
  const selectedPairs = selectStage1Pairs(stage1.pairs, pairFilter);
  if (!selectedPairs.length) throw new Error("过滤后没有待处理的 Stage 1 保留对");
  log(`本次处理：${selectedPairs.length} 对${pairFilter.pairIds || pairFilter.chunkPairs ? "（显式指定）" : ""}`);

  const data = loadChunkBundles(inputs);
  if (data.error) throw new Error(data.error);
  let missingBundle = 0;
  for (const pair of selectedPairs) {
    if (!data.bundlesByKey.has(pair.chunkKeyA) || !data.bundlesByKey.has(pair.chunkKeyB)) missingBundle++;
  }
  if (missingBundle) {
    log(`⚠ ${missingBundle} 个保留对在知识文件中找不到对应 chunk（输入与 Stage 1 不同源？这些对将被跳过）`);
  }

  const bundlesByKey = data.bundlesByKey;
  const paths = crossChunkOutputPaths(outDir);
  fs.mkdirSync(paths.base, { recursive: true });
  const cacheDir = paths.cacheDir;
  fs.mkdirSync(cacheDir, { recursive: true });
  const assessStore = synthCacheStore(cacheDir, "synthesis-assess-cache.jsonl", "cacheKey");
  const synthStore = synthCacheStore(cacheDir, "synthesis-gen-cache.jsonl", "cacheKey");
  const verdictStore = synthCacheStore(cacheDir, "synthesis-verdict-cache.jsonl", "cacheKey");
  const reviseStore = synthCacheStore(cacheDir, "synthesis-revise-cache.jsonl", "cacheKey");

  const analysisModel = modelFor(settings, cc.analysisModelKey || "primary");
  const synthesisModel = modelFor(settings, cc.synthesisModelKey || "primary");
  let judgeModel = modelFor(settings, cc.judgeModelKey || "judge");
  if (judgeModel === analysisModel || judgeModel === synthesisModel) {
    stats.judgeModelFallback = true;
    log("⚠ judge 模型与生成模型相同或未独立配置——Stage 5 将缺少独立审核视角（建议在设置中为 judge 配置不同模型）");
  }

  const modeDirective = mode === "cross-document" ? SYNTH_MODE_CROSS_DIRECTIVE_EN : SYNTH_MODE_WITHIN_DIRECTIVE_EN;

  // ---- 断点续跑：读取上一轮产物 ----
  const previous = loadPreviousCrossChunk(outDir);
  const reviewState = previous.reviewState || {};
  if (previous.assessments.length || previous.candidates.length || previous.verdicts.length) {
    log(`续跑：上一轮已有 assessment ${previous.assessments.length} · 候选 ${previous.candidates.length} · 判定 ${previous.verdicts.length}（内容寻址缓存自动复用）`);
  }

  const assessments = []; // Stage 2+3 结果
  const candidatesAll = []; // Stage 4 候选（含修订后版本）
  const verdictsAll = []; // Stage 5 判定（含修订重审）
  const rejectedReasons = []; // 全流程剔除/跳过记录
  const stats = {
    pairsInput: selectedPairs.length,
    pairsSkippedNoBundle: 0,
    pairsAssessed: 0,
    pairsAssessCacheHit: 0,
    pairsAssessFailed: 0,
    pairsRetained: 0,
    pairsRejected: 0,
    pairsUncertain: 0,
    pairsBatchedInventory: 0,
    themesFound: 0,
    pairsWithTheme: 0,
    themesByType: {},
    candidatesGenerated: 0,
    pairsWithCandidates: 0,
    pairsWithZeroCandidates: 0,
    candidatesSynthCacheHit: 0,
    verdictsQualified: 0,
    verdictsRevisedThen: 0,
    verdictsRejected: 0,
    verdictsUncertain: 0,
    verdictCacheHit: 0,
    revisionsAttempted: 0,
    revisionsCacheHit: 0,
    judgeModelFallback: false,
  };
  const perPairCoverage = []; // 每对 inventory 覆盖统计（分批时不允许静默丢弃）

  // ---- Stage 2+3：逐保留对的关系分析 + 二次筛选 ----
  onProgress({ stage: "stage2_analysis", total: selectedPairs.length, done: 0 });
  const assessmentsByPair = new Map();
  for (const [pairIdx, pair] of selectedPairs.entries()) {
    if (signal && signal.aborted) throw new Error("已停止");
    if (budgetExceeded(settings, tokens)) {
      log(`token 预算已达上限（${tokens.totalTokens}），后续保留对跳过`);
      rejectedReasons.push({ kind: "budget_exceeded", pairId: pair.pairId, reason: `token 预算 ${cc.maxTokensBudget} 已耗尽` });
      continue;
    }
    const bundleA = bundlesByKey.get(pair.chunkKeyA);
    const bundleB = bundlesByKey.get(pair.chunkKeyB);
    if (!bundleA || !bundleB) {
      stats.pairsSkippedNoBundle++;
      rejectedReasons.push({ kind: "missing_bundle", pairId: pair.pairId, reason: `知识文件中缺少 ${!bundleA ? pair.chunkKeyA : pair.chunkKeyB}` });
      continue;
    }
    // 覆盖规划（§10.3）：正常单批；超大对自动分批覆盖 + 汇总，绝不截断丢弃
    const plan = planInventoryBatches(bundleA, bundleB, cc.inventoryCharBudget || 24000);
    if (plan.coverage.batched) {
      stats.pairsBatchedInventory++;
      log(`  ${pair.pairId} inventory 超预算（${plan.coverage.fullChars} 字符），分 ${plan.coverage.batchCount} 批覆盖（${plan.coverage.splitSide} 侧切片，零丢弃）`);
    }
    perPairCoverage.push({ pairId: pair.pairId, coverage: plan.coverage });

    // 缓存命中则完全复用（含分批结果）
    const cacheKey = assessmentCacheKey(pair, bundleA, bundleB, { model: analysisModel, mode });
    const cached = assessStore.get(cacheKey);
    let assessment = null;
    if (cached && cached.assessment && !force) {
      assessment = cached.assessment;
      stats.pairsAssessCacheHit++;
    } else {
      // 逐批调用 + 批间主题聚合（去重规则：同 bridgeType + 同机制归一化文本视为同一主题）
      const batchThemes = [];
      const batchIssues = [];
      let batchDecision = null;
      let batchReason = "";
      let batchRejectionReasons = [];
      for (const batch of plan.batches) {
        if (signal && signal.aborted) throw new Error("已停止");
        const payload = analysisPairPayload(pair, bundleA, bundleB, batch.kpsA, batch.kpsB, batch.batchIndex, batch.totalBatches);
        const prompt = fillTemplate(modeDirective + "\n\n" + CROSS_CHUNK_ANALYSIS_PROMPT_EN, {
          pair_payload: jsonBlock(payload),
        });
        let out = "";
        try {
          out = await chatCompletion({ ...analysisModel, maxTokens: Math.max(8192, analysisModel.maxTokens || 8192) }, prompt, {
            timeoutMs: 600000,
            retries: Math.max(0, cc.maxRetriesPerCall ?? 2),
            signal,
            tokens,
            stage: "跨chunk关系分析",
          });
        } catch (e) {
          batchIssues.push(`批次 ${batch.batchIndex}/${batch.totalBatches} 调用失败：${e.message}`);
          continue;
        }
        const parsedOne = parsePairAssessment(out, pair, bundleA, bundleB);
        if (parsedOne.error) {
          batchIssues.push(`批次 ${batch.batchIndex}/${batch.totalBatches} 输出解析失败：${parsedOne.error}`);
          continue;
        }
        const a = parsedOne.assessment;
        batchIssues.push(...a.issues);
        batchThemes.push(...a.connectionThemes);
        if (a.decision === "reject") batchDecision = "reject";
        else if (a.decision === "retain" && batchDecision !== "reject") batchDecision = "retain";
        else if (a.decision === "uncertain" && !batchDecision) batchDecision = "uncertain";
        if (a.reason) batchReason = a.reason;
        batchRejectionReasons.push(...a.rejectionReasons);
      }
      if (!plan.coverage.batched && !batchThemes.length && batchDecision === null) {
        // 单批都没成功 → 记失败，不伪造判定
        stats.pairsAssessFailed++;
        rejectedReasons.push({ kind: "assess_failed", pairId: pair.pairId, reason: batchIssues.join("；") || "Stage 2/3 无有效输出" });
        continue;
      }
      // 分批聚合：同类型+同机制归一化文本去重；decision 按最严格信号（reject > retain > uncertain）
      const themeSeen = new Set();
      const mergedThemes = [];
      for (const t of batchThemes) {
        const sig = `${t.bridgeType}|${normText(t.mechanisticBridge)}`;
        if (themeSeen.has(sig)) continue;
        themeSeen.add(sig);
        mergedThemes.push({ ...t, themeId: `bridge-${mergedThemes.length + 1}` });
      }
      let decision = batchDecision || (mergedThemes.length ? "retain" : "uncertain");
      if (decision === "retain" && !mergedThemes.length) decision = "uncertain";
      assessment = {
        pairId: pair.pairId,
        chunkKeyA: pair.chunkKeyA,
        chunkKeyB: pair.chunkKeyB,
        decision,
        decisionOriginal: batchDecision,
        connectionThemes: mergedThemes,
        reason: batchReason,
        rejectionReasons: [...new Set(batchRejectionReasons)],
        issues: [...new Set(batchIssues)],
        inventoryCoverage: plan.coverage,
      };
      assessStore.put({ cacheKey, assessment });
    }
    assessments.push(assessment);
    assessmentsByPair.set(pair.pairId, assessment);
    stats.pairsAssessed++;
    stats.themesFound += (assessment.connectionThemes || []).length;
    if ((assessment.connectionThemes || []).length) stats.pairsWithTheme++;
    for (const t of assessment.connectionThemes || []) stats.themesByType[t.bridgeType] = (stats.themesByType[t.bridgeType] || 0) + 1;
    if (assessment.decision === "retain") stats.pairsRetained++;
    else if (assessment.decision === "reject") stats.pairsRejected++;
    else stats.pairsUncertain++;
    log(
      `  [${pairIdx + 1}/${selectedPairs.length}] ${pair.chunkA} ⇄ ${pair.chunkB} · Stage 2/3 = ${assessment.decision}` +
        ` · 主题 ${assessment.connectionThemes ? assessment.connectionThemes.length : 0}` +
        `${assessment.connectionThemes && assessment.connectionThemes.length ? "（" + assessment.connectionThemes.map((t) => t.bridgeType).join("/") + "）" : ""}`
    );
    onProgress({ stage: "stage2_analysis", total: selectedPairs.length, done: pairIdx + 1 });
  }

  // ---- Stage 4：以主题为引导生成综合知识点候选（仅 retain 对） ----
  onProgress({ stage: "stage4_synthesis", total: stats.pairsRetained, done: 0 });
  const candidatesByPair = new Map();
  let synthDone = 0;
  for (const pair of selectedPairs) {
    if (signal && signal.aborted) throw new Error("已停止");
    const assessment = assessmentsByPair.get(pair.pairId);
    if (!assessment || assessment.decision !== "retain") continue;
    if (budgetExceeded(settings, tokens)) {
      log(`token 预算已达上限，跳过 ${pair.pairId} 的综合生成`);
      rejectedReasons.push({ kind: "budget_exceeded", pairId: pair.pairId, stage: "synthesis", reason: "token 预算耗尽" });
      continue;
    }
    const bundleA = bundlesByKey.get(pair.chunkKeyA);
    const bundleB = bundlesByKey.get(pair.chunkKeyB);
    if (!bundleA || !bundleB) continue;
    const cacheKey = synthesisCacheKey(pair, assessment, bundleA, bundleB, { model: synthesisModel });
    const cached = synthStore.get(cacheKey);
    let candidates = null;
    let issues = [];
    if (cached && Array.isArray(cached.candidates) && !force) {
      candidates = cached.candidates;
      issues = cached.issues || [];
      stats.candidatesSynthCacheHit += candidates.length;
    } else {
      const pairPayload = jsonBlock({
        pair_id: pair.pairId,
        chunk_a: {
          document_id: bundleA.documentId,
          chunk_id: bundleA.chunkId,
          chapter: bundleA.chapter,
          holistic_summary: bundleA.holistic,
          chunk_overview: bundleA.chunkOverview,
        },
        chunk_b: {
          document_id: bundleB.documentId,
          chunk_id: bundleB.chunkId,
          chapter: bundleB.chapter,
          holistic_summary: bundleB.holistic,
          chunk_overview: bundleB.chunkOverview,
        },
      });
      const prompt = fillTemplate(CROSS_CHUNK_SYNTHESIS_PROMPT_EN, {
        pair_payload: pairPayload,
        bridge_payload: jsonBlock(bridgePayload(pair, assessment, bundleA, bundleB)),
      });
      let out = "";
      try {
        out = await chatCompletion({ ...synthesisModel, maxTokens: Math.max(8192, synthesisModel.maxTokens || 8192) }, prompt, {
          timeoutMs: 600000,
          retries: Math.max(0, cc.maxRetriesPerCall ?? 2),
          signal,
          tokens,
          stage: "跨chunk综合生成",
        });
      } catch (e) {
        rejectedReasons.push({ kind: "synthesis_failed", pairId: pair.pairId, reason: e.message });
        issues.push(`综合生成调用失败：${e.message}`);
        candidates = [];
      }
      if (candidates === null) {
        const parsed = parseSynthesisCandidates(out, pair, assessment, bundleA, bundleB);
        if (parsed.error) {
          candidates = [];
          issues.push(parsed.error);
        } else {
          candidates = parsed.candidates;
          issues = parsed.issues;
          for (const d of parsed.dropped || []) {
            rejectedReasons.push({
              kind: "candidate_dropped",
              pairId: pair.pairId,
              stage: "synthesis_parse",
              reason: d.reason,
              rawCandidate: d.raw,
            });
          }
        }
      }
      synthStore.put({ cacheKey, candidates, issues });
    }
    for (const c of candidates) c.revisionRound = 0;
    candidatesAll.push(...candidates);
    candidatesByPair.set(pair.pairId, candidates);
    if (candidates.length) {
      stats.pairsWithCandidates++;
      stats.candidatesGenerated += candidates.length;
    } else {
      stats.pairsWithZeroCandidates++;
    }
    if (issues.length) rejectedReasons.push({ kind: "synthesis_issues", pairId: pair.pairId, reason: issues.join("；") });
    log(`  ${pair.chunkA} ⇄ ${pair.chunkB} · Stage 4 候选 ${candidates.length}${issues.length ? `（${issues.length} 条规范化问题）` : ""}`);
    synthDone++;
    onProgress({ stage: "stage4_synthesis", total: stats.pairsRetained, done: synthDone });
  }

  // ---- Stage 5：独立 judge 审核（+ 至多 1 轮修订重审） ----
  onProgress({ stage: "stage5_qualification", total: candidatesAll.length, done: 0 });
  const verdictBySynthesisId = new Map();
  const pendingVerdictCandidates = [];
  for (const cand of candidatesAll) pendingVerdictCandidates.push(cand);

  const judgeCandidates = async (batch) => {
    const pair = selectedPairs.find((x) => x.pairId === batch[0].pairId);
    const bundleA = bundlesByKey.get(pair.chunkKeyA);
    const bundleB = bundlesByKey.get(pair.chunkKeyB);
    const payload = {
      candidates: batch.map((c) => candidatePayloadForJudge(c, pair, bundleA, bundleB)),
    };
    const prompt = fillTemplate(CROSS_CHUNK_QUALIFICATION_PROMPT_EN, {
      candidates_payload: jsonBlock(payload),
      contextText: contextTextForPair(bundleA, bundleB, settings),
    });
    const out = await chatCompletion({ ...judgeModel, maxTokens: Math.max(8192, judgeModel.maxTokens || 8192) }, prompt, {
      timeoutMs: 600000,
      retries: Math.max(0, cc.maxRetriesPerCall ?? 2),
      signal,
      tokens,
      stage: "综合知识点质量验证",
    });
    return parseSynthesisVerdicts(out, batch);
  };

  const needRevision = []; // { candidate, verdict, pair }
  let verdictDone = 0;
  while (pendingVerdictCandidates.length) {
    if (signal && signal.aborted) throw new Error("已停止");
    if (budgetExceeded(settings, tokens)) {
      log(`token 预算已达上限，剩余候选 ${pendingVerdictCandidates.length} 个不再审核`);
      for (const c of pendingVerdictCandidates) {
        verdictBySynthesisId.set(c.synthesisId, {
          synthesisId: c.synthesisId,
          verdict: "uncertain",
          verdictOriginal: null,
          dimensionResults: Object.fromEntries(SYNTH_CHECK_DIMS.map((d) => [d, "uncertain"])),
          failReasons: [],
          revisionSuggestions: [],
          judgeReason: "token 预算耗尽，未审核",
          confidence: "low",
        });
      }
      pendingVerdictCandidates.length = 0;
      break;
    }
    const batch = pendingVerdictCandidates.splice(0, 4); // 每批至多 4 个候选（不同 pair 亦可，判定独立）
    // 批内缓存命中先行
    const uncached = [];
    for (const cand of batch) {
      const pair = selectedPairs.find((x) => x.pairId === cand.pairId);
      const bundleA = bundlesByKey.get(pair.chunkKeyA);
      const bundleB = bundlesByKey.get(pair.chunkKeyB);
      const key = verdictCacheKey(cand, pair, bundleA, bundleB, { model: judgeModel });
      const cached = verdictStore.get(key);
      if (cached && cached.verdict && !force) {
        const v = { ...cached.verdict, cacheHit: true };
        verdictBySynthesisId.set(cand.synthesisId, v);
        stats.verdictCacheHit++;
        // 缓存命中的 revise 同样进入修订队列（修订本身也有缓存，重跑不重复调用）
        if (v.verdict === "revise" && (cc.maxRevisionRounds ?? 1) > 0 && (cand.revisionRound || 0) < (cc.maxRevisionRounds ?? 1)) {
          needRevision.push({ candidate: cand, verdict: v, pair: selectedPairs.find((x) => x.pairId === cand.pairId) });
        }
        verdictDone++;
        onProgress({ stage: "stage5_qualification", total: candidatesAll.length + needRevision.length, done: verdictDone });
      } else {
        uncached.push({ cand, key });
      }
    }
    if (!uncached.length) continue;
    const batchCands = uncached.map((u) => u.cand);
    try {
      const parsed = await judgeCandidates(batchCands);
      if (parsed.error) throw new Error(parsed.error);
      for (const v of parsed.verdicts) {
        const u = uncached.find((x) => x.cand.synthesisId === v.synthesisId);
        const cand = batchCands.find((c) => c.synthesisId === v.synthesisId);
        const pair = selectedPairs.find((x) => x.pairId === (cand && cand.pairId));
        if (u) verdictStore.put({ cacheKey: u.key, verdict: v });
        verdictBySynthesisId.set(v.synthesisId, v);
        if (v.verdict === "revise" && cand && (cc.maxRevisionRounds ?? 1) > 0 && (cand.revisionRound || 0) < (cc.maxRevisionRounds ?? 1)) {
          needRevision.push({ candidate: cand, verdict: v, pair });
        }
      }
      for (const issue of parsed.issues) rejectedReasons.push({ kind: "verdict_issue", pairId: batchCands[0] && batchCands[0].pairId, reason: issue });
    } catch (e) {
      for (const u of uncached) {
        verdictBySynthesisId.set(u.cand.synthesisId, {
          synthesisId: u.cand.synthesisId,
          verdict: "uncertain",
          verdictOriginal: null,
          dimensionResults: Object.fromEntries(SYNTH_CHECK_DIMS.map((d) => [d, "uncertain"])),
          failReasons: [],
          revisionSuggestions: [],
          judgeReason: `审核调用失败：${e.message}`,
          confidence: "low",
        });
        rejectedReasons.push({ kind: "verdict_failed", pairId: u.cand.pairId, synthesisId: u.cand.synthesisId, reason: e.message });
      }
    }
    verdictDone += uncached.length;
    onProgress({ stage: "stage5_qualification", total: candidatesAll.length + needRevision.length, done: verdictDone });
  }

  // ---- 修订轮（revise → 单轮修订 → 重审一次，终局） ----
  onProgress({ stage: "stage5_revision", total: needRevision.length, done: 0 });
  for (const [i, item] of needRevision.entries()) {
    if (signal && signal.aborted) throw new Error("已停止");
    const { candidate, verdict, pair } = item;
    const bundleA = bundlesByKey.get(pair.chunkKeyA);
    const bundleB = bundlesByKey.get(pair.chunkKeyB);
    stats.revisionsAttempted++;
    const suggestions = verdict.revisionSuggestions.length ? verdict.revisionSuggestions : [verdict.judgeReason];
    const revKey = revisionCacheKey(candidate, pair, suggestions, { model: synthesisModel });
    const cachedRev = reviseStore.get(revKey);
    let revised = null;
    if (cachedRev && !force) {
      revised = cachedRev.result || null;
      stats.revisionsCacheHit++;
    } else {
      const pairPayload = jsonBlock({
        pair_id: pair.pairId,
        chunk_a: { document_id: bundleA.documentId, chunk_id: bundleA.chunkId, chapter: bundleA.chapter, holistic_summary: bundleA.holistic },
        chunk_b: { document_id: bundleB.documentId, chunk_id: bundleB.chunkId, chapter: bundleB.chapter, holistic_summary: bundleB.holistic },
      });
      const revisionPayload = jsonBlock({
        synthesis_id: candidate.synthesisId,
        original_candidate: candidatePayloadForJudge(candidate, pair, bundleA, bundleB),
        judge_verdict: verdict.verdict,
        judge_reason: verdict.judgeReason,
        revision_suggestions: suggestions,
      });
      try {
        const out = await chatCompletion({ ...synthesisModel, maxTokens: Math.max(8192, synthesisModel.maxTokens || 8192) }, fillTemplate(CROSS_CHUNK_REVISION_PROMPT_EN, { pair_payload: pairPayload, revision_payload: revisionPayload }), {
          timeoutMs: 600000,
          retries: Math.max(0, cc.maxRetriesPerCall ?? 2),
          signal,
          tokens,
          stage: "综合知识点修订",
        });
        revised = parseRevision(out, candidate, pair, bundleA, bundleB);
        reviseStore.put({ cacheKey: revKey, result: revised });
      } catch (e) {
        revised = { error: `修订调用失败：${e.message}` };
      }
    }
    if (!revised || revised.error || revised.abandoned) {
      const why = revised && (revised.error || revised.reason) || "修订无有效输出";
      // 修订失败 → 按 reject 收尾（不无限循环）
      verdictBySynthesisId.set(candidate.synthesisId, {
        ...verdict,
        verdict: "reject",
        verdictOriginal: verdict.verdictOriginal || verdict.verdict,
        judgeReason: `${verdict.judgeReason}；修订未完成（${why}）`,
      });
      rejectedReasons.push({ kind: "revision_failed", pairId: pair.pairId, synthesisId: candidate.synthesisId, reason: why });
      log(`  ${candidate.synthesisId} 修订未完成 → reject（${why}）`);
      continue;
    }
    // 修订成功 → 替换候选（保留原 id 语义：revisionOf 指向原版本）→ 重审一次（终局）
    const revisedCandidate = { ...revised.candidate, revisionRound: (candidate.revisionRound || 0) + 1 };
    const idx = candidatesAll.findIndex((c) => c.synthesisId === candidate.synthesisId && (c.revisionRound || 0) === (candidate.revisionRound || 0));
    if (idx >= 0) candidatesAll[idx] = revisedCandidate;
    else candidatesAll.push(revisedCandidate);
    stats.verdictsRevisedThen++;
    // 修订重审同样走判定缓存（重跑零调用）
    const revVerdictKey = verdictCacheKey(revisedCandidate, pair, bundleA, bundleB, { model: judgeModel });
    const cachedRevVerdict = verdictStore.get(revVerdictKey);
    let finalVerdict = null;
    if (cachedRevVerdict && cachedRevVerdict.verdict && !force) {
      finalVerdict = { ...cachedRevVerdict.verdict, cacheHit: true };
      stats.verdictCacheHit++;
    } else {
      try {
        const parsed = await judgeCandidates([revisedCandidate]);
        if (parsed.error) throw new Error(parsed.error);
        finalVerdict = (parsed.verdicts || [])[0] || null;
        if (finalVerdict) verdictStore.put({ cacheKey: revVerdictKey, verdict: finalVerdict });
      } catch (e) {
        finalVerdict = null;
        rejectedReasons.push({ kind: "reverdict_failed", pairId: pair.pairId, synthesisId: revisedCandidate.synthesisId, reason: e.message });
      }
    }
    const fallbackVerdict = {
      synthesisId: revisedCandidate.synthesisId,
      verdict: "uncertain",
      verdictOriginal: null,
      dimensionResults: Object.fromEntries(SYNTH_CHECK_DIMS.map((d) => [d, "uncertain"])),
      failReasons: [],
      revisionSuggestions: [],
      judgeReason: `修订后重审失败：${(finalVerdict && finalVerdict.judgeReason) || "调用异常"}`,
      confidence: "low",
    };
    const applied = finalVerdict || fallbackVerdict;
    applied.revisionRound = revisedCandidate.revisionRound;
    applied.verdictOriginal = "revise";
    // 修订后 verdict 不再触发 revise（终局：qualified/reject/uncertain）
    verdictBySynthesisId.set(revisedCandidate.synthesisId, applied);
    log(`  ${revisedCandidate.synthesisId} 修订重审 → ${applied.verdict}（第 ${revisedCandidate.revisionRound} 轮，终局）`);
    onProgress({ stage: "stage5_revision", total: needRevision.length, done: i + 1 });
  }

  // ---- 汇总判定与统计 ----
  for (const c of candidatesAll) {
    const v = verdictBySynthesisId.get(c.synthesisId);
    if (!v) continue;
    verdictsAll.push({ ...v, synthesisId: c.synthesisId, pairId: c.pairId });
    if (v.verdict === "qualified") stats.verdictsQualified++;
    else if (v.verdict === "reject") stats.verdictsRejected++;
    else if (v.verdict === "uncertain") stats.verdictsUncertain++;
  }
  const qualified = candidatesAll.filter((c) => {
    const v = verdictBySynthesisId.get(c.synthesisId);
    return v && v.verdict === "qualified";
  });
  const durationSec = Math.round((Date.now() - startedAt) / 1000);
  log(
    `Stage 2/3：判定 ${stats.pairsAssessed} 对（retain ${stats.pairsRetained} / reject ${stats.pairsRejected} / uncertain ${stats.pairsUncertain}）· 主题 ${stats.themesFound}` +
      `；Stage 4 候选 ${stats.candidatesGenerated}；Stage 5 合格 ${stats.verdictsQualified} / 拒绝 ${stats.verdictsRejected} / 待定 ${stats.verdictsUncertain}（含修订重审 ${stats.verdictsRevisedThen}）`
  );

  const run = {
    runName,
    mode,
    outDir,
    inputs,
    pairFilter,
    stage1: { path: stage1.retainedPath, manifest: stage1.manifest, statistics: stage1.stage1Stats, totalPairs: stage1.pairs.length },
    selectedPairs,
    assessments,
    candidates: candidatesAll,
    verdicts: verdictsAll,
    qualified,
    rejectedReasons,
    stats,
    perPairCoverage,
    tokens,
    durationSec,
    reviewState,
    startedAt,
    strategyVersion: SYNTH_STRATEGY_VERSION,
    settings,
    data,
  };

  onProgress({ stage: "writing" });
  const files = writeCrossChunkOutputs(run, { force, log });
  log(`产物已写入 ${paths.base}（${files.length} 个文件）`);
  onProgress({ stage: "done" });

  return {
    runName,
    outDir: paths.base,
    mode,
    durationSec,
    counts: {
      stage1Retained: stage1.pairs.length,
      pairsProcessed: stats.pairsAssessed,
      pairsRetained: stats.pairsRetained,
      pairsRejected: stats.pairsRejected,
      pairsUncertain: stats.pairsUncertain,
      themes: stats.themesFound,
      candidates: candidatesAll.length,
      qualified: qualified.length,
      rejected: stats.verdictsRejected,
      uncertain: stats.verdictsUncertain,
      revisedThen: stats.verdictsRevisedThen,
    },
    tokens: { calls: tokens.calls, totalTokens: tokens.totalTokens, byStage: tokens.byStage },
    files,
  };
}

module.exports = {
  runCrossChunkSynthesis,
  SYNTH_STRATEGY_VERSION,
  // 纯函数（selftest 用）
  parsePairAssessment,
  parseSynthesisCandidates,
  parseSynthesisVerdicts,
  parseRevision,
  synthesisIdOf,
  assessmentCacheKey,
  synthesisCacheKey,
  verdictCacheKey,
  revisionCacheKey,
  analysisPairPayload,
  bridgePayload,
  candidatePayloadForJudge,
};
