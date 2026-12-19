// Antigravity CLI（agy 1.6.0）：通过 ACP stdio 为每轮会话传入独立的 MCP 服务。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { MCP_NAME } from "../lib/mcp-server.mjs";
import { classifyError, execText, resolveBin, streamCli } from "../lib/process.mjs";

const rpc = (msg) => JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n";

export const antigravity = {
  id: "antigravity",

  async detect() {
    const bin = await resolveBin("agy");
    if (!bin) return { installed: false };
    const version = (await execText(bin, ["--version"])).trim();
    const loggedIn = await execText(bin, ["login", "--status"]).then(() => true, () => false);
    return { installed: true, version, loggedIn };
  },

  run({ prompt, system, tools, mcpUrl, mcpToken, resume, workRoot }) {
    const cwd = join(workRoot, "antigravity");
    mkdirSync(cwd, { recursive: true });
    const server = {
      type: "http", name: MCP_NAME, url: mcpUrl,
      headers: [{ name: "Authorization", value: `Bearer ${mcpToken}` }],
    };
    let sessionId;
    let text = "";
    return streamCli({
      name: "agy", args: ["acp", "--include-default-customizations=false"], cwd,
      interactive: true,
      stdin: rpc({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }),
      mapEvent({ id, method, params, result, error }, input) {
        function fail(message) {
          input.end();
          return [{ type: "error", code: classifyError(message), message }];
        }
        // 服务端请求的 id 可以和客户端请求重复，先按 method 分流。
        if (method === "session/request_permission") {
          const call = params.toolCall;
          const args = call?.rawInput;
          const allowed = sessionId && params.sessionId === sessionId && call?.name === "call_mcp_tool"
            && args?.ServerName === MCP_NAME && tools.some((t) => t.name === args.ToolName);
          const option = params.options.find((o) => o.kind === (allowed ? "allow_once" : "reject_once"));
          const outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
          input.write(rpc({ id, result: { outcome } }));
        } else if (method === "session/update") {
          const u = params.update;
          if (sessionId && params.sessionId === sessionId && u.sessionUpdate === "agent_message_chunk"
              && u.content?.type === "text") text += u.content.text;
        } else if (method) {
          if (id != null) input.write(rpc({ id, error: { code: -32601, message: "Method not found" } }));
        } else if (error) {
          const detail = error.data?.details;
          return fail(typeof detail === "string" ? `${error.message}: ${detail}` : error.message);
        } else if (id === 1) {
          const params = { cwd, mcpServers: [server] };
          if (resume) params.sessionId = resume;
          input.write(rpc({ id: 2, method: resume ? "session/resume" : "session/new", params }));
        } else if (id === 2) {
          sessionId = result?.sessionId || resume;
          if (!sessionId) return fail("Antigravity CLI 未返回会话 ID。");
          const hint = `Use only the ${MCP_NAME} MCP tools. Never run commands or edit files.`;
          const content = `${system}\n${hint}\n\nUser request:\n${prompt}`;
          input.write(rpc({ id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: content }] } }));
          return [{ type: "session", id: sessionId }];
        } else if (id === 3) {
          if (result.stopReason !== "end_turn") return fail(`Antigravity CLI 提前结束：${result.stopReason}`);
          input.end();
          return [{ type: "text", text }, { type: "result", usage: result.usage }];
        }
        return [];
      },
    });
  },
};
