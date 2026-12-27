# 发布说明：知匣 1.1.0

- 发布版本：`1.1.0`
- 平台：Windows 10/11 x64
- 构建日期：2026-12-26
- 形式：免安装便携版（ZIP），同时提供 NSIS 安装包配置
- 许可证：MIT
- 代码签名：**未签名**（没有受信任的代码签名证书）

## 安装与首次启动

1. 下载发布 ZIP，**完整解压**到一个普通可写文件夹；不要在压缩软件中直接运行。
2. 双击 `zhixia.exe`。它是原生启动器，会清除可能继承的 `ELECTRON_RUN_AS_NODE`、定位同目录的 `zhixia-app.exe`，优先以正常 Chromium 沙箱启动；若检测不到进程，会自动以兼容模式重试（会降低 Chromium 沙箱强度）。
3. `启动知匣.cmd` 仍作为等价备用入口；也可以手动使用 `启动知匣-兼容模式.cmd`（`--no-sandbox --disable-gpu`）。
4. 首次启动会创建 `data/`；笔记位于 `data/library/*.not`，导出位于 `data/exports/`。
5. 默认是演示模式（Mock，不联网）。在“设置”里配置 DeepSeek/OpenAI 兼容 Provider 后才会发起真实 AI 请求。

Windows 可能显示“Windows 保护了你的电脑”或“未知发布者”。这是因为包未签名，无法靠应用代码消除；请确认来源后按系统提示处理。不要把系统安全功能关闭来运行应用。

## 发布包内容

- `zhixia.exe`（原生启动器）、`zhixia-app.exe`（Electron 应用）、`resources/app.asar`
- `resources/ocr/local-ocr-script.ps1`
- `resources/plugins-examples/word-count/`：公开示例插件
- `启动知匣.cmd`、`启动知匣-兼容模式.cmd`
- `使用说明.txt`
- `docs/README.md`、`LICENSE`
- `docs/PLUGIN_API.md`、`docs/SECURITY.md`、`docs/RELEASE.md`、`docs/USER_GUIDE.md`、`docs/ARCHITECTURE.md`
- `CHANGELOG.md`、`CONTRIBUTING.md`
- 不包含 `.data/`、测试数据、API Key、OAuth 令牌、日志、截图、旧构建或第三方 OAuth client_secret

## 校验

本次交付的 ZIP 文件名为 `zhixia-win-x64-1.1.0.zip`。为避免 ZIP 内的发布说明反向影响自身哈希，
ZIP 的大小与 SHA-256 记录在发布页随附的 `SHA256SUMS.txt` 中；校验命令：

```powershell
Get-FileHash .\zhixia-win-x64-1.1.0.zip -Algorithm SHA256
```

构建与验证基线：Electron 45.8.2、Windows x64、40 个测试文件 / 645 项测试通过、TypeScript 类型检查通过、`electron-vite` 生产构建通过。发布前从干净 `dist-release\win-unpacked` 启动并验证核心界面、原生 `.exe` 启动器、插件 API、站点账号设置与 WorkBuddy 配置入口；真实中转 Provider 使用用户提供的 OpenAI 兼容网关做过连接与出题验证。

## 1.1.0 主要变化

### 导入与阅读
- 原生 Windows 启动器 `zhixia.exe`，afterPack 自动安装，支持正常沙箱优先和兼容模式自动回退。
- 支持需要登录的站点：设置页管理站点 Cookie/域名/User-Agent，按站点范围发送并加密存储；遇到 401/403 给出可操作提示。
- PDF 数学公式页：对文字层损坏/公式符号密集的页面渲染后 OCR，支持页码范围与 AI/本地 OCR 兜底；AI 输入默认不截断。
- 本地 Windows OCR 用于图片、Word 内嵌图和扫描/公式页兜底；不再强制截断前 15000 字。

### AI 与中转
- OpenAI 兼容中转支持 HTTP（明确警告明文风险）与“推理强度”设置；中转默认低推理，减少隐藏推理耗尽输出导致的空内容/超时。
- 测试连接使用更大输出预算，并对推理模型返回空内容的情况自动提高预算重试一次。
- 真实 OpenAI 兼容中转链路已用 `GLM-5.3-Flash` 风格接口验证连接与出题。

### 学习与导出
- 记录最近 200 次测验成绩（模式、题型、得分、趋势）和每篇笔记最近一次核验报告，可在 UI 中重新打开。
- Word/PDF 三套导出模板：标准、学习、试卷；PDF 打印边距与模板同步。
- 导出默认保存到 `data/exports/`，解决下载目录权限导致“无法保存测验 HTML”的问题；仍使用系统保存对话框允许用户选择位置。

### 扩展、账号与安全
- 公开插件 API v1（清单、JSON 管道协议、权限/超时/输出限制、示例插件）与扩展管理页。
- WorkBuddy 开放平台 / WorkBuddy Code 的 BYO OAuth 适配与设置 UI（不内置 client secret）。
- 发布安全加固：导航/权限/IPC/CSP/密钥清理、默认沙箱启动器、旧数据清理规范。

## 已知限制和未验证项

1. **代码签名/自动更新**：没有签名证书，Windows 可能拦截；不提供自动更新器。
2. **WorkBuddy 账号**：知匣没有 WorkBuddy 官方分配的 client_id；不能保证任意 WorkBuddy 账号可直接登录。官方文档要求授权码服务端交换和平台应用审批；当前实现使用用户自建应用的凭据与本机回环回调，需自行在 WorkBuddy 控制台登记回调地址并处理平台规则。不得在公开客户端内置 client_secret。
3. **站点账号**：当前通过手动粘贴 Cookie 添加账号，不提供内嵌浏览器自动登录；Cookie 过期需手动更新；个别站点会额外要求验证码/设备校验，即使带 Cookie 也可能失败。
4. **AI 服务**：默认只验证过 Mock 和指定中转；不同 OpenAI 兼容服务的差异（非标准响应、隐藏推理、限流）无法完全消除，费用与输出质量取决于用户账号和模型。
5. **PDF 数学公式**：增强依赖启发式检测与页面 OCR；公式以图片/矢量轮廓存在且文字层正常时可能无法自动识别，OCR 也可能转错符号；请保留原 PDF 并人工核对。
6. **插件安全**：插件是本地 Node.js 子进程，不是 OS 沙箱；只有用户手动安装和运行时才执行。安装前请审阅源码。
7. **语义检索**：`AI 语义检索`是模型关键词扩展 + 本地 FTS，不是本地 embedding/向量索引。
8. **站点和视频**：抓取遵守 robots/公开可访问范围；登录、付费墙、DRM、无字幕视频可能失败，应用不会绕过限制。
9. **数据加密**：`.not` 文件本身未做密码学加密；敏感笔记请自行保护数据目录。

## 从源码构建发布包

```powershell
npm ci
npm run typecheck
npm test
npm run build
npm run package:dir
```

打包输出：`dist-release/win-unpacked/`。原生启动器由 `npm run build:launcher` 生成，`afterPack` 会交换 `zhixia-app.exe`/`zhixia.exe` 命名。正式 ZIP 不应包含 `data/`。发布前请按 [docs/SECURITY.md](SECURITY.md) 的发布卫生清单检查。

## 支持与问题报告

提交 issue 时请提供版本号、系统版本、复现步骤与错误信息；不要附带 API Key、OAuth 密钥、站点 Cookie、个人笔记、真实用户数据或完整本机路径。安全问题请走私密渠道。
