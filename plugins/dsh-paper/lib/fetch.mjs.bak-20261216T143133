/**
 * 读论文取文的核心逻辑（不依赖 DSH 运行时，可单独用 node 调用）。
 *
 * 为什么要它：这台机器到 arXiv 只有 10–20 KB/s 且时常挂起；DSH 的 web_fetch
 * 有 30 秒硬预算，而且**不支持 application/pdf**。所以取文要分等级：
 *   1. OpenAlex API（~2s）拿标题/作者/摘要
 *   2. arXiv HTML / ar5iv（~10s，188KB）拿全文文本
 *   3. PDF 兜底：curl -4 断点续传（可跨多次调用累积）→ swift 提文本
 * 结果缓存到 $DSH_HOME/cache/papers/<slug>/，同一篇不重复下。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function papersDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  return join(home, "cache", "papers");
}

/** 从输入里认 arXiv 编号：'1706.03762' / 'arXiv:1706.03762v7' / arxiv.org/{abs,pdf,html}/... */
export function parseArxiv(input) {
  const s = String(input ?? "").trim();
  let m = /arxiv\.org\/(?:abs|pdf|html)\/([0-9]{4}\.[0-9]{4,5})(v\d+)?/iu.exec(s);
  if (m) return { id: m[1], version: m[2] ?? "" };
  m = /(?:arXiv:)?([0-9]{4}\.[0-9]{4,5})(v\d+)?$/u.exec(s);
  if (m) return { id: m[1], version: m[2] ?? "" };
  return null;
}

function slugOf(idOrUrl) {
  return String(idOrUrl).replace(/[^a-zA-Z0-9._-]+/gu, "_").slice(0, 80) || "paper";
}

function cacheDirFor(arx, input) {
  const key = arx ? `arxiv-${arx.id}${arx.version}` : slugOf(input);
  return join(papersDir(), key);
}


/** 论文库文件（页面插件写的那个）：$DSH_HOME/storages/paper-library.json */
export function libraryPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  return join(home, "storages", "paper-library.json");
}

/** 读论文库条目（文件不存在或坏了就返回空数组，不影响取文）。 */
export function loadLibraryEntries() {
  try {
    const d = JSON.parse(readFileSync(libraryPath(), "utf8"));
    return Array.isArray(d?.entries) ? d.entries : [];
  } catch {
    return [];
  }
}

/**
 * 先在论文库里找：
 *   · 有 arXiv 号 → 按编号精确匹配
 *   · 自由文本（标题/作者）→ 标题精确/子串/词元匹配
 * 返回 { entry, how } 或 null。只读，不写库。
 */
export function lookupLibrary(input) {
  const arx = parseArxiv(input);
  const entries = loadLibraryEntries();
  if (entries.length === 0) return null;
  if (arx) {
    const hit = entries.find((e) => String(e.arxivId ?? "").toLowerCase() === arx.id.toLowerCase());
    return hit ? { entry: hit, how: "arxiv" } : null;
  }
  const raw = String(input ?? "").trim();
  if (raw === "" || /^https?:\/\//iu.test(raw)) return null;
  const q = raw.toLowerCase();
  const tokens = q.split(/\s+/u).filter(Boolean);
  const norm = (v) => String(v ?? "").toLowerCase();
  let best = null;
  for (const e of entries) {
    const title = norm(e.title);
    const hay = `${title} ${norm((e.authors ?? []).join(" "))} ${norm(e.arxivId)}`;
    let score = 0;
    if (title === q) score = 100;
    else if (title.includes(q)) score = 80;
    else if (tokens.length > 0 && tokens.every((t) => title.includes(t))) score = 60;
    else if (tokens.length > 0 && tokens.every((t) => hay.includes(t))) score = 40;
    if (score > 0 && (best === null || score > best.score)) best = { entry: e, score };
  }
  return best === null ? null : { entry: best.entry, how: "text" };
}

/**
 * OpenAlex 搜索（自由文本 → 论文，再取其 arXiv 编号）。
 * 只有库/缓存没命中且输入不是编号/URL 时才会走到这里。
 */
export async function openAlexSearch(query) {
  try {
    const url = `https://api.openalex.org/works?search=${encodeURIComponent(String(query))}&per-page=5`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return [];
    const d = await res.json();
    return (d.results ?? []).map((w) => ({
      title: w.title ?? "",
      year: w.publication_year ?? null,
      doi: w.doi ?? null,
      authors: (w.authorships ?? []).map((a) => a.author?.display_name).filter(Boolean),
      abstract: abstractFromInvertedIndex(w.abstract_inverted_index),
      arxivId: /arxiv\.org\/abs\/([0-9]{4}\.[0-9]{4,5})/iu.exec(w.ids?.arxiv ?? "")?.[1] ?? null,
    }));
  } catch {
    return [];
  }
}
/** 起一个命令，拿 stdout/stderr（异步，不阻塞事件循环）。 */
function run(cmd, args, { timeoutMs = 120_000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let size = 0;
    let done = false;
    const finish = (code, timedOut = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut });
    };
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* 已退 */ } finish(-1, true); }, timeoutMs);
    child.stdout.on("data", (d) => { size += d.length; if (size <= maxBuffer) out.push(d); });
    child.stderr.on("data", (d) => { if (err.length < 50) err.push(d); });
    child.on("error", (e) => { err.push(Buffer.from(String(e.message))); finish(-1); });
    child.on("close", (code) => finish(code ?? -1));
  });
}

/** 用 curl 取一个 URL（强制 IPv4 + 重试；url 用 curl 的 -L 跟随跳转）。 */
async function curlText(url, { timeoutSec = 60 } = {}) {
  const r = await run("curl", [
    "-4", "-sS", "-L", "-A", "Mozilla/5.0", "--max-time", String(timeoutSec), "--retry", "2", "--retry-delay", "1", url,
  ], { timeoutMs: (timeoutSec + 10) * 1000 });
  return { ok: r.code === 0, text: r.stdout, error: r.code === 0 ? "" : (r.stderr || `curl 退出码 ${r.code}`).slice(0, 200) };
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&#39;|&apos;/gu, "'")
    .replace(/&nbsp;/gu, " ").replace(/&amp;/gu, "&")
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/gu, (_, n) => String.fromCodePoint(Number(n)));
}

/** 粗粒度 HTML → 文本。够用：arXiv HTML / ar5iv 都是语义化结构。 */
export function htmlToText(html) {
  let s = String(html ?? "");
  // arXiv HTML / ar5iv 的正文在 <article> 里；外面是导航（Back to arXiv / Why HTML? /
  // Report GitHub Issue / Last Moderation Date 等样板）。有 article 就只取它。
  const article = /<article\b[\s\S]*?<\/article>/iu.exec(s);
  if (article !== null && article[0].length > 2000) s = article[0];
  else {
    const main = /<main\b[\s\S]*?<\/main>/iu.exec(s);
    if (main !== null && main[0].length > 2000) s = main[0];
  }
  s = s.replace(/<(script|style|noscript|svg|head)[^>]*>[\s\S]*?<\/\1>/giu, " ");
  s = s.replace(/<br\s*\/?>/giu, "\n");
  s = s.replace(/<\/(p|div|section|article|li|tr|h[1-6]|table|blockquote|pre)>/giu, "\n");
  s = s.replace(/<[^>]+>/gu, " ");
  s = decodeEntities(s);
  s = s.replace(/[ \t\u00a0]+/gu, " ").replace(/\n\s*\n+/gu, "\n\n");
  return s.trim();
}

/** 从 OpenAlex 的倒排索引重建摘要。 */
function abstractFromInvertedIndex(index) {
  if (!index || typeof index !== "object") return "";
  const words = [];
  for (const [word, positions] of Object.entries(index)) {
    for (const p of positions ?? []) words[p] = word;
  }
  return words.filter(Boolean).join(" ").replace(/\s+/gu, " ").trim();
}

/** OpenAlex 元数据（快，~2s）。失败返回 null。 */
export async function openAlexMeta(arxId) {
  const url = `https://api.openalex.org/works/doi:10.48550/arXiv.${arxId}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const d = await res.json();
    return {
      title: d.title ?? "",
      authors: (d.authorships ?? []).map((a) => a.author?.display_name).filter(Boolean),
      year: d.publication_year ?? null,
      doi: d.doi ?? null,
      citedBy: d.cited_by_count ?? null,
      abstract: abstractFromInvertedIndex(d.abstract_inverted_index),
      source: "openalex",
    };
  } catch {
    return null;
  }
}

/** arXiv API 元数据（兜底；较慢）。 */
export async function arxivApiMeta(arxId) {
  const r = await curlText(`http://export.arxiv.org/api/query?id_list=${arxId}`, { timeoutSec: 30 });
  if (!r.ok) return null;
  const x = r.text;
  const pick = (re) => (new RegExp(re, "u").exec(x)?.[1] ?? "").replace(/\s+/gu, " ").trim();
  return {
    title: pick("<title>\\s*([\\s\\S]*?)</title>"),
    authors: [...x.matchAll(/<name>([^<]+)<\/name>/gu)].map((m) => m[1]).slice(0, 20),
    year: null, doi: null, citedBy: null,
    abstract: pick("<summary>\\s*([\\s\\S]*?)</summary>"),
    source: "arxiv-api",
  };
}

/**
 * 断点续传下载（curl -C -）。网络慢时由多次调用/多轮累积。
 * @returns {{ok:boolean, bytes:number, rounds:number, error:string}}
 */
export async function downloadPdf(url, dest, { rounds = 8, perRoundSec = 50, totalMs = 240_000 } = {}) {
  const start = Date.now();
  let lastErr = "";
  for (let i = 0; i < rounds; i += 1) {
    if (Date.now() - start > totalMs) { lastErr ||= "总时长超限"; break; }
    const r = await run("curl", [
      "-4", "-sS", "-L", "-A", "Mozilla/5.0", "-C", "-",
      "--max-time", String(perRoundSec), "--retry", "2", "--retry-delay", "1", "-o", dest, url,
    ], { timeoutMs: (perRoundSec + 10) * 1000 });
    if (r.code === 0) {
      return { ok: true, bytes: existsSync(dest) ? statSync(dest).size : 0, rounds: i + 1, error: "" };
    }
    // 416 = Range 已满足（文件已完整）
    if (/416|range/i.test(r.stderr) && existsSync(dest)) {
      return { ok: true, bytes: statSync(dest).size, rounds: i + 1, error: "" };
    }
    lastErr = (r.stderr || `curl 退出码 ${r.code}`).slice(0, 160);
    // 进度有增长就继续下一轮（续传）；没增长也继续，最多 rounds 轮
  }
  const bytes = existsSync(dest) ? statSync(dest).size : 0;
  return { ok: false, bytes, rounds, error: lastErr || "下载未完成" };
}

/** 用本机 swift 脚本（PDFKit）提取 PDF 文本。 */
export async function extractPdfText(pdfPath, { timeoutMs = 180_000 } = {}) {
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const script = join(home, "extract_pdf.swift");
  if (!existsSync(script)) return { ok: false, text: "", error: `找不到 ${script}` };
  const cache = join(home, ".swift-module-cache");
  try { mkdirSync(cache, { recursive: true }); } catch { /* 尽力 */ }
  const r = await run("swift", ["-module-cache-path", cache, script, pdfPath], { timeoutMs });
  if (r.code !== 0 || r.stdout.trim() === "") return { ok: false, text: r.stdout, error: (r.stderr || `swift 退出码 ${r.code}`).slice(0, 200) };
  return { ok: true, text: r.stdout, error: "" };
}

/**
 * 取一篇论文。
 * @param input - arXiv 编号/URL，或任意 URL
 * @param opts - { refresh?: boolean, allowPdf?: boolean }
 * @returns {{ok:boolean, message:string, meta?:object, text?:string, cacheDir?:string, source?:string}}
 */
export async function fetchPaper(input, { refresh = false, allowPdf = true } = {}) {
  const rawInput = String(input ?? "").trim();
  let arx = parseArxiv(rawInput);
  let searchNote = "";

  // ① 论文库优先：库里已有的同一篇（按 arXiv 号 / 标题 / 作者）直接命中，不联网。
  const libHit = lookupLibrary(rawInput);
  if (libHit !== null && arx === null && libHit.entry?.arxivId) {
    arx = { id: String(libHit.entry.arxivId), version: "" };
  }

  // ② 缓存目录：库里的 cacheId 优先（同一篇不产生第二份缓存）。
  let cacheDir = libHit !== null && libHit.entry?.cacheId
    ? join(papersDir(), libHit.entry.cacheId)
    : cacheDirFor(arx, rawInput);
  let textFile = join(cacheDir, "fulltext.txt");
  let metaFile = join(cacheDir, "meta.json");
  try { mkdirSync(cacheDir, { recursive: true }); } catch { /* 尽力 */ }

  if (!refresh && existsSync(textFile) && statSync(textFile).size > 500) {
    const text = readFileSync(textFile, "utf8");
    let meta = {};
    try { meta = JSON.parse(readFileSync(metaFile, "utf8")); } catch { /* 无 meta 也能用 */ }
    const how = libHit !== null ? "论文库命中" : "缓存命中";
    return { ok: true, message: `（${how}）${meta.title ?? ""}`, meta, text, cacheDir, source: meta.source ?? "cache", cached: true, fromLibrary: libHit !== null };
  }

  // ③ 库里/缓存没命中：自由文本（标题/作者）用 OpenAlex 搜索解析成 arXiv 编号，再联网取文。
  if (arx === null && !/^https?:\/\//iu.test(rawInput)) {
    const hits = await openAlexSearch(rawInput);
    const hit = hits.find((h) => h.arxivId);
    if (hit) {
      arx = { id: hit.arxivId, version: "" };
      searchNote = `（搜索命中：${hit.title}）`;
      cacheDir = cacheDirFor(arx, rawInput);
      textFile = join(cacheDir, "fulltext.txt");
      metaFile = join(cacheDir, "meta.json");
      try { mkdirSync(cacheDir, { recursive: true }); } catch { /* 尽力 */ }
      if (!refresh && existsSync(textFile) && statSync(textFile).size > 500) {
        const text = readFileSync(textFile, "utf8");
        let meta = {};
        try { meta = JSON.parse(readFileSync(metaFile, "utf8")); } catch { /* 无 meta 也能用 */ }
        return { ok: true, message: `（缓存命中）${meta.title ?? ""}${searchNote}`, meta, text, cacheDir, source: meta.source ?? "cache", cached: true, fromLibrary: false };
      }
    }
  }

  // 元数据
  let meta = null;
  if (arx) {
    meta = (await openAlexMeta(arx.id)) ?? (await arxivApiMeta(arx.id));
  }

  // 全文
  let text = "";
  let source = "";
  if (arx) {
    // 三个来源**并行**试，谁先拿到正文算谁（这台机到 arXiv 的链路时好时坏，
    // 串行会把 45s 的超时叠起来 —— 实测串行 75s，并行后取第一个成功的）。
    const candidates = [...new Set([
      `https://arxiv.org/html/${arx.id}${arx.version}`,
      `https://arxiv.org/html/${arx.id}`,
      `https://ar5iv.labs.arxiv.org/html/${arx.id}`,
      `https://ar5iv.labs.arxiv.org/html/${arx.id}${arx.version}`,
    ])];
    const pick = await Promise.any(candidates.map(async (url) => {
      const r = await curlText(url, { timeoutSec: 45 });
      if (!r.ok) throw new Error(`fetch failed ${url}`);
      const t = htmlToText(r.text);
      if (t.length <= 2000) throw new Error(`too short ${url}`);
      return { text: t, source: /ar5iv/u.test(url) ? "ar5iv" : "arxiv-html", url };
    })).catch(() => null);
    if (pick !== null) { text = pick.text; source = pick.source; }
    if (!text && allowPdf) {
      const pdf = join(cacheDir, "paper.pdf");
      const d = await downloadPdf(`https://arxiv.org/pdf/${arx.id}${arx.version}`, pdf);
      if (d.ok) {
        const e = await extractPdfText(pdf);
        if (e.ok) { text = e.text; source = "pdf"; }
      }
    }
  } else {
    const r = await curlText(String(input), { timeoutSec: 60 });
    if (r.ok) { text = htmlToText(r.text); source = "url"; }
    else return { ok: false, message: `取文失败：${r.error}`, cacheDir };
  }

  if (!text) return { ok: false, message: `没拿到正文（HTML/ar5iv 都没有，PDF 也没下完）${searchNote}`, meta, cacheDir, source };
  writeFileSync(textFile, text, "utf8");
  if (meta) writeFileSync(metaFile, JSON.stringify({ ...meta, source }, null, 2), "utf8");
  if (!meta) meta = { title: input, authors: [], year: null, abstract: "", source };
  return { ok: true, message: `已取到（来源：${source}，${text.length} 字符）${searchNote}`, meta, text, cacheDir, source, cached: false };
}
