/**
 * dsh-paper —— 读论文取文工具。
 *
 * 与 web_fetch 的分工：web_search / web_fetch 走的是 30s 硬预算 + 只支持 HTML；
 * 论文整篇是 PDF，且这台机器到 arXiv 只有 10–20 KB/s。所以这里：
 *   OpenAlex 元数据（快）→ arXiv HTML/ar5iv 全文（中等）→ PDF 断点续传（兜底）
 * 正文落到 $DSH_HOME/cache/papers/<id>/fulltext.txt，工具只回摘要 + 路径，正文用 read 取。
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import { fetchPaper, papersDir } from "./fetch.mjs";

export const name = "paper";
export const inject = ["tools"];

function resolveHostPackage(specifier) {
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const anchors = [
    join(home, "profiles", "web", "package.json"),
    join(home, "package.json"),
    join(homedir(), ".dsh", "harness", "current", "package.json"),
  ];
  for (const anchor of anchors) {
    try { return createRequire(anchor).resolve(specifier); } catch { /* 换下一个 */ }
  }
  throw new Error(`无法解析 ${specifier}`);
}
let toolsModule;
async function loadTools() {
  toolsModule ??= await import(pathToFileURL(resolveHostPackage("@deepseek-ai/dsh-tools")).href);
  return toolsModule;
}

export const DESCRIPTION = `取一篇论文的正文（比 web_fetch 耐网络抖动，支持 PDF）。

**先查论文库、再联网**：库里/缓存里已有的同一篇会直接命中（不联网），避免重复抓取。
- input: arXiv 编号（1706.03762）、arXiv/论文 URL，或**标题关键词**（先在论文库里找，没找到再用 OpenAlex 搜索解析成 arXiv 编号）
- refresh: 忽略库/缓存重新取（默认 false；只有确实要更新时才用）
- allowPdf: HTML/ar5iv 都没有时是否退回 PDF 下载（默认 true；很慢，可能几分钟）

返回：命中来源（论文库/缓存/联网）+ 标题/作者/摘要 + 正文落盘路径。正文不直接塞进结果 ——
用 read 工具读那个路径（带 offset/limit），需要哪段读哪段。`;

// 注：**不是** JSON Schema 的写法 —— DSH 的 parameters 是「属性名 → 值 schema」的映射，
// required 写在属性上；output 是 { schema, render }（schema 是单个值 schema）。
const PARAMETERS = {
  input: { type: "string", description: "arXiv 编号/URL，或论文页面 URL", required: true },
  refresh: { type: "boolean", description: "忽略缓存重新取" },
  allowPdf: { type: "boolean", description: "没有 HTML 版时是否退回 PDF（慢）" },
};

const OUTPUT = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean", required: true },
      message: { type: "string", required: true },
    },
  },
  render: (_args, value) => [{ type: "text", text: String(value?.message ?? "") }],
};

export function apply(ctx) {
  ctx.effect(() => {
    let disposed = false;
    loadTools().then(({ defineTool }) => {
      if (disposed) return;
      ctx.tools.register(defineTool({
        name: "paper",
        description: DESCRIPTION,
        parameters: PARAMETERS,
        output: OUTPUT,
        timeoutMs: 300_000,
        isConcurrencySafe: () => false,
        async execute(args) {
          try {
            const r = await fetchPaper(String(args.input), {
              refresh: args.refresh === true,
              allowPdf: args.allowPdf !== false,
            });
            if (!r.ok) return { ok: false, message: r.message };
            const m = r.meta ?? {};
            const hitNote = r.cached === true
              ? `命中：${r.fromLibrary === true ? "论文库" : "缓存"}（未联网）`
              : "命中：联网取文";
            const lines = [
              hitNote,
              `标题：${m.title ?? "（未知）"}`,
              `作者：${(m.authors ?? []).slice(0, 8).join(", ")}${(m.authors ?? []).length > 8 ? " …" : ""}`,
              `年份：${m.year ?? "?"}　引用：${m.citedBy ?? "?"}　来源：${r.source}`,
              m.abstract ? `\n摘要：${m.abstract}` : "",
              `\n正文：${r.text.length} 字符 → ${r.cacheDir}/fulltext.txt`,
              "（用 read 工具读该文件；需要哪段读哪段，不要整篇倒进上下文）",
            ].filter(Boolean);
            return { ok: true, message: lines.join("\n") };
          } catch (error) {
            return { ok: false, message: `paper 出错：${error?.message ?? error}` };
          }
        },
      }));
    }).catch((error) => {
      // ctx.logger 的形状在不同 DSH 版本里不一样；这里只做尽力记录，不让它影响加载
      try { if (typeof ctx.logger === "function") ctx.logger(`dsh-paper 加载失败: ${error?.message ?? error}`); } catch { /* 忽略 */ }
    });
    return () => { disposed = true; };
  }, "paper.tool");
}
