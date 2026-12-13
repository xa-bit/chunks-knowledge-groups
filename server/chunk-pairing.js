"use strict";

/**
 * 阶段 A：chunk 配对筛选（Summary-based Chunk Pairing with Similarity Filtering
 * and Dynamic Degree Caps，2026-12 架构升级）。
 *
 * 与阶段 B（知识点配对，pipeline.js）的关系：阶段 A 只用每个 chunk 的整体知识概括
 * （holisticKnowledgePoint）筛选"值得进入详细知识点关系分析"的 chunk 对；阶段 B 才读取
 * 保留对内部的 knowledge[] 明细做节点级验证。本阶段不做、也不证明具体科学关系。
 *
 * 核心机制（设计 §3–§6）：
 * - 全组合相似度：embeddings 优先（OpenAI 兼容 /embeddings，按概括哈希缓存），
 *   未配置自动退回词法 jaccard；阈值 τ 分高/低池（高池先审，低池随机无放回探索）。
 * - 动态配额：pairCap = min(候选数, ⌈ρ·min(Ca,Cb)⌉)；
 *   单 chunk 出现上限 maxDeg = min(对侧 chunk 数, max(1, ⌈γ·pairCap/本侧 chunk 数⌉))。
 *   保留组达 pairCap 即停；chunk 出现数达上限（>= 即时判断）→ 剩余涉及候选全部剪枝。
 * - 教材内/教材间统一算法与提示词；完全相同源 chunk（contentHash 相同）跳过。
 * - LLM 判断只输入两段整体概括（retain / reject / uncertain）；判定按内容哈希缓存，
 *   重跑续跑不重复计费（重放确定性：同 seed + 同缓存 → 同结果）。
 * - 停止原因区分：retained_pair_cap_reached / eligible_candidates_exhausted /
 *   chunk_degree_caps_exhausted / low_similarity_budget_exhausted / stopped_by_user。
 */

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { storePool } = require("./cachestore");
const { loadChunkInputs } = require("./chunk-input");
const { mulberry32, seedFromString, shortHash, batchesOf } = require("./kgutil");
const { normText } = require("./kgutil");
const { embedNodes, cosineSimilarity } = require("./similarity");
const { chatCompletion, newTokenStats } = require("./llm");
const { CHUNK_PAIR_RETENTION_PROMPT_EN, extractJson, jsonBlock, fillTemplate } = require("./prompts");
const { clip, nowIso } = require("./util");

const CACHE_VERSION = 1;
/** 词法回退时的阈值缩放：cosine τ=0.35 ≈ 词法 jaccard 0.07 量级 */
const LEXICAL_THRESHOLD_SCALE = 0.2;
const CHUNK_PAIR_BATCH_MAX = 24;

function md5(s) {
  return createHash("md5").update(String(s)).digest("hex");
}

function modelSignature(model) {
  const m = model || {};
  return md5(JSON.stringify({ endpoint: m.endpoint || "", modelId: m.modelId || "", temperature: m.temperature ?? null, maxTokens: m.maxTokens ?? null }));
}

// ---------------------------------------------------------------------------
// 配额公式（设计 §5）
// ---------------------------------------------------------------------------

/** 每个教材组合的保留配对总上限：P = min(候选数, ⌈ρ·min(Ca,Cb)⌉) */
function pairCapOf(ca, cb, rho, candidateTotal) {
  const cap = Math.ceil((Number(rho) || 1.5) * Math.min(ca, cb));
  return Math.max(1, Math.min(candidateTotal, cap));
}

/** 单 chunk 出现次数上限：M_x = min(对侧可配数, max(1, ⌈γ·P/C_x⌉)) */
function degreeCapOf(pairCap, sideCount, otherSideCount, gamma) {
  const byGamma = Math.max(1, Math.ceil((Number(gamma) || 1.5) * (pairCap / Math.max(1, sideCount))));
  return Math.max(1, Math.min(otherSideCount, byGamma));
}

// ---------------------------------------------------------------------------
// 相似度：embeddings 优先（缓存），词法回退
// ---------------------------------------------------------------------------

/**
 * 为全部 chunk 概括构建相似度函数与有效阈值。
 * @returns {simOf(a,b), source, tau, embedFailed}
 */
async function buildSimilarity(chunks, settings, { cacheDir, log = () => {} } = {}) {
  const emb = settings.embeddings || {};
  let simOf = null;
  let source = "lexical:jaccard";
  let tau = Number(settings.chunkPairing.similarityThreshold) || 0.35;

  if (emb.enabled && emb.endpoint && emb.modelId) {
    const vectors = await embedHolistics(chunks, emb, { cacheDir, log });
    if (vectors) {
      simOf = (a, b) => cosineSimilarity(vectors.get(a.chunkKey), vectors.get(b.chunkKey)) ?? 0;
      source = `embeddings:${emb.modelId}`;
    } else {
      log("  embeddings 不可用，退回词法 jaccard");
    }
  }
  if (!simOf) {
    const tokenSets = new Map(chunks.map((c) => [c.chunkKey, tokenSetOfHolistic(c)]));
    simOf = (a, b) => jaccard(tokenSets.get(a.chunkKey), tokenSets.get(b.chunkKey));
    tau = Math.max(0.005, Math.round(tau * LEXICAL_THRESHOLD_SCALE * 1000) / 1000);
    log(`  相似度源：词法 jaccard（τ 自动缩放为 ${tau}）`);
  } else {
    log(`  相似度源：${source}（τ = ${tau}）`);
  }
  return { simOf, source, tau };
}

/** token 集：整体概括 + 关键概念（先分词再过滤） */
function tokenSetOfHolistic(chunk) {
  const text = `${chunk.holistic} ${chunk.keyConcepts.join(" ")}`.toLowerCase();
  return new Set(text.split(/[^a-z0-9\u4e00-\u9fff]+/i).filter((x) => x.length >= 3));
}

function jaccard(a, b) {
  if (!a || !b || !a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** 概括 embeddings（按 内容哈希+模型 落盘缓存，重跑零成本） */
async function embedHolistics(chunks, cfg, { cacheDir, log = () => {} } = {}) {
  const cacheFile = path.join(cacheDir || ".", `embeddings-${shortHash(cfg.modelId + (cfg.endpoint || ""), 10)}.json`);
  let store = {};
  try {
    store = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  } catch { /* 无缓存 */ }
  const pending = chunks.filter((c) => !store[c.holisticHash]);
  if (pending.length) {
    const pseudo = pending.map((c) => ({ nodeId: c.chunkKey, proposition: c.holistic }));
    const vectors = await embedNodes(pseudo, { ...cfg, enabled: true }, { onLog: log });
    if (!vectors) return null;
    for (const c of pending) store[c.holisticHash] = Array.from(vectors.get(c.chunkKey) || []);
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(store), "utf8");
    } catch { /* 缓存写失败不阻塞 */ }
  }
  const out = new Map();
  for (const c of chunks) {
    const v = store[c.holisticHash];
    if (Array.isArray(v) && v.length) out.set(c.chunkKey, Float32Array.from(v));
  }
  return out.size === chunks.length ? out : (out.size ? out : null);
}

// ---------------------------------------------------------------------------
// 判定缓存（内容键：双概括哈希 + prompt + 模型，与教材组合无关可跨组合复用）
// ---------------------------------------------------------------------------

function decisionCacheKey(chunkA, chunkB, promptTemplate, model) {
  const [ha, hb] = [chunkA.holisticHash, chunkB.holisticHash].sort();
  return createHash("sha1")
    .update(JSON.stringify({ v: CACHE_VERSION, prompt: md5(promptTemplate), model: modelSignature(model), a: ha, b: hb }))
    .digest("hex");
}

// 判定缓存：合并为 <cacheDir>/verdicts.jsonl（统一目录约定，不再产生 cp-<key>.json 单文件；
// 旧单文件只读兼容，新写入一律进合并文件）
const decisionCacheStores = storePool();

function loadDecisionCache(cacheDir, key) {
  if (!key) return null; // 双保险：无内容键不读缓存（防跨内容误命中）
  try {
    const rec = decisionCacheStores(cacheDir, "verdicts.jsonl", "cacheKey").get(key);
    return rec && rec.verdict ? rec.verdict : null;
  } catch {
    return null;
  }
}

function saveDecisionCache(cacheDir, key, verdict) {
  if (!key) return; // 双保险：无内容键不写缓存
  try {
    decisionCacheStores(cacheDir, "verdicts.jsonl", "cacheKey").put({ cacheKey: key, verdict });
  } catch { /* 缓存写失败不影响主流程 */ }
}

// ---------------------------------------------------------------------------
// LLM 批量判定（retain / reject / uncertain；只输入两段整体概括）
// ---------------------------------------------------------------------------

const DECISIONS = ["retain", "reject", "uncertain"];
const CONNECTION_BASES = ["shared_process", "shared_variable", "driver_response", "model_process", "complementary_focus", "methodological_connection", "other"];

function pairPayload(c) {
  return {
    pair_id: c.pairId,
    summary_a: { summary: clip(c.a.holistic, 1500) },
    summary_b: { summary: clip(c.b.holistic, 1500) },
  };
}

/** 单批候选 → 判定数组（缓存命中直接出，未命中走 LLM；llm_error 候选返回原样标记） */
async function decideCandidates(cands, ctx) {
  const out = new Map();
  const pending = [];
  for (const c of cands) {
    const cached = loadDecisionCache(ctx.cacheDir, c._cacheKey);
    if (cached && DECISIONS.includes(cached.decision)) {
      out.set(c.pairId, { ...cached, fromCache: true });
      ctx.cacheHits++;
    } else {
      pending.push(c);
    }
  }
  if (!pending.length) return out;

  const maxAttempts = Math.max(1, Number(ctx.settings.chunkPairing.maxRetriesPerBatch) || 2);
  let parsed = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (ctx.signal && ctx.signal.aborted) throw new Error("已停止");
    try {
      const prompt = fillTemplate(CHUNK_PAIR_RETENTION_PROMPT_EN, { candidate_pairs: jsonBlock(pending.map(pairPayload)) });
      const reply = await chatCompletion(ctx.model, prompt, {
        timeoutMs: 600000,
        retries: 0,
        tokens: ctx.tokens,
        stage: "chunk_pairing",
        signal: ctx.signal,
      });
      const json = extractJson(reply);
      if (!json || !Array.isArray(json.pair_verdicts)) throw new Error("输出缺少 pair_verdicts 数组");
      const byId = new Map(json.pair_verdicts.map((v) => [String(v && v.pair_id || ""), v]));
      for (const c of pending) {
        if (!byId.has(c.pairId)) throw new Error(`缺少 ${c.pairId} 的判定（触发整批重试）`);
      }
      parsed = byId;
      break;
    } catch (e) {
      lastErr = e;
      if (attempt < maxAttempts && !(ctx.signal && ctx.signal.aborted)) await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  if (!parsed) {
    ctx.llmErrors += pending.length;
    ctx.log(`  chunk 配对判定批次失败（${pending.length} 对标记 llm_error，不阻塞后续批次）：${clip(String(lastErr && lastErr.message || lastErr), 160)}`);
    for (const c of pending) out.set(c.pairId, { decision: "llm_error", fromCache: false });
    return out;
  }

  for (const c of pending) {
    const v = parsed.get(c.pairId) || {};
    let decision = String(v.decision || "").toLowerCase();
    if (!DECISIONS.includes(decision)) decision = "uncertain"; // 末次尝试兜底：不强迫二元判断
    const basis = Array.isArray(v.connection_basis)
      ? v.connection_basis.map((x) => String(x || "").trim()).filter((x) => CONNECTION_BASES.includes(x)).slice(0, 4)
      : [];
    const verdict = { decision, connectionBasis: basis, reason: clip(String(v.reason || ""), 300) };
    if (decision !== "llm_error") saveDecisionCache(ctx.cacheDir, c._cacheKey, verdict);
    out.set(c.pairId, verdict);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 单个教材组合的配对流程
// ---------------------------------------------------------------------------

/**
 * @param {Object} combo { bookA, bookB, within:bool }（within 时 bookA === bookB）
 * @returns 组合结果 { records[], retained[], stopReason, caps, pools, degrees, checks }
 */
async function runBookCombo(combo, ctx) {
  const A = combo.bookA.chunks;
  const B = combo.within ? combo.bookA.chunks : combo.bookB.chunks;
  const label = combo.within ? `${combo.bookA.documentId}（教材内）` : `${combo.bookA.documentId} × ${combo.bookB.documentId}`;

  // ---- 候选空间：全组合 − 完全相同源 chunk ----
  const cands = [];
  const duplicatePairs = [];
  const seenPair = new Set();
  for (let i = 0; i < A.length; i++) {
    const jStart = combo.within ? i + 1 : 0;
    for (let j = jStart; j < B.length; j++) {
      const a = A[i];
      const b = B[j];
      if (a.chunkKey === b.chunkKey) continue;
      const pairKey = [a.chunkKey, b.chunkKey].sort().join("::");
      if (seenPair.has(pairKey)) continue;
      seenPair.add(pairKey);
      const base = { pairKey, pairId: "CP-" + createHash("sha1").update(pairKey).digest("hex").slice(0, 12), a, b };
      if (a.contentHash && b.contentHash && a.contentHash === b.contentHash) {
        duplicatePairs.push({ ...base, sim: null, band: "duplicate" }); // 完全相同源 chunk：跳过并留档（design §3.4/§11）
        continue;
      }
      const sim = Math.round((ctx.simOf(a, b) || 0) * 10000) / 10000;
      const cand = { ...base, sim, band: sim >= ctx.tau ? "high" : "low" };
      cand._cacheKey = decisionCacheKey(a, b, ctx.promptTemplate, ctx.model); // 内容键：双概括哈希 + prompt + 模型
      cands.push(cand);
    }
  }

  // ---- 配额（design §5）----
  const ca = A.length;
  const cb = combo.within ? A.length : B.length;
  const pairCap = pairCapOf(ca, cb, ctx.settings.chunkPairing.pairDensity, cands.length);
  const maxDegA = degreeCapOf(pairCap, ca, combo.within ? ca - 1 : cb, ctx.settings.chunkPairing.degreeRelaxation);
  const maxDegB = combo.within ? maxDegA : degreeCapOf(pairCap, cb, ca, ctx.settings.chunkPairing.degreeRelaxation);

  // ---- 分池：高池按相似度降序（平局用种子随机打破）；低池种子洗牌（随机无放回探索）----
  const rand = mulberry32((ctx.seedNum ^ seedFromString(label)) >>> 0);
  const high = cands.filter((c) => c.band === "high").sort((x, y) => y.sim - x.sim || rand() - rand());
  const low = cands.filter((c) => c.band === "low");
  for (let i = low.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [low[i], low[j]] = [low[j], low[i]];
  }

  // ---- 动态度数状态 ----
  const degree = new Map(); // chunkKey → 当前（含批内预留）出现数
  const degOf = (k) => degree.get(k) || 0;
  const retained = [];
  let lowChecks = 0;
  let lowBudgetExhausted = false;
  let aborted = false;

  const markPruned = (c, reason, method) => {
    c._final = { status: "pruned", llmDecision: "not_checked", pruneReason: reason, method };
  };

  /** 处理一个队列（method: threshold | random）；返回是否因配额/中止提前结束 */
  const processQueue = async (queue, method) => {
    let idx = 0;
    const budget = method === "random" ? Number(ctx.settings.chunkPairing.maxLowSimilarityChecks) || 0 : 0;
    while (idx < queue.length) {
      if (ctx.signal && ctx.signal.aborted) { aborted = true; return; }
      if (retained.length >= pairCap) return;

      // 计划一批：弹栈检查饱和（>= 即时剪枝），预留批内度数防止批内超额
      const batch = [];
      let budgetBreak = false;
      while (idx < queue.length && batch.length < ctx.batchSize) {
        const c = queue[idx++];
        if (c._final) continue;
        if (degOf(c.a.chunkKey) >= maxDegA || degOf(c.b.chunkKey) >= maxDegB) {
          markPruned(c, "degree_cap", method);
          continue;
        }
        if (method === "random" && budget > 0 && lowChecks >= budget) {
          budgetBreak = true;
          break; // 预算已尽：余下低池候选按 not_checked 留档
        }
        // 批内预留（design §六：并发/批内不能超配额）；低池送判即计预算
        degree.set(c.a.chunkKey, degOf(c.a.chunkKey) + 1);
        degree.set(c.b.chunkKey, degOf(c.b.chunkKey) + 1);
        c._reserved = true;
        if (method === "random") lowChecks++;
        batch.push(c);
      }
      if (budgetBreak) lowBudgetExhausted = true;
      if (!batch.length) {
        if (budgetBreak) return; // 预算耗尽：余下低池候选统一按 not_checked 留档
        continue; // 本轮全是饱和剪枝，游标已推进，继续弹栈
      }

      // 判定（缓存优先）
      const verdicts = await decideCandidates(batch, ctx);
      for (const c of batch) {
        // 配额即时检查（design §六 Step 4/6：不能等批尾，否则批内超额保留）
        if (retained.length >= pairCap) {
          if (c._reserved) { // 未及应用的已判定候选：释放预留，按 not_checked 留档
            degree.set(c.a.chunkKey, degOf(c.a.chunkKey) - 1);
            degree.set(c.b.chunkKey, degOf(c.b.chunkKey) - 1);
            c._reserved = false;
          }
          c._final = { status: "pending", llmDecision: "not_checked", method, pruneReason: "target_reached" };
          continue;
        }
        const v = verdicts.get(c.pairId) || { decision: "llm_error" };
        if (v.decision === "retain") {
          // 预留转正式；即时饱和检查由后续弹栈完成
          c._final = { status: "retained", llmDecision: "retain", method, connectionBasis: v.connectionBasis || [], reason: v.reason || "", fromCache: !!v.fromCache };
          retained.push(c);
        } else {
          // 非 retain：释放预留度数
          degree.set(c.a.chunkKey, degOf(c.a.chunkKey) - 1);
          degree.set(c.b.chunkKey, degOf(c.b.chunkKey) - 1);
          c._reserved = false;
          if (v.decision === "llm_error") {
            c._final = { status: "pending", llmDecision: "llm_error", method };
          } else {
            c._final = { status: v.decision === "reject" ? "llm_rejected" : "llm_uncertain", llmDecision: v.decision, method, connectionBasis: v.connectionBasis || [], reason: v.reason || "", fromCache: !!v.fromCache };
          }
        }
        ctx.onBatch && ctx.onBatch({ combo: label, method, verdict: c._final });
      }
      if (retained.length >= pairCap) return;
    }
  };

  await processQueue(high, "threshold");
  if (!aborted && retained.length < pairCap) await processQueue(low, "random");

  // ---- 未触达候选的终态归类 ----
  const capReached = retained.length >= pairCap;
  let saturationBlocked = 0;
  for (const c of cands) {
    if (c._final) continue;
    const blockedByCap = degOf(c.a.chunkKey) >= maxDegA || degOf(c.b.chunkKey) >= maxDegB;
    if (blockedByCap) saturationBlocked++;
    c._final = {
      status: "pending",
      llmDecision: "not_checked",
      method: c.band === "high" ? "threshold" : "random",
      pruneReason: capReached ? "target_reached" : lowBudgetExhausted && c.band === "low" ? "low_similarity_budget" : blockedByCap ? "degree_cap" : "not_reached",
    };
  }

  // ---- 停止原因（design §六 Step 6：三态 + 预算 + 中止）----
  let stopReason;
  if (aborted) stopReason = "stopped_by_user";
  else if (capReached) stopReason = "retained_pair_cap_reached";
  else if (lowBudgetExhausted) stopReason = "low_similarity_budget_exhausted";
  else if (saturationBlocked > 0) stopReason = "chunk_degree_caps_exhausted";
  else stopReason = "eligible_candidates_exhausted";

  const records = [
    ...cands.map((c) => ({ ...c })),
    ...duplicatePairs.map((d) => ({ ...d, _final: { status: "pruned", llmDecision: "not_checked", pruneReason: "duplicate", method: "-" } })),
  ];
  const checked = records.filter((r) => r._final && ["retained", "llm_rejected", "llm_uncertain"].includes(r._final.status)).length;
  return {
    label,
    within: combo.within,
    documentA: combo.bookA.documentId,
    documentB: combo.within ? combo.bookA.documentId : combo.bookB.documentId,
    records,
    retained,
    stopReason,
    caps: { ca, cb, pairCap, maxDegA, maxDegB, tau: ctx.tau, candidates: cands.length, duplicatesSkipped: duplicatePairs.length, poolHigh: high.length, poolLow: low.length },
    degrees: { a: degreeDist(A, degree), b: degreeDist(B, degree) },
    checks: { checked, cacheHits: records.filter((r) => r._final && r._final.fromCache).length, lowChecks },
  };
}

function degreeDist(chunks, degree) {
  const dist = { saturated: 0, total: 0 };
  for (const c of chunks) {
    const d = degree.get(c.chunkKey) || 0;
    dist.total += d;
    if (d > 0) dist[d] = (dist[d] || 0) + 1;
  }
  return dist;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 阶段 A 主流程。
 * @param {Object} p { inputs, mode, outDir, runName, settings, force, signal, log, onProgress, onBatch }
 */
async function runChunkPairing(p) {
  const { inputs, mode, settings, log = () => {}, onProgress = () => {}, signal } = p;
  const startedAt = Date.now();
  const outDir = p.outDir;
  const runName = p.runName || path.basename(outDir).replace(/-cp$/i, "");
  const cpSettings = settings.chunkPairing;
  const tokens = newTokenStats();
  const seedNum = seedFromString(String(settings.sampling && settings.sampling.randomSeed || "20261213"));
  const seed = String(settings.sampling && settings.sampling.randomSeed || "20261213");

  log(`阶段 A · chunk 配对：${mode === "cross-document" ? "教材间" : "教材内"} · seed ${seed} · τ ${cpSettings.similarityThreshold} · ρ ${cpSettings.pairDensity} · γ ${cpSettings.degreeRelaxation}`);
  log(`输入：${inputs.map((i) => path.basename(i.inputPath)).join(", ")}`);

  // ---- 输入 ----
  onProgress({ stage: "loading" });
  const data = loadChunkInputs(inputs, { mode });
  if (data.error) throw new Error(data.error);
  for (const d of data.documents) {
    log(`  文档 ${d.documentId}：${d.stats.chunkRowCount} 行 / 有效 chunk ${d.stats.eligibleChunks}${d.stats.emptyHolistic ? `（${d.stats.emptyHolistic} 缺整体概括跳过）` : ""}${d.stats.failedOrSkipped ? ` / 失败跳过 ${d.stats.failedOrSkipped}` : ""}`);
  }
  const allChunks = data.chunks;
  if (!allChunks.length) throw new Error("无有效 chunk（全部缺整体概括）");

  // ---- 相似度源 ----
  onProgress({ stage: "similarity" });
  // 判定与 embeddings 缓存为项目级共享（内容键 = 概括哈希 + prompt + 模型签名），
  // 跨运行/跨教材组合复用（design §11）：同 outDir 重跑、不同 outDir 同书重跑都命中。
  const cacheDir = path.join(__dirname, "cache", "chunk-pairs");
  fs.mkdirSync(cacheDir, { recursive: true });
  const { simOf, source, tau } = await buildSimilarity(allChunks, settings, { cacheDir, log });

  // ---- 教材组合 ----
  const combos = [];
  if (mode === "within-document") {
    combos.push({ bookA: data.documents[0], within: true });
  } else {
    for (let i = 0; i < data.documents.length; i++) {
      for (let j = i + 1; j < data.documents.length; j++) combos.push({ bookA: data.documents[i], bookB: data.documents[j], within: false });
    }
  }

  const model = (settings.models && settings.models[cpSettings.modelKey]) || settings.models.primary;
  if (!model || !model.endpoint) throw new Error(`模型未配置：${cpSettings.modelKey}（请在设置页填写接口地址）`);
  const promptTemplate = CHUNK_PAIR_RETENTION_PROMPT_EN; // 缓存键组成（改提示词 → 缓存自动失效）
  const ctx = {
    settings,
    model,
    tokens,
    promptTemplate,
    simOf,
    tau,
    seed,
    seedNum,
    cacheDir,
    log,
    signal,
    batchSize: Math.max(2, Math.min(CHUNK_PAIR_BATCH_MAX, Number(cpSettings.batchSize) || 12)),
    cacheHits: 0,
    llmErrors: 0,
    onBatch: p.onBatch,
  };

  const results = [];
  for (const combo of combos) {
    if (signal && signal.aborted) break;
    onProgress({ stage: "pairing", combo: combo.within ? combo.bookA.documentId : `${combo.bookA.documentId} × ${combo.bookB.documentId}` });
    log(`—— 教材组合 ${results.length + 1}/${combos.length}：${combo.within ? combo.bookA.documentId : `${combo.bookA.documentId} × ${combo.bookB.documentId}`} ——`);
    const r = await runBookCombo(combo, ctx);
    results.push(r);
    log(`  候选 ${r.caps.candidates}（相同源跳过 ${r.caps.duplicatesSkipped}）· 高池 ${r.caps.poolHigh} / 低池 ${r.caps.poolLow} · pairCap ${r.caps.pairCap} · 单chunk上限 ${r.caps.maxDegA}/${r.caps.maxDegB}`);
    log(`  保留 ${r.retained.length} · 已判定 ${r.checks.checked} · 停止：${r.stopReason}`);
  }

  const durationSec = Math.round((Date.now() - startedAt) / 1000);
  const overall = {
    runName,
    mode,
    outDir,
    inputs,
    settings,
    data,
    results,
    seed,
    similarity: { source, tau },
    params: { rho: cpSettings.pairDensity, gamma: cpSettings.degreeRelaxation, batchSize: ctx.batchSize, maxLowSimilarityChecks: cpSettings.maxLowSimilarityChecks, similarityThreshold: cpSettings.similarityThreshold, lexicalScale: LEXICAL_THRESHOLD_SCALE },
    tokens,
    durationSec,
    aborted: !!(signal && signal.aborted),
    startedAt,
  };
  onProgress({ stage: "done" });
  return overall;
}

/** 阶段 A 默认运行名：与阶段 B 同约定（stems 拼接） */
function defaultChunkPairingRunName(inputs, mode) {
  // 运行名去掉上游 md-clean 的 -processed 后缀（与阶段 B defaultRunName 同约定）
  const stems = inputs.map((i) => String(i.stem || "").replace(/-processed$/i, "")).filter(Boolean);
  if (stems.length === 1) return stems[0];
  const joined = stems.join("__").replace(/[^A-Za-z0-9._-]+/g, "-");
  return (joined || `cp-${mode}-${Date.now()}`).slice(0, 120);
}

module.exports = {
  runChunkPairing,
  defaultChunkPairingRunName,
  pairCapOf,
  degreeCapOf,
  decisionCacheKey,
  buildSimilarity,
  jaccard,
  LEXICAL_THRESHOLD_SCALE,
};
