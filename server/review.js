"use strict";

/**
 * 人工快速审阅报告 review.md（§11，9 节结构）。
 * 面向人工浏览：只列关键信息 + 结论，完整推理链见 audit.md。
 */

const { nodeLabel } = require("./nodes");
const { clip } = require("./util");

function esc(s) {
  return String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function relationLine(v, nodesById) {
  const a = nodesById.get(v.nodeA);
  const b = nodesById.get(v.nodeB);
  const src = a ? `${esc(a.documentId)} · ${esc((a.chapterPath || []).join(" > ") || "无章节")} · ${a.chunkId}` : esc(v.nodeA);
  const dst = b ? `${esc(b.documentId)} · ${esc((b.chapterPath || []).join(" > ") || "无章节")} · ${b.chunkId}` : esc(v.nodeB);
  const flag = v.reviewStatus === "manual_rejected" ? " ❌人工拒绝" : v.reviewStatus === "manual_accepted" ? " ✅人工接受" : v.reviewStatus === "manual_pending" ? " ⏳人工待验证" : v.confidence === "low" ? " ⚠低置信" : "";
  return `| ${v.relationId} | ${v.decision}${v.relationType ? ` · ${esc(v.relationType)}` : ""} | ${src} | ${dst} | ${esc(clip(v.relationship || v.reason || "", 160))}${flag} |`;
}

function buildReviewMarkdown(run, statistics) {
  const { mode, data, relations, groups, samplerStats, stopReason, coverageMet, runName, durationSec, tokens } = run;
  const nodesById = data.nodesById;
  const L = [];

  L.push(`# 知识关系与知识组审阅 — ${runName}`);
  L.push("");

  // 1. 输入文献摘要
  L.push("## 1. 输入文献摘要");
  L.push("");
  L.push(`模式：**${mode === "cross-document" ? "教材间" : "教材内"}** · 停止：${stopReason}${coverageMet ? "（覆盖达标）" : "（⚠ 部分探索）"} · 耗时 ${durationSec}s · tokens ${tokens.totalTokens}`);
  L.push("");
  for (const d of data.documents) {
    L.push(`- **${d.documentId}**（${esc(d.textbook)}）：${d.stats.successChunks} 个成功块，${d.stats.nodeCount} 个知识点，${d.stats.explicitRelationCount} 条上游显式关系`);
  }
  L.push("");

  // 2. 统计概览
  L.push("## 2. 统计概览");
  L.push("");
  L.push(`- 候选总体 ${samplerStats.totalPopulation}，抽样 ${samplerStats.sampledTotal}（未抽样 ${samplerStats.poolLeft}），验证 ${relations.length}`);
  L.push(`- 有效关系 **${statistics.relations.accepted}**（explicit ${statistics.relations.acceptedByDecision.explicit} / derived ${statistics.relations.acceptedByDecision.derived}）· 假设 ${statistics.relations.hypothesis} · 拒绝 ${statistics.relations.rejected}`);
  L.push(`- 多知识组：通过 **${statistics.groups.accepted}** / ${statistics.groups.candidates} 候选${statistics.groups.crossDocumentAccepted ? `（其中跨教材 ${statistics.groups.crossDocumentAccepted}）` : ""}`);
  L.push(`- 上游显式关系边：${run.data.explicitRelations.length} 条（已并入验证关系图）· 假设边：${(run.hypothesisEdges || []).length} 条（独立状态）`);
  L.push("");
  L.push("| 抽样层 | 理论 | 已抽 | 有效 | 假设 | 拒绝 | 未抽样 |");
  L.push("|---|---|---|---|---|---|---|");
  for (const [key, st] of Object.entries(samplerStats.strata)) {
    L.push(`| ${key} | ${st.count} | ${st.sampled} | ${st.accepted} | ${st.hypothesis} | ${st.rejected} | ${st.remaining} |`);
  }
  L.push("");

  const relationTableHeader = "| 关系 | 判定 | 来源 A | 来源 B | 说明 |";
  const relationTableSep = "|---|---|---|---|---|";

  // 3. 教材内关系 / 4. 教材间关系（accepted 分 scope 展示）
  const accepted = relations.filter((v) => v.decision === "explicit" || v.decision === "derived");
  const within = accepted.filter((v) => v.scope === "within_document");
  const cross = accepted.filter((v) => v.scope === "cross_document");
  L.push("## 3. 教材内关系（已验证）");
  L.push("");
  if (within.length) {
    L.push(relationTableHeader);
    L.push(relationTableSep);
    for (const v of within) L.push(relationLine(v, nodesById));
  } else L.push("（无）");
  L.push("");

  L.push("## 4. 教材间关系（已验证）");
  L.push("");
  if (cross.length) {
    L.push(relationTableHeader);
    L.push(relationTableSep);
    for (const v of cross) L.push(relationLine(v, nodesById));
  } else L.push("（无）");
  L.push("");

  // 5. 显式关系
  L.push("## 5. 显式关系（上游 source_explicit + LLM explicit）");
  L.push("");
  const explicitEdges = (run.data.explicitRelations || []).map((r) => ({ relationId: r.relationId, decision: "explicit(上游)", relationType: r.relationType, nodeA: r.nodeA, nodeB: r.nodeB, relationship: r.relationship, reason: "", confidence: "high", reviewStatus: "" }));
  const llmExplicit = relations.filter((v) => v.decision === "explicit");
  const allExplicit = [...explicitEdges, ...llmExplicit];
  if (allExplicit.length) {
    L.push(relationTableHeader);
    L.push(relationTableSep);
    for (const v of allExplicit) L.push(relationLine(v, nodesById));
  } else L.push("（无）");
  L.push("");

  // 6. 推导关系
  L.push("## 6. 推导关系（derived）");
  L.push("");
  const derived = relations.filter((v) => v.decision === "derived");
  if (derived.length) {
    L.push(relationTableHeader);
    L.push(relationTableSep);
    for (const v of derived) L.push(relationLine(v, nodesById));
  } else L.push("（无）");
  L.push("");

  // 7. 潜在假设关系
  L.push("## 7. 潜在假设关系（hypothesis，未验证，独立状态）");
  L.push("");
  const hyp = relations.filter((v) => v.decision === "hypothesis");
  if (hyp.length) {
    L.push(relationTableHeader);
    L.push(relationTableSep);
    for (const v of hyp) L.push(relationLine(v, nodesById));
  } else L.push("（无）");
  L.push("");

  // 8. 多知识点组
  L.push("## 8. 多知识点组");
  L.push("");
  const acceptedGroups = groups.filter((g) => g.decision === "accepted");
  if (acceptedGroups.length) {
    for (const g of acceptedGroups) {
      L.push(`### ${g.groupId} · ${esc(g.groupTitle || g.groupStructure || "")}（${g.scope === "cross_document" ? "跨教材" : "教材内"} · ${g.groupSize} 点）`);
      L.push("");
      if (g.centralMechanism) L.push(`- 中心机制：${esc(g.centralMechanism)}`);
      L.push(`- 整体解释：${esc(clip(g.integratedExplanation, 400))}`);
      L.push("");
      L.push("| 角色 | 知识点 | 命题 | 贡献 |");
      L.push("|---|---|---|---|");
      for (const m of g.nodeRoles) {
        const n = nodesById.get(m.nodeId);
        L.push(`| ${m.role} | ${n ? nodeLabel(n) : esc(m.nodeId)} | ${esc(clip(n ? n.proposition : "", 120))} | ${esc(clip(m.contribution, 120))} |`);
      }
      L.push("");
    }
  } else L.push("（无通过组）");
  const rejectedGroups = groups.filter((g) => g.decision === "rejected");
  if (rejectedGroups.length) {
    L.push(`<details><summary>被拒绝的组（${rejectedGroups.length} 个，点击展开）</summary>`);
    L.push("");
    L.push("| 组 | 拒绝原因 |");
    L.push("|---|---|");
    for (const g of rejectedGroups) L.push(`| ${g.groupId} | ${esc(clip(g.reason, 160))} |`);
    L.push("");
    L.push("</details>");
    L.push("");
  }

  // 9. 待复核与低置信度项目
  L.push("## 9. 待复核与低置信度项目");
  L.push("");
  const needsAttention = relations.filter((v) => v.reviewStatus === "pending" && (v.decision === "hypothesis" || v.confidence === "low") && v.decision !== "rejected");
  const manual = relations.filter((v) => v.manualReview).concat(groups.filter((g) => g.manualReview).map((g) => ({ ...g, nodeA: g.nodeIds && g.nodeIds[0], nodeB: g.nodeIds && g.nodeIds[1], relationType: null, decision: `group:${g.decision}` })));
  if (needsAttention.length) {
    L.push(`以下 ${needsAttention.length} 条假设/低置信关系建议人工复核：`);
    L.push("");
    L.push(relationTableHeader);
    L.push(relationTableSep);
    for (const v of needsAttention.slice(0, 100)) L.push(relationLine(v, nodesById));
    if (needsAttention.length > 100) L.push(`| … | … | … | … | 共 ${needsAttention.length} 条，其余见 relations.jsonl |`);
  } else L.push("（无待复核关系）");
  L.push("");
  if (manual.length) {
    L.push(`人工审阅记录 ${manual.length} 条（独立保存在 review-state.json，重跑不覆盖）：`);
    L.push("");
    for (const v of manual.slice(0, 50)) L.push(`- ${v.relationId || v.groupId}: ${v.manualReview.action}${v.manualReview.note ? ` — ${esc(v.manualReview.note)}` : ""}`);
    L.push("");
  }
  L.push("---");
  L.push("");
  L.push("> 完整推理链（为何抽中/为何通过/为何拒绝/为何成组）见 `audit.md`；机器可读数据见 `relations.jsonl` / `groups.jsonl` / `candidates.jsonl` / `statistics.json`。");
  return L.join("\n");
}

module.exports = { buildReviewMarkdown };
