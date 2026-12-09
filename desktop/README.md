# movra桌面端（Electron）

把现有的 Web 版movra装进一个受限窗口，**不新增任何业务逻辑**：页面仍然由 `scripts/serve.mjs` 提供，
业务后端、豆包桥接、canvas-agent 的启动方式都不变。

## 启动

```bash
# 1. 先构建前端（首次或源码变更后）
open-canvas.bat

# 2. 装桌面端依赖（只装 electron，不影响 web 依赖）
cd desktop && npm install

# 3. 启动
npm start
```

`main.mjs` 的行为：

1. 探测 `127.0.0.1:3000`；已在监听（用户已经开着浏览器窗口）则**直接复用**，不重启、不抢占；
2. 未监听时用当前 Node 拉起 `scripts/serve.mjs web/dist 3000`，退出应用时一并结束；
3. 加载 `http://127.0.0.1:3000/canvas`。

可用环境变量覆盖：`LIHUO_DESKTOP_PORT`、`LIHUO_DESKTOP_PATH`。

## 安全边界

| 项 | 取值 | 原因 |
| --- | --- | --- |
| `nodeIntegration` | `false` | 页面代码不能直接触达 Node |
| `contextIsolation` | `true` | 预加载脚本与页面上下文隔离 |
| `sandbox` | `true` | 渲染进程沙箱 |
| `setWindowOpenHandler` | 一律 `deny` | 站外链接只经系统浏览器打开 http/https |
| `will-navigate` | 非本机源拦截 | 防止页面被导航到外部站点 |
| 权限请求 | 只允许剪贴板写入与全屏 | 摄像头/麦克风/通知等默认拒绝 |

## 打包与安装

```bash
cd desktop && npm run package      # 约 8 秒（首次需先下 Electron 运行时）
```

产物：`desktop/out/movra-win32-x64/`（约 500 MB 目录，`movra.exe` 239 MB）。

- **Electron 运行时下载**：默认从 GitHub Releases 拉取，国内网络会超时。用镜像：
  `set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 再 `npm install`。
- **安装**：当前是**免安装便携目录**，把 `out/movra-win32-x64/` 整个拷到目标机器双击 `movra.exe` 即可。
- **卸载**：删除该目录，并删除 `%APPDATA%\lihuo-desktop`（窗口状态、缓存、IndexedDB）。
- **尚未产出 NSIS 安装包**：需要 `electron-builder` + NSIS 二进制（同样依赖 GitHub 下载），本轮未做。

## 数据与恢复

- 页面数据仍在浏览器存储里，Electron 的存储落在 `%APPDATA%\lihuo-desktop\Local Storage` 与 `IndexedDB`，
  与浏览器版**不互通**（origin 相同但 profile 不同）。切到桌面端前请用画布导出功能搬一次数据。
- 本地业务后端（`lihuo后端/`，默认 3100）不由桌面端托管，需单独启动；桌面端只负责页面与本地静态服务。
- 崩溃恢复：`main.mjs` 只做窗口与权限，不缓存业务状态；异常退出重开即可，未完成的生成任务由后端/桥接侧的任务恢复机制接管。

## 版本更新

- 桌面端版本号在 `desktop/package.json`，与根目录 `VERSION`（产品版本）分开，避免"壳版本"绑死产品版本。
- 更新方式：替换 `out/` 目录。窗口与权限逻辑变更才需要重新打包；纯前端改动只需重建 `web/dist` 并重启。
