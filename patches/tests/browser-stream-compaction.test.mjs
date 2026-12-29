// 验证 DSH 0.4 浏览器端 assistant/message.stream 压缩补丁。
// 从打过补丁的 bundle 抽出真实函数运行，并用 dsh-llm 的 assistantStreamFirstTokenTime 作参考实现。
// 用法：node patches/tests/browser-stream-compaction.test.mjs [@deepseek-ai 目录]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const base = process.argv[2]
  || path.join(os.homedir(), '.dsh', 'harness', 'current', 'node_modules', '@deepseek-ai');
const controllerPath = path.join(base, 'dsh-api-session-controller/lib/client.js');
const trajectoryPath = path.join(base, 'dsh-client-ui-trajectory/lib/client.js');
const statsPath = path.join(base, 'dsh-experimental-client-ui-stats/lib/client.js');
const llmStreamPath = path.join(base, 'dsh-llm/lib/types/assistant-stream.js');
const controllerSrc = fs.readFileSync(controllerPath, 'utf8');
const trajectorySrc = fs.readFileSync(trajectoryPath, 'utf8');
const statsSrc = fs.readFileSync(statsPath, 'utf8');
const { assistantStreamFirstTokenTime } = await import(pathToFileURL(llmStreamPath).href);

function extractFn(src, name) {
  const m = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(').exec(src);
  if (!m) throw new Error('function not found: ' + name);
  let i = src.indexOf('{', m.index);
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, j + 1);
    }
  }
  throw new Error('unbalanced braces: ' + name);
}

const helperCode = ['firstTokenTimeOfAssistantStream', 'compactAssistantMessageForBrowser', 'compactWireRecord', 'compactWireRecords']
  .map((name) => extractFn(controllerSrc, name)).join('\n');
const ctrl = new Function('assertSessionWireEvent', helperCode
  + '\nreturn { compactAssistantMessageForBrowser, compactWireRecords, compactWireRecord };')(() => {});
const { compactAssistantMessageForBrowser } = ctrl;

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail || ''); }
}

// ── 1. 真实事件形状 ────────────────────────────────────────────────
const stream1 = [
  { type: 'chunk', time: 1000, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
  { type: 'chunk', time: 1010, chunk: { type: 'reasoning-delta', text: '' } },
  { type: 'chunk', time: 1020, chunk: { type: 'reasoning-delta', text: 'h' } },
  { type: 'chunk', time: 1030, chunk: { type: 'text-delta', text: 'x' } },
];
const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
const baseEvent = {
  type: 'assistant/message', seq: 7, time: 2000, surfaceOp: 'append',
  data: {
    turn: 1, step: 2, interrupted: false, extra: 'keep',
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    usage, stream: stream1,
  },
};
const compacted = compactAssistantMessageForBrowser(baseEvent);
check('剥离 stream，保留其余 data 字段', compacted.data.stream === undefined
  && compacted.data.extra === 'keep' && compacted.data.interrupted === false
  && JSON.stringify(compacted.data.message) === JSON.stringify(baseEvent.data.message)
  && JSON.stringify(compacted.data.usage) === JSON.stringify(usage));
check('事件外壳不变（type/seq/time/surfaceOp）', compacted.type === baseEvent.type && compacted.seq === 7
  && compacted.time === 2000 && compacted.surfaceOp === 'append');
check('firstTokenTime 与参考实现一致', compacted.data.firstTokenTime === assistantStreamFirstTokenTime(stream1)
  && compacted.data.firstTokenTime === 1020, String(compacted.data.firstTokenTime));
check('不修改原事件对象', baseEvent.data.stream === stream1 && baseEvent.data.firstTokenTime === undefined);

// ── 2. 各种 compact run 记录 ───────────────────────────────────────
const cases = [
  [{ type: 'chunk', time: 500, chunk: { type: 'text-delta', text: 'a' } }],
  [{ type: 'chunk', time: 500, chunk: { type: 'tool-call-delta', argumentsDelta: '', name: 'read' } }],
  [{ type: 'chunk', time: 501, chunk: { type: 'tool-call-delta', argumentsDelta: '{}' } }],
  [{ type: 'reasoning-chunks', time0: 100, dt: [7, 8], texts: ['', '', 'r'] }],
  [{ type: 'text-chunks', time0: 100, dt: [7, 8], texts: ['', 't'] }],
  [{ type: 'tool-call-chunks', time0: 100, dt: [7, 8], args: ['', '{}'], name: 'bash' }],
];
let refOk = 0;
for (const stream of cases) {
  const ev = { ...baseEvent, data: { ...baseEvent.data, stream } };
  const out = compactAssistantMessageForBrowser(ev);
  if (out.data.firstTokenTime === assistantStreamFirstTokenTime(stream) && out.data.stream === undefined) refOk++;
}
check('所有 compact run / delta 类型 firstTokenTime 与参考一致', refOk === cases.length, `${refOk}/${cases.length}`);

// ── 3. 无 usage / attempt / 非 assistant/message 不动 ──────────────
const noUsage = { ...baseEvent, data: { ...baseEvent.data, usage: undefined } };
check('无 usage（undefined）保留 stream', compactAssistantMessageForBrowser(noUsage) === noUsage);
const nullUsage = { ...baseEvent, data: { ...baseEvent.data, usage: null } };
check('无 usage（null）保留 stream', compactAssistantMessageForBrowser(nullUsage) === nullUsage);
const attempt = { type: 'assistant/attempt', seq: 8, time: 1, data: { turn: 1, step: 2, stream: stream1 } };
check('assistant/attempt 保留 stream', compactAssistantMessageForBrowser(attempt) === attempt);
const user = { type: 'user/message', seq: 9, time: 1, data: { content: [] } };
check('非 assistant/message 原样返回', compactAssistantMessageForBrowser(user) === user);

// ── 4. 畸形 stream 不抛 ─────────────────────────────────────────────
const bad = { ...baseEvent, data: { ...baseEvent.data, stream: [{ type: 'reasoning-chunks', time0: 1, dt: null, texts: ['x'] }] } };
let threw = false;
let outBad;
try { outBad = compactAssistantMessageForBrowser(bad); } catch { threw = true; }
check('畸形 stream：不抛、仍剥离、firstTokenTime 缺省', !threw && outBad.data.stream === undefined
  && outBad.data.firstTokenTime === undefined);

// ── 5. record 包装与 transport 三处入口 ─────────────────────────────
const rawRecord = { type: 'event', event: baseEvent };
const outRecord = ctrl.compactWireRecord(rawRecord);
check('compactWireRecord 保留外层 record 形状', outRecord.type === 'event' && outRecord !== rawRecord
  && outRecord.event.data.stream === undefined && outRecord.event.data.firstTokenTime === 1020);
const nonRecord = { type: 'event', event: user };
check('compactWireRecord 非目标事件保持同一对象', ctrl.compactWireRecord(nonRecord) === nonRecord);
check('snapshot 入口使用 compactWireRecords', controllerSrc.includes('const records=compactWireRecords(frame.records)')
  && !controllerSrc.includes('for(const record of frame.records)assertSessionWireEvent(record.event);'));
check('live entry 入口使用 compactWireRecord', controllerSrc.includes('yield{type:`entry`,entry:compactWireRecord(frame)}')
  && !controllerSrc.includes('assertSessionWireEvent(frame.event);yield{type:`entry`,entry:frame}'));
check('readPage 入口使用 compactWireRecords', controllerSrc.includes('records:compactWireRecords(result.value.records)')
  && !controllerSrc.includes('for(const record of result.value.records)assertSessionWireEvent(record.event);return result.value}'));
check('compactWireRecord 仍先做 wire 校验', /function compactWireRecord\(record\)\{\s*assertSessionWireEvent\(record\.event\);/.test(controllerSrc));

// ── 6. trajectory / stats 的 firstTokenTime 守卫 ────────────────────
const settleTiming = extractFn(trajectorySrc, 'settleTiming');
const settle = new Function('assistantStreamFirstTokenTime', settleTiming + '\nreturn settleTiming;')(
  (stream) => (stream && stream[0] && stream[0].time === 222 ? 222 : undefined),
);
check('trajectory：优先 data.firstTokenTime', settle({ firstTokenTime: undefined }, { data: { firstTokenTime: 111 } }).firstTokenTime === 111);
check('trajectory：无 stream 无 firstTokenTime 不抛', settle({ firstTokenTime: undefined }, { data: {} }).firstTokenTime === undefined);
check('trajectory：有 stream 的旧事件仍走 helper', settle({ firstTokenTime: undefined }, { data: { stream: [{ time: 222 }] } }).firstTokenTime === 222);
check('trajectory：已有 state.firstTokenTime 优先', settle({ firstTokenTime: 55 }, { data: { firstTokenTime: 111 } }).firstTokenTime === 55);
check('experimental stats 已加 firstTokenTime 守卫', statsSrc.includes('event.data.firstTokenTime!==void 0?event.data.firstTokenTime'));

console.log(`\n  ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
