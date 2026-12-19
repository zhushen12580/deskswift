// 自检：identifyDir 的目录判定（node test-identify.mjs，全过打印 ok）
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { identifyDir } from "./deskswift.mjs";

const root = mkdtempSync(path.join(tmpdir(), "ds-id-"));
const make = (rel) => { const p = path.join(root, rel); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, ""); };
const dir = (rel) => path.join(root, rel);
try {
  make("electron/resources/app.asar");                       // 普通 Electron
  make("quark/7.3.5.1009/resources/app.asar");               // 内核在版本号子目录
  make("postman/app-12.30.0/resources/app.asar");            // Squirrel 打包
  make("jianying/11.5.0.14471/Qt6Core.dll");                 // 版本目录里 Qt 与 CEF 并存 → CEF 优先
  make("jianying/11.5.0.14471/cef/libcef.dll");
  make("shared/ProjectEye.exe");                             // exe 放在公共目录，旁边是别的软件
  make("shared/obsidian/resources/app.asar");
  make("game/launcher.exe");                                 // 带反作弊组件
  make("game/tenprotect/x.dll");
  make("game/7.0.1/libcef.dll");

  assert.equal((await identifyDir(dir("electron"))).fw, "electron");
  assert.equal((await identifyDir(dir("electron"))).nested, false);
  const q = await identifyDir(dir("quark"));
  assert.deepEqual([q.fw, q.nested], ["electron", true]);
  assert.equal((await identifyDir(dir("postman"))).fw, "electron");
  assert.equal((await identifyDir(dir("jianying"))).fw, "cef");
  assert.equal(await identifyDir(dir("shared")), null, "公共目录不能把旁边软件当成内核");
  assert.equal((await identifyDir(dir("game"))).fw, "anticheat");
  assert.equal(await identifyDir(dir("nope")), null);
  // 14：目录有 Electron 标记，指定的程序已被移走。
  const cli = fileURLToPath(new URL("./deskswift.mjs", import.meta.url));
  const missing = spawnSync(process.execPath, [cli, "launch", dir("electron/missing.exe")], { encoding: "utf8", timeout: 5000 });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^错误: .*missing\.exe/);
  assert.doesNotMatch(missing.stderr, /Unhandled|\n\s+at /);
  console.log("ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
