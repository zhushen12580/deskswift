// 隔离的客户端回归测试：只使用临时存档，不扫描用户软件、不写开机启动、不调用真实模型。
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.versions.electron) {
  const electron = createRequire(new URL("./app/package.json", import.meta.url))("electron");
  const dir = mkdtempSync(path.join(tmpdir(), "ds-desktop-"));
  try {
    const r = spawnSync(electron, [fileURLToPath(import.meta.url), "--user-data-dir=" + dir, "--remote-debugging-port=0", "--hidden"],
      { stdio: "inherit", windowsHide: true, timeout: 30000 });
    if (r.error) throw r.error;
    process.exitCode = r.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { app, ipcMain, BrowserWindow } = await import("electron");
  const dir = app.getPath("userData");
  app.setPath("appData", dir);
  app.setLoginItemSettings = () => {};
  const programs = ["a", "b"].map((n) => path.join(dir, "fixtures", `probe-${n}.exe`));
  const handle = ipcMain.handle.bind(ipcMain);
  const stubs = {
    "engine:detect": () => ({ ok: true, engines: {} }),
    "app:listInstalled": () => ({ ok: true, apps: [] }),
    "app:shot": () => ({ ok: false }),
    "app:info": (_e, port) => ({ ok: true, exe: programs[port - 9222], name: port === 9222 ? "A" : "B" }),
  };
  ipcMain.handle = (channel, fn) => handle(channel, stubs[channel] || fn);
  // 两个测试程序同时启动。先占住启动流程，等两者都拿到端口才模拟 CDP 就绪。
  mkdirSync(path.join(dir, "fixtures"));
  writeFileSync(path.join(dir, "fixtures", "libcef.dll"), "");
  const ports = [];
  const spawn = childProcess.spawn;
  const execFile = childProcess.execFile;
  childProcess.execFile = (cmd, args, options, done) => {
    if (cmd === "netstat") return done(null, "");
    return execFile(cmd, args, options, done);
  };
  childProcess.spawn = (exe, args, options) => {
    if (exe === process.execPath) throw new Error("测试不应重新启动 Electron");
    if (!programs.includes(exe)) return spawn(exe, args, options);
    ports.push(Number(args[0].split("=")[1]));
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => child.emit("spawn"));
    return child;
  };
  syncBuiltinESMExports();
  const targets = new Map();
  const replies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === "http://model.test/messages") return Response.json(replies.shift()());
    const port = Number(new URL(url).port);
    if (targets.has(port)) return Response.json([targets.get(port)]);
    if (ports.length < 2 || !ports.includes(port)) throw new Error("未启动");
    return Response.json([]);
  };
  app.whenReady().then(async () => {
    const created = once(app, "browser-window-created");
    await import("./app/main.js");
    const [, win] = await created;
    const page = win.webContents;
    await once(page, "did-finish-load");
    const js = (source) => page.executeJavaScript(source);
    await js("scanApps(true)");

    if (process.platform === "win32") {
      // 本测试的 electron.exe 在运行，另一个目录里的同名路径没有运行。
      const other = path.join(dir, path.basename(process.execPath));
      const launch = (exe) => js(`window.deskswift.launchSoftware(${JSON.stringify(exe)}, 9235)`);
      assert.equal((await launch(process.execPath)).code, "RUNNING");
      assert.equal((await launch(other)).code, "NO_PORT", "不能把同名进程当成所选程序");
      const results = await Promise.all(programs.map(launch));
      assert.equal(new Set(ports).size, 2, "并发启动不能共用同一个首选端口");
      assert.ok(results.every((r) => r.code === "PORT_MISMATCH"), "只有 HTTP 应答、没有对应的进程时不能关联");
      await launch(programs[0]);
      assert.equal(ports[2], 9235, "关联失败后应释放首选端口");
    }
    // 两个真实窗口使用完全相同的 URL。仅将测试端口映射到这两个窗口。
    const debugPort = parseInt(readFileSync(path.join(dir, "DevToolsActivePort"), "utf8"), 10);
    const url = 'data:text/html,<div class="sample">sample</div>';
    const windows = [];
    for (const name of ["A", "B"]) {
      const w = new BrowserWindow({ show: false });
      await w.loadURL(url);
      await w.webContents.executeJavaScript(`document.title = "${name}"`);
      windows.push(w);
    }
    const list = await (await realFetch(`http://127.0.0.1:${debugPort}/json`)).json();
    const [a, b] = ["A", "B"].map((name) => list.find((t) => t.title === name));
    assert.equal(a.url, b.url);
    const color = (index) => windows[index].webContents.executeJavaScript('getComputedStyle(document.querySelector(".sample")).color');
    const original = await color(1);
    const css = ".sample { color: red !important; }";
    const legacy = { exe: programs[0].toUpperCase(), name: "A", autoReapply: true, lastCss: css, session: [{ role: "user", text: "A 的会话" }] };
    const skill = { id: "s1", name: "red", prompt: "blue", css: { [a.url]: css } };
    writeFileSync(path.join(app.getPath("userData"), "data.json"), JSON.stringify({ apps: { [a.url]: legacy }, skills: [skill] }));
    await js(`window.deskswift.appendSession(${JSON.stringify(a.url)}, {role:"assistant", text:"已处理"})`);
    await js("refreshRecords()");
    targets.set(9223, b);
    await js("scanApps(true)");
    assert.equal(await color(1), original, "相同 URL 的 B 不能继承 A 的皮肤");
    await js('document.querySelector(".chip:last-child").click()');
    assert.equal(await js('$("skillBar").classList.contains("hidden")'), true, "B 不能使用 A 的技能缓存");
    targets.set(9222, a);
    await js("scanApps(true)");
    assert.equal(await color(0), "rgb(255, 0, 0)", "A 继续复用旧版 URL 存档");
    assert.equal(await js('document.querySelectorAll(".appitem:not(.off)").length'), 2);
    const apps = await js("window.deskswift.getStore().then(s => s.apps)");
    assert.equal(apps[a.url].sessions[0].messages[0].text, "A 的会话");
    assert.deepEqual(Object.values(apps).find((r) => r.exe === programs[1]).sessions[0].messages, []);

    await js('window.deskswift.setSettings({ engine:"api", apiKey:"test", apiBase:"http://model.test" })');
    const record = () => js("window.deskswift.getAppRecord(cur().key)");
    const apply = async (value, disconnect) => {
      replies.push(() => {
        if (disconnect) targets.delete(9223);
        const input = { css: `.sample { color: ${value} !important; }` };
        return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "apply_css", input }] };
      }, () => ({ stop_reason: "end_turn", content: [{ type: "text", text: "已处理" }] }));
      await js(`$("input").value = "${value}"; send()`);
      assert.equal(replies.length, 0);
    };
    assert.equal((await record()).exe, programs[1]);
    await apply("blue", true);
    assert.equal((await record()).lastCss, undefined, "失败的注入不能写入新存档");
    assert.equal(await js('document.querySelectorAll(".save-skill").length'), 0);
    assert.doesNotMatch(await js('$("messages").textContent'), /样式已注入/);
    assert.match(await js('$("messages").textContent'), /失败/);
    targets.set(9223, b);
    await js("scanApps(true)");
    assert.equal(await color(1), original);
    await apply("green", false);
    assert.equal(await color(1), "rgb(0, 128, 0)");
    const good = await record();
    assert.equal(good.autoReapply, true);
    assert.match(good.lastCss, /green/);
    await apply("blue", true);
    assert.equal((await record()).lastCss, good.lastCss, "失败的替换不能覆盖上次成功的皮肤");
    assert.equal((await record()).lastPrompt, good.lastPrompt);
    assert.deepEqual(await js("window.deskswift.getStore().then(s => s.skills)"), [skill], "失败时不更新技能缓存");
    assert.equal(await js('document.querySelectorAll(".save-skill").length'), 1);
    targets.set(9223, b);
    await js("scanApps(true)");
    targets.set(9223, a);
    await apply("blue", false);
    assert.equal(await color(0), "rgb(255, 0, 0)", "端口已转给另一个窗口时不能注入旧请求的 CSS");
    assert.equal((await record()).lastCss, good.lastCss);
    await js('document.querySelector(".save-skill").click()');
    assert.equal(await js('document.querySelector(".skill-name-input").value'), "green", "不能用失败的提示词保存上次的皮肤");
    assert.equal(await js('document.querySelectorAll(".status").length'), 0, "已完成的请求不能再显示进行中");
    targets.delete(9223);
    // 模拟本机 CLI 发起一次真实的 MCP 调用，目标仍处于断开状态。
    const { adapters } = await import("./bridge/adapters/index.mjs");
    const { runLocal } = await import("./app/engine-local.mjs");
    let saved, result;
    adapters.test = {
      run({ mcpUrl, mcpToken }) {
        return { events: (async function* () {
          const params = { name: "apply_css", arguments: { css } };
          const response = await realFetch(mcpUrl, {
            method: "POST", headers: { Authorization: `Bearer ${mcpToken}` },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
          });
          result = (await response.json()).result;
          yield { type: "text", text: "已处理" };
        })() };
      },
    };
    const local = () => runLocal({ engine: "test", prompt: "red", port: 9223, target: b.id, workRoot: dir },
      { onApplyCss: (value) => { saved = value; } });
    await local();
    assert.equal(saved, undefined, "本机引擎也不能缓存失败的注入");
    assert.equal(result.isError, true);
    targets.set(9223, b);
    await local();
    assert.equal(saved, css);
    assert.equal(await color(1), "rgb(255, 0, 0)");
    console.log("desktop ok");
    app.exit(0);
  }).catch((e) => { console.error(e); app.exit(1); });
}
