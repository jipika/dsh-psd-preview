# dsh-psd-preview

DeepSeek Harness（DSH `0.3.x`）右侧边栏极简 PSD / PSB 预览插件，零运行时外部依赖。

## 功能

- 在右侧文件树或聊天文件引用中点击 `.psd` / `.psb`，直接在侧边栏原位渲染。
- 默认显示 Photoshop 保存的无损合成图（`psd.canvas`）；文件无合成图或手动开关图层时自动切换为浏览器内图层实时合成（支持透明度、混合模式、图层蒙版与嵌套分组）。
- 顶部轻量工具条：画布尺寸 / 色彩模式 / 位深 / 体积显示、适应/缩放（支持 `Cmd/Ctrl + 滚轮` 与拖拽平移）、棋盘格 / 深色 / 浅色底切换、可折叠图层面板（含文字层一键复制）。
- 宿主路由 `/api/psd-preview.file` 复用官方 `workspaceFiles.readBytes` 分块流式读取（默认上限 256 MB），支持工作区内外文件并自动对接 DSH 文件变更刷新。

## 构建与测试

```bash
node scripts/build.mjs
pnpm test
```
