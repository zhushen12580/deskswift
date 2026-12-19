// deskswift 客户端 主进程。
// 复用上级 deskswift.mjs 的 CDP 能力，通过 IPC 暴露给渲染进程；托盘常驻（关窗=收进托盘），可开机自启。
import { app, BrowserWindow, ipcMain, dialog, Menu, Tray, nativeImage } from "electron";
import path from "node:path";
import { existsSync } from "node:fs";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { listTargets, identify, identifyDir, applyCSSAll, captureShot, launchApp, NO_OCCLUSION } from "../deskswift.mjs";
import { runAgent } from "./agent.mjs";
import { runLocal, detectEngines } from "./engine-local.mjs";
import { getSettings, setSettings } from "./settings.mjs";
import { getStore, saveSkill, deleteSkill, getApp, putApp, deleteApp, appendSession, getActiveSession, setCcSession, newSession, setActiveSession, renameSession, deleteSession } from "./store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICON = path.join(__dirname, "icon.png");
// 数据目录固定：开发时从 app/ 启动（包名 deskswift-app）、打包后包名是 deskswift，两边要读写同一份数据。
// 必须在单实例锁之前设（锁文件也在 userData 里）。
app.setPath("userData", path.join(app.getPath("appData"), "deskswift-app"));
const START_HIDDEN = process.argv.includes("--hidden"); // 开机自启时只进托盘，不弹窗
let win = null, tray = null, quitting = false;
let agentAbort = null;
const lastCss = {}; // appKey -> 最近一次注入的 CSS（内存缓存，持久化在 store），供"对比原样"/跨重启重注入

// 单实例：开机自启后用户再双击，只聚焦已有窗口
if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", showWindow);

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}
function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 720, minWidth: 760,
    title: "deskswift", icon: ICON, show: !START_HIDDEN,
    backgroundColor: "#faf9f6",
    // 不节流：窗口收进托盘后渲染进程仍每 3 秒扫一次软件，软件重开时自动套回皮肤
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), backgroundThrottling: false },
  });
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  win.on("close", (e) => { if (!quitting) { e.preventDefault(); win.hide(); } }); // 关窗=收进托盘，退出走托盘菜单
}
function createTray() {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip("deskswift");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开 deskswift", click: showWindow },
    { type: "separator" },
    { label: "退出", click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on("click", showWindow);
}
function applyAutoStart(on) {
  // 未打包时 execPath 是 electron.exe，要把 app 目录当参数带上
  app.setLoginItemSettings({ openAtLogin: !!on, name: "deskswift", path: process.execPath, args: app.isPackaged ? ["--hidden"] : [app.getAppPath(), "--hidden"] });
}

// C1：列出某端口上的可注入目标（复用 deskswift.mjs）
ipcMain.handle("targets:list", async (_e, port) => {
  try {
    return { ok: true, targets: await listTargets(Number(port) || 9222) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 识别一个安装目录/exe 的框架
ipcMain.handle("app:identify", async (_e, target) => {
  try {
    const info = await identify(target);
    return { ok: true, info };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

const PORT_LO = 9222, PORT_HI = 9240;
const reservedPorts = new Set();
// 系统还看不到启动中的监听者，选取和预留之间不能再 await。
async function reservePort(prefer) {
  const owners = await debugPortOwners();
  const ports = Array.from({ length: PORT_HI - PORT_LO + 1 }, (_, i) => PORT_LO + i);
  if (ports.includes(prefer)) ports.unshift(prefer);
  const port = ports.find((p) => !owners.has(p) && !reservedPorts.has(p));
  if (port) reservedPorts.add(port);
  return port;
}

// 跑一段 PowerShell，返回 stdout（强制 UTF-8，否则中文按 GBK 输出会乱码）
function psRun(script) {
  return new Promise((resolve) => {
    const c = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;" + script], { windowsHide: true });
    let d = "";
    c.stdout.on("data", (x) => (d += x));
    c.on("close", () => resolve(d.trim()));
    c.on("error", () => resolve(""));
  });
}
const psq = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const nums = (s) => String(s || "").split(",").map(Number).filter(Boolean);

const runExe = (cmd, args) => new Promise((res) => execFile(cmd, args, { windowsHide: true, maxBuffer: 16 << 20 }, (e, out) => res(e ? "" : String(out))));

// 正在监听的调试端口 → 所属 pid（原生 netstat，约 0.1s；PowerShell 的 Get-NetTCPConnection 走 WMI 要好几秒）
// 用"外部地址 0.0.0.0:0"认监听态，不依赖 LISTENING 这个词（中文系统可能被本地化）
async function debugPortOwners() {
  const m = new Map();
  for (const line of (await runExe("netstat", ["-ano", "-p", "tcp"])).split(/\r?\n/)) {
    const x = line.match(/^\s*TCP\s+(?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\s+0\.0\.0\.0:0\s+\S+\s+(\d+)\s*$/);
    if (x && +x[1] >= PORT_LO && +x[1] <= PORT_HI) m.set(+x[1], +x[2]);
  }
  return m;
}
// 探测和重启都只认完整路径；不同目录的同名进程、读不到路径的进程一律不匹配。
async function pidsOf(exe) {
  const full = path.resolve(exe);
  return nums(await psRun(`@([System.Diagnostics.Process]::GetProcessesByName(${psq(path.parse(full).name)}) | Where-Object { $_.Path -ieq ${psq(full)} } | ForEach-Object Id) -join ','`));
}
// 探测：在跑的 pid + 它占着的调试端口。Electron/CEF 端口开在自身进程上；
// WebView2 开在 msedgewebview2 子进程上——只有这种才走慢的 WMI 查子进程
async function probeExe(exe) {
  const [owners, pids] = await Promise.all([debugPortOwners(), pidsOf(exe)]);
  if (!pids.length) return { pids, ports: [] };
  let ports = [...owners].filter(([, pid]) => pids.includes(pid)).map(([p]) => p);
  if (!ports.length && (await themeableFw(exe)).fw === "WebView2") {
    const kids = nums(await psRun(`@(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue | ? { @(${pids.join(",")}) -contains $_.ParentProcessId } | % ProcessId) -join ','`));
    ports = [...owners].filter(([, pid]) => kids.includes(pid)).map(([p]) => p);
  }
  return { pids, ports };
}

// 启动软件并开调试端口。先探测：已带端口在跑→直接用；在跑但没端口→报 RUNNING（单实例再启动会失败）
async function launchExe(exe, prefer = 0) {
  exe = path.resolve(exe);
  const pr = await probeExe(exe);
  if (pr.ports.length) return { ok: true, already: true, port: pr.ports[0], exe, name: path.basename(exe) };
  if (pr.pids.length) return { ok: false, code: "RUNNING", exe };
  const port = await reservePort(prefer);
  if (!port) return { ok: false, code: "NO_FREE_PORT", error: "9222–9240 端口都占用了，先关掉几个再试。" };
  try {
    const r = await launchApp(exe, port);
    const owner = await appInfo(port);
    if (!owner.ok || path.resolve(owner.exe).toLowerCase() !== exe.toLowerCase()) {
      return { ok: false, code: "PORT_MISMATCH", error: "无法确认调试端口属于所选程序，已停止关联。" };
    }
    return { ok: true, port, exe, framework: r.info?.fw || "", name: path.basename(exe) };
  } catch (e) {
    return { ok: false, code: "NO_PORT", error: e.message };
  } finally {
    reservedPorts.delete(port);
  }
}

// 用户确认后：关掉在后台跑的实例，再带调试端口重新启动
ipcMain.handle("app:restartAndLaunch", async (_e, exe, prefer) => {
  const pids = await pidsOf(exe);
  if (pids.length) await runExe("taskkill", ["/F", "/T", ...pids.flatMap((p) => ["/PID", String(p)])]);
  for (let i = 0; i < 15 && (await pidsOf(exe)).length; i++) await new Promise((r) => setTimeout(r, 300));
  return launchExe(exe, prefer);
});

// 只看目录标记判框架（不读 exe，够快，用于列表过滤）。nested=内核在一层子目录里（启动器不一定透传参数，列为"可能支持"）
const FW_NAME = { electron: "Electron", cef: "CEF", webview2: "WebView2" };
async function themeableFw(exe) {
  const r = await identifyDir(path.dirname(exe)).catch(() => null);
  return { fw: (r && FW_NAME[r.fw]) || "", nested: !!(r && r.nested), blocked: r && r.fw === "anticheat" ? "带反作弊组件，不碰" : "" };
}

// 软件真图标
async function iconFor(exe) {
  try {
    if (!exe || !existsSync(exe)) return null;
    const img = await app.getFileIcon(exe, { size: "normal" });
    return img.isEmpty() ? null : img.toDataURL();
  } catch {
    return null;
  }
}

ipcMain.handle("app:icon", async (_e, exe) => ({ ok: true, icon: await iconFor(exe) }));

// 运行中软件：调试端口 → 进程 → exe / 产品名 / 图标（WebView2 的端口在 msedgewebview2 子进程上，取它的父进程）
// 渲染进程只在发现新目标时查询。端口和 PID 都可能被系统复用，不能永久缓存它们的归属。
async function appInfo(port) {
  const pid = (await debugPortOwners()).get(Number(port));
  if (!pid) return { ok: false };
  const out = await psRun(`$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; $path = $p.Path
if ($path -and ($path -ilike '*\\msedgewebview2.exe')) { $pp = (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).ParentProcessId; $path = if ($pp) { (Get-Process -Id $pp -ErrorAction SilentlyContinue).Path } }
$desc = ''; if ($path) { try { $desc = (Get-Item $path).VersionInfo.FileDescription } catch {} }
@{ path = $path; desc = $desc } | ConvertTo-Json -Compress`);
  let exe = "", desc = "";
  try { ({ path: exe, desc } = JSON.parse(out)); } catch {}
  if (!exe) return { ok: false };
  // 名字优先级：开始菜单里的名字 > exe 的产品描述 > 文件名
  const installed = (installedCache || []).find((a) => a.exe.toLowerCase() === exe.toLowerCase());
  const name = (installed && installed.name) || String(desc || "").trim() || path.basename(exe, path.extname(exe));
  return { ok: true, exe, name, icon: await iconFor(exe) };
}
ipcMain.handle("app:info", (_e, port) => appInfo(port));

// 固定皮肤：把指向该 exe 的快捷方式（开始菜单/桌面/任务栏）参数加上 --remote-debugging-port=PORT（及防遮挡参数），正常双击也带端口；port=0 取消
async function pinShortcut(exe, port, pinnedPort) {
  const out = await psRun(String.raw`
$sh = New-Object -ComObject WScript.Shell -ErrorAction Stop
$exe = ${psq(exe)}; $port = ${Number(port) || 0}; $extra = ${psq(NO_OCCLUSION)}
$dirs = @("$env:ProgramData\Microsoft\Windows\Start Menu\Programs", "$env:APPDATA\Microsoft\Windows\Start Menu\Programs", [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'), "$env:APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar")
$pinned = ${Number(pinnedPort) || 0}
$n = 0; $failed = 0
foreach ($d in $dirs) {
  if (!(Test-Path -LiteralPath $d)) { continue }
  Get-ChildItem -LiteralPath $d -Recurse -Depth 3 -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
    try { $s = $sh.CreateShortcut($_.FullName); if ($s.TargetPath -ine $exe) { return } } catch { return }
    try {
      if ($pinned -and $s.Arguments -notmatch "(^|\s)--remote-debugging-port=$pinned(\s|$)") { return }
      $a = (($s.Arguments -replace '\s*--remote-debugging-port=\d+', '') -replace ('\s*' + [regex]::Escape($extra)), '').Trim()
      if ($port -gt 0) { $a = ("$a --remote-debugging-port=$port $extra").Trim() }
      $s.Arguments = $a; $s.Save(); $n++
    } catch { $failed++ }
  }
}
"$n,$failed"`);
  const [count, failed] = out.split(",").map(Number);
  return { ok: failed === 0, count };
}
ipcMain.handle("app:pinShortcut", (_e, exe, port, pinnedPort) => pinShortcut(exe, port, pinnedPort));

// 扫开始菜单快捷方式 → 解析成 exe
async function scanStartMenu() {
  const out = await psRun(String.raw`
$sh = New-Object -ComObject WScript.Shell
$dirs = @("$env:ProgramData\Microsoft\Windows\Start Menu\Programs","$env:APPDATA\Microsoft\Windows\Start Menu\Programs")
$out=@()
foreach($d in $dirs){ if(Test-Path $d){ Get-ChildItem $d -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object { try { $t=$sh.CreateShortcut($_.FullName).TargetPath; if($t -and $t.ToLower().EndsWith('.exe') -and (Test-Path $t)){ $out += [pscustomobject]@{name=$_.BaseName; exe=$t} } } catch {} } } }
$out | ConvertTo-Json -Compress`);
  try { const a = JSON.parse(out || "[]"); return Array.isArray(a) ? a : [a]; } catch { return []; }
}

// 扫本机已安装软件（Chromium 系可换肤的排前面）。首次扫完缓存，之后复用；force=true 重扫。
let installedCache = null;
ipcMain.handle("app:listInstalled", async (_e, force) => {
  if (installedCache && !force) return { ok: true, apps: installedCache };
  try {
    const raw = await scanStartMenu();
    const seen = new Set();
    const SKIP = /uninstall|卸载|repair|setup|installer|update|crash|report|[\\/]windows[\\/]/i;
    const apps = [];
    for (const r of raw) {
      const exe = r && r.exe;
      if (!exe || seen.has(exe.toLowerCase()) || SKIP.test(exe) || SKIP.test(r.name || "")) continue;
      seen.add(exe.toLowerCase());
      const { fw, nested, blocked } = await themeableFw(exe);
      apps.push({ name: r.name, exe, fw, nested, blocked });
    }
    // 稳的（Electron/CEF 且在本目录）> 可能支持（WebView2 / 内核在子目录）> 其他
    const rank = (a) => (!a.fw ? 2 : a.fw === "WebView2" || a.nested ? 1 : 0);
    apps.sort((a, b) => rank(a) - rank(b) || String(a.name).localeCompare(b.name));
    // 只给可换肤的抓真图标（省时间；其他的用通用图标）
    await Promise.all(apps.filter((a) => a.fw).map(async (a) => { a.icon = await iconFor(a.exe); }));
    installedCache = apps;
    return { ok: true, apps };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 启动选中的软件 / 手动选 exe 兜底
ipcMain.handle("app:launchSoftware", async (_e, exe, prefer) => launchExe(exe, prefer));
ipcMain.handle("app:addSoftware", async () => {
  const w = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  const res = await dialog.showOpenDialog(w, { title: "选择要换肤的软件（.exe）", properties: ["openFile"], filters: [{ name: "程序", extensions: ["exe"] }] });
  if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
  return launchExe(res.filePaths[0]);
});

ipcMain.handle("app:version", () => app.getVersion());

// 设置（引擎 / API Key / 开机自启）
ipcMain.handle("settings:get", async () => getSettings());
ipcMain.handle("settings:set", async (_e, patch) => {
  const s = await setSettings(patch);
  if ("autoStart" in patch) applyAutoStart(s.autoStart);
  return s;
});

// C6：探测本机 CC / Codex 是否可用（安装 + 登录）
ipcMain.handle("engine:detect", async () => {
  try { return { ok: true, engines: await detectEngines() }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// C5：持久化（技能库 + 每软件会话/样式）
ipcMain.handle("store:get", async () => getStore());
ipcMain.handle("store:saveSkill", async (_e, skill) => ({ skills: await saveSkill(skill) }));
ipcMain.handle("store:deleteSkill", async (_e, id) => ({ skills: await deleteSkill(id) }));
ipcMain.handle("store:getApp", async (_e, appKey) => getApp(appKey));
ipcMain.handle("store:patchApp", async (_e, appKey, patch) => putApp(appKey, patch));
ipcMain.handle("store:deleteApp", async (_e, appKey) => {
  const rec = await getApp(appKey);
  if (rec?.pinnedPort && (!rec.exe || !(await pinShortcut(rec.exe, 0, rec.pinnedPort)).ok)) return false;
  delete lastCss[appKey];
  return deleteApp(appKey);
});
ipcMain.handle("store:appendSession", async (_e, appKey, msg) => appendSession(appKey, msg));
ipcMain.handle("store:newSession", async (_e, appKey) => newSession(appKey));
ipcMain.handle("store:setActiveSession", async (_e, appKey, id) => setActiveSession(appKey, id));
ipcMain.handle("store:renameSession", async (_e, appKey, id, title) => renameSession(appKey, id, title));
ipcMain.handle("store:deleteSession", async (_e, appKey, id) => deleteSession(appKey, id));

// C4：整窗截图（before/after 用），返回 base64 PNG
ipcMain.handle("app:shot", async (_e, port, target) => {
  try {
    const { data } = await captureShot(Number(port) || 9222, target || null, path.join(app.getPath("temp"), "deskswift-shot.png"));
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

const disableAutoReapply = (appKey) => putApp(appKey, { autoReapply: false });
// C4：清除注入的 <style>（该软件所有窗口）。disableAuto=true 时（"还原原样"按钮）同时关掉 C7 自动重应用；
// "对比原样"的临时清除不传 disableAuto，不影响自动重应用意愿。
ipcMain.handle("app:clear", async (_e, port, appKey, disableAuto, target) => {
  let autoDisabled = false;
  try {
    // 即使目标刚退出，也要记住用户要求下次保持原样。
    if (disableAuto && appKey) {
      await disableAutoReapply(appKey);
      autoDisabled = true;
    }
    await applyCSSAll(Number(port) || 9222, "", target);
    return { ok: true, autoDisabled };
  } catch (e) {
    return { ok: false, autoDisabled, error: e.message };
  }
});

// C4/C5：对比原样后重注入上次样式（内存没有就读持久化，支持跨重启）
ipcMain.handle("app:reapply", async (_e, port, appKey, target) => {
  const css = lastCss[appKey] ?? (await getApp(appKey))?.lastCss ?? "";
  try {
    await applyCSSAll(Number(port) || 9222, css, target);
    return { ok: true, had: !!css };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 技能缓存的 CSS 直接套用（不走 AI），并记为该软件当前皮肤
ipcMain.handle("app:applyCss", async (_e, port, appKey, css, prompt, target) => {
  try {
    await applyCSSAll(Number(port) || 9222, String(css || ""), target);
    if (appKey && css) { lastCss[appKey] = css; await putApp(appKey, { lastCss: css, lastPrompt: prompt || "", autoReapply: true }); }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// C2/C6：跑内置 Agent（API Key 引擎）或本机 CC/Codex 引擎，过程事件推给渲染进程
ipcMain.handle("agent:cancel", () => { agentAbort?.abort(); return true; });
ipcMain.handle("agent:run", async (e, { prompt, port, target, appKey, sessionId }) => {
  const p = Number(port) || 9222;
  const abort = (agentAbort = new AbortController());
  const send = (ch, payload) => { if (!e.sender.isDestroyed()) e.sender.send(ch, payload); };
  // 一轮可能先注入再清除，界面只采用最后一次成功的操作。
  let change = { applied: false };
  const callbacks = {
    onText: (t) => send("agent:text", t),
    onTool: (name, _input, id) => send("agent:tool", { name, id }),
    onToolResult: (id, name, out) => send("agent:toolresult", {
      id, name, error: !!out.error, image: !!out.image, text: out.image ? "" : String(out.text).slice(0, 120),
    }),
    onApplyCss: async (css) => {
      if (appKey) {
        await putApp(appKey, { lastCss: css, lastPrompt: prompt, autoReapply: true });
        lastCss[appKey] = css;
      }
      change = { applied: true, css };
    },
    onClearStyles: async () => {
      if (appKey) await disableAutoReapply(appKey);
      change = { applied: false, cleared: true };
    },
  };

  try {
    const settings = await getSettings();
    abort.signal.throwIfAborted();
    let text;
    if (settings.engine === "api") {
      if (!settings.apiKey) return { ok: false, error: "未设置 API Key：在设置里填写，或切到本机 CC/Codex 引擎（免 Key）。" };
      text = await runAgent(
        { prompt, port: p, target: target || null },
        settings,
        callbacks,
        abort.signal,
      );
    } else {
      // 本机 CC / Codex（免 Key）：CC 自己跑 agent loop，工具经 MCP 打回主进程
      const sess = await getActiveSession(appKey, sessionId);
      const resume = sess?.ccSession && sess?.ccEngine === settings.engine ? sess.ccSession : null;
      const workRoot = path.join(app.getPath("userData"), "engines");
      try {
        const r = await runLocal(
          { engine: settings.engine, prompt, port: p, target: target || null, resume, workRoot },
          {
            ...callbacks,
            onSession: (id) => { if (appKey) setCcSession(appKey, id, settings.engine, sessionId).catch(() => {}); },
          },
          abort.signal,
        );
        text = r.text;
      } catch (err) {
        // resume 失效 → 清当前会话续接，下次重开。用户主动停止不算失效，保留上下文
        if (resume && appKey && !abort.signal.aborted) await setCcSession(appKey, null, settings.engine, sessionId).catch(() => {});
        throw err;
      }
    }
    return { ok: true, text, ...change };
  } catch (err) {
    if (abort.signal.aborted) return { ok: false, canceled: true, error: "已停止", ...change };
    return { ok: false, error: err.message, ...change };
  } finally {
    if (agentAbort === abort) agentAbort = null;
  }
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null); // 去掉顶栏默认菜单（File/Edit/View…）
  createWindow();
  createTray();
  applyAutoStart((await getSettings()).autoStart);
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); else showWindow(); });
});
app.on("before-quit", () => { quitting = true; });
