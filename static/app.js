/* MinerU Web — vanilla JS, no build step.
 * Talks to /v1 (proxied by serve.py to the MinerU API). No CORS needed.
 *
 * Real MinerU 4.0.12 API (verified against OpenAPI + live calls):
 *   1) POST /v1/uploads                      {filename, bytes, mime_type}        -> upload{id, upload_headers}
 *   2) PUT  /v1/uploads/{id}/content         (raw bytes, Content-Type header)    -> {}
 *   3) POST /v1/uploads/{id}/complete        {}                                   -> {file:{id:"file-..."}}
 *   4) POST /v1/parse/jobs                   {files:[{source:{type:"file_id",file_id},page_range}],
 *                                             tier, ocr_mode, output_formats}    -> {job_id, status}
 *   5) GET  /v1/parse/jobs/{job_id}                                                                  -> JobAsyncResponse
 *   6) GET  /v1/files/{file_id}/content                                                          -> bytes
 *   tiers:  GET /v1/tiers   -> {data:[{id, description, current_model}]}
 *   health: GET /v1/health  -> {status, version, features:{output_formats, sources, webhook}}
 *   list:   GET /v1/parse/jobs?limit=N -> {data:[{job_id,status,created_at,file_count}]}
 *   cancel: DELETE /v1/parse/jobs/{job_id}
 */
(() => {
  "use strict";

  const API_BASE = ""; // same-origin; serve.py proxies /v1 -> MinerU
  const $ = (id) => document.getElementById(id);

  /* ── element refs ───────────────────────────────────────────── */
  const fileInput = $("file"), drop = $("drop"), dropInner = $("dropInner");
  const selList = $("selList"), selbar = $("selbar"), selCount = $("selCount"), selSize = $("selSize");
  const selNote = $("selNote");
  const tierSel = $("tier"), ocrSel = $("ocr"), pagesInput = $("pages");
  const formatsEl = $("formats"), runBtn = $("run"), runLabel = document.querySelector(".run-label");
  const progressCard = $("progressCard"), statusBadge = $("statusBadge"), cancelBtn = $("cancel");
  const progFiles = $("progFiles"), progTier = $("progTier"), progUpd = $("progUpd");
  const fileListView = $("fileList"), jobError = $("jobError");
  const jobErrMsg = $("jobErrMsg"), jobErrHint = $("jobErrHint"), retryBtn = $("retry");
  const uploadBar = $("uploadBar"), uploadFill = $("uploadFill");
  const resultCard = $("resultCard"), downloads = $("downloads"), resultMeta = $("resultMeta");
  const previewWrap = $("previewWrap"), preview = $("preview");
  const recentCard = $("recentCard"), recentList = $("recentList"), recentRefresh = $("recentRefresh");
  const connDot = $("connDot"), connText = $("connText"), connTest = $("connTest");
  const capCard = $("capCard"), capGrid = $("capGrid");
  const footBase = $("footBase");

  /* ── state ──────────────────────────────────────────────────── */
  // Extensions MinerU can parse (server rejects the rest).
  const PARSEABLE = /\.(pdf|png|jpe?g|bmp|gif|tiff?|webp|jp2?|docx?|pptx?|xlsx?|od[tps]|rtf|epub|html?|shtml|mhtml?|ofd|csv|tsv)$/i;
  // These only make sense on the flash (CPU) tier.
  const FLASH_ONLY = /\.(png|jpe?g|bmp|gif|tiff?|webp|jp2?|docx?|pptx?|xlsx?|od[tps]|rtf|epub|html?|shtml|mhtml?|ofd|csv|tsv)$/i;
  const isPdf = (n) => /\.pdf$/i.test(n);
  const MAX_BYTES = 200 * 1024 * 1024;
  // Output format -> download extension.
  const EXT = { markdown: "md", middle_json: "json", structured_content: "json", html: "html", latex: "tex", docx: "docx", zip: "zip" };
  // Tiers that load the heavier (GPU) model backend.
  const GPU_TIERS = new Set(["basic", "standard", "advanced"]);

  let selectedFiles = [];   // {file, name, size, file_id, flashOnly}
  let currentJobId = null;
  let pollTimer = null;
  let elapsedTimer = null;
  let startT = null;
  let tiers = [];
  let connAttempts = 0;    // how many times we've probed /v1/health since load

  /* ── tiny JSON fetch wrapper ────────────────────────────────── */
  async function api(path, opts = {}) {
    const res = await fetch(API_BASE + path, {
      method: opts.method || "GET",
      headers: opts.headers,
      body: opts.body,
    });
    let j = null;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) j = await res.json().catch(() => null);
    else j = await res.text().catch(() => null);
    if (!res.ok) {
      const msg = (j && (j.detail || j.message)) ||
        (j && j.error && (j.error.message || j.error.code)) ||
        `HTTP ${res.status}`;
      const e = new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
      e.status = res.status; e.body = j;
      throw e;
    }
    return { status: res.status, data: j, headers: res.headers };
  }

  /* ── server capabilities (health + tiers) ───────────────────── */
  function populateTiers(tierList) {
    const prev = tierSel.value;
    tierSel.innerHTML = "";
    const mk = (val, text) => { const o = document.createElement("option"); o.value = val; o.textContent = text; return o; };
    tierSel.appendChild(mk("flash", "Flash — CPU, fastest (default)"));
    tierSel.appendChild(mk("", "Auto (server default — usually GPU)"));
    for (const t of (tierList || [])) {
      if (!t || !t.id || t.id === "flash") continue;
      const tag = GPU_TIERS.has(t.id) ? "  ·  ⚡ needs GPU" : "";
      tierSel.appendChild(mk(t.id, `${t.id} — ${t.description || ""}${tag}`.trim()));
    }
    // Restore the user's choice on re-test; otherwise default to Flash (CPU-safe).
    const opts = [...tierSel.options];
    if (prev && opts.some((o) => o.value === prev)) tierSel.value = prev;
    else if (opts.some((o) => o.value === "flash")) tierSel.value = "flash";
    applyConstraints();
  }

  /* ── file selection ─────────────────────────────────────────── */
  function addFiles(files) {
    const rejected = [];
    selNote.hidden = true;
    for (const f of files) {
      if (selectedFiles.some((x) => x.name === f.name && x.size === f.size)) continue;
      if (!PARSEABLE.test(f.name)) { rejected.push(`${f.name} — unsupported format`); continue; }
      if (f.size > MAX_BYTES) { rejected.push(`${f.name} — over 200 MB`); continue; }
      const flashOnly = FLASH_ONLY.test(f.name);
      selectedFiles.push({ file: f, name: f.name, size: f.size, file_id: null, flashOnly });
      if (flashOnly) tierSel.value = "flash";
    }
    if (rejected.length) {
      selNote.hidden = false;
      selNote.innerHTML = `<b>Skipped ${rejected.length} file(s):</b><ul>${rejected.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>`;
    }
    renderFileList();
    applyConstraints();
  }

  function fmt(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1048576) return (bytes / 1024).toFixed(0) + " KB";
    return (bytes / 1048576).toFixed(1) + " MB";
  }

  function renderFileList() {
    selList.innerHTML = "";
    for (const s of selectedFiles) {
      const row = document.createElement("div");
      row.className = "selrow";
      row.innerHTML = `<span class="ico">📄</span><span class="nm"></span>` +
        (s.flashOnly ? `<span class="flash-tag">flash</span>` : "") +
        `<span class="sz">${fmt(s.size)}</span>`;
      row.querySelector(".nm").textContent = s.name;
      const rm = document.createElement("button");
      rm.className = "ghost small"; rm.textContent = "✕"; rm.type = "button";
      rm.onclick = () => { selectedFiles = selectedFiles.filter((x) => x !== s); renderFileList(); applyConstraints(); };
      row.appendChild(rm);
      selList.appendChild(row);
    }
    const total = selectedFiles.reduce((a, b) => a + b.size, 0);
    selCount.textContent = selectedFiles.length;
    selSize.textContent = fmt(total);
    selbar.hidden = selectedFiles.length === 0;
    applyConstraints();
  }

  /* ── upload: 3-step (init → PUT bytes w/ progress → complete) ─ */
  function putWithProgress(url, fileObj, headers, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", API_BASE + url, true);
      xhr.responseType = "text";
      for (const [k, v] of Object.entries(headers || {})) xhr.setRequestHeader(k, v);
      if (xhr.upload) xhr.upload.addEventListener("progress", (e) => {
        if (e.lengthComputable) onProgress && onProgress(e.loaded / e.total);
      });
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300)
        ? resolve()
        : reject(new Error(`Upload failed (HTTP ${xhr.status})`));
      xhr.onerror = () => reject(new Error("Upload failed (network error)"));
      xhr.send(fileObj);
    });
  }

  async function uploadOne(item, onProgress) {
    if (item.file_id) { onProgress && onProgress(1); return item.file_id; }
    const mime = item.file.type || "application/octet-stream";
    // 1) init
    const init = await api("/v1/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: item.name, bytes: item.size, mime_type: mime }),
    });
    const up = init.data;
    const uid = up.id;
    if (!uid) throw new Error("Upload init returned no id");
    // 2) PUT the raw bytes (XHR so we get a real progress bar)
    const headers = up.upload_headers || { "Content-Type": mime };
    await putWithProgress(`/v1/uploads/${uid}/content`, item.file, headers, onProgress);
    // 3) complete -> the real file id lives in data.file.id
    const done = await api(`/v1/uploads/${uid}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const fileId = done.data && done.data.file && done.data.file.id;
    if (!fileId) throw new Error("Upload did not return a file id");
    item.file_id = fileId;
    return fileId;
  }

  /* ── job lifecycle ──────────────────────────────────────────── */
  function requestedFormats() {
    return [...formatsEl.querySelectorAll("input:checked")].map((i) => i.value);
  }

  async function startJob() {
    if (!selectedFiles.length) return;
    const formats = requestedFormats();
    if (!formats.length) { selNote.hidden = false; selNote.innerHTML = "<b>Pick at least one output format.</b>"; return; }
    resetProgress();
    progressCard.hidden = false;
    setBusy(true, "Uploading…");
    startT = Date.now();

    try {
      const n = selectedFiles.length;
      uploadBar.hidden = false;
      uploadFill.style.width = "0%";
      for (let i = 0; i < n; i++) {
        setBusy(true, `Uploading ${i + 1}/${n}…`);
        await uploadOne(selectedFiles[i], (frac) => {
          uploadFill.style.width = (((i + frac) / n) * 100).toFixed(1) + "%";
        });
      }
      uploadFill.style.width = "100%";

      setBusy(true, "Submitting…");
      const pages = pagesInput.value.trim();
      const body = {
        files: selectedFiles.map((f) => ({
          source: { type: "file_id", file_id: f.file_id },
          page_range: isPdf(f.name) ? (pages || "all") : null,
        })),
        tier: tierSel.value || null,
        ocr_mode: ocrSel.value || "auto",
        output_formats: formats,
      };
      const r = await api("/v1/parse/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      currentJobId = r.data.job_id;
      if (!currentJobId) throw new Error("Server returned no job id");
      progTier.textContent = tierSel.value || "auto";
      progFiles.textContent = selectedFiles.length;
      setStep("queued");
      startPolling();
    } catch (e) {
      stopPolling();
      setBusy(false, "Convert");
      uploadBar.hidden = true;
      showError(`⚠ ${e.message}`, failureHint(e.message), true);
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(poll, 1500);
    elapsedTimer = setInterval(tickElapsed, 250);
    poll();
  }
  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
  }
  function tickElapsed() {
    if (!startT) return;
    const s = Math.floor((Date.now() - startT) / 1000);
    const m = Math.floor(s / 60), ss = s % 60;
    $("elapsed").textContent = `${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  }

  async function poll() {
    if (!currentJobId) return;
    let job;
    try { job = (await api(`/v1/parse/jobs/${currentJobId}`)).data; } catch { return; }
    renderFiles(job.files);
    const st = job.status || "queued";
    statusBadge.textContent = st;
    statusBadge.className = "badge " + st;
    progTier.textContent = job.tier || progTier.textContent;
    if (job.progress) progFiles.textContent = `${job.progress.completed}/${job.progress.total}`;
    if (job.finished_at || job.started_at) progUpd.textContent = new Date(job.finished_at || job.started_at).toLocaleTimeString();
    setStep(st);
    if (["completed", "partial", "failed", "canceled"].includes(st)) {
      stopPolling();
      setBusy(false, "Convert");
      uploadBar.hidden = true;
      setStep(st === "failed" || st === "canceled" ? "fail" : "done");
      if (st === "completed" || st === "partial") {
        if (jobHasErrors(job)) showJobError(job);
        renderResult(job, requestedFormats());
      } else {
        showJobError(job);
      }
      selectedFiles.length = 0;
      renderFileList();
      loadRecent();
    }
  }

  function jobHasErrors(job) {
    return (job.files || []).some((f) => f && f.error);
  }

  function renderFiles(files) {
    fileListView.innerHTML = "";
    if (!files) return;
    for (const f of files) {
      const row = document.createElement("div");
      row.className = "filerow";
      const st = f.status || "queued";
      row.innerHTML = `<span class="s">📄</span><span class="nm"></span><span class="st ${st}">${st}</span>`;
      row.querySelector(".nm").textContent = f.name || f.file_id;
      fileListView.appendChild(row);
    }
  }

  function renderResult(job, requested) {
    resultCard.hidden = false;
    downloads.innerHTML = "";
    previewWrap.hidden = true;
    const byFmt = {};
    for (const f of (job.files || [])) {
      const of = f.output_files || {};
      for (const k of Object.keys(of)) if (of[k]) (byFmt[k] = byFmt[k] || []).push({ file: f, entry: of[k] });
    }
    const order = requested.filter((k) => byFmt[k]);
    if (!order.length) order.push(...Object.keys(byFmt));

    resultMeta.textContent = job.tier ? `tier ${job.tier}` : "";

    for (const fmtKey of order) {
      for (const { file, entry } of byFmt[fmtKey]) {
        const url = `/v1/files/${entry.file_id}/content`;
        const ext = EXT[fmtKey] || fmtKey;
        const fname = `${file.name || "document"}.${ext}`;
        const ico = fmtKey === "zip" ? "📦" : fmtKey === "markdown" ? "📝" : "🧾";
        const row = document.createElement("div");
        row.className = "dl-row";
        row.innerHTML = `<span class="dl-ico">${ico}</span>
          <span class="dl-meta"><strong></strong><span>${fmtKey}${entry.bytes ? " · " + fmt(entry.bytes) : ""}</span></span>`;
        row.querySelector("strong").textContent = fname;
        const a = document.createElement("a");
        a.className = "dl-btn"; a.href = url; a.download = fname;
        a.textContent = "Download";
        row.appendChild(a);
        if (fmtKey === "markdown") {
          const pv = document.createElement("button");
          pv.className = "dl-btn ghost2"; pv.textContent = "Preview"; pv.style.marginLeft = "8px";
          pv.onclick = async () => {
            previewWrap.hidden = false;
            preview.textContent = "Loading…";
            try {
              const res = await fetch(url);
              preview.textContent = res.ok ? await res.text() : "Preview unavailable.";
            } catch { preview.textContent = "Preview unavailable."; }
          };
          row.appendChild(pv);
        }
        downloads.appendChild(row);
      }
    }
  }

  /* ── failure surfacing (real reason + hint + retry) ─────────── */
  function failureHint(errStr) {
    const s = (errStr || "").toLowerCase();
    if (/(engine core|core proc|initialization failed|no kernel|cuda|out of memory|\boom\b|memoryerror|insufficient memory)/.test(s))
      return "GPU / model-load failure (not enough VRAM, or the GPU model isn't available). Switch to the Flash tier (CPU) and retry, or check the server's GPU.";
    if (/(model not found|no such file|cannot find|missing model|failed to download)/.test(s))
      return "A required model is missing on the server. Make sure the MinerU models are downloaded, then retry.";
    if (/(timed out|timeout|deadline exceeded)/.test(s))
      return "The job timed out. Large files can exceed the server timeout — try Flash or fewer pages, then retry.";
    if (/(unauthor|forbidden|api key|permission|401|403)/.test(s))
      return "The server rejected the request (API key / permissions). Check the MinerU server config.";
    if (/(file not found|not found)/.test(s))
      return "The referenced file was not found (it may have expired). Re-upload and retry.";
    return null;
  }

  function showError(title, hint, canRetry) {
    jobError.hidden = false;
    jobErrMsg.textContent = title;
    if (hint) { jobErrHint.hidden = false; jobErrHint.textContent = hint; }
    else jobErrHint.hidden = true;
    retryBtn.hidden = !canRetry;
  }

  function showJobError(job) {
    const parts = [];
    for (const f of (job.files || [])) {
      if (!f || !f.error) continue;
      const raw = typeof f.error === "string" ? f.error : (f.error.message || JSON.stringify(f.error));
      parts.push((f.name ? f.name + ": " : "") + raw);
    }
    const top = typeof job.error === "string" ? job.error : (job.error && job.error.message);
    const raw = parts.join("\n") || top || "Job failed.";
    showError("⚠ " + raw.split("\n")[0], failureHint(raw), true);
  }

  /* ── stepper ────────────────────────────────────────────────── */
  function setStep(st) {
    const steps = { queued: 0, running: 1, done: 2, completed: 2, partial: 2, failed: 2, canceled: 2 };
    const idx = st in steps ? steps[st] : 0;
    const els = document.querySelectorAll("#stepper .step");
    els.forEach((el, i) => {
      el.classList.toggle("active", i === idx && st !== "done");
      el.classList.toggle("done", i < idx);
    });
    if (st === "done") els.forEach((el) => { el.classList.add("done"); el.classList.remove("active"); });
    if (st === "fail") els[idx].classList.add("fail");
  }

  /* ── progress card control ──────────────────────────────────── */
  function resetProgress() {
    currentJobId = null;
    stopPolling();
    progressCard.hidden = true;
    resultCard.hidden = true;
    previewWrap.hidden = true;
    fileListView.innerHTML = "";
    jobError.hidden = true;
    jobErrHint.hidden = true;
    retryBtn.hidden = true;
    uploadBar.hidden = true;
    uploadFill.style.width = "0%";
    statusBadge.textContent = "queued";
    statusBadge.className = "badge";
    startT = null;
  }

  function setBusy(busy, label) {
    runBtn.classList.toggle("busy", busy);
    runBtn.disabled = busy || !runEnabled();
    runLabel.textContent = label || "Convert";
  }

  function runEnabled() {
    return selectedFiles.length > 0 && requestedFormats().length > 0 && !pollTimer;
  }

  /* ── connection status ──────────────────────────────────────── */
  function setConn(ok, busy) {
    connDot.className = "dot " + (busy ? "busy" : ok ? "ok" : "err");
    connText.textContent = busy ? "Testing…" : ok ? "Connected" : "Offline";
    if (ok) capCard.hidden = false;
  }

  function renderCaps(health, tierList) {
    if (!health) return;
    capGrid.innerHTML = "";
    const items = [];
    if (health.version) items.push(["Version", "MinerU " + health.version]);
    const f = health.features || {};
    if (f.output_formats && f.output_formats.length) items.push(["Formats", f.output_formats.join(", ")]);
    if (f.sources && f.sources.length) items.push(["Sources", f.sources.join(", ")]);
    if (tierList && tierList.length) items.push(["Tiers", tierList.map((t) => t.id).join(", ")]);
    for (const [k, v] of items) {
      const d = document.createElement("div");
      d.className = "cap";
      d.innerHTML = `<b></b><span>${esc(k)}</span>`;
      d.querySelector("b").textContent = v;
      capGrid.appendChild(d);
    }
  }

  async function testConnection() {
    setConn(false, true);
    try {
      const h = await api("/v1/health");
      const health = h.data || {};
      let tierList = [];
      try {
        const t = await api("/v1/tiers");
        tierList = (t.data && t.data.data) || [];
      } catch { /* tiers optional */ }
      tiers = tierList;
      populateTiers(tierList);
      renderCaps(health, tierList);
      setConn(true);
      loadRecent();
    } catch (e) {
      setConn(false);
      // MinerU may still be loading models behind us (especially right after
      // `docker compose up`). Re-probe a few times so the UI flips to
      // "Connected" on its own instead of forcing a manual page refresh.
      connAttempts++;
      if (connAttempts < 20) setTimeout(testConnection, 3000);
    }
  }

  /* ── recent jobs (re-download past results) ─────────────────── */
  async function loadRecent() {
    let list;
    try {
      const res = await api("/v1/parse/jobs?limit=8");
      list = (res.data && res.data.data) || (Array.isArray(res.data) ? res.data : []);
    } catch { return; }
    if (!list.length) { recentCard.hidden = true; return; }
    recentCard.hidden = false;
    recentList.innerHTML = "";
    for (const j of list) {
      if (!j || !j.job_id) continue;
      const s = j.status || "queued";
      const when = j.created_at ? new Date(j.created_at).toLocaleString() : "";
      const n = j.file_count != null ? j.file_count : 0;
      const openable = s === "completed" || s === "partial";
      const row = document.createElement("div");
      row.className = "recent-row" + (openable ? " openable" : "");
      const meta = [`${n} file${n === 1 ? "" : "s"}`, when].filter(Boolean).join(" · ");
      row.innerHTML =
        `<span class="r-st ${s}">${esc(s)}</span>` +
        `<span class="r-nm"></span>` +
        `<span class="r-meta hint">${esc(meta)}</span>`;
      row.querySelector(".r-nm").textContent = j.job_id.length > 22 ? j.job_id.slice(0, 22) + "…" : j.job_id;
      if (openable) {
        row.title = "Open downloads";
        row.onclick = () => openRecentJob(j.job_id);
      }
      recentList.appendChild(row);
    }
  }

  async function openRecentJob(id) {
    try {
      const job = (await api(`/v1/parse/jobs/${id}`)).data;
      renderResult(job, ["markdown", "middle_json", "structured_content", "zip"]);
      resultCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (e) {
      selNote.hidden = false;
      selNote.innerHTML = "<b>Couldn't open that job:</b> " + esc(e.message);
    }
  }

  /* ── constraints ────────────────────────────────────────────── */
  function applyConstraints() {
    // Force flash tier when any selected file only supports flash.
    if (selectedFiles.some((s) => s.flashOnly)) tierSel.value = "flash";
    runBtn.disabled = !runEnabled();
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  /* ── events ─────────────────────────────────────────────────── */
  fileInput.addEventListener("change", () => { addFiles([...fileInput.files]); fileInput.value = ""; });
  ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("drag"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("drag"); }));
  drop.addEventListener("drop", (e) => { if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]); });
  $("selClear").addEventListener("click", () => { selectedFiles = []; renderFileList(); });
  runBtn.addEventListener("click", startJob);
  cancelBtn.addEventListener("click", async () => {
    if (!currentJobId) return;
    try { await api(`/v1/parse/jobs/${currentJobId}`, { method: "DELETE" }); } catch { /* already gone */ }
    stopPolling(); setBusy(false, "Convert"); progressCard.hidden = true;
  });
  connTest.addEventListener("click", testConnection);
  retryBtn.addEventListener("click", () => startJob());
  recentRefresh.addEventListener("click", () => loadRecent());
  formatsEl.addEventListener("change", () => { runBtn.disabled = !runEnabled(); });
  tierSel.addEventListener("change", applyConstraints);

  /* ── init ───────────────────────────────────────────────────── */
  document.addEventListener("DOMContentLoaded", () => {
    footBase.textContent = API_BASE || "/v1 (same-origin proxy)";
    testConnection();
  });
})();
