// 持久化（主进程）：userData/data.json。存风格技能库 + 每软件记录。
// 每软件记录（多会话）：{ name, exe, lastCss, lastPrompt, autoReapply, pinnedPort, activeSession,
//   sessions:[{id,title,messages:[{role,text,after?}],ccSession,ccEngine}] }
// 皮肤(lastCss/autoReapply)按软件算；会话只是不同对话线。appKey 由目标 url 派生，跨重启稳定。
// exe 记下来后软件没在运行也能列在左栏并一键启动。技能：{ id, name, prompt, css:{appKey: css} }。
import { app } from "electron";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const FILE = () => path.join(app.getPath("userData"), "data.json");

async function read() {
  try { return { skills: [], apps: {}, ...JSON.parse(await readFile(FILE(), "utf8")) }; }
  catch { return { skills: [], apps: {} }; }
}
async function write(data) {
  await mkdir(path.dirname(FILE()), { recursive: true });
  await writeFile(FILE(), JSON.stringify(data, null, 2));
}

// 写操作串行化，读改写防丢更新。
let chain = Promise.resolve();
function queue(fn) { const p = chain.then(fn, fn); chain = p.then(() => {}, () => {}); return p; }

const titleFrom = (msgs, fallback) => {
  const u = (msgs || []).find((m) => m.role === "user");
  return u ? u.text.replace(/[:：].*$/, "").trim().slice(0, 12) : fallback;
};

// 归一化到多会话结构（含旧单会话格式迁移）。
function normalize(rec) {
  if (rec && Array.isArray(rec.sessions)) return rec;
  const old = rec || {};
  return {
    lastCss: old.lastCss,
    autoReapply: old.autoReapply,
    sessions: [{ id: "s1", title: titleFrom(old.session, "会话 1"), messages: old.session || [], ccSession: old.ccSession || null, ccEngine: old.ccEngine || null }],
    activeSession: "s1",
  };
}
const activeOf = (rec) => rec.sessions.find((s) => s.id === rec.activeSession) || rec.sessions[0];

export async function getStore() { return read(); }
export async function getApp(appKey) {
  const rec = (await read()).apps[appKey];
  return rec ? normalize(rec) : null;
}
export async function getActiveSession(appKey) {
  const r = await getApp(appKey);
  return r ? activeOf(r) : null;
}

// ---- 风格技能 ----
export function saveSkill(skill) {
  return queue(async () => {
    const d = await read();
    const id = skill.id || Date.now().toString(36);
    d.skills = [...d.skills.filter((s) => s.id !== id), { ...skill, id }];
    await write(d);
    return d.skills;
  });
}
export function deleteSkill(id) {
  return queue(async () => {
    const d = await read();
    d.skills = d.skills.filter((s) => s.id !== id);
    await write(d);
    return d.skills;
  });
}

// ---- 软件记录 / 会话 ----
// app 级字段（lastCss / autoReapply / activeSession）合并
export function putApp(appKey, patch) {
  return queue(async () => {
    const d = await read();
    const rec = normalize(d.apps[appKey] || {});
    Object.assign(rec, patch);
    d.apps = { ...d.apps, [appKey]: rec };
    await write(d);
    return rec;
  });
}
export function deleteApp(appKey) {
  return queue(async () => {
    const d = await read();
    const { [appKey]: _gone, ...rest } = d.apps;
    d.apps = rest;
    await write(d);
    return true;
  });
}
// 向当前会话追加一条消息（首条 user 消息自动给默认命名的会话起名）
export function appendSession(appKey, msg, cap = 200) {
  return queue(async () => {
    const d = await read();
    const rec = normalize(d.apps[appKey] || {});
    const s = activeOf(rec);
    if (msg.role === "user" && s.messages.length === 0 && /^会话 \d+$/.test(s.title)) {
      s.title = msg.text.replace(/[:：].*$/, "").trim().slice(0, 12) || s.title;
    }
    s.messages = [...s.messages, msg].slice(-cap);
    d.apps = { ...d.apps, [appKey]: rec };
    await write(d);
    return rec;
  });
}
// 新开一条会话并切为当前
export function newSession(appKey) {
  return queue(async () => {
    const d = await read();
    const rec = normalize(d.apps[appKey] || {});
    const id = "s" + Date.now().toString(36);
    rec.sessions = [...rec.sessions, { id, title: "会话 " + (rec.sessions.length + 1), messages: [], ccSession: null, ccEngine: null }];
    rec.activeSession = id;
    d.apps = { ...d.apps, [appKey]: rec };
    await write(d);
    return rec;
  });
}
export function setActiveSession(appKey, id) {
  return queue(async () => {
    const d = await read();
    const rec = normalize(d.apps[appKey] || {});
    if (rec.sessions.some((s) => s.id === id)) rec.activeSession = id;
    d.apps = { ...d.apps, [appKey]: rec };
    await write(d);
    return rec;
  });
}
export function renameSession(appKey, id, title) {
  return queue(async () => {
    const d = await read();
    const rec = normalize(d.apps[appKey] || {});
    const s = rec.sessions.find((x) => x.id === id);
    if (s && title && title.trim()) s.title = title.trim().slice(0, 40);
    d.apps = { ...d.apps, [appKey]: rec };
    await write(d);
    return rec;
  });
}
export function deleteSession(appKey, id) {
  return queue(async () => {
    const d = await read();
    const rec = normalize(d.apps[appKey] || {});
    if (rec.sessions.length <= 1) return rec; // 至少留一条
    rec.sessions = rec.sessions.filter((s) => s.id !== id);
    if (!rec.sessions.some((s) => s.id === rec.activeSession)) rec.activeSession = rec.sessions[0].id;
    d.apps = { ...d.apps, [appKey]: rec };
    await write(d);
    return rec;
  });
}
// 记当前会话的本机引擎续接 id
export function setCcSession(appKey, ccSession, ccEngine) {
  return queue(async () => {
    const d = await read();
    const rec = normalize(d.apps[appKey] || {});
    const s = activeOf(rec);
    s.ccSession = ccSession; s.ccEngine = ccEngine;
    d.apps = { ...d.apps, [appKey]: rec };
    await write(d);
    return rec;
  });
}
