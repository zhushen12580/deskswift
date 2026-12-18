// 用隔离的 Electron 窗口验证刷新、替换和还原，不依赖本机软件或模型。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyCSSAll } from "./deskswift.mjs";

if (!process.versions.electron) {
  const electron = createRequire(new URL("./app/package.json", import.meta.url))("electron");
  const dir = mkdtempSync(path.join(tmpdir(), "ds-refresh-"));
  try {
    const r = spawnSync(electron, [fileURLToPath(import.meta.url), "--user-data-dir=" + dir, "--remote-debugging-port=0"],
      { stdio: "inherit", windowsHide: true, timeout: 30000 });
    if (r.error) throw r.error;
    process.exitCode = r.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { app, BrowserWindow } = await import("electron");
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false });
    const page = win.webContents;
    await win.loadURL('data:text/html,<div class="sample">test</div>');
    const port = parseInt(readFileSync(path.join(app.getPath("userData"), "DevToolsActivePort"), "utf8"), 10);
    const color = () => page.executeJavaScript('getComputedStyle(document.querySelector(".sample")).color');
    const original = await color();
    for (const value of ["rgb(12, 34, 56)", "rgb(78, 90, 123)", ""]) {
      await applyCSSAll(port, value ? `.sample { color: ${value} !important; }` : "");
      assert.equal(await color(), value || original);
      const loaded = once(page, "did-finish-load");
      page.reload();
      await loaded;
      assert.equal(await color(), value || original, "刷新应保留当前皮肤或已还原的原样");
    }
    // CDP 能返回正常响应，但页面执行注入脚本时仍可能抛异常。
    await page.executeJavaScript('document.getElementById = () => { throw new Error("test injection failure"); }; void 0');
    await assert.rejects(applyCSSAll(port, ".sample { color: red; }"), /test injection failure/);
    assert.equal(await color(), original);
    console.log("refresh ok");
    app.exit(0);
  }).catch((e) => { console.error(e); app.exit(1); });
}
