"use strict";

/**
 * 提示词预览（零 LLM）：用真实输入构造示例 payload，按运行时完全相同的
 * fillTemplate + 提示词常量实例化全部提示词，保证"预览内容 = 真实模型输入"
 * （与执行共用同一 builder，selftest 守护）。
 */

const fs = require("fs");
const { listPromptLibrary } = require("./promptlibrary");
const {
  fillTemplate,
  jsonBlock,
  PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN,
  PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN,
  MULTI_GROUP_INTEGRATION_PROMPT_EN,
  MULTI_GROUP_REVIEW_PROMPT_EN,
  MODE_WITHIN_DIRECTIVE_EN,
  MODE_CROSS_DIRECTIVE_EN,
  SYNTH_MODE_WITHIN_DIRECTIVE_EN,
  SYNTH_MODE_CROSS_DIRECTIVE_EN,
  CROSS_CHUNK_ANALYSIS_PROMPT_EN,
  CROSS_CHUNK_SYNTHESIS_PROMPT_EN,
  CROSS_CHUNK_QUALIFICATION_PROMPT_EN,
  CROSS_CHUNK_REVISION_PROMPT_EN,
  CHUNK_PAIR_RETENTION_PROMPT_EN,
} = require("./prompts");
const { loadKnowledgeFile } = require("./knowledge-input");
const { pairKeyOf, candidateIdOf, relationIdOf } = require("./kgutil");
const { pairCandidatesPayload, buildContextText, reviewPayload } = require("./validate-pairs");
const { loadChunkBundles, serializeChunkSide, selectStage1Pairs, loadStage1RetainedPairs } = require("./chunk-bundle");
const { clip } = require("./util");
const { synthesisIdOf } = require("./cross-chunk-pipeline");

const INLINE_CAP = 160000;

/** 从输入文件取前 limit 个节点（不调用 LLM） */
function sampleNodes(inputs, limit = 8) {
  const nodes = [];
  for (const input of inputs) {
    try {
      const doc = loadKnowledgeFile(input.inputPath, { stemHint: input.stem });
      nodes.push(...doc.nodes.slice(0, Math.max(2, Math.ceil(limit / inputs.length))));
    } catch {
      /* 预览失败不阻塞 */
    }
    if (nodes.length >= limit) break;
  }
  return nodes.slice(0, limit);
}

function buildSamplePairs(nodes, mode) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const pairs = [];
  for (let i = 0; i + 1 < nodes.length; i += 2) {
    const a = nodes[i];
    const b = nodes[i + 1];
    const pk = pairKeyOf(a.nodeId, b.nodeId);
    pairs.push({
      candidateId: candidateIdOf(pk),
      pairKey: pk,
      nodeA: a.nodeId,
      nodeB: b.nodeId,
      scope: mode === "cross-document" && a.documentId !== b.documentId ? "cross_document" : "within_document",
      scopeLevel: mode === "cross-document" && a.documentId !== b.documentId ? 3 : a.chunkId === b.chunkId ? 1 : 2,
      relationScope: a.chunkId === b.chunkId ? "same_chunk" : "cross_chunk",
      samplingChannel: i % 3 === 0 ? "uniform_random" : i % 3 === 1 ? "anchor_guided" : "diversity",
      samplingStratum: "within_document",
      anchorShared: [],
      batchIndex: 1,
      similarityBand: "medium",
    });
  }
  return { pairs, byId };
}

/**
 * 构造跨 chunk 综合发现（Stage 2–5）的示例载荷：取真实输入里前两个有知识点的 chunk
 * 组成一个示例 chunk 对（不要求真的通过阶段 A——仅作提示词实例化样例）。
 */
function buildSampleCrossChunk(inputs, mode) {
  const data = loadChunkBundles(inputs.map((i) => ({ inputPath: i.inputPath, stem: i.stem, chunksPath: "" })));
  if (data.error || !data.bundlesByKey.size) return null;
  const bundles = [...data.bundlesByKey.values()].sort((a, b) => String(a.documentId).localeCompare(String(b.documentId)) || a.chunkIndex - b.chunkIndex);
  let bundleA = null;
  let bundleB = null;
  if (mode === "cross-document") {
    const docs = [...new Set(bundles.map((b) => b.documentId))];
    bundleA = bundles.find((b) => b.documentId === docs[0]);
    bundleB = bundles.find((b) => b.documentId === docs[1]) || bundles.find((b) => b.documentId !== docs[0]);
  } else {
    bundleA = bundles[0];
    bundleB = bundles[1] || bundles[0];
  }
  if (!bundleA || !bundleB) return null;
  const pair = {
    pairId: "PREVIEW-PAIR-1",
    pairKey: `${bundleA.chunkKey}::${bundleB.chunkKey}`,
    documentA: bundleA.documentId,
    documentB: bundleB.documentId,
    chunkA: bundleA.chunkId,
    chunkB: bundleB.chunkId,
    chunkKeyA: bundleA.chunkKey,
    chunkKeyB: bundleB.chunkKey,
    chapterA: bundleA.chapter,
    chapterB: bundleB.chapter,
    similarity: null,
    connectionBasis: [],
    stage1Reason: "(预览样例：假设该 chunk 对通过了阶段 A 初筛)",
    stage1Confidence: "",
  };
  return { pair, bundleA, bundleB };
}

/**
 * 构造全部提示词的实例化预览 markdown。
 * @param {Object} p {inputs, mode, settings, stage1Path?}
 */
function buildPromptPreview({ inputs, mode, settings, stage1Path }) {
  const nodes = sampleNodes(inputs, 8);
  if (!nodes.length) return { error: "无法从输入读取知识点（文件为空或格式不符）", markdown: "" };
  const { pairs, byId } = buildSamplePairs(nodes, mode);
  const emptyContext = new Map();
  const lib = listPromptLibrary(settings);
  const libOf = (key) => lib.find((p) => p.key === key) || { title: key, status: "-" };
  const sections = [];
  const crossChunk = buildSampleCrossChunk(inputs, mode);

  // 0) 阶段 A chunk 配对（有输入即可示例）
  sections.push(
    `## 0. ${libOf("CHUNK_PAIR_RETENTION_PROMPT_EN").title}（${libOf("CHUNK_PAIR_RETENTION_PROMPT_EN").status}）\n\n\`\`\`\n${fillTemplate(CHUNK_PAIR_RETENTION_PROMPT_EN, {
      candidate_pairs: jsonBlock(
        pairs.slice(0, 2).map((c, i) => ({
          pair_id: `CP-PREVIEW-${i + 1}`,
          summary_a: clip(byId.get(c.nodeA).proposition, 200),
          summary_b: clip(byId.get(c.nodeB).proposition, 200),
        }))
      ),
    })}\n\`\`\``
  );

  if (crossChunk) {
    const { pair, bundleA, bundleB } = crossChunk;
    const synthModeDirective = mode === "cross-document" ? SYNTH_MODE_CROSS_DIRECTIVE_EN : SYNTH_MODE_WITHIN_DIRECTIVE_EN;
    // Stage 2+3
    const analysisPayload = {
      pair_id: pair.pairId,
      mode: bundleA.documentId === bundleB.documentId ? "within_document" : "cross_document",
      stage1_screening: { similarity: null, connection_basis: ["complementary_focus"], reason: "(预览样例)", note: "coarse summary-level screening decision; verify it against the full inventories below, do not assume it is correct" },
      chunk_a: serializeChunkSide(bundleA),
      chunk_b: serializeChunkSide(bundleB),
      inventory_coverage: null,
    };
    sections.push(`## 1. ${libOf("CROSS_CHUNK_ANALYSIS_PROMPT_EN").title}（${libOf("CROSS_CHUNK_ANALYSIS_PROMPT_EN").status}）\n\n> 运行时该提示词由 \`mode_directive + 模板\` 拼接而成，下方预览已含模式指令。\n\n\`\`\`\n${fillTemplate(synthModeDirective + "\n\n" + CROSS_CHUNK_ANALYSIS_PROMPT_EN, { pair_payload: jsonBlock(analysisPayload) })}\n\`\`\``);

    // Stage 4（示例桥接主题 + 双方命题）
    const kpA = bundleA.knowledgePoints[0];
    const kpB = bundleB.knowledgePoints[0];
    const sampleThemes = kpA && kpB
      ? [
          {
            theme_id: "bridge-01",
            bridge_type: "shared_process",
            description: "(预览样例主题)",
            mechanistic_bridge: "(预览样例机制)",
            evidence_type: "derived",
            integration_value: "medium",
            confidence: "medium",
            limitations: [],
            shared_variables: [],
            knowledge_points_a: [{ id: kpA.knowledgeId, proposition: clip(kpA.proposition, 200) }],
            knowledge_points_b: [{ id: kpB.knowledgeId, proposition: clip(kpB.proposition, 200) }],
          },
        ]
      : [];
    const pairMetaPayload = {
      pair_id: pair.pairId,
      chunk_a: { document_id: bundleA.documentId, chunk_id: bundleA.chunkId, chapter: bundleA.chapter, holistic_summary: bundleA.holistic, chunk_overview: bundleA.chunkOverview },
      chunk_b: { document_id: bundleB.documentId, chunk_id: bundleB.chunkId, chapter: bundleB.chapter, holistic_summary: bundleB.holistic, chunk_overview: bundleB.chunkOverview },
    };
    sections.push(`## 2. ${libOf("CROSS_CHUNK_SYNTHESIS_PROMPT_EN").title}（${libOf("CROSS_CHUNK_SYNTHESIS_PROMPT_EN").status}）\n\n\`\`\`\n${fillTemplate(CROSS_CHUNK_SYNTHESIS_PROMPT_EN, { pair_payload: jsonBlock(pairMetaPayload), bridge_payload: jsonBlock({ pair_id: pair.pairId, themes: sampleThemes }) })}\n\`\`\``);

    // Stage 5（示例候选）
    const sampleCandidate = {
      synthesisId: synthesisIdOf(pair.pairId, ["bridge-01"], "(预览样例综合命题：…整合双方知识才能成立的命题)"),
      pairId: pair.pairId,
      bridgeThemeIds: ["bridge-01"],
      proposition: "(预览样例) The integrated scientific knowledge point that genuinely combines both chunks.",
      knowledgeType: "mechanism",
      integratedFocus: "(样例焦点)",
      contributionA: { knowledgePointIds: kpA ? [kpA.knowledgeId] : [], nodeIds: kpA ? [kpA.nodeId] : [], contribution: "(样例 A 侧贡献)", evidence: [] },
      contributionB: { knowledgePointIds: kpB ? [kpB.knowledgeId] : [], nodeIds: kpB ? [kpB.nodeId] : [], contribution: "(样例 B 侧贡献)", evidence: [] },
      integrationMechanism: "(样例整合机制)",
      inferenceSteps: ["(样例推理步)"],
      quantitativeRelations: [],
      assumptions: [],
      limitations: [],
      synthesisBasis: "derived",
    };
    const candJudgePayload = (c) => ({
      candidates: [
        {
          synthesis_id: c.synthesisId,
          chunk_pair: pairMetaPayload,
          bridge_theme_ids: c.bridgeThemeIds,
          proposition: c.proposition,
          knowledge_type: c.knowledgeType,
          integrated_focus: c.integratedFocus,
          contribution_a: {
            knowledge_points: (c.contributionA.nodeIds || []).map((id) => {
              const n = bundleA.knowledgePoints.find((k) => k.nodeId === id);
              return { id: n ? n.knowledgeId : "?", proposition: n ? clip(n.proposition, 200) : "(missing)", source_evidence: n ? (n.sourceEvidence || []) : [] };
            }),
            contribution: c.contributionA.contribution,
            evidence: c.contributionA.evidence,
          },
          contribution_b: {
            knowledge_points: (c.contributionB.nodeIds || []).map((id) => {
              const n = bundleB.knowledgePoints.find((k) => k.nodeId === id);
              return { id: n ? n.knowledgeId : "?", proposition: n ? clip(n.proposition, 200) : "(missing)", source_evidence: n ? (n.sourceEvidence || []) : [] };
            }),
            contribution: c.contributionB.contribution,
            evidence: c.contributionB.evidence,
          },
          integration_mechanism: c.integrationMechanism,
          inference_steps: c.inferenceSteps,
          quantitative_relations: c.quantitativeRelations,
          assumptions: c.assumptions,
          limitations: c.limitations,
          synthesis_basis: c.synthesisBasis,
        },
      ],
    });
    sections.push(`## 3. ${libOf("CROSS_CHUNK_QUALIFICATION_PROMPT_EN").title}（${libOf("CROSS_CHUNK_QUALIFICATION_PROMPT_EN").status}）\n\n\`\`\`\n${fillTemplate(CROSS_CHUNK_QUALIFICATION_PROMPT_EN, { candidates_payload: jsonBlock(candJudgePayload(sampleCandidate)), contextText: "(预览示例：chunk context not available)" })}\n\`\`\``);

    // Stage 5 修订
    sections.push(`## 4. ${libOf("CROSS_CHUNK_REVISION_PROMPT_EN").title}（${libOf("CROSS_CHUNK_REVISION_PROMPT_EN").status}）\n\n\`\`\`\n${fillTemplate(CROSS_CHUNK_REVISION_PROMPT_EN, {
      pair_payload: jsonBlock(pairMetaPayload),
      revision_payload: jsonBlock({ synthesis_id: sampleCandidate.synthesisId, original_candidate: candJudgePayload(sampleCandidate).candidates[0], judge_verdict: "revise", judge_reason: "(样例) conditions/scope unstated", revision_suggestions: ["(样例) 明确适用尺度与条件"] }),
    })}\n\`\`\``);
  }

  // 旧模式提示词（兼容）
  const modeDirective = mode === "cross-document" ? MODE_CROSS_DIRECTIVE_EN : MODE_WITHIN_DIRECTIVE_EN;
  sections.push(`## 5. ${libOf("PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN").title}（${libOf("PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN").status}）\n\n\`\`\`\n${fillTemplate(modeDirective + PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN, { mode_directive: "", pair_candidates: jsonBlock(pairCandidatesPayload(pairs.slice(0, 2), byId)), contextText: buildContextText(pairs.slice(0, 2), byId, emptyContext, settings) })}\n\`\`\``);

  const sampleVerdicts = pairs.slice(0, 2).map((c) => ({
    relationId: relationIdOf(c.pairKey),
    candidateId: c.candidateId,
    pairKey: c.pairKey,
    nodeA: c.nodeA,
    nodeB: c.nodeB,
    decision: "derived",
    relationType: "material_transfer",
    direction: "A_TO_B",
    relationship: "(示例) A 的输出构成 B 的输入。",
    mechanisticBridge: "(示例) 共享的物质输运过程。",
    evidenceA: [],
    evidenceB: [],
    bridgeEvidenceType: "derived_chain",
    integrationValue: "medium",
    confidence: "medium",
    limitations: [],
    uncertainties: [],
    reason: "(示例)",
    sourceEvidence: [],
  }));
  sections.push(`## 6. ${libOf("PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN").title}（${libOf("PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN").status}）\n\n\`\`\`\n${fillTemplate(PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN, { relations: jsonBlock(sampleVerdicts.map((v) => reviewPayload(v, byId))), contextText: "(预览示例：chunk context not available)" })}\n\`\`\``);

  const { discoverGroupCandidates } = require("./groups");
  const { buildRelationGraph } = require("./graph");
  const graph = buildRelationGraph({
    explicitRelations: [],
    verdicts: sampleVerdicts.map((v) => ({ ...v, scopeLevel: 1, relationScope: "same_chunk" })),
    nodesById: byId,
    includeHypothesis: false,
  });
  const groupCands = discoverGroupCandidates(graph, { minGroupSize: 3, maxGroupSize: 5, maxGroupCandidates: 2, maxGroupsPerHub: 12 });
  const { groupPayload } = require("./validate-groups");
  const edgeById = new Map(graph.edges.map((e) => [e.relationId, e]));
  sections.push(`## 7. ${libOf("MULTI_GROUP_INTEGRATION_PROMPT_EN").title}（${libOf("MULTI_GROUP_INTEGRATION_PROMPT_EN").status}）\n\n${groupCands.length ? `\`\`\`\n${fillTemplate(MULTI_GROUP_INTEGRATION_PROMPT_EN, { candidate_groups: jsonBlock(groupCands.slice(0, 1).map((c) => groupPayload(c, byId, edgeById))), contextText: "(预览示例：chunk context not available)" })}\n\`\`\`` : "（示例节点不足以构成 3 节点组，预览时请使用更多知识点的输入）"}`);

  const sampleGroupRecord = groupCands.length
    ? {
        groupId: groupCands[0].groupId,
        groupStructure: "mechanistic_chain",
        groupTitle: "(示例组标题)",
        integratedExplanation: "(示例整体解释)",
        centralMechanism: "(示例中心机制)",
        nodeIds: groupCands[0].nodeIds,
        relationIds: groupCands[0].relationIds,
        nodeRoles: groupCands[0].nodeIds.map((id) => ({ nodeId: id, role: "mediator", contribution: "(示例)" })),
        integrationNecessity: "(示例整合必要性)",
        evidence: [],
      }
    : null;
  sections.push(`## 8. ${libOf("MULTI_GROUP_REVIEW_PROMPT_EN").title}（${libOf("MULTI_GROUP_REVIEW_PROMPT_EN").status}）\n\n${sampleGroupRecord ? `\`\`\`\n${fillTemplate(MULTI_GROUP_REVIEW_PROMPT_EN, { groups: jsonBlock([groupReviewPreviewPayload(sampleGroupRecord, byId)]), contextText: "(预览示例：chunk context not available)" })}\n\`\`\`` : "（无示例组）"}`);

  // Stage 1 保留对样例（提供了 stage1Path 时）
  if (stage1Path) {
    try {
      const stage1 = loadStage1RetainedPairs(stage1Path);
      if (!stage1.error && stage1.pairs.length) {
        const sel = selectStage1Pairs(stage1.pairs, { limit: 2 });
        sections.push(`## 附：Stage 1 保留对样例（${stage1.pairs.length} 对中前 ${sel.length}，供跨 chunk 综合发现消费）\n\n\`\`\`\n${jsonBlock(sel.map((p) => ({ pairId: p.pairId, chunkA: p.chunkA, chunkB: p.chunkB, similarity: p.similarity, connectionBasis: p.connectionBasis, reason: clip(p.stage1Reason, 160) })))}\n\`\`\``);
      }
    } catch { /* 可选段失败不阻塞 */ }
  }

  const markdown = [
    "# 提示词预览（零 LLM 实例化）",
    "",
    `模式：${mode === "cross-document" ? "教材间" : "教材内"} · 示例节点 ${nodes.length} 个（来自输入前几块）`,
    "",
    "预览与实际执行共用同一个 builder（fillTemplate + 提示词常量），内容即真实模型输入。",
    "",
    ...sections,
  ].join("\n\n");

  return { markdown: markdown.length > INLINE_CAP ? clip(markdown, INLINE_CAP) : markdown, sampleNodes: nodes.length, pairs: pairs.length };
}

function groupReviewPreviewPayload(record, byId) {
  return {
    group_id: record.groupId,
    group_structure: record.groupStructure,
    group_title: record.groupTitle,
    integrated_explanation: record.integratedExplanation,
    central_mechanism: record.centralMechanism,
    members: record.nodeIds.map((id) => {
      const n = byId.get(id);
      return { node_id: id, proposition: n ? clip(n.proposition, 260) : "(missing)" };
    }),
    relation_ids: record.relationIds,
    node_roles: record.nodeRoles,
    integration_necessity: record.integrationNecessity,
    evidence: record.evidence,
  };
}

/** 预览落盘（浏览区可回看；零 LLM） */
function writePreviewFile(outDir, markdown) {
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const file = `${outDir}/prompts-preview.md`;
    fs.writeFileSync(file, markdown, "utf8");
    return file;
  } catch {
    return "";
  }
}

module.exports = { buildPromptPreview, writePreviewFile };
