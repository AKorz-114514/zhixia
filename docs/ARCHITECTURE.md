# 架构说明

## 1. 总体结构

```text
┌──────────────────────────── Electron 主进程（Node.js）─────────────────────────────┐
│ 窗口/单实例锁 · IPC 路由与 schema 校验 · SettingsStore · LibraryService              │
│ .not 读写与哈希 · SQLite FTS5 · Provider 网关 · 插件子进程 · WorkBuddy OAuth · OCR/ASR│
│ 网络抓取 · 文件对话框 · 导出（PDF/DOCX/.not/HTML）                                   │
└───────────────▲──────────────────────────────────────────────┬───────────────────┘
                │ contextBridge 白名单 API                      │ 类型化 IPC
┌───────────────┴──────────────────────────────┐      ┌────────▼───────────────────┐
│ Renderer（React + TypeScript）               │      │ Preload（隔离桥）           │
│ 资料库 / 阅读 / 编辑 / 导入 / 复习 / 地图     │      │ window.zhixia.*             │
│ 扩展 / 设置 / 测验 / 核验 / 导出对话框        │      └────────────────────────────┘
└──────────────────────────────────────────────┘
```

- 渲染进程没有 Node 权限，开启 `contextIsolation` 与 `sandbox`，关闭 `nodeIntegration`。
- 主进程掌握文件、数据库、密钥、网络和子进程；所有 IPC 参数都做类型与边界校验。
- 渲染进程不直接读取磁盘或持有 API Key；API Key 只留在主进程安全存储中。
- CSP 禁止外部脚本/样式/网络（`connect-src 'self'`）；外部链接只交给系统浏览器打开。
- 页面加载时默认拒绝全部 Chromium 权限请求。

## 2. 数据模型

### 2.1 `.not` 包

`.not` 是标准 ZIP，权威内容是其中的 JSONL 与资产：

```text
note.not
├─ mimetype             # application/vnd.zhixia.not+zip
├─ manifest.json        # noteId、formatVersion、标题、元数据、文件清单、哈希、修订号
├─ blocks.jsonl         # 语义块，每行一个 JSON 对象
├─ sources.jsonl        # 来源与快照映射，每行一个 JSON 对象
├─ relations.jsonl      # 笔记/块/知识点间关系
├─ assets/              # 原始资产、派生图像/SVG
└─ snapshots/           # 正文/OCR/ASR 文本快照
```

关键原则：

- 块有稳定 ID、版本、来源引用、`origin`、可选置信度与审核状态。
- 写包采用临时文件 + 校验 + 替换，并在 `data/history/` 保留历史版本；失败时保留上一版。
- 读取时拒绝 ZIP 路径穿越、绝对路径、符号链接、异常压缩比和超大解包；逐文件校验哈希。
- SQLite（`node:sqlite` + FTS5）只是可重建索引；删除后可由 `.not` 重建。

### 2.2 主进程层次

- `src/core/`：纯逻辑、可单测。包含 `.not` 读写、检索、复习、知识图谱、导入器、AI schema、测验、核验、导出、插件协议。
- `src/main/`：`LibraryService`（资料库）、`SettingsStore`（设置/密钥）、Provider 适配器、IPC、插件管理器、WorkBuddy 服务、窗口生命周期。
- `src/preload/`：暴露 `window.zhixia`，不暴露任意通道。
- `src/renderer/`：React 界面；状态由视图/组件持有，数据经 IPC 从主进程读取。

> 历史原因：`src/main/library.ts` 是从编译产物恢复的运行时文件，当前带 `// @ts-nocheck`。它仍经过独立测试与真实 UI 回归；后续重构应逐步拆分为类型化服务。

## 3. AI 与外部服务

### 3.1 Provider

- 默认 Mock（完全离线）。
- 支持 DeepSeek 与 OpenAI 兼容的 `/chat/completions`，非流式；业务层只依赖统一 Provider 接口。
- OpenAI 兼容通道允许用户配置 HTTP 自建中转（设置页明确警告明文传输），支持“推理强度”选项（默认 low）；模型用隐藏推理耗尽输出时，Provider 会在达到上限后提高 max token 重试一次。测试连接使用较大的输出预算，避免把推理模型误判为不兼容。
- Provider 负责错误分类（鉴权、限流、模型不存在、超时、内容过滤、服务端错误等）、重试与超时。
- 模型输出使用 JSON Schema 校验；失败时有限重试，仍失败则回退原文块并告知用户，不写入半成品。

### 3.2 安全与预算

- AI 调用前检查每日预算；`0` 表示不限；达到上限返回 `BUDGET_EXCEEDED`。
- 用量记录写入本地 `usage.jsonl`，不包含密钥；费用为估算，以服务商账单为准。
- 来源快照/网页内容在提示词中按不可信数据隔离，不执行网页指令。
- AI 生成的 HTML/SVG 做白名单清理与结构校验，避免脚本、事件属性、外部资源注入。

### 3.3 导入链路

导入不是单一“上传”动作，而是可中断的任务链：

1. 类型/大小/哈希/重复检测；展示来源与范围；
2. 本地解析（PDF/DOCX/HTML/文本）与媒体提取；
3. 需要时 OCR / ASR / 联网抓取；PDF 文字层疑似数学公式损坏时额外渲染页面 OCR；站点账号 Cookie 只按匹配域名随请求发送；
4. AI 整理生成候选（可选）；AI 输入默认不截断（可配置上限）；
5. 预览与用户确认；
6. 原子写入 `.not` 并更新 SQLite 索引；
7. 失败标记原因，可重试当前步骤，不重复已完成步骤。

## 4. 插件系统

- `PluginManager` 从 `data/plugins/<id>/` 读取 `plugin.json`，校验清单/入口路径后注册命令。
- 运行命令时用 Node 子进程执行入口，stdin 传一行 JSON 请求，stdout 只接受一个 JSON 响应。
- 传入最小环境变量白名单，不传 API Key；限制超时、输出大小、入口路径和符号链接。
- 插件只能返回建议/文本/可选新笔记；主进程根据响应创建/追加笔记并记录来源。
- 这不是 OS 级沙箱；公开接口见 `docs/PLUGIN_API.md`。

## 4.1 站点账号与抓取

- `SiteAccountStore` 在 `data/site-accounts.json` 保存账号（Cookie 用 safeStorage 加密，主进程可解密）；渲染层只能看到域名、名称、是否加密，不拿回 Cookie 明文。
- 抓取网页/整站时按 URL 主机匹配账号，Cookie/UA 仅随该站点的请求发送；重定向到其他站点时剥离认证头。错误 401/403 会映射为 AUTH_REQUIRED 并提示添加站点账号。
- 手动粘贴 Cookie 是当前交互方式；应用不内嵌浏览器登录窗口，也不绕过站点验证码、付费墙或 DRM。

## 4.2 学习记录与导出

- `data/learning-history.json` 保存在本地：测验成绩（最近 200 次）与每篇笔记最近一次核验报告；写入使用临时文件 + 重命名，并对 Windows 短暂占用重试。
- PDF/Word 导出支持 `standard` / `study` / `exam` 三套模板；HTML 渲染与 DOCX 生成共享模板语义，不丢内容块和来源。

## 5. WorkBuddy OAuth

- 支持 WorkBuddy 开放平台与 WorkBuddy Code 的 OAuth 2.0/2.1 授权码流程。
- 客户端只保存用户自建的 OAuth 应用配置；client secret 不随软件分发。
- 授权码换 token 在客户端本机回环回调中完成，这是针对自建应用的适配方式；公开产品应以服务端代理完成机密客户端换码，并遵守 WorkBuddy 的开放平台审批、回调地址与 scope 规则。
- 令牌仅保存在主进程安全存储中，不进入笔记、日志或导出。

## 6. 测试与发布

- 单元/集成测试使用 Vitest；`tests/` 覆盖 `.not`、检索、AI 契约、导入器、测验、核验、复习、图谱、插件、WorkBuddy 协议、导出等。
- `npm run typecheck`、`npm test`、`npm run build` 为发布前必跑；`npm run package:dir` 生成免安装目录版。
- 发布材料包含 `LICENSE`、`README.md`、`使用说明.txt`、`docs/PLUGIN_API.md`、`docs/SECURITY.md`、`docs/RELEASE.md`、`docs/ARCHITECTURE.md`、`docs/USER_GUIDE.md`。
- 打包产物不包含 `.data/`、测试夹具、截图、旧构建或真实密钥；发布前检查 `data/` 目录与 asar 内容。
