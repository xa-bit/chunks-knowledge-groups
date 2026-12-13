#!/usr/bin/env node
"use strict";

/**
 * 阶段 A CLI：chunk 整体概括配对筛选（教材内 / 教材间统一算法）。
 *
 * 教材间（多本教材，每两本一个组合）：
 *   node scripts/run-chunk-pairing.js --mode cross-document \
 *     --input /path/to/A-chunk-knowledge.jsonl \
 *     --input /path/to/B-chunk-knowledge.jsonl \
 *     --out /path/to/output
 *
 * 教材内（单本教材内部 chunk 对）：
 *   node scripts/run-chunk-pairing.js --mode within-document --input /path/to/A-chunk-knowledge.jsonl
 *
 * 常用可选参数：--seed 20261213 --threshold 0.35 --rho 1.5 --gamma 1.5
 *              --batch-size 12 --max-low-checks 0 --run-name <name> --force
 * 模型配置复用 server/state.json（Web 设置页）；可用 --endpoint/--api-key/--model 覆盖 primary。
 * 输入为上游新格式 <stem>-chunk-knowledge.jsonl（holisticKnowledgePoint）。
 */

const fs = require("fs");
const path = require("path");
const { loadState, sanitizeSettings } = require("../server/state");
const { runChunkPairing, defaultChunkPairingRunName } = require("../server/chunk-pairing");
const { writeChunkPairOutputs } = require("../server/chunk-pair-outputs");
const { isChunkKnowledgeFile, chunkKnowledgeStem } = require("../server/scanner");
const { defaultKgOutDir } = require("../server/outdirs");

function parseArgs(argv) {
  const args = { input: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input") args.input.push(argv[++i]);
    else if (a.startsWith("--")) args[a.slice(2)] = argv[++i];
    else console.error(`忽略未知参数：${a}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  const mode = args.mode === "within-document" ? "within-document" : "cross-document";

  const inputs = (args.input || [])
    .map((p) => ({ inputPath: p.trim(), stem: chunkKnowledgeStem(p) }))
    .filter((x) => {
      if (!isChunkKnowledgeFile(x.inputPath)) {
        console.error(`✗ 输入必须是上游 <stem>-chunk-knowledge.jsonl（整体知识概括）：${x.inputPath}`);
        return false;
      }
      if (!fs.existsSync(x.inputPath)) {
        console.error(`✗ 文件不存在：${x.inputPath}`);
        return false;
      }
      return true;
    });
  if (mode === "within-document" && inputs.length !== 1) {
    console.error("教材内模式每次只接受一份 -chunk-knowledge.jsonl");
    process.exit(1);
  }
  if (mode === "cross-document" && inputs.length < 2) {
    console.error("教材间模式至少需要两份 -chunk-knowledge.jsonl");
    process.exit(1);
  }

  const state = loadState();
  const settings = sanitizeSettings({ ...state.settings });
  const cp = settings.chunkPairing;
  if (args.endpoint) settings.models.primary.endpoint = String(args.endpoint);
  if (args["api-key"]) settings.models.primary.apiKey = String(args["api-key"]);
  if (args.model) settings.models.primary.modelId = String(args.model);
  if (args.seed !== undefined) settings.sampling.randomSeed = String(args.seed);
  if (args.threshold !== undefined) cp.similarityThreshold = Number(args.threshold) || cp.similarityThreshold;
  if (args.rho !== undefined) cp.pairDensity = Number(args.rho) || cp.pairDensity;
  if (args.gamma !== undefined) cp.degreeRelaxation = Number(args.gamma) || cp.degreeRelaxation;
  if (args["batch-size"] !== undefined) cp.batchSize = Number(args["batch-size"]) || cp.batchSize;
  if (args["max-low-checks"] !== undefined) cp.maxLowSimilarityChecks = Number(args["max-low-checks"]) || 0;

  const runName = String(args["run-name"] || "").trim() || defaultChunkPairingRunName(inputs, mode);
  // 统一目录约定：pairing 过程量保存在对应项目文件夹的 chunk-pairing/ 子文件夹下
  const outDir = String(args.out || "").trim() || defaultKgOutDir(inputs, mode, "chunk-pairing");

  console.log(`运行名：${runName}`);
  console.log(`输出：${outDir}`);
  console.log(`模式：${mode} · 输入 ${inputs.length} 份 · seed ${settings.sampling.randomSeed} · τ ${cp.similarityThreshold} · ρ ${cp.pairDensity} · γ ${cp.degreeRelaxation}`);
  try {
    const overall = await runChunkPairing({
      inputs,
      mode,
      outDir,
      runName,
      settings,
      force: args.force === "true" || args.force === true,
      log: (l) => console.log(l),
    });
    const written = writeChunkPairOutputs(overall, { force: args.force === "true", log: (l) => console.log(l) });
    console.log("");
    console.log("——— 阶段 A 结果摘要 ———");
    console.log(`保留 chunk 对 ${written.retainedRows.length}（判定 ${written.statistics.totals.checked} / 候选 ${written.statistics.totals.candidates}）`);
    for (const c of written.statistics.combos) {
      console.log(`  ${c.bookPair}：保留 ${c.retained}/${c.caps.pairCap} · 停止 ${c.stopReason}`);
    }
    console.log(`tokens：${overall.tokens.totalTokens}（${overall.tokens.calls} 次调用）`);
    console.log(`产物目录：${outDir}（chunk-pairs.jsonl / retained-pairs.jsonl / statistics.json / audit.md）`);
    console.log(`耗时：${overall.durationSec}s`);
  } catch (e) {
    console.error(`✗ 失败：${e.message}`);
    process.exit(1);
  }
}

main().catch((e) => { console.error(`✗ ${e.message}`); process.exit(1); });
