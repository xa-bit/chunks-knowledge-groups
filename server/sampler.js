"use strict";

/**
 * 统计分层混合抽样器（本项目核心之二）。
 *
 * 取代旧项目的"排序 + Top-N 截断"入口。设计要点（迁移指令 §6.3–§6.8）：
 * - 三通道：uniform_random（全空间均匀随机）/ anchor_guided（共享科学锚点随机）/
 *   diversity（相似度分带，保中低相似带预算）。通道比例可配置。
 * - 分层配额：每个非空抽样层最低探索量；剩余预算按 √剩余候选数分配；
 *   动态调整只做有界加权（0.5–2.0），并保留 explorationFloor 的全局随机探索份额，
 *   不把系统退化成按接受率排序的优化器。
 * - 无放回：pairKey 全局去重；已验证 pair（跨轮次/跨运行携带）不重复抽样。
 * - 可复现：固定 seed + 批次派生随机流；同 seed 同配置同验证结果 → 同候选顺序。
 * - 停止条件与统计口径见 stopCheck()/stats()；观察值与估计值严格分开。
 */

const { mulberry32, seedFromString, pairKeyOf, candidateIdOf } = require("./kgutil");
const { jaccardSimilarity, createBander, buildAnchorIndex, sampleAnchorPair, sharedAnchors } = require("./similarity");
const { tokenSet } = require("./nodes");

const CHANNELS = ["uniform_random", "anchor_guided", "diversity"];
const DIVERSITY_BAND_QUOTA = { low: 0.4, medium: 0.3, high: 0.3 }; // diversity 通道内部：保中低相似带预算
const DECISIONS = ["accepted", "hypothesis", "rejected"];

function createSampler({ space, seed, settings, bander, knownPairs = [], similarityFn = null, onLog = () => {} } = {}) {
  const s = settings || {};
  const seedNum = seedFromString(String(seed));
  const weights = s.channelWeights || { uniformRandom: 0.5, anchorGuided: 0.25, diversity: 0.25 };
  const floor = Number.isFinite(s.explorationFloor) ? s.explorationFloor : 0.3;
  const minPerStratum = Number(s.minSamplesPerStratum) || 6;
  const bandsCfg = s.similarityBands;
  const classifyBand = bander || createBander(bandsCfg);

  const tokenSets = new Map(); // nodeId → Set（懒构建）
  const tokenSetOf = (n) => {
    if (!tokenSets.has(n.nodeId)) tokenSets.set(n.nodeId, tokenSet(n));
    return tokenSets.get(n.nodeId);
  };

  const anchorIdx = buildAnchorIndex(space.eligibleNodes || []);

  const state = {
    seed: String(seed),
    batchIndex: 0,
    sampledPairKeys: new Set(),
    strata: new Map(), // key → {count, sampled, accepted, hypothesis, rejected, pending, dynamicFactor}
    channels: new Map(CHANNELS.concat(["carried_over"]).map((c) => [c, { sampled: 0, accepted: 0, hypothesis: 0, rejected: 0 }])),
    bands: new Map(["low", "medium", "high"].map((b) => [b, { sampled: 0, accepted: 0 }])),
    batchHistory: [],
  };
  for (const key of space.stratumKeys) {
    state.strata.set(key, { count: space.strata.get(key).count, sampled: 0, accepted: 0, hypothesis: 0, rejected: 0, pending: 0, dynamicFactor: 1 });
  }

  // ---- 携带已验证 pair（重跑续跑：不重复调用模型，计入覆盖与统计） ----
  for (const kp of knownPairs) {
    const key = String(kp.pairKey || "");
    if (!key || state.sampledPairKeys.has(key)) continue;
    state.sampledPairKeys.add(key);
    const cls = kp.classify || null;
    const stratumKey = cls || classifyByNodes(kp) || null;
    if (stratumKey && state.strata.has(stratumKey)) {
      const st = state.strata.get(stratumKey);
      st.sampled++;
      if (kp.decision === "accepted") st.accepted++;
      else if (kp.decision === "hypothesis") st.hypothesis++;
      else if (kp.decision === "rejected") st.rejected++;
      else st.pending++;
    }
    const ch = state.channels.get(kp.decision ? "carried_over" : "carried_over");
    ch.sampled++;
  }

  function classifyByNodes(kp) {
    if (kp.nodeA && kp.nodeB && space.classifyPair) {
      const cls = space.classifyPair(kp.nodeA, kp.nodeB);
      return cls ? cls.stratumKey : null;
    }
    return null;
  }

  /** 通道有效权重：uniform 不得低于 explorationFloor（剩余份额按原比例分配） */
  function effectiveWeights() {
    const wu = Math.max(Number(weights.uniformRandom) || 0, floor);
    const rest = 1 - wu;
    const wa = Number(weights.anchorGuided) || 0;
    const wd = Number(weights.diversity) || 0;
    const restSum = wa + wd;
    if (restSum <= 0) return { uniform_random: 1, anchor_guided: 0, diversity: 0 };
    return { uniform_random: wu, anchor_guided: (wa / restSum) * rest, diversity: (wd / restSum) * rest };
  }

  /** 按权重整数分配（largest remainder 法） */
  function allocate(weightsObj, total) {
    const entries = Object.entries(weightsObj).filter(([, w]) => w > 0);
    const sum = entries.reduce((acc, [, w]) => acc + w, 0);
    if (!entries.length || sum <= 0 || total <= 0) return {};
    const out = {};
    let used = 0;
    const rems = [];
    for (const [k, w] of entries) {
      const exact = (w / sum) * total;
      const base = Math.floor(exact);
      out[k] = base;
      used += base;
      rems.push([k, exact - base]);
    }
    rems.sort((a, b) => b[1] - a[1]);
    let i = 0;
    while (used < total && rems.length) {
      out[rems[i % rems.length][0]]++;
      used++;
      i++;
    }
    return out;
  }

  function acceptPair(pair, stratumKey, channel, band, extra = {}) {
    const key = pairKeyOf(pair.nodeA.nodeId, pair.nodeB.nodeId);
    if (state.sampledPairKeys.has(key)) return null;
    state.sampledPairKeys.add(key);
    const cls = space.classifyPair(pair.nodeA, pair.nodeB) || {};
    const st = state.strata.get(stratumKey);
    if (st) st.sampled++;
    const ch = state.channels.get(channel);
    if (ch) ch.sampled++;
    const bd = state.bands.get(band);
    if (bd) bd.sampled++;
    return {
      candidateId: candidateIdOf(key),
      pairKey: key,
      nodeA: pair.nodeA.nodeId,
      nodeB: pair.nodeB.nodeId,
      scope: cls.scope || null,
      scopeLevel: cls.scopeLevel ?? null,
      relationScope: cls.relationScope || null,
      samplingChannel: channel,
      samplingStratum: stratumKey,
      samplingSeed: state.seed,
      batchIndex: state.batchIndex,
      similarityBand: band,
      candidateStatus: "sampled",
      sampledAt: new Date().toISOString(),
      chapterPair: cls.chapterPair || null,
      documentPair: cls.docPair || null,
      anchorShared: extra.anchorShared || sharedAnchors(pair.nodeA, pair.nodeB),
      nodeARef: pair.nodeA,
      nodeBRef: pair.nodeB, // 内存引用；落盘时由 pipeline 转为纯数据
    };
  }

  /** 在指定层内通过 uniform 通道抽 n 个（无放回；有界重试防死循环） */
  function drawUniform(stratumKey, n, rand, bandOfDraw) {
    const out = [];
    let tries = n * 15 + 24;
    while (out.length < n && tries-- > 0) {
      const pair = space.sampleFromStratum(stratumKey, rand);
      if (!pair) break;
      const band = classifyBand(similarityOf(pair));
      const rec = acceptPair(pair, stratumKey, "uniform_random", band);
      if (rec) out.push(rec);
    }
    return out;
  }

  function jaccardOf(pair) {
    const a = tokenSetOf(pair.nodeA);
    const b = tokenSetOf(pair.nodeB);
    if (!a.size || !b.size) return 0;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    return inter / (a.size + b.size - inter);
  }

  /** 候选相似度：优先外部特征（如 embeddings），缺特征时退回词法 jaccard（永不因缺特征剔除候选） */
  function similarityOf(pair) {
    if (similarityFn) {
      const s = similarityFn(pair.nodeA, pair.nodeB);
      if (s !== null && s !== undefined && Number.isFinite(s)) return s;
    }
    return jaccardOf(pair);
  }

  /** anchor 通道：共享锚点随机对，限定落在本层；多次尝试失败回退 uniform（如实标注通道） */
  function drawAnchor(stratumKey, n, rand) {
    const out = [];
    let tries = n * 20 + 30;
    while (out.length < n && tries-- > 0) {
      const hit = sampleAnchorPair(anchorIdx, rand);
      if (!hit) break;
      const cls = space.classifyPair(hit.nodeA, hit.nodeB);
      if (!cls || cls.stratumKey !== stratumKey) continue;
      const rec = acceptPair(hit, stratumKey, "anchor_guided", classifyBand(similarityOf(hit)), { anchorShared: hit.shared });
      if (rec) out.push(rec);
    }
    // 回退：剩余额度用 uniform 补齐（通道如实记录为 uniform_random）
    if (out.length < n) out.push(...drawUniform(stratumKey, n - out.length, rand));
    return out;
  }

  /** diversity 通道：按 band 配额在本层抽样（低带优先；未能满足时回填任意带） */
  function drawDiversity(stratumKey, n, rand) {
    const quota = allocate(DIVERSITY_BAND_QUOTA, n);
    const out = [];
    const got = { low: 0, medium: 0, high: 0 };
    let tries = n * 18 + 30;
    while (out.length < n && tries-- > 0) {
      const pair = space.sampleFromStratum(stratumKey, rand);
      if (!pair) break;
      const key = pairKeyOf(pair.nodeA.nodeId, pair.nodeB.nodeId);
      if (state.sampledPairKeys.has(key)) continue;
      const band = classifyBand(similarityOf(pair));
      if (got[band] >= (quota[band] || 0)) continue;
      const rec = acceptPair(pair, stratumKey, "diversity", band);
      if (rec) {
        out.push(rec);
        got[band]++;
      }
    }
    // 回填：任意 band 补齐剩余（不强凑特定 band）
    if (out.length < n) out.push(...drawUniform(stratumKey, n - out.length, rand));
    return out;
  }

  /**
   * 规划一批候选。
   * @param {Object} p {size, validatedTotal} size=本批计划抽样数；validatedTotal=已验证候选累计
   * @returns {candidates[], allocation, exhausted}
   */
  function planBatch({ size = 24, validatedTotal = 0 } = {}) {
    state.batchIndex++;
    const rand = mulberry32((seedNum ^ (state.batchIndex * 0x9e3779b9)) >>> 0);
    const maxChecks = Number(s.maxCandidateChecks) || 0;
    let want = Math.max(0, Math.round(Number(size) || 0));
    if (maxChecks > 0 && validatedTotal >= maxChecks) return { candidates: [], allocation: {}, exhausted: false };
    if (maxChecks > 0) want = Math.min(want, maxChecks - validatedTotal);

    // 候选总体剩余
    const remaining = new Map();
    for (const [key, st] of state.strata) remaining.set(key, Math.max(0, st.count - st.sampled));
    const poolLeft = [...remaining.values()].reduce((a, b) => a + b, 0);
    if (poolLeft <= 0 || want <= 0) return { candidates: [], allocation: {}, exhausted: poolLeft <= 0 };
    want = Math.min(want, poolLeft);

    // 层权重：√剩余 × 动态通过率因子（有界，且未测试层保底 0.7）
    const globalRate = (() => {
      let acc = 0;
      let smp = 0;
      for (const st of state.strata.values()) {
        acc += st.accepted;
        smp += st.sampled;
      }
      return smp > 0 ? acc / smp : 0;
    })();
    const w = {};
    const minNeed = {};
    for (const [key, st] of state.strata) {
      const rem = remaining.get(key);
      if (rem <= 0) continue;
      const rate = st.sampled >= 6 ? st.accepted / st.sampled : null;
      let factor = 1;
      if (s.dynamicAdjustment !== false && rate !== null) {
        factor = Math.min(2, Math.max(0.5, 0.5 + rate / Math.max(globalRate, 0.05) * 0.5));
      } else if (s.dynamicAdjustment !== false) {
        factor = 0.7; // 尚未充分测试的层：略低于已验证层，但绝不归零
      }
      st.dynamicFactor = Math.round(factor * 100) / 100;
      w[key] = Math.sqrt(rem) * factor;
      const need = Math.min(minPerStratum, st.count) - st.sampled;
      minNeed[key] = need > 0 ? need : 0;
    }

    // A) 最低探索配额优先
    const minTotalNeed = Object.values(minNeed).reduce((a, b) => a + b, 0);
    const minAlloc = allocate(
      Object.fromEntries(Object.entries(minNeed).filter(([, v]) => v > 0)),
      Math.min(want, minTotalNeed)
    );
    // B) 剩余预算按 √剩余×因子 分配
    let leftBudget = want - Object.values(minAlloc).reduce((a, b) => a + b, 0);
    const restAlloc = allocate(w, leftBudget);
    const stratumAlloc = {};
    for (const key of Object.keys(w)) {
      const n = Math.min((minAlloc[key] || 0) + (restAlloc[key] || 0), remaining.get(key));
      if (n > 0) stratumAlloc[key] = n;
    }

    // 层内按通道分配（uniform 保底 floor）
    const effW = effectiveWeights();
    const candidates = [];
    const allocation = {};
    for (const [stratumKey, n] of Object.entries(stratumAlloc)) {
      const chAlloc = allocate(effW, n);
      const got = {};
      if (chAlloc.uniform_random > 0) {
        const r = drawUniform(stratumKey, chAlloc.uniform_random, rand);
        candidates.push(...r);
        got.uniform_random = r.length;
      }
      if (chAlloc.anchor_guided > 0) {
        const r = drawAnchor(stratumKey, chAlloc.anchor_guided, rand);
        candidates.push(...r);
        got.anchor_guided = r.filter((c) => c.samplingChannel === "anchor_guided").length;
      }
      if (chAlloc.diversity > 0) {
        const r = drawDiversity(stratumKey, chAlloc.diversity, rand);
        candidates.push(...r);
        got.diversity = r.filter((c) => c.samplingChannel === "diversity").length;
      }
      allocation[stratumKey] = { planned: n, ...got };
    }

    const actual = candidates.length;
    if (actual < want) onLog(`  抽样：计划 ${want}，实际 ${actual}（候选池接近耗尽或去重后不足）`);

    state.batchHistory.push({
      batchIndex: state.batchIndex,
      planned: want,
      sampled: actual,
      allocation,
      seedStream: `b${state.batchIndex}`,
    });

    const poolLeftNow = [...state.strata.values()].reduce((acc, st) => acc + Math.max(0, st.count - st.sampled), 0);
    return { candidates, allocation, exhausted: poolLeftNow <= 0 };
  }

  /** 记录一个候选的验证结论（accepted/hypothesis/rejected；error 不计入判定） */
  function recordOutcome(candidate, decision) {
    const st = state.strata.get(candidate.samplingStratum);
    const ch = state.channels.get(candidate.samplingChannel);
    if (st) {
      if (decision === "accepted") st.accepted++;
      else if (decision === "hypothesis") st.hypothesis++;
      else if (decision === "rejected") st.rejected++;
      else st.pending++;
    }
    if (ch) {
      if (DECISIONS.includes(decision)) ch[decision]++;
      ch.sampled = ch.sampled; // sampled 已在抽样时计
    }
    const bd = state.bands.get(candidate.similarityBand);
    if (bd && decision === "accepted") bd.accepted++;
  }

  /** 每个非空层抽样数 ≥ min(minPerStratum, N) */
  function coverageMet() {
    for (const st of state.strata.values()) {
      if (st.count > 0 && st.sampled < Math.min(minPerStratum, st.count)) return false;
    }
    return true;
  }

  /**
   * 停止条件检查（§6.7）。返回 {stop, reason, coverageMet}。
   * 目标数量是期望保留规模；只有目标与覆盖同时满足才标记正常达标。
   */
  function stopCheck({ acceptedTotal = 0, validatedTotal = 0, tokensUsed = 0, groupsAccepted = 0, groupsEnabled = true } = {}) {
    const poolLeft = [...state.strata.values()].reduce((acc, st) => acc + Math.max(0, st.count - st.sampled), 0);
    const coverage = coverageMet();
    const pairTarget = Number(s.targetAcceptedPairs) || 0;
    const groupTarget = Number(s.targetIntegratedGroups) || 0;
    const maxChecks = Number(s.maxCandidateChecks) || 0;
    const maxTokens = Number(s.maxTokensBudget) || 0;

    if (maxChecks > 0 && validatedTotal >= maxChecks) return { stop: true, reason: "max_checks_reached", coverageMet: coverage, poolLeft };
    if (maxTokens > 0 && tokensUsed >= maxTokens) return { stop: true, reason: "token_budget_exhausted", coverageMet: coverage, poolLeft };
    if (poolLeft <= 0) return { stop: true, reason: "pool_exhausted", coverageMet: coverage, poolLeft };
    const targetsMet = (pairTarget === 0 || acceptedTotal >= pairTarget) && (!groupsEnabled || groupTarget === 0 || groupsAccepted >= groupTarget);
    if (targetsMet && coverage) return { stop: true, reason: "targets_and_coverage_met", coverageMet: coverage, poolLeft };
    return { stop: false, reason: "", coverageMet: coverage, poolLeft };
  }

  /** 统计快照（运行状态 + statistics.json；观察值与估计值分开） */
  function stats() {
    const strata = {};
    let sampledTotal = 0;
    let acceptedTotal = 0;
    let hypothesisTotal = 0;
    let rejectedTotal = 0;
    for (const [key, st] of state.strata) {
      const observedRate = st.sampled > 0 ? st.accepted / st.sampled : 0;
      strata[key] = {
        label: (space.strata.get(key) || {}).label || key,
        count: st.count, // 理论候选数量 N_s
        sampled: st.sampled, // 已抽样 n_s
        remaining: Math.max(0, st.count - st.sampled),
        accepted: st.accepted, // 实际观察 k_s
        hypothesis: st.hypothesis,
        rejected: st.rejected,
        pending: st.pending,
        observedAcceptRate: Math.round(observedRate * 10000) / 10000,
        // 统计估计：M̂ = N_s·k_s/n_s（简单分层无放回；动态调整时仅为近似，见 audit）
        estimatedAccepted: st.sampled > 0 ? Math.round(st.count * observedRate) : 0,
        dynamicFactor: st.dynamicFactor,
      };
      sampledTotal += st.sampled;
      acceptedTotal += st.accepted;
      hypothesisTotal += st.hypothesis;
      rejectedTotal += st.rejected;
    }
    const channels = {};
    for (const [key, ch] of state.channels) channels[key] = { ...ch };
    const bands = {};
    for (const [key, bd] of state.bands) bands[key] = { ...bd };
    return {
      seed: state.seed,
      batchIndex: state.batchIndex,
      totalPopulation: space.totalCount,
      eligibleNodes: space.eligibleCount,
      sampledTotal,
      validatedTotal: acceptedTotal + hypothesisTotal + rejectedTotal,
      acceptedTotal,
      hypothesisTotal,
      rejectedTotal,
      strata,
      channels,
      bands,
      batchHistory: state.batchHistory.slice(-50),
      poolLeft: space.totalCount - sampledTotal,
      coverageMet: coverageMet(),
    };
  }

  return { planBatch, recordOutcome, stopCheck, stats, coverageMet, CHANNELS };
}

module.exports = { createSampler, CHANNELS, DIVERSITY_BAND_QUOTA };
