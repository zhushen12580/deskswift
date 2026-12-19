# <img src="app/icon.png" width="36" height="36" alt=""> DeskSwift

用一句话给 Windows 桌面应用换肤。选中 draw.io、Obsidian 等应用，描述想要的配色和细节，DeskSwift 会读取界面结构、生成 CSS 并应用到窗口。你可以对比前后效果，继续微调，或一键还原。

**[下载 Windows x64 安装包 · v0.1.4](https://github.com/zhushen12580/deskswift/releases/download/v0.1.4/DeskSwift-Setup-0.1.4-x64.exe)**　·　[发布说明](https://github.com/zhushen12580/deskswift/releases/tag/v0.1.4)　·　[反馈问题](https://github.com/zhushen12580/deskswift/issues)

安装包约 84.9 MiB，尚未进行代码签名，无需单独安装 Node.js。升级前请先从系统托盘菜单退出 DeskSwift，再运行安装包。

SHA-256 校验值为 `3873a357cc947b77fa8becf2a7e3fe0fd236547b8641c968dd37e8f6d057dec3`。

![DeskSwift 客户端示例，选中 draw.io 后点击「现代墨水屏」，输入框已填入风格描述](docs/desktop.png)

*上图使用示例数据，展示为 draw.io 选择「现代墨水屏」预设后的界面。*

## v0.1.4 更新内容

- **左栏皮肤名**　首次换肤后，「我的软件」立即显示皮肤名。在同一会话里微调会保留原名，点击「立即套用」则显示所选技能的名称。
- **快速回复和中断**　皮肤名取自发起请求的会话。即使模型回复很快，或样式生效后最后一条回复中断，左栏也能显示正确的名称。
- **回归测试**　新增连续 5 轮延迟回复测试，确认任务完成后进度提示不会再次出现。还验证了点击「还原原样」后退出应用，横幅不会再提示自动套回皮肤。

[查看以往版本的更新记录](https://github.com/zhushen12580/deskswift/releases)

## 第一次换肤

首次试用建议用空白文档。换肤时，所选模型服务可能会收到窗口截图和界面文字。

1. **选择引擎。** 如果本机已安装并登录 Claude Code、Codex CLI 或 Antigravity CLI，直接选择对应引擎。也可以选择 **API Key**，填写 Anthropic API Key。在「高级」里可以更改 API 地址和模型。
2. **添加软件。** 点击左下角「添加软件」，搜索应用并点击「改皮肤」。找不到时可「手动选 .exe」。如果 DeskSwift 提示重启目标应用，先保存工作，避免丢失未保存的内容。
3. **描述风格。** 试试「现代墨水屏」「护眼深色」或「Windows XP」。点击预设会填入提示词，编辑后再发送。
4. **查看效果。** 对照换肤前后的截图继续调整。满意后点击「存为风格技能」，下次在同一应用里选择该技能，就能用「立即套用」复用已保存的 CSS，无需再次调用模型。

例如，给 draw.io 换肤时，可以用两条消息逐步调整。

> 把侧栏和工具栏改成暖灰色，文字用深墨色，保留画布里图形的原色。

> 只把选中项改成暗红色，再加深侧栏分隔线。其他地方保持不变。

### 使用 Antigravity CLI（源码版）

在终端运行 `agy --version` 确认命令可用，再用 `agy login` 登录。重启 DeskSwift，在首次引导或「设置」里选择「本机 Antigravity CLI」，无需填写 API Key。可用 `agy login --status` 检查登录状态。

已在 Windows 上使用 `agy 1.6.0` 验证。DeskSwift 通过 `agy acp` 为当前会话提供换肤工具，无需手动配置 MCP。上方的 v0.1.4 安装包尚未包含此功能。

## 对比、还原和重启

| 想做什么 | 操作 |
| --- | --- |
| 暂时查看原来的界面 | 点击「对比原样」，再点一次切回皮肤。切换软件不会退出对比。 |
| 取消当前皮肤 | 点击「还原原样」并确认，或在对话里要求清除样式。成功清除后，下次启动会保持原样。 |
| 刷新后保留皮肤 | 保持 DeskSwift 运行。关闭主窗口会收进托盘，已换肤的窗口刷新后仍保留最新样式。 |
| 应用重启后恢复皮肤 | 从「我的软件」启动目标应用。只要没有还原，DeskSwift 就会套回上次保存的样式。 |
| 从原来的快捷方式启动 | 点击「固定皮肤」，让 DeskSwift 为匹配的开始菜单、桌面或任务栏快捷方式添加调试参数。再次点击可取消固定。WebView2 应用请从 DeskSwift 启动。 |

「还原原样」和「固定皮肤」分别控制样式与快捷方式。如果不再使用 DeskSwift，请先取消固定，再从托盘菜单退出，并重新启动目标应用。

## 哪些软件可以换肤？

DeskSwift 通过 Chrome DevTools Protocol（CDP）连接本机应用，为其中的网页界面添加 CSS。以下软件都曾成功换肤，实际效果取决于软件版本和调试端口是否可用。

| 界面框架 | 已验证的示例 |
| --- | --- |
| Electron | draw.io 桌面版、Obsidian |
| CEF | 网易云音乐 |
| WebView2 | CC Switch（Tauri） |

- **显示「可能支持」** 时，应用可能只有部分界面使用网页技术。原生对话框、Qt、WPF 和自绘区域无法通过这套 CSS 方案换肤。
- **连接不上** 时，先保存工作并完全退出目标应用（包括托盘），再从 DeskSwift 启动。部分应用会忽略调试参数。
- **多个窗口** 会一起应用样式，AI 读取结构和截图时使用主窗口。截图失败时，请先将目标窗口恢复到可见状态。

## 使用前了解数据和权限

- 仅对本机有权修改的软件使用。目标应用运行时，本机其他程序也可能连接其调试端口。请避开涉及敏感账号、交易或反作弊保护的应用。
- 使用 AI 时，提示词、界面文字、当前样式和窗口截图可能会发给所选模型服务。使用本机 CLI 也可能调用在线模型。请先关闭敏感内容。
- 安装版和开发版共用 `%APPDATA%\deskswift-app`。会话、缩略图和皮肤保存在 `data.json` 中。自行填写的 **API Key 会以明文保存在 `settings.json`**。请勿将这些文件附在公开反馈里。

## 用命令行应用自己的 CSS

使用 Node.js 22 或更高版本，在仓库根目录运行。直接应用已有 CSS 无需 AI 账号。以下以 draw.io 为例，先把路径改为实际安装位置。

```powershell
$exe = "D:\Apps\draw.io\draw.io.exe"
node deskswift.mjs identify $exe
node deskswift.mjs launch $exe
node deskswift.mjs list
node deskswift.mjs structure
node deskswift.mjs apply themes/eink.css
node deskswift.mjs shot after.png
node deskswift.mjs clear
```

[墨水屏主题](themes/eink.css)针对 draw.io 编写。[黑底绿字主题](themes/matrix.css)可用于快速检查样式是否生效。CLI 默认连接 `9222` 端口，可用 `--port` 指定其他端口。多窗口时用 `--target` 指定 `list` 返回的窗口 ID、标题片段或 URL 片段。

CLI 的 `apply` 只作用于本次选中的窗口，命令退出后不再监听刷新。需要刷新后自动恢复时，请使用桌面客户端。

## 从源码运行

在 Windows 上安装 Node.js 22+ 和 Git，然后运行以下命令。

```powershell
git clone https://github.com/zhushen12580/deskswift.git
cd deskswift
npm ci
npm --prefix app ci
npm test
npm start
```

`npm test` 使用隔离的 Electron 窗口、临时存档和模拟模型响应，无需登录。测试覆盖应用识别、换肤与还原、多窗口同步、技能和会话、设置并发保存、端口超时、CLI 启动失败及本机引擎取消。在 Windows 上还会验证同名程序识别、并发启动端口分配和临时快捷方式的恢复。

运行 `npm run dist` 可在 `dist/` 目录生成 Windows x64 安装包。

如果遇到兼容性问题，请在 [Issues](https://github.com/zhushen12580/deskswift/issues) 中注明 DeskSwift 版本、目标应用及版本、复现步骤和实际结果。附图前请遮住个人信息。
