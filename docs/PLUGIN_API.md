# 知匣插件接口（公开 API v1）

知匣的插件是放在数据目录 `plugins/<id>/` 下的本地 Node.js 脚本。插件通过一次性的
标准输入/标准输出 JSON 协议与主进程通信，不加载到渲染进程，也不直接访问 Notes
数据库或 `window.zhixia`。

> 安全提示：插件拥有当前 Windows 用户的权限，不是操作系统级沙箱。只安装你信任的
> 插件。知匣会剥离 API Key 等宿主环境变量、限制 20 秒执行时间和 1 MiB 输出，但不
> 能阻止插件自行联网、读取文件或保存内容。插件只在用户点击命令时启动。

## 目录结构

```text
<dataDir>/plugins/
  word-count/
    plugin.json        # 必需，公开清单
    main.mjs           # 入口之一，.js / .mjs / .cjs
    ...
```

`dataDir` 在设置页“本地数据”里可以查看；便携版是 `exe 同级/data`。安装插件时把整个
目录复制到 `plugins/` 下，然后点击“扩展”页的“刷新”。也可以在扩展页“打开插件目录”。
示例插件位于安装目录的 `resources/plugins-examples/word-count/`（源码仓库：
`examples/plugins/word-count/`），扩展页的“安装示例插件”会复制它。

## plugin.json

清单为严格 JSON 对象，不接受未知字段；最大 64 KiB。示例：

```json
{
  "id": "word-count",
  "name": "字数统计",
  "version": "1.0.0",
  "description": "统计当前笔记的中英文字符、词数、段落与预计阅读时间。",
  "author": "Zhixia",
  "homepage": "https://github.com/",
  "apiVersion": "1",
  "entry": "main.mjs",
  "commands": [
    {
      "id": "count",
      "title": "统计当前笔记字数",
      "description": "读取当前笔记，输出统计结果，并可在确认后追加到笔记。",
      "needsNote": true
    }
  ]
}
```

| 字段 | 规则 |
|---|---|
| `id` | 必须匹配 `^[a-z0-9][a-z0-9._-]{2,63}$`，且在 `plugins/` 下唯一 |
| `name` | 1–100 字符 |
| `version` | 语义化版本，例如 `1.0.0` |
| `description` / `author` | 各最多 500 / 100 字符 |
| `homepage` | 空字符串或 `http(s)://` URL |
| `apiVersion` | 目前必须为 `"1"` |
| `entry` | 相对插件目录的 `.js`/`.mjs`/`.cjs` 路径；只能使用 `/` 分隔，不能是绝对路径、含 `..` 或经过符号链接 |
| `commands` | 1–50 个命令，`id` 在插件内唯一；`title` 必填；`needsNote` 为 true 时必须有笔记上下文 |

## 调用协议

### 请求（stdin，一行 JSON 后关闭）

```json
{
  "apiVersion": "1",
  "action": "command",
  "commandId": "count",
  "context": {
    "note": {
      "id": "nt_...",
      "title": "笔记标题",
      "summary": "摘要",
      "metadata": { "subjects": ["数学"], "tags": ["示例"], "status": "needs_review", "types": ["detail_note"] },
      "text": "所有块压平后的纯文本",
      "blocks": [{ "id": "blk_...", "type": "paragraph", "text": "块文本" }]
    }
  }
}
```

`context.note` 只在调用方传入 `noteId` 且命令声明/允许需要笔记上下文时给出。
`needsNote` 为 true 的命令如果没传笔记会直接报错，不会启动子进程。插件上下文只是
笔记的只读副本，插件不能通过它修改笔记。

### 返回值（stdout，只允许一个 JSON 对象）

```json
{
  "ok": true,
  "message": "统计完成",
  "output": "汉字：120，词数：80，段落：4",
  "clipboard": "可选：复制到剪贴板",
  "appendText": "可选：追加为当前笔记末尾段落",
  "newNote": { "title": "可选：新笔记标题", "text": "可选：Markdown-lite 正文" }
}
```

- `ok:false` 时必须带非空 `error`，且不能带 `clipboard`/`appendText`/`newNote`。
- `newNote` 与 `appendText` 互斥。`appendText` 只能在带 `noteId` 时使用；`newNote`
  创建 `[插件]` 标签、待核对状态的详情笔记。
- `clipboard` 仅在 `ok:true` 时由主进程写入系统剪贴板。
- `output` 仅用于界面展示，不会写入笔记。
- 超过限制会被拒绝：标准输出和 `clipboard`/`output` 最多 100,000 字符，
  `appendText` 最多 50,000 字符，`newNote.text` 最多 200,000 字符，`message`/
  `error` 最多 2,000 字符。完整限制见 `src/core/plugins.ts` 的 `PLUGIN_LIMITS`。

请求与响应都走 stdout/stderr 之外的标准管道。**不要把调试信息写到 stdout**；需要
日志时写到 stderr（知匣会丢弃 stderr 内容，不把它当成错误信息）。单次命令默认
超时 20 秒，超时会终止子进程。

## 最小实现（Node.js）

```js
// main.mjs
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
const note = request.context?.note
const text = note?.text ?? ''
const chars = [...text.replace(/\s/g, '')].length
process.stdout.write(JSON.stringify({
  ok: true,
  output: `非空白字符：${chars}`,
  message: '统计完成'
}))
```

首行必须是单个 JSON；不要用 `console.log` 外的格式混入 stdout。使用 `console.error`
记录调试信息。插件入口只应处理 `action === "command"`。

## 安全与隐私边界

- 主进程启动插件时设置 `ELECTRON_RUN_AS_NODE=1`，只传递 `PATH`、`SystemRoot`、
  `TEMP`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`；不传递 API Key、模型配置、
  笔记路径等宿主秘密。
- `entry` 必须在插件目录内，逐级校验无符号链接，且必须是普通文件；清单、命令
  数量、输出和超时都有上限。错误信息不回显宿主的绝对路径。
- 插件进程的当前目录是插件目录，使用无 shell 的 `spawn`。
- 插件没有操作系统沙箱；安装前请审阅源码。知匣不会自动安装/自动执行社区插件，
  也不会把插件的返回值直接当作可信指令。

## 兼容性约定

- `apiVersion` 是破坏性协议版本；新增字段不会改变现有协议的含义，删除或改变
  字段语义时会提升版本。
- 命令 `id` 和插件 `id` 是稳定标识。插件升级时保留 `id`，不要复用别人的 `id`。
- 插件目录中的 README、示例与资源由插件作者维护；知匣只读取 `plugin.json` 与
  `entry`，不执行其他自动发现文件。
- 这不是完整的 Node.js 运行时沙箱；插件可以用 `node:` 模块。请把插件当成可执行
  的第三方软件来安装。
