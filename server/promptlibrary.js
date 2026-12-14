"use strict";

/**
 * 提示词库（设置页只读展示）：与运行时共用同一常量（单一事实源，selftest 守护）。
 * 占位符提取用与 fillTemplate 相同的 {{key}} 约定。
 */

const { PROMPT_REGISTRY } = require("./prompts");

function placeholders(template) {
  const out = [];
  const seen = new Set();
  const re = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
  let m;
  while ((m = re.exec(String(template || "")))) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      out.push(m[1]);
    }
  }
  return out;
}

/** 每条提示词的运行时启用状态（随设置变化显示） */
function stageStatus(stage, settings) {
  const s = settings || {};
  if (stage === "chunk_pairing") return "启用（阶段 A：-chunk-knowledge.jsonl 输入时运行）";
  if (stage === "cross_chunk_analysis") return "启用（Stage 2+3：跨 chunk 综合发现主流程）";
  if (stage === "cross_chunk_synthesis") return "启用（Stage 4：仅 Stage 3 retain 对触发）";
  if (stage === "cross_chunk_qualification") return "启用（Stage 5：候选非空时触发，独立 judge）";
  if (stage === "cross_chunk_revision") return `启用（Stage 5 判 revise 时触发，至多 ${s.crossChunk && s.crossChunk.maxRevisionRounds != null ? s.crossChunk.maxRevisionRounds : 1} 轮）`;
  if (stage === "pair_validation") return "兼容模式（旧节点级全局配对，可选探索模式）";
  if (stage === "pair_review") return s.validation && s.validation.reviewEnabled ? "启用（旧模式）" : "已关闭（旧模式可选）";
  if (stage === "group_integration") return s.groups && s.groups.enabled ? "启用（旧模式）" : "已关闭（旧模式）";
  if (stage === "group_review") return s.groups && s.groups.reviewEnabled ? "启用（旧模式可选）" : "已关闭（旧模式可选）";
  return "启用";
}

const STAGE_DESCRIPTIONS = {
  chunk_pairing: "阶段 A · chunk 配对保留判断：只看两段整体知识概括（retain/reject/uncertain），筛选值得进入阶段 B 详细分析的 chunk 对。",
  cross_chunk_analysis: "Stage 2+3 · 跨 chunk 关系分析与二次筛选：一次性输入双方整体概括 + 完整单块知识 inventory（含数学目标），识别真实桥接主题（共同变量/机制/驱动/方法/互补/约束），并直接给出 retain/reject/uncertain 二次判定。",
  cross_chunk_synthesis: "Stage 4 · 跨 chunk 综合知识点生成：以桥接主题为引导，生成必须综合利用双侧知识的综合命题候选（允许 0/1/多个；双侧贡献必须可追溯到具体 K 节点）。",
  cross_chunk_qualification: "Stage 5 · 综合知识点质量验证（独立 judge）：七维度审核 + 硬性条件（双侧实质贡献/清晰桥接/科学正确/非拼接/无严重缺陷/独立价值），qualified/revise/reject/uncertain。",
  cross_chunk_revision: "Stage 5 · 综合知识点单轮修订：judge 判 revise 时按具体建议修订一次并重审终局，不允许生成模型无限自我修改。",
  pair_validation: "旧模式 · 成对科学关系验证：explicit / derived / hypothesis / rejected 四判定 + 受控关系类型（兼容/探索模式，新主流程不再使用）。",
  pair_review: "旧模式 · 可选 judge 二次复核：过度因果/概念误解/方向错误/证据支持/类比当物理。",
  group_integration: "旧模式 · 多知识组整合验证：整体性/共同机制/节点必要性/非罗列/无矛盾（关系图 3–5 节点组，保留为兼容探索）。",
  group_review: "旧模式 · 可选 judge 组复核：过度整合/装饰性成员/无支撑边/矛盾/价值。",
};

function listPromptLibrary(settings) {
  return PROMPT_REGISTRY.map((p) => ({
    key: p.key,
    title: p.title,
    description: STAGE_DESCRIPTIONS[p.stage] || "",
    stage: p.stage,
    status: stageStatus(p.stage, settings),
    editable: p.editable, // 全部内置模板：单一事实源，不提供在线编辑（改 server/prompts.js）
    content: p.value,
    chars: p.value.length,
    placeholders: placeholders(p.value),
  }));
}

module.exports = { listPromptLibrary, placeholders, stageStatus };
