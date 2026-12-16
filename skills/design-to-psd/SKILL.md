---
name: design-to-psd
description: 双引擎分层可编辑 PSD 生产技能：支持 (1) HTML/网页设计稿直转嵌套分组、带可编辑活文字层与独立图片层的 PSD（Playwright + ag-psd）；(2) AI 生成图、海报、扁平设计稿或截图自动拆层为 PSD（macOS 原生 Vision 多实例前景抠图 + 中英文 OCR 活文字重建 + OpenCV 多尺度背景补全 + ag-psd）；(3) 先调生图工具独立生成主视觉/icon/徽章/插画透明素材，再嵌入 HTML 排版或注入 PSD 输出高保真分层稿（禁止从整图硬裁剪 icon）。当用户要求出 PSD 网页设计稿、HTML 转 PSD、AI 生图拆图层转 PSD、海报/截图还原分层 PSD 时使用。
---

# Design to PSD（HTML + AI 扁平图双引擎分层 PSD）

本技能提供**纯本地、零 Figma 中转、免登录**的完整分层 PSD 生成与拆层管线，位于 `~/.dsh/skills/design-to-psd/`。

## 素材生产铁律：Icon / 视觉元素优先调用生图，禁止硬裁剪

制作或还原分层 PSD 时，页面或画面里用到的 **icon（3D 图标、质感/渐变/拟物/插画图标、品牌徽章）、贴纸、配图、插画、装饰元素、Hero 主视觉**：
1. **必须独立调用生图工具生成干净素材，严禁从整图/概念图里硬裁剪（crop）切片拼凑**：
   - **首选透明底直出**：调用 `codex_image_generate` 并传 `background: "transparent"`（提示词明确单物件居中、透明背景、无文字、留安全边距），直接产出边缘干净的透明 PNG 素材落盘到 `assets/`。
   - **备选单色底 + Vision 抠图**：使用 `agy_image`（或其他生图工具）生成纯白/纯色单一背景的独立素材，再用本机 Vision 抠图提取透明 PNG。
   - **仅极简线性功能小图标例外**：16–24px 纯单色 UI 导航/操作符号（如返回箭头、放大镜、关闭叉号）允许使用干净矢量 `<svg>`；凡是有视觉质感、立体感、品牌风格、插画感或装饰性的 icon 与配图，一律独立生图产出。
2. **禁止拿整张 AI 概念图去硬切小块充当 icon / 卡片 / 按钮**；`--crop-layer` 仅作为必须保留原图真实像素细节（如实拍商品、真实人像局部）时的兜底参数。

---

## 三种工作模式

### 模式 1：HTML / 网页设计稿 → 分层可编辑 PSD（推荐用于网页/落地页/结构化海报）
直接把高保真 HTML（本地文件或 URL）按语义区块编译成嵌套图层组的 `.psd`，同时输出透明底板层、独立 `<img>`/`<svg>` 层和 Photoshop **可双击编辑的活文字层**。

```bash
node ~/.dsh/skills/design-to-psd/scripts/html-to-psd.mjs <input.html|url> \
  --out <output.psd> \
  --out-dir <work_dir> \
  --width 1440 \
  --dpi 72 \
  --dpr 1
```

常用参数：
- `--width <px>`：视口宽度（网页常用 `1440` 或 `1920`）。
- `--height <px>`：可选固定高度，不传则自适应完整页面高度。
- `--selector <css>`：指定画布根容器（如海报用 `.poster`，此时自动采用元素自身宽高）。
- `--dpi 72`（Web 标准，默认 `dpr=1`，也可传 `--dpr 2` 出 Retina 2x）或 `--dpi 300`（印刷级，默认自动设 `dpr=3.125`）。
- `--no-images`：不把 `<img>`/`<svg>` 从区块底板中拆出。
- `--flat-groups`：关闭嵌套文件夹，平铺所有图层。

HTML 编写建议（让导出的 PSD 图层树最干净）：
- 给每个大区块加上 `data-psd-group="01_Header"` / `data-psd-group="02_Hero"`（不加也会自动按 `header`/`section`/`footer` 等语义节点分组）。
- **页面里用到的 icon、徽章、插画、卡片配图和主视觉，先用生图工具独立生成透明 PNG 放到 `assets/`，再通过 `<img>` 嵌入 HTML**，编译后会自动成为各自独立、可任意挪动/替换的无损图层。
- 纯背景装饰图形/大号描边水印可加 `data-psd-deco`，避免被拆成杂乱小图层。
- 避免大量使用 `background-clip: text` 给普通正文做渐变（渐变字会保留在底板栅格层，普通纯色文字会自动转为活文字层）。

---

### 模式 2：AI 生成图 / 扁平设计图 / 截图 → 自动拆层 PSD
把 AI 生成的海报、Banner、网页概念图或任意扁平图，通过 **macOS 原生 Vision 神经网络** 自动拆分为多实例前景透明主体 + 中英文可编辑活文字层 + **OpenCV 多尺度修补纯净背景** + 隐藏对齐参考层。

```bash
python3 ~/.dsh/skills/design-to-psd/scripts/image-to-psd.py <input.png|jpg> <out_dir> \
  --out <output.psd> \
  --dpi 72
```

常用参数：
- `--asset-layer "name|assets/icon.png|x0,y0,x1,y1|1.0|inpaint"`：**推荐用于独立 icon / 徽章 / 装饰元素替换**。先用生图工具按原图风格生成独立透明 PNG 素材，通过该参数等比居中置入目标坐标框，并默认自动把底图对应区域交给 OpenCV 修补擦净（第 5 段填 `keep` 可保留底图不擦除）。
- `--rerender-text`：使用本机系统字体重新渲染文字层预览像素（默认保留原图高清抗锯齿文字笔画作预览，同时写入可双击编辑的活文字引擎数据，兼顾零失真预览与 PS 活文字编辑）。
- `--no-inpaint-subject-text`：不对叠在主体上的文字区域做主体内修补。
- `--no-subjects` / `--no-ocr` / `--skip-auto`：按需关闭自动前景抠图或自动 OCR。
- `--crop-layer "name|x0,y0,x1,y1|foreground|1.0"`：**仅作实拍主体/人像局部兜底**（支持 `foreground` GrabCut、`ellipse`、`soft-rect`、`rect`；内置防矩形切片质检，禁止用来硬裁剪 icon 或切块；必要时可用 `--allow-rect-slices` 放行）。
- `--text-layer "name|文案|x,y|36|pingfang|24,24,27|left"`：追加手动活文字层。

---

### 模式 3：混合终极流（AI 独立生素材 + HTML 精密排版 → 网页 PSD）
当用户要「视觉冲击力很强的网页 / 海报 PSD 设计稿」时：
1. **先按清单逐个生图产素材**：用生图工具（优先 `codex_image_generate` `background: "transparent"`，或 `agy_image` + Vision 抠透明底）分别生成 Hero 主视觉、特性 icon、3D 物件、徽章或插画，全部以独立透明 PNG 落盘到 `assets/`；**不要只生一张整图再去裁剪**；
2. 若个别素材（如主视觉场景）带背景需要单独抠出前景，可跑模式 2（带 `--no-ocr --no-psd`）用 macOS Vision 提取透明 PNG；
3. 将所有独立素材通过 `<img>` 嵌入高保真 HTML 网页设计稿（标好 `data-psd-group`），跑模式 1 一键产出视觉拉满且每个 icon/配图/文字都独立可编辑的 `.psd`。

---

## 二次精修（Manifest 驱动重编译）
两种模式都会在输出目录生成 `layer_manifest.json` 和 `layers/*.png`。视觉检查后若需要调层顺序、替换独立生图素材、改文字内容/颜色/字号、删噪点图层或改组名，只需编辑 `layer_manifest.json`，然后 1 秒重编 PSD：

```bash
node ~/.dsh/skills/design-to-psd/scripts/manifest-to-psd.mjs <out_dir>/layer_manifest.json <output.psd>
```

## 交付与质检硬规则
1. **素材来源合规**：页面/画面中的视觉 icon、徽章、插画与主视觉必须为独立生图产出的干净素材（或极简 16–24px 纯单色线性 `<svg>`），禁止从整图硬裁剪拼凑。
2. **必须检查输出报告**：确认 `Verified` 行里的画布尺寸、PPI、图层数、活文字层数正确，且无 `transform mismatch` 警告。
3. **必须肉眼视觉验收**：用 `read_image` 查看生成的 `preview.png`（图片拆层模式还应抽查 `background_clean.png` 和 `subject_01.png`），确认无明显抠图残缺、错位或整块矩形切片后再交付。
4. **如实说明边界**：交付图片拆层 PSD 时，简短说明哪些层是自动提取的活文字层、哪些是独立生图置入层、哪些是 Vision 抠出的位图主体层与 OpenCV 修补背景层；隐藏的 `reference_hidden` 层默认保留在顶部方便设计师开关核对。
5. **字号与 DPI 铁律（已在 `psd-utils.mjs` 内置）**：Photoshop 文字渲染像素 = `fontSizePt × (PPI / 72)`；`S = PPI / 72`，`boxBounds` 单位为 `pt`（像素 ÷ S）。切勿把 300 DPI 下的 `transform` 缩放写成 1。
