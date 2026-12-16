# dsh-psd-preview

DeepSeek Harness（DSH `0.3.x`）右侧边栏 PSD / PSB 预览插件，内置 **`design-to-psd`** 双引擎分层可编辑 PSD 生成与拆层技能。

## 功能

### 1. 右侧边栏 PSD / PSB 原位预览
- 在右侧文件树或聊天文件引用中点击 `.psd` / `.psb`，直接在侧边栏原位渲染。
- 默认显示 Photoshop 保存的无损合成图（`psd.canvas`）；文件无合成图或手动开关图层时自动切换为浏览器内图层实时合成（支持透明度、混合模式、图层蒙版与嵌套分组）。
- 顶部轻量工具条：画布尺寸 / 色彩模式 / 位深 / 体积显示、适应/缩放（支持 `Cmd/Ctrl + 滚轮` 与拖拽平移）、棋盘格 / 深色 / 浅色底切换、可折叠图层面板（含文字层一键复制）。
- 宿主路由 `/api/psd-preview.file` 复用官方 `workspaceFiles.readBytes` 分块流式读取（默认上限 256 MB），支持工作区内外文件并自动对接 DSH 文件变更刷新。

### 2. 内置 `design-to-psd` 分层 PSD 生产技能
安装插件后自动通过 DSH `ctx.skills.register()` 注册内置技能 `design-to-psd`（无额外常驻工具开销，按需触发）：

- **模式 1（HTML → 分层可编辑 PSD）**：`skills/design-to-psd/scripts/html-to-psd.mjs`，基于 `playwright-core` + `ag-psd`，将 HTML/网页设计稿编译为嵌套分组、独立图片层与 Photoshop 可双击编辑活文字层的 `.psd`（跨平台，自动复用本机 Chrome / Chromium / Edge 或 Playwright 浏览器缓存）。
- **模式 2（AI 图 / 海报 / 截图 → 自动拆层 PSD）**：`skills/design-to-psd/scripts/image-to-psd.py`，基于 macOS 原生 Vision（首次运行自动 `swiftc` 编译 `vision_decompose.swift` 并缓存到 `~/.dsh/cache/dsh-psd-preview/`）+ OpenCV 多尺度背景补全 + `ag-psd`，拆分前景主体、中英文活文字层与干净背景层。
  - 环境要求：macOS（含 Xcode Command Line Tools `swiftc`）+ Python 3（`opencv-python`、`numpy`、`Pillow`）。非 macOS 环境不影响侧栏预览与模式 1。
- **二次精修**：`skills/design-to-psd/scripts/manifest-to-psd.mjs`，修改 `layer_manifest.json` 后 1 秒重编 `.psd`。

## 安装

```bash
dsh plugin add dsh-psd-preview
```

## 构建与测试

```bash
node scripts/build.mjs
pnpm test
```
