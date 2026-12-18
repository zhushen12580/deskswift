// deskswift 本机引擎（C6）：复用 StyleSwift bridge。
// 起一个本地 MCP server 把桌面工具暴露给本机 `claude -p` / `codex exec`；
// CC/Codex 自己跑 agent loop，工具调用经 onToolCall 直接打到 deskswift.mjs 的 CDP（同进程，无需中继）。
// 不依赖 electron：workRoot 由调用方传入 → 可在纯 Node 里真机验证（免 Key、免 Electron）。
import { mkdirSync } from "node:fs";
import { createMcpServer } from "../bridge/lib/mcp-server.mjs";
import { adapters } from "../bridge/adapters/index.mjs";
import { TOOLS, SYSTEM, execTool } from "./agent.mjs";

// 探测本机两种引擎是否已安装 / 登录。返回 { "claude-code": {...}, codex: {...} }
export async function detectEngines() {
  const out = {};
  for (const [id, a] of Object.entries(adapters)) {
    out[id] = await a.detect().catch((e) => ({ installed: false, error: e.message }));
  }
  return out;
}

function errMsg(ev) {
  if (ev.code === "LOCAL_CLI_MISSING") return "没找到本机命令：确认已安装 Claude Code / Codex 且在 PATH 中。";
  if (ev.code === "LOCAL_NOT_LOGGED_IN") return "本机引擎未登录：先在终端登录（claude 或 codex login）。";
  if (ev.code === "LOCAL_QUOTA") return "本机引擎用量已达上限，稍后再试。";
  return ev.message || "本机引擎出错";
}

// 跑一轮本机引擎。cb: onText/onTool/onToolResult/onSession/onApplyCss。返回 { text, sessionId }。
export async function runLocal({ engine, prompt, port = 9222, target = null, resume = null, workRoot }, cb = {}, signal) {
  const adapter = adapters[engine];
  if (!adapter) throw new Error(`未知引擎 ${engine}`);
  mkdirSync(workRoot, { recursive: true });

  const mcp = createMcpServer({
    onToolCall: async (name, args) => {
      if (name === "apply_css" && args?.css) cb.onApplyCss?.(args.css);
      try {
        const out = await execTool(name, args, port, target);
        if (out.image) return [{ type: "image", mimeType: "image/png", data: out.image }];
        return [{ type: "text", text: String(out.text) }];
      } catch (e) {
        return [{ type: "text", text: `Error: ${e.message}` }];
      }
    },
  });
  mcp.setTools(TOOLS);
  const mcpUrl = await mcp.start();

  const run = adapter.run({ prompt, system: SYSTEM, mcpUrl, mcpToken: mcp.token, resume, workRoot });
  const onAbort = () => run.kill();
  signal?.addEventListener?.("abort", onAbort, { once: true });

  const names = new Map(); // tool_use id → name（tool_result 事件只带 id）
  let finalText = "";
  let err = null;
  let sessionId = resume;
  try {
    for await (const ev of run.events) {
      switch (ev.type) {
        case "session": sessionId = ev.id; cb.onSession?.(ev.id); break;
        case "text": if (ev.text) { finalText = ev.text; cb.onText?.(ev.text); } break;
        case "tool_use": names.set(ev.id, ev.name); cb.onTool?.(ev.name, ev.input); break;
        case "tool_result": cb.onToolResult?.(ev.id, names.get(ev.id), { text: ev.text, image: ev.text === "[image]" }); break;
        case "error": err = ev; break;
      }
    }
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
    mcp.close();
  }
  if (err) throw new Error(errMsg(err));
  return { text: finalText, sessionId };
}
