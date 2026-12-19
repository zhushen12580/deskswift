// 设置存储（主进程）：userData/settings.json。
import { app } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const FILE = () => path.join(app.getPath("userData"), "settings.json");
// engine: "api"(自带 API Key) | "claude-code" | "codex"（后两者免 Key，用本机 CLI）
// autoStart: 开机自启并常驻托盘（否则没人在场给软件重应用皮肤）
const DEFAULTS = { engine: "api", apiBase: "https://api.anthropic.com/v1", model: "claude-sonnet-5-5", apiKey: "", autoStart: false };

async function readSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(await readFile(FILE(), "utf8")) }; }
  catch { return { ...DEFAULTS }; }
}

// 连续修改多个字段时，下一次读改写必须等上一次落盘。
let pending = Promise.resolve();
export function getSettings() { return pending.then(readSettings); }

export function setSettings(patch) {
  const update = pending.then(async () => {
    const s = { ...(await readSettings()), ...patch };
    await writeFile(FILE(), JSON.stringify(s, null, 2));
    return s;
  });
  pending = update.catch(() => {});
  return update;
}
