"use strict";

/**
 * 多知识组候选发现（§9.2/§9.3）。
 * 迁移自 chunks-q-factual Step 5 generateMultiGroupCandidates（complexity.js:259-293），
 * 扩展：反馈环检测、共同机制/多过程耦合提示、子图签名去重、每枢纽组数上限、
 * 组间重合度控制。只从验证边构建，绝不穷举全组合。
 */

const { groupIdOf } = require("./kgutil");

/**
 * @param {Object} graph buildRelationGraph 输出
 * @param {Object} opt {minGroupSize=3, maxGroupSize=5, maxGroupCandidates=60, maxGroupsPerHub=12}
 * @returns 候选组数组 [{groupId, nodeIds, relationIds, edges, graphPattern, mechanismHint, candidateReason, documentIds, scopeLevel}]
 */
function discoverGroupCandidates(graph, opt = {}) {
  const minSize = Math.max(3, Math.min(6, Number(opt.minGroupSize) || 3));
  const maxSize = Math.max(minSize, Math.min(6, Number(opt.maxGroupSize) || 5));
  const cap = Math.max(1, Number(opt.maxGroupCandidates) || 60);
  const perHubCap = Math.max(1, Number(opt.maxGroupsPerHub) || 12);

  const byId = new Map(); // groupId → candidate（子图签名去重：同节点集只保留一条）
  const explorations = { count: 0 };
  const limit = cap * 200;

  const nodeIdsOf = (edges) => {
    const s = new Set();
    for (const e of edges) {
      s.add(e.nodeA);
      s.add(e.nodeB);
    }
    return [...s].sort();
  };

  const add = (edges, pattern, reason) => {
    if (explorations.count++ > limit) return;
    const nodeIds = nodeIdsOf(edges);
    if (nodeIds.length < minSize || nodeIds.length > maxSize) return;
    const gid = groupIdOf(nodeIds);
    if (byId.has(gid)) return;
    // 机制提示：边类型一致 → 共同机制；≥2 类型 → 多过程耦合
    const types = [...new Set(edges.map((e) => e.relationType).filter(Boolean))];
    const mechanismHint = types.length >= 2 ? "coupled_processes" : types.length === 1 ? "common_mechanism" : "";
    const docIds = [...new Set(edges.flatMap((e) => [e.nodeA.split("::")[0], e.nodeB.split("::")[0]]))].sort();
    byId.set(gid, {
      groupId: gid,
      nodeIds,
      relationIds: edges.map((e) => e.relationId),
      edges,
      graphPattern: pattern,
      mechanismHint,
      candidateReason: reason,
      documentIds: docIds,
      scopeLevel: docIds.length >= 2 ? 3 : Math.max(...edges.map((e) => e.scopeLevel || 1)),
    });
  };

  const adjacency = graph.adjacency;

  // 1) 连通路径（多步机制链/因果链）
  const dfs = (path, edgesOnPath) => {
    if (explorations.count > limit) return;
    if (path.length >= minSize) add(edgesOnPath, "directed_path", "Connected multi-step relationship path.");
    if (path.length >= maxSize) return;
    const last = path[path.length - 1];
    for (const n of adjacency.get(last) || []) {
      if (path.includes(n.other)) continue;
      // 已用过的边不重复（不同边子集但同节点集会被签名去重）
      if (edgesOnPath.some((e) => e.relationId === n.edge.relationId)) continue;
      dfs([...path, n.other], [...edgesOnPath, n.edge]);
    }
  };
  for (const id of [...adjacency.keys()].sort()) dfs([id], []);

  // 2) 汇聚 / 发散星形（含共同机制/多过程耦合提示）
  for (const id of [...adjacency.keys()].sort()) {
    const neighbors = adjacency.get(id) || [];
    if (neighbors.length < 2) continue;
    const combos = neighbors.slice(0, maxSize - 1);
    add(combos.map((n) => n.edge), neighbors.length >= 2 && combos.length >= 2 ? "convergent_or_divergent" : "convergent_or_divergent", "One validated node connected to multiple relationship partners.");
  }

  // 3) 反馈环（边闭合成圈，长度 ≥3）
  const findCycles = (start) => {
    const dfsCycle = (path, edgesOnPath) => {
      if (explorations.count > limit) return;
      const last = path[path.length - 1];
      for (const n of adjacency.get(last) || []) {
        if (n.other === start && path.length >= minSize) {
          add(edgesOnPath, "feedback_loop", "Validated relations close a feedback cycle.");
          continue;
        }
        if (path.includes(n.other)) continue;
        if (path.length >= maxSize) continue;
        if (edgesOnPath.some((e) => e.relationId === n.edge.relationId)) continue;
        dfsCycle([...path, n.other], [...edgesOnPath, n.edge]);
      }
    };
    dfsCycle([start], []);
  };
  for (const id of [...adjacency.keys()].sort()) findCycles(id);

  // ---- 候选约束（§9.3）：每枢纽上限 + 组间重合度 + 总量上限 ----
  const all = [...byId.values()].sort((a, b) => a.nodeIds.length - b.nodeIds.length || a.groupId.localeCompare(b.groupId));
  const hubCount = new Map();
  const kept = [];
  for (const cand of all) {
    if (kept.length >= cap) break;
    // 每枢纽组数上限：防单个高连接度节点产生过多相似组合
    if (cand.nodeIds.some((id) => (hubCount.get(id) || 0) >= perHubCap)) continue;
    // 组间重合度：与已保留候选节点重合 ≥0.8 的跳过（不同组合表达同一条链的情况）
    const overlap = kept.some((k) => {
      const ks = new Set(k.nodeIds);
      const inter = cand.nodeIds.filter((id) => ks.has(id)).length;
      return inter / Math.min(k.nodeIds.length, cand.nodeIds.length) >= 0.8;
    });
    if (overlap) continue;
    kept.push(cand);
    for (const id of cand.nodeIds) hubCount.set(id, (hubCount.get(id) || 0) + 1);
  }
  return kept;
}

module.exports = { discoverGroupCandidates };
