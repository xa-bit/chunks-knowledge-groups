"use strict";

/**
 * 知识关系图：知识点 = 节点，验证关系 = 边，多知识组 = 图子结构（§9.1）。
 *
 * 边的来源与等级（严格分层，不混淆）：
 * - source_explicit：上游知识提取给出的块内显式关系（导入，天然已验证）
 * - explicit / derived：本项目 LLM 成对验证的已确认关系
 * - hypothesis：待验证假设，独立保存，默认不进入验证关系图
 */

const { relationIdOf } = require("./kgutil");

/**
 * 构建验证关系图。
 * @param {Object} p
 * @param {Array}  p.explicitRelations 上游显式关系（knowledge-input 导出）
 * @param {Array}  p.verdicts          成对验证结论（validate-pairs）
 * @param {Map}    p.nodesById         全量节点索引
 * @param {boolean} p.includeHypothesis 是否把 hypothesis 边并入主图（默认 false，保持独立）
 * @returns {edges, hypothesisEdges, adjacency, degree, nodesInvolved}
 */
function buildRelationGraph({ explicitRelations = [], verdicts = [], nodesById, includeHypothesis = false } = {}) {
  const edges = [];
  const hypothesisEdges = [];
  const seenPair = new Set(); // 同一 pair 只保留一条边：source_explicit > explicit > derived

  const addEdge = (e) => {
    if (seenPair.has(e.pairKey)) return false;
    seenPair.add(e.pairKey);
    return true;
  };

  for (const r of explicitRelations) {
    if (!nodesById.has(r.nodeA) || !nodesById.has(r.nodeB)) continue;
    if (!addEdge(r)) continue;
    edges.push({
      relationId: r.relationId,
      pairKey: r.pairKey,
      nodeA: r.nodeA,
      nodeB: r.nodeB,
      relationType: r.relationType, // 上游 12 枚举
      direction: r.direction,
      relationship: r.relationship,
      mechanisticBridge: "",
      provenance: "source_explicit",
      confidence: "high",
      scopeLevel: 1,
      relationScope: "same_chunk",
      evidence: r.evidence || [],
    });
  }

  for (const v of verdicts) {
    if (v.decision === "rejected") continue;
    const isHypothesis = v.decision === "hypothesis";
    if (isHypothesis && !includeHypothesis) {
      if (!seenPair.has(v.pairKey)) {
        seenPair.add(v.pairKey);
        hypothesisEdges.push(edgeFromVerdict(v));
      }
      continue;
    }
    if (v.decision !== "explicit" && v.decision !== "derived" && !isHypothesis) continue;
    // 显式关系优先级高于模型边：source_explicit 已占用 pairKey 时跳过
    if (!addEdge(v)) continue;
    edges.push(edgeFromVerdict(v));
  }

  const adjacency = new Map();
  const degree = new Map();
  for (const e of edges) {
    for (const [self, other] of [
      [e.nodeA, e.nodeB],
      [e.nodeB, e.nodeA],
    ]) {
      if (!adjacency.has(self)) adjacency.set(self, []);
      adjacency.get(self).push({ edge: e, other });
      degree.set(self, (degree.get(self) || 0) + 1);
    }
  }
  const nodesInvolved = new Set();
  for (const e of edges) {
    nodesInvolved.add(e.nodeA);
    nodesInvolved.add(e.nodeB);
  }
  return { edges, hypothesisEdges, adjacency, degree, nodesInvolved };
}

function edgeFromVerdict(v) {
  return {
    relationId: v.relationId || relationIdOf(v.pairKey),
    pairKey: v.pairKey,
    nodeA: v.nodeA,
    nodeB: v.nodeB,
    relationType: v.relationType,
    direction: v.direction,
    relationship: v.relationship,
    mechanisticBridge: v.mechanisticBridge || "",
    provenance: v.decision === "explicit" ? "explicit" : v.decision === "hypothesis" ? "hypothesis" : "derived",
    confidence: v.confidence,
    scopeLevel: v.scopeLevel,
    relationScope: v.relationScope,
    evidence: [...(v.evidenceA || []), ...(v.evidenceB || [])],
    candidateId: v.candidateId,
  };
}

module.exports = { buildRelationGraph };
