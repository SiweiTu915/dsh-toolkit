#!/usr/bin/env node
/**
 * lan-forward.mjs —— 把一个只在回环上监听的服务，暴露到局域网。
 *
 * 为什么不直接让 DSH 用 `--host <LAN IP>`：那要重启 `dsh web`，会打断正在跑的会话；
 * 而这个转发器是独立进程，随时能起停，DSH 自己仍然只听 127.0.0.1。
 *
 * 用法：
 *   node lan-forward.mjs [--listen-host <IP>] [--listen-port 3080]
 *                        [--target-host 127.0.0.1] [--target-port 3080]
 *   node lan-forward.mjs --status
 *
 * 注意：
 *   · 只做 TCP 转发，不解析协议；鉴权仍由 DSH 自己负责（token / cookie）。
 *   · 绑定的是**具体 IP**，DHCP 换地址后会失效（换网段要重启它）。
 *   · 别把它暴露到公网（不要做路由器端口映射）。
 */
import { createConnection, createServer } from "node:net";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), ".dsh");

function opt(argv, name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i === -1 || argv[i + 1] === undefined ? fallback : argv[i + 1];
}

/** 取本机主网卡 IPv4（拿不到就报错，不要瞎猜）。 */
function lanIp() {
  for (const ifc of ["en0", "en1", "en2"]) {
    const r = spawnSync("/usr/sbin/ipconfig", ["getifaddr", ifc], { encoding: "utf8" });
    const ip = (r.stdout ?? "").trim();
    if (/^\d+\.\d+\.\d+\.\d+$/u.test(ip)) return ip;
  }
  return null;
}

const argv = process.argv.slice(2);

/**
 * `--daemon`：自己 fork 一个**脱离会话**的子进程再退出。
 *
 * 为什么需要：从我们的工具调用里直接 `nohup ... &` 起的进程，会随调用结束被
 * 进程组回收（实测：跑完就没了 → 局域网那边"拒绝连接"）。用 detached + unref
 * 起的子进程独立存活，之后跟起它的终端无关。
 */
if (argv.includes("--daemon")) {
  const { spawn } = await import("node:child_process");
  const { openSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const log = join(DSH_HOME, "logs", "lan-forward-3080.log");
  mkdirSync(join(DSH_HOME, "logs"), { recursive: true });
  const fd = openSync(log, "a");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...argv.filter((a) => a !== "--daemon")], {
    detached: true,
    stdio: ["ignore", fd, fd],
    cwd: DSH_HOME,
  });
  child.unref();
  console.log(`  已后台启动 lan-forward（pid ${child.pid}）→ 日志 ${log}`);
  console.log("  查状态: node ~/.dsh/dsh-remote/lan-forward.mjs --status");
  process.exit(0);
}

const listenPort = Number(opt(argv, "listen-port", "3080"));
const targetPort = Number(opt(argv, "target-port", String(listenPort)));
const targetHost = opt(argv, "target-host", "127.0.0.1");
// 默认监听**所有网卡**：这台机器同时在多个网段（en0 + VPN/虚拟网卡），
// 只绑某一个 IP 时，另一台电脑走别的网段就"拒绝连接"（实测踩到）。
const listenHost = opt(argv, "listen-host", "0.0.0.0");

const pidFile = join(DSH_HOME, ".state", `lan-forward-${listenPort}.pid`);
const logDir = join(DSH_HOME, "logs");
mkdirSync(logDir, { recursive: true });

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

if (argv.includes("--status")) {
  if (!existsSync(pidFile)) {
    console.log(`  没有在跑（${pidFile} 不存在）`);
    process.exit(0);
  }
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  let alive = false;
  try { process.kill(pid, 0); alive = true; } catch { alive = false; }
  console.log(`  pid ${pid} ${alive ? "在跑" : "已退出（pid 文件残留）"}`);
  if (alive) {
    const r = spawnSync("lsof", ["-nP", `-iTCP:${listenPort}`, "-sTCP:LISTEN"], { encoding: "utf8" });
    console.log((r.stdout ?? "").split("\n").slice(1).filter(Boolean).map((l) => `  ${l.split(/\s+/u).slice(8).join(" ")}`).join("\n"));
  }
  process.exit(0);
}

if (!listenHost) {
  console.error("✗ 拿不到局域网 IP（en0/en1/en2 都没有地址）。请显式 --listen-host <IP>");
  process.exit(1);
}

/** 统计用。 */
let connections = 0;

/**
 * 找一个 buffer 里 HTTP 头结束的位置（`\r\n\r\n`）。
 * @returns {number} 头部结束的下标；没找到返回 -1。
 */
function findHeadEnd(buffer) {
  // 注意：Buffer#indexOf 的第三个参数是 byteOffset 而不是编码 ——
  // 早先写成 indexOf("\r\n\r\n", 0, "latin1") 会得到错误下标，
  // 结果是响应头被塞进正文中间（curl 直接解析失败）。
  return buffer.indexOf(HEAD_END);
}

/**
 * 从请求头里取 `path` 查询参数的文件名（用于 Content-Disposition）。
 */
function filenameFromRequest(head) {
  const match = /^(?:GET|HEAD) (\S+)/u.exec(head);
  if (match === null) return "download";
  const query = match[1].split("?")[1] ?? "";
  const params = new URLSearchParams(query);
  const path = params.get("path") ?? "";
  const base = path.split(/[\\/]/u).pop() ?? "";
  return base === "" ? "download" : base;
}

const HEAD_END = Buffer.from("\r\n\r\n", "latin1");

const server = createServer((client) => {
  connections += 1;
  const id = connections;
  const upstream = createConnection({ host: targetHost, port: targetPort });
  let closed = false;
  const shutdown = () => {
    if (closed) return;
    closed = true;
    client.destroy();
    upstream.destroy();
  };
  client.on("error", () => shutdown());
  upstream.on("error", (error) => {
    log(`#${id} 连不上 ${targetHost}:${targetPort} — ${error.code ?? error.message}`);
    shutdown();
  });

  // 只在「GET /api/file」上加 Content-Disposition：浏览器拿到 attachment 就必然保存，
  // 不再依赖前端的 `download` 属性（某些入口不设它 → Chrome 会**显示**字节 ≈ 乱码）。
  let wantAttachment = false;
  let fileName = "download";
  let reqBuffer = Buffer.alloc(0);
  let reqHeadDone = false;
  let resBuffer = Buffer.alloc(0);
  let resHeadDone = false;
  let upstreamReady = false;
  const pending = [];

  const flushPending = () => { for (const chunk of pending.splice(0)) upstream.write(chunk); };

  client.on("data", (chunk) => {
    if (reqHeadDone) {
      if (upstreamReady) upstream.write(chunk); else pending.push(chunk);
      return;
    }
    reqBuffer = Buffer.concat([reqBuffer, chunk]);
    const end = findHeadEnd(reqBuffer);
    if (end === -1) {
      if (reqBuffer.length > 65536) { // 头异常大，放弃改写，原样转发
        reqHeadDone = true;
        if (upstreamReady) upstream.write(reqBuffer); else pending.push(reqBuffer);
        reqBuffer = Buffer.alloc(0);
      }
      return;
    }
    let head = reqBuffer.subarray(0, end).toString("latin1");
    const line = /^(GET|HEAD) (\S+)/u.exec(head);
    if (line !== null && /\/api\/file(?:\?|$)/u.test(line[2])) {
      wantAttachment = true;
      fileName = filenameFromRequest(head);
      // 强制每个响应各用一条连接：/api/file 会先 302（补 v 参数）再 200，
      // keep-alive 下两个响应挤在同一连接里，按连接记的状态会漏掉第二个。
      head = head.split("\r\n").filter((l) => !/^connection:/iu.test(l)).join("\r\n");
      head += "\r\nConnection: close";
    }
    reqHeadDone = true;
    const rest = Buffer.concat([Buffer.from(head + "\r\n\r\n", "latin1"), reqBuffer.subarray(end + HEAD_END.length)]);
    reqBuffer = Buffer.alloc(0);
    if (upstreamReady) upstream.write(rest); else pending.push(rest);
  });

  upstream.on("connect", () => {
    upstreamReady = true;
    flushPending();
  });

  upstream.on("data", (chunk) => {
    if (!wantAttachment || resHeadDone) { client.write(chunk); return; }
    resBuffer = Buffer.concat([resBuffer, chunk]);
    const end = findHeadEnd(resBuffer);
    if (end === -1) return;
    const head = resBuffer.subarray(0, end).toString("latin1");
    const status = Number(/^HTTP\/1\.[01] (\d{3})/u.exec(head)?.[1] ?? 0);
    let outHead = head;
    if (status === 200 && !/content-disposition:/iu.test(head)) {
      const encoded = encodeURIComponent(fileName).replace(/'/gu, "%27");
      outHead += `\r\nContent-Disposition: attachment; filename*=UTF-8''${encoded}`;
    }
    resHeadDone = true;
    const body = resBuffer.subarray(end + HEAD_END.length);
    resBuffer = Buffer.alloc(0);
    // head 切片时不含结尾的 CRLFCRLF —— 注入后必须自己补回去，否则正文会粘在头上
    const separator = outHead === head ? HEAD_END : Buffer.from("\r\n\r\n", "latin1");
    client.write(Buffer.concat([Buffer.from(outHead, "latin1"), separator, body]));
  });

  client.on("close", shutdown);
  upstream.on("close", shutdown);
});

// 连接上限：超过就干净地拒掉，而不是把 fd 耗到 EMFILE（实测浏览器重连风暴会打满）
server.maxConnections = 512;

server.on("error", (error) => {
  if (error.code === "EMFILE") {
    log(`⚠ 文件描述符耗尽（已有 ${connections} 次连接），本连接丢弃`);
    return;
  }
  console.error(`✗ 监听 ${listenHost}:${listenPort} 失败：${error.code ?? error.message}`);
  if (error.code === "EADDRINUSE") console.error("  端口已被占用（可能已经起过一个转发器）");
  process.exit(1);
});

server.listen(listenPort, listenHost, () => {
  writeFileSync(pidFile, `${process.pid}\n`);
  log(`转发已启动：${listenHost}:${listenPort} → ${targetHost}:${targetPort}（pid ${process.pid}）`);
  log(`从局域网访问：http://${lanIp() ?? listenHost}:${listenPort}/（监听 ${listenHost}）`);
  log(`停止：kill ${process.pid}（或 node lan-forward.mjs --status 查 pid）`);
});

const bye = () => {
  try { if (existsSync(pidFile)) unlinkSync(pidFile); } catch { /* 尽力 */ }
  process.exit(0);
};
process.on("SIGTERM", bye);
process.on("SIGINT", bye);
