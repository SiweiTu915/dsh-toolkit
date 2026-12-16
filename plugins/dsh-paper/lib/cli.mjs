#!/usr/bin/env node
/** 命令行入口：node lib/cli.mjs <arxiv id|url> [--refresh] [--no-pdf] [--meta] */
import { fetchPaper } from "./fetch.mjs";

const argv = process.argv.slice(2);
const input = argv.find((a) => !a.startsWith("--"));
if (!input) { console.error("用法: node cli.mjs <arxiv id|url> [--refresh] [--no-pdf] [--meta]"); process.exit(2); }
const r = await fetchPaper(input, { refresh: argv.includes("--refresh"), allowPdf: !argv.includes("--no-pdf") });
console.log(JSON.stringify({ ok: r.ok, message: r.message, source: r.source, cacheDir: r.cacheDir, meta: r.meta ?? null, chars: r.text?.length ?? 0 }, null, 2));
if (argv.includes("--meta")) process.exit(r.ok ? 0 : 1);
if (r.ok) {
  console.log("\n===== 正文前 2000 字 =====");
  console.log(r.text.slice(0, 2000));
}
process.exit(r.ok ? 0 : 1);
