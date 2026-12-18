# deskswift

给本机 Electron/CEF 桌面软件换皮的最小 demo。原理和 StyleSwift 改网页一样，
只是注入入口从扩展 API 换成调试端口(CDP)。仅用于自己本机、有权修改的软件。

需要 Node 22+（自带 `fetch` 和 `WebSocket`，零依赖）。

## 用法

```sh
# 1. 识别框架（扫目录标记 + exe 特征串，不碰进程）
node deskswift.mjs identify "D:\software\obsidian"

# 2. 按框架自动开调试端口并启动（Chromium 系：Electron/CEF/WebView2）
node deskswift.mjs launch "D:\software\obsidian"

# 3. 读界面结构（给 agent 当"界面地图"：真实类名 + 颜色，按选择器折叠）
node deskswift.mjs structure

# 4. 注入主题 / 截图自查 / 清除
node deskswift.mjs apply themes/eink.css
node deskswift.mjs shot after.png
node deskswift.mjs clear
```

## 客户端（给没有命令行的用户）

```sh
npm install                  # 根目录：ws + 打包工具
npm --prefix app install     # app/：Electron
npm start                    # 根目录启动客户端（开发）
npm run dist                 # 打 Windows 安装包 → dist/deskswift Setup x.y.z.exe
npm test                     # 框架识别和 Electron 换肤刷新回归测试
```

国内网络打包时先设 `ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/`。
开发版和安装版共用 `%APPDATA%\deskswift-app` 里的数据（设置、会话、皮肤、技能）。

## 自然语言换肤（引擎 = Claude Code 本身）

不用另写 agent。在 Claude Code 里说一句「把 draw.io 改成现代墨水屏」，它就能
照下面这个闭环自己跑：`structure` 读真实类名 → 生成针对性 CSS → `apply` 注入 →
`shot` 截图 → 看图自查 → 不满意改 CSS 再来。`themes/eink.css` 就是这样一次跑出来的
「风格技能」，换个软件时据此重定向到它的类名即可复用。

- `identify` 报告：框架、依据、注入入口、本阶段能否自动开端口。
- `launch` 自动判框架选入口（Electron/CEF 用 `--remote-debugging-port`，WebView2/Tauri 用环境变量），启动后等端口、列目标。
- 也可手动：带 `--remote-debugging-port=9222` 自己启动软件，再 `list` / `apply`。
- 多窗口用 `--target <id 或 url/标题子串>`；端口非 9222 用 `--port`。

## 已验证

- `identify`：draw.io/Obsidian→electron、网易云→cef、cc-switch(Tauri)→webview2、微信→unknown(静态 Qt 无标记)。
- `launch`→`apply`：draw.io 全自动拉起 + 注入成功。
- 注入效果：draw.io/Obsidian/网易云/cc-switch 均整窗换肤（`themes/matrix.css`，截图 `verify*.png`）。
- 自然语言闭环：draw.io 上 `structure`→生成→`apply`→`shot`→自查，一次跑出"现代墨水屏"（`themes/eink.css`），无返工。

## 边界（当前阶段 M1）

- 只支持用 Web 技术做的软件（Electron/CEF/WebView2）。GTK/JavaFX 适配器属 M2/M3；Qt(微信)、WPF、自绘软件不走这条路。
- `identify` 对静态链接框架（如微信把 Qt 编进单 dll）无目录/exe 标记可依，返回 unknown。
- 客户端运行时（含托盘常驻），已换肤的窗口刷新后会保留当前皮肤。点击「还原」后，刷新仍保持原样。
- CLI 的 `apply` 是一次性命令，命令退出后不再监听刷新。需要自动恢复皮肤时，请使用客户端。
- 软件若开了 ASAR 完整性校验或默认不认调试端口参数，这条路走不通，需另想注入方式。
