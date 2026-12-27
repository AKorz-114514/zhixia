# 知匣（Zhixia）

> 把收集到的资料，整理成你的知识。

**知匣**是一款本地优先的 Windows 知识笔记桌面应用。笔记以可移植的 `.not` 包保存在本机，检索使用内置 SQLite FTS5；AI 整理、核验、出题与联网搜题通过用户配置的 Provider 按需调用，默认启动时处于**演示模式，不联网**。

- 当前版本：`1.1.0`
- 平台：Windows 10/11 x64
- 技术栈：Electron + React + TypeScript + SQLite FTS5 + `.not`（ZIP）
- 许可证：MIT，见 [LICENSE](LICENSE)
- 最新发布：[GitHub Releases · v1.1.0](https://github.com/AKorz-114514/zhixia/releases/tag/v1.1.0)
- 发布说明：见 [docs/RELEASE.md](docs/RELEASE.md)
- 功能完成清单：见 [docs/FEATURE_CHECKLIST.md](docs/FEATURE_CHECKLIST.md)

> 知匣不是云笔记，也不是聊天机器人套壳。它把“来源 → 提取 → 整理 → 人工确认 → 写入 `.not` → 检索/复习/出题/导出”做成可回退的本地闭环。AI 只生成候选稿，不会静默覆盖你的笔记。

---

## 快速开始

### 下载便携版

1. 从 [GitHub Releases](https://github.com/AKorz-114514/zhixia/releases) 下载 `zhixia-win-x64-1.1.0.zip` 并**完整解压**到一个普通可写目录，不要直接在压缩包里运行。
2. 直接双击 `zhixia.exe`（原生启动器，会自动找到 `zhixia-app.exe`）。
3. 如果 Windows 显示“Windows 保护了你的电脑”，请确认文件来源后选择“更多信息 → 仍要运行”。发布包没有代码签名证书，该提示可能出现在 SmartScreen 或企业安全策略下。
4. `zhixia.exe` 会清除可能继承的 `ELECTRON_RUN_AS_NODE`，优先以正常 Chromium 沙箱启动；若检测到进程未能启动，会自动重试兼容模式（`--no-sandbox --disable-gpu`，会降低沙箱强度）。`启动知匣.cmd` 仍是等价备用入口。

数据目录是 exe 同级的 `data/`：笔记在 `data/library/*.not`，设置、索引与缓存也在其中。请勿把应用放在 Program Files；移动应用时请连同 `data/` 一起移动。默认导出写入 `data/exports/`。

### 首次配置

- **演示模式（默认）**：完全离线，可体验导入、编辑、检索、阅读、复习、插件和 Mock AI 流程。
- **DeepSeek / OpenAI 兼容**：在“设置”中填写 Base URL、模型和 API Key，并点击“测试连接”。API Key 由 Electron `safeStorage` 加密保存，不写入 `.not`、导出文件或日志。某些自建中转只支持 HTTP 或采用隐藏推理模型：设置页允许 HTTP 并明确警告明文风险，提供“推理强度”选项（中转默认低）和空内容/超时重试。
- **站点账号**：需要登录才能访问的网页，在“设置 → 站点账号”添加该站点的登录 Cookie 与可选 User-Agent；Cookie 仅保存在本机系统安全存储，只在匹配站点请求中发送。未登录时会得到可操作的 AUTH_REQUIRED 提示。
- **WorkBuddy**：见 [docs/RELEASE.md](docs/RELEASE.md) 与设置页说明。知匣不内置任何 WorkBuddy 的 client secret；官方 OAuth 需要服务端交换授权码，当前实现是面向自建应用的“自带 OAuth 凭据”适配，不能替代 WorkBuddy 官方审批流程。

详细操作见 [使用说明.txt](使用说明.txt) 与 [docs/USER_GUIDE.md](docs/USER_GUIDE.md)。

---

## 功能概览

### 资料导入
- 支持 PDF、Word（DOCX）、Markdown/纯文本、HTML、图片（PNG/JPG/WebP）、音频（WAV/OGG/Opus）、视频、SRT/VTT 字幕与 `.not` 包。
- 每次导入可选择**自动 / 仅本地解析**、OCR 引擎（自动 / DeepSeek / 本机 Windows OCR）、PDF OCR 页码范围与 AI 输入上限。
- 扫描 PDF 可逐页 OCR；Word 内嵌图片可自动 OCR；本地 Windows OCR 在无网络或模型失败时兜底。原图、原文快照和来源元数据始终保留。
- **PDF 数学公式页增强**：当文字层明显损坏（字体/Type3 缺字）或公式符号密集时，自动渲染该页并重新 OCR；选定了页码范围时只处理范围内的页面，超过单次上限会提示分批导入。文字层正常的页面不会额外 OCR。
- AI 输入默认不截断（可配置上限）；本地/WinRT OCR 按需分批处理，避免大文档硬截断。
- 支持网页正文、同源站点（可配置页数/深度，遵守 robots.txt）、Bilibili 公开字幕/简介等来源；不绕过登录、付费墙、验证码或 DRM。
- **站点账号**：在设置中添加登录 Cookie 后，可为需要登录的站点（如部分知乎页面）提供认证抓取；Cookie 不进入笔记、日志或跨站请求。
- 批量导入会按内容哈希去重；单篇失败不会中断整批。

### 整理与编辑
- 块级编辑器支持段落、标题、列表、表格、公式、图片/SVG、提示块、题目块、代码块等类型；支持撤销/重做、块拆分/合并、拖动排序、自动暂存草稿和历史版本恢复。
- AI 整理先生成**候选稿**，展示引用、警告、纠错建议与置信度；只有用户点击“采用并保存”才形成新版本，旧版本与来源快照保留。
- AI 纠错只接受可在原资料中定位的原句，最多 20 条；AI 推理块会明确标记为 `ai_inference`。
- 阅读页支持**自动 / 文稿 / 表格 / 分点 / 错题**显示方式，可按标签自动切换。
- 笔记可以按标题小节**拆分**，多篇笔记可以**合并**；原笔记不变，新笔记使用新 ID 并保留来源/资产/关系。

### 知识组织、检索与复习
- 多维标签、学科、多级知识点（允许一个知识点有多个父节点）、重要度、难度、类型与状态。
- 本地全文检索：中文分词 + FTS5，支持短语/排除词、类型/状态/学科/标签/知识点筛选与排序。
- “AI 语义检索”会先让模型扩展关键词，再在本地 FTS 中检索；只发送检索词，不上传正文，失败自动回退。
- 知识地图把笔记、知识点、父子层级和已保存关联展示为可交互网络，支持聚焦分支和面包屑导航。
- 间隔复习：今日队列、四档评分、每日目标、本地到期提醒、完成页与错题回流。

### 核验、测验与导出
- AI 核验生成“断言—证据”报告，每条证据会回到原块校验；只给建议，不改写正文。资料库支持最多 20 篇的批量核验。
- 测验支持 AI 出题、原文摘题（不调用 AI）和联网搜题（仅发送标题检索公开摘要）；5 题小测、完整试卷（20 题）或自定义题数；单选/多选/判断/填空/简答。
- 简答题可请求 AI 评分建议，最终分数由用户确认；错题可沉淀为 `mistake` 类型笔记。
- 测验成绩会本地保存（最近 200 次/含模式、题数、得分与趋势）；核验报告按笔记保存最近一次，可在阅读页“上次核验”重新打开。
- 导出 DOCX、PDF、`.not`、独立 HTML 自测卷，以及按块选区导出；Word/PDF 支持“标准 / 学习 / 试卷”三套模板。默认输出到 `data/exports/`，也支持自选保存位置。

### 扩展与账号
- **插件 API v1**：公开的清单格式、JSON 管道协议、权限/超时/输出限制与示例插件；文档见 [docs/PLUGIN_API.md](docs/PLUGIN_API.md)。插件是本地 Node.js 子进程，不是系统沙箱，安装前请审阅源码。
- **WorkBuddy 登录适配**：支持 WorkBuddy 开放平台与 WorkBuddy Code 的 OAuth 配置项，使用用户自建的 OAuth 应用凭据与本机回环回调。知匣不附带任何 client secret，官方文档要求的服务端换码与审批流程仍需由部署者完成；不能在客户端安全地内置密钥。

### 隐私与安全
- 渲染进程隔离：`contextIsolation`、关闭 `nodeIntegration`、CSP、白名单 IPC 与发送方校验。
- 不包含遥测、广告、自动更新或后台常驻服务。
- 站内抓取默认拒绝私网/回环/云元数据地址；导入包校验 ZIP 路径、压缩比、符号链接与哈希；外部内容按不可信数据处理。
- 发布前清理开发数据、API Key、OAuth 令牌与测试资料，详见 [docs/SECURITY.md](docs/SECURITY.md)。

---

## 数据与备份

| 内容 | 位置 |
|---|---|
| 笔记（权威数据） | `data/library/*.not` |
| 索引/缓存 | `data/` 下的 SQLite 与缓存文件，可由 `.not` 重建 |
| 设置 | `data/settings.json` |
| 加密凭据 | `data/secrets.json`（由系统安全存储加密；不是笔记内容） |
| 导出 | `data/exports/` |
| 历史版本 | `data/history/` |

`.not` 是 ZIP 包，包含 `manifest.json`、`blocks.jsonl`、`sources.jsonl`、`relations.jsonl`、`assets/` 与来源快照。没有 SQLite 也能读取笔记；删除索引不会丢失笔记。备份时请复制整个 `data/` 或 `data/library/`。`.not` 本身不提供密码学加密，请不要把它放到不受信任的公开位置。

---

## 从源码构建

要求 Windows 10/11 x64、Node.js 26.x（使用内置 `node:sqlite`）和 npm；首次安装需要网络。

```powershell
npm ci
npm run typecheck
npm test
npm run build

# 生成免安装目录版（Windows x64）
npm run package:dir

# 生成 NSIS 安装包（如果当前网络/环境可用）
npm run package
```

- 测试使用 Vitest（`--pool=threads`，适配本仓库环境）；`npm test` 已包含该参数。
- `npm run package:dir` 输出到 `dist-release/win-unpacked`。electron-builder 会打入 OCR 脚本、启动器、示例插件、许可证和公开文档，不主动包含开发目录。
- 若在开发终端启动 Electron，请先清除可能继承的 `ELECTRON_RUN_AS_NODE` 环境变量：

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
npm run dev
```

开发目录中的 `.data/`、`dist-*`、日志、截图、fixtures 与 spikes 属于开发材料，不进入发布包。发布清单见 [docs/RELEASE.md](docs/RELEASE.md)。

---

## 项目结构

```text
src/
  core/        # .not 读写、检索、复习、核验、测验、导入解析、导出、AI 协议、插件协议
  main/        # Electron 主进程：窗口、IPC、设置、资料库、安全边界、插件与 WorkBuddy 服务
  preload/     # contextBridge 白名单 API
  shared/      # 主进程/渲染进程共享类型
  renderer/    # React 界面
tests/          # Vitest 单元/集成测试
docs/           # 用户指南、架构、插件 API、安全、发布说明
examples/       # 公开示例插件（不进入开发包数据目录）
```

详细架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 已知限制

- 未提供代码签名证书；SmartScreen/智能应用控制提示无法在应用层消除。未实现自动更新。
- AI 输出质量不能形式化保证。整理、纠错、核验、联网搜题和主观评分必须由用户核对；模型/供应商变更可能改变结果。
- 本地语义索引（embedding + sqlite-vec）尚未实现；当前“语义检索”是 AI 关键词扩展 + 本地 FTS。
- 视频只读取公开字幕/简介或上传音频转写，不抽帧、不绕过会员/DRM；网页抓取受站点反爬和登录限制。
- 站点账号当前通过“设置 → 站点账号”手动添加 Cookie（可选 User-Agent），不提供内嵌浏览器自动登录窗口；Cookie 过期需手动更新。少数站点还会校验设备指纹/验证码，即使有 Cookie 也可能失败。
- PDF 数学公式增强依赖启发式检测 + 页面 OCR：数学公式以图片/矢量轮廓存在且文字层看似正常时可能无法自动识别；OCR 也可能把公式符号转错，请保留原 PDF 并人工核对。扫描件和复杂公式建议直接选择 AI OCR 与对应页码。
- HTTP 中转会让 API Key 以明文经过网络，仅建议连接你信任的本地或自建服务；HTTPS 仍推荐。OpenAI 兼容中转的差异（非标准响应、隐藏推理、限流）无法完全消除。
- 插件没有 OS 级沙箱；只安装可信插件。应用本身支持移除/禁用插件，但不会扫描恶意代码。
- WorkBuddy 的官方 OAuth 是机密客户端流程；没有服务端代理时，不能把 client secret 安全地内置于公开客户端。当前 BYO 适配需使用你自己的应用凭据，并按平台要求完成注册/审核。
- 本应用不提供法律、医疗或安全方面的专业结论；导入资料的使用权由用户自行确认。

---

## 参与贡献

欢迎提交 issue、插件示例、文档与代码改进。请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [docs/SECURITY.md](docs/SECURITY.md)。安全漏洞请不要在公开 issue 中披露 API Key、密钥、个人笔记或完整本机路径。

## 许可证

MIT © 2026 Zhixia contributors。
