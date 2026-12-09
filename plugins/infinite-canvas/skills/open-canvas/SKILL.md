---
name: open-canvas
description: 打开 Infinite Canvas 在线或本地画布，按需引导用户在本机画布中配对 Canvas Agent。
---

# Open Infinite Canvas

## 在线画布

默认打开 https://canvas.best/canvas?mode=new 。在线版只打开页面。已有本机 Agent 连接凭据仅供本机配对，请勿向远端页面或服务提供。

## 本机画布与 Agent

1. 使用项目现有本机 Web 服务，或在 web 目录启动前端。打开 Vite 输出的回环地址并进入 /canvas?mode=new。
2. 用户需要本地工具时，使用项目匹配的 Canvas Agent。在项目的 canvas-agent 目录运行 npm run dev，保留已配置的设备身份。服务就绪后只向用户提供 Local URL 和 Connection config 的本机文件路径。
3. 首次配对时，让用户在自己的设备上打开该配置文件，在本机画布的 Agent 设置面板输入回环地址和连接令牌并点击连接。用户自行输入密码框；自动化不得读取令牌、代填密码框、截取配置内容或把令牌放入 URL、对话、日志及工具参数。
4. 已配对时直接检查画布的连接状态。设备授权按现有服务端流程完成。

## 打开模式

默认使用 mode=new。用户要求最近画布时使用 mode=recent，要求自行选择时使用 mode=choose。
