"use strict";

/**
 * 人工审阅操作（Web API）：
 * - 审阅状态独立保存在 <run>-kg/review-state.json，重跑不覆盖；
 * - 同时把 manualReview/reviewStatus 回写进 relations.jsonl / groups.jsonl 对应行；
 * - 人工审阅不能修改原始知识点或伪造证据——只允许 accept/reject/mark_pending/note。
 */

const fs = require("fs");
const path = require("path");
const { outputPaths } = require("./scanner");

const ACTIONS = ["accept", "reject", "mark_pending", "note"];

/** 读写 review-state.json */
function loadReviewState(reviewStatePath) {
  try {
    return JSON.parse(fs.readFileSync(reviewStatePath, "utf8"));
  } catch {
    return {};
  }
}

function saveReviewState(reviewStatePath, state) {
  fs.mkdirSync(path.dirname(reviewStatePath), { recursive: true });
  fs.writeFileSync(reviewStatePath, JSON.stringify(state, null, 1), "utf8");
}

/** 回写 jsonl 对应行（relation 或 group） */
function rewriteJsonlRows(file, keyField, id, patch) {
  if (!fs.existsSync(file)) return 0;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  let updated = 0;
  const out = lines.map((line) => {
    if (!line.trim()) return line;
    try {
      const row = JSON.parse(line);
      if (row[keyField] === id) {
        Object.assign(row, patch);
        updated++;
        return JSON.stringify(row);
      }
    } catch { /* 坏行原样保留 */ }
    return line;
  });
  if (updated) fs.writeFileSync(file, out.join("\n"), "utf8");
  return updated;
}

/**
 * 应用一次人工审阅。
 * @param {Object} p {outDir, runName, kind: "relation"|"group", id, action, note}
 * @returns {ok, reviewState, updatedFiles}
 */
function applyManualReview({ outDir, runName, kind, id, action, note = "" }) {
  const paths = outputPaths(outDir, runName);
  if (!ACTIONS.includes(action)) return { ok: false, error: `无效 action：${action}（允许 ${ACTIONS.join("/")}）` };
  if (kind !== "relation" && kind !== "group") return { ok: false, error: `无效 kind：${kind}` };
  const idField = kind === "group" ? "groupId" : "relationId";
  const key = `${kind}:${id}`;

  const state = loadReviewState(paths.reviewState);
  state[key] = { action, note: String(note || "").slice(0, 500), at: new Date().toISOString() };
  // note 之外的空操作不覆盖已有动作；mark_pending 可撤销 accept/reject
  saveReviewState(paths.reviewState, state);

  const patch = { manualReview: { action, note: String(note || "").slice(0, 500), at: state[key].at } };
  if (action === "accept") patch.reviewStatus = "manual_accepted";
  else if (action === "reject") patch.reviewStatus = "manual_rejected";
  else if (action === "mark_pending") patch.reviewStatus = "manual_pending";

  const files = [];
  const relFile = paths.relations;
  const grpFile = paths.groups;
  const target = kind === "group" ? grpFile : relFile;
  if (fs.existsSync(target)) {
    const n = rewriteJsonlRows(target, idField, id, patch);
    if (n) files.push(path.basename(target));
  }
  return { ok: true, reviewState: state, updatedFiles: files };
}

/** 审阅统计（浏览页顶栏） */
function reviewSummary(outDir, runName) {
  const paths = outputPaths(outDir, runName);
  const state = loadReviewState(paths.reviewState);
  const counts = { accept: 0, reject: 0, mark_pending: 0, note: 0 };
  for (const v of Object.values(state)) {
    if (counts[v.action] !== undefined) counts[v.action]++;
  }
  return { total: Object.keys(state).length, counts };
}

module.exports = { applyManualReview, reviewSummary, loadReviewState, ACTIONS };
