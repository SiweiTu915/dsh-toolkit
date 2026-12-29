# 第三方插件本地补丁

这里放**上游还没修**、但本机在用到的第三方插件 / DSH 内置 Web bundle 补丁。`~/.dsh/profiles/web/node_modules/` 里的包由 `dsh plugin` / pnpm 管理，DSH 内置包在 `~/.dsh/harness/current/node_modules/@deepseek-ai/` 下；**重装或升级会覆盖**，升级后需要按对应说明重新打补丁；上游修复后即可删掉对应补丁。

## dsh-easyrewrite 3.1.0 — 撤回后删掉附件，重发仍带文件

- **补丁**：`dsh-easyrewrite-3.1.0-recall-attachments.patch`（9 块，231 行 diff）
- **适用版本**：`dsh-easyrewrite@3.1.0`（截至 2026-12-29，npm 与 GitHub 最新均为 3.1.0，上游未修）
- **安装位置**：`~/.dsh/profiles/web/node_modules/dsh-easyrewrite/`
- **复现**：撤回一条带文件/图片的消息 → 底部输入框里出现该附件 → 点附件上的 × 删除 → 点发送。新消息里仍带着原文件。
- **根因**：
  1. 撤回确认时插件把原消息的附件异步重建进输入框，同时缓存 `cachedRebuiltFiles[sessionId]`；发送时 `collectOutgoingFiles()` 在输入框附件 ID 为空（用户已删）时仍回退到缓存（日志 `撤回收集完成 ... {"fileCount":1,"idCount":0}`）。
  2. 新会话自动重发走 `resume-send` 时，又无条件用原消息的 `attachRefs` 重建附件（`else if (r.attachRefs.length > 0)`），所以刷新/异常恢复后也会把已删文件补回来。
- **修法**：
  1. 新增 `getInputAttachmentIds()`（返回 `null` 表示读不到状态）与 `getDraftAttachmentNames()` / `filterAttachRefsByNames()`；
  2. `collectOutgoingFiles()` 改为 async：输入框状态可读时以当前 `attachmentIds` 为准，`ids=[]` 直接返回空，不再兜底缓存；仅旧宿主读不到状态时才回退缓存；
  3. 撤回确认后的附件重建登记到 `recallRebuildPromises`，发送前 `await`，避免“刚确认就发送”把尚未重建的附件误判成已删除；
  4. `doRecallThenSend` 用当前输入框保留的附件名过滤原 `attachRefs`，同步写回 pending 与 `/bubble/backup`，resume 只重建保留下来的附件；全部删光时 `attachRefs=[]`、`stagedFiles=[]`，不会再补回；
  5. 异常退出恢复（`/bubble/backup/read`）时按过滤后的 `attachRefs` 重建输入框预览，删减状态在备份里也保持一致。
- **应用**：

  ```sh
  cd ~/.dsh/profiles/web/node_modules/dsh-easyrewrite
  patch -p1 < ~/.dsh/publish/dsh-toolkit/patches/dsh-easyrewrite-3.1.0-recall-attachments.patch
  node --check lib/client.js
  ```

  保存后 DSH 的 `client-hmr` 会在约 0.5 秒内发现 bundle 变化并热重载浏览器端；看 `~/.dsh/dsh-easyrewrite.log` 有 `client half unloaded/active` 和 `boot-step` 全 `ok` 即生效。若未热加载，刷新页面或重启 3080。

- **回滚**：

  ```sh
  cd ~/.dsh/profiles/web/node_modules/dsh-easyrewrite
  patch -p1 -R < ~/.dsh/publish/dsh-toolkit/patches/dsh-easyrewrite-3.1.0-recall-attachments.patch
  ```

  原始文件备份：`~/.dsh/backups/easyrewrite-310-fix-20261229T091136/client.js.orig`（sha256 `53b0277c…`）。
- **验证记录**：`node --check` 通过；`node patches/tests/easyrewrite-recall-attachments.test.mjs` 从补丁后的真实函数抽出跑 13 项逻辑断言（删光 / 留一个 / 留两个 / 注册表缺失 / 旧宿主回退 / 同名附件）全过；HMR 热加载 rev `c295d78979ea` → `f8c291d29064`，27 组 `boot-step` 全 `ok`、0 报错。UI 端到端复测见 `CHANGELOG.md` 对应条目。

## DSH 0.4 — 长会话浏览器内存：剥离 `assistant/message.stream`

- **背景**：几个长会话窗口内存高。实测当前会话 zstd 19.3 MB / 解压 76.6 MB / 24,857 事件；初始窗口约 1.7 MB（不是一次全量），但长期开着的窗口会持续 `append` 新事件、往上翻 / 轮次跳转会 `prepend` 旧页且客户端不淘汰；`assistant/message` 占 raw 73%，其中 `stream` 流式时序数组 43.0 MB（56%）。Chat 渲染只用 `message.content`，`stream` 主要给轨迹/统计取首 token 时间，token-meter 还会在没有 `data.usage` 时兜底。
- **适用**：DSH 0.4.0-rc.1 内置 Web bundle（`~/.dsh/harness/current/node_modules/@deepseek-ai/`）。
- **改动**（只改浏览器 bundle；服务端日志/索引不变）：
  1. `dsh-api-session-controller/lib/client.js` 三个 wire 入口（follow snapshot / live entry / `readPage`）在 `assertSessionWireEvent` 之后压缩 `assistant/message`：带 `data.usage` 的删除 `data.stream`，并写入很小的 `data.firstTokenTime`；无 `data.usage` 的少数中断消息与 `assistant/attempt` 保留 stream（token-meter 的 usage 兜底不变）。
  2. `dsh-client-ui-trajectory/lib/client.js` 的 `settleTiming` 优先 `data.firstTokenTime`，缺失时才回退 stream。
  3. `dsh-experimental-client-ui-stats/lib/client.js`（当前 profile 未启用）同样加 `firstTokenTime` 优先守卫。
- **不动的**：实时 assistant 流基线 `assistantStream`、服务端会话日志与 `session-search` 索引（仍含完整 stream；3090 的 OOM 由 5 GB 堆兜底）。
- **效果**：全量 raw 77.7→34.6 MB（-55%）；初始窗口 1.70→0.75 MB（-56%）；最长会话 207.3→94.1 MB（-55%）；样例事件 81.6→18.7 KB（-77%）。
- **应用**：

  ```sh
  node ~/.dsh/publish/dsh-toolkit/patches/apply-0.4.0-browser-stream-compaction.mjs
  ```

  脚本默认作用于 `~/.dsh/harness/current/node_modules/@deepseek-ai`（可传目录），逐处锚点断言、`node --check`、幂等。改完 client-hmr 会推新 rev（本次 session-controller `597e16184149`→`355786f85ab0`，trajectory `d7e01d5793b5`→`e6f55c924311`）；刷新 3080 页面后浏览器拉到压缩后的历史页，并丢掉旧窗口已累积的数据。
- **回滚**：从 `~/.dsh/backups/browser-stream-compaction-20261229T145323/` 拷回三个 bundle，或升级 DSH；升级后重跑脚本。
- **验证**：三个 bundle `node --check` 通过；`node patches/tests/browser-stream-compaction.test.mjs` 21 项断言全过；真实会话扫描（25,154 事件：剥离 3,618 条 `assistant/message`、`firstTokenTime` 全部还原；无 usage 8 条与 attempt 60 条未动）；apply 脚本对干净备份运行后与线上字节一致。
- **注意**：`dsh-experimental-session-inspector` 当前未启用，它直接 `expandAssistantStream(event.data.stream)`；若以后启用需适配（无 stream 时跳过或用 firstTokenTime）。上游若原生支持按需加载 stream，可弃用本补丁。
