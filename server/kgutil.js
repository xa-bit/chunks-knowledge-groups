"use strict";

/**
 * 知识关系侧通用小工具（自 chunks-q-factual/server/qutil.js 迁移，
 * 只保留与问题生成无关的部分）：
 * - 证据比对归一化与逐字校验（verifyEvidence）
 * - 可复现随机（mulberry32 PRNG + seededShuffle）
 * - 分批（batchesOf）
 * - pairKey / candidateId / 稳定 id 构造
 */

// ---------------------------------------------------------------------------
// 证据绑定
// ---------------------------------------------------------------------------

/** 证据比对归一化：小写、压空白、去标点（模型引用与原文的空格/标点差异容忍） */
function normText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
}

/** 证据验证：证据句（归一化后）必须是文本内容的子串，且足够长避免琐碎匹配 */
function verifyEvidence(evidence, content) {
  const n = normText(evidence);
  return n.length >= 15 && normText(content).includes(n);
}

/** 批量校验：返回数组中能逐字匹配 content 的证据子集 */
function filterEvidence(list, content) {
  const normalized = normText(content);
  if (!normalized) return Array.isArray(list) ? list.slice() : [];
  return (Array.isArray(list) ? list : []).filter((e) => normText(e) && normalized.includes(normText(e)));
}

// ---------------------------------------------------------------------------
// 可复现随机
// ---------------------------------------------------------------------------

/** mulberry32：32 位 PRNG，返回 () => [0,1)。比 FNV xorshift 更均匀，适合分层抽样 */
function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 字符串 → 32 位种子（FNV-1a） */
function seedFromString(seedStr) {
  let h = 2166136261;
  for (const ch of String(seedStr)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 可复现洗牌（Fisher-Yates，外部传入 rand） */
function shuffleWithRand(arr, rand) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 兼容旧调用形态：字符串种子洗牌 */
function seededShuffle(arr, seedStr) {
  return shuffleWithRand(arr, mulberry32(seedFromString(seedStr)));
}

// ---------------------------------------------------------------------------
// 分批与稳定 id
// ---------------------------------------------------------------------------

function batchesOf(arr, size) {
  const out = [];
  const n = Math.max(1, size | 0);
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, n === 0 ? arr.length : i + n));
  return out;
}

/** 排序两个 nodeId，保证 pairKey 无方向性 */
function sortedPair(a, b) {
  return [String(a), String(b)].sort();
}

/** 候选配对唯一键：sort(nodeIdA, nodeIdB).join("::") */
function pairKeyOf(nodeIdA, nodeIdB) {
  return sortedPair(nodeIdA, nodeIdB).join("::");
}

/** 候选 id：C-<pairKey 的 sha1 前 12 位>（同 pair 恒同 id） */
function candidateIdOf(pairKey) {
  const { createHash } = require("crypto");
  return "C-" + createHash("sha1").update(String(pairKey)).digest("hex").slice(0, 12);
}

/** 关系边 id：R-<pairKey sha1 前 12 位> */
function relationIdOf(pairKey) {
  const { createHash } = require("crypto");
  return "R-" + createHash("sha1").update(String(pairKey)).digest("hex").slice(0, 12);
}

/** 组 id：G-<排序节点 id 的 sha1 前 12 位>（子图签名去重的基础） */
function groupIdOf(nodeIds) {
  const { createHash } = require("crypto");
  const sig = [...new Set(nodeIds)].sort().join("|");
  return "G-" + createHash("sha1").update(sig).digest("hex").slice(0, 12);
}

/** md5 短哈希（缓存 key 用） */
function shortHash(s, n = 16) {
  return require("crypto").createHash("md5").update(String(s ?? "")).digest("hex").slice(0, n);
}

module.exports = {
  normText,
  verifyEvidence,
  filterEvidence,
  mulberry32,
  seedFromString,
  shuffleWithRand,
  seededShuffle,
  batchesOf,
  sortedPair,
  pairKeyOf,
  candidateIdOf,
  relationIdOf,
  groupIdOf,
  shortHash,
};
