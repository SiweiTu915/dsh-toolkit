#!/usr/bin/env node
// 给 DSH 0.4 的 Web 客户端打「剥离 assistant/message.stream」补丁（仅改浏览器端 bundle）。
//
// 用法：
//   node patches/apply-0.4.0-browser-stream-compaction.mjs [@deepseek-ai 目录]
// 默认目录：~/.dsh/harness/current/node_modules/@deepseek-ai
//
// 做三件事：
//   1. dsh-api-session-controller/lib/client.js：校验 wire 事件后，对带 data.usage 的 assistant/message
//      删除 data.stream，并在 data 上留一个很小的 firstTokenTime；历史页、首屏、旧页与实时条目都走这里。
//      （无 usage 的中断消息、assistant/attempt 保留 stream：token-meter 的 usage 兜底要用）
//   2. dsh-client-ui-trajectory/lib/client.js：settleTiming 优先读 data.firstTokenTime，再回退 stream。
//   3. dsh-experimental-client-ui-stats/lib/client.js（当前 profile 未启用，顺手适配）：同样优先 firstTokenTime。
//
// 幂等：已打过会直接跳过。DSH 升级/重装会覆盖 node_modules，升级后重新运行即可。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = process.argv[2]
  || path.join(os.homedir(), '.dsh', 'harness', 'current', 'node_modules', '@deepseek-ai');
const helpers = fs.readFileSync(path.join(here, 'dsh-0.4.0-stream-compaction-helper.js.txt'), 'utf8');

const controllerTarget = {
  name: 'dsh-api-session-controller/lib/client.js',
  marker: 'function compactAssistantMessageForBrowser',
  edits: [
    ['function assertSessionWireEvent(value){', '\n' + helpers + 'function assertSessionWireEvent(value){'],
    [
      'if(frame.type===`snapshot`){for(const record of frame.records)assertSessionWireEvent(record.event);if(frame.assistantStream===void 0)throw',
      'if(frame.type===`snapshot`){const records=compactWireRecords(frame.records);if(frame.assistantStream===void 0)throw',
    ],
    [
      'page:{header:frame.header,records:frame.records,hasMore:frame.hasMore,projections:frame.projections,assistantStream:frame.assistantStream}',
      'page:{header:frame.header,records,hasMore:frame.hasMore,projections:frame.projections,assistantStream:frame.assistantStream}',
    ],
    [
      'assertSessionWireEvent(frame.event);yield{type:`entry`,entry:frame}',
      'yield{type:`entry`,entry:compactWireRecord(frame)}',
    ],
    [
      'for(const record of result.value.records)assertSessionWireEvent(record.event);return result.value}',
      'return{...result.value,records:compactWireRecords(result.value.records)}}',
    ],
  ],
};

const firstTokenGuard = 'event.data.firstTokenTime!==void 0?event.data.firstTokenTime:event.data.stream!==void 0?assistantStreamFirstTokenTime(event.data.stream):void 0';

const trajectoryTarget = {
  name: 'dsh-client-ui-trajectory/lib/client.js',
  marker: firstTokenGuard,
  edits: [
    [
      'firstTokenTime:state.firstTokenTime??assistantStreamFirstTokenTime(event.data.stream)',
      'firstTokenTime:state.firstTokenTime??(' + firstTokenGuard + ')',
    ],
  ],
};

const statsTarget = {
  name: 'dsh-experimental-client-ui-stats/lib/client.js',
  marker: firstTokenGuard,
  optional: true,
  edits: [
    [
      'const fromStream=assistantStreamFirstTokenTime(event.data.stream);if(isNumber$1(fromStream))next={...next,firstTokenTime:fromStream}',
      'const fromStream=' + firstTokenGuard + ';if(isNumber$1(fromStream))next={...next,firstTokenTime:fromStream}',
    ],
  ],
};

let changed = 0;
for (const target of [controllerTarget, trajectoryTarget, statsTarget]) {
  const file = path.join(base, target.name);
  if (!fs.existsSync(file)) {
    if (target.optional) {
      console.log(`  - ${target.name} 不存在，跳过`);
      continue;
    }
    console.error(`  ✗ 找不到 ${file}（确认 @deepseek-ai 目录或 DSH 版本）`);
    process.exit(1);
  }
  let source = fs.readFileSync(file, 'utf8');
  if (source.includes(target.marker)) {
    console.log(`  = ${target.name} 已打过补丁，跳过`);
    continue;
  }
  for (const [oldText, newText] of target.edits) {
    const count = source.split(oldText).length - 1;
    if (count !== 1) {
      console.error(`  ✗ ${target.name}: 锚点出现 ${count} 次（期望 1），可能 DSH 版本不匹配；未写入`);
      process.exit(1);
    }
    source = source.replace(oldText, newText);
  }
  fs.writeFileSync(file, source, 'utf8');
  const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (check.status !== 0) {
    console.error(`  ✗ ${target.name} 语法检查失败:\n${check.stderr}`);
    process.exit(1);
  }
  console.log(`  ✓ ${target.name}`);
  changed += 1;
}

console.log(changed > 0
  ? `\n  完成（改了 ${changed} 个文件）。刷新 3080 页面（或等 client-hmr 推送）后生效；回滚请从备份拷回。`
  : '\n  无需改动（都已打过补丁）。');
