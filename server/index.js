"use strict";

/**
 * chunks-knowledge-groups Web 服务（端口 3221，PORT 环境变量可覆盖）。
 * 骨架沿用 chunks-q-factual/server/index.js：静态服务 + JSON API + 单任务异步 job
 * （前端 1s 轮询 /api/job-status；/api/stop 通过 AbortController 立即中断进行中请求）。
 *
 * Web 与 CLI 调用同一套核心 pipeline（server/pipeline.js runKnowledgeGroups）。
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const { MODEL_PROVIDERS, loadState, saveState, sanitizeSettings } = require("./state");
const { scanRoot, scanFiles, isKnowledgeFile, knowledgeStem, isChunkKnowledgeFile, chunkKnowledgeStem, findChunksForKnowledge, findChunkKnowledgeForKnowledge, outputPaths, crossChunkOutputPaths } = require("./scanner");
const { previewPopulation, runKnowledgeGroups, defaultRunName } = require("./pipeline");
const { runChunkPairing, defaultChunkPairingRunName } = require("./chunk-pairing");
const { runCrossChunkSynthesis } = require("./cross-chunk-pipeline");
const { loadStage1RetainedPairs, selectStage1Pairs, loadChunkBundles } = require("./chunk-bundle");
const { defaultKgOutDir } = require("./outdirs");
const { readJsonlRecords } = require("./cachestore");
const { writeChunkPairOutputs } = require("./chunk-pair-outputs");
const { listPromptLibrary } = require("./promptlibrary");
const { buildPromptPreview, writePreviewFile } = require("./promptpreview");
const { applyManualReview, reviewSummary } = require("./reviewops");
const { chatCompletion, testModel, listModels, preflightModel } = require("./llm");
const { clip, nowIso } = require("./util");

const PORT = Number(process.env.PORT) || 3221;
const WEB_DIR = path.join(__dirname, "..", "web");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".md": "text/markdown; charset=utf-8", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

// ---------------------------------------------------------------------------
// 单任务 job 管理（不持久化；新任务替换 current）
// ---------------------------------------------------------------------------

let current = null;
let busy = false;

function newJob() {
  return {
    jobId: `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    logs: [],
    lastLog: "",
    done: false,
    stopped: false,
    result: null,
    error: null,
    progress: { stage: "queued" },
    startedAt: Date.now(),
    abort: new AbortController(),
  };
}

function jobLog(job, line) {
  const text = clip(String(line), 500);
  job.logs.push(text);
  job.lastLog = text;
  console.log(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) {
        reject(new Error("请求体超过 16MB 限制"));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error(`请求体不是合法 JSON：${e.message}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const text = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function ok(res, data) {
  sendJson(res, 200, { ok: true, ...data });
}

function fail(res, status, error) {
  sendJson(res, status, { ok: false, error: String(error && error.message || error) });
}

// ---------------------------------------------------------------------------
// 输入解析：files 数组补全 chunksPath
// ---------------------------------------------------------------------------

function normalizeInputs(files) {
  const arr = Array.isArray(files) ? files : [];
  const out = [];
  for (const f of arr) {
    const inputPath = String(f && f.inputPath || "").trim();
    if (!inputPath) continue;
    if (isChunkKnowledgeFile(inputPath)) {
      // 阶段 A 输入（chunk 整体概括）：无 chunks 上下文
      out.push({ inputPath, stem: String(f && f.stem || "") || chunkKnowledgeStem(inputPath), chunksPath: "" });
      continue;
    }
    if (!isKnowledgeFile(inputPath)) continue;
    const stem = String(f && f.stem || "") || knowledgeStem(inputPath);
    const chunksPath = f && f.chunksPath !== undefined ? String(f.chunksPath || "") : findChunksForKnowledge(inputPath);
    const chunkKnowledgePath = f && f.chunkKnowledgePath !== undefined ? String(f.chunkKnowledgePath || "") : findChunkKnowledgeForKnowledge(inputPath);
    out.push({
      inputPath,
      stem,
      chunksPath: chunksPath && fs.existsSync(chunksPath) ? chunksPath : "",
      chunkKnowledgePath: chunkKnowledgePath && fs.existsSync(chunkKnowledgePath) ? chunkKnowledgePath : "",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 运行知识关系发现（异步 job）
// ---------------------------------------------------------------------------

function startProcess(body, res) {
  if (busy) return fail(res, 409, "已有任务在运行（先停止或等待完成）");
  const mode = body.mode === "cross-document" ? "cross-document" : "within-document";
  const isCrossChunk = body.crossChunk === true;
  const inputs = normalizeInputs(body.files);
  const isStageA = inputs.length && isChunkKnowledgeFile(inputs[0].inputPath);
  if (!inputs.length) return fail(res, 400, "请提供 -knowledge.jsonl（阶段 B）或 -chunk-knowledge.jsonl（阶段 A）输入");
  const inputLabel = isStageA ? "-chunk-knowledge.jsonl" : "-knowledge.jsonl";
  if (inputs.some((i) => isChunkKnowledgeFile(i.inputPath) !== isStageA)) return fail(res, 400, "一次运行不能混用阶段 A（-chunk-knowledge.jsonl）与阶段 B（-knowledge.jsonl）输入");
  if (isCrossChunk && isStageA) return fail(res, 400, "跨 chunk 综合发现（Stage 2–5）输入是 -knowledge.jsonl + Stage 1 保留对，不是 -chunk-knowledge.jsonl");
  if (mode === "within-document" && inputs.length !== 1) return fail(res, 400, `教材内模式每次只接受一份 ${inputLabel}`);
  if (mode === "cross-document" && inputs.length < 2) return fail(res, 400, `教材间模式至少需要两份 ${inputLabel}`);

  const saved = loadState();
  const settings = sanitizeSettings({ ...saved.settings, ...(body.settings || {}) });
  if (body.settings && Object.keys(body.settings).length) {
    // 与旧项目一致：开始前把前端当前设置持久化，避免防抖窗口内用旧配置启动
    try {
      saveState({ settings });
    } catch { /* 保存失败不阻塞 */ }
  }

  const runName = String(body.runName || "").trim() || (isStageA ? defaultChunkPairingRunName(inputs, mode) : defaultRunName(inputs, mode));
  // 统一目录约定：教材内 → <教材文件夹>/chunks-knowledge-groups/；教材间 → cross book/chunks-knowledge-groups/<A__B>/；
  // pairing 过程量在其下 chunk-pairing/ 子文件夹；Stage 2–5 综合发现在其下 cross-chunk-synthesis/ 子文件夹
  const outDir = String(body.outDir || "").trim() || defaultKgOutDir(inputs, mode, isStageA ? "chunk-pairing" : undefined);
  // 跨 chunk 综合发现：Stage 1 保留对缺省 = 项目文件夹下 chunk-pairing/
  let stage1Path = String(body.stage1Path || "").trim();
  if (isCrossChunk) {
    if (!stage1Path) stage1Path = path.join(outDir, "chunk-pairing");
    const stage1Check = loadStage1RetainedPairs(stage1Path);
    if (stage1Check.error) return fail(res, 400, stage1Check.error);
  }
  const pairFilter = {};
  if (Array.isArray(body.pairIds) && body.pairIds.length) pairFilter.pairIds = body.pairIds.map(String);
  if (Array.isArray(body.chunkPairs) && body.chunkPairs.length) pairFilter.chunkPairs = body.chunkPairs.map(String);
  if (Number(body.lowestSimilarity) > 0) pairFilter.lowestSimilarity = Number(body.lowestSimilarity);
  if (Number(body.topSimilarity) > 0) pairFilter.topSimilarity = Number(body.topSimilarity);
  if (Number(body.limit) > 0) pairFilter.limit = Number(body.limit);
  const manifestExists = (() => {
    try {
      if (isCrossChunk) return fs.existsSync(crossChunkOutputPaths(outDir).manifest);
      return fs.existsSync(path.join(outDir, isStageA ? "manifest.json" : outputPaths(outDir, runName).manifest));
    } catch {
      return false;
    }
  })();
  const force = body.force === true;

  const job = newJob();
  current = job;
  busy = true;
  const { signal } = job.abort;

  ok(res, { jobId: job.jobId, outDir, runName, resume: manifestExists && !force });

  (async () => {
    try {
      if (manifestExists && !force) {
        jobLog(job, `检测到已有运行产物，按断点续跑继续（force=true 可完全重跑覆盖；判定缓存自动复用）：${outDir}`);
      }
      const modelKey = isStageA ? (settings.chunkPairing && settings.chunkPairing.modelKey) || "primary" : "primary";
      const stageModel = (settings.models && settings.models[modelKey]) || settings.models.primary;
      jobLog(job, `预检模型 ${stageModel.modelId || stageModel.endpoint} …`);
      const pre = await preflightModel(stageModel, { timeoutMs: 30000, signal });
      if (!pre.ok) jobLog(job, `⚠ 模型预检未通过（继续尝试运行）：${clip(pre.detail, 160)}`);
      else jobLog(job, `模型预检通过：${clip(pre.detail, 80)}`);

      if (isStageA) {
        const overall = await runChunkPairing({ inputs, mode, outDir, runName, settings, force, signal, log: (line) => jobLog(job, line), onProgress: (progress) => { job.progress = { ...(job.progress || {}), ...progress }; } });
        const written = writeChunkPairOutputs(overall, { force, log: (line) => jobLog(job, line) });
        job.result = {
          stage: "A_chunk_pairing",
          outDir,
          runName,
          counts: { candidates: written.statistics.totals.candidates, checked: written.statistics.totals.checked, retained: written.statistics.totals.retained, combos: overall.results.length },
          stopReasons: overall.results.map((r) => `${r.label}: ${r.stopReason}`),
          tokens: { calls: overall.tokens.calls, totalTokens: overall.tokens.totalTokens },
          files: written.manifest.files.map((f) => path.join(outDir, f)),
        };
        jobLog(job, `✓ 阶段 A 完成：保留 chunk 对 ${written.statistics.totals.retained}（判定 ${written.statistics.totals.checked}/${written.statistics.totals.candidates}，${overall.results.length} 个教材组合）`);
      } else if (isCrossChunk) {
        const result = await runCrossChunkSynthesis({
          inputs,
          mode,
          outDir,
          runName,
          stage1Path,
          pairFilter,
          settings,
          force,
          signal,
          log: (line) => jobLog(job, line),
          onProgress: (progress) => {
            job.progress = { ...(job.progress || {}), ...progress };
          },
        });
        job.result = result;
        jobLog(job, `✓ 跨 chunk 综合发现完成：retain ${result.counts.pairsRetained}/${result.counts.pairsProcessed} 对 · 主题 ${result.counts.themes} · 候选 ${result.counts.candidates} · 合格 ${result.counts.qualified}（reject ${result.counts.rejected} / uncertain ${result.counts.uncertain}）`);
      } else {
        const result = await runKnowledgeGroups({
          inputs,
          mode,
          outDir,
          runName,
          settings,
          force,
          signal,
          log: (line) => jobLog(job, line),
          onProgress: (progress) => {
            job.progress = { ...(job.progress || {}), ...progress };
          },
        });
        job.result = result;
        jobLog(job, `✓ 完成：有效关系 ${result.counts.accepted}，假设 ${result.counts.hypothesis}，组 ${result.counts.groupsAccepted}（停止原因 ${result.stopReason}）`);
      }
      job.done = true;
    } catch (e) {
      job.error = e.message;
      job.done = true;
      jobLog(job, `✗ 失败：${clip(e.message, 300)}`);
    } finally {
      busy = false;
    }
  })();
}

// ---------------------------------------------------------------------------
// 浏览一个运行的结果（读 jsonl/meta/statistics）
// ---------------------------------------------------------------------------

/** 从产物目录的 meta.json 读取 runName（统一目录约定下文件夹名不再编码 runName） */
function runNameFromMeta(dir) {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")).runName || "").trim() || "";
  } catch {
    return "";
  }
}

/**
 * 解析实际产物目录：用户常直接选教材目录，产物在其下的 <stem>-knowledge-groups/（阶段 B）
 * 或 <stem>-chunk-pairing/（阶段 A）子目录里；旧命名 *-kg 同样兼容。
 * 目录本身无产物时——唯一含产物的子目录 → 自动进入；多个 → 返回候选列表让用户选。
 */
function resolveRunDir(dir) {
  const hasOutput = (d) => {
    const name = runNameFromMeta(d) || path.basename(d).replace(/(-kg|-knowledge-groups)$/i, "");
    const p = outputPaths(d, name);
    return (
      fs.existsSync(p.relations) || fs.existsSync(p.meta) || fs.existsSync(p.partsDir) ||
      fs.existsSync(crossChunkOutputPaths(d).assessments) // Stage 2–5 综合发现产物也算有效运行
    );
  };
  if (hasOutput(dir)) return { dir };
  // 统一目录约定下运行文件夹为固定项目名 chunks-knowledge-groups（教材内）或配对签名文件夹
  // （教材间，位于 cross book/chunks-knowledge-groups/ 下）；旧命名 *-kg / *-knowledge-groups / *-chunk-pairing 同样兼容
  const RUN_DIR_RE = /(-kg$|-knowledge-groups$|-chunk-pairing$|chunks-knowledge-groups$|chunk-pairing$|cross-chunk-synthesis$)/i;
  let subs = [];
  try {
    subs = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && RUN_DIR_RE.test(e.name))
      .map((e) => path.join(dir, e.name))
      .filter(hasOutput);
    if (!subs.length) {
      // cross book 布局：项目文件夹 → 各配对子文件夹（其中阶段 B 产物在根部、阶段 A 在 chunk-pairing/ 下）
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const pairDir = path.join(dir, e.name);
        let inner = [];
        try {
          inner = fs
            .readdirSync(pairDir, { withFileTypes: true })
            .filter((x) => x.isDirectory() && RUN_DIR_RE.test(x.name))
            .map((x) => path.join(pairDir, x.name))
            .filter(hasOutput);
        } catch {
          /* 不可读跳过 */
        }
        subs.push(...inner);
      }
    }
  } catch {
    /* 不是目录或不可读：按无产物处理 */
  }
  if (subs.length === 1) return { dir: subs[0] };
  if (subs.length > 1) return { candidates: subs.map((s) => path.basename(s)) };
  return { dir };
}

function browseRun(body, res) {
  let outDir = String(body.outDir || "").trim();
  if (!outDir) return fail(res, 400, "缺少 outDir");
  const resolved = resolveRunDir(outDir);
  if (resolved.candidates) {
    return fail(res, 400, `该目录下有 ${resolved.candidates.length} 个运行产物目录（${resolved.candidates.join("、")}），请直接选择其中一个`);
  }
  outDir = resolved.dir;
  // runName 优先取 meta.json 记录（统一目录约定下文件夹名不再编码 runName），回退旧命名剥离
  const runName = String(body.runName || "").trim() || runNameFromMeta(outDir) || path.basename(outDir).replace(/(-kg|-knowledge-groups)$/i, "");
  const paths = outputPaths(outDir, runName);
  const readJsonl = (file) => {
    const rows = [];
    try {
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const s = line.trim();
        if (!s) continue;
        try {
          rows.push(JSON.parse(s));
        } catch { /* 坏行跳过 */ }
      }
    } catch { /* 不存在 */ }
    return rows;
  };
  const readJson = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  // 阶段 A 产物（chunk-pairs/manifest，无 relations.jsonl）：返回阶段 A 视图
  const stageA = fs.existsSync(path.join(outDir, "chunk-pairs.jsonl"));
  const meta = readJson(paths.meta) || readJson(path.join(outDir, "manifest.json"));
  // 跨 chunk 综合发现产物（cross-chunk-synthesis/ 子目录；目录本身是子目录时也直接识别）：
  //   根目录无旧产物但有综合产物 → 综合视图；根目录两者都有 → 旧视图 + crossChunkDir 提示
  const ccPaths = path.basename(outDir) === "cross-chunk-synthesis" ? crossChunkOutputPaths(path.dirname(outDir)) : crossChunkOutputPaths(outDir);
  const hasCrossChunk = fs.existsSync(ccPaths.assessments);
  const hasLegacy = !!meta || fs.existsSync(paths.relations);
  if (hasCrossChunk && !hasLegacy && !stageA) {
    const readCcJsonl = (file) => {
      const rows = [];
      try {
        for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
          const s = line.trim();
          if (!s) continue;
          try {
            rows.push(JSON.parse(s));
          } catch { /* 坏行跳过 */ }
        }
      } catch { /* 不存在 */ }
      return rows;
    };
    const ccMeta = readJson(ccPaths.meta);
    return ok(res, {
      stage: "cross_chunk_synthesis",
      outDir,
      crossChunkDir: ccPaths.base,
      runName: (ccMeta && ccMeta.runName) || runName,
      meta: ccMeta,
      statistics: readJson(ccPaths.statistics),
      assessments: readCcJsonl(ccPaths.assessments),
      candidates: readCcJsonl(ccPaths.candidates),
      verdicts: readCcJsonl(ccPaths.verdicts),
      qualified: readCcJsonl(ccPaths.qualified),
      rejected: readCcJsonl(ccPaths.rejected),
      relations: [],
      groups: [],
      review: reviewSummary(outDir, "", "synthesis"),
      files: {
        audit: fs.existsSync(ccPaths.audit),
        review: fs.existsSync(ccPaths.review),
        qualified: true,
        rejected: fs.existsSync(ccPaths.rejected),
      },
    });
  }
  if (!meta && !fs.existsSync(paths.relations) && !stageA) return fail(res, 404, `该目录没有运行产物：${outDir}`);
  if (stageA) {
    const st = readJson(path.join(outDir, "statistics.json")) || {};
    return ok(res, {
      stage: "A_chunk_pairing",
      outDir,
      runName,
      statistics: st,
      relations: [],
      groups: [],
      candidatesCount: readJsonl(path.join(outDir, "chunk-pairs.jsonl")).length,
      review: reviewSummary(outDir, runName),
      files: { audit: fs.existsSync(paths.audit), retained: fs.existsSync(path.join(outDir, "retained-pairs.jsonl")) },
    });
  }
  // 运行中浏览：parts 里的批次也可读（合并布局 batches.jsonl 优先，回退旧版 batch-NNNN.json）
  const partsBatches = [];
  try {
    const recs = readJsonlRecords(path.join(paths.partsDir, "batches.jsonl"));
    if (recs.length) {
      recs.forEach((data, i) => partsBatches.push({ file: data.batchFile || `#${i + 1}`, kind: data.kind, count: (data.verdicts || data.records || []).length, at: data.at }));
    } else {
      for (const f of fs.readdirSync(paths.partsDir).filter((f) => /^batch-\d+\.json$/.test(f)).sort()) {
        const data = JSON.parse(fs.readFileSync(path.join(paths.partsDir, f), "utf8"));
        partsBatches.push({ file: f, kind: data.kind, count: (data.verdicts || data.records || []).length, at: data.at });
      }
    }
  } catch { /* 无 parts */ }
  ok(res, {
    outDir,
    runName,
    meta,
    statistics: readJson(paths.statistics),
    relations: readJsonl(paths.relations),
    groups: readJsonl(paths.groups),
    candidatesCount: readJsonl(paths.candidates).length,
    review: reviewSummary(outDir, runName),
    partsBatches,
    files: {
      audit: fs.existsSync(paths.audit),
      review: fs.existsSync(paths.review),
      candidates: fs.existsSync(paths.candidates),
      preview: fs.existsSync(path.join(outDir, "prompts-preview.md")),
    },
  });
}

// ---------------------------------------------------------------------------
// 服务端目录浏览（前端选择弹窗）
// ---------------------------------------------------------------------------

function listDir(body, res) {
  let dir = String(body.dir || "").trim();
  const mode = body.mode === "file" ? "file" : "dir";
  const wanted = dir;
  // file 模式同时识别两种输入：-chunk-knowledge.jsonl（阶段 A）与 -knowledge.jsonl（阶段 B）
  if (!dir) dir = process.env.HOME || path.join(__dirname, "..", ".."); // 空起始目录 → 主目录（原实现返回空列表，弹窗空白）
  while (dir) {
    try {
      const names = fs.readdirSync(dir, { withFileTypes: true });
      const dirs = names.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort((a, b) => a.localeCompare(b)).slice(0, 60);
      const knowledgeFiles = names
        .filter((e) => e.isFile() && (isKnowledgeFile(e.name) || isChunkKnowledgeFile(e.name)))
        .map((e) => e.name)
        .sort()
        .slice(0, 60);
      const parent = path.dirname(dir) === dir ? "" : path.dirname(dir);
      return ok(res, { dir, parent, dirs, knowledgeFiles, fallback: wanted !== dir });
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent; // 无效路径向上回退
    }
  }
  ok(res, { dir: "", parent: "", dirs: [], knowledgeFiles: [], fallback: true });
}

// ---------------------------------------------------------------------------
// 模型设置迁移：检测同级项目的 state.json，按槽位映射导入 models
// （本项目槽位 = primary/judge；来源项目可能是 md-chunks-factual / chunks-q-factual /
//   q-a-factual / md-q 等，models 键名类似但 maxTokens/temperature 各异，逐字段拷贝）
// ---------------------------------------------------------------------------

const MODEL_IMPORT_FIELDS = ["name", "provider", "endpoint", "apiKey", "modelId", "modelName", "temperature", "maxTokens"];

function findModelSources() {
  const parent = path.join(__dirname, "..", "..");
  const self = path.resolve(path.join(__dirname, ".."));
  const out = [];
  let names;
  try {
    names = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of names) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const projectDir = path.join(parent, ent.name);
    if (path.resolve(projectDir) === self) continue; // 跳过本项目自身
    for (const rel of ["server/state.json", "state.json"]) {
      const statePath = path.join(projectDir, rel);
      let parsed;
      try {
        if (!fs.statSync(statePath).isFile()) continue;
        parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
      } catch {
        continue; // 无 state.json 或坏 JSON：跳过该项目
      }
      const s = parsed && parsed.settings ? parsed.settings : parsed;
      const models = s && typeof s === "object" ? s.models : null;
      const summary = {};
      for (const [k, m] of Object.entries(models && typeof models === "object" ? models : {})) {
        if (!m || typeof m !== "object") continue;
        summary[k] = {
          name: String(m.name || ""),
          provider: String(m.provider || ""),
          endpoint: String(m.endpoint || ""),
          modelId: String(m.modelId || m.modelName || ""),
          temperature: m.temperature,
          maxTokens: m.maxTokens,
          hasApiKey: !!m.apiKey, // Key 只回传有无，不回传内容；导入时服务端本地读取
        };
      }
      if (Object.keys(summary).length) out.push({ project: ent.name, statePath, models: summary });
      break;
    }
  }
  out.sort((a, b) => a.project.localeCompare(b.project));
  return out;
}

function importModels(body) {
  const statePath = String(body.statePath || "").trim();
  const mapping = body.mapping && typeof body.mapping === "object" ? body.mapping : {};
  if (!statePath || path.basename(statePath) !== "state.json") throw new Error("statePath 必须指向某个项目的 state.json");
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch (e) {
    throw new Error(`读取来源 state.json 失败：${e.message}`);
  }
  const srcSettings = parsed && parsed.settings ? parsed.settings : parsed;
  const srcModels = srcSettings && typeof srcSettings === "object" ? srcSettings.models : null;
  if (!srcModels || typeof srcModels !== "object") throw new Error("来源 state.json 中没有 models 配置");
  const saved = loadState();
  const imported = {};
  for (const [localKey, srcKeyRaw] of Object.entries(mapping)) {
    const srcKey = String(srcKeyRaw || "").trim();
    const localModel = saved.settings.models && saved.settings.models[localKey];
    const srcModel = srcModels[srcKey];
    if (!localModel || !srcModel || typeof srcModel !== "object") continue;
    for (const f of MODEL_IMPORT_FIELDS) {
      if (srcModel[f] !== undefined && srcModel[f] !== null && srcModel[f] !== "") localModel[f] = srcModel[f];
    }
    imported[localKey] = srcKey;
  }
  if (!Object.keys(imported).length) throw new Error("没有可导入的模型槽位（mapping 与来源 models 的键不匹配）");
  saveState({ settings: saved.settings });
  return { settings: saved.settings, imported };
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  if (!pathname.startsWith("/api/")) {
    return serveStatic(pathname, res);
  }

  let body = {};
  if (req.method === "POST") {
    try {
      body = await readBody(req);
    } catch (e) {
      return fail(res, 400, e);
    }
  }

  try {
    switch (pathname) {
      case "/api/info":
        return ok(res, { providers: MODEL_PROVIDERS, port: PORT, defaults: { modes: ["within-document", "cross-document"], decisions: ["explicit", "derived", "hypothesis", "rejected"] } });

      case "/api/about":
        return ok(res, { flow: flowDescription(), port: PORT });

      case "/api/settings":
        if (req.method === "GET") return ok(res, { settings: loadState().settings });
        saveState({ settings: sanitizeSettings({ ...loadState().settings, ...(body.settings || {}) }) });
        return ok(res, { settings: loadState().settings });

      case "/api/scan": {
        const entries = body.mode === "files" ? scanFiles(String(body.files || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean), body.outputDir) : scanRoot(String(body.root || "").trim());
        return ok(res, { entries, total: entries.length });
      }

      case "/api/preview-population": {
        const mode = body.mode === "cross-document" ? "cross-document" : "within-document";
        const inputs = normalizeInputs(body.files);
        if (!inputs.length) return fail(res, 400, "请先选择 -knowledge.jsonl 输入");
        const saved = loadState();
        const preview = previewPopulation({ inputs, mode, settings: sanitizeSettings({ ...saved.settings, ...(body.settings || {}) }) });
        if (preview.error) return fail(res, 400, preview.error);
        return ok(res, { preview });
      }

      case "/api/process":
        if (body.async === false) {
          // 同步模式（CLI 调试用）：直接运行并等待
          const mode = body.mode === "cross-document" ? "cross-document" : "within-document";
          const inputs = normalizeInputs(body.files);
          const saved = loadState();
          const settings = sanitizeSettings({ ...saved.settings, ...(body.settings || {}) });
          const runName = String(body.runName || "").trim() || defaultRunName(inputs, mode);
          const outDir = String(body.outDir || "").trim() || defaultKgOutDir(inputs, mode);
          const result = await runKnowledgeGroups({ inputs, mode, outDir, runName, settings, force: body.force === true, log: (l) => console.log(l) });
          return ok(res, { result });
        }
        return startProcess(body, res);

      case "/api/job-status": {
        const job = current && current.jobId === body.jobId ? current : null;
        if (!job) return fail(res, 404, "job 不存在或已被新任务替换");
        const since = Number(body.logSince) || 0;
        return ok(res, {
          done: job.done,
          stopped: job.stopped,
          logs: job.logs.slice(since),
          logTotal: job.logs.length,
          lastLog: job.lastLog,
          progress: job.progress,
          result: job.result,
          error: job.error,
          elapsedSec: Math.round((Date.now() - job.startedAt) / 1000),
        });
      }

      case "/api/stop": {
        const job = current;
        if (!job) return fail(res, 404, "没有运行中的任务");
        job.stopped = true;
        job.abort.abort();
        return ok(res, { stopping: true });
      }

      case "/api/status":
        return ok(res, { busy, jobId: current && current.jobId, done: current && current.done, lastLog: current && current.lastLog, elapsedSec: current ? Math.round((Date.now() - current.startedAt) / 1000) : 0 });

      case "/api/test-model":
        return ok(res, await testModel(body.model || {}));

      case "/api/import-models/sources":
        return ok(res, { projects: findModelSources() });

      case "/api/import-models":
        return ok(res, importModels(body));

      case "/api/list-models":
        return ok(res, await listModels(body.model || {}));

      case "/api/preflight":
        return ok(res, await preflightModel(body.model || {}, { timeoutMs: 30000 }));

      case "/api/list-dir":
        return listDir(body, res);

      case "/api/prompts":
        return ok(res, { prompts: listPromptLibrary(loadState().settings) });

      case "/api/prompt-preview": {
        const mode = body.mode === "cross-document" ? "cross-document" : "within-document";
        const inputs = normalizeInputs(body.files);
        if (!inputs.length) return fail(res, 400, "请先选择 -knowledge.jsonl 输入");
        const saved = loadState();
        const settings = sanitizeSettings({ ...saved.settings, ...(body.settings || {}) });
        const preview = buildPromptPreview({ inputs, mode, settings, stage1Path: String(body.stage1Path || "").trim() || undefined });
        if (preview.error) return fail(res, 400, preview.error);
        const outDir = String(body.outDir || "").trim();
        const file = outDir ? writePreviewFile(outDir, preview.markdown) : "";
        return ok(res, { markdown: preview.markdown, file });
      }

      case "/api/browse":
        return browseRun(body, res);

      case "/api/stage1-pairs": {
        // 零 LLM：读取阶段 A 保留对清单（跨 chunk 综合发现前先看有哪些对可处理）
        const stage1 = loadStage1RetainedPairs(String(body.stage1Path || "").trim());
        if (stage1.error) return fail(res, 400, stage1.error);
        const filter = {};
        if (Number(body.lowestSimilarity) > 0) filter.lowestSimilarity = Number(body.lowestSimilarity);
        if (Number(body.topSimilarity) > 0) filter.topSimilarity = Number(body.topSimilarity);
        if (Number(body.limit) > 0) filter.limit = Number(body.limit);
        const selected = selectStage1Pairs(stage1.pairs, filter);
        // bundle 可用性预检（输入文件未给时跳过）
        let bundleAvailable = null;
        const inputs0 = normalizeInputs(body.files || []);
        if (inputs0.length) {
          const data = loadChunkBundles(inputs0);
          if (!data.error) {
            bundleAvailable = {
              total: selected.length,
              available: selected.filter((p) => data.bundlesByKey.has(p.chunkKeyA) && data.bundlesByKey.has(p.chunkKeyB)).length,
            };
          }
        }
        return ok(res, {
          stage1Path: stage1.retainedPath,
          totalPairs: stage1.pairs.length,
          selectedCount: selected.length,
          bundleAvailable,
          pairs: selected.map((p) => ({
            pairId: p.pairId,
            chunkA: p.chunkA,
            chunkB: p.chunkB,
            documentA: p.documentA,
            documentB: p.documentB,
            chapterA: p.chapterA,
            chapterB: p.chapterB,
            similarity: p.similarity,
            connectionBasis: p.connectionBasis,
            reason: p.stage1Reason,
          })),
        });
      }

      case "/api/review": {
        const outDir = String(body.outDir || "").trim();
        const runName = String(body.runName || "").trim() || path.basename(outDir).replace(/(-kg|-knowledge-groups)$/i, "");
        const result = applyManualReview({ outDir, runName, kind: body.kind, id: body.id, action: body.action, note: body.note });
        if (!result.ok) return fail(res, 400, result.error);
        return ok(res, { review: reviewSummary(outDir, runName, body.kind) });
      }

      case "/api/open-dir": {
        const dir = String(body.dir || "").trim();
        if (!dir) return fail(res, 400, "缺少 dir");
        const bin = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
        const args = process.platform === "win32" ? ["/c", "start", "", dir] : [dir];
        spawn(bin, args, { detached: true, stdio: "ignore" }).unref();
        return ok(res, { opened: dir });
      }

      default:
        return fail(res, 404, `未知 API：${pathname}`);
    }
  } catch (e) {
    return fail(res, 500, e);
  }
});

function flowDescription() {
  return [
    "阶段 A：读取上游 md-chunks-factual 的 -chunk-knowledge.jsonl（chunk 整体概括），词法/语义初筛 + LLM 判定保留对（retain/reject/uncertain）",
    "阶段 B 新主流程（Stage 2–5 跨 chunk 综合知识点发现）：读取 Stage 1 保留对 + 双方 -knowledge.jsonl 完整知识包（整体概括 + 全部单块知识点 + 数学目标）",
    "Stage 2+3：每对一次性输入双方完整 inventory，识别真实跨 chunk 桥接主题（共同变量/机制/驱动/方法/互补/约束）并完成二次筛选（retain/reject/uncertain）",
    "Stage 4：以桥接主题为引导生成 0..N 个跨 chunk 综合知识点候选（双侧贡献必须可追溯到具体 K 节点；反事实检验）",
    "Stage 5：独立 judge 七维度审核 + 硬性条件（非拼接/双侧实质贡献/科学正确），revise 至多修订一轮重审终局；合格知识点写入 qualified-knowledge.jsonl",
    "旧节点级全局配对流程保留为兼容/探索模式：知识点标准化 → 候选总体 → 三通道统计抽样 → LLM 成对验证 → 关系图 → 3–5 节点组整合验证",
    "产物与审计：阶段 A 在 chunk-pairing/；Stage 2–5 在 cross-chunk-synthesis/（assessments/candidates/verdicts/qualified/rejected + statistics + audit + review）；旧模式在根目录 relations/groups/candidates",
    "断点续跑：内容寻址缓存（inventoryHash + promptMd5 + 模型签名 + 策略版本），人工审阅状态 review-state.json 重跑不覆盖",
  ];
}

function serveStatic(pathname, res) {
  let file = pathname === "/" ? "/index.html" : pathname;
  const resolved = path.normalize(path.join(WEB_DIR, file));
  if (!resolved.startsWith(WEB_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("Not Found");
    }
    res.writeHead(200, { "content-type": MIME[path.extname(resolved)] || "application/octet-stream" });
    res.end(data);
  });
}

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`✗ 端口 ${PORT} 已被占用，可通过 PORT=xxxx npm start 更换端口。`);
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, () => {
  console.log(`chunks-knowledge-groups 已启动：http://localhost:${PORT}`);
  console.log(`状态文件：${path.join(__dirname, "state.json")}（含模型 API Key，勿提交）`);
});

module.exports = { server, PORT, nowIso };
