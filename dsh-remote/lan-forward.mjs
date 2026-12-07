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
  let closed = false;
  const shutdown = () => {
    if (closed) return;
    closed = true;
    client.destroy();
  };
  client.on("error", () => shutdown());

  /** 该连接是否在看 /api/file（需要补 Content-Disposition）。 */
  let wantAttachment = false;
  let fileName = "download";
  let method = "GET";
  let requestPath = "/";
  let hostHeader = `${targetHost}:${targetPort}`;
  let rawHead = ""; // 原始请求头：跟随 3xx 时要连 Cookie 一起重放，否则会 401
  let followed = 0; // 已经跟随的 3xx 次数（防循环）
  let following = false; // 正在跟随 3xx：此时上游关闭不应结束客户端

  /** 当前上游连接（可能因为跟随 302 被替换）。 */
  let upstream = null;

  /**
   * 把一条上游连接接到客户端上；解析第一个响应头，
   * · 是 /api/file 的 3xx → **替客户端跟随**（浏览器不跟时下载就断在这里）
   * · 是 /api/file 的 200 → 补 Content-Disposition
   */
  function attach(conn) {
    upstream = conn;
    let buffer = Buffer.alloc(0);
    let headDone = false;

    const onData = (chunk) => {
      if (headDone) { client.write(chunk); return; }
      buffer = Buffer.concat([buffer, chunk]);
      const end = findHeadEnd(buffer);
      if (end === -1) return;
      const head = buffer.subarray(0, end).toString("latin1");
      const body = buffer.subarray(end + HEAD_END.length);
      buffer = Buffer.alloc(0);
      headDone = true;

      const status = Number(/^HTTP\/1\.[01] (\d{3})/u.exec(head)?.[1] ?? 0);
      const location = /^location:[ \t]*(\S+)/imu.exec(head)?.[1];

      if (wantAttachment && status >= 300 && status < 400 && location !== undefined && followed < 3) {
        followed += 1;
        following = true;   // 关键：别让被 destroy 的上游把客户端也带走
        conn.destroy();
        let next;
        try {
          next = new URL(location, `http://${hostHeader}${requestPath}`);
        } catch {
          log(`#${id} 3xx 的 Location 无法解析：${location}`);
          client.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n`);
          return;
        }
        const nextPath = `${next.pathname}${next.search}`;
        const nextUpstream = createConnection({ host: targetHost, port: targetPort });
        nextUpstream.on("error", (error) => {
          log(`#${id} 跟随 3xx 失败 — ${error.code ?? error.message}`);
          shutdown();
        });
        nextUpstream.on("connect", () => {
          const lines = rawHead.split("\r\n");
          if (lines.length > 0) lines[0] = `${method} ${nextPath} HTTP/1.1`;
          const kept = lines.filter((l, i) => i === 0 || !/^connection:/iu.test(l));
          kept.push("Connection: close");
          nextUpstream.write(`${kept.join("\r\n")}\r\n\r\n`);
        });
        nextUpstream.on("close", () => { try { client.end(); } catch { /* 已关 */ } });
        attach(nextUpstream);
        return;
      }

      let outHead = head;
      if (wantAttachment && status === 200 && !/content-disposition:/iu.test(head)) {
        const encoded = encodeURIComponent(fileName).replace(/'/gu, "%27");
        outHead += `\r\nContent-Disposition: attachment; filename*=UTF-8''${encoded}`;
      }
      const separator = outHead === head ? HEAD_END : Buffer.from("\r\n\r\n", "latin1");
      client.write(Buffer.concat([Buffer.from(outHead, "latin1"), separator, body]));
    };

    conn.on("data", onData);
    conn.on("error", (error) => {
      log(`#${id} 上游错误 — ${error.code ?? error.message}`);
      shutdown();
    });
  }

  const first = createConnection({ host: targetHost, port: targetPort });
  first.on("error", (error) => {
    log(`#${id} 连不上 ${targetHost}:${targetPort} — ${error.code ?? error.message}`);
    shutdown();
  });
  first.on("close", () => { if (!following) { try { client.end(); } catch { /* 已关 */ } } });

  // 请求头先缓冲：要判断是不是 /api/file（决定是否改写）
  let reqBuffer = Buffer.alloc(0);
  let reqHeadDone = false;
  let upstreamReady = false;
  const pending = [];
  const flush = () => { for (const chunk of pending.splice(0)) first.write(chunk); };
  first.on("connect", () => { upstreamReady = true; flush(); });

  client.on("data", (chunk) => {
    if (reqHeadDone) { if (upstreamReady) first.write(chunk); else pending.push(chunk); return; }
    reqBuffer = Buffer.concat([reqBuffer, chunk]);
    const end = findHeadEnd(reqBuffer);
    if (end === -1) {
      if (reqBuffer.length > 65536) {
        reqHeadDone = true;
        if (upstreamReady) first.write(reqBuffer); else pending.push(reqBuffer);
        reqBuffer = Buffer.alloc(0);
      }
      return;
    }
    let head = reqBuffer.subarray(0, end).toString("latin1");
    rawHead = head;
    const line = /^(GET|HEAD) (\S+) HTTP\/1\.[01]/u.exec(head);
    if (line !== null) {
      method = line[1];
      requestPath = line[2];
      hostHeader = /^host:[ \t]*(\S+)/imu.exec(head)?.[1] ?? hostHeader;
      if (/\/api\/file(?:\?|$)/u.test(requestPath)) {
        wantAttachment = true;
        fileName = filenameFromRequest(head);
        head = head.split("\r\n").filter((l) => !/^connection:/iu.test(l)).join("\r\n");
        head += "\r\nConnection: close";
      }
    }
    reqHeadDone = true;
    const rest = Buffer.concat([Buffer.from(head + "\r\n\r\n", "latin1"), reqBuffer.subarray(end + HEAD_END.length)]);
    reqBuffer = Buffer.alloc(0);
    if (upstreamReady) first.write(rest); else pending.push(rest);
    attach(first);
  });

  client.on("close", shutdown);
});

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
