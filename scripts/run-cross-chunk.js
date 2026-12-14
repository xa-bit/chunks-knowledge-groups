#!/usr/bin/env node
"use strict";

/**
 * CLI：跨 chunk 综合知识点发现（Stage 2–5；与 Web 同一核心 pipeline）。
 *
 * 教材内模式：
 *   node scripts/run-cross-chunk.js \
 *     --stage1 "<教材>/chunks-knowledge-groups/chunk-pairing" \
 *     --input "<教材>/md-chunks-factual/<stem>-knowledge.jsonl" \
 *     --lowest 5            # 取初筛保留对中相关性最低的 5 组做实验
 *
 * 教材间模式：--mode cross-document + ≥2 份 --input。
 *
 * pair 过滤（可组合）：--pairs <pairId,pairId> | --chunk-pairs <A:B,...> |
 *   --lowest N | --top N | --limit N；缺省 = 处理全部保留对。
 * 其他：--out <目录>（缺省 = 统一目录约定项目文件夹，产物在其 cross-chunk-synthesis/ 子目录）·
 *   --run-name · --force · --budget <tokens>；
 * 模型配置复用 server/state.json（Web 设置页）；--endpoint/--api-key/--model 覆盖 primary，
 * --judge-model 覆盖 judge（Stage 5 独立审核）。
 */

const fs = require("fs");
const path = require("path");
const { loadState, sanitizeSettings } = require("../server/state");
const { runCrossChunkSynthesis } = require("../server/cross-chunk-pipeline");
const { isKnowledgeFile, knowledgeStem, findChunksForKnowledge, findChunkKnowledgeForKnowledge } = require("../server/scanner");
const { defaultKgOutDir } = require("../server/outdirs");
const { loadStage1RetainedPairs, inferKnowledgeInputsFromStage1 } = require("../server/chunk-bundle");
const { clip } = require("../server/util");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else if (key === "input") {
      args.input = [...(args.input || []), next];
      i++;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    console.log(fs.readFileSync(__filename, "utf8").split("/**")[1].replace(/\*\*/g, "").replace(/^ \* ?/gm, ""));
    return;
  }
  const mode = args.mode === "cross-document" ? "cross-document" : "within-document";

  // ---- Stage 1 保留对 ----
  const stage1Path = String(args.stage1 || "").trim();
  if (!stage1Path) {
    console.error("✗ 缺少 --stage1（阶段 A 保留对：retained-pairs.jsonl 或 chunk-pairing 目录）");
    process.exit(1);
  }
  const stage1 = loadStage1RetainedPairs(stage1Path);
  if (stage1.error) {
    console.error(`✗ ${clip(stage1.error, 300)}`);
    process.exit(1);
  }

  // ---- 输入：--input 或从 Stage 1 manifest 自动推导 ----
  let inputPaths = (args.input || []).map(String).filter(Boolean);
  if (!inputPaths.length) {
    const inferred = inferKnowledgeInputsFromStage1(stage1);
    if (inferred.length) {
      console.log(`未给 --input：从 Stage 1 manifest 自动推导 ${inferred.length} 份 -knowledge.jsonl`);
      inputPaths = inferred.map((i) => i.inputPath);
    }
  }
  if (!inputPaths.length) {
    console.error("✗ 缺少 --input（上游 -knowledge.jsonl，可重复）");
    process.exit(1);
  }
  for (const p of inputPaths) {
    if (!isKnowledgeFile(p)) {
      console.error(`✗ 输入必须是 -knowledge.jsonl：${p}（-q-knowledge.jsonl / -chunk-knowledge.jsonl 不能作为输入）`);
      process.exit(1);
    }
    if (!fs.existsSync(p)) {
      console.error(`✗ 输入不存在：${p}`);
      process.exit(1);
    }
  }
  if (mode === "within-document" && inputPaths.length !== 1) {
    console.error("✗ 教材内模式每次只接受一份 --input");
    process.exit(1);
  }
  if (mode === "cross-document" && inputPaths.length < 2) {
    console.error("✗ 教材间模式至少需要两份 --input");
    process.exit(1);
  }
  const inputs = inputPaths.map((p) => ({
    inputPath: p,
    stem: knowledgeStem(p),
    chunksPath: findChunksForKnowledge(p),
    chunkKnowledgePath: findChunkKnowledgeForKnowledge(p),
  }));

  const runName = String(args["run-name"] || "").trim() || (stage1.manifest && stage1.manifest.runName) || inputs.map((i) => i.stem.replace(/-processed$/i, "")).join("__");
  const outDir = String(args.out || "").trim() || defaultKgOutDir(inputs, mode);

  const pairFilter = {};
  if (args.pairs) pairFilter.pairIds = String(args.pairs).split(",").map((s) => s.trim()).filter(Boolean);
  if (args["chunk-pairs"]) pairFilter.chunkPairs = String(args["chunk-pairs"]).split(",").map((s) => s.trim()).filter(Boolean);
  if (Number(args.lowest) > 0) pairFilter.lowestSimilarity = Number(args.lowest);
  if (Number(args.top) > 0) pairFilter.topSimilarity = Number(args.top);
  if (Number(args.limit) > 0) pairFilter.limit = Number(args.limit);

  const saved = loadState();
  const settings = sanitizeSettings({ ...saved.settings });
  if (args.endpoint) settings.models.primary.endpoint = String(args.endpoint);
  if (args["api-key"]) settings.models.primary.apiKey = String(args["api-key"]);
  if (args.model) settings.models.primary.modelId = String(args.model);
  if (args["judge-model"]) {
    if (!settings.models.judge) settings.models.judge = { ...settings.models.primary };
    settings.models.judge.modelId = String(args["judge-model"]);
  }
  if (Number(args.budget) > 0) settings.crossChunk.maxTokensBudget = Number(args.budget);

  console.log(`运行名：${runName}`);
  console.log(`输出：${path.join(outDir, "cross-chunk-synthesis")}`);
  console.log(`模式：${mode} · Stage 1 保留对 ${stage1.pairs.length} · 输入 ${inputs.length} 份`);
  const filterDesc = Object.entries(pairFilter).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join("/") : v}`).join(" · ");
  console.log(`pair 过滤：${filterDesc || "（全部保留对）"}`);
  const startedAt = Date.now();

  runCrossChunkSynthesis({
    inputs,
    mode,
    outDir,
    runName,
    stage1Path,
    pairFilter,
    settings,
    force: args.force === true,
    log: (line) => console.log(line),
    signal: undefined,
    onProgress: () => {},
  })
    .then((result) => {
      console.log("——— 结果摘要 ———");
      const c = result.counts;
      console.log(`Stage 2/3：判定 ${c.pairsProcessed} 对 → retain ${c.pairsRetained} / reject ${c.pairsRejected} / uncertain ${c.pairsUncertain} · 桥接主题 ${c.themes}`);
      console.log(`Stage 4：候选 ${c.candidates}`);
      console.log(`Stage 5：合格 ${c.qualified} / 拒绝 ${c.rejected} / 待定 ${c.uncertain}（修订重审 ${c.revisedThen}）`);
      console.log(`tokens：${result.tokens.totalTokens}（${result.tokens.calls} 次调用）`);
      console.log(`产物目录：${result.outDir}（audit.md / review.md / qualified-knowledge.jsonl）`);
      console.log(`耗时 ${Math.round((Date.now() - startedAt) / 1000)}s`);
    })
    .catch((e) => {
      console.error(`✗ 失败：${clip(e.message, 500)}`);
      process.exit(1);
    });
}

main();
