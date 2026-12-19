// deskswift 本机引擎（C6）：复用 StyleSwift bridge。
// 本机 CLI 自己跑 agent loop，通过本地 MCP server 调用 deskswift.mjs 的 CDP 工具。
// 不依赖 electron：workRoot 由调用方传入 → 可在纯 Node 里真机验证（免 Key、免 Electron）。
import { mkdirSync } from "node:fs";
import { createMcpServer } from "../bridge/lib/mcp-server.mjs";
import { adapters } from "../bridge/adapters/index.mjs";
import { TOOLS, SYSTEM, runTool } from "./agent.mjs";

// 探测本机引擎是否已安装 / 登录。
export async function detectEngines() {
  const out = {};
  for (const [id, a] of Object.entries(adapters)) {
    out[id] = await a.detect().catch((e) => ({ installed: false, error: e.message }));
  }
  return out;
}

function errMsg(ev, engine) {
  if (engine === "antigravity") {
    if (ev.code === "LOCAL_CLI_MISSING") return "没找到 Antigravity CLI，请确认已安装且 agy 在 PATH 中。";
    if (ev.code === "LOCAL_NOT_LOGGED_IN") return "Antigravity CLI 未登录，请先在终端运行 agy login。";
  }
  if (ev.code === "LOCAL_CLI_MISSING") return "没找到本机命令：确认已安装 Claude Code / Codex 且在 PATH 中。";
  if (ev.code === "LOCAL_NOT_LOGGED_IN") return "本机引擎未登录：先在终端登录（claude 或 codex login）。";
  if (ev.code === "LOCAL_QUOTA") return "本机引擎用量已达上限，稍后再试。";
  return ev.message || "本机引擎出错";
}

// 跑一轮本机引擎。cb: onText/onTool/onToolResult/onSession/onApplyCss/onClearStyles。返回 { text, sessionId }。
export async function runLocal({ engine, prompt, port = 9222, target = null, resume = null, workRoot }, cb = {}, signal) {
  signal?.throwIfAborted();
  const adapter = adapters[engine];
  if (!adapter) throw new Error(`未知引擎 ${engine}`);
  mkdirSync(workRoot, { recursive: true });

  const mcp = createMcpServer({
    // 用实际执行结果通知界面，避免 CLI 转述的工具事件重复或误报成功。
    onToolCall: async (name, input, id) => {
      signal?.throwIfAborted();
      const out = await runTool({ id, name, input }, port, target, cb);
      const item = out.image ? { type: "image", mimeType: "image/png", data: out.image } : { type: "text", text: String(out.text) };
      return { content: [item], isError: !!out.error };
    },
  });
  mcp.setTools(TOOLS);
  let run;
  const onAbort = () => run.kill();

  let finalText = "";
  let err = null;
  let sessionId = resume;
  try {
    const mcpUrl = await mcp.start();
    signal?.throwIfAborted();
    run = adapter.run({ prompt, system: SYSTEM, tools: TOOLS, mcpUrl, mcpToken: mcp.token, resume, workRoot });
    signal?.addEventListener("abort", onAbort, { once: true });
    for await (const ev of run.events) {
      switch (ev.type) {
        case "session": sessionId = ev.id; cb.onSession?.(ev.id); break;
        case "text": if (ev.text) { finalText = ev.text; cb.onText?.(ev.text); } break;
        case "error": err = ev; break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    mcp.close();
  }
  signal?.throwIfAborted();
  if (err) throw new Error(errMsg(err, engine));
  return { text: finalText, sessionId };
}
