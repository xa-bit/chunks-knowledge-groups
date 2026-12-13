"use strict";

/**
 * 提示词预览（零 LLM）：用真实输入的前几个知识点构造示例 payload，
 * 按运行时完全相同的 fillTemplate + 提示词常量实例化 4 条提示词，
 * 保证"预览内容 = 真实模型输入"（与执行共用同一 builder，selftest 守护）。
 */

const fs = require("fs");
const { listPromptLibrary } = require("./promptlibrary");
const { fillTemplate, jsonBlock, PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN, PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN, MULTI_GROUP_INTEGRATION_PROMPT_EN, MULTI_GROUP_REVIEW_PROMPT_EN, MODE_WITHIN_DIRECTIVE_EN, MODE_CROSS_DIRECTIVE_EN } = require("./prompts");
const { loadKnowledgeFile } = require("./knowledge-input");
const { pairKeyOf, candidateIdOf, relationIdOf } = require("./kgutil");
const { pairCandidatesPayload, buildContextText, reviewPayload } = require("./validate-pairs");
const { clip } = require("./util");

const INLINE_CAP = 120000;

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
 * 构造 5 条提示词的实例化预览 markdown。
 * @param {Object} p {inputs, mode, settings}
 */
function buildPromptPreview({ inputs, mode, settings }) {
  const nodes = sampleNodes(inputs, 8);
  if (!nodes.length) return { error: "无法从输入读取知识点（文件为空或格式不符）", markdown: "" };
  const { pairs, byId } = buildSamplePairs(nodes, mode);
  const chunksContext = new Map();
  for (const n of nodes) chunksContext.set(`${n.documentId}::${n.chunkIndex}`, { content: `[预览示例] ${clip(n.proposition, 600)}` });
  const emptyContext = new Map();

  const sections = [];
  const lib = listPromptLibrary(settings);

  // 1) 成对关系验证
  const modeDirective = mode === "cross-document" ? MODE_CROSS_DIRECTIVE_EN : MODE_WITHIN_DIRECTIVE_EN;
  sections.push(`## 1. ${lib[0].title}（${lib[0].status}）\n\n> 运行时该提示词由 \`mode_directive + 模板\` 拼接而成，下方预览已含模式指令。\n\n\`\`\`\n${fillTemplate(modeDirective + PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN, { mode_directive: "", pair_candidates: jsonBlock(pairCandidatesPayload(pairs.slice(0, 2), byId)), contextText: buildContextText(pairs.slice(0, 2), byId, emptyContext, settings) })}\n\`\`\``);

  // 2) 关系复核（示例 verdict）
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
  sections.push(`## 2. ${lib[1].title}（${lib[1].status}）\n\n\`\`\`\n${fillTemplate(PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN, { relations: jsonBlock(sampleVerdicts.map((v) => reviewPayload(v, byId))), contextText: "(预览示例：chunk context not available)" })}\n\`\`\``);

  // 4) 组整合验证（示例组：取前 3 个节点 + 两条示例边）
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
  sections.push(`## 3. ${lib[2].title}（${lib[2].status}）\n\n${groupCands.length ? `\`\`\`\n${fillTemplate(MULTI_GROUP_INTEGRATION_PROMPT_EN, { candidate_groups: jsonBlock(groupCands.slice(0, 1).map((c) => groupPayload(c, byId, edgeById))), contextText: "(预览示例：chunk context not available)" })}\n\`\`\`` : "（示例节点不足以构成 3 节点组，预览时请使用更多知识点的输入）"}`);

  // 5) 组复核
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
  sections.push(`## 4. ${lib[3].title}（${lib[3].status}）\n\n${sampleGroupRecord ? `\`\`\`\n${fillTemplate(MULTI_GROUP_REVIEW_PROMPT_EN, { groups: jsonBlock([groupReviewPreviewPayload(sampleGroupRecord, byId)]), contextText: "(预览示例：chunk context not available)" })}\n\`\`\`` : "（无示例组）"}`);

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
