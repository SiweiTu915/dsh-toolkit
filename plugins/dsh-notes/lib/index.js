/**
 * dsh-notes —— 把用户手写的常驻约束（$DSH_HOME/agent-notes.md）每轮注入系统提示。
 *
 * 从 dsh-work 里**单独拆出来**的：工作项那条线（右侧栏「需要你」、work 工具、
 * 待办注入、work-live 快照）已经拿掉，但 agent-notes.md 是用户手写的长期约束
 * （分区规则、正本归属、硬约束），不能跟着一起没了。
 *
 * 动态内容放 `context()` 而不是 `section()`：section 会被冻结进 system/message
 * 日志，context 才每次装配重算。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const name = "notes";
export const inject = ["systemPrompt"];

/** 约束文件路径；DSH_WORK_NOTES 可覆盖（沿用原来 dsh-work 的约定）。 */
export function notesPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  return process.env.DSH_WORK_NOTES ?? join(home, "agent-notes.md");
}

/**
 * 读取常驻约束文本。
 * @param maxChars - 截断上限（防止把整个文件塞进提示词）。
 * @returns 文本；文件不存在或为空时返回空串。
 */
export function renderNotes(maxChars = 1200) {
  const file = notesPath();
  if (!existsSync(file)) return "";
  let text = "";
  try {
    text = readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（已截断，完整内容见 ${file}）`;
}

export function apply(ctx) {
  ctx.effect(() => {
    ctx.systemPrompt.context({
      name: "work:notes",
      order: 155,
      interpolate: false,
      text: () => {
        try {
          const notes = renderNotes();
          return notes ? `常驻约束（来自 agent-notes.md，用户手写；与工具权限无关）：\n${notes}` : "";
        } catch {
          return "";
        }
      },
    });
    return () => {};
  }, "notes.systemPrompt");
}
