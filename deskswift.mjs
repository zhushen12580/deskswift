#!/usr/bin/env node
/**
 * deskswift —— 给本机 Electron/CEF/WebView2 桌面软件换皮。
 *
 * M0  list / apply / clear   —— 连调试端口(CDP)注入 CSS
 * M1  identify / launch      —— 识别框架 + 按框架自动开调试端口
 * M5  structure / shot       —— 读界面结构 + 截图，供自然语言换肤闭环
 *
 * 仅用于你自己本机、你有权修改的软件。调试端口只绑 127.0.0.1。
 *
 * 用法:
 *   node deskswift.mjs identify <exe 或安装目录>
 *   node deskswift.mjs launch   <exe 或安装目录> [--port 9222]
 *   node deskswift.mjs list     [--port 9222]
 *   node deskswift.mjs structure [--port 9222] [--target ...]
 *   node deskswift.mjs apply <theme.css> [--port 9222] [--target <id|url 子串>]
 *   node deskswift.mjs shot [out.png] [--port 9222] [--target ...]
 *   node deskswift.mjs clear [--port 9222] [--target ...]
 */

import { readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_PORT = 9222;
const STYLE_ID = "deskswift-style";
// Windows 上窗口被别的窗口整个挡住时 Chromium 会把页面标成隐藏、停止出帧，截图就一直等到超时。
// 启动时带上这个参数，被挡住也照常出帧（Puppeteer 默认也带）。
const NO_OCCLUSION = "--disable-backgrounding-occluded-windows";

// ---- 框架识别表（rea 式：只读目录标记文件，不碰进程）----
// entry: 注入入口类型；supported: 本阶段 launch 能否自动开端口
const FRAMEWORKS = [
  { fw: "electron", entry: "cli-port", supported: true, asar: ["resources/app.asar", "resources/default_app.asar"] },
  { fw: "cef",      entry: "cli-port", supported: true, files: [/^libcef\.(dll|so)$/i] },
  { fw: "webview2", entry: "env-port", supported: true, files: [/^WebView2Loader\.dll$/i] },
  { fw: "gtk",      entry: "gtk-css",  supported: false, files: [/^libgtk-[34](-[01])?\.dll$/i, /^libgtk-win32-.*\.dll$/i, /^libgtk-[34]\.so/i] },
  { fw: "javafx",   entry: "jvm-agent", supported: false, files: [/javafx.*\.(jar|dll)$/i, /^libjfx.*\.so/i, /^jfxwebkit\.dll$/i] },
  { fw: "qt",       entry: "inject",   supported: false, files: [/^Qt[56].*\.dll$/, /^libQt[56].*\.so/i] },
];

// 单文件应用（如 Tauri）目录无 DLL 标记时，扫 exe 特征串兜底
const EXE_SIGS = [
  { fw: "webview2", entry: "env-port", supported: true, re: /tauri\.localhost|WebView2Loader|Microsoft\.Web\.WebView2|EBWebView/ },
  { fw: "cef",      entry: "cli-port", supported: true, re: /Chromium Embedded Framework|libcef\.dll/ },
  { fw: "electron", entry: "cli-port", supported: true, re: /electron\.asar|Electron Framework/ },
];

const ENTRY_DESC = {
  "cli-port":  "启动加 --remote-debugging-port=PORT",
  "env-port":  "环境变量 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=PORT",
  "gtk-css":   "GTK 原生 CSS（运行时注入 GtkCssProvider）— 属 M2",
  "jvm-agent": "JVM -javaagent 拿 Scene 加样式表 — 属 M3",
  "inject":    "进程注入（本阶段不支持，有风控/封号风险）",
};

function isDir(p) { try { return statSync(p).isDirectory(); } catch { return false; } }

// ---- 参数解析 ----
function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { port: DEFAULT_PORT, target: null, _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--port") opts.port = Number(rest[++i]);
    else if (a === "--target") opts.target = rest[++i];
    else opts._.push(a);
  }
  return { cmd, opts };
}

// ---- identify: 扫目录标记文件判框架 ----
// 版本号子目录：夸克/剪映/直播姬(7.3.5.1009)、Squirrel 打包的 Postman(app-12.30.0) 把内核放这里。
// 只认这种名字，免得 exe 直接放在 D:\software 这类公共目录时，把旁边别的软件当成它的内核。
const VERSION_DIR = /^(app-)?\d+(\.\d+)+$/i;
// 反作弊组件：带这些的软件（游戏、游戏平台）一律不碰
const ANTI_CHEAT_DIR = /^(anticheatexpert|easyanticheat.*|battleye|tenprotect|vanguard|xigncode\d*|gameguard)$/i;

// 只看目录标记（快，不读 exe）：本目录 + 常见子目录 + 版本号子目录（nested=true）
async function identifyDir(dir) {
  let dirs = [];
  try { dirs = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name); } catch {}
  const ac = dirs.find((n) => ANTI_CHEAT_DIR.test(n));
  if (ac) return { fw: "anticheat", entry: null, supported: false, dir, matched: ac };
  const subs = dirs.filter((n) => VERSION_DIR.test(n)).map((n) => path.join(dir, n));
  // Electron 按相对路径判 asar
  for (const f of FRAMEWORKS) {
    if (!f.asar) continue;
    for (const d of [dir, ...subs]) {
      const hit = f.asar.find((rel) => existsSync(path.join(d, rel)));
      if (hit) return { ...f, dir, matched: d === dir ? hit : path.join(path.basename(d), hit), nested: d !== dir };
    }
  }
  // 其余按文件名匹配：先把所有目录的文件名收齐，再按框架优先级判（剪映版本目录里 Qt 和 cef/libcef 并存，应判 CEF）
  const scan = [dir, ...["resources", "app", "runtime", "lib", "bin"].map((d) => path.join(dir, d)), ...subs, ...subs.flatMap((s) => [path.join(s, "cef"), path.join(s, "plugins")])];
  const entries = [];
  for (const d of scan) {
    try { for (const n of await readdir(d)) entries.push({ n, nested: d !== dir }); } catch {}
  }
  for (const f of FRAMEWORKS) {
    if (!f.files) continue;
    const hit = entries.find((e) => f.files.some((re) => re.test(e.n)));
    if (hit) return { ...f, dir, matched: hit.n, nested: hit.nested };
  }
  return null;
}

async function identify(target) {
  const dir = isDir(target) ? target : path.dirname(target);
  const byDir = await identifyDir(dir);
  if (byDir) return byDir;
  // 兜底：扫主 exe 特征串（抓 Tauri 等单文件应用）
  const exe = isDir(target) ? await findExe(dir) : target;
  const sig = exe && (await scanExe(exe));
  if (sig) return { ...sig, dir, matched: `${path.basename(exe)} (特征串)` };

  return { fw: "unknown", entry: null, supported: false, dir };
}

async function scanExe(exePath) {
  try {
    const st = statSync(exePath);
    if (!st.isFile() || st.size > 200 * 1024 * 1024) return null;
    const s = (await readFile(exePath)).toString("latin1");
    return EXE_SIGS.find((sig) => sig.re.test(s)) || null;
  } catch {
    return null;
  }
}

// 目录里挑最像主程序的 exe
async function findExe(dir) {
  const skip = /unins|update|crash|helper|setup|vcredist|dotnet|notification/i;
  let exes;
  try { exes = (await readdir(dir)).filter((n) => /\.exe$/i.test(n) && !skip.test(n)); } catch { return null; }
  const base = path.basename(dir).toLowerCase().replace(/[\s_-]/g, "");
  exes.sort((a, b) => {
    const score = (n) => n.toLowerCase().replace(/[\s_.-]/g, "").startsWith(base) ? 0 : 1;
    return score(a) - score(b);
  });
  return exes[0] ? path.join(dir, exes[0]) : null;
}

// ---- launch: 按框架自动开端口（本阶段仅 Chromium 系）----
async function launchApp(target, port) {
  const info = await identify(target);
  if (info.fw === "anticheat") throw new Error(`这个软件带反作弊组件（${info.matched}），deskswift 不碰它。`);
  if (!info.supported)
    throw new Error(`检测到 ${info.fw}（入口：${ENTRY_DESC[info.entry] || "未识别"}）。本阶段 launch 只自动开 Chromium 系端口。`);
  const exe = isDir(target) ? await findExe(target) : target;
  if (!exe) throw new Error("没找到可执行文件，请直接传 exe 路径。");
  if (!statSync(exe, { throwIfNoEntry: false })?.isFile()) throw new Error(`找不到可执行文件：${exe}`);

  const base = { detached: true, stdio: "ignore" };
  const child =
    info.entry === "env-port"
      ? spawn(exe, [], { ...base, env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} ${NO_OCCLUSION}` } })
      : spawn(exe, [`--remote-debugging-port=${port}`, NO_OCCLUSION], base);
  await once(child, "spawn"); // 启动前文件被移走或权限不足时，异步 error 交给调用方处理
  child.unref();

  const up = await waitForPort(port);
  if (!up)
    throw new Error(`端口 ${port} 没起来——软件可能已在运行(单实例)，先完全退出再 launch；或该应用不透传调试端口。`);
  return { info, exe, targets: await listTargets(port) };
}

async function waitForPort(port, tries = 30) {
  for (let i = 0; i < tries; i++) {
    const next = Date.now() + 500;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, next - Date.now()));
  }
  return false;
}

// ---- CDP: 列出目标 ----
async function listTargets(port) {
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(1000) });
  } catch {
    throw new Error(`连不上 127.0.0.1:${port}。先 launch 目标软件，或手动带调试端口启动。`);
  }
  const all = await res.json();
  return all.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
}

function pickTarget(targets, filter) {
  if (!targets.length) throw new Error("没有可注入的页面目标（软件可能还没开出窗口）。");
  if (!filter) return targets[0];
  const hit = targets.find(
    (t) => t.id === filter || (t.url || "").includes(filter) || (t.title || "").includes(filter),
  );
  if (!hit) throw new Error(`没找到匹配 "${filter}" 的目标。先跑 list 看看有哪些。`);
  return hit;
}

// CDP 用的 WebSocket：Node 22 CLI 有全局 WebSocket；Electron 主进程(Node 20)没有 → 回退 ws 包。
let WSImpl = globalThis.WebSocket;
async function wsClass() {
  if (WSImpl) return WSImpl;
  const m = await import("ws");
  WSImpl = m.WebSocket || m.default;
  return WSImpl;
}

// ---- CDP: 连 WebSocket，发命令 ----
async function openCDP(wsUrl) {
  const WebSocket = await wsClass();
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });
  ws.addEventListener("close", () => {
    for (const p of pending.values()) p.reject(new Error("CDP 连接已关闭"));
    pending.clear();
  });

  // 每条命令都带超时：CDP 页面目标是单客户端的，若被别的调试器(或 DevTools)占着，
  // 连接能开但命令永远没回复——没有超时就会把整个客户端挂死。
  // ponytail: 固定 15s 超时，够用；真需要自适应再说。
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const to = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} 超时(目标可能已被别的调试器/DevTools 占用)`));
      }, 15000);
      pending.set(id, {
        resolve: (r) => { clearTimeout(to); resolve(r); },
        reject: (e) => { clearTimeout(to); reject(e); },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await new Promise((resolve, reject) => {
    const to = setTimeout(() => { ws.close(); reject(new Error(`连接 ${wsUrl} 超时`)); }, 10000);
    ws.addEventListener("open", () => { clearTimeout(to); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(to); reject(new Error("WebSocket 连接失败")); }, { once: true });
  });
  return { ws, send };
}

async function withCDP(wsUrl, fn) {
  const { ws, send } = await openCDP(wsUrl);
  try {
    return await fn(send);
  } finally {
    ws.close();
  }
}

// 页面内：建/更新/删一个 <style>。css 为空串表示删除。
function injectorSource(css) {
  return `(function () {
    if (window !== window.top) return;
    var ID = ${JSON.stringify(STYLE_ID)};
    var CSS = ${JSON.stringify(css)};
    function apply() {
      var el = document.getElementById(ID);
      if (!CSS) { if (el) el.remove(); return; }
      if (!el) {
        el = document.createElement("style");
        el.id = ID;
        (document.head || document.documentElement).appendChild(el);
      }
      el.textContent = CSS;
    }
    if (document.documentElement) apply();
    else document.addEventListener("DOMContentLoaded", apply, { once: true });
  })();`;
}

// 刷新脚本只在注册它的 CDP 会话里有效。每个窗口保留一条连接，换肤时替换，清除或关窗时释放。
const styleSessions = new Map();

async function styleTarget(target, css) {
  const url = target.webSocketDebuggerUrl;
  const source = injectorSource(css);
  const { ws, send } = await openCDP(url);
  try {
    if (css) {
      await send("Page.enable");
      await send("Page.addScriptToEvaluateOnNewDocument", { source });
    }
    const { exceptionDetails } = await send("Runtime.evaluate", { expression: source });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    styleSessions.get(url)?.close();
    if (css) {
      styleSessions.set(url, ws);
      ws.addEventListener("close", () => {
        if (styleSessions.get(url) === ws) styleSessions.delete(url);
      });
    }
  } finally {
    if (styleSessions.get(url) !== ws) ws.close();
  }
}

async function applyCSS(port, filter, css) {
  const target = pickTarget(await listTargets(port), filter);
  await styleTarget(target, css);
  return target;
}

// 读当前已注入的 deskswift 样式（没有就空串）：给 Agent 做追加修改的底稿
async function getInjectedCss(port, filter) {
  const target = pickTarget(await listTargets(port), filter);
  return withCDP(target.webSocketDebuggerUrl, async (send) =>
    (await send("Runtime.evaluate", { expression: `(document.getElementById(${JSON.stringify(STYLE_ID)})||{}).textContent||""`, returnByValue: true })).result?.value || "");
}

// 确认请求发起时的窗口仍在此端口，避免程序退出后把样式写进刚接管端口的另一程序。
async function applyCSSAll(port, css, targetId = null) {
  const targets = await listTargets(port);
  if (!targets.length) throw new Error("没有可注入的页面目标（软件可能还没开出窗口）。");
  const main = targetId ? targets.find((t) => t.id === targetId) : targets[0];
  if (!main) throw new Error("原窗口已关闭或调试端口已变更，请重新选择软件。");
  await styleTarget(main, css);
  for (const t of targets) {
    if (t !== main) await styleTarget(t, css).catch(() => {}); // 附属窗口仍尽力同步
  }
  return targets.length;
}

// 页面内：精简 DOM 摘要，给 agent 当"界面地图"。对标 StyleSwift getPageStructure，
// 但只取重要可见元素 + 关键颜色，不做 token 预算裁剪（本机用，够了）。
function structureSource() {
  return `(function () {
    var SKIP = { SCRIPT:1, STYLE:1, NOSCRIPT:1, LINK:1, META:1, HEAD:1, svg:1, path:1 };
    var lines = [], count = 0, shown = 0, LIMIT = 120, seen = {};
    function sel(el) {
      var s = el.tagName.toLowerCase();
      if (el.id) s += "#" + el.id;
      var c = (el.className && el.className.baseVal != null) ? el.className.baseVal : el.className;
      if (typeof c === "string" && c.trim()) s += "." + c.trim().split(/\\s+/).slice(0, 2).join(".");
      return s;
    }
    function colors(el) {
      var cs = getComputedStyle(el), out = [];
      var bg = cs.backgroundColor;
      if (bg && bg !== "rgba(0, 0, 0, 0)") out.push("bg " + bg);
      out.push("fg " + cs.color);
      return "  {" + out.join("; ") + "}";
    }
    function text(el) {
      var t = "";
      for (var i = 0; i < el.childNodes.length; i++)
        if (el.childNodes[i].nodeType === 3) t += el.childNodes[i].nodeValue;
      t = t.replace(/\\s+/g, " ").trim();
      return t ? '  "' + t.slice(0, 30) + '"' : "";
    }
    function sig(el) {
      if (el.id) return true;
      var c = el.className;
      if (typeof c === "string" && c.trim()) return true;
      return /^(HEADER|NAV|MAIN|ASIDE|FOOTER|SECTION|BUTTON|A|INPUT|TEXTAREA|SELECT|UL|TABLE)$/.test(el.tagName);
    }
    function walk(el, depth) {
      for (var i = 0; i < el.children.length && shown < LIMIT; i++) {
        var ch = el.children[i];
        if (SKIP[ch.tagName]) continue;
        count++;
        var r = ch.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && sig(ch)) {
          var k = sel(ch), pad = new Array(Math.min(depth, 12) + 1).join("  ");
          seen[k] = (seen[k] || 0) + 1;                 // 同选择器折叠，别被长列表吃光配额
          if (seen[k] <= 5) { shown++; lines.push(pad + k + colors(ch) + text(ch)); }
          else if (seen[k] === 6) lines.push(pad + k + "  …(同类更多，已折叠)");
        }
        walk(ch, depth + 1);
      }
    }
    walk(document.body, 0);
    return "共扫到 " + count + " 个元素，列出 " + shown + " 个主要可见元素：\\n" + lines.join("\\n");
  })()`;
}

async function getStructure(port, filter) {
  const target = pickTarget(await listTargets(port), filter);
  const out = await withCDP(target.webSocketDebuggerUrl, async (send) => {
    const { result } = await send("Runtime.evaluate", { expression: structureSource(), returnByValue: true });
    return result.value;
  });
  return { target, out };
}

async function captureShot(port, filter, outPath) {
  const target = pickTarget(await listTargets(port), filter);
  const grab = () =>
    withCDP(target.webSocketDebuggerUrl, async (send) => {
      // 窗口被挡住/最小化时页面标成 hidden，有的软件就不出帧，截图会干等到超时（有的照样能截）。
      // hidden 时最多等 4 秒，等不到就报清楚原因，不再干等 15s×2。
      const vis = (await send("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true })).result?.value;
      await send("Page.enable");
      const cap = send("Page.captureScreenshot", { format: "png" });
      if (vis !== "hidden") return (await cap).data;
      cap.catch(() => {}); // 放弃等待后它稍后会超时 reject，别变成未处理的 rejection
      const r = await Promise.race([cap, new Promise((res) => setTimeout(res, 4000, null))]);
      if (!r) throw new Error("目标窗口被挡住或最小化了，截不了图。把它露出来再试。");
      return r.data;
    });
  // 大改版后的首帧、或单客户端 CDP 槽位竞争，会让截图偶发超时；隔 1s 重试一次。
  let data;
  try {
    data = await grab();
  } catch (e) {
    if (!/超时/.test(e.message)) throw e;
    await new Promise((r) => setTimeout(r, 1000));
    data = await grab();
  }
  await writeFile(outPath, Buffer.from(data, "base64"));
  return { target, outPath, data };
}

// ---- 入口 ----
async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));

  if (cmd === "identify") {
    const t = opts._[0];
    if (!t) throw new Error("用法: identify <exe 或安装目录>");
    const info = await identify(t);
    console.log(`框架: ${info.fw}`);
    if (info.matched) console.log(`依据: ${info.matched}`);
    console.log(`注入入口: ${ENTRY_DESC[info.entry] || "未识别"}`);
    console.log(`本阶段自动开端口: ${info.supported ? "支持 ✓  (node deskswift.mjs launch ...)" : "不支持（M2/M3 或需注入）"}`);
    return;
  }

  if (cmd === "launch") {
    const t = opts._[0];
    if (!t) throw new Error("用法: launch <exe 或安装目录>");
    const { info, exe, targets } = await launchApp(t, opts.port);
    console.log(`已启动 [${info.fw}] ${exe}   端口 ${opts.port}`);
    for (const x of targets) console.log(`  ${x.id}  ${x.title || "(无标题)"}\n    ${x.url}`);
    console.log(`下一步: node deskswift.mjs apply <theme.css> --port ${opts.port}`);
    return;
  }

  if (cmd === "list") {
    const targets = await listTargets(opts.port);
    if (!targets.length) return console.log("（无页面目标）");
    for (const t of targets) console.log(`${t.id}  ${t.title || "(无标题)"}\n    ${t.url}`);
    return;
  }

  if (cmd === "apply") {
    const file = opts._[0];
    if (!file) throw new Error("用法: apply <theme.css>");
    const css = await (await import("node:fs/promises")).readFile(file, "utf8");
    const t = await applyCSS(opts.port, opts.target, css);
    console.log(`已注入 → ${t.title || t.url}`);
    return;
  }

  if (cmd === "clear") {
    const t = await applyCSS(opts.port, opts.target, "");
    console.log(`已清除 → ${t.title || t.url}`);
    return;
  }

  if (cmd === "structure") {
    const { target, out } = await getStructure(opts.port, opts.target);
    console.log(`# ${target.title || target.url}\n${out}`);
    return;
  }

  if (cmd === "shot") {
    const out = opts._[0] || "shot.png";
    const { target, outPath } = await captureShot(opts.port, opts.target, out);
    console.log(`已截图 → ${outPath}  (${target.title || target.url})`);
    return;
  }

  console.log("命令: identify | launch | list | structure | apply <theme.css> | shot [out.png] | clear    选项: --port --target");
}

// 供 Electron 主进程等复用（import 时不跑 CLI）
export {
  NO_OCCLUSION, identify, identifyDir, launchApp, waitForPort, listTargets, pickTarget, findExe,
  withCDP, applyCSS, applyCSSAll, getInjectedCss, getStructure, captureShot, FRAMEWORKS, ENTRY_DESC,
};

// 仅当作为命令行直接执行时才跑 main
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error("错误:", e.message);
    process.exit(1);
  }).finally(() => {
    // CLI 为一次性命令，不能让常驻连接阻止退出。
    for (const ws of styleSessions.values()) ws.close();
  });
}
