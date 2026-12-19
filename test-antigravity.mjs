// 用临时 agy 进程走完整的 ACP 管道，不使用本机账号。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { runLocal } from "./app/engine-local.mjs";
import { adapters } from "./bridge/adapters/index.mjs";

if (process.argv[2] === "fake-agy") {
  if (process.argv[3] === "--version") console.log("1.6.0");
  else if (process.argv[3] === "login") assert.equal(process.argv[4], "--status");
  else {
    assert.deepEqual(process.argv.slice(3), ["acp", "--include-default-customizations=false"]);
    const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await lines.next()).value);
    const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
    assert.equal((await read()).method, "initialize");
    send({ id: 1, result: { protocolVersion: 1 } });
    const { method, params } = await read();
    assert.equal(method, params.sessionId ? "session/resume" : "session/new");
    const [server] = params.mcpServers;
    const res = await fetch(server.url, {
      method: "POST", headers: { Authorization: server.headers[0].value },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.ok((await res.json()).result.tools.some((t) => t.name === "apply_css"));
    const sessionId = params.sessionId || "session-1";
    send({ id: 2, result: { sessionId } });
    const turn = await read();
    assert.equal(turn.method, "session/prompt");
    assert.equal(turn.params.sessionId, sessionId);
    const prompt = turn.params.prompt[0].text;
    if (prompt.endsWith("exit")) process.exit(0);
    if (prompt.endsWith("stop")) await read();
    else if (prompt.endsWith("auth")) send({ id: 3, error: { message: "Authentication required" } });
    else {
      assert.ok(prompt.endsWith("换肤"));
      const options = ["allow_once", "reject_once"].map((kind) => ({ kind, optionId: kind }));
      for (const [ServerName, ToolName, expected] of [
        ["deskswift", "apply_css", "allow_once"], ["other", "apply_css", "reject_once"], ["deskswift", "shell", "reject_once"],
      ]) {
        const toolCall = { name: "call_mcp_tool", rawInput: { ServerName, ToolName } };
        send({ id: 1, method: "session/request_permission", params: { sessionId, toolCall, options } });
        assert.equal((await read()).result.outcome.optionId, expected);
      }
      for (const text of ["已", "完成"]) {
        const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
        send({ method: "session/update", params: { sessionId, update } });
      }
      send({ id: 3, result: { stopReason: "end_turn" } });
    }
  }
} else {
  const workRoot = mkdtempSync(join(tmpdir(), "ds-agy-"));
  const win = process.platform === "win32";
  const cmd = `"${process.execPath}" "${process.argv[1]}" fake-agy`;
  try {
    writeFileSync(join(workRoot, win ? "agy.cmd" : "agy"), win ? `@${cmd} %*\r\n` : `#!/bin/sh\nexec ${cmd} "$@"\n`, { mode: 0o700 });
    process.env.PATH = win ? `${workRoot};${process.env.SystemRoot}\\System32` : `${workRoot}:/usr/bin:/bin`;
    assert.deepEqual(await adapters.antigravity.detect(), { installed: true, version: "1.6.0", loggedIn: true });
    const run = (prompt, resume) => runLocal({ engine: "antigravity", workRoot, prompt, resume }, {}, AbortSignal.timeout(5000));
    assert.deepEqual(await run("换肤"), { sessionId: "session-1", text: "已完成" });
    assert.equal((await run("换肤", "previous")).sessionId, "previous");
    await assert.rejects(run("auth"), /agy login/);
    await assert.rejects(run("exit"), /回复完成前退出/);
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
    await assert.rejects(runLocal({ engine: "antigravity", workRoot, prompt: "stop" },
      { onSession: () => stop.abort() }, signal), { name: "AbortError" });
    console.log("antigravity ok");
  } finally {
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}
