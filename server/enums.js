"use strict";

/** 全项目受控枚举（代码内 JSON schema 校验的依据；与 prompts.js 中的说明一一对应） */

/** 成对关系判定（§8.3） */
const PAIR_DECISIONS = ["explicit", "derived", "hypothesis", "rejected"];

/** 关系类型（§8.4，13 值） */
const PAIR_RELATION_TYPES = [
  "causal_mechanism",
  "shared_process",
  "common_driver",
  "input_output",
  "feedback",
  "scale_coupling",
  "spatial_temporal_coupling",
  "constraint_parameter",
  "material_transfer",
  "dependency",
  "structural_analogy",
  "methodological_connection",
  "other",
];

/** 关系方向 */
const DIRECTIONS = ["A_TO_B", "B_TO_A", "BIDIRECTIONAL", "UNDIRECTED"];

/** 桥接证据类型 */
const BRIDGE_EVIDENCE_TYPES = ["source_text", "derived_chain", "background_knowledge"];

/** 高/中/低 三级（confidence / integration_value / relationship_potential / anchor_richness） */
const LEVELS = ["high", "medium", "low"];


/** 组结构（§9.4 / prompts 枚举） */
const GROUP_STRUCTURES = [
  "causal_chain",
  "mechanistic_chain",
  "convergent_process",
  "divergent_process",
  "coupled_processes",
  "feedback_loop",
  "mathematical_derivation_chain",
  "system_level_integration",
  "cross_document_bridge",
  "other",
];

/** 组内节点角色 */
const NODE_ROLES = ["driver", "mediator", "outcome", "constraint", "context"];

/** scopeLevel / scope（§10.1）：Level 表示关系来源范围，与旧项目 L1/L2/L3 问题复杂度无关 */
const SCOPE_LEVELS = {
  1: "within_chunk",
  2: "within_document",
  3: "cross_document",
};

/** structureLevel（§10.2）：pair / multi 两个独立维度 */
const STRUCTURE_LEVELS = ["pair", "multi"];

/** 抽样通道 */
const SAMPLING_CHANNELS = ["uniform_random", "anchor_guided", "diversity", "carried_over"];

// ---------------------------------------------------------------------------
// 跨 chunk 综合知识点发现（阶段 2–5 主流程）
// ---------------------------------------------------------------------------

/** Stage 2/3：chunk 对二次判定（区别于阶段 A 的 retain/reject/uncertain 初筛语义） */
const PAIR_ASSESSMENT_DECISIONS = ["retain", "reject", "uncertain"];

/** Stage 2 桥接主题类型（升级指南 §4.2 A–G；structural/方法联系与物理因果分开） */
const BRIDGE_THEME_TYPES = [
  "shared_variable",
  "shared_process",
  "common_driver",
  "driver_response",
  "complementary_focus",
  "methodological_connection",
  "constraint_parameter",
  "other",
];

/** Stage 2 主题 / Stage 4 候选的证据推导等级（沿用项目证据严格性；explicit 需逐字验证） */
const SYNTH_EVIDENCE_LEVELS = ["explicit", "derived", "hypothesis"];

/** Stage 5 质量验证判定（生成模型不得自证合格） */
const SYNTH_VERDICTS = ["qualified", "revise", "reject", "uncertain"];

/** Stage 5 审核维度（硬性条件见 cross-chunk-pipeline.js parseSynthesisVerdicts） */
const SYNTH_CHECK_DIMS = [
  "scientific_correctness",
  "evidence_both_chunks",
  "genuine_integration",
  "scientific_value",
  "proposition_quality",
  "non_duplication",
  "scope_limitations",
];

/** 跨 chunk 综合知识点发现策略版本（进缓存键与产物 schema；改动策略须升版本） */
const SYNTH_STRATEGY_VERSION = "cross-chunk-synthesis-v1";

module.exports = {
  PAIR_DECISIONS,
  PAIR_RELATION_TYPES,
  DIRECTIONS,
  BRIDGE_EVIDENCE_TYPES,
  LEVELS,
  GROUP_STRUCTURES,
  NODE_ROLES,
  SCOPE_LEVELS,
  STRUCTURE_LEVELS,
  SAMPLING_CHANNELS,
  PAIR_ASSESSMENT_DECISIONS,
  BRIDGE_THEME_TYPES,
  SYNTH_EVIDENCE_LEVELS,
  SYNTH_VERDICTS,
  SYNTH_CHECK_DIMS,
  SYNTH_STRATEGY_VERSION,
};
