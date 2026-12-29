// 验证 dsh-easyrewrite 3.1.0 撤回附件补丁的核心逻辑。
// 直接从打过补丁的 lib/client.js 抽出真实函数（collectOutgoingFiles / extractBottomDraftFiles /
// getInputAttachmentIds / getDraftAttachmentNames / filterAttachRefsByNames），用桩运行 doRecallThenSend
// 中“读取当前输入框附件 → 过滤 attachRefs → 写回 pending/备份”的原样代码段。
// 用法：node patches/tests/easyrewrite-recall-attachments.test.mjs [client.js 路径]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const clientPath = process.argv[2]
  || path.join(os.homedir(), '.dsh/profiles/web/node_modules/dsh-easyrewrite/lib/client.js');
const src = fs.readFileSync(clientPath, 'utf8');

function extractFn(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(src);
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

const helpers = ['getInputAttachmentIds', 'getInputImageIdsCompat', 'getDraftAttachmentNames', 'filterAttachRefsByNames']
  .map(extractFn).join('\n');
const extractBottom = extractFn('extractBottomDraftFiles');
const collect = extractFn('collectOutgoingFiles');
const blockStart = src.indexOf('      var inState = props._resolvedInputState');
const blockEnd = src.indexOf('      var localB = computeRecallBoundary(props, p.targetSeq);');
if (blockStart < 0 || blockEnd < 0) throw new Error('doRecallThenSend attachment block not found (patch missing?)');
const block = src.slice(blockStart, blockEnd);

function makeEnv(inputState, draftEntries, cached, attachRefs) {
  const draftAttachments = new Map(Object.entries(draftEntries || {}));
  const serviceRefs = { conversation: { draftAttachments }, sessions: null };
  const writes = [];
  const backups = [];
  const props = { inputState };
  const p = { type: 'recall', attachRefs, targetSeq: 1 };
  const fn = new Function('serviceRefs', 'cachedRebuiltFiles', 'writePending', 'fetch', 'props', 'p', 'sid', `
    const log = function() {};
    const resolveAttachmentFile = async function() { return null; };
    ${helpers}
    ${extractBottom}
    ${collect}
    return (async function() {
      ${block}
      return { imgIds, outgoingFiles, keptAttachRefs, stateKnown: liveAttachmentIds !== null };
    })();
  `);
  const writePending = (sid, val) => writes.push({ sid, val });
  const fetchStub = (url, opts) => {
    backups.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
    return Promise.resolve({});
  };
  return fn(serviceRefs, cached, writePending, fetchStub, props, p, 'sid1')
    .then((r) => ({ ...r, writes, backups }));
}

const fA = new File(['AAA'], 'a.txt', { type: 'text/plain' });
const fB = new File(['BBB'], 'b.txt', { type: 'text/plain' });
const refA = { attachmentId: 'sha256:' + 'a'.repeat(64), name: 'a.txt', mediaType: 'text/plain', isFile: true };
const refB = { attachmentId: 'sha256:' + 'b'.repeat(64), name: 'b.txt', mediaType: 'text/plain', isFile: true };
let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail || ''); }
}

// 1) 用户删光附件：ids=[] -> 不发文件，keptRefs=[]，同步 pending + 备份
let r = await makeEnv({ attachmentIds: [] }, {}, { sid1: [fA, fB] }, [refA, refB]);
check('删光附件：outgoingFiles=0', r.outgoingFiles.length === 0);
check('删光附件：keptAttachRefs=[]', r.keptAttachRefs.length === 0);
check('删光附件：写回 pending 并备份', r.writes.length === 1 && r.writes[0].val.attachRefs.length === 0
  && r.backups.length === 1 && r.backups[0].body.pending.attachRefs.length === 0);

// 2) 留 b 删 a：只发 b，keptRefs 只含 b，pending 同步
r = await makeEnv({ attachmentIds: ['idb'] }, { idb: { kind: 'file', id: 'idb', file: fB } }, { sid1: [fA, fB] }, [refA, refB]);
check('留 b 删 a：只发 b.txt', r.outgoingFiles.length === 1 && r.outgoingFiles[0].name === 'b.txt');
check('留 b 删 a：keptAttachRefs 只含 b', r.keptAttachRefs.length === 1 && r.keptAttachRefs[0].name === 'b.txt');
check('留 b 删 a：pending 同步', r.writes.length === 1 && r.writes[0].val.attachRefs.length === 1);

// 3) 两个都留：两个文件都发，refs 原样，不重写 pending
r = await makeEnv({ attachmentIds: ['ida', 'idb'] }, {
  ida: { kind: 'file', id: 'ida', file: fA },
  idb: { kind: 'file', id: 'idb', file: fB },
}, { sid1: [fA, fB] }, [refA, refB]);
check('两个都留：发两个文件', r.outgoingFiles.length === 2 && r.outgoingFiles.map((f) => f.name).join(',') === 'a.txt,b.txt');
check('两个都留：kept 原样且不重写 pending', r.keptAttachRefs.length === 2 && r.writes.length === 0);

// 4) 输入框有 ID 但 draftAttachments 查不到：不得用旧缓存兜底
r = await makeEnv({ attachmentIds: ['idb'] }, {}, { sid1: [fA, fB] }, [refA, refB]);
check('输入框有 ID 但注册表缺失：不兜底旧缓存', r.outgoingFiles.length === 0);
check('输入框有 ID 但取不到文件名：保留 refs 作后备', r.keptAttachRefs.length === 2);

// 5) 旧宿主读不到输入框状态：保留缓存回退，不静默丢附件
r = await makeEnv(null, {}, { sid1: [fA, fB] }, [refA, refB]);
check('旧宿主读不到 state：仍回退缓存', r.outgoingFiles.length === 2 && r.stateKnown === false);
check('旧宿主：kept refs 原样', r.keptAttachRefs.length === 2 && r.writes.length === 0);

// 6) 同名附件按数量过滤
const filterFn = new Function(helpers + '\nreturn filterAttachRefsByNames;')();
const out = filterFn([{ name: 'x.pdf', id: 1 }, { name: 'x.pdf', id: 2 }, { name: 'y.pdf', id: 3 }], ['x.pdf', 'y.pdf']);
check('同名附件按数量过滤', out.length === 2 && out[0].id === 1 && out[1].id === 3);

console.log(`\n  ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
