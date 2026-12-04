# dsh-wxapp-preview — 小程序实时预览 DSH 插件

基于 [wxa-runner](https://github.com/open-wxa/wxa-runner)，在 DeepSeek Harness 右侧边栏（或系统浏览器）实时预览微信小程序：原生 / uni-app / Taro 均可，无需微信开发者工具。

## 安装

1. 克隆本仓库（或下载 ZIP 解压）：

   ```bash
   git clone https://github.com/ik-new/dsh-wxapp-preview.git
   ```

2. 安装运行时依赖（含一次性的毛玻璃补丁，postinstall 自动完成）：

   ```bash
   cd dsh-wxapp-preview/vendor && npm install
   ```

   国内网络慢可加 `--registry=https://registry.npmmirror.com`。

3. 把目录装进 DSH：设置 → 插件 → 添加插件 → 选择 `dsh-wxapp-preview` 目录；或对 AI 说「安装 <目录路径> 这个插件 bundle」。

4. 重启 DSH。若报「找不到 @open-wxa/wxa-runner-core」，说明第 2 步没做或失败。

## 使用

1. 构建出小程序产物：原生直接用项目目录；uni-app `npm run dev:mp-weixin`；Taro `npm run dev:weapp`。
2. 对话里说「预览这个小程序」，AI 会用 `wxa_preview` 工具扫描并启动。
3. 右侧边栏打开「小程序预览」标签，选项目、切页面、随时重载；也可以「在浏览器中打开」。

改代码后只要 dev watcher（或手动构建）产出新的 mp-weixin/weapp 目录，预览自动热更新。

进阶：对 AI 说「看看预览页现在渲染成什么样」或「帮我点一下预览里的下一步」——
`snapshot` / `interact` 两个 action 让模型读懂渲染结果并直接操作预览
（需「小程序预览」标签保持打开，详见 docs/DETAIL.md）。

详细说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 目录结构

```
index.js            宿主端：dev server 进程管理 + /wxa-preview/api/* + wxa_preview 工具
launch.js           子进程启动器：在独立 node 进程里跑 wxa-runner DevServer
client.js           客户端：右侧边栏「小程序预览」标签（iframe 手机壳 + 毛玻璃衬底）
tools/              毛玻璃 vendor 补丁本体与自动重放脚本（npm install 后自动打上）
cordis.patch.yml    bundle 声明
locale/             插件市场展示文案（en/zh）
icon.svg            插件图标
docs/DETAIL.md      详情页
vendor/             wxa-runner 依赖（npm 安装产物，node_modules 不入库）
```

MIT License。运行时核心为 open-wxa/wxa-runner（MIT）。
