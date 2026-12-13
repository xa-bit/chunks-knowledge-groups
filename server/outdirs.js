"use strict";

// 统一目录约定（try 教材流水线）：
//   <教材文件夹>/md-clean/ → <教材文件夹>/md-chunks-factual/ → <教材文件夹>/chunks-knowledge-groups/ → <教材文件夹>/chunks-q-factual/
//   教材间输出：<公共父目录>/cross book/chunks-knowledge-groups/<教材A__教材B>/
// 过程量（chunk-pairing）保存在对应项目文件夹的 chunk-pairing/ 子文件夹下。

const path = require("path");

/** 配对签名（多输入 = 各 stem 去掉 -processed 后以 __ 连接并净化，单输入 = stem） */
function runSignature(inputs) {
  const stems = inputs.map((i) => String(i.stem || "").replace(/-processed$/i, "")).filter(Boolean);
  if (stems.length === 1) return stems[0];
  const joined = stems.join("__").replace(/[^A-Za-z0-9._-]+/g, "-");
  return (joined || `kg-cross-${Date.now()}`).slice(0, 120);
}

/** 若干目录的最长公共父目录 */
function commonParentDir(dirs) {
  const abs = dirs.map((d) => path.resolve(String(d)));
  if (!abs.length) return process.cwd();
  let base = abs[0].split(path.sep);
  for (const d of abs.slice(1)) {
    const parts = d.split(path.sep);
    let i = 0;
    while (i < base.length && i < parts.length && base[i] === parts[i]) i++;
    base = base.slice(0, i);
    if (!base.length) break;
  }
  return base.join(path.sep) || path.sep;
}

/**
 * 默认输出目录（统一目录约定）：
 * - 教材内：输入在 md-chunks-factual/（旧版 <stem>-chunks/）内 → 其同级 chunks-knowledge-groups/；
 *   否则输入所在目录下的 chunks-knowledge-groups/。
 * - 教材间：<公共父目录>/cross book/chunks-knowledge-groups/<教材A__教材B>/。
 * - stage "chunk-pairing"：过程量子文件夹，附在对应项目文件夹之下。
 */
function defaultKgOutDir(inputs, mode, stage) {
  const firstDir = path.dirname(path.resolve(inputs[0].inputPath));
  const firstBase = path.basename(firstDir);
  if (mode === "cross-document") {
    const dirs = inputs.map((i) => path.dirname(path.resolve(i.inputPath)));
    return path.join(commonParentDir(dirs), "cross book", "chunks-knowledge-groups", runSignature(inputs), stage || "");
  }
  const base = /^md-chunks-factual$/.test(firstBase) || /^md-clean$/.test(firstBase) || /-chunks$/i.test(firstBase)
    ? path.dirname(firstDir)
    : firstDir;
  return path.join(base, "chunks-knowledge-groups", stage || "");
}

module.exports = { defaultKgOutDir, runSignature, commonParentDir };
