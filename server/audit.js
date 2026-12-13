"use strict";

/**
 * 人类可读的完整审计报告 audit.md（§11）。
 * 必须能回答：为什么某一对被抽中？来自哪个教材/chunk/章节？经过哪些模型验证？
 * 为什么通过/拒绝？属于哪个关系图？为什么被组成组？组为何保留/拒绝？
 */

const { nodeLabel } = require("./nodes");
const { clip } = require("./util");

function esc(s) {
  return String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function shortNode(n) {
  return n ? `${nodeLabel(n)}<br>${esc(clip(n.proposition, 120))}` : "（缺失）";
}

/**
 * @param {Object} run pipeline 的 run 对象
 * @param {Object} statistics buildStatistics 输出
 */
function buildAuditMarkdown(run, statistics) {
  const { mode, data, samplerStats, relations, groups, tokens, durationSec, stopReason, coverageMet, settings, runName } = run;
  const nodesById = data.nodesById;
  const L = [];

  L.push(`# 知识关系与知识组审计报告 — ${runName}`);
  L.push("");
  L.push(`- 运行模式：**${mode === "cross-document" ? "教材间（cross-document）" : "教材内（within-document）"}**`);
  L.push(`- 时间：${new Date().toISOString()} · 耗时 ${durationSec}s`);
  L.push(`- 停止原因：**${stopReason}**${coverageMet ? "（抽样覆盖达标）" : "（⚠ 覆盖未达标，结果为部分探索）"}`);
  L.push(`- 随机种子：${samplerStats.seed}（同 seed + 同配置 + 同验证结果可复现候选顺序）`);
  L.push("");

  // ---- 输入摘要 ----
  L.push("## 1. 输入文献摘要");
  L.push("");
  L.push("| 教材 (documentId) | 行数 | 成功块 | 失败/跳过 | 知识点 | 显式关系 |");
  L.push("|---|---|---|---|---|---|");
  for (const d of data.documents) {
    L.push(`| ${d.documentId} | ${d.stats.chunkRowCount} | ${d.stats.successChunks} | ${d.stats.failedChunks} | ${d.stats.nodeCount} | ${d.stats.explicitRelationCount} |`);
  }
  const issues = data.issues;
  if (issues.parseErrors.length || issues.relationIssues.length || issues.invalidKnowledge.length) {
    L.push("");
    L.push("**输入问题记录**（均已跳过/标记，不静默丢弃）：");
    if (issues.parseErrors.length) L.push(`- JSONL 解析错误 ${issues.parseErrors.length} 行：${issues.parseErrors.slice(0, 5).map((e) => `第${e.line}行(${esc(clip(e.error, 60))})`).join("、")}${issues.parseErrors.length > 5 ? " …" : ""}`);
    if (issues.missingFields.length) L.push(`- 缺失字段回退 ${issues.missingFields.length} 处（documentId/chunkId 用 stem/行号兜底）`);
    if (issues.invalidKnowledge.length) L.push(`- 无效知识点 ${issues.invalidKnowledge.length} 个：${issues.invalidKnowledge.slice(0, 5).map((k) => `${k.chunkId}/${k.knowledgeId || "?"}(${esc(clip(k.error, 40))})`).join("、")}${issues.invalidKnowledge.length > 5 ? " …" : ""}`);
    if (issues.duplicateKnowledgeIds.length) L.push(`- 重复知识 id ${issues.duplicateKnowledgeIds.length} 个（保留首个）`);
    const relIssueKinds = {};
    for (const r of issues.relationIssues) relIssueKinds[r.kind] = (relIssueKinds[r.kind] || 0) + 1;
    if (Object.keys(relIssueKinds).length) L.push(`- 显式关系导入问题：${Object.entries(relIssueKinds).map(([k, v]) => `${k}=${v}`).join("、")}`);
  }
  if (statistics.chunkAlignment && Object.keys(statistics.chunkAlignment).length) {
    L.push(`- chunks.jsonl contentHash 对齐：${Object.entries(statistics.chunkAlignment).map(([doc, a]) => `${doc}: 匹配 ${a.matched}/${a.checked}`).join("；")}`);
  }
  L.push("");

  // ---- 知识点管理 ----
  L.push("## 2. 知识点管理");
  L.push("");
  const kp = statistics.knowledgePoints;
  L.push(`- 总知识点 ${kp.total}；确定性剔除（同文档 proposition 重复）${kp.deterministicExcluded}；有效 ${kp.eligible}`);
  L.push("- 知识点质量把关属于上游 md-chunks-factual；本项目不做参与度评估。");
  L.push("");

  // ---- 抽样过程 ----
  L.push("## 3. 抽样过程（为什么这些配对进入验证）");
  L.push("");
  L.push(`候选总体：${samplerStats.totalPopulation} 理论配对（虚拟空间按需生成，不物化）；实际抽样 ${samplerStats.sampledTotal}；未抽样 ${samplerStats.poolLeft}。`);
  L.push("");
  L.push("| 抽样层 | 理论 N_s | 已抽 n_s | accepted k_s | hypothesis | rejected | 观察通过率 | 估计有效数 M̂ | 动态因子 |");
  L.push("|---|---|---|---|---|---|---|---|---|");
  for (const [key, st] of Object.entries(samplerStats.strata)) {
    L.push(`| ${key} | ${st.count} | ${st.sampled} | ${st.accepted} | ${st.hypothesis} | ${st.rejected} | ${st.observedAcceptRate} | ${st.estimatedAccepted}${st.dynamicFactor !== 1 ? "†" : ""} | ${st.dynamicFactor} |`);
  }
  L.push("");
  L.push("† 动态调整轮次中的估计值为近似（抽样概率已被调整；因子 = √剩余候选 × 通过率有界加权 0.5–2.0）。估计值不是实际发现数量。");
  L.push("");
  L.push("**通道效果**：");
  L.push("");
  L.push("| 通道 | 抽样 | accepted | hypothesis | rejected |");
  L.push("|---|---|---|---|---|");
  for (const [ch, c] of Object.entries(samplerStats.channels)) {
    L.push(`| ${ch} | ${c.sampled} | ${c.accepted} | ${c.hypothesis} | ${c.rejected} |`);
  }
  L.push("");
  L.push("**相似度分带**（diversity 通道配额：low 0.4 / medium 0.3 / high 0.3，保中低相似带预算）：");
  L.push("");
  L.push("| 带 | 抽样 | accepted |");
  L.push("|---|---|---|");
  for (const [b, v] of Object.entries(samplerStats.bands)) L.push(`| ${b} | ${v.sampled} | ${v.accepted} |`);
  L.push("");
  if (samplerStats.batchHistory.length) {
    L.push("<details><summary>批次分配历史（点击展开）</summary>");
    L.push("");
    L.push("```json");
    L.push(JSON.stringify(samplerStats.batchHistory, null, 1));
    L.push("```");
    L.push("");
    L.push("</details>");
    L.push("");
  }

  // ---- 关系验证记录 ----
  L.push("## 4. 成对关系验证记录（含拒绝，全量）");
  L.push("");
  L.push(`共 ${relations.length} 条被验证配对：explicit ${relations.filter((v) => v.decision === "explicit").length} / derived ${relations.filter((v) => v.decision === "derived").length} / hypothesis ${relations.filter((v) => v.decision === "hypothesis").length} / rejected ${relations.filter((v) => v.decision === "rejected").length}。`);
  L.push("");
  for (const v of relations) {
    const a = nodesById.get(v.nodeA);
    const b = nodesById.get(v.nodeB);
    L.push(`### ${v.relationId}（${v.decision}）`);
    L.push("");
    L.push(`- **为何被抽中**：通道 \`${v.samplingChannel}\` · 层 \`${v.samplingStratum}\` · 第 ${v.batchIndex} 批 · 相似度带 ${v.similarityBand}${v.anchorShared && v.anchorShared.length ? ` · 共享锚点：${v.anchorShared.map(esc).join(", ")}` : ""}`);
    L.push(`- **来源**：A = ${shortNode(a)}${a ? `（章节：${esc((a.chapterPath || []).join(" > ") || "无")}）` : ""}`);
    L.push(`-　　　　B = ${shortNode(b)}${b ? `（章节：${esc((b.chapterPath || []).join(" > ") || "无")}）` : ""}`);
    if (v.decision !== "rejected") {
      L.push(`- **关系**：${esc(v.relationship)}`);
      if (v.mechanisticBridge) L.push(`- **桥接机制**：${esc(v.mechanisticBridge)}`);
      L.push(`- 类型 ${v.relationType || "-"} · 方向 ${v.direction || "-"} · 证据类型 ${v.bridgeEvidenceType || "-"} · 置信 ${v.confidence} · 整合价值 ${v.integrationValue}`);
      L.push(`- 证据校验：A ${v.evidenceVerified && v.evidenceVerified.A ? "✓" : "✗"} / B ${v.evidenceVerified && v.evidenceVerified.B ? "✓" : "✗"}${v.decisionOriginal ? `（原判定 ${v.decisionOriginal} 被降级/推翻）` : ""}`);
      if (v.scientificRationale) L.push(`- **依据**：${esc(v.scientificRationale)}`);
      if (v.limitations && v.limitations.length) L.push(`- 限制：${v.limitations.map(esc).join("；")}`);
      if (v.uncertainties && v.uncertainties.length) L.push(`- 不确定性：${v.uncertainties.map(esc).join("；")}`);
    } else {
      L.push(`- **拒绝原因**：${esc(v.reason)}`);
    }
    const review = v.reviewStatus && v.reviewStatus !== "pending" ? `${v.reviewStatus}${v.reviewReason ? `：${esc(v.reviewReason)}` : ""}` : "待复核";
    L.push(`- 复核/人工：${review}${v.manualReview ? ` · 人工 ${v.manualReview.action}${v.manualReview.note ? `（${esc(v.manualReview.note)}）` : ""}` : ""}`);
    L.push("");
  }

  // ---- 关系图与组 ----
  if (groups.length) {
    L.push(`## 5. 关系图与多知识组（为何成组、为何保留/拒绝）`);
    L.push("");
    L.push(`验证关系图：边 = source_explicit + explicit + derived；hypothesis 边 ${run.hypothesisEdges.length} 条独立保存，不混入验证图。`);
    L.push("");
    for (const g of groups) {
      L.push(`### ${g.groupId}（${g.decision}${g.groupStructure ? ` · ${g.groupStructure}` : ""}）`);
      L.push("");
      L.push(`- **为何成组**：图结构 ${g.candidateGraphPattern}${g.centralMechanism ? `；中心机制：${esc(g.centralMechanism)}` : ""}`);
      L.push(`- **成员与角色**：`);
      for (const m of g.nodeRoles) {
        const n = nodesById.get(m.nodeId);
        L.push(`  - ${m.role} · ${shortNode(n)} — ${esc(m.contribution)}`);
      }
      if (g.decision === "accepted") {
        L.push(`- **整体解释**：${esc(g.integratedExplanation)}`);
        L.push(`- **整合必要性**：${esc(g.integrationNecessity)}`);
        if (g.documentIds && g.documentIds.length >= 2) L.push(`- 跨教材组（${g.documentIds.map(esc).join(" × ")}，满足 ≥2 documentId）`);
      }
      L.push(`- **${g.decision === "accepted" ? "保留" : "拒绝"}原因**：${esc(g.reason)}`);
      if (g.limitations && g.limitations.length) L.push(`- 限制：${g.limitations.map(esc).join("；")}`);
      L.push(`- 复核/人工：${g.reviewStatus}${g.reviewReason ? `：${esc(g.reviewReason)}` : ""}${g.manualReview ? ` · 人工 ${g.manualReview.action}` : ""}`);
      L.push("");
    }
  } else {
    L.push("## 5. 关系图与多知识组");
    L.push("");
    L.push("本运行未产生组候选（验证边不足或组发现关闭）。");
    L.push("");
  }

  // ---- Token 与配置 ----
  L.push("## 6. 资源与配置");
  L.push("");
  L.push(`- LLM 调用 ${tokens.calls} 次，tokens：prompt ${tokens.promptTokens} + completion ${tokens.completionTokens} = ${tokens.totalTokens}${tokens.missingUsage ? `（${tokens.missingUsage} 次缺 usage）` : ""}${tokens.truncatedCalls ? `（${tokens.truncatedCalls} 次截断）` : ""}`);
  L.push("");
  L.push("| 阶段 | 调用 | tokens |");
  L.push("|---|---|---|");
  for (const [st, s] of Object.entries(tokens.byStage || {})) L.push(`| ${st} | ${s.calls} | ${s.totalTokens} |`);
  L.push("");
  L.push("<details><summary>运行配置（点击展开）</summary>");
  L.push("");
  L.push("```json");
  L.push(JSON.stringify({ mode, sampling: settings.sampling, validation: settings.validation, groups: settings.groups, context: settings.context }, null, 1));
  L.push("```");
  L.push("");
  L.push("</details>");
  L.push("");
  return L.join("\n");
}

module.exports = { buildAuditMarkdown };
