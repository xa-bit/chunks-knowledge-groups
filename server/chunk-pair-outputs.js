"use strict";

/**
 * 阶段 A 产物落盘：<run-name>-cp/ 布局（中间过程产物，供阶段 B 与人工审阅消费）。
 *   chunk-pairs.jsonl    全部候选判定记录（retain/reject/uncertain/not_checked/pruned/duplicate）
 *   retained-pairs.jsonl  保留对（阶段 B 的直接输入：按 chunk 对读取双方 knowledge[] 明细）
 *   statistics.json      每教材组合：候选/池/配额/度数/判定分布/相似度分位/停止原因
 *   manifest.json        运行概览
 *   audit.md             可读审计（配额推导、保留对理由、饱和情况）
 *   cache/chunk-pairs/   判定缓存（内容键，重跑零成本）+ embeddings 缓存
 *
 * 断点续跑：判定缓存即续跑状态（内容键 + 确定性重放），无需单独恢复逻辑。
 */

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { PROMPT_REGISTRY } = require("./prompts");

function md5(s) {
  return createHash("md5").update(String(s)).digest("hex");
}

/** 候选 → chunk-pairs.jsonl 行（design §11 字段全集） */
function chunkPairRow(r, combo, meta) {
  const f = r._final || {};
  return {
    pairId: r.pairId,
    pairKey: r.pairKey,
    bookPair: combo.label,
    documentA: r.a.documentId,
    documentB: r.b.documentId,
    chunkA: r.a.chunkId,
    chunkB: r.b.chunkId,
    chunkAIndex: r.a.chunkIndex,
    chunkBIndex: r.b.chunkIndex,
    chapterA: r.a.chapter,
    chapterB: r.b.chapter,
    similarity: r.sim,
    similarityBand: r.band,
    samplingMethod: f.method || "-",
    llmDecision: f.llmDecision || "not_checked",
    status: f.status || "pending",
    pruneReason: f.pruneReason || "",
    degreeA: meta.degA,
    degreeB: meta.degB,
    pairCap: combo.caps.pairCap,
    maxDegreeA: combo.caps.maxDegA,
    maxDegreeB: combo.caps.maxDegB,
    connectionBasis: f.connectionBasis || [],
    reason: f.reason || "",
    summaryHashA: r.a.holisticHash,
    summaryHashB: r.b.holisticHash,
    similaritySource: meta.similaritySource,
    seed: meta.seed,
    checkedAt: f.status && f.status !== "pending" ? new Date().toISOString() : "",
  };
}

function similarityDeciles(records) {
  const sims = records.filter((r) => typeof r.sim === "number" && r._final && r._final.pruneReason !== "duplicate").map((r) => r.sim).sort((a, b) => a - b);
  if (!sims.length) return null;
  const at = (q) => sims[Math.min(sims.length - 1, Math.floor(q * sims.length))];
  return { min: sims[0], p10: at(0.1), p25: at(0.25), p50: at(0.5), p75: at(0.75), p90: at(0.9), max: sims[sims.length - 1] };
}

/** 组合统计块 */
function comboStatistics(combo) {
  const rows = combo.records;
  const byStatus = {};
  const byDecision = {};
  for (const r of rows) {
    const f = r._final || {};
    byStatus[f.status || "pending"] = (byStatus[f.status || "pending"] || 0) + 1;
    byDecision[f.llmDecision || "not_checked"] = (byDecision[f.llmDecision || "not_checked"] || 0) + 1;
  }
  // 最终保留度数（从 retained 集合重算，而非含预留的中间值）
  const degA = new Map();
  const degB = new Map();
  for (const r of combo.retained) {
    degA.set(r.a.chunkKey, (degA.get(r.a.chunkKey) || 0) + 1);
    degB.set(r.b.chunkKey, (degB.get(r.b.chunkKey) || 0) + 1);
  }
  const degreeSummary = (m) => {
    const values = [...m.values()];
    return { chunksUsed: values.length, totalPairs: values.reduce((a, b) => a + b, 0), max: values.length ? Math.max(...values) : 0 };
  };
  return {
    bookPair: combo.label,
    within: combo.within,
    documentA: combo.documentA,
    documentB: combo.documentB,
    chunks: { a: combo.caps.ca, b: combo.caps.cb },
    caps: { pairCap: combo.caps.pairCap, maxDegreeA: combo.caps.maxDegA, maxDegreeB: combo.caps.maxDegB, tau: combo.caps.tau },
    pools: { candidates: combo.caps.candidates, duplicatesSkipped: combo.caps.duplicatesSkipped, high: combo.caps.poolHigh, low: combo.caps.poolLow },
    decisions: { byStatus, byDecision, checked: combo.checks.checked, cacheHits: combo.checks.cacheHits, lowExplored: combo.checks.lowChecks },
    retained: combo.retained.length,
    degrees: { a: { ...degreeSummary(degA), cap: combo.caps.maxDegA }, b: { ...degreeSummary(degB), cap: combo.caps.maxDegB } },
    similarityDeciles: similarityDeciles(rows),
    stopReason: combo.stopReason,
  };
}

function buildStatistics(overall) {
  const combos = overall.results.map(comboStatistics);
  const totals = combos.reduce(
    (acc, c) => {
      acc.candidates += c.pools.candidates;
      acc.retained += c.retained;
      acc.checked += c.decisions.checked;
      acc.cacheHits += c.decisions.cacheHits;
      return acc;
    },
    { candidates: 0, retained: 0, checked: 0, cacheHits: 0 }
  );
  return {
    generatedAt: new Date().toISOString(),
    stage: "A_chunk_pairing",
    inputs: overall.data.documents.map((d) => ({
      documentId: d.documentId,
      textbook: d.textbook,
      chunkRows: d.stats.chunkRowCount,
      eligibleChunks: d.stats.eligibleChunks,
      emptyHolistic: d.stats.emptyHolistic,
      failedOrSkipped: d.stats.failedOrSkipped,
    })),
    importIssues: overall.data.issues,
    mode: overall.mode,
    similarity: overall.similarity,
    params: overall.params,
    combos,
    totals,
    tokens: { calls: overall.tokens.calls, promptTokens: overall.tokens.promptTokens, completionTokens: overall.tokens.completionTokens, totalTokens: overall.tokens.totalTokens, byStage: overall.tokens.byStage },
    durationSec: overall.durationSec,
    aborted: overall.aborted,
    note: "阶段 A 为中间过程产物：保留对供阶段 B（chunk 内知识点明细配对）消费；reject/uncertain/not_checked 全量留档可审计。",
  };
}

function buildAuditMarkdown(overall, statistics) {
  const L = [];
  L.push(`# chunk 配对审计报告（阶段 A）— ${overall.runName}`);
  L.push("");
  L.push(`- 模式：**${overall.mode === "cross-document" ? "教材间（cross-document）" : "教材内（within-document）"}** · seed ${overall.seed} · 耗时 ${overall.durationSec}s`);
  L.push(`- 相似度：${overall.similarity.source} · τ = ${overall.similarity.tau} · ρ = ${overall.params.rho} · γ = ${overall.params.gamma}`);
  L.push(`- 总计：候选 ${statistics.totals.candidates} · 判定 ${statistics.totals.checked} · 保留 **${statistics.totals.retained}** · tokens ${statistics.tokens.totalTokens}`);
  L.push("");
  for (const c of statistics.combos) {
    L.push(`## ${c.bookPair}`);
    L.push("");
    L.push(`- 配额：pairCap = ⌈${overall.params.rho}×min(${c.chunks.a},${c.chunks.b})⌉ → **${c.caps.pairCap}**；单 chunk 上限 A=${c.caps.maxDegreeA} / B=${c.caps.maxDegreeB}`);
    L.push(`- 池：候选 ${c.pools.candidates}（相同源跳过 ${c.pools.duplicatesSkipped}）· 高池 ${c.pools.high} · 低池 ${c.pools.low}（τ=${c.caps.tau}）`);
    L.push(`- 判定分布：${JSON.stringify(c.decisions.byStatus)} · LLM 决策：${JSON.stringify(c.decisions.byDecision)} · 缓存命中 ${c.decisions.cacheHits}`);
    if (c.similarityDeciles) L.push(`- 相似度分位：p25 ${c.similarityDeciles.p25} · p50 ${c.similarityDeciles.p50} · p75 ${c.similarityDeciles.p75} · p90 ${c.similarityDeciles.p90}`);
    L.push(`- 度数：A 侧 ${c.degrees.a.chunksUsed} 个 chunk 用满 ${c.degrees.a.totalPairs} 次（max ${c.degrees.a.max}/${c.degrees.a.cap}）· B 侧 ${c.degrees.b.chunksUsed} 个 / ${c.degrees.b.totalPairs} 次（max ${c.degrees.b.max}/${c.degrees.b.cap}）`);
    L.push(`- 停止原因：**${c.stopReason}**`);
    const combo = overall.results.find((x) => x.label === c.bookPair);
    if (combo) {
      const mdText = (s) => String(s || "").replace(/\r?\n/g, " ").trim();
      /** 逐对分块：带两段整体知识概括全文（审核时无需翻其他文件） */
      const pairBlock = (r, i, verdict) => {
        const f = r._final || {};
        const title = verdict === "retain"
          ? `依据 ${(f.connectionBasis || []).join("+") || "-"}`
          : verdict === "reject" ? "拒绝" : "概括信息不足";
        L.push(`#### ${i}. ${r.a.chunkId} ⇄ ${r.b.chunkId} · 相似度 ${r.sim} · ${title}`);
        L.push("");
        L.push(`- **A（${r.a.documentId} · ${r.a.chapter || "无章节"} · ${r.a.chunkId}）**`);
        L.push(`  > ${mdText(r.a.holistic)}`);
        L.push(`- **B（${r.b.documentId} · ${r.b.chapter || "无章节"} · ${r.b.chunkId}）**`);
        L.push(`  > ${mdText(r.b.holistic)}`);
        L.push(`- 模型理由：${mdText(f.reason) || "（无）"}`);
        L.push("");
      };
      // ---- 保留组（进入阶段 B）----
      L.push("");
      L.push(`### ✅ 保留的 chunk 对（${combo.retained.length} 对，阶段 B 输入；含两段整体知识概括全文）`);
      L.push("");
      if (combo.retained.length) {
        combo.retained.forEach((r, i) => pairBlock(r, i + 1, "retain"));
      } else {
        L.push("（本组合无保留对）");
      }
      // ---- 拒绝组（与保留组分列；按相似度降序，便于审查高相似却被拒的对）----
      const judged = combo.records.filter((r) => r._final && (r._final.status === "llm_rejected" || r._final.status === "llm_uncertain"));
      const rejected = judged.filter((r) => r._final.status === "llm_rejected").sort((x, y) => (y.sim || 0) - (x.sim || 0));
      const uncertain = judged.filter((r) => r._final.status === "llm_uncertain").sort((x, y) => (y.sim || 0) - (x.sim || 0));
      const REJECT_SHOW = 50;
      L.push("");
      L.push(`### ❌ 被拒绝的 chunk 对（reject ${rejected.length} 对；按相似度降序列前 ${Math.min(rejected.length, REJECT_SHOW)} 对并附概括全文，全量见 chunk-pairs.jsonl）`);
      L.push("");
      if (rejected.length) {
        rejected.slice(0, REJECT_SHOW).forEach((r, i) => pairBlock(r, i + 1, "reject"));
        if (rejected.length > REJECT_SHOW) L.push(`…其余 ${rejected.length - REJECT_SHOW} 对仅存档于 chunk-pairs.jsonl（判定理由同格式）。`);
      } else {
        L.push("（无）");
      }
      // ---- uncertain（待人工复核）----
      L.push("");
      L.push(`### ⚠️ 待人工复核（uncertain ${uncertain.length} 对，概括信息不足以判定）`);
      L.push("");
      if (uncertain.length) {
        uncertain.forEach((r, i) => pairBlock(r, i + 1, "uncertain"));
      } else {
        L.push("（无）");
      }
    }
    L.push("");
  }
  L.push("---");
  L.push("");
  L.push("阶段边界：本报告只判断 chunk 整体概括层面「值得进一步分析」，不证明具体科学关系；知识级验证在阶段 B（-knowledge.jsonl 明细）完成。");
  return L.join("\n");
}

/** 写全部产物；force=true 清理旧产物（保留 cache/ 判定与 embeddings 缓存） */
function writeChunkPairOutputs(overall, { force = false, log = () => {} } = {}) {
  const { outDir, runName } = overall;
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of ["chunk-pairs.jsonl", "retained-pairs.jsonl", "statistics.json", "manifest.json", "audit.md"]) {
    if (force) {
      try {
        fs.rmSync(path.join(outDir, f), { force: true });
      } catch { /* 不存在 */ }
    }
  }
  if (force) {
    try {
      fs.rmSync(path.join(outDir, "parts"), { recursive: true, force: true });
    } catch { /* 不存在 */ }
  }

  const statistics = buildStatistics(overall);
  const promptMd5 = {};
  for (const p of PROMPT_REGISTRY) promptMd5[p.key] = md5(p.value);

  const meta = { similaritySource: overall.similarity.source, seed: overall.seed };
  const rows = [];
  const retainedRows = [];
  for (const combo of overall.results) {
    for (const r of combo.records) {
      rows.push(chunkPairRow(r, combo, meta));
      if (r._final && r._final.status === "retained") {
        retainedRows.push({
          pairId: r.pairId,
          pairKey: r.pairKey,
          bookPair: combo.label,
          documentA: r.a.documentId,
          documentB: r.b.documentId,
          chunkA: r.a.chunkId,
          chunkAIndex: r.a.chunkIndex,
          chunkB: r.b.chunkId,
          chunkBIndex: r.b.chunkIndex,
          chapterA: r.a.chapter,
          chapterB: r.b.chapter,
          similarity: r.sim,
          connectionBasis: r._final.connectionBasis || [],
          reason: r._final.reason || "",
        });
      }
    }
  }
  const jsonl = (file, list) => fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""), "utf8");
  jsonl(path.join(outDir, "chunk-pairs.jsonl"), rows);
  jsonl(path.join(outDir, "retained-pairs.jsonl"), retainedRows);
  fs.writeFileSync(path.join(outDir, "statistics.json"), JSON.stringify(statistics, null, 2), "utf8");
  fs.writeFileSync(path.join(outDir, "audit.md"), buildAuditMarkdown(overall, statistics), "utf8");
  const manifest = {
    tool: "chunks-knowledge-groups",
    stage: "A_chunk_pairing",
    runName,
    mode: overall.mode,
    createdAt: new Date().toISOString(),
    inputs: overall.inputs.map((i) => ({ inputPath: i.inputPath, stem: i.stem || "" })),
    outDir,
    similarity: overall.similarity,
    params: overall.params,
    promptMd5,
    counts: { candidates: statistics.totals.candidates, checked: statistics.totals.checked, retained: statistics.totals.retained, combos: overall.results.length },
    stopReasons: overall.results.map((r) => ({ combo: r.label, stopReason: r.stopReason, retained: r.retained.length, pairCap: r.caps.pairCap })),
    tokens: { calls: overall.tokens.calls, totalTokens: overall.tokens.totalTokens },
    durationSec: overall.durationSec,
    files: ["chunk-pairs.jsonl", "retained-pairs.jsonl", "statistics.json", "manifest.json", "audit.md"],
  };
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  log(`statistics：候选 ${statistics.totals.candidates} · 判定 ${statistics.totals.checked} · 保留 ${statistics.totals.retained} / ${overall.results.length} 个教材组合`);
  return { statistics, manifest, rows, retainedRows };
}

module.exports = { writeChunkPairOutputs, buildStatistics, comboStatistics, chunkPairRow };
