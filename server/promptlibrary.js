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
  if (stage === "pair_validation") return "启用";
  if (stage === "pair_review") return s.validation && s.validation.reviewEnabled ? "启用" : "已关闭（可选）";
  if (stage === "group_integration") return s.groups && s.groups.enabled ? "启用" : "已关闭";
  if (stage === "group_review") return s.groups && s.groups.reviewEnabled ? "启用" : "已关闭（可选）";
  return "启用";
}

const STAGE_DESCRIPTIONS = {
  chunk_pairing: "阶段 A · chunk 配对保留判断：只看两段整体知识概括（retain/reject/uncertain），筛选值得进入阶段 B 详细分析的 chunk 对。",
  pair_validation: "成对科学关系验证：explicit / derived / hypothesis / rejected 四判定 + 受控关系类型。",
  pair_review: "可选 judge 二次复核：过度因果/概念误解/方向错误/证据支持/类比当物理。",
  group_integration: "多知识组整合验证：整体性/共同机制/节点必要性/非罗列/无矛盾。",
  group_review: "可选 judge 组复核：过度整合/装饰性成员/无支撑边/矛盾/价值。",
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
