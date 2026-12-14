"use strict";

// 配置管理：server/state.json 持久化，白名单深合并 + 类型收敛
// （结构沿用 chunks-q-factual/server/state.js，业务键全部换为知识关系/知识组设置）。
// chunks-knowledge-groups 只保留关系发现侧设置；知识点提取在上游 md-chunks-factual
// 项目中，本项目的输入是其 -knowledge.jsonl 产物。

const fs = require("fs");
const path = require("path");

const STATE_PATH = path.join(__dirname, "state.json");

/** 模型供应商注册表（与 md-chunks / chunks-q / q-a 一致） */
const MODEL_PROVIDERS = [
  { id: "custom", label: "自定义 / 本地（OpenAI 兼容）", endpoint: "" },
  { id: "local", label: "本地 llama-server", endpoint: "http://127.0.0.1:8080" },
  { id: "deepseek", label: "DeepSeek", endpoint: "https://api.deepseek.com/v1" },
  { id: "openai", label: "OpenAI", endpoint: "https://api.openai.com/v1" },
  { id: "siliconflow", label: "SiliconFlow 硅基流动", endpoint: "https://api.siliconflow.cn/v1" },
  { id: "zhipu", label: "智谱 GLM", endpoint: "https://open.bigmodel.cn/api/paas/v4" },
  { id: "moonshot", label: "Moonshot Kimi", endpoint: "https://api.moonshot.cn/v1" },
  { id: "openrouter", label: "OpenRouter", endpoint: "https://openrouter.ai/api/v1" },
  { id: "modelscope", label: "ModelScope", endpoint: "https://api-inference.modelscope.cn/v1" },
];

const DEFAULT_SETTINGS = {
  root: "", // 文件夹模式：知识库根目录（递归扫描 -knowledge.jsonl）
  outputDir: "", // 文件模式：运行产物输出目录（<run-name>-kg/ 落在此处）
  filesInput: "", // 文件模式：-knowledge.jsonl 路径（每行一个；多行 = 教材间模式）
  runName: "", // 运行名（默认按输入 stem 自动生成）
  force: false, // 覆盖已存在的运行产物
  models: {
    primary: {
      name: "主模型（关系验证/组整合验证）",
      provider: "local",
      endpoint: "http://127.0.0.1:8080/v1",
      apiKey: "",
      modelId: "",
      modelName: "",
      temperature: 0.4,
      maxTokens: 8192,
    },
    judge: {
      name: "复核模型（关系/组二次审核，可选）",
      provider: "deepseek",
      endpoint: "https://api.deepseek.com/v1",
      apiKey: "",
      modelId: "",
      modelName: "",
      temperature: 0.2,
      maxTokens: 4096,
    },
  },
  // 统计抽样（本项目核心）：三通道混合 + 分层配额 + 动态调整 + 停止条件
  sampling: {
    randomSeed: "20261207", // 固定随机种子（字符串或数字均可；同 seed + 同配置可复现抽样顺序）
    channelWeights: {
      uniformRandom: 0.5, // 全候选空间均匀随机探索
      anchorGuided: 0.25, // 共享实体/变量/过程等科学锚点引导
      diversity: 0.25, // 相似度分带抽样（保低相似带预算）
    },
    minSamplesPerStratum: 6, // 每个非空抽样层最低抽样量
    batchRoundSize: 24, // 每轮抽样候选数（再按 pairBatchSize 切 LLM 批）
    targetAcceptedPairs: 40, // 目标保留配对数（期望规模，非强制凑数）
    targetIntegratedGroups: 6, // 目标保留多知识组数
    maxCandidateChecks: 400, // 最多验证候选数（0 = 不限，靠其他停止条件）
    maxTokensBudget: 0, // token 预算上限（0 = 不限）
    dynamicAdjustment: true, // 按层通过率/覆盖度动态分配后续预算
    explorationFloor: 0.3, // 全局随机探索的最低预算份额（防止退化为排序器）
    similarityBands: { low: [0, 0.08], medium: [0.08, 0.25], high: [0.25, 1] }, // 词法 jaccard 分带
  },
  chunkPairing: {
    // 阶段 A：chunk 整体概括配对筛选（教材内/教材间统一算法与提示词）。
    modelKey: "primary",
    similarityThreshold: 0.35, // τ：embeddings cosine 阈值（词法回退时自动 ×0.2 缩放）
    pairDensity: 1.5, // ρ：pairCap = ⌈ρ·min(Ca,Cb)⌉（每教材组合保留对总上限）
    degreeRelaxation: 1.5, // γ：单 chunk 出现上限 = ⌈γ·pairCap/本侧 chunk 数⌉
    batchSize: 12, // 每次 LLM 判定的配对数
    maxLowSimilarityChecks: 0, // 低池随机探索预算（0 = 不限，直至配额/耗尽）
    maxRetriesPerBatch: 2,
  },
  crossChunk: {
    // 跨 chunk 综合知识点发现（Stage 2–5，消费阶段 A 保留对 + 完整单块知识 inventory）
    analysisModelKey: "primary", // Stage 2+3 关系分析与二次筛选
    synthesisModelKey: "primary", // Stage 4 跨 chunk 综合知识点生成（+ 至多 1 轮修订）
    judgeModelKey: "judge", // Stage 5 独立质量验证（judge 未配置时自动回退 primary 并审计标记）
    maxRevisionRounds: 1, // revise 最多修订 1 轮（绝不无限循环刷通过）
    includeChunkContent: true, // -chunks.jsonl 可用时作为辅助证据校验源（不替代完整 inventory）
    maxChunkChars: 6000, // 辅助正文截断上限（inventory 本身永不截断丢弃知识点）
    inventoryCharBudget: 24000, // 单次 Stage 2 调用双方 inventory 字符软上限，超限自动分批覆盖+汇总
    maxRetriesPerCall: 2,
    maxTokensBudget: 0, // 0 = 不限
  },
  validation: {
    modelKey: "primary", // 成对关系验证模型
    pairBatchSize: 8, // 每次 LLM 调用验证的配对数
    maxRetriesPerBatch: 2, // 每批最大尝试次数
    reviewEnabled: false, // judge 二次复核（accepted/hypothesis）
    reviewModelKey: "judge",
    reviewBatchSize: 8,
  },
  groups: {
    enabled: true, // 多知识组发现与整合验证
    modelKey: "primary",
    minGroupSize: 3,
    maxGroupSize: 5,
    maxGroupCandidates: 60, // 组候选上限（防组合爆炸）
    maxGroupsPerHub: 12, // 单个高连接度节点可参与的组候选上限
    batchGroupSize: 4, // 每次 LLM 调用验证的组数
    maxRetriesPerBatch: 2,
    reviewEnabled: false,
    reviewModelKey: "judge",
  },
  context: {
    includeChunkContent: true, // 关系验证是否附带 chunk 正文（-chunks.jsonl 可用时）
    maxChunkChars: 6000, // 附带正文的最大字符数（超长截断）
  },
  embeddings: {
    // 可选：多样性通道的语义相似度特征（OpenAI 兼容 /embeddings）。
    // 未配置时自动退回词法 jaccard 分带，不影响运行。
    enabled: false,
    endpoint: "",
    apiKey: "",
    modelId: "",
  },
};

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function mergeInto(base, incoming) {
  if (!isPlainObject(incoming)) return base;
  for (const [k, v] of Object.entries(incoming)) {
    if (!(k in base)) continue; // 白名单：忽略未知键
    if (isPlainObject(base[k]) && isPlainObject(v)) mergeInto(base[k], v);
    else if (typeof base[k] === typeof v) base[k] = v;
    else if (typeof base[k] === "number" && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      base[k] = Number(v); // state.json 手写成字符串时收敛为数字
    }
  }
  return base;
}

/** 运行前收敛：通道权重归一、尺寸钳制（不改变用户意图，只保证合法） */
function clampSampling(s) {
  const w = s.sampling.channelWeights;
  const keys = ["uniformRandom", "anchorGuided", "diversity"];
  let sum = 0;
  for (const k of keys) {
    w[k] = Number.isFinite(Number(w[k])) ? Math.max(0, Number(w[k])) : 0;
    sum += w[k];
  }
  if (sum <= 0) {
    w.uniformRandom = 1;
    w.anchorGuided = 0;
    w.diversity = 0;
  } else {
    for (const k of keys) w[k] = w[k] / sum;
  }
  s.sampling.minSamplesPerStratum = Math.max(1, Math.round(Number(s.sampling.minSamplesPerStratum) || 6));
  s.sampling.batchRoundSize = Math.max(1, Math.round(Number(s.sampling.batchRoundSize) || 24));
  s.sampling.targetAcceptedPairs = Math.max(0, Math.round(Number(s.sampling.targetAcceptedPairs) || 0));
  s.sampling.targetIntegratedGroups = Math.max(0, Math.round(Number(s.sampling.targetIntegratedGroups) || 0));
  s.sampling.maxCandidateChecks = Math.max(0, Math.round(Number(s.sampling.maxCandidateChecks) || 0));
  s.sampling.maxTokensBudget = Math.max(0, Math.round(Number(s.sampling.maxTokensBudget) || 0));
  s.sampling.explorationFloor = Math.min(1, Math.max(0, Number(s.sampling.explorationFloor) || 0));
  const cp = s.chunkPairing || {};
  cp.similarityThreshold = Math.min(1, Math.max(0, Number(cp.similarityThreshold) || 0.35));
  cp.pairDensity = Math.max(0.1, Number(cp.pairDensity) || 1.5);
  cp.degreeRelaxation = Math.max(1, Number(cp.degreeRelaxation) || 1.5);
  cp.batchSize = Math.max(2, Math.min(24, Math.round(Number(cp.batchSize) || 12)));
  cp.maxLowSimilarityChecks = Math.max(0, Math.round(Number(cp.maxLowSimilarityChecks) || 0));
  cp.maxRetriesPerBatch = Math.max(1, Math.round(Number(cp.maxRetriesPerBatch) || 2));
  const cc = s.crossChunk || {};
  cc.maxRevisionRounds = Math.min(2, Math.max(0, Math.round(Number(cc.maxRevisionRounds) ?? 1)));
  cc.maxChunkChars = Math.max(500, Math.round(Number(cc.maxChunkChars) || 6000));
  cc.inventoryCharBudget = Math.max(8000, Math.round(Number(cc.inventoryCharBudget) || 24000));
  cc.maxRetriesPerCall = Math.max(1, Math.round(Number(cc.maxRetriesPerCall) || 2));
  cc.maxTokensBudget = Math.max(0, Math.round(Number(cc.maxTokensBudget) || 0));
  return s;
}

function sanitizeSettings(incoming) {
  const s = mergeInto(structuredClone(DEFAULT_SETTINGS), incoming);
  return clampSampling(s);
}

function loadState() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    /* 首次运行无 state.json */
  }
  return { settings: sanitizeSettings(saved.settings || saved) };
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

module.exports = {
  STATE_PATH,
  DEFAULT_SETTINGS,
  MODEL_PROVIDERS,
  sanitizeSettings,
  loadState,
  saveState,
};
