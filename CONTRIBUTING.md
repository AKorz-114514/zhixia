# 参与贡献

欢迎提交 issue、文档、示例插件、测试或补丁。请先阅读 [README](README.md) 与 [docs/SECURITY.md](docs/SECURITY.md)。

## 开发环境

- Windows 10/11 x64，Node.js 26.x，npm。
- 主要技术栈：Electron、React、TypeScript、electron-vite、Vitest、`node:sqlite` FTS5。
- 首次安装依赖：`npm ci`。

```powershell
npm run typecheck
npm test
npm run build
npm run dev
```

测试脚本已包含 `--pool=threads`。开发终端启动 Electron 前，如果环境继承了
`ELECTRON_RUN_AS_NODE`，请先删除该变量再运行 `npm run dev`。

## 提交前检查

- 不要提交 `.data/`、`data/`、API Key、OAuth 令牌、个人笔记、日志、截图、旧 ZIP、
  `dist-*`、`fixtures/` 或 `spikes/` 中的私有测试内容。
- AI 调用不要在测试中请求真实外部服务；用 Mock 或注入的 `fetch`。
- 所有修改笔记的操作保持“预览/确认后再写入”；不得让模型静默覆盖原笔记。
- 涉及网络、文件、IPC、插件或导出路径时，补充安全边界测试。
- 更新受影响的公开文档（README、docs/USER_GUIDE、PLUGIN_API、SECURITY、RELEASE）。

## 代码约定

- 主进程负责文件、网络、密钥与子进程；渲染进程只调用 preload 白名单 API。
- 新 IPC 必须校验发送方和参数，不接受任意路径作为文件访问入口。
- 共享状态变更保持不可变；不要把密钥、完整 URL query 或笔记正文写入日志。
- 错误信息说明“发生了什么 + 影响 + 下一步”，不要直接暴露堆栈或密钥。

## 插件贡献

插件必须提供 `plugin.json`、入口文件和 README；入口只处理一次性 JSON 管道协议，
将调试信息写到 stderr。示例见 `examples/plugins/word-count/`，接口见
[docs/PLUGIN_API.md](docs/PLUGIN_API.md)。不要在插件中硬编码 API Key、个人路径或
未声明的网络依赖。

## 安全报告

不要在公开 issue 中披露 API Key、OAuth client secret、用户笔记或可利用细节。
请通过维护者的私密渠道联系，并在得到修复确认后再公开。
