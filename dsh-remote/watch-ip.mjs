#!/usr/bin/env node
/**
 * watch-ip.mjs —— 监视 en0 的 IPv4，变了就重启 `dsh web`。
 *
 * 为什么需要：`restart-web.sh` 只在**启动那一刻**把当前 IP 写进 `--trusted-host`。
 * 家里是 DHCP，地址会漂（实测 .100 → .104 → .102 → .104），一漂之后
 * DSH 的 browser-trust fence 就对**新地址**返回 403，于是局域网客户端
 * 「页面能开、但一直显示重新连接、工作区列表是空的」。
 *
 * 用法：
 *   node watch-ip.mjs --once             # 跑一次（launchd 每 60 秒调一次）
 *   node watch-ip.mjs --once --dry-run   # 只打印会做什么，不动手
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), ".dsh");
const STATE = join(DSH_HOME, ".state", "en0-ip.txt");
const LOCK = join(DSH_HOME, ".state", "ipwatch.lock");
const LOG = join(DSH_HOME, "logs", "ipwatch.log");
const RESTART = join(DSH_HOME, "dsh-remote", "restart-web.sh");
const DRY = process.argv.includes("--dry-run");

mkdirSync(dirname(STATE), { recursive: true });
mkdirSync(dirname(LOG), { recursive: true });

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  if (!DRY) { try { writeFileSync(LOG, `${line}\n`, { flag: "a" }); } catch { /* 尽力 */ } }
  console.log(line);
}

function currentIp() {
  const r = spawnSync("/usr/sbin/ipconfig", ["getifaddr", "en0"], { encoding: "utf8" });
  const ip = (r.stdout ?? "").trim();
  return /^\d+\.\d+\.\d+\.\d+$/u.test(ip) ? ip : null;
}

const ip = currentIp();
const previous = existsSync(STATE) ? readFileSync(STATE, "utf8").trim() : "";

if (ip === null) { log("没取到 en0 地址，跳过"); process.exit(0); }
if (previous === "") { log(`首次记录 IP=${ip}（不重启）`); if (!DRY) writeFileSync(STATE, `${ip}\n`); process.exit(0); }
if (ip === previous) process.exit(0);   // 地址没变，静默退出

log(`IP 变了: ${previous} → ${ip}${DRY ? "（dry-run，不重启）" : ""}`);
if (!existsSync(RESTART)) { log(`✗ 找不到 ${RESTART}`); process.exit(1); }

// 并发保护：上一次重启还没结束就跳过，别叠加
if (existsSync(LOCK)) {
  const age = Date.now() - statSync(LOCK).mtimeMs;
  if (age < 5 * 60_000) { log("上一次重启仍在进行（锁未过期），跳过"); process.exit(0); }
  rmSync(LOCK, { force: true });
}

if (DRY) { log(`会执行: bash ${RESTART}`); process.exit(0); }

writeFileSync(LOCK, `${process.pid}\n`);
try {
  // 这里跑在 launchd 里，PATH 很窄；dsh 的 shim 需要 node，必须显式补上，
  // 否则 restart-web.sh 会以 "env: node: No such file or directory" 退出 1。
  const path = `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin"}`;
  const r = spawnSync("/bin/bash", [RESTART], {
    encoding: "utf8",
    timeout: 180_000,
    env: { ...process.env, PATH: path },
  });
  if (r.status === 0) {
    writeFileSync(STATE, `${ip}\n`);
    log(`✅ 已按新地址 ${ip} 重启 web`);
  } else {
    log(`✗ 重启失败（退出码 ${r.status}）: ${(r.stderr ?? "").trim().slice(0, 300)}`);
  }
} finally {
  rmSync(LOCK, { force: true });
}
