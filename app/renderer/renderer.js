// 渲染进程：左栏「我的软件」（持久：运行中的 + 记过 exe 的）→ 一句话换肤；引擎 API Key / 本机 CLI；
// 技能库（含每软件 CSS 缓存）、会话、样式持久化；每 3 秒自动扫描调试端口，软件重开自动套回皮肤。
const $ = (id) => document.getElementById(id);
const messages = $("messages");
const icons = () => { try { window.lucide && lucide.createIcons(); } catch {} };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SCAN_PORTS = Array.from({ length: 19 }, (_, i) => 9222 + i); // 9222–9240，与主进程 reservePort 范围一致
const TOOL = {
  get_structure: ["list-tree", "读取界面结构", "正在读取界面结构"],
  apply_css: ["palette", "生成并注入样式", "正在生成并注入样式"],
  screenshot: ["camera", "截图自查", "正在截图自查"],
  clear_styles: ["eraser", "清除样式", "正在清除样式"],
};
// 工具结果给人看的一句话（原始输出是选择器清单 / 引擎内部路径，用户不需要）
function toolSummary(name, text) {
  if (name === "get_structure") { const m = /列出 (\d+) 个/.exec(text || ""); return m ? `找到 ${m[1]} 个可改区域` : "读完了界面"; }
  if (name === "apply_css") return "样式已注入";
  if (name === "screenshot") return "已截图，正在检查效果";
  if (name === "clear_styles") return "已清除";
  return "";
}
const PRESETS = [
  { name: "现代墨水屏", desc: "暖灰纸底、近黑墨色文字、彩色图标转灰阶", prompt: "把它改成现代墨水屏：暖灰纸底、近黑墨色文字、彩色图标转灰阶、主按钮保留高对比", preset: true },
  { name: "护眼深色", desc: "低饱和深底、柔和前景、不用纯黑纯白", prompt: "把它改成护眼深色主题：低饱和深底、柔和前景、避免纯黑纯白", preset: true },
  { name: "Windows XP", desc: "Luna 蓝色标题栏、立体按钮、Tahoma 字体感", prompt: "把它改成 Windows XP Luna 经典风格：蓝色标题栏、立体按钮、Tahoma 字体感", preset: true },
];
const ENGINE_META = {
  "claude-code": { ico: "terminal", name: "本机 Claude Code", sub: "用已登录的 CC，免 API Key" },
  codex: { ico: "terminal", name: "本机 Codex", sub: "用已登录的 Codex，免 API Key" },
  antigravity: { ico: "terminal", name: "本机 Antigravity CLI", sub: "用 agy login 登录，免 API Key" },
  api: { ico: "key", name: "API Key（Anthropic）", sub: "自带 Key，支持中转站" },
};
const DEFAULT_BASE = "https://api.anthropic.com/v1", DEFAULT_MODEL = "claude-sonnet-5-5";

const state = {
  apps: [],               // 左栏条目（运行中 + 记过 exe 的），见 buildApps
  records: {},            // appKey -> store 记录
  icons: {},              // exe -> 图标 dataURL / null
  active: null,           // 选中的 appKey
  running: false, comparing: new Set(), hasStyle: false,
  themed: new Map(),      // appKey -> 上次成功套用时的窗口 ID
  launching: new Set(),
  settings: null, engines: {}, skills: [], pendEngine: "api", pickedEngine: false,
};
let currentStatus = null;
const icoHtml = (dataUrl) => dataUrl ? `<img class="app-ico-img" src="${dataUrl}">` : `<i data-lucide="app-window"></i>`;
const cur = () => state.apps.find((a) => a.key === state.active) || null;
// 首启默认优先已登录的本机引擎（免 Key），没有再退回 API Key
const bestEngine = () => Object.keys(ENGINE_META).find((id) => state.engines[id]?.loggedIn) || "api";
const exePath = (exe) => exe.replace(/\//g, "\\").toLowerCase();
// 只有 exe 一致才能复用旧 URL 键，避免搬动会话、技能 CSS 和固定端口。
function keyOf(exe) {
  const path = exePath(exe), key = "exe:" + path;
  if (state.records[key]) return key;
  return Object.keys(state.records).find((k) => exePath(state.records[k]?.exe || "") === path) || key;
}
// 页面标题/进程名都没有时的兜底名：file:// 取应用目录名，app:// / http:// 取主机名
function prettyName(url, port) {
  try {
    const u = new URL(url);
    if (u.protocol === "file:") {
      const p = decodeURIComponent(u.pathname), i = p.toLowerCase().indexOf("/resources/");
      if (i > 0) return p.slice(0, i).split("/").pop();
    }
    if (u.hostname) return u.hostname.replace(/\.localhost$/, "");
  } catch {}
  return "端口 " + port;
}
// 皮肤的短名：取提示词冒号前、去掉"把它改成"
const shortPrompt = (p) => (p || "").replace(/[:：].*$/, "").replace(/^把它?改成/, "").replace(/(经典)?(风格|主题)$/, "").trim().slice(0, 16);
// 老记录没存 lastPrompt：退回到会话里最近一条用户消息
function lastUserText(rec) {
  for (const s of [...((rec && rec.sessions) || [])].reverse()) {
    const u = [...(s.messages || [])].reverse().find((m) => m.role === "user");
    if (u) return u.text;
  }
  return "";
}

function scrollDown() { messages.scrollTop = messages.scrollHeight; }
function clearEmpty() { const e = $("empty"); if (e) e.remove(); }
function toast(msg) {
  let host = $("toasts");
  if (!host) { host = document.createElement("div"); host.id = "toasts"; document.body.appendChild(host); }
  const t = document.createElement("div");
  t.className = "toast"; t.textContent = msg;
  host.appendChild(t);
  setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 300); }, 3200);
}

// ---------- 左栏：我的软件 ----------
// 运行中的（扫端口）+ 记过 exe 的（store），同一软件按 appKey 合并
function buildApps(running) {
  const map = new Map();
  for (const r of running) map.set(r.key, { ...r, running: true });
  for (const [key, rec] of Object.entries(state.records)) {
    if (!rec) continue;
    const base = map.get(key);
    if (!base && !rec.exe) continue; // 没记 exe 又没在跑：启动不了，不列
    map.set(key, { ...(base || { key, running: false }), exe: base?.exe || rec.exe, recName: rec.name, pinnedPort: rec.pinnedPort });
  }
  const list = [...map.values()];
  for (const a of list) {
    a.name = a.recName || a.name || (a.running ? (a.title || prettyName(a.url, a.port)) : "未知软件");
    a.icon = (a.exe && state.icons[a.exe]) || null;
  }
  list.sort((x, y) => (y.running - x.running) || x.name.localeCompare(y.name, "zh"));
  return list;
}
const runningApps = () => state.apps.filter((a) => a.running);

let scanPromise = null, lastSig = "";
function scanApps(force) {
  if (scanPromise) return scanPromise;
  scanPromise = doScan(force).finally(() => { scanPromise = null; });
  return scanPromise;
}
async function doScan(force) {
  const results = await Promise.all(SCAN_PORTS.map(async (port) => {
    try {
      const r = await window.deskswift.listTargets(port);
      if (!r.ok || !r.targets[0]?.id) return null;
      const targetIds = r.targets.map((t) => t.id);
      const known = state.apps.find((a) => a.running && a.port === port && targetIds.includes(a.target));
      if (known) return { ...known, targetIds }; // 排序改变时保留原主窗
      const t = r.targets[0];
      // 新窗口必须先确定端口属于哪个程序，不能按页面地址猜测并自动套用皮肤。
      const info = await window.deskswift.getAppInfo(port);
      if (!info.ok || !info.exe) return null;
      const { exe, name, icon } = info;
      const key = keyOf(exe);
      if (icon) state.icons[exe] = icon;
      if (!state.records[key]?.exe) state.records[key] = await window.deskswift.patchApp(key, { exe, name });
      return { key, exe, name, port, target: t.id, targetIds, url: t.url || "", title: t.title || "" };
    } catch {}
    return null;
  }));
  const running = results.filter(Boolean);
  const sig = running.map((r) => r.key + ":" + r.port + ":" + r.target).join("|");
  const changed = force || sig !== lastSig;
  lastSig = sig;
  state.apps = buildApps(running);
  for (const [key, ids] of state.themed) {
    if (running.some((r) => r.key === key && r.targetIds.some((id) => ids.includes(id)))) continue;
    state.themed.delete(key); state.comparing.delete(key);
  }
  if (changed) {
    const hadActive = !!cur();
    if (!cur()) state.active = state.apps[0]?.key || null;
    renderApps(); renderBanner(); updateButtons();
    if (!hadActive) { if (cur()) loadAppSession(); else renderNoApp(); }
    fetchIcons();
  }
  await autoReapplyAll();
}
async function fetchIcons() {
  let changed = false;
  await Promise.all(state.apps.filter((a) => a.exe && !(a.exe in state.icons)).map(async (a) => {
    state.icons[a.exe] = null;
    const r = await window.deskswift.getIcon(a.exe).catch(() => null);
    if (r && r.icon) { state.icons[a.exe] = r.icon; changed = true; }
  }));
  if (changed) { state.apps = buildApps(runningApps()); renderApps(); }
}

// 新增或重建窗口时再套用。优先确认新窗口注入成功，失败则下次扫描重试。
async function autoReapplyAll() {
  for (const a of state.apps) {
    if (!a.running || state.comparing.has(a.key) || (state.running && state.active === a.key)) continue;
    const rec = state.records[a.key];
    if (!rec || !rec.autoReapply || !rec.lastCss) continue;
    const applied = state.themed.get(a.key);
    const target = a.targetIds.find((id) => !applied?.includes(id));
    if (!target) continue;
    const r = await window.deskswift.reapplyStyles(a.port, a.key, target);
    if (r.ok && r.had) {
      state.themed.set(a.key, a.targetIds); renderApps(); updateButtons();
      if (!applied) toast(`${a.name}：已自动套回上次皮肤`);
    }
  }
}

function renderApps() {
  const list = $("appList");
  if (!state.apps.length) {
    list.innerHTML = `<div class="rail-empty">还没有软件。点下面「添加软件」，从本机已安装的软件里挑一个。</div>`;
  } else {
    list.innerHTML = state.apps.map((a) => {
      const sel = a.key === state.active, comparing = state.comparing.has(a.key);
      const themed = a.running && state.themed.has(a.key) && !comparing;
      const rec = state.records[a.key] || {};
      const skin = esc(rec.skinName || shortPrompt(rec.lastPrompt || (rec.lastCss ? lastUserText(rec) : "")) || "自定义风格");
      const sub = comparing ? "对比中 · 原样" : a.running ? (themed ? `已生效 · ${skin}` : "运行中 · 原样") : (rec.lastCss ? `未运行 · 上次：${skin}` : "未运行");
      return `<div class="appitem ${sel ? "sel" : ""} ${a.running ? "" : "off"}" data-key="${esc(a.key)}">
        <div class="ico${a.icon ? " has-img" : ""}">${icoHtml(a.icon)}</div>
        <div class="meta"><div class="nm" title="${esc(a.name)}">${esc(a.name)}</div><div class="sub">${sub}</div></div>
        <div class="state ${themed ? "on" : a.running ? "run" : "off"}"></div>
        ${a.running ? "" : `<span class="app-x" data-del title="从列表移除"><i data-lucide="x"></i></span>`}
      </div>`;
    }).join("");
    list.querySelectorAll(".appitem").forEach((el) => el.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-del]")) return removeAppUI(el.dataset.key);
      selectApp(el.dataset.key);
    }));
  }
  icons();
  const a = cur();
  $("targetName").textContent = a ? a.name : "未选择软件";
  const ti = $("targetIcon");
  ti.innerHTML = icoHtml(a && a.icon); ti.classList.toggle("has-img", !!(a && a.icon)); icons();
}

function selectApp(key) {
  if (key === state.active) return;
  if (state.running) return toast("正在换肤，等它完成或先点停止");
  state.active = key;
  hideSkillBar();
  renderApps(); renderBanner(); updateButtons();
  loadAppSession();
}
async function removeAppUI(key) {
  const a = state.apps.find((x) => x.key === key); if (!a) return;
  const unpin = state.records[key]?.pinnedPort ? "将同时取消固定，恢复快捷方式。" : "";
  if (!confirm(`从列表移除「${a.name}」？${unpin}它的皮肤记录和会话会一起删掉。`)) return;
  if (!await window.deskswift.deleteApp(key)) return toast("取消固定失败，已保留软件记录。请检查快捷方式权限。");
  delete state.records[key];
  if (state.active === key) state.active = null;
  await scanApps(true);
}

// 软件没在运行：提示条 + 一键启动（带调试端口，出现后自动套回皮肤）
function renderBanner() {
  const b = $("banner"), a = cur();
  if (!a || a.running) { b.classList.add("hidden"); return; }
  b.classList.remove("hidden");
  const launching = state.launching.has(a.key);
  const rec = state.records[a.key];
  const auto = rec?.lastCss && rec.autoReapply;
  b.innerHTML = `<i data-lucide="power"></i><span>「${esc(a.name)}」没在运行。${auto ? "启动后会自动套回上次皮肤。" : ""}</span><button id="bannerLaunch" ${launching ? "disabled" : ""}>${launching ? "正在启动…" : "启动"}</button>`;
  $("bannerLaunch").addEventListener("click", () => launchFromRail(a));
  icons();
}
const failText = (r) => r.code === "NO_PORT"
  ? "没等到调试端口：这个软件的主界面可能不是网页内核（比如 Office），暂时换不了。"
  : (r.error || "启动失败");
async function launchFromRail(a) {
  if (!a.exe) return toast("不知道它的程序位置，用「添加软件」重新加一次");
  state.launching.add(a.key); renderBanner();
  try {
    let r = (await window.deskswift.launchSoftware(a.exe, a.pinnedPort)) || {};
    if (!r.ok && r.code === "RUNNING") {
      if (!confirm(`${a.name} 正在后台运行，但没开调试端口，注入不进去。\n要关掉它当前的窗口、再带调试端口重新启动吗？未保存的内容可能丢失。`)) return;
      r = (await window.deskswift.restartAndLaunch(a.exe, a.pinnedPort)) || {};
    }
    if (r.ok) await waitForPort(r); else toast(failText(r));
  } finally { state.launching.delete(a.key); renderBanner(); }
}
// 新软件窗口刚开，页面要一会儿才出现在调试端口：轮询到它进左栏
async function waitForPort({ port, exe }) {
  for (let k = 0; k < 15; k++) {
    await scanApps(true);
    const a = state.apps.find((x) => x.running && x.port === port);
    if (a && exePath(a.exe) === exePath(exe)) return a;
    await sleep(700);
  }
  toast("已启动，但还没出现在左栏，稍等一下");
  return false;
}

// 选中软件/切会话时回载：会话标签 + 当前会话历史（含换肤后缩略图）
let loadSeq = 0;
async function loadAppSession() {
  const a = cur(); if (!a) return;
  const seq = ++loadSeq;
  const rec = await window.deskswift.getAppRecord(a.key);
  if (seq !== loadSeq || state.active !== a.key) return; // 期间又发起了新加载 / 已切到别的软件：丢弃过期结果（按 key 比，列表每 3 秒会重建对象）
  if (rec) state.records[a.key] = rec;
  messages.innerHTML = "";
  renderSessionTabs(rec);
  const active = rec ? (rec.sessions.find((s) => s.id === rec.activeSession) || rec.sessions[0]) : null;
  const msgs = (active && active.messages) || [];
  if (!msgs.length) return renderEmpty(a);
  for (const m of msgs) {
    if (m.role === "user") addUser(m.text, true);
    else { const bub = newAssistant(); if (m.text) addText(bub, m.text); if (m.after) addAfterThumb(bub, m.after); }
  }
  const sep = document.createElement("div");
  sep.className = "hist-sep"; sep.textContent = "以上为历史会话";
  messages.appendChild(sep); scrollDown();
}
function renderEmpty(a) {
  messages.innerHTML = `<div class="empty" id="empty"><div class="empty-t">对「${esc(a.name)}」一句话换肤</div><p>挑一个风格试试，或者在下面直接描述你想要的样子。</p>
    <div class="cards">${PRESETS.map((p, i) => `<button class="card" data-i="${i}"><b>${esc(p.name)}</b>${esc(p.desc)}</button>`).join("")}</div></div>`;
  messages.querySelectorAll(".card").forEach((c) => c.addEventListener("click", () => useSkill(PRESETS[Number(c.dataset.i)])));
}
function renderNoApp() {
  $("sessionTabs").innerHTML = "";
  messages.innerHTML = `<div class="empty" id="empty"><div class="empty-t">还没有软件</div><p>从本机已安装的软件里挑一个，一句话给它换副模样。</p><button class="btn-primary" id="emptyAdd">添加软件</button></div>`;
  $("emptyAdd").addEventListener("click", () => openAddModal(false));
}

function renderSessionTabs(rec) {
  const host = $("sessionTabs");
  const sessions = (rec && rec.sessions) || [{ id: "s1", title: "会话 1" }];
  const activeId = (rec && rec.activeSession) || sessions[0].id;
  const multi = sessions.length > 1;
  host.innerHTML = sessions.map((s) => {
    const on = s.id === activeId;
    return `<span class="sess-tab ${on ? "on" : ""}" data-id="${s.id}">` +
      `<span class="sess-title" title="${esc(s.title)}">${esc(s.title)}</span>` +
      (on ? `<span class="sess-act" data-rename="${s.id}" title="重命名"><i data-lucide="pencil"></i></span>` : "") +
      (multi ? `<span class="sess-act" data-del="${s.id}" title="删除会话"><i data-lucide="x"></i></span>` : "") +
      `</span>`;
  }).join("");
  host.querySelectorAll(".sess-tab").forEach((el) =>
    el.addEventListener("click", (ev) => {
      const del = ev.target.closest("[data-del]"), ren = ev.target.closest("[data-rename]");
      if (del) return deleteSessionUI(del.dataset.del);
      if (ren) return renameSessionUI(ren.dataset.rename);
      switchSession(el.dataset.id);
    }));
  icons();
}
async function renderSessionTabsFor(key) { if (cur() && cur().key === key) renderSessionTabs(await window.deskswift.getAppRecord(key)); }
async function switchSession(id) {
  const a = cur(); if (!a || state.running) return;
  await window.deskswift.setActiveSession(a.key, id);
  await loadAppSession();
}
async function deleteSessionUI(id) {
  const a = cur(); if (!a || state.running) return;
  const t = $("sessionTabs").querySelector(`.sess-tab[data-id="${id}"] .sess-title`);
  if (!confirm(`删除会话「${t ? t.textContent : "该会话"}」？此对话记录会清掉。`)) return;
  await window.deskswift.deleteSession(a.key, id);
  await loadAppSession();
}
async function renameSessionUI(id) {
  const a = cur(); if (!a) return;
  const tab = $("sessionTabs").querySelector(`.sess-tab[data-id="${id}"]`);
  if (!tab) return;
  const old = tab.querySelector(".sess-title").textContent;
  tab.innerHTML = "";
  const input = document.createElement("input");
  input.className = "sess-rename"; input.value = old; input.maxLength = 40;
  let settled = false;
  const finish = async (save) => {
    if (settled) return; settled = true;
    if (save && input.value.trim() && input.value.trim() !== old) await window.deskswift.renameSession(a.key, id, input.value.trim());
    renderSessionTabs(await window.deskswift.getAppRecord(a.key));
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); finish(true); } else if (e.key === "Escape") finish(false); });
  input.addEventListener("blur", () => finish(false));
  tab.appendChild(input); input.focus(); input.select();
}
async function newChatSession() {
  const a = cur(); if (!a || state.running) return;
  await window.deskswift.newSession(a.key);
  await loadAppSession();
}
$("newSession").addEventListener("click", newChatSession);

// ---------- 消息 ----------
function addUser(text, histNoClear) { if (!histNoClear) clearEmpty(); const d = document.createElement("div"); d.className = "u"; d.textContent = text; messages.appendChild(d); scrollDown(); }
function newAssistant() { const a = document.createElement("div"); a.className = "a"; messages.appendChild(a); scrollDown(); return a; }
function addText(a, text) { const d = document.createElement("div"); d.className = "a-txt"; d.textContent = text; a.appendChild(d); scrollDown(); }
function addNote(a, text) { const d = document.createElement("div"); d.className = "a-note"; d.textContent = text; a.appendChild(d); scrollDown(); }
function addError(a, text) { const d = document.createElement("div"); d.className = "err"; d.textContent = "出错：" + text; (a || messages).appendChild(d); scrollDown(); }
function addTool(a, name) {
  const [ic, label] = TOOL[name] || ["wrench", name];
  const row = document.createElement("div");
  row.className = "tool";
  row.innerHTML = `<div class="tool-h"><span class="ti"><i data-lucide="${ic}"></i></span>${esc(label)}<span class="sum"></span><span class="st run"></span></div>`;
  a.appendChild(row); icons(); scrollDown();
  return row;
}
function finishTool(row, result) {
  const st = row.querySelector(".st");
  st.className = result.error ? "st err" : "st done";
  st.innerHTML = `<i data-lucide="${result.error ? "x" : "check"}"></i>`;
  const summary = result.error ? result.text : toolSummary(result.name, result.text);
  row.querySelector(".sum").textContent = summary ? "· " + summary : "";
  icons(); scrollDown();
}
// 发出去就有反馈：状态行 + 计时，阶段随工具事件更新
function startStatus(bubble, appName) {
  const el = document.createElement("div"); el.className = "status";
  const t0 = Date.now(); let phase = `已连接 ${appName}，正在分析界面`;
  const tick = () => { el.innerHTML = `<span class="spin"></span>${esc(phase)} · 已用 ${Math.round((Date.now() - t0) / 1000)} 秒`; };
  tick(); bubble.appendChild(el); scrollDown();
  const timer = setInterval(tick, 1000);
  const api = {
    set: (p) => {
      if (currentStatus !== api) return; // 已收到最终结果，迟到的 IPC 事件不能重新挂上进度条
      phase = p; tick(); bubble.appendChild(el); scrollDown();
    },
    done: () => { clearInterval(timer); el.remove(); if (currentStatus === api) currentStatus = null; },
  };
  currentStatus = api;
  return api;
}
// 原图很大（高分屏 3000+ 像素），聊天里放缩略图，点开看原图
function thumb(dataUrl, width, quality) {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const s = Math.min(1, width / img.naturalWidth);
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      res(c.toDataURL("image/jpeg", quality));
    };
    img.onerror = () => res(null);
    img.src = dataUrl;
  });
}
function openLightbox(src) { $("lightboxImg").src = src; $("lightbox").classList.remove("hidden"); }
$("lightbox").addEventListener("click", () => { $("lightbox").classList.add("hidden"); $("lightboxImg").src = ""; });
async function addBeforeAfter(a, before, after) {
  const [tb, ta] = await Promise.all([thumb(before, 800, 0.85), thumb(after, 800, 0.85)]);
  const d = document.createElement("div");
  d.className = "ba";
  d.innerHTML = `<div class="ba-h"><i data-lucide="images"></i>换肤前后 <span class="muted">点图放大</span></div>
    <div class="ba-grid">
      <div><div class="ba-cap">换肤前</div><img class="shot" src="${tb || before}"></div>
      <div><div class="ba-cap"><b>换肤后</b></div><img class="shot" src="${ta || after}"></div>
    </div>`;
  const [i1, i2] = d.querySelectorAll("img");
  i1.addEventListener("click", () => openLightbox(before)); i2.addEventListener("click", () => openLightbox(after));
  a.appendChild(d); icons(); scrollDown();
}
function addAfterThumb(a, src) {
  const d = document.createElement("div");
  d.className = "ba";
  d.innerHTML = `<div class="ba-h"><i data-lucide="image"></i>换肤后</div><div class="ba-grid single"><div><img class="shot" src="${src}"></div></div>`;
  d.querySelector("img").addEventListener("click", () => openLightbox(src));
  a.appendChild(d); icons();
}
function suggestName(p) { return shortPrompt(p) || "我的风格"; }
function addSaveSkill(a, key, prompt, css) {
  // Electron 渲染进程不支持 window.prompt()，用内联输入框起名
  const wrap = document.createElement("div");
  wrap.className = "save-skill-wrap";
  const btn = document.createElement("button");
  btn.className = "save-skill";
  btn.innerHTML = `<i data-lucide="bookmark-plus"></i>存为风格技能`;
  btn.addEventListener("click", () => {
    wrap.innerHTML = "";
    const input = document.createElement("input");
    input.className = "skill-name-input";
    input.value = suggestName(prompt);
    const ok = document.createElement("button");
    ok.className = "save-skill";
    ok.innerHTML = `<i data-lucide="check"></i>存`;
    const doSave = async () => {
      const name = input.value.trim();
      if (!name) return;
      // 连这个软件上生成好的 CSS 一起存：下次对同一软件点 chip 可直接套用，不用再跑 AI
      const r = await window.deskswift.saveSkill({ name, prompt, css: { [key]: css } });
      state.skills = r.skills; renderChips();
      wrap.innerHTML = `<span class="muted">已存入技能库「${esc(name)}」</span>`;
    };
    ok.addEventListener("click", doSave);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doSave(); } });
    wrap.append(input, ok); icons(); input.focus(); input.select();
  });
  wrap.appendChild(btn);
  a.appendChild(wrap); icons(); scrollDown();
}
// 跑完一轮：若提示词正是某个已存技能，把这个软件的 CSS 缓存进去
async function cacheSkillCss(prompt, key, css) {
  const s = state.skills.find((x) => x.prompt === prompt);
  if (!s) return;
  const r = await window.deskswift.saveSkill({ ...s, css: { ...(s.css || {}), [key]: css } });
  state.skills = r.skills;
}

// ---------- 设置 / 引擎 ----------
function engineOptHtml(id, selected) {
  const m = ENGINE_META[id];
  const e = state.engines[id];
  let pill = "";
  if (id !== "api") {
    if (!e) pill = `<span class="pill">检测中…</span>`;
    else if (!e.installed) pill = `<span class="pill no">未安装</span>`;
    else if (e.loggedIn) pill = `<span class="pill ok">已登录</span>`;
    else pill = `<span class="pill no">未登录</span>`;
  }
  return `<div class="engine-opt ${id === selected ? "sel" : ""}" data-engine="${id}">
    <span class="eo-ico"><i data-lucide="${m.ico}"></i></span>
    <div class="eo-main"><div class="eo-name">${m.name}</div><div class="eo-sub">${m.sub}</div></div>${pill}</div>`;
}
function renderEngines(container, selected, onPick) {
  container.innerHTML = Object.keys(ENGINE_META).map((id) => engineOptHtml(id, selected)).join("");
  container.querySelectorAll(".engine-opt").forEach((el) => el.addEventListener("click", () => onPick(el.dataset.engine)));
  icons();
}
function renderEngineTag() { $("engineTagText").textContent = (ENGINE_META[state.settings?.engine] || ENGINE_META.api).name; }

async function loadSettings() {
  state.settings = await window.deskswift.getSettings();
  state.pendEngine = state.settings.engine || "api";
  renderEngineTag();
  // 异步探测本机引擎，回来刷新状态（引导页若用户没手动选过，默认切到已登录的本机引擎）
  window.deskswift.detectEngines().then((r) => {
    if (!r.ok) return;
    state.engines = r.engines;
    if (!$("onboard").classList.contains("hidden")) { if (!state.pickedEngine) state.pendEngine = bestEngine(); renderOnboard(); }
    if (!$("settingsModal").classList.contains("hidden")) renderSettingsPanel();
  });
}
let flashTimer = null;
function flash(msg) { $("settingsStatus").textContent = msg; clearTimeout(flashTimer); flashTimer = setTimeout(() => ($("settingsStatus").textContent = "改动即时保存"), 1500); }
async function saveSetting(patch) { state.settings = await window.deskswift.setSettings(patch); renderEngineTag(); flash("已保存"); }
function renderSettingsPanel() {
  const s = state.settings;
  renderEngines($("engineOpts"), s.engine, async (id) => { await saveSetting({ engine: id }); renderSettingsPanel(); });
  $("keyfields").classList.toggle("hidden", s.engine !== "api");
  $("apiKey").value = ""; $("apiKey").placeholder = s.apiKey ? "已填写，输入可替换" : "sk-ant-...";
  $("model").value = s.model || ""; $("apiBase").value = s.apiBase || "";
  $("autoStart").checked = !!s.autoStart;
}
function openSettings() { renderSettingsPanel(); $("settingsModal").classList.remove("hidden"); }
$("btnSettings").addEventListener("click", openSettings);
$("engineTag").addEventListener("click", openSettings);
$("settingsClose").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
$("settingsModal").addEventListener("click", (e) => { if (e.target === $("settingsModal")) $("settingsModal").classList.add("hidden"); });
$("apiKey").addEventListener("change", () => { const v = $("apiKey").value.trim(); if (v) saveSetting({ apiKey: v }); });
$("model").addEventListener("change", () => saveSetting({ model: $("model").value.trim() || DEFAULT_MODEL }));
$("apiBase").addEventListener("change", () => saveSetting({ apiBase: $("apiBase").value.trim() || DEFAULT_BASE }));
$("autoStart").addEventListener("change", () => saveSetting({ autoStart: $("autoStart").checked }));

// ---------- 首次启动引导 ----------
function updateOnboardBtn() { $("onboardStart").disabled = state.pendEngine === "api" && !$("obApiKey").value.trim(); }
function renderOnboard() {
  renderEngines($("onboardEngines"), state.pendEngine, (id) => { state.pickedEngine = true; state.pendEngine = id; renderOnboard(); });
  $("onboardKeyfields").classList.toggle("hidden", state.pendEngine !== "api");
  updateOnboardBtn();
}
$("obApiKey").addEventListener("input", updateOnboardBtn);
function maybeOnboard() {
  if (state.settings.onboarded) return;
  state.pendEngine = bestEngine();
  renderOnboard();
  $("onboard").classList.remove("hidden");
}
$("onboardStart").addEventListener("click", async () => {
  const patch = { engine: state.pendEngine, onboarded: true };
  if (state.pendEngine === "api") {
    patch.apiKey = $("obApiKey").value.trim();
    patch.apiBase = $("obApiBase").value.trim() || DEFAULT_BASE;
    patch.model = $("obModel").value.trim() || DEFAULT_MODEL;
  }
  state.settings = await window.deskswift.setSettings(patch);
  renderEngineTag();
  $("onboard").classList.add("hidden");
});

// ---------- 技能库 ----------
async function refreshRecords() {
  const store = await window.deskswift.getStore();
  state.records = store.apps || {};
  state.skills = store.skills || [];
  renderChips();
}
function renderChips() {
  const host = $("skillChips");
  const items = [...PRESETS, ...state.skills];
  host.innerHTML = items
    .map((s, i) => s.preset
      ? `<button class="chip" data-i="${i}">${esc(s.name)}</button>`
      : `<button class="chip" data-i="${i}" title="${esc(s.prompt)}">${esc(s.name)}<span class="x" data-del="${s.id}"><i data-lucide="x"></i></span></button>`)
    .join("");
  host.querySelectorAll(".chip").forEach((el) =>
    el.addEventListener("click", (ev) => {
      if (ev.target.closest(".x")) { deleteSkill(ev.target.closest(".x").dataset.del); return; }
      useSkill(items[Number(el.dataset.i)]);
    }),
  );
  icons();
}
async function deleteSkill(id) {
  const r = await window.deskswift.deleteSkill(id);
  state.skills = r.skills; renderChips();
}
// 点风格：填入输入框；这个软件上生成过的技能，再给「立即套用」（不跑 AI）
function useSkill(s) {
  $("input").value = s.prompt; $("input").focus();
  const a = cur();
  const css = s.css && a && s.css[a.key];
  if (css && a.running && !state.running) showSkillBar(s, css); else hideSkillBar();
}
function showSkillBar(s, css) {
  const bar = $("skillBar");
  bar.classList.remove("hidden");
  bar.innerHTML = `<i data-lucide="zap"></i><span>「${esc(s.name)}」在这个软件上生成过，可以直接套用。</span><span class="sp"></span><button id="skillApply">立即套用</button><button class="ghost" id="skillRegen">重新生成</button>`;
  $("skillRegen").addEventListener("click", hideSkillBar);
  $("skillApply").addEventListener("click", async () => {
    const a = cur(); if (!a || !a.running) return hideSkillBar();
    const sessionId = state.records[a.key]?.activeSession;
    const r = await window.deskswift.applyCss(a.port, a.key, css, s.prompt, a.target);
    hideSkillBar();
    if (!r.ok) return toast("套用失败：" + r.error);
    state.comparing.delete(a.key); state.themed.set(a.key, a.targetIds);
    await window.deskswift.patchApp(a.key, { skinName: s.name });
    $("input").value = "";
    clearEmpty(); addUser(`套用风格「${s.name}」`); addText(newAssistant(), "已直接套用之前生成的样式。");
    await window.deskswift.appendSession(a.key, { sessionId, role: "user", text: `套用风格「${s.name}」` });
    await window.deskswift.appendSession(a.key, { sessionId, role: "assistant", text: "已直接套用之前生成的样式。" });
    await refreshRecords(); renderApps(); updateButtons(); renderSessionTabsFor(a.key);
    toast(`已套用「${s.name}」`);
  });
  icons();
}
function hideSkillBar() { $("skillBar").classList.add("hidden"); }

// ---------- 顶栏：还原 / 对比 / 固定皮肤 ----------
function updateButtons() {
  const a = cur();
  state.hasStyle = !!(a && a.running && state.themed.has(a.key));
  $("btnRestore").disabled = !state.hasStyle || state.running;
  $("btnCompare").disabled = !state.hasStyle || state.running;
  $("btnCompare").classList.toggle("on", !!a && state.comparing.has(a.key));
  const rec = a && state.records[a.key];
  $("btnPin").disabled = !a || !a.exe || state.running;
  $("btnPin").classList.toggle("on", !!(rec && rec.pinnedPort));
}
function markRestored(key) {
  state.records[key] = { ...state.records[key], autoReapply: false };
  state.themed.delete(key); state.comparing.delete(key);
}
$("btnRestore").addEventListener("click", async () => {
  const a = cur(); if (!a || !state.hasStyle) return;
  if (!confirm(`清掉「${a.name}」注入的样式，并停止下次自动套回？`)) return;
  const r = await window.deskswift.clearStyles(a.port, a.key, true, a.target);
  if (!r.ok) {
    if (!r.autoDisabled) return toast("未能停止自动套用，还原失败：" + r.error);
    state.records[a.key] = { ...state.records[a.key], autoReapply: false };
    renderBanner();
    return toast("已停止自动套用，当前窗口还原失败：" + r.error);
  }
  markRestored(a.key);
  await refreshRecords(); renderApps(); updateButtons();
});
$("btnCompare").addEventListener("click", async () => {
  const a = cur(); if (!a || !state.hasStyle) return;
  const comparing = state.comparing.has(a.key);
  const r = comparing ? await window.deskswift.reapplyStyles(a.port, a.key, a.target)
    : await window.deskswift.clearStyles(a.port, a.key, false, a.target);
  if (!r.ok) return toast("对比失败：" + r.error);
  if (comparing) {
    state.comparing.delete(a.key);
    state.themed.set(a.key, a.targetIds);
  } else state.comparing.add(a.key);
  renderApps(); updateButtons();
});
// ponytail: 没在跑时按 key 哈希挑个端口，撞车就靠 launch 时 reservePort 兜底
const hashPort = (key) => 9223 + [...key].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 17;
$("btnPin").addEventListener("click", async () => {
  const a = cur(); if (!a || !a.exe) return;
  const rec = state.records[a.key] || {};
  if (rec.pinnedPort) {
    const r = await window.deskswift.pinShortcut(a.exe, 0, rec.pinnedPort);
    if (!r.ok) return toast("取消固定失败，请检查快捷方式权限。");
    state.records[a.key] = await window.deskswift.patchApp(a.key, { pinnedPort: null });
    updateButtons();
    return toast(r.count ? `已取消固定，改回了 ${r.count} 个快捷方式` : "已取消固定");
  }
  const id = await window.deskswift.identify(a.exe);
  if (id.ok && id.info && id.info.entry === "env-port") return toast("这个软件靠环境变量开调试端口，改快捷方式没用，固定不了");
  const port = a.running ? a.port : hashPort(a.key);
  const r = await window.deskswift.pinShortcut(a.exe, port);
  if (!r.count) return toast("没在开始菜单/桌面/任务栏找到它的快捷方式，固定不了");
  state.records[a.key] = await window.deskswift.patchApp(a.key, { pinnedPort: port });
  updateButtons();
  toast(`已固定：改写了 ${r.count} 个快捷方式，以后正常打开也带皮肤（任务栏图标可能要重新固定一次）`);
});

// ---------- 发送 ----------
async function send() {
  const prompt = $("input").value.trim();
  if (!prompt || state.running) return;
  const app = cur();
  if (!app) return toast("先在左栏选一个软件");
  if (!app.running) return toast("它没在运行，先点上面的「启动」");
  hideSkillBar();
  const key = app.key;
  const sessionId = state.records[key]?.activeSession;

  addUser(prompt);
  $("input").value = "";
  // 发出去就落盘，中途停止也不丢。
  window.deskswift.appendSession(key, { sessionId, role: "user", text: prompt }).then((rec) => {
    if (state.active === key) renderSessionTabs(rec);
  });
  const bubble = newAssistant();
  stopRequested = false;
  setRunning(true);
  const status = startStatus(bubble, app.name);
  let before = null;
  try { const r = await window.deskswift.shot(app.port, app.target); if (r.ok) before = "data:image/png;base64," + r.data; } catch {}
  if (stopRequested) { status.done(); addNote(bubble, "已停止"); setRunning(false); return; } // 截「换肤前」期间就点了停止：AI 还没启动，直接收尾

  const pendingTools = new Map();
  const unsub = window.deskswift.onAgentEvent((ch, p) => {
    if (ch === "agent:text") { addText(bubble, p); status.set("正在整理结果"); }
    else if (ch === "agent:tool") { pendingTools.set(p.id, addTool(bubble, p.name)); status.set((TOOL[p.name] || [])[2] || "正在处理"); }
    else if (ch === "agent:toolresult") {
      const row = pendingTools.get(p.id);
      if (row) finishTool(row, p);
      pendingTools.delete(p.id);
      status.set("正在思考下一步");
    }
  });

  try {
    const res = await window.deskswift.runAgent({ prompt, port: app.port, target: app.target, appKey: key, sessionId });
    const applied = res.applied;
    status.done();
    if (res.cleared) markRestored(key);
    // 快速回复时标签可能还显示默认名称，按发起请求的会话读取已保存的标题。
    if (applied) {
      state.comparing.delete(key); state.themed.set(key, app.targetIds);
      const rec = await window.deskswift.getAppRecord(key);
      const title = rec?.sessions.find((s) => s.id === (sessionId || rec.activeSession))?.title;
      state.records[key] = await window.deskswift.patchApp(key, { skinName: shortPrompt(title) || shortPrompt(prompt) });
    }
    if (!res.ok) {
      if (res.canceled) addNote(bubble, "已停止");
      else { addError(bubble, res.error); if (/API Key/i.test(res.error)) openSettings(); }
    } else {
      const finalText = res.text || "";
      let afterThumb = null;
      if (applied) {
        let after = null;
        try { const r = await window.deskswift.shot(app.port, app.target); if (r.ok) after = "data:image/png;base64," + r.data; } catch {}
        if (before && after) await addBeforeAfter(bubble, before, after);
        if (after) afterThumb = await thumb(after, 480, 0.8);
        addSaveSkill(bubble, key, prompt, res.css);
      }
      if (finalText || afterThumb) await window.deskswift.appendSession(key, { sessionId, role: "assistant", text: finalText, ...(afterThumb ? { after: afterThumb } : {}) });
      await refreshRecords();
      if (applied) await cacheSkillCss(prompt, key, res.css);
    }
  } catch (e) {
    status.done();
    addError(bubble, e.message);
  } finally {
    unsub();
    setRunning(false);
    renderApps(); updateButtons(); renderSessionTabsFor(key);
  }
}
function setRunning(on) {
  state.running = on;
  $("send").classList.toggle("hidden", on);
  $("stop").classList.toggle("hidden", !on);
  updateButtons();
}
$("send").addEventListener("click", send);
let stopRequested = false;
$("stop").addEventListener("click", () => { stopRequested = true; window.deskswift.cancelAgent(); currentStatus?.set("正在停止"); });
$("input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("lightbox").classList.contains("hidden")) return $("lightbox").click();
  $("addModal").classList.add("hidden"); $("settingsModal").classList.add("hidden");
});

// ---------- 添加软件：扫已装 → 选 → 启动 → 直接聊 ----------
let installedApps = [];
let installedPromise = null;
// 启动时后台扫一遍并缓存；之后打开弹窗直接用缓存，只有点「重新扫描」才重扫
function loadInstalled(force) {
  if (force || !installedPromise) {
    installedPromise = window.deskswift.listInstalled(force)
      .then((r) => { installedApps = (r && r.ok && r.apps) || []; backfillExe(); return installedApps; })
      .catch(() => installedApps);
  }
  return installedPromise;
}
// 老记录只存了名字没存 exe（比如之前加过的 Obsidian）：按名字从已装软件里补上，没在跑也能列出、一键启动
async function backfillExe() {
  let changed = false;
  for (const [key, rec] of Object.entries(state.records)) {
    if (!rec || rec.exe || !rec.name) continue;
    const matches = installedApps.filter((a) => a.name === rec.name);
    if (matches.length !== 1) continue;
    const [hit] = matches;
    if (state.records[keyOf(hit.exe)]) continue;
    state.records[key] = await window.deskswift.patchApp(key, { exe: hit.exe });
    changed = true;
  }
  if (changed) { state.apps = buildApps(runningApps()); if (!cur()) state.active = state.apps[0]?.key || null; renderApps(); renderBanner(); updateButtons(); }
}
const addHintText = () => `共 ${installedApps.length} 个，可换肤 ${installedApps.filter((a) => a.fw).length} 个`;
async function openAddModal(force) {
  if (state.running) return toast("正在换肤，等它完成或先点停止");
  $("addModal").classList.remove("hidden");
  $("addSearch").value = "";
  if (force || !installedApps.length) {
    $("installedList").innerHTML = `<div class="modal-empty">正在扫描本机已安装软件…</div>`;
    $("addHint").textContent = "";
    await loadInstalled(force);
  }
  $("addHint").textContent = addHintText();
  renderInstalled("");
  $("addSearch").focus();
}
function instRow(a) {
  return `<div class="inst-row ${a.fw ? "can" : "off"}" data-exe="${esc(a.exe)}">
    <div class="ico${a.icon ? " has-img" : ""}">${icoHtml(a.icon)}</div>
    <div class="meta"><div class="nm">${esc(a.name)}</div><div class="fw">${a.fw ? esc(a.fw) + (a.nested ? " · 内核在子目录" : "") : esc(a.blocked || "非 Chromium 内核")}</div><div class="inst-msg hidden"></div></div>
    ${a.fw ? `<button class="inst-go">改皮肤</button>` : `<button class="inst-go" disabled>不支持</button>`}
  </div>`;
}
function renderInstalled(q) {
  const host = $("installedList");
  const kw = (q || "").trim().toLowerCase();
  const list = installedApps.filter((a) => !kw || a.name.toLowerCase().includes(kw));
  if (!list.length) { host.innerHTML = `<div class="modal-empty">没找到匹配的软件。<br>可点下方「手动选 .exe」。</div>`; return; }
  // Electron / CEF 且内核在本目录：稳。WebView2 只说明带了这个组件（主界面不一定是网页，如 Office）；内核在子目录的，启动器不一定透传参数
  const grp = (title, arr) => (arr.length ? `<div class="inst-grp">${title}</div>` + arr.map(instRow).join("") : "");
  host.innerHTML =
    grp("可换肤", list.filter((a) => a.fw && a.fw !== "WebView2" && !a.nested)) +
    grp("可能支持 · 带网页内核，但不一定是主界面", list.filter((a) => a.fw && (a.fw === "WebView2" || a.nested))) +
    grp("其他 · 暂不支持", list.filter((a) => !a.fw));
  host.querySelectorAll(".inst-row.can").forEach((row) => row.addEventListener("click", (ev) => {
    if (ev.target.closest(".inst-act") || ev.target.closest(".inst-msg")) return;
    if (row.querySelector(".inst-go").disabled) return;
    launchInstalled(row);
  }));
  icons();
}
// 行内持久提示（替代一闪而过的 toast），可带一个动作按钮
function rowMsg(row, text, action) {
  const m = row.querySelector(".inst-msg");
  m.classList.remove("hidden");
  m.innerHTML = esc(text) + (action ? ` <button class="inst-act">${esc(action.label)}</button>` : "");
  if (action) m.querySelector(".inst-act").addEventListener("click", (ev) => { ev.stopPropagation(); action.run(); });
}
// 切到某软件并给一个干净会话：当前会话已有内容就新开一条，否则复用那条空会话
async function selectAppFresh(key) {
  const rec = await window.deskswift.getAppRecord(key);
  // 点击添加时可能还没在换肤，等待启动完成后需要再检查一次。
  if (state.running) return toast("正在换肤，等它完成或先点停止");
  state.active = key;
  hideSkillBar();
  const act = rec && (rec.sessions.find((s) => s.id === rec.activeSession) || rec.sessions[0]);
  if (act && act.messages && act.messages.length) await window.deskswift.newSession(key);
  renderApps(); renderBanner(); updateButtons();
  await loadAppSession();
  $("input").value = "";
  $("input").focus();
  toast(`已切到 ${cur().name}，直接说想要的风格吧`);
}
// 启动/探测成功后：等它出现在左栏 → 记下名字和 exe → 切过去开干净会话
async function finishAdd(r, name) {
  $("addModal").classList.add("hidden");
  const a = await waitForPort(r);
  if (!a) return;
  if (name) state.records[a.key] = await window.deskswift.patchApp(a.key, { name });
  state.apps = buildApps(runningApps());
  await selectAppFresh(a.key);
}
// 主进程先探测：没在跑→启动；带端口在跑→直接切；在跑但没端口→提示并给「关掉并重新启动」
async function launchInstalled(row, restart) {
  const a = installedApps.find((x) => x.exe === row.dataset.exe) || {};
  const btn = row.querySelector(".inst-go");
  if (btn.disabled) return;
  btn.disabled = true; btn.textContent = restart ? "重启中…" : "启动中…";
  row.querySelector(".inst-msg").classList.add("hidden");
  const slow = setTimeout(() => rowMsg(row, "正在等它开出调试端口…（最多约 15 秒）"), 3000);
  const r = (await (restart ? window.deskswift.restartAndLaunch(a.exe) : window.deskswift.launchSoftware(a.exe))) || {};
  clearTimeout(slow);
  btn.disabled = false; btn.textContent = "改皮肤";
  if (r.ok) return finishAdd(r, a.name);
  if (r.code === "RUNNING") {
    return rowMsg(row, `${a.name} 正在后台运行，但没开调试端口，注入不进去。`, {
      label: "关掉并重新启动",
      run: () => { if (confirm(`会关掉 ${a.name} 当前的窗口，未保存的内容可能丢失。继续？`)) launchInstalled(row, true); },
    });
  }
  rowMsg(row, failText(r));
}
$("addApp").addEventListener("click", () => openAddModal(false));
$("addReload").addEventListener("click", () => openAddModal(true));
$("addClose").addEventListener("click", () => $("addModal").classList.add("hidden"));
$("addModal").addEventListener("click", (e) => { if (e.target === $("addModal")) $("addModal").classList.add("hidden"); });
$("addSearch").addEventListener("input", (e) => renderInstalled(e.target.value));
$("addManual").addEventListener("click", async () => {
  let r = await window.deskswift.addSoftware();
  if (!r || r.canceled) return;
  if (!r.ok && r.code === "RUNNING" && confirm("这个软件正在后台运行，但没开调试端口，注入不进去。\n要关掉它当前的窗口、再带调试端口重新启动吗？未保存的内容可能丢失。")) {
    r = (await window.deskswift.restartAndLaunch(r.exe)) || {};
  }
  if (r.ok) return finishAdd(r);
  if (r.code !== "RUNNING") $("addHint").textContent = failText(r);
});

// init
icons();
(async () => {
  window.deskswift.version().then((v) => ($("aboutLine").textContent = `deskswift ${v}`));
  await loadSettings();
  maybeOnboard();
  await refreshRecords();
  await scanApps(true);
  if (!cur()) renderNoApp();
  loadInstalled(); // 后台预扫已装软件，打开「添加软件」时直接出结果
  setInterval(() => scanApps(), 3000); // 自动发现软件开关，软件重开自动套回皮肤（主进程已关后台节流）
})();
