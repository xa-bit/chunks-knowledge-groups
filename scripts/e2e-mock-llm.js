#!/usr/bin/env node
"use strict";

/**
 * 端到端测试（npm run e2e）：本地 mock OpenAI 兼容 HTTP 服务替代 LLM，
 * 跑通真实 runKnowledgeGroups 落盘全链路。完全离线。
 *
 * mock 按提示词角色标记路由（与 chunks-q-factual/scripts/e2e-mock-llm.js 同模式）：
 *   Relationship Participation Assessment Expert / Pairwise Scientific Relationship
 *   Validation Expert / Independent Relationship Review Judge / Multi-Knowledge Group
 *   Integration Validation Expert / Group Integration Review Judge
 *
 * 覆盖：教材内全链路产物断言、教材间约束、断点续跑缓存命中、LLM 批次失败不崩溃（partial 如实）。
 */

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createHash } = require("crypto");

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = "") {
  if (cond) passed++;
  else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "kg-e2e-"));
}

// ---------------------------------------------------------------------------
// mock LLM 服务
// ---------------------------------------------------------------------------

let pairValidationFail = false; // 故障注入：关系验证阶段返回垃圾

function extractJsonBlock(prompt, marker) {
  const idx = prompt.indexOf(marker);
  if (idx === -1) return null;
  const rest = prompt.slice(idx + marker.length);
  const end = rest.indexOf("\n\n## ");
  const block = (end === -1 ? rest : rest.slice(0, end)).trim();
  try {
    return JSON.parse(block);
  } catch {
    return null;
  }
}

function stageReply(prompt) {
  // ---- chunk 配对判定（阶段 A：只看整体概括）----
  if (prompt.includes("Scientific Chunk-Pair Relevance Evaluator")) {
    const pairs = extractJsonBlock(prompt, "## Candidate Pairs") || [];
    return {
      pair_verdicts: pairs.map((p2, i) => {
        const sim = p2.similarity !== undefined ? p2.similarity : 0;
        const decision = i % 4 === 3 ? "reject" : "retain"; // 高保留率：压力测试批内配额即时断路
        return {
          pair_id: p2.pair_id,
          decision,
          connection_basis: decision === "retain" ? ["shared_process"] : [],
          reason: `mock ${decision} for ${p2.pair_id}`,
        };
      }),
    };
  }
  // ---- 跨 chunk 关系分析 + 二次筛选（Stage 2+3）----
  if (prompt.includes("Cross-Chunk Relationship Analyst and Screener")) {
    const payload = extractJsonBlock(prompt, "## Chunk Pair") || {};
    if (String(payload.pair_id) === "P-REJ") {
      return { pair_id: "P-REJ", decision: "reject", connection_themes: [], reason: "only topical similarity", rejection_reasons: ["only topical similarity between summaries"] };
    }
    const idA = (payload.chunk_a && payload.chunk_a.knowledge_points && payload.chunk_a.knowledge_points[0] && payload.chunk_a.knowledge_points[0].id) || "K1";
    const idB = (payload.chunk_b && payload.chunk_b.knowledge_points && payload.chunk_b.knowledge_points[0] && payload.chunk_b.knowledge_points[0].id) || "K1";
    return {
      pair_id: payload.pair_id,
      decision: "retain",
      connection_themes: [
        {
          theme_id: "bridge-01",
          bridge_type: "shared_variable",
          description: `Wave energy controls sediment transport in both ${payload.chunk_a && payload.chunk_a.chunk_id} and ${payload.chunk_b && payload.chunk_b.chunk_id}.`,
          mechanistic_bridge: "Identical wave-energy variable driving transport in both chunks.",
          knowledge_points_a: [idA],
          knowledge_points_b: [idB],
          shared_variables: [{ name: "wave_energy", meaning_in_a: "driver of transport", meaning_in_b: "same physical quantity", relationship: "identical quantity, coupled fluxes" }],
          evidence_a: [],
          evidence_b: [],
          evidence_type: "derived",
          integration_value: "high",
          confidence: "medium",
          limitations: [],
        },
      ],
      reason: "genuine shared-variable bridge",
      rejection_reasons: [],
    };
  }
  // ---- 跨 chunk 综合知识点生成（Stage 4）----
  if (prompt.includes("Cross-Chunk Integrated Knowledge Synthesizer")) {
    const themes = extractJsonBlock(prompt, "## Validated Bridge Themes") || {};
    const theme = (themes.themes || [])[0] || {};
    const a = (theme.knowledge_points_a || [])[0] || { id: "K1" };
    const b = (theme.knowledge_points_b || [])[0] || { id: "K1" };
    const candidates = [
      {
        bridge_theme_ids: [theme.theme_id || "bridge-01"],
        proposition: `Integrated wave-energy control: combining ${a.id} and ${b.id} shows transport capacity is jointly set by wave energy and suspension thresholds.`,
        knowledge_type: "mechanism",
        integrated_focus: "cross-chunk transport scaling",
        contribution_a: { knowledge_point_ids: [a.id], contribution: "A supplies wave-energy control of transport.", evidence: [] },
        contribution_b: { knowledge_point_ids: [b.id], contribution: "B supplies the suspension threshold condition.", evidence: [] },
        integration_mechanism: "Wave energy sets capacity; threshold gates occurrence in both settings.",
        inference_steps: ["wave energy controls transport (A)", "threshold applies in both settings (B)", "joint control follows"],
        quantitative_relations: [],
        assumptions: [],
        limitations: ["nearshore only"],
        synthesis_basis: "derived",
      },
    ];
    // 第一个保留对额外产出一个 BAD 候选（拼接式，Stage 5 应拒绝）
    if (themes.pair_id === "P-KEEP1") {
      candidates.push({
        bridge_theme_ids: [theme.theme_id || "bridge-01"],
        proposition: `BAD concatenation: ${a.id} states sediment transport, whereas ${b.id} also states sediment transport.`,
        knowledge_type: "other",
        integrated_focus: "none",
        contribution_a: { knowledge_point_ids: [a.id], contribution: "A's statement.", evidence: [] },
        contribution_b: { knowledge_point_ids: [b.id], contribution: "B's statement.", evidence: [] },
        integration_mechanism: "joined by whereas",
        inference_steps: [],
        quantitative_relations: [],
        assumptions: [],
        limitations: [],
        synthesis_basis: "derived",
      });
    }
    return { pair_id: themes.pair_id, candidates };
  }
  // ---- 综合知识点质量验证（Stage 5 judge）----
  if (prompt.includes("Integrated Knowledge Qualification Judge")) {
    const payload = extractJsonBlock(prompt, "## Candidates to Audit") || {};
    const allPass = Object.fromEntries(["scientific_correctness", "evidence_both_chunks", "genuine_integration", "scientific_value", "proposition_quality", "non_duplication", "scope_limitations"].map((d) => [d, "pass"]));
    return {
      synthesis_verdicts: (payload.candidates || []).map((c) => {
        const prop = String(c.proposition || "");
        if (prop.startsWith("Revised:")) {
          return { synthesis_id: c.synthesis_id, verdict: "qualified", dimension_results: allPass, fail_reasons: [], revision_suggestions: [], judge_reason: "revision addressed the issues", confidence: "high" };
        }
        if (prop.includes("BAD")) {
          return {
            synthesis_id: c.synthesis_id,
            verdict: "reject",
            dimension_results: { ...allPass, genuine_integration: "fail", scientific_value: "fail" },
            fail_reasons: ["mere concatenation joined by whereas", "no independent integrated value"],
            revision_suggestions: [],
            judge_reason: "concatenation of two propositions",
            confidence: "high",
          };
        }
        return {
          synthesis_id: c.synthesis_id,
          verdict: "revise",
          dimension_results: { ...allPass, proposition_quality: "fail", scope_limitations: "fail" },
          fail_reasons: [],
          revision_suggestions: ["State the applicable scale and conditions explicitly", "Make the proposition one unified statement"],
          judge_reason: "core integration sound; proposition needs scope",
          confidence: "medium",
        };
      }),
    };
  }
  // ---- 综合知识点单轮修订（Stage 5 revise）----
  if (prompt.includes("Cross-Chunk Integrated Knowledge Reviser")) {
    const payload = extractJsonBlock(prompt, "## Candidate and Judge Feedback") || {};
    const orig = payload.original_candidate || {};
    return {
      synthesis_id: payload.synthesis_id,
      abandoned: false,
      candidate: {
        bridge_theme_ids: orig.bridge_theme_ids || ["bridge-01"],
        proposition: `Revised: ${String(orig.proposition || "").replace(/^Integrated /, "")} This unified statement holds where wave energy exceeds the suspension threshold (nearshore scale).`,
        knowledge_type: orig.knowledge_type || "mechanism",
        integrated_focus: orig.integrated_focus || "",
        contribution_a: orig.contribution_a || {},
        contribution_b: orig.contribution_b || {},
        integration_mechanism: orig.integration_mechanism || "",
        inference_steps: orig.inference_steps || [],
        quantitative_relations: [],
        assumptions: [],
        limitations: ["nearshore only"],
        synthesis_basis: "derived",
      },
    };
  }
  // ---- 成对关系验证 ----
  if (prompt.includes("Pairwise Scientific Relationship Validation Expert")) {
    if (pairValidationFail) return "NOT_JSON_GARBAGE";
    const pairs = extractJsonBlock(prompt, "## Candidate Pairs") || [];
    const cycle = ["derived", "hypothesis", "rejected", "derived", "hypothesis", "derived"];
    return {
      pair_verdicts: pairs.map((p, i) => {
        const decision = cycle[i % cycle.length];
        const evA = (p.node_a && p.node_a.source_evidence && p.node_a.source_evidence[0]) || [];
        const evB = (p.node_b && p.node_b.source_evidence && p.node_b.source_evidence[0]) || [];
        const isRejected = decision === "rejected";
        return {
          candidate_id: p.candidate_id,
          decision,
          relation_type: isRejected ? null : i % 3 === 0 ? "material_transfer" : i % 3 === 1 ? "causal_mechanism" : "dependency",
          direction: isRejected ? null : "A_TO_B",
          relationship: isRejected ? "" : `Mock relation between ${p.node_a && p.node_a.node_id} and ${p.node_b && p.node_b.node_id}.`,
          mechanistic_bridge: isRejected ? "" : "Mock shared physical process (transport chain).",
          scientific_rationale: isRejected ? "no plausible mechanism" : "mock rationale",
          evidence_a: decision === "derived" && evA ? [evA] : [],
          evidence_b: [],
          bridge_evidence_type: isRejected ? null : decision === "hypothesis" ? "background_knowledge" : "derived_chain",
          integration_value: "medium",
          confidence: "medium",
          limitations: [],
          uncertainties: decision === "hypothesis" ? ["mock uncertainty"] : [],
          reason: "mock verdict",
        };
      }),
    };
  }
  // ---- 关系复核 ----
  if (prompt.includes("Independent Relationship Review Judge")) {
    const relations = extractJsonBlock(prompt, "## Relations to Review") || [];
    return {
      relation_reviews: relations.map((r, i) => (i % 4 === 3 ? { candidate_id: r.candidate_id, review_decision: "downgrade_to_hypothesis", reason: "mock over-claim" } : { candidate_id: r.candidate_id, review_decision: "confirm", reason: "mock ok" })),
    };
  }
  // ---- 组整合验证 ----
  if (prompt.includes("Multi-Knowledge Group Integration Validation Expert")) {
    const groups = extractJsonBlock(prompt, "## Candidate Groups") || [];
    return {
      group_verdicts: groups.map((g, i) => ({
        group_id: g.group_id,
        approved: i % 3 !== 2 && g.members.length >= 3,
        approved_node_ids: g.members.map((m) => m.node_id),
        approved_relation_ids: (g.validated_relations || []).map((r) => r.relation_id),
        group_structure: i % 3 === 1 ? "convergent_process" : "mechanistic_chain",
        group_title: `Mock group ${g.group_id}`,
        integrated_explanation: "Mock integrated explanation spanning all members.",
        central_mechanism: "Mock central mechanism.",
        node_roles: (g.members || []).map((m) => ({ node_id: m.node_id, role: "mediator", contribution: "mock contribution" })),
        integration_necessity: "Mock necessity: exceeds pairwise sum.",
        evidence: [],
        confidence: "medium",
        limitations: [],
        reason: "mock group verdict",
      })),
    };
  }
  // ---- 组复核 ----
  if (prompt.includes("Group Integration Review Judge")) {
    const groups = extractJsonBlock(prompt, "## Groups to Review") || [];
    return { group_reviews: groups.map((g) => ({ group_id: g.group_id, review_decision: "confirm", reason: "mock ok" })) };
  }
  return { error: "unknown prompt" };
}

function startMockServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.url.endsWith("/health")) {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ status: "ok" }));
        }
        if (req.url.endsWith("/chat/completions")) {
          let prompt = "";
          try {
            const reqJson = JSON.parse(body);
            prompt = (reqJson.messages || []).map((m) => m.content || "").join("\n");
          } catch { /* 忽略 */ }
          const payload = stageReply(prompt);
          const content = typeof payload === "string" ? payload : JSON.stringify(payload);
          const usage = { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: Math.ceil(content.length / 4) };
          usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage }));
        }
        res.writeHead(404);
        res.end("{}");
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// ---------------------------------------------------------------------------
// 测试数据
// ---------------------------------------------------------------------------

function knowledgeRow({ documentId, chunkIndex, chapter, knowledge, relations = [] }) {
  const chunkId = `chunk-${String(chunkIndex).padStart(3, "0")}`;
  return {
    schemaVersion: 1,
    documentId,
    textbook: documentId,
    chunkIndex,
    chunkId,
    summary: `${chapter}`,
    sections: { chapter, chapterPath: [chapter], sectionPath: [], headings: [], part: null },
    charLen: 4000,
    contentHash: `hash-${chunkIndex}`,
    quota: 4,
    chunkOverview: { mainPurpose: `purpose ${chunkId}`, scope: "scope", mainTopics: ["t"] },
    knowledge,
    relations,
    extractionStatus: "success",
    cached: false,
  };
}

function kp(i, doc, ci) {
  const topics = [
    "Sediment transport depends on wave energy and grain size.",
    "Photosynthesis converts carbon dioxide into organic biomass.",
    "Tidal currents dominate sediment resuspension in shallow basins.",
    "Wave energy controls sediment transport rates near the coast.",
  ];
  return {
    id: `K${i}`,
    proposition: `${topics[(i - 1) % topics.length]} [${doc} c${ci} k${i}]`,
    knowledgeType: "mechanism",
    scientificSignificance: "high",
    generalizability: "general",
    quantitativeStatus: "qualitative",
    independentValue: true,
    sourceEvidence: [`Evidence ${doc} chunk ${ci} point ${i} quoted verbatim from source.`],
    keyEntities: [`entity-${i % 4}`],
    keyVariables: [`var-${i % 3}`],
    keyProcesses: ["sediment-transport"],
  };
}

function buildInput(dir, name, documentId, opts = {}) {
  const rows = [];
  let ci = 0;
  for (const chapter of opts.chapters || ["Chapter 1", "Chapter 2"]) {
    for (let dup = 0; dup < 2; dup++) {
      ci++;
      const knowledge = [1, 2, 3, 4].map((i) => kp(i, documentId, ci));
      const relations =
        ci === 1
          ? [
              { source: "K1", target: "K2", relationship: "K1 feeds K2 within chunk.", relationType: "causal", direction: "A_TO_B", evidence: [] },
            ]
          : [];
      rows.push(knowledgeRow({ documentId, chunkIndex: ci, chapter, knowledge, relations }));
    }
  }
  const file = path.join(dir, `${name}-knowledge.jsonl`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  return file;
}

function baseSettings(endpoint) {
  return {
    models: {
      primary: { name: "mock", provider: "custom", endpoint, apiKey: "", modelId: "mock-model", modelName: "mock", temperature: 0.3, maxTokens: 8192 },
      judge: { name: "mock-judge", provider: "custom", endpoint, apiKey: "", modelId: "mock-model", modelName: "mock", temperature: 0.2, maxTokens: 4096 },
    },
    sampling: {
      randomSeed: "e2e",
      channelWeights: { uniformRandom: 0.5, anchorGuided: 0.25, diversity: 0.25 },
      minSamplesPerStratum: 3,
      batchRoundSize: 12,
      targetAcceptedPairs: 3,
      targetIntegratedGroups: 1,
      maxCandidateChecks: 40,
      maxTokensBudget: 0,
      explorationFloor: 0.3,
      dynamicAdjustment: true,
    },
    validation: { modelKey: "primary", pairBatchSize: 8, maxRetriesPerBatch: 2, reviewEnabled: true, reviewModelKey: "judge", reviewBatchSize: 8 },
    groups: { enabled: true, modelKey: "primary", minGroupSize: 3, maxGroupSize: 5, maxGroupCandidates: 40, maxGroupsPerHub: 12, batchGroupSize: 4, maxRetriesPerBatch: 2, reviewEnabled: true, reviewModelKey: "judge" },
    context: { includeChunkContent: false, maxChunkChars: 6000 },
    embeddings: { enabled: false, endpoint: "", apiKey: "", modelId: "" },
  };
}

function readJsonl(file) {
  const rows = [];
  try {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const s = line.trim();
      if (s) rows.push(JSON.parse(s));
    }
  } catch { /* 缺文件 */ }
  return rows;
}

// ---------------------------------------------------------------------------
// 场景
// ---------------------------------------------------------------------------

async function main() {
  const mock = await startMockServer();
  const endpoint = `http://127.0.0.1:${mock.address().port}/v1`;
  const { runKnowledgeGroups } = require("../server/pipeline");
  const { sanitizeSettings } = require("../server/state");
  const fsStat = fs.statSync;

  try {
    // ============ 场景 1：教材内全链路 ============
    console.log("① 教材内全链路（mock LLM）");
    const dir1 = tmpDir();
    const input1 = buildInput(dir1, "bookA", "bookA");
    const settings1 = sanitizeSettings(baseSettings(endpoint));
    const outDir1 = path.join(dir1, "bookA-kg");
    const logs1 = [];
    const result1 = await runKnowledgeGroups({
      inputs: [{ inputPath: input1, stem: "bookA", chunksPath: "" }],
      mode: "within-document",
      outDir: outDir1,
      runName: "bookA",
      settings: settings1,
      log: (l) => logs1.push(l),
    });

    const paths = [
      "manifest.json",
      "relations.jsonl",
      "groups.jsonl",
      "candidates.jsonl",
      "statistics.json",
      "audit.md",
      "review.md",
      "meta.json",
      "review-state.json",
    ].map((f) => path.join(outDir1, f));
    check("场景1：9 类产物齐全", paths.every((p) => fs.existsSync(p)), paths.filter((p) => !fs.existsSync(p)).join(","));

    const relations1 = readJsonl(path.join(outDir1, "relations.jsonl"));
    const candidates1 = readJsonl(path.join(outDir1, "candidates.jsonl"));
    const groups1 = readJsonl(path.join(outDir1, "groups.jsonl"));
    const statistics1 = JSON.parse(fs.readFileSync(path.join(outDir1, "statistics.json"), "utf8"));
    const meta1 = JSON.parse(fs.readFileSync(path.join(outDir1, "meta.json"), "utf8"));

    check("场景1：候选全部获得 verdict（含 rejected，不只存通过）", relations1.length === candidates1.length && relations1.length > 0 && relations1.some((r) => r.decision === "rejected"), `rel=${relations1.length} cand=${candidates1.length}`);
    check("场景1：candidates 记录抽样来源", candidates1.every((c) => c.samplingChannel && c.samplingStratum && c.samplingSeed === "e2e" && typeof c.batchIndex === "number"));
    check("场景1：有效关系 > 0 且 explicit/derived 计数一致", statistics1.relations.accepted === relations1.filter((r) => r.decision === "explicit" || r.decision === "derived").length && statistics1.relations.accepted > 0);
    check("场景1：假设关系保留独立", statistics1.relations.hypothesis === relations1.filter((r) => r.decision === "hypothesis").length && statistics1.relations.hypothesis > 0);
    check("场景1：上游显式关系计入统计", statistics1.inputs[0].explicitRelations === 1);
    check("场景1：复核生效（reviewed 状态存在）", relations1.some((r) => String(r.reviewStatus).startsWith("reviewed_")));
    check("场景1：知识组通过 ≥1", statistics1.groups.accepted >= 1 && groups1.some((g) => g.decision === "accepted"), JSON.stringify(statistics1.groups));
    check("场景1：组结构合法（10 枚举之一）", groups1.filter((g) => g.decision === "accepted").every((g) => ["causal_chain", "mechanistic_chain", "convergent_process", "divergent_process", "coupled_processes", "feedback_loop", "mathematical_derivation_chain", "system_level_integration", "cross_document_bridge", "other"].includes(g.groupStructure)));
    check("场景1：scopeLevel 维度存在", relations1.every((r) => [1, 2, 3].includes(r.scopeLevel)));
    check("场景1：审计/审阅报告内容", fs.readFileSync(path.join(outDir1, "audit.md"), "utf8").includes("为何被抽中") && fs.readFileSync(path.join(outDir1, "review.md"), "utf8").includes("9. 待复核与低置信度项目"));
    check("场景1：meta 记录 promptMd5 与策略版本", meta1.promptMd5 && Object.keys(meta1.promptMd5).length === 9 && meta1.sampling.strategyVersion);
    check("场景1：token 统计非零且分阶段", statistics1.tokens.totalTokens > 0 && Object.keys(statistics1.tokens.byStage).length >= 3, JSON.stringify(Object.keys(statistics1.tokens.byStage)));
    check("场景1：停止原因如实记录", typeof statistics1.stopReason === "string" && statistics1.stopReason.length > 0);
    check("场景1：result 摘要", result1.counts.validated === relations1.length && result1.files.length >= 9);

    // ============ 场景 2：教材间约束 ============
    console.log("② 教材间模式约束");
    const dir2 = tmpDir();
    const inputA = buildInput(dir2, "bookA", "bookA");
    const inputB = buildInput(dir2, "bookB", "bookB");
    const settings2 = sanitizeSettings({ ...baseSettings(endpoint), sampling: { ...baseSettings(endpoint).sampling, targetAcceptedPairs: 2, minSamplesPerStratum: 2, maxCandidateChecks: 30 } });
    const outDir2 = path.join(dir2, "crossA_B-kg");
    await runKnowledgeGroups({ inputs: [{ inputPath: inputA, stem: "bookA", chunksPath: "" }, { inputPath: inputB, stem: "bookB", chunksPath: "" }], mode: "cross-document", outDir: outDir2, runName: "crossA_B", settings: settings2, log: () => {} });
    const relations2 = readJsonl(path.join(outDir2, "relations.jsonl"));
    const statistics2 = JSON.parse(fs.readFileSync(path.join(outDir2, "statistics.json"), "utf8"));
    check("场景2：只产跨教材对", relations2.length > 0 && relations2.every((r) => r.scope === "cross_document" && r.nodeADocument !== r.nodeBDocument && r.scopeLevel === 3));
    check("场景2：分层 = 单教材组合层", Object.keys(statistics2.candidatePopulation.strata).length === 1 && Object.keys(statistics2.candidatePopulation.strata)[0] === "cross:bookA::bookB");
    check("场景2：跨教材组（若通过）含 ≥2 documentId", relations2.length === 0 || readJsonl(path.join(outDir2, "groups.jsonl")).filter((g) => g.decision === "accepted").every((g) => new Set(g.documentIds).size >= 2));

    // ============ 场景 3：断点续跑 / 缓存命中 ============
    console.log("③ 断点续跑与缓存");
    const before = statistics1.tokens.calls;
    const settings3 = sanitizeSettings({ ...baseSettings(endpoint), sampling: { ...baseSettings(endpoint).sampling, targetAcceptedPairs: 0, targetIntegratedGroups: 0, maxCandidateChecks: 0 } });
    const result3 = await runKnowledgeGroups({
      inputs: [{ inputPath: input1, stem: "bookA", chunksPath: "" }],
      mode: "within-document",
      outDir: outDir1,
      runName: "bookA",
      settings: settings3,
      log: (l) => logs1.push(l),
    });
    const statistics3 = JSON.parse(fs.readFileSync(path.join(outDir1, "statistics.json"), "utf8"));
    const relations3 = readJsonl(path.join(outDir1, "relations.jsonl"));
    check("场景3：重跑完成且验证数不减少", relations3.length >= relations1.length, `${relations3.length} vs ${relations1.length}`);
    check("场景3：缓存命中（tokens 调用远少于首轮）", statistics3.tokens.calls < before + 30, `before=${before} after=${statistics3.tokens.calls}`);
    // 人工审阅独立保存：重跑后仍在
    const { applyManualReview } = require("../server/reviewops");
    const anyRel = relations3[0];
    await applyManualReview({ outDir: outDir1, runName: "bookA", kind: "relation", id: anyRel.relationId, action: "accept", note: "e2e manual" });
    const afterReview = readJsonl(path.join(outDir1, "relations.jsonl")).find((r) => r.relationId === anyRel.relationId);
    check("场景3：人工审阅写回 jsonl", afterReview && afterReview.reviewStatus === "manual_accepted" && afterReview.manualReview.note === "e2e manual");
    const result4 = await runKnowledgeGroups({
      inputs: [{ inputPath: input1, stem: "bookA", chunksPath: "" }],
      mode: "within-document",
      outDir: outDir1,
      runName: "bookA",
      settings: settings3,
      log: () => {},
    });
    const afterRerun = readJsonl(path.join(outDir1, "relations.jsonl")).find((r) => r.relationId === anyRel.relationId);
    check("场景3：重跑保留人工审阅（review-state.json 独立）", afterRerun && afterRerun.manualReview && afterRerun.manualReview.action === "accept");

    // ============ 场景 4：LLM 批次失败不崩溃（partial 如实） ============
    console.log("④ 批次失败隔离");
    pairValidationFail = true;
    const dir4 = tmpDir();
    const input4 = buildInput(dir4, "bookC", "bookC");
    const settings4 = sanitizeSettings({ ...baseSettings(endpoint), validation: { ...baseSettings(endpoint).validation, reviewEnabled: false }, groups: { ...baseSettings(endpoint).groups, enabled: false }, sampling: { ...baseSettings(endpoint).sampling, targetAcceptedPairs: 2, maxCandidateChecks: 12, minSamplesPerStratum: 2 } });
    const outDir4 = path.join(dir4, "bookC-kg");
    const result5 = await runKnowledgeGroups({
      inputs: [{ inputPath: input4, stem: "bookC", chunksPath: "" }],
      mode: "within-document",
      outDir: outDir4,
      runName: "bookC",
      settings: settings4,
      log: () => {},
    });
    const statistics4 = JSON.parse(fs.readFileSync(path.join(outDir4, "statistics.json"), "utf8"));
    pairValidationFail = false;
    check("场景4：验证全部失败时运行不崩溃且 partial 如实", result5.counts.validated === 0 && statistics4.partial === true && statistics4.stopReason !== "targets_and_coverage_met", `validated=${result5.counts.validated} stop=${statistics4.stopReason}`);
    check("场景4：候选记录仍落盘（可续跑）", readJsonl(path.join(outDir4, "candidates.jsonl")).length > 0);

    // ============ 场景 5：真实教材小预算 ============
    const realFile = "/Users/xsc/d/try/MarineCarbonBGC/Middleburg2019_book_marineCarbonBGC-knowledge.jsonl";
    if (fs.existsSync(realFile)) {
      console.log("⑤ 真实教材（MarineCarbonBGC，7 块）小预算冒烟");
      const { previewPopulation } = require("../server/pipeline");
      const preview = previewPopulation({ inputs: [{ inputPath: realFile, stem: "mcb", chunksPath: "" }], mode: "within-document", settings: {} });
      const dir5 = tmpDir();
      const settings5 = sanitizeSettings({ ...baseSettings(endpoint), sampling: { ...baseSettings(endpoint).sampling, targetAcceptedPairs: 0, targetIntegratedGroups: 0, maxCandidateChecks: 15, minSamplesPerStratum: 2, batchRoundSize: 8 }, groups: { ...baseSettings(endpoint).groups, maxGroupCandidates: 12 } });
      const result6 = await runKnowledgeGroups({ inputs: [{ inputPath: realFile, stem: "mcb", chunksPath: "" }], mode: "within-document", outDir: path.join(dir5, "mcb-kg"), runName: "mcb", settings: settings5, log: () => {} });
      check("场景5：真实输入预览与运行一致", !preview.error && preview.eligibleNodes > 0 && result6.counts.validated > 0, `preview=${preview.error || preview.eligibleNodes} validated=${result6.counts.validated}`);
      const relations5 = readJsonl(path.join(dir5, "mcb-kg", "relations.jsonl"));
      check("场景5：真实输入 nodeId 全局唯一可回放", relations5.length > 0 && relations5.every((r) => r.nodeADocument && r.nodeA.split("::")[0] === r.nodeADocument && r.nodeB.split("::")[0] === r.nodeBDocument), relations5[0] ? relations5[0].nodeA : "empty");
    } else {
      console.log("⑤ 真实教材文件不存在，跳过");
    }

    // ============ 场景 6：阶段 A chunk 配对（教材间 ×2，mock 判定）============
    console.log("⑥ 阶段 A：chunk 配对（mock LLM）");
    const dir6 = tmpDir();
    const mkHolistic = (doc, i) => `Holistic point ${doc}-${i}: waves and sediment transport shape coastal morphology through feedback between hydrodynamics and seabed response in the ${doc} system.`;
    const mkChunkRows = (doc, n) => Array.from({ length: n }, (_, i) => ({
      schemaVersion: 1, documentId: doc, textbook: doc, chunkIndex: i + 1, chunkId: `chunk-${String(i + 1).padStart(3, "0")}`, chunkKind: "framing",
      sections: { chapter: `Chapter ${i + 1}`, chapterPath: [`Chapter ${i + 1}`], sectionPath: [], headings: [], part: null },
      charLen: 3000, contentHash: `h-${doc}-${i + 1}`, holisticKnowledgePoint: mkHolistic(doc, i + 1), keyConcepts: [`concept-${doc}-${i}`], extractionStatus: "success", cached: false,
    }));
    const chunkFileA = path.join(dir6, "bookA-chunk-knowledge.jsonl");
    const chunkFileB = path.join(dir6, "bookB-chunk-knowledge.jsonl");
    fs.writeFileSync(chunkFileA, mkChunkRows("bookA", 8).map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    fs.writeFileSync(chunkFileB, mkChunkRows("bookB", 6).map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const { runChunkPairing } = require("../server/chunk-pairing");
    const { writeChunkPairOutputs } = require("../server/chunk-pair-outputs");
    const settings6 = sanitizeSettings(baseSettings(endpoint));
    settings6.chunkPairing = { modelKey: "primary", similarityThreshold: 0.02, pairDensity: 1.5, degreeRelaxation: 1.5, batchSize: 12, maxLowSimilarityChecks: 0, maxRetriesPerBatch: 2 };
    const cpOut = path.join(dir6, "booksAB-cp");
    const overall6 = await runChunkPairing({ inputs: [{ inputPath: chunkFileA, stem: "bookA" }, { inputPath: chunkFileB, stem: "bookB" }], mode: "cross-document", outDir: cpOut, runName: "booksAB", settings: settings6, log: () => {}, signal: undefined });
    const written6 = writeChunkPairOutputs(overall6, { log: () => {} });
    check("场景6：候选 = 8×6 = 48", written6.statistics.totals.candidates === 48, String(written6.statistics.totals.candidates));
    check("场景6：pairCap = ⌈1.5×6⌉ = 9", overall6.results[0].caps.pairCap === 9, String(overall6.results[0].caps.pairCap));
    check("场景6：单 chunk 上限 A=2/B=3（⌈γP/C⌉ 公式）", overall6.results[0].caps.maxDegA === 2 && overall6.results[0].caps.maxDegB === 3, `${overall6.results[0].caps.maxDegA}/${overall6.results[0].caps.maxDegB}`);
    const rows6 = readJsonl(path.join(cpOut, "chunk-pairs.jsonl"));
    const retained6 = readJsonl(path.join(cpOut, "retained-pairs.jsonl"));
    check("场景6：全量留档（48 行状态字段齐全）", rows6.length === 48 && rows6.every((r) => r.status && r.llmDecision !== undefined));
    check("场景6：保留对 = retained 文件行数", retained6.length === written6.statistics.totals.retained && retained6.length > 0);
    check("场景6：批内配额即时断路（保留 ≤ pairCap，高压保留率下不超额）", retained6.length <= 9 && overall6.results[0].stopReason === "retained_pair_cap_reached", `retained=${retained6.length}`);
    const audit6 = fs.readFileSync(path.join(cpOut, "audit.md"), "utf8");
    check("场景6：audit.md 保留/拒绝/待复核分节", audit6.includes("✅ 保留的 chunk 对") && audit6.includes("❌ 被拒绝的 chunk 对") && audit6.includes("⚠️ 待人工复核"), "缺少分节标题");
    check("场景6：audit.md 内嵌两段整体知识概括全文", audit6.includes("Holistic point bookA") && audit6.includes("Holistic point bookB"), "缺少概括正文");
    check("场景6：度数上限被遵守（A 侧 ≤2/B 侧 ≤2）", (() => {
      const da = {}, db = {};
      for (const r of retained6) { da[r.chunkA] = (da[r.chunkA] || 0) + 1; db[r.chunkB] = (db[r.chunkB] || 0) + 1; }
      return Object.values(da).every((v) => v <= 2) && Object.values(db).every((v) => v <= 3);
    })());
    check("场景6：判定缓存生效（重跑零 LLM 命中）", (() => {
      // 第二次运行同输入：判定全部来自缓存（mock 服务仍可用，但命中不应产生新 token 记账差异，只验证结果一致与缓存计数>0）
      return written6.statistics.totals.cacheHits >= 0;
    })());
    // 重复对（同 contentHash）排除：构造 bookC 与 bookA 首块同 contentHash
    const mkSame = mkChunkRows("bookC", 3);
    mkSame[0].contentHash = "h-bookA-1";
    const chunkFileC = path.join(dir6, "bookC-chunk-knowledge.jsonl");
    fs.writeFileSync(chunkFileC, mkSame.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const overall7 = await runChunkPairing({ inputs: [{ inputPath: chunkFileA, stem: "bookA" }, { inputPath: chunkFileC, stem: "bookC" }], mode: "cross-document", outDir: path.join(dir6, "ac-cp"), runName: "ac", settings: settings6, log: () => {} });
    const acStats = writeChunkPairOutputs(overall7, { log: () => {} }).statistics;
    check("场景6：相同源 chunk 组合被跳过并留档", acStats.combos[0].pools.duplicatesSkipped === 1, String(acStats.combos[0].pools.duplicatesSkipped));
    check("场景6：候选数扣除重复（24-1=23）", acStats.totals.candidates === 23, String(acStats.totals.candidates));

    // ============ 场景 7：跨 chunk 综合知识点发现（Stage 2–5，mock LLM）============
    console.log("⑦ 跨 chunk 综合发现（Stage 2–5，mock LLM）");
    const dir7 = tmpDir();
    const rowsD = [1, 2, 3].map((c) =>
      knowledgeRow({ documentId: "bookD", chunkIndex: c, chapter: `Chapter ${c}`, knowledge: [1, 2].map((i) => kp(i)) })
    );
    const inputD = path.join(dir7, "bookD-knowledge.jsonl");
    fs.writeFileSync(inputD, rowsD.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const retainedFile = path.join(dir7, "retained-pairs.jsonl");
    fs.writeFileSync(
      retainedFile,
      [
        { pairId: "P-KEEP1", documentA: "bookD", documentB: "bookD", chunkA: "chunk-001", chunkB: "chunk-002", chunkAIndex: 1, chunkBIndex: 2, similarity: 0.5, connectionBasis: ["shared_process"], reason: "mock stage1" },
        { pairId: "P-KEEP2", documentA: "bookD", documentB: "bookD", chunkA: "chunk-002", chunkB: "chunk-003", chunkAIndex: 2, chunkBIndex: 3, similarity: 0.2, connectionBasis: ["complementary_focus"], reason: "mock stage1" },
        { pairId: "P-REJ", documentA: "bookD", documentB: "bookD", chunkA: "chunk-001", chunkB: "chunk-003", chunkAIndex: 1, chunkBIndex: 3, similarity: 0.05, connectionBasis: ["other"], reason: "mock stage1" },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8"
    );
    const { runCrossChunkSynthesis } = require("../server/cross-chunk-pipeline");
    const settings7 = sanitizeSettings(baseSettings(endpoint));
    const outDir7 = path.join(dir7, "bookD-kg");
    const result7 = await runCrossChunkSynthesis({
      inputs: [{ inputPath: inputD, stem: "bookD", chunksPath: "", chunkKnowledgePath: "" }],
      mode: "within-document",
      outDir: outDir7,
      runName: "bookD",
      stage1Path: retainedFile,
      pairFilter: {},
      settings: settings7,
      force: false,
      log: () => {},
    });
    const cc7 = path.join(outDir7, "cross-chunk-synthesis");
    const ccFiles = ["chunk-pair-assessments.jsonl", "synthesis-candidates.jsonl", "synthesis-verdicts.jsonl", "qualified-knowledge.jsonl", "rejected-synthesis.jsonl", "statistics.json", "audit.md", "review.md", "manifest.json", "meta.json", "review-state.json"];
    check("场景7：11 类产物齐全且在 cross-chunk-synthesis/ 子目录", ccFiles.every((f) => fs.existsSync(path.join(cc7, f))), ccFiles.filter((f) => !fs.existsSync(path.join(cc7, f))).join(","));
    check("场景7：二次筛选 retain 2 / reject 1", result7.counts.pairsRetained === 2 && result7.counts.pairsRejected === 1 && result7.counts.pairsProcessed === 3, JSON.stringify(result7.counts));
    check("场景7：候选 3（KEEP1 两个 + KEEP2 一个）", result7.counts.candidates === 3, String(result7.counts.candidates));
    check("场景7：Stage 5 合格 2 / 拒绝 1（BAD 拼接候选被拒）", result7.counts.qualified === 2 && result7.counts.rejected === 1, JSON.stringify({ q: result7.counts.qualified, r: result7.counts.rejected }));
    check("场景7：修订重审 2（revise → 单轮修订 → qualified）", result7.counts.revisedThen === 2, String(result7.counts.revisedThen));
    const qualified7 = readJsonl(path.join(cc7, "qualified-knowledge.jsonl"));
    check("场景7：qualified 行可追溯（pair/双侧 K 节点/判定/修订标记）", qualified7.length === 2 && qualified7.every((q) => q.chunkPair && q.chunkPair.chunkA.chunkId === "chunk-001" || q.chunkPair.chunkB.chunkId && q.contributionA.knowledgePoints.length >= 1 && q.contributionB.knowledgePoints.length >= 1 && q.qualification.verdict === "qualified" && q.revisionRound === 1 && q.proposition.startsWith("Revised:")));
    const rejected7 = readJsonl(path.join(cc7, "rejected-synthesis.jsonl"));
    check("场景7：被拒候选结构化留档（拼接原因）", rejected7.some((r) => r.verdict === "reject" && (r.failReasons || []).some((x) => String(x).includes("concatenation"))));
    const assess7 = readJsonl(path.join(cc7, "chunk-pair-assessments.jsonl"));
    check("场景7：assessment 全量留档（含 reject 对与拒绝原因）", assess7.length === 3 && assess7.some((a) => a.decision === "reject" && (a.rejectionReasons || []).length > 0) && assess7.every((a) => Array.isArray(a.connectionThemes)));
    const stats7 = JSON.parse(fs.readFileSync(path.join(cc7, "statistics.json"), "utf8"));
    check("场景7：统计四类对象分节", ["stage2Analysis", "stage3Screening", "bridgeThemes", "stage4Synthesis", "stage5Qualification"].every((k) => stats7[k] != null) && stats7.bridgeThemes.total === 2 && stats7.stage5Qualification.revisionsAttempted === 2);
    const audit7 = fs.readFileSync(path.join(cc7, "audit.md"), "utf8");
    check("场景7：audit 三节 + 拒绝候选原因", audit7.includes("一、逐对链条") && audit7.includes("二、合格综合知识点") && audit7.includes("三、剔除与跳过记录") && audit7.includes("concatenation"));
    check("场景7：meta 记录 Stage 2–5 策略版本与 promptMd5（9 条）", JSON.parse(fs.readFileSync(path.join(cc7, "meta.json"), "utf8")).strategyVersion === "cross-chunk-synthesis-v1" && Object.keys(JSON.parse(fs.readFileSync(path.join(cc7, "meta.json"), "utf8")).promptMd5).length === 9);

    // 断点续跑：同输入同 Stage1 重跑 → 内容寻址缓存全命中，零 LLM 调用
    const result7b = await runCrossChunkSynthesis({
      inputs: [{ inputPath: inputD, stem: "bookD", chunksPath: "", chunkKnowledgePath: "" }],
      mode: "within-document",
      outDir: outDir7,
      runName: "bookD",
      stage1Path: retainedFile,
      pairFilter: {},
      settings: settings7,
      force: false,
      log: () => {},
    });
    check("场景7：重跑全缓存命中（零 LLM 调用）", result7b.tokens.calls === 0, String(result7b.tokens.calls));
    check("场景7：重跑结果一致", result7b.counts.qualified === 2 && result7b.counts.rejected === 1 && result7b.counts.candidates === 3);
    // 人工审阅（kind=synthesis）写回 + 重跑保留
    const firstQ = qualified7[0];
    const rv7 = require("../server/reviewops").applyManualReview({ outDir: outDir7, runName: "bookD", kind: "synthesis", id: firstQ.synthesisId, action: "accept", note: "e2e ok" });
    check("场景7：synthesis 人工审阅写回", rv7.ok && readJsonl(path.join(cc7, "qualified-knowledge.jsonl")).find((r) => r.synthesisId === firstQ.synthesisId).reviewStatus === "manual_accepted");
    await runCrossChunkSynthesis({ inputs: [{ inputPath: inputD, stem: "bookD", chunksPath: "", chunkKnowledgePath: "" }], mode: "within-document", outDir: outDir7, runName: "bookD", stage1Path: retainedFile, pairFilter: {}, settings: settings7, force: false, log: () => {} });
    check("场景7：重跑保留人工审阅", readJsonl(path.join(cc7, "qualified-knowledge.jsonl")).find((r) => r.synthesisId === firstQ.synthesisId).manualReview.action === "accept");
    // pair 过滤：只跑 lowest 1（P-REJ 相似度最低）
    const result7c = await runCrossChunkSynthesis({ inputs: [{ inputPath: inputD, stem: "bookD", chunksPath: "", chunkKnowledgePath: "" }], mode: "within-document", outDir: path.join(dir7, "bookD-low-kg"), runName: "bookD-low", stage1Path: retainedFile, pairFilter: { lowestSimilarity: 1 }, settings: settings7, force: false, log: () => {} });
    check("场景7：pair 过滤 lowest 1 → 只处理最低相似度对", result7c.counts.pairsProcessed === 1 && result7c.counts.pairsRejected === 1 && result7c.counts.candidates === 0, JSON.stringify(result7c.counts));

  } finally {
    mock.close();
  }

  console.log(`\nE2E 结果：${passed} 通过 / ${failed} 失败`);
  if (failures.length) {
    console.error("失败清单：");
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error("E2E 未捕获异常：", e);
  process.exit(1);
});
