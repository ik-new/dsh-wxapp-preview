# 小程序实时预览（wxa-preview）

在 DSH 里实时预览微信小程序，不用打开微信开发者工具。底层是开源项目 [wxa-runner](https://github.com/open-wxa/wxa-runner)：它把编译产物（app.json/wxml/wxss/js）直接跑在浏览器里，用官方基础库的执行环境渲染，改代码 → 重新构建 → 预览自动热更新。

## 支持的项目类型

| 类型 | 预览的目录（构建产物） |
| --- | --- |
| 原生小程序 | 项目根目录（含 app.json 的那层） |
| uni-app | `dist/dev/mp-weixin` 或 `dist/build/mp-weixin` |
| Taro | `dist/dev/weapp` 或 `dist/build/weapp` |

三种类型都要求先有构建产物。uni-app/Taro 建议开着各自的 dev watcher（如 `npm run dev:mp-weixin`），保存源码即重编，预览自动热更新。

## 使用方式

### 1. 让 AI 帮你（推荐）
对 AI 说一句即可，例如"预览这个小程序"。AI 会调用内置的 `wxa_preview` 工具：
- `scan`：扫描当前工作目录，自动识别原生/uni-app/Taro 构建产物；
- `start`：启动 dev server，返回 `http://localhost:<port>` 预览地址；
- 然后在右侧边栏打开「小程序预览」标签查看。

### 2. 手动
1. 把项目构建出小程序产物（uni-app：`npm run dev:mp-weixin`；Taro：`npm run dev:weapp`）。
2. 打开右侧边栏的「小程序预览」标签，点「扫描工作区」自动注册并启动；或让 AI 用 `wxa_preview` 的 `add`/`start` 指定目录。
3. 在侧栏里切换页面、重新载入、停止，或点「在浏览器中打开」用独立浏览器窗口看。

## 功能细节

- **多项目**：可同时注册多个项目的 dev server，侧栏左侧列表切换。
- **热更新**：runner 自带文件监听 + WebSocket 推送，构建产物变化即热更新或整页刷新，编译失败会在预览里红屏提示。
- **页面跳转**：小程序内部 `wx.navigateTo` 等路由 API 在预览里正常工作；侧栏页面下拉框只是快捷跳转。
- **自动恢复**：勾选「随 DSH 自动启动」的项目，在 DSH 重启或进程崩溃后自动拉起（崩溃重启有 30 秒退避，不会疯转）。闲置 3 小时的 server 自动停止。
- **基础库**：优先使用本机微信开发者工具安装的官方基础库；没有则用 wxa-runner 内置版本，因此不需要装开发者工具。

## 常见问题

- **预览是空白/报错 "找不到 @open-wxa/wxa-runner-core"**：插件目录下的 `vendor/` 依赖未安装。在插件目录执行 `cd vendor && npm install --registry=https://registry.npmmirror.com`；或在小程序项目里 `npm i -D wxa-runner`（插件也会顺着项目 node_modules 找）。
- **端口冲突**：dev server 默认从 3000 起自动找空闲端口，无需干预。
- **uni-app/Taro 改动没生效**：确认 dev watcher 还在跑；预览监听的是构建产物目录，不是源码目录。
- **样式/组件与真机不一致**：wxa-runner 跑的是官方基础库运行时，绝大多数场景一致；少数原生组件（map、video 等）能力受限，属于 runner 上游限制。
- **安全说明**：控制 API 只挂在 DSH 本地 Web 服务（`/wxa-preview/api/*`）且校验同源；dev server 只监听 localhost；`/__xapi__/ping|pages` 两个只读元数据端点允许本机跨源读取，仅用于侧栏探活与页面列表，不含代码内容。

## 已知限制

- 微信登录、支付、开放能力等真机 API 无法在浏览器预览里使用（runner 限制）。
- 侧栏「扫描工作区」按钮依赖 DSH 宿主感知会话工作目录，当前版本请在对话里让 AI 扫描（工具会自动取当前会话工作目录）。
- 预览基于构建产物，产物未重建时不会感知源码变化。

## 手机框周围的毛玻璃背景

预览页手机框两侧的玻璃面板由我们打给 vendor 运行时的一处小补丁实现：
`vendor/node_modules/@open-wxa/wxa-runner-core/dist/runtime/host.js` 末尾的
`wxa-preview fork patch` 块。它读取**当前小程序页面**渲染后的背景色（页面 iframe
与模拟器宿主页面同源，取色无障碍），把该色以 42% 不透明度叠在
`backdrop-filter: blur(30px)` 的玻璃层上，左右各一块、靠手机一侧用
`mask-image` 渐隐，每 900ms 跟随页面切换与窗口缩放重新取色。

整个补丁包在 `try/catch` 里，任何异常都只是退回原来的纯渐变底，不影响预览。
补丁本体存放在 `tools/glass-snippet.js`，由 `vendor/package.json` 的 postinstall
钩子（`node ../tools/apply-glass.mjs`）在每次 `cd vendor && npm install` 之后自动
追加到 `host.js` 末尾（幂等，已打过就跳过），所以重装依赖也不会丢。
手动重放：在插件目录执行 `node tools/apply-glass.mjs`。

## 让 AI 看见并操作预览页（snapshot / interact）

`wxa_preview` 工具除了管进程，还能**读懂当前渲染出来的页面、替你点按输入**：

- `action=snapshot`：把预览页渲染后的元素树读回来——每个节点带 ref 编号、
  标签、可见文本、坐标矩形，以及 tap/input 能力标记。AI 由此"看见"页面。
- `action=interact`：`tap`（ref 或 x/y 坐标）、`input`（往输入框填字）、
  `scroll`、`reload`。点击走的是模拟器自己的 mousedown→touch→tap 链路，
  小程序的 bindtap、表单、路由全都正常响应；你在侧栏里实时看它操作。

典型玩法："看看预览现在长什么样、有没有错位" → snapshot 后 AI 对着坐标检查；
"帮我把第一步下一步点完" → snapshot → tap → snapshot 循环推进。

**前提与边界**：桥的落点在侧栏标签——**「小程序预览」标签必须开着**（关了桥就
断，工具会明确报 `no-bridge` 而不是傻等）；快照是结构读取，不是像素截图；
ref 在下一次 snapshot 后作废；指令端到端约 1–3 秒（2 秒轮询 + 执行 + 回传）。
实现上侧栏页与模拟器跨源，所以指令由侧栏 `postMessage` 进模拟器宿主页面，由
host.js 末尾的另一段 fork 补丁（同 `tools/glass-snippet.js`，与毛玻璃同文件维护）
在同源的页面 iframe 里执行后原路返回。

## 致谢

核心运行时来自 [open-wxa/wxa-runner](https://github.com/open-wxa/wxa-runner)（MIT 协议）。本插件只做进程管理、侧栏 UI 和 AI 工具接线。
