#!/usr/bin/env node
"use strict";

/**
 * CLI：直接调用与 Web 相同的核心 pipeline。
 *
 * 教材内模式：
 *   node scripts/run-knowledge-groups.js --mode within-document \
 *     --input /path/to/book-knowledge.jsonl --out /path/to/output
 *
 * 教材间模式：
 *   node scripts/run-knowledge-groups.js --mode cross-document \
 *     --input /path/to/book-A-knowledge.jsonl \
 *     --input /path/to/book-B-knowledge.jsonl \
 *     --out /path/to/output
 *
 * 常用可选参数：--seed 20261207 --target-accepted 40 --target-groups 6
 *              --max-checks 400 --batch-size 24 --run-name <name> --force
 * 模型配置复用 server/state.json（Web 设置页）；模型未配置时可用 --endpoint/--api-key/--model 覆盖 primary。
 */

const fs = require("fs");
const path = require("path");
const { loadState, sanitizeSettings } = require("../server/state");
const { runKnowledgeGroups, defaultRunName } = require("../server/pipeline");
const { isKnowledgeFile, findChunksForKnowledge, knowledgeStem } = require("../server/scanner");
const { defaultKgOutDir } = require("../server/outdirs");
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

function boolArg(v, dflt) {
  if (v === undefined || v === true) return dflt;
  return !(String(v) === "false" || String(v) === "0");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    console.log(fs.readFileSync(__filename, "utf8").split("/**")[1].replace(/\*\*/g, "").replace(/^ \* ?/gm, ""));
    return;
  }
  const mode = args.mode === "cross-document" ? "cross-document" : "within-document";
  const inputPaths = (args.input || []).map((s) => String(s)).filter(Boolean);
  if (!inputPaths.length) {
    console.error("✗ 缺少 --input（可重复）；--help 查看用法");
    process.exit(1);
  }
  for (const p of inputPaths) {
    if (!isKnowledgeFile(p)) {
      console.error(`✗ 输入必须是 -knowledge.jsonl：${p}（-q-knowledge.jsonl 等不能作为输入）`);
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

  const inputs = inputPaths.map((p) => ({ inputPath: p, stem: knowledgeStem(p), chunksPath: findChunksForKnowledge(p) }));
  const runName = String(args["run-name"] || "").trim() || defaultRunName(inputs, mode);
  // 统一目录约定：教材内 → <教材文件夹>/chunks-knowledge-groups/；教材间 → <公共父目录>/cross book/chunks-knowledge-groups/<A__B>/
  const outDir = String(args.out || "").trim() || defaultKgOutDir(inputs, mode);

  const saved = loadState();
  const settings = sanitizeSettings({ ...saved.settings });
  // CLI 覆盖项
  if (args.endpoint) settings.models.primary.endpoint = String(args.endpoint);
  if (args["api-key"]) settings.models.primary.apiKey = String(args["api-key"]);
  if (args.model) settings.models.primary.modelId = String(args.model);
  if (args.seed !== undefined) settings.sampling.randomSeed = Number(args.seed) || settings.sampling.randomSeed;
  if (args["target-accepted"] !== undefined) settings.sampling.targetAcceptedPairs = Number(args["target-accepted"]) || 0;
  if (args["target-groups"] !== undefined) settings.sampling.targetIntegratedGroups = Number(args["target-groups"]) || 0;
  if (args["max-checks"] !== undefined) settings.sampling.maxCandidateChecks = Number(args["max-checks"]) || 0;
  if (args["batch-size"] !== undefined) settings.sampling.batchRoundSize = Number(args["batch-size"]) || settings.sampling.batchRoundSize;
  if (args["pair-batch"] !== undefined) settings.validation.pairBatchSize = Number(args["pair-batch"]) || settings.validation.pairBatchSize;
  if (args.groups !== undefined) settings.groups.enabled = boolArg(args.groups, true);
  if (args.review !== undefined) settings.validation.reviewEnabled = boolArg(args.review, false);

  console.log(`运行名：${runName}`);
  console.log(`输出：${outDir}`);
  console.log(`模式：${mode} · 输入 ${inputs.length} 份 · seed ${settings.sampling.randomSeed}`);
  const started = Date.now();
  try {
    const result = await runKnowledgeGroups({
      inputs,
      mode,
      outDir,
      runName,
      settings,
      force: args.force === true,
      log: (line) => console.log(line),
      signal: undefined,
    });
    console.log("——— 结果摘要 ———");
    console.log(`有效关系 ${result.counts.accepted} · 假设 ${result.counts.hypothesis} · 拒绝 ${result.counts.rejected}（共验证 ${result.counts.validated} 个候选）`);
    console.log(`组通过 ${result.counts.groupsAccepted}/${result.counts.groupCandidates} 候选`);
    console.log(`tokens：${result.tokens.totalTokens}（${result.tokens.calls} 次调用）`);
    console.log(`停止原因：${result.stopReason}${result.coverageMet ? "（覆盖达标）" : "（⚠ 覆盖未达标）"}`);
    console.log(`产物目录：${result.outDir}（review.md / audit.md / statistics.json）`);
    console.log(`耗时 ${Math.round((Date.now() - started) / 1000)}s`);
  } catch (e) {
    console.error(`✗ 失败：${clip(e.message, 500)}`);
    process.exit(1);
  }
}

main();
