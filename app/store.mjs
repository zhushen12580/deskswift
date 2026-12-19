// 持久化（主进程）：userData/data.json。存风格技能库 + 每软件记录。
// 每软件记录（多会话）：{ name, exe, lastCss, lastPrompt, autoReapply, pinnedPort, activeSession,
//   sessions:[{id,title,messages:[{role,text,after?}],ccSession,ccEngine}] }
// 皮肤按软件存储。新 appKey 来自 exe 完整路径，旧 URL 键仅由同一路径的软件复用。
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

// 外部读写按调用顺序执行，避免切换会话时读到旧数据或尚未写完的文件。
let chain = Promise.resolve();
function queue(fn) { const p = chain.then(fn, fn); chain = p.then(() => {}, () => {}); return p; }

const titleFrom = (msgs, fallback) => {
  const u = (msgs || []).find((m) => m.role === "user");
  return u ? u.text.replace(/[:：].*$/, "").trim().slice(0, 12) : fallback;
};

// 归一化到多会话结构（含旧单会话格式迁移）。
function normalize(rec) {
  if (rec && Array.isArray(rec.sessions)) return rec;
  const { session, ccSession, ccEngine, ...fields } = rec || {};
  return {
    ...fields,
    sessions: [{ id: "s1", title: titleFrom(session, "会话 1"), messages: session || [], ccSession: ccSession || null, ccEngine: ccEngine || null }],
    activeSession: "s1",
  };
}
// 已指定会话的请求不能落到另一个会话，即使原会话已被删除。
const sessionOf = (rec, id) => rec.sessions.find((s) => s.id === (id || rec.activeSession)) || (id ? null : rec.sessions[0]);

export function getStore() { return queue(read); }
export async function getApp(appKey) {
  const rec = (await getStore()).apps[appKey];
  return rec ? normalize(rec) : null;
}
export async function getActiveSession(appKey, sessionId) {
  const r = await getApp(appKey);
  return r ? sessionOf(r, sessionId) : null;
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
// 向请求发起时的会话追加消息；sessionId 只用于定位，不写入消息。
export function appendSession(appKey, { sessionId, ...msg }, cap = 200) {
  return queue(async () => {
    const d = await read();
    const rec = normalize(d.apps[appKey] || {});
    const s = sessionOf(rec, sessionId);
    if (!s) return rec;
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
// 记请求所属会话的本机引擎续接 id
export function setCcSession(appKey, ccSession, ccEngine, sessionId) {
  return queue(async () => {
    const d = await read();
    const rec = normalize(d.apps[appKey] || {});
    const s = sessionOf(rec, sessionId);
    if (!s) return rec;
    s.ccSession = ccSession; s.ccEngine = ccEngine;
    d.apps = { ...d.apps, [appKey]: rec };
    await write(d);
    return rec;
  });
}
