// 预加载（CommonJS）：把安全的 IPC 桥接暴露到渲染进程 window.deskswift
// 注意：preload 跑在沙箱里，只能 require("electron")，别 require 本地文件（整个桥会加载失败）
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("deskswift", {
  version: () => ipcRenderer.invoke("app:version"),
  listTargets: (port) => ipcRenderer.invoke("targets:list", port),
  identify: (target) => ipcRenderer.invoke("app:identify", target),
  addSoftware: () => ipcRenderer.invoke("app:addSoftware"),
  listInstalled: (force) => ipcRenderer.invoke("app:listInstalled", !!force),
  launchSoftware: (exe, preferPort) => ipcRenderer.invoke("app:launchSoftware", exe, preferPort || 0),
  restartAndLaunch: (exe, preferPort) => ipcRenderer.invoke("app:restartAndLaunch", exe, preferPort || 0),
  getAppInfo: (port) => ipcRenderer.invoke("app:info", port), // 端口→进程→exe/产品名/图标
  getIcon: (exe) => ipcRenderer.invoke("app:icon", exe),
  pinShortcut: (exe, port, pinnedPort) => ipcRenderer.invoke("app:pinShortcut", exe, port || 0, pinnedPort), // 取消时只处理原固定端口
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (patch) => ipcRenderer.invoke("settings:set", patch),
  runAgent: (args) => ipcRenderer.invoke("agent:run", args),
  cancelAgent: () => ipcRenderer.invoke("agent:cancel"),
  shot: (port, target) => ipcRenderer.invoke("app:shot", port, target),
  clearStyles: (port, appKey, disableAuto, target) => ipcRenderer.invoke("app:clear", port, appKey, disableAuto, target),
  reapplyStyles: (port, appKey, target) => ipcRenderer.invoke("app:reapply", port, appKey, target),
  applyCss: (port, appKey, css, prompt, target) => ipcRenderer.invoke("app:applyCss", port, appKey, css, prompt, target), // 技能缓存直接套用
  // C6 引擎探测
  detectEngines: () => ipcRenderer.invoke("engine:detect"),
  // C5 持久化
  getStore: () => ipcRenderer.invoke("store:get"),
  saveSkill: (skill) => ipcRenderer.invoke("store:saveSkill", skill),
  deleteSkill: (id) => ipcRenderer.invoke("store:deleteSkill", id),
  getAppRecord: (appKey) => ipcRenderer.invoke("store:getApp", appKey),
  patchApp: (appKey, patch) => ipcRenderer.invoke("store:patchApp", appKey, patch),
  deleteApp: (appKey) => ipcRenderer.invoke("store:deleteApp", appKey),
  appendSession: (appKey, msg) => ipcRenderer.invoke("store:appendSession", appKey, msg),
  newSession: (appKey) => ipcRenderer.invoke("store:newSession", appKey),
  setActiveSession: (appKey, id) => ipcRenderer.invoke("store:setActiveSession", appKey, id),
  renameSession: (appKey, id, title) => ipcRenderer.invoke("store:renameSession", appKey, id, title),
  deleteSession: (appKey, id) => ipcRenderer.invoke("store:deleteSession", appKey, id),
  // 订阅 Agent 过程事件，返回取消订阅函数
  onAgentEvent: (handler) => {
    const chans = ["agent:text", "agent:tool", "agent:toolresult"];
    const pairs = chans.map((ch) => {
      const fn = (_e, payload) => handler(ch, payload);
      ipcRenderer.on(ch, fn);
      return [ch, fn];
    });
    return () => pairs.forEach(([ch, fn]) => ipcRenderer.removeListener(ch, fn));
  },
});
