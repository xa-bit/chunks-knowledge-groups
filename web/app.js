"use strict";

/**
 * chunks-knowledge-groups 前端（原生 JS，无框架；沿用 chunks-q-factual/web/app.js 的模式）：
 * api() fetch 封装、设置防抖自动保存、服务端目录选择弹窗、1s 轮询任务状态、
 * 关系/知识组浏览与筛选、人工审阅、提示词库。
 */

const $ = (id) => document.getElementById(id);

// 页面脚本错误可见化：顶层绑定一旦失败，整个 init 都不会执行（表现为按钮无响应、
// 面板永远"加载中"），必须把这类错误打进处理日志而不是静默吞掉。
window.addEventListener("error", (e) => {
  try { addLog(`⚠ 页面脚本错误：${e.message}（app.js:${e.lineno}）`); } catch { /* 日志容器尚未就绪 */ }
});
window.addEventListener("unhandledrejection", (e) => {
  try { addLog(`⚠ 异步任务失败：${(e.reason && e.reason.message) || e.reason}`); } catch { /* 同上 */ }
});

async function api(path, body, method = "POST") {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function addLog(line) {
  const ul = $("process-log");
  const li = document.createElement("li");
  li.innerHTML = `<span class="dl-main">${esc(line)}</span>`;
  ul.appendChild(li);
  ul.scrollTop = ul.scrollHeight;
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

let settings = {};
let providers = [];
let scanEntries = [];
let currentJobId = null;
let polling = null;
let printedLogs = 0;
let browseData = null; // { relations, groups, statistics, meta }
let pickMode = "dir"; // dir | knowledge-file | out-dir
let pickResolve = null;
let importProjects = []; // 可迁移模型设置的同级项目列表
let aboutLoaded = false;

// ---------------------------------------------------------------------------
// 「项目结构与运行流程」面板：展开时按需加载；失败显示原因并可重试
// （旧实现只在页面加载时请求一次且静默吞错——服务重启/繁忙时面板会永远停在"加载中"）
// ---------------------------------------------------------------------------

async function loadAbout() {
  if (aboutLoaded) return;
  const body = $("about-body");
  body.innerHTML = "加载中…";
  try {
    const about = await api("/api/about", null, "GET");
    body.innerHTML = `<div class="about-block">${(about.flow || []).map((f) => `• ${esc(f)}`).join("<br>")}</div>`;
    aboutLoaded = true;
  } catch (e) {
    body.innerHTML = `<span class="about-error">✗ 加载失败：${esc(e.message)}</span> <button id="about-retry-btn" class="secondary mini" type="button">重试</button>`;
    const btn = $("about-retry-btn");
    if (btn) btn.addEventListener("click", loadAbout);
  }
}

$("about-panel").addEventListener("toggle", () => {
  if ($("about-panel").open) loadAbout();
});

// ---------------------------------------------------------------------------
// 设置：收集 / 应用 / 自动保存
// ---------------------------------------------------------------------------

function num(id, dflt) {
  const v = Number(String($(id).value ?? "").trim());
  return Number.isFinite(v) ? v : dflt;
}

function currentSettings() {
  return {
    root: $("scan-root").value.trim(),
    outputDir: $("output-dir").value.trim(),
    runName: $("run-name").value.trim(),
    force: $("force").checked,
    models: settings.models || {},
    sampling: {
      randomSeed: num("set-seed", 20261207),
      channelWeights: {
        uniformRandom: num("set-w-uniform", 0.5),
        anchorGuided: num("set-w-anchor", 0.25),
        diversity: num("set-w-diversity", 0.25),
      },
      minSamplesPerStratum: num("set-min-stratum", 6),
      batchRoundSize: num("set-round-size", 24),
      targetAcceptedPairs: num("set-target-pairs", 40),
      targetIntegratedGroups: num("set-target-groups", 6),
      maxCandidateChecks: num("set-max-checks", 400),
      maxTokensBudget: num("set-token-budget", 0),
      explorationFloor: num("set-floor", 0.3),
      dynamicAdjustment: $("set-dynamic").checked,
    },
    validation: {
      modelKey: "primary",
      pairBatchSize: num("st-pair-bs", 8),
      reviewEnabled: $("st-pair-review").checked,
      reviewModelKey: "judge",
      reviewBatchSize: num("st-pair-review-bs", 8),
    },
    groups: {
      enabled: $("st-groups").checked,
      modelKey: "primary",
      minGroupSize: num("st-group-min", 3),
      maxGroupSize: num("st-group-max", 5),
      maxGroupCandidates: num("st-group-cap", 60),
      maxGroupsPerHub: num("st-group-hub", 12),
      batchGroupSize: num("st-group-bs", 4),
      reviewEnabled: $("st-group-review").checked,
      reviewModelKey: "judge",
    },
    context: { includeChunkContent: $("st-ctx-content").checked, maxChunkChars: num("st-ctx-chars", 6000) },
    crossChunk: {
      analysisModelKey: "primary",
      synthesisModelKey: "primary",
      judgeModelKey: $("cc-judge").value || "judge",
      maxRevisionRounds: num("cc-rev-rounds", 1),
      includeChunkContent: $("cc-ctx").checked,
      maxChunkChars: num("st-ctx-chars", 6000),
      inventoryCharBudget: num("cc-inv-budget", 24000),
      maxTokensBudget: num("cc-budget", 0),
    },
    chunkPairing: {
      modelKey: "primary",
      similarityThreshold: num("cp-threshold", 0.35),
      pairDensity: num("cp-rho", 1.5),
      degreeRelaxation: num("cp-gamma", 1.5),
      batchSize: num("cp-batch", 12),
      maxLowSimilarityChecks: num("cp-max-low", 0),
      maxRetriesPerBatch: (settings.chunkPairing && settings.chunkPairing.maxRetriesPerBatch) || 2,
    },
    embeddings: (settings.embeddings || {}),
  };
}

function applySettings(s) {
  settings = s;
  $("scan-root").value = s.root || "";
  $("output-dir").value = s.outputDir || "";
  $("run-name").value = s.runName || "";
  $("force").checked = !!s.force;
  const sp = s.sampling || {};
  $("set-seed").value = sp.randomSeed ?? 20261207;
  $("set-w-uniform").value = sp.channelWeights?.uniformRandom ?? 0.5;
  $("set-w-anchor").value = sp.channelWeights?.anchorGuided ?? 0.25;
  $("set-w-diversity").value = sp.channelWeights?.diversity ?? 0.25;
  $("set-min-stratum").value = sp.minSamplesPerStratum ?? 6;
  $("set-round-size").value = sp.batchRoundSize ?? 24;
  $("set-target-pairs").value = sp.targetAcceptedPairs ?? 40;
  $("set-target-groups").value = sp.targetIntegratedGroups ?? 6;
  $("set-max-checks").value = sp.maxCandidateChecks ?? 400;
  $("set-token-budget").value = sp.maxTokensBudget ?? 0;
  $("set-floor").value = sp.explorationFloor ?? 0.3;
  $("set-dynamic").checked = sp.dynamicAdjustment !== false;
  $("st-pair-bs").value = s.validation?.pairBatchSize ?? 8;
  $("st-pair-review").checked = !!s.validation?.reviewEnabled;
  $("st-pair-review-bs").value = s.validation?.reviewBatchSize ?? 8;
  $("st-groups").checked = s.groups?.enabled !== false;
  $("st-group-bs").value = s.groups?.batchGroupSize ?? 4;
  $("st-group-min").value = s.groups?.minGroupSize ?? 3;
  $("st-group-max").value = s.groups?.maxGroupSize ?? 5;
  $("st-group-cap").value = s.groups?.maxGroupCandidates ?? 60;
  $("st-group-hub").value = s.groups?.maxGroupsPerHub ?? 12;
  $("st-group-review").checked = !!s.groups?.reviewEnabled;
  $("st-ctx-content").checked = s.context?.includeChunkContent !== false;
  $("st-ctx-chars").value = s.context?.maxChunkChars ?? 6000;
  const cc = s.crossChunk || {};
  $("cc-judge").value = cc.judgeModelKey || "judge";
  $("cc-inv-budget").value = cc.inventoryCharBudget ?? 24000;
  $("cc-rev-rounds").value = cc.maxRevisionRounds ?? 1;
  $("cc-budget").value = cc.maxTokensBudget ?? 0;
  $("cc-ctx").checked = cc.includeChunkContent !== false;
  const cp = s.chunkPairing || {};
  $("cp-threshold").value = cp.similarityThreshold ?? 0.35;
  $("cp-rho").value = cp.pairDensity ?? 1.5;
  $("cp-gamma").value = cp.degreeRelaxation ?? 1.5;
  $("cp-batch").value = cp.batchSize ?? 12;
  $("cp-max-low").value = cp.maxLowSimilarityChecks ?? 0;
  renderModels();
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSettingsNow, 600);
}

async function saveSettingsNow() {
  try {
    const saved = await api("/api/settings", { settings: currentSettings() });
    settings = saved.settings;
  } catch (e) {
    addLog(`⚠ 设置保存失败：${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// 模型卡片（primary / judge）
// ---------------------------------------------------------------------------

function renderModels() {
  const box = $("models-box");
  box.innerHTML = "";
  const keys = Object.keys(settings.models || {});
  for (const key of keys) {
    const m = settings.models[key];
    const div = document.createElement("div");
    div.className = "model-block";
    div.innerHTML = `
      <div class="model-head">${esc(m.name || key)}（${key}）</div>
      <div class="settings-grid">
        <label class="field"><span>供应商</span><select data-k="${key}" data-f="provider" class="browser-select">${providers.map((p) => `<option value="${esc(p.id)}" ${p.id === m.provider ? "selected" : ""}>${esc(p.label)}</option>`).join("")}</select></label>
        <label class="field"><span>接口地址</span><input type="text" data-k="${key}" data-f="endpoint" value="${esc(m.endpoint || "")}" style="width: 240px" /></label>
        <label class="field"><span>API Key</span><input type="password" data-k="${key}" data-f="apiKey" value="${esc(m.apiKey || "")}" style="width: 180px" /></label>
        <label class="field"><span>模型 ID（可扫描）</span><input type="text" data-k="${key}" data-f="modelId" value="${esc(m.modelId || "")}" style="width: 220px" list="models-dl-${key}" /></label>
        <datalist id="models-dl-${key}"></datalist>
        <label class="field"><span>Temperature</span><input type="text" data-k="${key}" data-f="temperature" value="${esc(m.temperature ?? 0.4)}" style="width: 80px" /></label>
        <label class="field"><span>Max tokens</span><input type="text" data-k="${key}" data-f="maxTokens" value="${esc(m.maxTokens ?? 8192)}" style="width: 90px" /></label>
        <button class="secondary mini" data-test="${key}" type="button">测试</button>
        <button class="secondary mini" data-scan="${key}" type="button">扫描模型</button>
      </div>
      <div class="model-test-out summary" data-out="${key}"></div>`;
    box.appendChild(div);
  }
  box.querySelectorAll("select, input, button").forEach((el) => {
    if (el.dataset.test) {
      el.addEventListener("click", async () => {
        const key = el.dataset.test;
        const out = box.querySelector(`[data-out="${key}"]`);
        out.textContent = "测试中…";
        try {
          const r = await api("/api/test-model", { model: settings.models[key] });
          out.textContent = r.ok ? `✓ ${r.detail}` : `✗ ${r.detail}`;
        } catch (e) {
          out.textContent = `✗ ${e.message}`;
        }
      });
    } else if (el.dataset.scan) {
      el.addEventListener("click", async () => {
        const key = el.dataset.scan;
        const out = box.querySelector(`[data-out="${key}"]`);
        out.textContent = "扫描中…";
        try {
          const r = await api("/api/list-models", { model: settings.models[key] });
          if (r.ok) {
            out.textContent = r.detail;
            $("models-dl-" + key).innerHTML = r.models.map((id) => `<option value="${esc(id)}"></option>`).join("");
          } else out.textContent = `✗ ${r.detail}`;
        } catch (e) {
          out.textContent = `✗ ${e.message}`;
        }
      });
    } else {
      el.addEventListener("change", () => {
        const key = el.dataset.k;
        const f = el.dataset.f;
        if (!key || !f) return;
        let v = el.value;
        if (["temperature", "maxTokens"].includes(f)) v = Number(v) || 0;
        settings.models[key][f] = v;
        if (f === "provider") {
          const p = providers.find((x) => x.id === v);
          if (p && p.endpoint) {
            settings.models[key].endpoint = p.endpoint;
            renderModels();
          }
        }
        scheduleSave();
      });
      if (el.tagName === "INPUT") el.addEventListener("input", scheduleSave);
    }
  });
}

// ---------------------------------------------------------------------------
// 任务区：模式 / 扫描 / 文件清单
// ---------------------------------------------------------------------------

function currentMode() {
  return document.querySelector('input[name="kg-mode"]:checked').value;
}

function currentStage() {
  return $("stage-select").value === "cross-chunk" ? "cross-chunk" : "auto";
}

/** Stage 1 保留对过滤参数（跨 chunk 综合发现任务区） */
function crossChunkFilter() {
  const pairIds = $("cc-pairids").value.split(",").map((s) => s.trim()).filter(Boolean);
  const chunkPairs = $("cc-chunkpairs").value.split(",").map((s) => s.trim()).filter(Boolean);
  const filter = {};
  if (pairIds.length) filter.pairIds = pairIds;
  if (chunkPairs.length) filter.chunkPairs = chunkPairs;
  if (num("cc-lowest", 0) > 0) filter.lowestSimilarity = num("cc-lowest", 0);
  if (num("cc-top", 0) > 0) filter.topSimilarity = num("cc-top", 0);
  if (num("cc-limit", 0) > 0) filter.limit = num("cc-limit", 0);
  return filter;
}

function toggleCrossChunkBox() {
  const on = currentStage() === "cross-chunk";
  $("crosschunk-box").classList.toggle("hidden", !on);
}

// ---------------------------------------------------------------------------
// Stage 1 保留对查看（零 LLM）
// ---------------------------------------------------------------------------

async function viewStage1Pairs() {
  const stage1Path = $("cc-stage1").value.trim();
  if (!stage1Path) {
    alert("请先填写 Stage 1 保留对路径（retained-pairs.jsonl 或 chunk-pairing 目录）");
    return;
  }
  const box = $("cc-stage1-preview");
  box.classList.remove("hidden");
  box.innerHTML = '<p class="hint">读取保留对清单中（不调用 LLM）…</p>';
  try {
    const body = { stage1Path, files: filesPayload() };
    const filter = crossChunkFilter();
    if (filter.lowestSimilarity) body.lowestSimilarity = filter.lowestSimilarity;
    if (filter.topSimilarity) body.topSimilarity = filter.topSimilarity;
    if (filter.limit) body.limit = filter.limit;
    const r = await api("/api/stage1-pairs", body);
    $("cc-stage1-summary").textContent = `共 ${r.totalPairs} 对 · 当前过滤选中 ${r.selectedCount} 对${r.bundleAvailable ? ` · 知识包可用 ${r.bundleAvailable.available}/${r.bundleAvailable.total}` : ""}`;
    const rows = (r.pairs || [])
      .map(
        (p, i) =>
          `<tr><td>${i + 1}</td><td>${esc(p.pairId)}</td><td>${esc(p.chunkA)}<br><span class="rel-item-meta">${esc(p.chapterA || "")}</span></td><td>${esc(p.chunkB)}<br><span class="rel-item-meta">${esc(p.chapterB || "")}</span></td><td>${p.similarity == null ? "-" : p.similarity}</td><td>${esc((p.connectionBasis || []).join("+"))}</td></tr>`
      )
      .join("");
    box.innerHTML = `
      <table class="stats-table"><tr><th>#</th><th>pairId</th><th>Chunk A</th><th>Chunk B</th><th>相似度</th><th>初筛依据</th></tr>${rows}</table>
      <p class="hint">${(r.pairs || []).length ? "初筛理由见产物目录 chunk-pairing/audit.md。" : "过滤后没有保留对，请调整过滤条件。"}</p>`;
  } catch (e) {
    box.innerHTML = `<p class="hint">✗ ${esc(e.message)}</p>`;
  }
}

function refreshModeBoxes() {
  // 两种运行模式下扫盘与手填均可用；教材间需 ≥2 份输入（提示即可，不切换盒子）
  $("files-summary").textContent = currentMode() === "cross-document" ? "教材间模式：至少选择两份不同教材的 -knowledge.jsonl" : "";
}

document.querySelectorAll('input[name="kg-mode"]').forEach((r) => r.addEventListener("change", refreshModeBoxes));

function fileRows() {
  return [...document.querySelectorAll("#files-list input")].map((i) => i.value.trim()).filter(Boolean);
}

function renderFileRows() {
  const box = $("files-box");
  if (fileRowsRaw.length) box.classList.remove("hidden");
  else box.classList.add("hidden");
  const list = $("files-list");
  list.innerHTML = "";
  for (const p of fileRowsRaw) {
    const row = document.createElement("div");
    row.className = "files-row";
    row.innerHTML = `<input type="text" value="${esc(p)}" placeholder="/path/to/book-knowledge.jsonl" /><button class="secondary mini" type="button">移除</button>`;
    row.querySelector("input").addEventListener("input", scheduleSave);
    row.querySelector("button").addEventListener("click", () => {
      fileRowsRaw = fileRowsRaw.filter((x) => x !== p);
      renderFileRows();
    });
    list.appendChild(row);
  }
  enableTaskButtons();
}

function enableTaskButtons() {
  const has = filesPayload().length > 0;
  $("preview-btn").disabled = !has;
  $("process-btn").disabled = !has;
  $("pprev-btn").disabled = !has;
}

let fileRowsRaw = [];

// ---------------------------------------------------------------------------
// 扫描结果下拉选择（教材内：选中即设为唯一输入；教材间：点「添加为输入」追加）
// ---------------------------------------------------------------------------

function renderKnowledgeSelect(entries) {
  const sel = $("knowledge-select");
  const opts = ['<option value="">— 选择 -knowledge.jsonl —</option>'];
  for (const e of entries) {
    const loc = e.relDir && e.relDir !== "." ? ` · ${e.relDir}` : "";
    const suffix = e.chunksPath ? " ｜含 chunks" : " ｜无 chunks";
    const bad = e.status !== "ready" ? `（${e.status}）` : "";
    opts.push(`<option value="${esc(e.inputPath)}" title="${esc(e.inputPath)}" ${bad ? "disabled" : ""}>${esc(e.stem + loc + suffix + bad)}</option>`);
  }
  sel.innerHTML = opts.join("");
  $("knowledge-add-btn").disabled = true;
}

function addKnowledgeSelection() {
  const p = $("knowledge-select").value;
  if (!p) return;
  if (currentMode() === "within-document") {
    fileRowsRaw = [p]; // 教材内：一次只跑一份，替换当前选择
  } else if (!fileRowsRaw.includes(p)) {
    fileRowsRaw.push(p);
  }
  renderFileRows();
  $("knowledge-select").value = "";
  $("knowledge-add-btn").disabled = true;
}

function addFileRow(p = "") {
  fileRowsRaw.push(p);
  renderFileRows();
}

function filesPayload() {
  const rows = fileRows();
  if (rows.length) return rows.map((p) => ({ inputPath: p }));
  if (scanEntries.length) {
    const checked = [...document.querySelectorAll("#task-list input:checked")].map((c) => c.dataset.path);
    return (checked.length ? checked : scanEntries.filter((e) => e.status === "ready").map((e) => e.inputPath)).map((p) => ({ inputPath: p }));
  }
  return [];
}

async function doScan() {
  const root = $("scan-root").value.trim();
  if (!root) return;
  $("scan-summary").textContent = "扫描中…";
  try {
    const r = await api("/api/scan", { mode: "folder", root });
    scanEntries = r.entries;
    renderKnowledgeSelect(scanEntries);
    $("scan-summary").textContent = `发现 ${r.total} 个 -knowledge.jsonl`;
    const ul = $("task-list");
    ul.innerHTML = "";
    for (const e of r.entries) {
      const li = document.createElement("li");
      const bad = e.status === "error" || e.status === "missing";
      li.innerHTML = `<input type="checkbox" data-path="${esc(e.inputPath)}" ${bad ? "" : "checked"} /><span class="status ${e.status === "ready" ? "ok" : "fail"}">${e.status}</span><span class="dl-main"><span class="dl-title">${esc(e.stem)}</span><span class="dl-detail">${esc(e.inputPath)}${e.chunksPath ? ` · chunks: ${esc(e.chunksPath)}` : " · 无 chunks 上下文"}</span></span>`;
      ul.appendChild(li);
    }
    $("preview-btn").disabled = false;
    $("process-btn").disabled = false;
    $("pprev-btn").disabled = false;
  } catch (e) {
    $("scan-summary").textContent = `✗ ${e.message}`;
  }
}

async function doPreview() {
  const files = filesPayload();
  if (!files.length) {
    alert("请先选择输入文件");
    return;
  }
  await saveSettingsNow();
  const box = $("population-preview");
  box.classList.remove("hidden");
  box.innerHTML = '<p class="hint">统计候选总体与分层规模中（不调用 LLM）…</p>';
  try {
    const r = await api("/api/preview-population", { mode: currentMode(), files, settings: currentSettings() });
    const p = r.preview;
    const rows = Object.entries(p.strata || {})
      .map(([k, s]) => `<tr><td>${esc(k)}</td><td>${esc(s.label)}</td><td>${s.count}</td></tr>`)
      .join("");
    box.innerHTML = `
      <div class="ga-stats">
        <div class="stat-line">文档：${p.documents.map((d) => `<b>${esc(d.documentId)}</b>（${d.chunks} 块 / ${d.nodes} 知识点 / ${d.explicitRelations} 显式关系${d.failedChunks ? ` / ${d.failedChunks} 失败块` : ""}）`).join("；")}</div>
        <div class="stat-line">知识点：总 ${p.totalNodes} · 确定性剔除 ${p.deterministicExcluded} · 有效 ${p.eligibleNodes} · 理论配对 <b>${p.totalPairs}</b> · 上游显式关系 ${p.explicitRelations}</div>
        <table><tr><th>抽样层</th><th>定义</th><th>理论候选数</th></tr>${rows}</table>
        <p class="hint">${esc(p.note)}</p>
      </div>`;
  } catch (e) {
    box.innerHTML = `<p class="hint">✗ ${esc(e.message)}</p>`;
  }
}

// ---------------------------------------------------------------------------
// 运行 + 轮询
// ---------------------------------------------------------------------------

async function startProcess() {
  const files = filesPayload();
  if (!files.length) {
    alert("请先选择输入文件（教材间模式需 ≥2 份）");
    return;
  }
  const isCrossChunk = currentStage() === "cross-chunk";
  if (isCrossChunk && !$("cc-stage1").value.trim() && !$("output-dir").value.trim()) {
    alert("跨 chunk 综合发现需要 Stage 1 保留对路径（或先填写输出目录以便自动定位 chunk-pairing/）");
    return;
  }
  await saveSettingsNow(); // 启动前强制同步设置
  $("process-summary").textContent = "";
  try {
    const payload = {
      mode: currentMode(),
      files,
      settings: currentSettings(),
      runName: $("run-name").value.trim(),
      outDir: $("output-dir").value.trim(),
      force: $("force").checked,
      async: true,
    };
    if (isCrossChunk) {
      payload.crossChunk = true;
      payload.stage1Path = $("cc-stage1").value.trim();
      Object.assign(payload, crossChunkFilter());
    }
    const r = await api("/api/process", payload);
    currentJobId = r.jobId;
    printedLogs = 0;
    $("process-summary").textContent = `任务 ${r.jobId}${r.resume ? "（断点续跑）" : ""} → ${r.outDir}`;
    $("stop-btn").classList.remove("hidden");
    $("process-btn").disabled = true;
    startPolling(r.outDir);
  } catch (e) {
    $("process-summary").textContent = `✗ ${e.message}`;
  }
}

function startPolling(outDirHint) {
  clearInterval(polling);
  polling = setInterval(async () => {
    if (!currentJobId) return clearInterval(polling);
    let job;
    try {
      job = await api("/api/job-status", { jobId: currentJobId, logSince: printedLogs });
    } catch {
      return; // 网络抖动重试
    }
    for (const line of job.logs || []) addLog(line);
    printedLogs = job.logTotal || printedLogs + (job.logs || []).length;
    renderRunStatus(job);
    if (job.done) {
      clearInterval(polling);
      polling = null;
      $("stop-btn").classList.add("hidden");
      $("process-btn").disabled = false;
      if (job.error) $("process-summary").textContent = `✗ ${job.error}`;
      else {
        const c = job.result && job.result.counts;
        if (job.result && job.result.stage === "A_chunk_pairing") {
          $("process-summary").textContent = `✓ 阶段 A 完成：保留 chunk 对 ${c.retained}（判定 ${c.checked}/${c.candidates} · ${c.combos} 个组合）→ ${job.result.outDir}`;
        } else if (job.result && job.result.counts && job.result.counts.pairsProcessed != null) {
          $("process-summary").textContent = `✓ 跨 chunk 综合发现完成：retain ${c.pairsRetained}/${c.pairsProcessed} · 主题 ${c.themes} · 候选 ${c.candidates} · 合格 ${c.qualified}（reject ${c.rejected} / uncertain ${c.uncertain}）→ ${job.result.outDir}`;
        } else {
          $("process-summary").textContent = c
            ? `✓ 完成：有效 ${c.accepted} · 假设 ${c.hypothesis} · 拒绝 ${c.rejected} · 组 ${c.groupsAccepted}（${job.result.stopReason}）`
            : "✓ 完成";
        }
        if (job.result && job.result.outDir) $("browse-dir").value = job.result.outDir;
      }
    }
  }, 1000);
}

function renderRunStatus(job) {
  const box = $("run-status");
  const s = (job.result && job.result.tokens) || null;
  box.classList.remove("hint");
  box.innerHTML = `
    <div class="stat-line">阶段：<b>${esc((job.progress && job.progress.stage) || "-")}</b> · 已运行 ${job.elapsedSec}s · 最近：${esc(clip(job.lastLog, 110))}</div>
    ${job.result ? runResultLines(job.result) : ""}`;
}

function runResultLines(r) {
  const c = r.counts || {};
  return `
    <div class="stat-line">候选抽样 <b>${c.candidates ?? "-"}</b> · 模型验证 <b>${c.validated ?? "-"}</b> · 有效关系 <b>${c.accepted ?? "-"}</b>（explicit ${c.validated != null ? "" : ""}${c.hypothesis ?? "-"} 假设 / ${c.rejected ?? "-"} 拒绝）· 组通过 <b>${c.groupsAccepted ?? "-"}</b>/${c.groupCandidates ?? "-"}</div>
    <div class="stat-line">tokens：${r.tokens ? r.tokens.totalTokens : "-"}（${r.tokens ? r.tokens.calls : "-"} 次调用）· 停止原因：<b>${esc(r.stopReason || "")}</b>${r.coverageMet ? "（覆盖达标）" : "（⚠ 部分探索）"}</div>`;
}

async function stopProcess() {
  if (!currentJobId) return;
  try {
    await api("/api/stop", { jobId: currentJobId });
    addLog("已请求停止（进行中的 LLM 请求将立即中断）…");
  } catch (e) {
    addLog(`⚠ 停止失败：${e.message}`);
  }
}

function clip(s, n) {
  const str = String(s ?? "");
  return str.length > n ? str.slice(0, n) + "…" : str;
}

// ---------------------------------------------------------------------------
// 浏览：关系 / 组 / 审阅
// ---------------------------------------------------------------------------

async function doBrowse() {
  const outDir = $("browse-dir").value.trim();
  if (!outDir) return;
  $("browse-summary").textContent = "读取中…";
  try {
    browseData = await api("/api/browse", { outDir });
    if (browseData.outDir) $("browse-dir").value = browseData.outDir; // 服务端可能自动探测进产物子目录
    if (browseData.stage === "A_chunk_pairing") {
      // 阶段 A 产物：无节点级关系，展示配对统计并提示查看 audit.md
      const st = browseData.statistics || {};
      const totals = st.totals || {};
      $("browse-summary").textContent = `阶段 A（chunk 配对）：候选 ${totals.candidates ?? "-"} · 判定 ${totals.checked ?? "-"} · 保留 ${totals.retained ?? "-"} 对 · ${st.combos ? st.combos.length : 0} 个教材组合（明细见目录内 audit.md）`;
      $("browse-open-btn").classList.remove("hidden");
      $("browse-stats").classList.add("hidden");
      $("browse-layout").classList.add("hidden");
      return;
    }
    if (browseData.stage === "cross_chunk_synthesis") {
      renderCrossChunkBrowse();
      return;
    }
    $("browse-summary").textContent = `${browseData.relations.length} 条关系 · ${browseData.groups.length} 个组 · 审阅 ${browseData.review.total}`;
    $("browse-open-btn").classList.remove("hidden");
    $("filter-bar").classList.remove("hidden");
    // 旧模式视图：隐藏综合发现列表
    $("qualified-list").classList.add("hidden");
    $("qualified-list-title").classList.add("hidden");
    $("assessment-list").classList.add("hidden");
    $("assessment-list-title").classList.add("hidden");
    $("relation-list-title").textContent = "关系";
    renderBrowseStats();
    populateFilterOptions();
    renderRelationList();
    renderGroupList();
  } catch (e) {
    $("browse-summary").textContent = `✗ ${e.message}`;
  }
}

// ---------------------------------------------------------------------------
// 浏览：跨 chunk 综合知识点（三层：pair → bridge themes → candidate + verdict）
// ---------------------------------------------------------------------------

function renderCrossChunkBrowse() {
  const d = browseData;
  const st = d.statistics || {};
  const s2 = st.stage2Analysis || {};
  const s3 = st.stage3Screening || {};
  const s4 = st.stage4Synthesis || {};
  const s5 = st.stage5Qualification || {};
  $("browse-summary").textContent = `跨 chunk 综合发现：对 ${s2.pairsAssessed ?? d.assessments.length} · retain ${s3.retain ?? "-"} / reject ${s3.reject ?? "-"} / uncertain ${s3.uncertain ?? "-"} · 主题 ${(st.bridgeThemes || {}).total ?? "-"} · 候选 ${d.candidates.length} · 合格 ${d.qualified.length} / 拒绝 ${s5.reject ?? "-"} / 待定 ${s5.uncertain ?? "-"} · 审阅 ${d.review.total}`;
  $("browse-open-btn").classList.remove("hidden");
  $("browse-stats").classList.add("hidden");
  $("filter-bar").classList.add("hidden");
  $("browse-layout").classList.remove("hidden");
  $("relation-list").innerHTML = "";
  $("relation-list-title").textContent = "（旧模式产物为空——本次为跨 chunk 综合发现运行）";
  $("group-list").innerHTML = "";

  // 合格综合知识点
  const qul = $("qualified-list");
  $("qualified-list-title").classList.remove("hidden");
  qul.classList.remove("hidden");
  $("qualified-list-title").textContent = `✅ 合格综合知识点（${d.qualified.length}）`;
  qul.innerHTML = "";
  d.qualified.forEach((q) => {
    const li = document.createElement("li");
    li.innerHTML = `<div class="rel-item-title"><span class="decision-badge decision-explicit">qualified</span><span class="scope-badge">${esc(q.chunkPair.chunkA.chunkId)} ⇄ ${esc(q.chunkPair.chunkB.chunkId)}</span><span class="rel-item-meta">${esc(q.synthesisId)}</span></div><div class="rel-item-meta">${esc(clip(q.proposition, 110))}${q.reviewStatus && q.reviewStatus !== "pending" ? ` · ${esc(q.reviewStatus)}` : ""}</div>`;
    li.addEventListener("click", () => {
      [...qul.children].forEach((x) => x.classList.remove("active"));
      li.classList.add("active");
      showQualifiedDetail(q);
    });
    qul.appendChild(li);
  });
  if (!d.qualified.length) {
    const li = document.createElement("li");
    li.innerHTML = '<span class="rel-item-meta">（无合格知识点——retain 对可为零候选，或均未通过 Stage 5；见 rejected-synthesis.jsonl）</span>';
    qul.appendChild(li);
  }

  // Stage 2/3 chunk 对判定
  const asl = $("assessment-list");
  $("assessment-list-title").classList.remove("hidden");
  asl.classList.remove("hidden");
  $("assessment-list-title").textContent = `chunk 对（Stage 2/3 判定，${d.assessments.length}）`;
  asl.innerHTML = "";
  d.assessments.forEach((a) => {
    const li = document.createElement("li");
    const badge = a.decision === "retain" ? "derived" : a.decision === "reject" ? "rejected" : "hypothesis";
    li.innerHTML = `<div class="rel-item-title"><span class="decision-badge decision-${badge}">${esc(a.decision)}</span><span class="scope-badge">${esc(a.chunkA)} ⇄ ${esc(a.chunkB)}</span><span class="rel-item-meta">主题 ${a.themeCount ?? (a.connectionThemes || []).length} · ${esc(a.pairId)}</span></div><div class="rel-item-meta">${esc(clip(a.reason || (a.rejectionReasons || [])[0] || "", 110))}</div>`;
    li.addEventListener("click", () => {
      [...asl.children].forEach((x) => x.classList.remove("active"));
      li.classList.add("active");
      showAssessmentDetail(a);
    });
    asl.appendChild(li);
  });
}

function ccReviewButtons(id) {
  return `
    <div class="review-actions">
      <button class="secondary mini" data-rv="accept" data-kind="synthesis" data-id="${esc(id)}">接受</button>
      <button class="secondary mini" data-rv="reject" data-kind="synthesis" data-id="${esc(id)}">拒绝</button>
      <button class="secondary mini" data-rv="mark_pending" data-kind="synthesis" data-id="${esc(id)}">待验证</button>
      <input class="review-note-input" data-note="${esc(id)}" placeholder="人工备注（可选）" />
      <button class="secondary mini" data-rv="note" data-kind="synthesis" data-id="${esc(id)}">保存备注</button>
    </div>`;
}

function showQualifiedDetail(q) {
  const pane = $("detail-pane");
  const outDir = $("browse-dir").value.trim();
  const evList = (list) => (list || []).map((e) => `<div class="evidence-quote">${esc(clip(e, 260))}</div>`).join("") || '<span class="rel-item-meta">（无）</span>';
  const contrib = (c, tag) => `
    <div class="detail-section"><h4>${tag} 贡献（${esc((c.knowledgePoints || []).map((k) => `${k.localId || "?"}（${k.chunkId}）`).join(", ")) || "无"}）</h4>
      <div class="prop-block">${esc(c.contribution || "（无说明）")}</div>${evList(c.evidence)}
      ${(c.evidenceVerified || []).length !== (c.evidence || []).length && (c.evidence || []).length ? '<div class="rel-item-meta">⚠ 部分证据未逐字命中上游语料</div>' : ""}</div>`;
  const verdict = q.qualification || {};
  const dims = Object.entries(verdict.dimensionResults || {}).map(([k, v]) => `${k.replace(/_/g, " ")}:${v}`).join(" · ");
  pane.innerHTML = `
    <div class="chunk-detail-title"><span class="decision-badge decision-explicit">qualified</span> ${esc(q.synthesisId)} <span class="rel-item-meta">${esc(q.knowledgeType || "")} · 基础 ${esc(q.synthesisBasis || "")} · 涉及 K 节点 ${q.involvedKpCount ?? "?"} · 主题 ${(q.bridgeThemeIds || []).join("/")}</span></div>
    <div class="detail-section"><h4>综合命题</h4><div class="prop-block">${esc(q.proposition)}</div>
      ${q.integratedFocus ? `<div class="rel-item-meta">焦点：${esc(q.integratedFocus)}</div>` : ""}</div>
    <div class="detail-section"><h4>Chunk 对</h4>
      <div class="rel-item-meta">A：${esc(q.chunkPair.chunkA.documentId)} · ${esc(q.chunkPair.chunkA.chunkId)}（${esc(q.chunkPair.chunkA.chapter || "")}）</div>
      <div class="prop-block">> ${esc(clip(q.chunkPair.chunkA.holistic, 300))}</div>
      <div class="rel-item-meta">B：${esc(q.chunkPair.chunkB.documentId)} · ${esc(q.chunkPair.chunkB.chunkId)}（${esc(q.chunkPair.chunkB.chapter || "")}）</div>
      <div class="prop-block">> ${esc(clip(q.chunkPair.chunkB.holistic, 300))}</div></div>
    ${contrib(q.contributionA, "A 侧")}
    ${contrib(q.contributionB, "B 侧")}
    <div class="detail-section"><h4>整合机制</h4><div class="prop-block">${esc(q.integrationMechanism || "（无）")}</div>
      ${(q.inferenceSteps || []).length ? `<div class="rel-item-meta">推理链：${esc(q.inferenceSteps.map((s, i) => `${i + 1}) ${s}`).join(" "))}</div>` : ""}
      ${(q.quantitativeRelations || []).length ? `<div class="rel-item-meta">定量关系：${esc(q.quantitativeRelations.join("；"))}</div>` : ""}
      ${(q.assumptions || []).length ? `<div class="rel-item-meta">假设：${esc(q.assumptions.join("；"))}</div>` : ""}
      ${(q.limitations || []).length ? `<div class="rel-item-meta">限制：${esc(q.limitations.join("；"))}</div>` : ""}</div>
    <div class="detail-section"><h4>Stage 5 审核</h4>
      <div class="rel-item-meta">${esc(dims || "（无维度记录）")}</div>
      <div class="prop-block">${esc(verdict.judgeReason || "")}</div></div>
    <div class="detail-section"><h4>审阅（当前：${esc(q.reviewStatus)}${q.manualReview ? ` · 人工 ${esc(q.manualReview.action)}` : ""}）</h4>${ccReviewButtons(q.synthesisId)}</div>`;
  bindReviewButtons(pane, outDir, "", async () => {
    browseData = await api("/api/browse", { outDir: $("browse-dir").value.trim() });
    renderCrossChunkBrowse();
    const again = browseData.qualified.find((x) => x.synthesisId === q.synthesisId);
    if (again) showQualifiedDetail(again);
  });
}

function showAssessmentDetail(a) {
  const pane = $("detail-pane");
  const themes = a.connectionThemes || [];
  const themeBlocks = themes
    .map(
      (t) => `
      <div class="detail-section"><h4>主题 ${esc(t.themeId)} · ${esc(t.bridgeType)}（${esc(t.evidenceType)} · 价值 ${esc(t.integrationValue)} · 置信 ${esc(t.confidence)}）</h4>
        <div class="prop-block">${esc(t.description || "")}</div>
        <div class="prop-block"><b>机制：</b>${esc(t.mechanisticBridge || "")}</div>
        <div class="rel-item-meta">A 侧 K：${esc((t.localIdsA || []).join(", ")) || "无"} · B 侧 K：${esc((t.localIdsB || []).join(", ")) || "无"}</div>
        ${(t.sharedVariables || []).map((v) => `<div class="rel-item-meta">共同变量 ${esc(v.name)}：A=${esc(clip(v.meaningInA, 100))} · B=${esc(clip(v.meaningInB, 100))} · ${esc(clip(v.relationship, 140))}</div>`).join("")}
        ${(t.evidenceA || []).length ? `<div class="rel-item-meta">A 证据 ✓${(t.evidenceVerified || {}).A ? t.evidenceVerified.A.length : 0}/${t.evidenceA.length}：${esc(clip(t.evidenceA.join(" / "), 200))}</div>` : ""}
        ${(t.evidenceB || []).length ? `<div class="rel-item-meta">B 证据 ✓${(t.evidenceVerified || {}).B ? t.evidenceVerified.B.length : 0}/${t.evidenceB.length}：${esc(clip(t.evidenceB.join(" / "), 200))}</div>` : ""}
        ${(t.limitations || []).length ? `<div class="rel-item-meta">限制：${esc(clip(t.limitations.join("；"), 200))}</div>` : ""}</div>`
    )
    .join("");
  const cands = browseData.candidates.filter((c) => c.pairId === a.pairId);
  const candBlocks = cands
    .map((c) => {
      const v = browseData.verdicts.find((x) => x.synthesisId === c.synthesisId) || {};
      return `<div class="detail-section"><h4>候选 ${esc(c.synthesisId)} → <b>${esc(v.verdict || "(未判定)")}</b>${c.revisionRound ? `（第 ${c.revisionRound} 轮修订）` : ""}</h4>
        <div class="prop-block">${esc(c.proposition)}</div>
        <div class="rel-item-meta">A 贡献 [${esc((c.contributionA.knowledgePointIds || []).join(", "))}]：${esc(clip(c.contributionA.contribution, 140))}</div>
        <div class="rel-item-meta">B 贡献 [${esc((c.contributionB.knowledgePointIds || []).join(", "))}]：${esc(clip(c.contributionB.contribution, 140))}</div>
        ${v.judgeReason ? `<div class="rel-item-meta">judge：${esc(clip(v.judgeReason, 180))}</div>` : ""}</div>`;
    })
    .join("");
  pane.innerHTML = `
    <div class="chunk-detail-title"><span class="decision-badge decision-${a.decision === "retain" ? "derived" : a.decision === "reject" ? "rejected" : "hypothesis"}">${esc(a.decision)}</span> ${esc(a.chunkA)} ⇄ ${esc(a.chunkB)} <span class="rel-item-meta">${esc(a.pairId)} · Stage 1 依据 ${esc((a.stage1ConnectionBasis || []).join("+"))}</span></div>
    <div class="detail-section"><h4>Stage 1 初筛理由</h4><div class="prop-block">${esc(a.stage1Reason || "（无）")}</div></div>
    <div class="detail-section"><h4>Stage 2/3 总评</h4><div class="prop-block">${esc(a.reason || "（无）")}</div>
      ${(a.rejectionReasons || []).length ? `<div class="rel-item-meta">拒绝原因：${esc(a.rejectionReasons.join("；"))}</div>` : ""}
      ${(a.issues || []).length ? `<div class="rel-item-meta">规范化记录：${esc(a.issues.join("；"))}</div>` : ""}
      ${a.inventoryCoverage && a.inventoryCoverage.batched ? `<div class="rel-item-meta">inventory 超预算分 ${a.inventoryCoverage.batchCount} 批覆盖（零丢弃）</div>` : ""}</div>
    ${themeBlocks || '<div class="detail-section"><h4>桥接主题</h4><span class="rel-item-meta">（无有效主题）</span></div>'}
    ${a.decision === "retain" ? candBlocks || '<div class="detail-section"><h4>Stage 4 候选</h4><span class="rel-item-meta">（零候选——该 pair 值得尝试综合但不存在合格的双侧整合，属合法结果）</span></div>' : ""}`;
}

function renderBrowseStats() {
  const st = browseData.statistics;
  const box = $("browse-stats");
  if (!st) return box.classList.add("hidden");
  box.classList.remove("hidden");
  const kp = st.knowledgePoints || {};
  const cp = st.candidatePopulation || {};
  const rel = st.relations || {};
  const grp = st.groups || {};
  const strataRows = Object.entries(cp.strata || {})
    .map(([k, s]) => `<tr><td>${esc(k)}</td><td>${s.count}</td><td>${s.sampled}</td><td>${s.accepted}</td><td>${s.hypothesis}</td><td>${s.rejected}</td><td>${s.remaining}</td></tr>`)
    .join("");
  box.innerHTML = `
    <div class="stat-line">知识点：总 ${kp.total} · 有效 ${kp.eligible} · 理论配对 <b>${cp.totalTheoreticalPairs}</b> · 抽样 ${cp.sampledTotal}（未抽样 ${cp.poolLeft}）· seed ${esc((st.sampling && st.sampling.seed) || "")}</div>
    <div class="stat-line">关系：验证 <b>${rel.validated}</b> · 有效 <b>${rel.accepted}</b>（explicit ${rel.acceptedByDecision?.explicit ?? 0} / derived ${rel.acceptedByDecision?.derived ?? 0}）· 假设 ${rel.hypothesis} · 拒绝 ${rel.rejected} · 组通过 <b>${grp.accepted}</b>/${grp.candidates}</div>
    <div class="stat-line">停止：${esc(st.stopReason || "")}${st.coverageMet ? "（覆盖达标）" : "（⚠ 部分探索）"} · tokens ${st.tokens ? st.tokens.totalTokens : "-"}</div>
    <table><tr><th>抽样层</th><th>理论 N</th><th>已抽 n</th><th>有效 k</th><th>假设</th><th>拒绝</th><th>未抽样</th></tr>${strataRows}</table>`;
}

function populateFilterOptions() {
  const textbooks = new Set();
  const types = new Set();
  for (const r of browseData.relations) {
    if (r.nodeADocument) textbooks.add(r.nodeADocument);
    if (r.nodeBDocument) textbooks.add(r.nodeBDocument);
    if (r.relationType) types.add(r.relationType);
  }
  $("f-textbook").innerHTML = '<option value="">全部教材</option>' + [...textbooks].sort().map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("");
  $("f-reltype").innerHTML = '<option value="">全部关系类型</option>' + [...types].sort().map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("");
}

function filteredRelations() {
  const ft = $("f-textbook").value;
  const fs = $("f-scope").value;
  const fd = $("f-decision").value;
  const ft2 = $("f-reltype").value;
  const fc = $("f-channel").value;
  const fv = $("f-confidence").value;
  const fr = $("f-review").value;
  const q = $("f-search").value.trim().toLowerCase();
  return browseData.relations.filter((r) => {
    if (ft && r.nodeADocument !== ft && r.nodeBDocument !== ft) return false;
    if (fs) {
      if (fs === "same_chunk") { if (r.relationScope !== "same_chunk") return false; }
      else if (r.scope !== fs) return false;
    }
    if (fd && r.decision !== fd) return false;
    if (ft2 && r.relationType !== ft2) return false;
    if (fc && r.samplingChannel !== fc) return false;
    if (fv && r.confidence !== fv) return false;
    if (fr && r.reviewStatus !== fr) return false;
    if (q && !`${r.nodeAProposition} ${r.nodeBProposition} ${r.relationship} ${r.mechanisticBridge} ${r.reason}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function decisionBadge(d) {
  return `<span class="decision-badge decision-${esc(d)}">${esc(d)}</span>`;
}

function scopeBadge(r) {
  if (r.scope === "cross_document") return '<span class="scope-badge">教材间</span>';
  return `<span class="scope-badge">${r.relationScope === "same_chunk" ? "同chunk" : "跨chunk"}</span>`;
}

function renderRelationList() {
  const rows = filteredRelations();
  const ul = $("relation-list");
  ul.innerHTML = "";
  $("browse-layout").classList.remove("hidden");
  rows.slice(0, 400).forEach((r, i) => {
    const li = document.createElement("li");
    li.innerHTML = `<div class="rel-item-title">${decisionBadge(r.decision)}${scopeBadge(r)}<span class="rel-item-meta">${esc(r.relationType || "")} · ${esc(r.relationId)}</span></div><div class="rel-item-meta">${esc(clip(r.nodeAProposition, 80))} ⇄ ${esc(clip(r.nodeBProposition, 80))}${r.reviewStatus !== "pending" ? ` · ${esc(r.reviewStatus)}` : ""}</div>`;
    li.addEventListener("click", () => {
      [...ul.children].forEach((x) => x.classList.remove("active"));
      li.classList.add("active");
      showRelationDetail(r);
    });
    ul.appendChild(li);
  });
  if (rows.length > 400) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="rel-item-meta">…共 ${rows.length} 条，仅显示前 400（请用筛选缩小范围）</span>`;
    ul.appendChild(li);
  }
}

function reviewButtons(kind, id) {
  return `
    <div class="review-actions">
      <button class="secondary mini" data-rv="accept" data-kind="${kind}" data-id="${esc(id)}">接受</button>
      <button class="secondary mini" data-rv="reject" data-kind="${kind}" data-id="${esc(id)}">拒绝</button>
      <button class="secondary mini" data-rv="mark_pending" data-kind="${kind}" data-id="${esc(id)}">待验证</button>
      <input class="review-note-input" data-note="${esc(id)}" placeholder="人工备注（可选）" />
      <button class="secondary mini" data-rv="note" data-kind="${kind}" data-id="${esc(id)}">保存备注</button>
    </div>`;
}

function bindReviewButtons(container, outDir, runName, onDone) {
  container.querySelectorAll("[data-rv]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const note = (container.querySelector(`[data-note="${id}"]`) || {}).value || "";
      try {
        await api("/api/review", { outDir, runName, kind: btn.dataset.kind, id, action: btn.dataset.rv, note });
        await onDone();
      } catch (e) {
        alert(`审阅失败：${e.message}`);
      }
    });
  });
}

function showRelationDetail(r) {
  const pane = $("detail-pane");
  const outDir = $("browse-dir").value.trim();
  const runName = (browseData && browseData.runName) || (outDir ? outDir.replace(/\/+$/, "").split("/").pop().replace(/(-kg|-knowledge-groups)$/i, "") : "");
  const evList = (list) => (list || []).map((e) => `<div class="evidence-quote">${esc(clip(e, 260))}</div>`).join("") || '<span class="rel-item-meta">（无）</span>';
  const chapterFlag = r.crossChapter === true ? " · 跨章" : r.crossChapter === false ? " · 同章" : "";
  const chunkLabel = (id, idx) => `${esc(id || "无")}${Number.isFinite(idx) ? `（#${idx}）` : ""}`;
  pane.innerHTML = `
    <div class="chunk-detail-title">${decisionBadge(r.decision)}${scopeBadge(r)} ${esc(r.relationId)} <span class="rel-item-meta">${esc(r.relationType || "")} · ${esc(r.direction || "")} · 置信 ${esc(r.confidence || "-")} · 通道 ${esc(r.samplingChannel || "-")} · 相似度带 ${esc(r.similarityBand || "-")}${chapterFlag}</span></div>
    <div class="detail-section"><h4>知识点 A（${esc(r.nodeADocument || "")}）</h4><div class="prop-block">${esc(r.nodeAProposition)}</div>${evList(r.evidenceA)}<div class="rel-item-meta">章节：${esc((r.nodeAChapter || []).join(" > ") || "无")} · chunk 来源：${chunkLabel(r.nodeAChunkId, r.nodeAChunkIndex)}</div></div>
    <div class="detail-section"><h4>知识点 B（${esc(r.nodeBDocument || "")}）</h4><div class="prop-block">${esc(r.nodeBProposition)}</div>${evList(r.evidenceB)}<div class="rel-item-meta">章节：${esc((r.nodeBChapter || []).join(" > ") || "无")} · chunk 来源：${chunkLabel(r.nodeBChunkId, r.nodeBChunkIndex)}</div></div>
    <div class="detail-section"><h4>关系解释</h4><div class="prop-block">${esc(r.relationship || "（被拒绝，无关系陈述）")}</div>
      ${r.mechanisticBridge ? `<div class="prop-block"><b>桥接机制：</b>${esc(r.mechanisticBridge)}</div>` : ""}
      ${r.scientificRationale ? `<div class="prop-block"><b>依据：</b>${esc(r.scientificRationale)}</div>` : ""}
      <div class="rel-item-meta">证据类型 ${esc(r.bridgeEvidenceType || "-")} · 证据校验 A ${r.evidenceVerified?.A ? "✓" : "✗"} / B ${r.evidenceVerified?.B ? "✓" : "✗"} · 整合价值 ${esc(r.integrationValue || "-")}${r.decisionOriginal ? ` · 原判定 ${esc(r.decisionOriginal)}（被复核改变）` : ""}</div>
      ${r.reason ? `<div class="rel-item-meta">${esc(r.reason)}</div>` : ""}
      ${(r.limitations || []).length ? `<div class="rel-item-meta">限制：${esc(r.limitations.join("；"))}</div>` : ""}
      ${(r.uncertainties || []).length ? `<div class="rel-item-meta">不确定性：${esc(r.uncertainties.join("；"))}</div>` : ""}
    </div>
    <div class="detail-section"><h4>审阅（当前：${esc(r.reviewStatus)}${r.manualReview ? ` · 人工 ${esc(r.manualReview.action)}` : ""}）</h4>${reviewButtons("relation", r.relationId)}</div>`;
  bindReviewButtons(pane, outDir, runName, doBrowse);
}

function renderGroupList() {
  const ul = $("group-list");
  ul.innerHTML = "";
  const groups = browseData.groups;
  groups.forEach((g) => {
    const li = document.createElement("li");
    li.innerHTML = `<div class="rel-item-title">${decisionBadge(g.decision === "accepted" ? "derived" : "rejected")}<span class="scope-badge">${g.scope === "cross_document" ? "跨教材组" : "教材内组"}</span> <span class="rel-item-meta">${esc(g.groupTitle || g.groupStructure || "")} · ${g.groupSize}点 · ${esc(g.groupId)}</span></div>`;
    li.addEventListener("click", () => {
      [...ul.children].forEach((x) => x.classList.remove("active"));
      li.classList.add("active");
      showGroupDetail(g);
    });
    ul.appendChild(li);
  });
}

function showGroupDetail(g) {
  const pane = $("detail-pane");
  const outDir = $("browse-dir").value.trim();
  const runName = (browseData && browseData.runName) || (outDir ? outDir.replace(/\/+$/, "").split("/").pop().replace(/(-kg|-knowledge-groups)$/i, "") : "");
  pane.innerHTML = `
    <div class="chunk-detail-title">${decisionBadge(g.decision === "accepted" ? "derived" : "rejected")} ${esc(g.groupTitle || g.groupId)} <span class="rel-item-meta">${esc(g.groupStructure || "")} · ${esc(g.scope === "cross_document" ? "跨教材组" : "教材内组")} · ${esc((g.documentIds || []).join(" × "))}</span></div>
    <div class="detail-section"><h4>中心机制</h4><div class="prop-block">${esc(g.centralMechanism || "（无）")}</div></div>
    <div class="detail-section"><h4>整体解释</h4><div class="prop-block">${esc(g.integratedExplanation || "（无）")}</div>
      ${g.integrationNecessity ? `<div class="rel-item-meta">整合必要性：${esc(g.integrationNecessity)}</div>` : ""}
      ${g.reason ? `<div class="rel-item-meta">${esc(g.reason)}</div>` : ""}</div>
    <div class="detail-section"><h4>成员与角色</h4>
      <table class="stats-table"><tr><th>角色</th><th>知识点</th><th>贡献</th></tr>
      ${(g.nodeRoles || []).map((m) => {
        const prop = (browseData.relations.find((x) => x.nodeA === m.nodeId) || {}).nodeAProposition || (browseData.relations.find((x) => x.nodeB === m.nodeId) || {}).nodeBProposition || "";
        return `<tr><td>${esc(m.role)}</td><td>${esc(m.nodeId)}${prop ? `<br><span class="rel-item-meta">${esc(clip(prop, 100))}</span>` : ""}</td><td>${esc(clip(m.contribution, 140))}</td></tr>`;
      }).join("")}</table></div>
    <div class="detail-section"><h4>审阅（当前：${esc(g.reviewStatus)}）</h4>${reviewButtons("group", g.groupId)}</div>`;
  bindReviewButtons(pane, outDir, runName, doBrowse);
}

["f-textbook", "f-scope", "f-decision", "f-reltype", "f-channel", "f-confidence", "f-review"].forEach((id) => $(id).addEventListener("change", () => browseData && renderRelationList()));
$("f-search").addEventListener("input", () => {
  clearTimeout($("f-search")._t);
  $("f-search")._t = setTimeout(() => browseData && renderRelationList(), 300);
});

// ---------------------------------------------------------------------------
// 提示词库 + 预览
// ---------------------------------------------------------------------------

async function loadPromptLibrary() {
  try {
    const r = await api("/api/prompts", {});
    const sel = $("prompt-lib-select");
    sel.innerHTML = r.prompts.map((p, i) => `<option value="${i}">${esc(p.title)}（${p.status}）</option>`).join("");
    const show = (i) => {
      const p = r.prompts[i];
      $("prompt-lib-summary").textContent = `${p.chars} 字符 · 占位符：${p.placeholders.join(", ") || "无"} · ${p.editable ? "可编辑" : "内置模板（单一事实源：server/prompts.js）"}`;
      $("prompt-lib-desc").textContent = p.description;
      $("prompt-lib-text").value = p.content;
    };
    sel.addEventListener("change", () => show(Number(sel.value)));
    show(0);
  } catch (e) {
    addLog(`⚠ 提示词库加载失败：${e.message}`);
  }
}

async function doPromptPreview() {
  const files = filesPayload();
  if (!files.length) {
    alert("请先选择输入文件");
    return;
  }
  const box = $("pprev-box");
  box.classList.remove("hidden");
  $("pprev-text").value = "生成中（零 LLM）…";
  try {
    const payload = { mode: currentMode(), files, settings: currentSettings(), outDir: $("output-dir").value.trim() };
    if (currentStage() === "cross-chunk" && $("cc-stage1").value.trim()) payload.stage1Path = $("cc-stage1").value.trim();
    const r = await api("/api/prompt-preview", payload);
    $("pprev-text").value = r.markdown;
    $("pprev-path").textContent = r.file ? `已写入 ${r.file}` : "";
  } catch (e) {
    $("pprev-text").value = `✗ ${e.message}`;
  }
}

// ---------------------------------------------------------------------------
// 模型设置迁移（读同级项目 server/state.json 的 models）
// ---------------------------------------------------------------------------

async function loadImportSources() {
  const sel = $("import-project-select");
  try {
    const r = await api("/api/import-models/sources", null, "GET");
    importProjects = r.projects || [];
  } catch (e) {
    importProjects = [];
    $("import-summary").textContent = `✗ 检测失败：${e.message}`;
  }
  if (!importProjects.length) {
    sel.innerHTML = '<option value="">（未发现其他项目的 state.json）</option>';
    $("import-mapping").innerHTML = "";
    $("import-apply-btn").disabled = true;
    return;
  }
  sel.innerHTML = importProjects
    .map((p, i) => {
      const first = p.models[Object.keys(p.models)[0]];
      return `<option value="${i}">${esc(p.project)}：${esc(Object.keys(p.models).join("/"))}（${esc(first.modelId || "")}）</option>`;
    })
    .join("");
  renderImportMapping();
}

function renderImportMapping() {
  const idx = Number($("import-project-select").value);
  const box = $("import-mapping");
  $("import-apply-btn").disabled = !importProjects.length;
  $("import-summary").textContent = "";
  if (!importProjects.length || !Number.isFinite(idx) || !importProjects[idx]) {
    box.innerHTML = "";
    return;
  }
  const src = importProjects[idx];
  const srcKeys = Object.keys(src.models);
  const localKeys = Object.keys(settings.models || {});
  box.innerHTML = localKeys
    .map((k) => {
      const dflt = srcKeys.includes(k) ? k : srcKeys[0];
      const opts = srcKeys
        .map((sk) => {
          const m = src.models[sk];
          return `<option value="${esc(sk)}" ${sk === dflt ? "selected" : ""}>${esc(sk)}：${esc(m.name || m.modelId || "")}${m.hasApiKey ? "（含 Key）" : ""}</option>`;
        })
        .join("");
      return `<label class="field"><span>本项目 ${esc(k)} ← 来源项目模型</span><select data-local="${esc(k)}" class="browser-select">${opts}</select></label>`;
    })
    .join("");
}

async function applyModelImport() {
  const src = importProjects[Number($("import-project-select").value)];
  if (!src) return;
  const mapping = {};
  $("import-mapping").querySelectorAll("select[data-local]").forEach((s) => (mapping[s.dataset.local] = s.value));
  $("import-apply-btn").disabled = true;
  $("import-summary").textContent = "导入中…";
  try {
    const r = await api("/api/import-models", { statePath: src.statePath, mapping });
    applySettings(r.settings); // 同步本地 + 重绘模型卡片
    $("import-summary").textContent = `✓ 已导入并保存：${Object.entries(r.imported || {}).map(([k, v]) => `${k}←${v}`).join("，")}（来源：${esc(src.project)}）`;
    addLog(`已从 ${src.project} 迁移模型设置：${Object.entries(r.imported || {}).map(([k, v]) => `${k}←${v}`).join("，")}`);
  } catch (e) {
    $("import-summary").textContent = `✗ ${e.message}`;
  } finally {
    $("import-apply-btn").disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 目录选择弹窗
// ---------------------------------------------------------------------------

const PICK_DEFAULT_DIR = "/Users/xsc/d/try"; // 选择弹窗默认起始目录（知识库数据根目录）

function openPicker(mode, onPick, startDir = "") {
  pickMode = mode;
  pickResolve = onPick;
  $("pick-modal").classList.remove("hidden");
  $("pick-hint").textContent = mode === "knowledge-file" ? "点击 📄 选择该 -knowledge.jsonl 文件；点击 📁 进入子目录。" : mode === "out-dir" ? "进入目标目录后点「选择当前目录」。" : "进入目标目录后点「选择当前目录」。";
  $("pick-choose-btn").classList.toggle("hidden", mode === "knowledge-file");
  loadPickDir(startDir.trim() || PICK_DEFAULT_DIR); // 输入框为空时给默认起始目录，避免弹窗空白
}

async function loadPickDir(dir) {
  try {
    const r = await api("/api/list-dir", { dir, mode: pickMode === "knowledge-file" ? "file" : "dir" });
    $("pick-path").value = r.dir;
    const ul = $("pick-list");
    ul.innerHTML = "";
    if (r.parent) {
      const li = document.createElement("li");
      li.className = "pick-item";
      li.textContent = "📁 ..";
      li.addEventListener("click", () => loadPickDir(r.parent));
      ul.appendChild(li);
    }
    for (const d of r.dirs || []) {
      const li = document.createElement("li");
      li.className = "pick-item";
      li.textContent = `📁 ${d}`;
      li.addEventListener("click", () => loadPickDir(`${r.dir.replace(/\/+$/, "")}/${d}`));
      ul.appendChild(li);
    }
    for (const f of r.knowledgeFiles || []) {
      const li = document.createElement("li");
      li.className = "pick-item file";
      li.textContent = `📄 ${f}`;
      li.addEventListener("click", () => {
        const resolve = pickResolve;
        closePicker();
        if (resolve) resolve(`${r.dir.replace(/\/+$/, "")}/${f}`);
      });
      ul.appendChild(li);
    }
  } catch (e) {
    alert(`目录读取失败：${e.message}`);
  }
}

function closePicker() {
  $("pick-modal").classList.add("hidden");
  pickResolve = null;
}

$("pick-go-btn").addEventListener("click", () => loadPickDir($("pick-path").value.trim()));
$("pick-close-btn").addEventListener("click", closePicker);
$("pick-choose-btn").addEventListener("click", () => {
  const dir = $("pick-path").value.trim();
  const resolve = pickResolve;
  closePicker();
  if (resolve) resolve(dir);
});

// ---------------------------------------------------------------------------
// 事件绑定 + 初始化
// ---------------------------------------------------------------------------

function bindEvents() {
  document.querySelectorAll("input, select, textarea").forEach((el) => {
    if (el.id.startsWith("set-") || el.id.startsWith("st-") || el.id.startsWith("cp-") || el.id.startsWith("cc-")) {
      el.addEventListener("change", scheduleSave);
      if (el.tagName === "INPUT" && el.type === "text") el.addEventListener("input", scheduleSave);
    }
  });
  $("stage-select").addEventListener("change", toggleCrossChunkBox);
  $("cc-stage1-pick-btn").addEventListener("click", () => openPicker("out-dir", (dir) => { $("cc-stage1").value = dir; }, $("cc-stage1").value.trim() || "/Users/xsc/d/try"));
  $("cc-stage1-view-btn").addEventListener("click", viewStage1Pairs);
  $("scan-root").addEventListener("change", scheduleSave);
  $("scan-btn").addEventListener("click", doScan);
  $("pick-root-btn").addEventListener("click", () => openPicker("dir", (dir) => { $("scan-root").value = dir; scheduleSave(); }, $("scan-root").value.trim()));
  $("knowledge-select").addEventListener("change", () => {
    $("knowledge-add-btn").disabled = !$("knowledge-select").value;
    // 教材内模式：下拉选中即设为唯一输入，无需再点按钮
    if ($("knowledge-select").value && currentMode() === "within-document") addKnowledgeSelection();
  });
  $("knowledge-add-btn").addEventListener("click", addKnowledgeSelection);
  $("files-add-btn").addEventListener("click", () => addFileRow());
  $("pick-files-btn").addEventListener("click", () => {
    openPicker("knowledge-file", (file) => {
      if (!fileRowsRaw.includes(file)) addFileRow(file);
    }, "/Users/xsc/d/try");
  });
  $("pick-outdir-btn").addEventListener("click", () => openPicker("out-dir", (dir) => { $("output-dir").value = dir; scheduleSave(); }, $("output-dir").value.trim()));
  $("preview-btn").addEventListener("click", doPreview);
  $("pprev-btn").addEventListener("click", doPromptPreview);
  $("process-btn").addEventListener("click", startProcess);
  $("stop-btn").addEventListener("click", stopProcess);
  $("browse-btn").addEventListener("click", doBrowse);
  $("browse-pick-btn").addEventListener("click", () => openPicker("out-dir", (dir) => { $("browse-dir").value = dir; doBrowse(); }, $("browse-dir").value.trim()));
  $("browse-open-btn").addEventListener("click", async () => {
    const dir = $("browse-dir").value.trim();
    if (dir) await api("/api/open-dir", { dir });
  });
  $("clear-log-btn").addEventListener("click", () => ($("process-log").innerHTML = ""));
  $("import-refresh-btn").addEventListener("click", loadImportSources);
  $("import-project-select").addEventListener("change", renderImportMapping);
  $("import-apply-btn").addEventListener("click", applyModelImport);
}

async function init() {
  bindEvents();
  try {
    const info = await api("/api/info", null, "GET");
    providers = info.providers || [];
    addLog(`服务已连接（端口 ${info.port}）`);
  } catch (e) {
    addLog(`⚠ 服务连接失败：${e.message}`);
  }
  try {
    const s = await api("/api/settings", null, "GET");
    applySettings(s.settings);
  } catch (e) {
    addLog(`⚠ 设置加载失败：${e.message}`);
  }
  loadPromptLibrary();
  loadImportSources(); // 模型设置迁移来源（同级项目 state.json）
}

init();
