// 隔离的客户端回归测试：只使用临时存档，不扫描用户软件、不写开机启动、不调用真实模型。
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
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
  const { app, ipcMain, BrowserWindow, shell } = await import("electron");
  const dir = app.getPath("userData");
  app.setPath("appData", dir);
  app.setLoginItemSettings = () => {};
  const programs = ["a", "b"].map((n) => path.join(dir, "fixtures", `probe-${n}.exe`));
  const handle = ipcMain.handle.bind(ipcMain);
  const shots = [];
  const stubs = {
    "engine:detect": () => ({ ok: true, engines: { antigravity: { installed: true, loggedIn: true } } }),
    "app:listInstalled": () => ({ ok: true, apps: [] }),
    "app:shot": ({ sender }) => { shots.shift()?.(sender); return { ok: false }; },
    "app:info": (_e, port) => ({ ok: true, exe: programs[port - 9222], name: port === 9222 ? "A" : "B" }),
  };
  ipcMain.handle = (channel, fn) => handle(channel, stubs[channel] || fn);
  // 两个测试程序同时启动。先占住启动流程，等两者都拿到端口才模拟 CDP 就绪。
  mkdirSync(path.join(dir, "fixtures"));
  writeFileSync(path.join(dir, "fixtures", "libcef.dll"), "");
  for (const exe of programs) writeFileSync(exe, "");
  let spawnError = false;
  let shortcutError = false;
  const ports = [];
  const spawn = childProcess.spawn;
  const execFile = childProcess.execFile;
  childProcess.execFile = (cmd, args, options, done) => {
    if (cmd === "netstat") return done(null, "");
    return execFile(cmd, args, options, done);
  };
  childProcess.spawn = (exe, args, options) => {
    if (exe === process.execPath) throw new Error("测试不应重新启动 Electron");
    if (exe === "powershell.exe" && args.at(-1).includes("WScript.Shell")) {
      // 只允许在临时目录里读写测试快捷方式。
      const script = args.at(-1).replace(/^\$dirs = .*$/m, "$dirs = @($env:DS_TEST_DIR)");
      assert.notEqual(script, args.at(-1));
      args[args.length - 1] = shortcutError ? "exit 1" : script;
      options.env = { ...process.env, DS_TEST_DIR: path.join(dir, "fixtures") };
    }
    if (!programs.includes(exe)) return spawn(exe, args, options);
    ports.push(Number(args[0].split("=")[1]));
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => spawnError ? child.emit("error", new Error("EACCES")) : child.emit("spawn"));
    return child;
  };
  syncBuiltinESMExports();
  const targets = new Map();
  const replies = [];
  const realFetch = globalThis.fetch;
  // 13：模拟接受了连接、却一直不返回端口列表的程序。
  const slow = createServer(() => {});
  globalThis.fetch = async (url, options) => {
    if (url === "http://model.test/messages") return Response.json(await replies.shift()());
    const port = Number(new URL(url).port);
    if (port === 9240 && slow.listening) return realFetch(`http://127.0.0.1:${slow.address().port}/json`, options);
    if (targets.has(port)) return Response.json([targets.get(port)].flat());
    if (ports.length < 2 || !ports.includes(port)) throw new Error("未启动");
    return Response.json([]);
  };
  app.whenReady().then(async () => {
    slow.listen(0, "127.0.0.1");
    await once(slow, "listening");
    const scanning = once(slow, "request");
    const created = once(app, "browser-window-created");
    await import("./app/main.js");
    const [, win] = await created;
    const page = win.webContents;
    await once(page, "did-finish-load");
    const js = (source) => page.executeJavaScript(source);
    const waitFor = (condition) => js(`(async () => {
      for (let i = 0; i < 150; i++) { if (${condition}) return; await sleep(20); }
      throw new Error("等待超时 " + ${JSON.stringify(condition)});
    })()`);
    await scanning;
    assert.equal(await js('!$("onboard").classList.contains("hidden")'), true, "首次引导不等端口响应");
    await waitFor('$("onboardEngines").querySelector(".sel")?.dataset.engine === "antigravity"');
    assert.equal(await js('$("onboardStart").disabled'), false, "本机 Antigravity 无需 API Key");
    await js('$("onboardStart").click()');
    await waitFor('$("onboard").classList.contains("hidden")');
    assert.equal(await js('window.deskswift.getSettings().then(s => s.engine)'), "antigravity");
    assert.match(await js('openSettings(); $("engineOpts").querySelector(".sel").textContent'), /Antigravity CLI.*已登录/);
    await js('$("engineOpts").querySelector("[data-engine=api]").click()');
    await waitFor('!$("keyfields").classList.contains("hidden")');
    await js('$("settingsClose").click()');
    assert.equal(await js("Promise.race([scanApps(true).then(() => true), sleep(2500).then(() => false)])"), true, "慢端口不能卡住整轮扫描");
    slow.close();
    slow.closeAllConnections();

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
      spawnError = true;
      assert.match((await launch(programs[0])).error, /EACCES/, "异步启动错误应返回给客户端");
    }
    // 两个程序使用完全相同的 URL，另开窗口模拟新增、重建和重启。
    const debugPort = parseInt(readFileSync(path.join(dir, "DevToolsActivePort"), "utf8"), 10);
    const url = 'data:text/html,<div class="sample">sample</div>';
    const windows = [];
    const names = ["A", "B", "副窗", "异址", "重建", "重启"];
    for (const name of names) {
      const w = new BrowserWindow({ show: false });
      await w.loadURL(name === "异址" ? url + "?other" : url);
      await w.webContents.executeJavaScript(`document.title = "${name}"`);
      windows.push(w);
    }
    const list = await (await realFetch(`http://127.0.0.1:${debugPort}/json`)).json();
    const [a, b, extra, otherUrl, rebuilt, restarted] = names.map((name) => list.find((t) => t.title === name));
    assert.equal(a.url, b.url);
    const color = (index) => windows[index].webContents.executeJavaScript('getComputedStyle(document.querySelector(".sample")).color');
    const original = await color(1);
    const css = ".sample { color: red !important; }";
    const legacy = { exe: programs[0].toUpperCase(), name: "A", autoReapply: true, lastCss: css, session: [{ role: "user", text: "A 的会话" }] };
    const skill = { id: "s1", name: "red", prompt: "blue", css: { [a.url]: css } };
    writeFileSync(path.join(app.getPath("userData"), "data.json"), JSON.stringify({ apps: { [a.url]: legacy }, skills: [skill] }));
    await js(`window.deskswift.appendSession(${JSON.stringify(a.url)}, {role:"assistant", text:"已处理"})`);
    await js("refreshRecords()");
    // 后续扫描中慢端口只回了一部分响应体，另一个程序仍应正常出现。
    slow.on("request", (_req, res) => res.write("["));
    slow.listen(0, "127.0.0.1");
    await once(slow, "listening");
    targets.set(9223, b);
    assert.equal(await js("Promise.race([scanApps(true).then(() => cur()?.name), sleep(2500).then(() => null)])"), "B");
    slow.close();
    slow.closeAllConnections();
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

    // 07：主窗没变但新增副窗、异址窗口排在前面、全部窗口同时重建。
    targets.set(9222, [a, extra]);
    await js("scanApps()");
    assert.equal(await color(2), "rgb(255, 0, 0)", "新增同 URL 副窗也应套用");
    targets.set(9222, [otherUrl, a, extra]);
    await js("scanApps()");
    assert.equal(await color(3), "rgb(255, 0, 0)");
    assert.equal(await js('document.querySelectorAll(".appitem").length'), 2, "异址副窗不产生重复应用");
    targets.set(9222, rebuilt);
    await js("scanApps()");
    assert.equal(await color(4), "rgb(255, 0, 0)", "同一端口的窗口全部重建也应套用");
    targets.set(9222, a);
    await js("scanApps()");

    // 12：同一轮事件中连续修改两个设置，重新读取时不能丢字段。
    for (let i = 0; i < 12; i++) {
      await js(`Promise.all([window.deskswift.setSettings({ model:"m${i}" }), window.deskswift.setSettings({ apiBase:"http://model.test/${i}" })])`);
      const settings = await js("window.deskswift.getSettings()");
      assert.equal(settings.model, "m" + i);
      assert.equal(settings.apiBase, "http://model.test/" + i);
    }
    await js(`openSettings();
      $("model").value = "final"; $("model").dispatchEvent(new Event("change"));
      $("apiBase").value = "http://model.test"; $("apiBase").dispatchEvent(new Event("change"));
      $("settingsClose").click();`);
    await js("window.deskswift.getSettings()");
    assert.deepEqual(await js('openSettings(); [$("model").value, $("apiBase").value]'), ["final", "http://model.test"]);
    await js('$("settingsClose").click()');
    await js('window.deskswift.setSettings({ engine:"api", apiKey:"test" })');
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
    // 18：新会话首次换肤和直接套用技能时，左栏应立即显示各自的名称。
    const skinLabel = () => js('document.querySelector(".appitem.sel .sub").textContent');
    await js("newChatSession()");
    await apply("green", false);
    assert.equal(await color(1), "rgb(0, 128, 0)");
    const good = await record();
    assert.equal(good.autoReapply, true);
    assert.match(good.lastCss, /green/);
    assert.equal(good.skinName, "green");
    assert.equal(await skinLabel(), "已生效 · green", "首次换肤后不应显示占位名");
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
    // 05：再生成一套皮肤后，第一条消息仍应保存本轮的提示词和 CSS。
    targets.set(9223, b);
    await js("scanApps(true)");
    await apply("purple", false);
    assert.equal(await color(1), "rgb(128, 0, 128)");
    assert.equal(await skinLabel(), "已生效 · green", "同一会话的微调不应覆盖会话标题");
    await js('document.querySelector(".save-skill").click()');
    assert.equal(await js('document.querySelector(".skill-name-input").value'), "green", "不能用后续提示词保存之前的皮肤");
    await js('document.querySelector(".skill-name-input").value = "旧绿"; document.querySelector(".save-skill").click()');
    await waitFor('$("skillChips").textContent.includes("旧绿")');
    const stored = await js("window.deskswift.getStore().then(s => s.skills.at(-1))");
    assert.equal(stored.prompt, "green");
    assert.equal(stored.css[await js("cur().key")], good.lastCss);
    await js('document.querySelector(".chip:last-child").click(); $("skillApply").click()');
    await waitFor('$("toasts")?.textContent.includes("已套用「旧绿」")');
    assert.equal(await color(1), "rgb(0, 128, 0)");
    assert.equal(await skinLabel(), "已生效 · 旧绿", "直接套用后应显示技能名");

    // 16：在换肤后的截图阶段送达文本，稳定模拟最终结果先于进度事件到达。
    for (let i = 1; i <= 5; i++) {
      shots.push(null, (sender) => sender.send("agent:text", "迟到的回复 " + i));
      await apply("green");
      assert.equal(await js('$("stop").classList.contains("hidden")'), true);
      assert.equal(await js('document.querySelectorAll(".status").length'), 0, "迟到的事件不能重新挂上进度条");
    }
    assert.match(await js('$("messages").textContent'), /迟到的回复 5/);

    // 18：注入已成功，即使模型最后一条回复失败，左栏也应与实际皮肤一致。
    await js("newChatSession()");
    replies.push(() => ({ stop_reason: "tool_use", content: [
      { type: "tool_use", id: "last", name: "apply_css", input: { css: good.lastCss } },
    ] }), () => { throw new Error("回复中断"); });
    await js('$("input").value = "草绿色"; send()');
    assert.match(await js('$("messages").textContent'), /回复中断/);
    assert.equal((await record()).skinName, "草绿色");
    assert.equal(await skinLabel(), "已生效 · 草绿色");

    // 06：请求发出后，「添加软件」才返回启动结果，不能把回答送到空白会话。
    const sessionId = (await record()).activeSession;
    const answer = { stop_reason: "end_turn", content: [{ type: "text", text: "原会话的回答" }] };
    replies.push(async () => {
      await js(`finishAdd({ port:9223, exe:${JSON.stringify(programs[1])} }, "B")`);
      return answer;
    });
    await js('$("input").value = "原会话的问题"; send()');
    assert.equal((await record()).activeSession, sessionId, "生成期间不能从添加入口新开会话");
    assert.match(await js('$("messages").textContent'), /原会话的回答/);
    // 即使存储层已切换到另一会话，迟到的回复仍属于发起请求的那一条。
    let nextSession, loadedSession;
    replies.push(async () => {
      [nextSession, loadedSession] = await js(`Promise.all([
        window.deskswift.newSession(cur().key), window.deskswift.getAppRecord(cur().key)
      ])`);
      return answer;
    });
    await js('$("input").value = "第二个问题"; send()');
    assert.equal(loadedSession?.activeSession, nextSession.activeSession, "紧跟新建操作的读取不能加载旧会话");
    const { sessions } = await record();
    assert.deepEqual(sessions.find((s) => s.id === sessionId).messages.slice(-2).map((m) => m.text), ["第二个问题", "原会话的回答"]);
    assert.deepEqual(sessions.at(-1).messages, []);
    await js("loadAppSession()");

    // 11：B 对比原样时切到 A，再切回 B，应只点一次就能恢复绿色。
    const switchTo = async (name) => {
      await js(`[...document.querySelectorAll(".appitem .nm")].find(el => el.textContent === "${name}").click()`);
      await js("loadAppSession()");
    };
    await js('$("btnCompare").click()');
    await waitFor('$("btnCompare").classList.contains("on")');
    assert.equal(await color(1), original);
    await switchTo("A");
    assert.equal(await js('$("btnCompare").classList.contains("on")'), false);
    assert.equal(await color(0), "rgb(255, 0, 0)");
    await switchTo("B");
    assert.equal(await js('$("btnCompare").classList.contains("on")'), true, "切回来仍处于对比状态");
    assert.match(await js('document.querySelector(".appitem.sel .sub").textContent'), /对比/);
    await js('$("btnCompare").click()');
    await waitFor('!$("btnCompare").classList.contains("on")');
    assert.equal(await color(1), "rgb(0, 128, 0)");
    assert.equal((await record()).autoReapply, true);
    // 08：对话明确清除和临时对比不同，重开软件也不能再套回。
    const clear = { type: "tool_use", id: "clear", name: "clear_styles", input: {} };
    replies.push(() => ({ stop_reason: "tool_use", content: [clear] }), () => answer);
    await js('$("input").value = "清除皮肤"; send()');
    assert.equal(await color(1), original);
    assert.equal((await record()).autoReapply, false, "对话还原也要停止自动套用");
    assert.equal(await js('$("btnRestore").disabled'), true);
    assert.doesNotMatch(await js('document.querySelector(".appitem.sel .sub").textContent'), /已生效/);
    targets.delete(9223);
    await js("scanApps(true)");
    targets.set(9223, b);
    await js("scanApps(true)");
    assert.equal(await color(1), original, "重开后保持原样");

    // 17：同一软件退出时，只有仍允许自动套用才应显示恢复皮肤的提示。
    await apply("green");
    targets.delete(9223);
    await js("scanApps(true)");
    assert.match(await js('$("banner").textContent'), /启动后会自动套回上次皮肤/);
    targets.set(9223, b);
    await js("scanApps(true)");
    await js('window.confirm = () => true; $("btnRestore").click()');
    await waitFor('$("btnRestore").disabled');
    assert.equal(await color(1), original);
    assert.equal((await record()).autoReapply, false);
    targets.delete(9223);
    await js("scanApps(true)");
    assert.equal(await js('$("banner").classList.contains("hidden")'), false);
    assert.doesNotMatch(await js('$("banner").textContent'), /自动套回/, "还原成功后不再承诺自动套回");
    targets.set(9223, b);
    await js("scanApps(true)");
    assert.equal(await color(1), original);

    // 09：还原时程序刚好退出。不能谎报即时清除成功，但下次也不应再自动套用。
    await apply("green");
    targets.delete(9223);
    await js('$("btnRestore").click()');
    await waitFor('$("toasts")?.textContent.includes("还原失败")');
    assert.equal((await record()).autoReapply, false, "关闭自动套用不依赖目标仍在运行");
    assert.match(await js('$("toasts").textContent'), /已停止自动套用/);
    assert.equal(await color(1), "rgb(0, 128, 0)", "断开时没有改动目标");
    await js("scanApps(true)");
    assert.doesNotMatch(await js('$("banner").textContent'), /自动套回/);
    targets.set(9223, restarted);
    await js("scanApps(true)");
    assert.equal(await color(5), original, "还原时退出的程序下次启动也要保持原样");
    targets.delete(9223);
    await js("scanApps(true)");
    if (process.platform === "win32") {
      // 10：退出后移除应用，快捷方式应复原。取消固定失败时不能丢掉记录。
      const link = path.join(dir, "fixtures", "B.lnk");
      assert.ok(shell.writeShortcutLink(link, { target: programs[1], args: "--keep" }));
      await js('$("btnPin").click()');
      await waitFor('$("btnPin").classList.contains("on")');
      assert.match(shell.readShortcutLink(link).args, /--remote-debugging-port=/);
      const custom = path.join(dir, "fixtures", "自定义.lnk");
      const ownArgs = "--remote-debugging-port=9888 --keep";
      assert.ok(shell.writeShortcutLink(custom, { target: programs[1], args: ownArgs }));
      const key = await js("cur().key");
      const remove = () => js(`removeAppUI(${JSON.stringify(key)})`);
      shortcutError = true;
      await remove();
      assert.ok((await js(`window.deskswift.getAppRecord(${JSON.stringify(key)})`))?.pinnedPort, "取消固定失败应保留记录");
      shortcutError = false;
      await remove();
      assert.equal(shell.readShortcutLink(link).args, "--keep", "只移除固定参数");
      assert.equal(shell.readShortcutLink(custom).args, ownArgs, "不能改掉固定后新建的其他端口快捷方式");
      assert.equal(await js(`window.deskswift.getAppRecord(${JSON.stringify(key)})`), null);
    }
    // 模拟本机 CLI 发起一次真实的 MCP 调用，目标仍处于断开状态。
    const { adapters } = await import("./bridge/adapters/index.mjs");
    const { runLocal } = await import("./app/engine-local.mjs");
    let saved, result, starts = 0;
    adapters.test = {
      run({ mcpUrl, mcpToken }) {
        starts++;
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
    const local = (signal) => runLocal({ engine: "test", prompt: "red", port: 9223, target: b.id, workRoot: dir },
      { onApplyCss: (value) => { saved = value; } }, signal);
    // 15：已取消、准备 MCP 期间取消，都不能启动本机引擎。
    await assert.rejects(local(AbortSignal.abort()), { name: "AbortError" });
    const stop = new AbortController();
    const starting = local(stop.signal);
    stop.abort();
    await assert.rejects(starting, { name: "AbortError" });
    assert.equal(starts, 0);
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
