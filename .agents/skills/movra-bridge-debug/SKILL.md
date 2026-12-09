---
name: movra-bridge-debug
description: 用于 Movra 的 Electron、豆包 Bridge、Canvas Agent 和回环 HTTP 联调，覆盖进程、账号归属、健康检查和结果回填。
---

# Movra Bridge 调试

1. 先读 `LIHUO_DESKTOP_BRIDGE_HANDOVER.md` 和 `docs/ai-handover/ENTRY_POINTS.md`，对照 `desktop/`、`doubao-bridge/`、`canvas-agent/` 的实际入口，确认出错发生在桌面启动、回环服务、会话路由、上游请求还是画布回填。
2. 用独立测试页面和合成会话，保留现有窗口、标签页、进程和账号状态。优先看脱敏的状态、请求 ID、来源校验和运行阶段。账号态文件只取任务必要的能力字段，日志不带 Cookie、完整会话标识或原始请求。
3. 只按当前入口判断回环地址、来源权限及消息的 threadId、turnId、itemId 归属。验证失败和重连能保持正确归属，并注明合成验证与真实账号实测的覆盖范围。
