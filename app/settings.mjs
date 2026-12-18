// 设置存储（主进程）：userData/settings.json。
import { app } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const FILE = () => path.join(app.getPath("userData"), "settings.json");
// engine: "api"(自带 API Key) | "claude-code" | "codex"（后两者免 Key，用本机 CLI）
// autoStart: 开机自启并常驻托盘（否则没人在场给软件重应用皮肤）
const DEFAULTS = { engine: "api", apiBase: "https://api.anthropic.com/v1", model: "claude-sonnet-5-5", apiKey: "", autoStart: false };

export async function getSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(await readFile(FILE(), "utf8")) }; }
  catch { return { ...DEFAULTS }; }
}

export async function setSettings(patch) {
  const s = { ...(await getSettings()), ...patch };
  await writeFile(FILE(), JSON.stringify(s, null, 2));
  return s;
}
