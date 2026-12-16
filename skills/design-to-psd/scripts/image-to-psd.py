#!/usr/bin/env python3
"""
Dual-mode Image / AI-Design to Layered Editable PSD Engine.
Uses native macOS Vision (multi-instance foreground segmentation + CJK/Latin OCR),
OpenCV multi-scale inpainting for clean background reconstruction, and ag-psd for
layered PSD output with live editable text layers.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SCRIPT_DIR = Path(__file__).resolve().parent
SKILL_ROOT = SCRIPT_DIR.parent
VISION_SWIFT = SCRIPT_DIR / "vision_decompose.swift"
CACHE_DIR = Path(
    os.environ.get("DSH_PSD_CACHE_DIR")
    or (Path.home() / ".dsh" / "cache" / "dsh-psd-preview")
)
VISION_BIN = CACHE_DIR / "vision_decompose"
MANIFEST_TO_PSD = SCRIPT_DIR / "manifest-to-psd.mjs"

FONT_CANDIDATES = {
    "pingfang": [
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/PingFang.ttc",
    ],
    "heiti": [
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
    ],
    "songti": [
        "/System/Library/Fonts/Supplemental/Songti.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
    ],
    "helvetica": [
        "/System/Library/Fonts/HelveticaNeue.ttc",
        "/System/Library/Fonts/SFNS.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    ],
    "times": [
        "/System/Library/Fonts/Supplemental/Times New Roman.ttf",
        "/System/Library/Fonts/Times.ttc",
    ],
}


def slug(value: str, fallback: str = "layer") -> str:
    s = re.sub(r"[\s/\\:*?\"<>|]+", "_", str(value or "")).strip("_")
    return s[:40] or fallback


def parse_box(value: str) -> tuple[int, int, int, int]:
    parts = [int(float(p.strip())) for p in value.split(",")]
    if len(parts) != 4:
        raise ValueError(f"Expected x0,y0,x1,y1, got {value!r}")
    return tuple(parts)  # type: ignore


def parse_point(value: str) -> tuple[int, int]:
    parts = [int(float(p.strip())) for p in value.split(",")]
    if len(parts) != 2:
        raise ValueError(f"Expected x,y, got {value!r}")
    return tuple(parts)  # type: ignore


def parse_rgb(value: str) -> tuple[int, int, int]:
    parts = [int(float(p.strip())) for p in value.split(",")]
    if len(parts) != 3:
        raise ValueError(f"Expected r,g,b, got {value!r}")
    return tuple(max(0, min(255, p)) for p in parts)  # type: ignore


def ensure_vision_binary() -> Path:
    if sys.platform != "darwin":
        raise RuntimeError(
            "image-to-psd Vision engine requires macOS (Apple Vision framework). "
            "Use html-to-psd.mjs or pass --skip-auto on non-macOS systems."
        )
    VISION_BIN.parent.mkdir(parents=True, exist_ok=True)
    need_build = not VISION_BIN.exists()
    if not need_build and VISION_SWIFT.exists():
        if VISION_SWIFT.stat().st_mtime > VISION_BIN.stat().st_mtime:
            need_build = True
    if need_build:
        print(f"Compiling native macOS Vision engine -> {VISION_BIN} ...")
        try:
            subprocess.run(
                ["swiftc", "-O", str(VISION_SWIFT), "-o", str(VISION_BIN)],
                check=True,
            )
        except FileNotFoundError as exc:
            raise RuntimeError(
                "swiftc not found. Install Xcode Command Line Tools (`xcode-select --install`) "
                "to compile the macOS Vision helper."
            ) from exc
    return VISION_BIN


def choose_font(name: str, size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    key = (name or "").lower().strip()
    candidates: list[str] = []
    if Path(name).exists():
        candidates.append(name)
    if key in FONT_CANDIDATES:
        candidates.extend(FONT_CANDIDATES[key])
    else:
        if bold:
            candidates.extend([
                "/System/Library/Fonts/STHeiti Medium.ttc",
                "/System/Library/Fonts/Hiragino Sans GB.ttc",
                "/System/Library/Fonts/PingFang.ttc",
            ])
        else:
            candidates.extend([
                "/System/Library/Fonts/PingFang.ttc",
                "/System/Library/Fonts/Hiragino Sans GB.ttc",
                "/System/Library/Fonts/STHeiti Light.ttc",
            ])

    for p in candidates:
        if Path(p).exists():
            try:
                idx = 0
                if p.endswith("HelveticaNeue.ttc"):
                    idx = 1 if bold else 0
                elif p.endswith("Hiragino Sans GB.ttc"):
                    idx = 2 if bold else 0
                elif p.endswith("PingFang.ttc"):
                    idx = 2 if bold else 0
                return ImageFont.truetype(p, max(8, int(size)), index=idx)
            except Exception:
                try:
                    return ImageFont.truetype(p, max(8, int(size)))
                except Exception:
                    continue
    return ImageFont.load_default()


def has_cjk(text: str) -> bool:
    return bool(re.search(r"[\u4e00-\u9fff]", text or ""))


def sample_text_color_and_mask(rgb_arr: np.ndarray, box: tuple[int, int, int, int]):
    """
    Separate text strokes from local background inside box using border-color distance + Otsu thresholding.
    Returns: (rgb_tuple, stroke_mask_full_crop_bool, stroke_density_float)
    """
    h_img, w_img = rgb_arr.shape[:2]
    x0, y0, x1, y1 = box
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(w_img, x1), min(h_img, y1)
    if x1 <= x0 or y1 <= y0:
        return (24, 24, 27), np.zeros((1, 1), dtype=np.uint8), 0.2

    crop = rgb_arr[y0:y1, x0:x1].astype(np.float32)

    # Sample background color from a 3px ring outside the box
    pad = 4
    ox0, oy0 = max(0, x0 - pad), max(0, y0 - pad)
    ox1, oy1 = min(w_img, x1 + pad), min(h_img, y1 + pad)
    outer = rgb_arr[oy0:oy1, ox0:ox1]
    ring_pixels = []
    if y0 > oy0:
        ring_pixels.append(outer[: y0 - oy0, :].reshape(-1, 3))
    if oy1 > y1:
        ring_pixels.append(outer[y1 - oy0 :, :].reshape(-1, 3))
    if x0 > ox0:
        ring_pixels.append(outer[:, : x0 - ox0].reshape(-1, 3))
    if ox1 > x1:
        ring_pixels.append(outer[:, x1 - ox0 :].reshape(-1, 3))

    if ring_pixels:
        ring = np.concatenate(ring_pixels, axis=0)
        bg_med = np.median(ring, axis=0).astype(np.float32)
    else:
        bg_med = np.median(crop.reshape(-1, 3), axis=0).astype(np.float32)

    # Color distance from local background ring
    dist = np.linalg.norm(crop - bg_med[None, None, :], axis=2)
    max_d = float(dist.max()) if dist.size else 1.0
    if max_d < 8.0:
        # Fallback to luminance contrast
        gray = cv2.cvtColor(crop.astype(np.uint8), cv2.COLOR_RGB2GRAY)
        _, mask = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        if np.mean(mask > 0) > 0.55:
            mask = 255 - mask
    else:
        norm_d = np.clip((dist / max_d) * 255.0, 0, 255).astype(np.uint8)
        _, mask = cv2.threshold(norm_d, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)

    fg_pixels = crop[mask > 0]
    if fg_pixels.shape[0] < 4:
        # Take top 20% farthest pixels
        thresh = np.percentile(dist, 80)
        mask = (dist >= thresh).astype(np.uint8) * 255
        fg_pixels = crop[mask > 0]

    if fg_pixels.shape[0] > 0:
        # Use 60th-percentile-by-distance subset to avoid antialiased edge mixing with background
        fg_dists = dist[mask > 0]
        core_cut = np.percentile(fg_dists, 45)
        core_pixels = fg_pixels[fg_dists >= core_cut]
        if core_pixels.shape[0] > 0:
            fg_rgb = np.median(core_pixels, axis=0)
        else:
            fg_rgb = np.median(fg_pixels, axis=0)
    else:
        fg_rgb = np.array([24, 24, 27], dtype=np.float32)

    rgb = tuple(int(max(0, min(255, round(v)))) for v in fg_rgb)
    density = float(np.mean(mask > 0))

    # Build smooth anti-aliased alpha matte from color distance (zero halo, preserves multi-color text!)
    fg_dist = float(np.linalg.norm(fg_rgb - bg_med))
    if fg_dist >= 12.0:
        low_cut = max(6.0, fg_dist * 0.14)
        high_cut = max(low_cut + 8.0, fg_dist * 0.72)
        soft_alpha = np.clip((dist - low_cut) / (high_cut - low_cut), 0.0, 1.0)
        soft_alpha_u8 = (soft_alpha * 255.0).astype(np.uint8)
    else:
        soft_alpha = cv2.GaussianBlur(mask, (3, 3), 0.5).astype(np.float32) / 255.0
        soft_alpha_u8 = (soft_alpha * 255.0).astype(np.uint8)

    # Un-premultiply foreground color against local background to preserve multi-color highlights without dark/light halos
    a_safe = np.maximum(soft_alpha, 0.25)[..., None]
    recovered_rgb = (crop - (1.0 - soft_alpha[..., None]) * bg_med[None, None, :]) / a_safe
    recovered_rgb = np.clip(np.round(recovered_rgb), 0, 255).astype(np.uint8)

    return rgb, mask, soft_alpha_u8, recovered_rgb, density


def multi_scale_inpaint(rgb_arr: np.ndarray, mask_u8: np.ndarray) -> np.ndarray:
    """
    Reconstruct clean background under removed subjects and text.
    Small holes use direct TELEA inpainting; large holes use coarse-to-fine blending
    to prevent stretching artifacts.
    """
    h, w = rgb_arr.shape[:2]
    if np.count_nonzero(mask_u8) == 0:
        return rgb_arr.copy()

    bgr = cv2.cvtColor(rgb_arr, cv2.COLOR_RGB2BGR)
    mask_bin = (mask_u8 > 20).astype(np.uint8) * 255

    # Check if there are large holes (> 4% of image width in radius)
    dist_inside = cv2.distanceTransform(mask_bin, cv2.DIST_L2, 5)
    max_radius = float(dist_inside.max())

    if max_radius <= 24:
        repaired = cv2.inpaint(bgr, mask_bin, 5, cv2.INPAINT_TELEA)
        return cv2.cvtColor(repaired, cv2.COLOR_BGR2RGB)

    # Coarse pass at 1/4 resolution for smooth global background structure
    scale = 0.25 if max(w, h) >= 800 else 0.5
    sw, sh = max(32, int(w * scale)), max(32, int(h * scale))
    small_bgr = cv2.resize(bgr, (sw, sh), interpolation=cv2.INTER_AREA)
    small_mask = cv2.resize(mask_bin, (sw, sh), interpolation=cv2.INTER_NEAREST)
    small_mask = cv2.dilate(small_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    coarse = cv2.inpaint(small_bgr, small_mask, 7, cv2.INPAINT_TELEA)
    coarse = cv2.GaussianBlur(coarse, (0, 0), 2.5)
    coarse_up = cv2.resize(coarse, (w, h), interpolation=cv2.INTER_CUBIC)

    # Fine pass around edges using TELEA on original resolution
    fine = cv2.inpaint(bgr, mask_bin, 6, cv2.INPAINT_TELEA)

    # Blend: near hole boundary use fine pass; deep inside large hole transition smoothly to coarse pass
    alpha_coarse = np.clip((dist_inside - 10.0) / 35.0, 0.0, 1.0)[..., None]
    blended = (fine.astype(np.float32) * (1.0 - alpha_coarse) + coarse_up.astype(np.float32) * alpha_coarse).astype(np.uint8)

    # Keep unmasked pixels untouched
    out_bgr = np.where(mask_bin[..., None] > 0, blended, bgr)
    return cv2.cvtColor(out_bgr, cv2.COLOR_BGR2RGB)


def render_text_crop(text: str, box_w: int, box_h: int, font_size: int, rgb: tuple[int, int, int], bold: bool, font_name: str = "pingfang", align: str = "left") -> Image.Image:
    pad = max(8, int(font_size * 0.35))
    cw = max(16, box_w + pad * 2)
    ch = max(16, box_h + pad * 2)
    img = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    font = choose_font(font_name, font_size, bold=bold)

    lines = text.replace("\\n", "\n").split("\n")
    line_h = int(font_size * 1.25)
    y = pad
    for line in lines:
        bbox = draw.textbbox((0, 0), line or " ", font=font)
        tw = bbox[2] - bbox[0]
        if align == "center":
            x = max(pad, (cw - tw) // 2)
        elif align == "right":
            x = max(pad, cw - pad - tw)
        else:
            x = pad
        draw.text((x, y - bbox[1]), line, font=font, fill=(*rgb, 255))
        y += line_h
    return img


def tight_crop_rgba(img: Image.Image, alpha_threshold: int = 2):
    arr = np.array(img)
    ys, xs = np.where(arr[..., 3] > alpha_threshold)
    if ys.size == 0 or xs.size == 0:
        return None
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    return img.crop((x0, y0, x1, y1)), x0, y0


def validate_manual_crops(crop_specs: list[str], canvas_size: tuple[int, int], allow_rect_slices: bool):
    if allow_rect_slices or not crop_specs:
        return
    width, height = canvas_size
    canvas_area = width * height
    rect_area = 0
    rect_count = 0
    problems = []
    for spec in crop_specs:
        fields = spec.split("|")
        if len(fields) < 3:
            continue
        name, box, mask = fields[0], parse_box(fields[1]), fields[2]
        w, h = max(0, box[2] - box[0]), max(0, box[3] - box[1])
        ratio = (w * h) / canvas_area if canvas_area else 0
        if mask in {"rect", "soft-rect"}:
            rect_count += 1
            rect_area += w * h
            if ratio > 0.12:
                problems.append(f"{name}: {mask} crop covers {ratio:.1%} of canvas")
            if w / width > 0.60 and h / height > 0.08:
                problems.append(f"{name}: wide rectangular slice band")
    if rect_count > 4 or (canvas_area and rect_area / canvas_area > 0.28):
        problems.append("too much rectangular slicing")
    if problems:
        raise SystemExit(
            "Anti-slicing QA failed (avoid cutting the flat image into rectangular tiles):\n  - "
            + "\n  - ".join(problems)
            + "\nUse foreground/ellipse masks or pass --allow-rect-slices explicitly."
        )


def manual_crop_layer(source: Image.Image, box: tuple[int, int, int, int], mask_kind: str, opacity: float = 1.0):
    crop = source.crop(box).convert("RGBA")
    w, h = crop.size
    if mask_kind == "rect":
        mask = Image.new("L", (w, h), 255)
    elif mask_kind == "soft-rect":
        mask = Image.new("L", (w, h), 0)
        pad = max(6, int(min(w, h) * 0.05))
        ImageDraw.Draw(mask).rounded_rectangle((pad, pad, w - pad, h - pad), radius=pad, fill=255)
        mask = mask.filter(ImageFilter.GaussianBlur(pad))
    elif mask_kind == "ellipse":
        mask = Image.new("L", (w, h), 0)
        ImageDraw.Draw(mask).ellipse((0, 0, w, h), fill=255)
        mask = mask.filter(ImageFilter.GaussianBlur(max(3, int(min(w, h) * 0.03))))
    elif mask_kind == "foreground":
        # OpenCV GrabCut inside cropped region for clean local foreground extraction
        rgb = np.array(crop.convert("RGB"))
        gc_mask = np.zeros((h, w), np.uint8)
        pad_x, pad_y = max(2, int(w * 0.05)), max(2, int(h * 0.05))
        rect = (pad_x, pad_y, max(1, w - pad_x * 2), max(1, h - pad_y * 2))
        bgd, fgd = np.zeros((1, 65), np.float64), np.zeros((1, 65), np.float64)
        try:
            cv2.grabCut(cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), gc_mask, rect, bgd, fgd, 4, cv2.GC_INIT_WITH_RECT)
            bin_mask = np.where((gc_mask == cv2.GC_FGD) | (gc_mask == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)
            bin_mask = cv2.GaussianBlur(bin_mask, (3, 3), 0.8)
            mask = Image.fromarray(bin_mask, "L")
        except Exception:
            mask = Image.new("L", (w, h), 255)
    else:
        raise ValueError(f"Unknown mask kind: {mask_kind}")

    if opacity < 1.0:
        mask = mask.point(lambda p: int(p * opacity))
    crop.putalpha(mask)
    return crop


def compose_preview_from_manifest(out_dir: Path, manifest: dict) -> Image.Image:
    canvas = Image.new("RGBA", (manifest["width"], manifest["height"]), (255, 255, 255, 255))

    def draw_nodes_bottom_up(nodes):
        for node in reversed(nodes):
            if node.get("visible", True) is False:
                continue
            if node.get("type") == "group" or "children" in node:
                draw_nodes_bottom_up(node.get("children", []))
                continue
            f = node.get("file")
            if not f:
                continue
            p = Path(f) if Path(f).is_absolute() else out_dir / f
            if not p.exists():
                continue
            im = Image.open(p).convert("RGBA")
            op = float(node.get("opacity", 1.0))
            if op < 1.0:
                im.putalpha(im.getchannel("A").point(lambda a: int(a * op)))
            lx = int(node.get("left", 0))
            ly = int(node.get("top", 0))
            canvas.alpha_composite(im, (lx, ly))

    draw_nodes_bottom_up(manifest.get("layers", []))
    return canvas


def main():
    parser = argparse.ArgumentParser(
        description="Decompose a flat / AI-generated image into a layered editable PSD (macOS Vision + OpenCV + ag-psd)."
    )
    parser.add_argument("source", help="Input flat image path (PNG/JPG/WebP)")
    parser.add_argument("out_dir", help="Output directory for layers/, preview.png, layer_manifest.json, and .psd")
    parser.add_argument("--out", "-o", default=None, help="Optional explicit output .psd path")
    parser.add_argument("--dpi", type=int, default=72, help="Output PSD resolution in PPI (default: 72)")
    parser.add_argument("--no-subjects", action="store_true", help="Skip automatic Vision subject segmentation")
    parser.add_argument("--no-ocr", action="store_true", help="Skip automatic Vision text OCR")
    parser.add_argument("--skip-auto", action="store_true", help="Skip both automatic Vision subjects & OCR (manual layers only)")
    parser.add_argument("--rerender-text", action="store_true", help="Re-render OCR text preview pixels using system font instead of extracting exact anti-aliased source strokes")
    parser.add_argument("--no-inpaint-subject-text", action="store_true", help="Do not inpaint OCR text strokes overlapping extracted subjects")
    parser.add_argument("--crop-layer", action="append", default=[], help="Manual crop (fallback for photographic subjects only): name|x0,y0,x1,y1|mask(foreground|ellipse|soft-rect|rect)|opacity")
    parser.add_argument("--asset-layer", action="append", default=[], help="Generated transparent PNG asset: name|asset.png|x0,y0,x1,y1|opacity(default:1.0)|inpaint(inpaint|keep,default:inpaint)")
    parser.add_argument("--text-layer", action="append", default=[], help="Manual text: name|text|x,y|size|font|r,g,b|align(left|center|right)")
    parser.add_argument("--allow-rect-slices", action="store_true", help="Allow large rectangular crops in manual mode")
    parser.add_argument("--no-psd", action="store_true", help="Only generate layers and layer_manifest.json without compiling PSD")
    args = parser.parse_args()

    src_path = Path(args.source).resolve()
    if not src_path.exists():
        raise SystemExit(f"Source image not found: {src_path}")

    out_dir = Path(args.out_dir).resolve()
    layers_dir = out_dir / "layers"
    vision_dir = out_dir / "_vision"
    layers_dir.mkdir(parents=True, exist_ok=True)
    vision_dir.mkdir(parents=True, exist_ok=True)

    source_rgba = Image.open(src_path).convert("RGBA")
    width, height = source_rgba.size
    rgb_arr = np.array(source_rgba.convert("RGB"))

    validate_manual_crops(args.crop_layer, (width, height), allow_rect_slices=args.allow_rect_slices)

    # Save copy of source for reference layer
    source_rel = "layers/000_reference_source.png"
    source_rgba.save(out_dir / source_rel)

    run_subjects = not (args.no_subjects or args.skip_auto)
    run_ocr = not (args.no_ocr or args.skip_auto)

    vision_data = {"width": width, "height": height, "allForegroundMask": None, "subjects": [], "texts": []}
    if run_subjects or run_ocr:
        vbin = ensure_vision_binary()
        vcmd = [str(vbin), str(src_path), str(vision_dir)]
        if not run_subjects:
            vcmd.append("--no-subjects")
        if not run_ocr:
            vcmd.append("--no-ocr")
        subprocess.run(vcmd, check=True)
        vision_data = json.loads((vision_dir / "vision_result.json").read_text("utf-8"))
        print(
            f"Vision detected: {len(vision_data.get('subjects', []))} foreground subject(s), "
            f"{len(vision_data.get('texts', []))} text block(s)."
        )

    # Track masks to inpaint from background
    bg_inpaint_mask = np.zeros((height, width), dtype=np.uint8)
    text_inpaint_mask = np.zeros((height, width), dtype=np.uint8)

    seq = 1
    text_layers_specs = []
    subject_layers_specs = []

    # 1) Process auto OCR text blocks -> live editable PSD text layers
    for idx, tb in enumerate(vision_data.get("texts", []), start=1):
        txt = tb["text"].strip()
        if not txt:
            continue
        x0, y0, x1, y1 = tb["x0"], tb["y0"], tb["x1"], tb["y1"]
        bw, bh = max(8, x1 - x0), max(8, y1 - y0)

        rgb, stroke_mask, soft_alpha_u8, recovered_rgb, density = sample_text_color_and_mask(rgb_arr, (x0, y0, x1, y1))
        is_cjk = has_cjk(txt)
        is_bold = density > 0.34 or bh >= 36
        est_font_size = max(10, int(round(bh * (0.86 if is_cjk else 0.92))))

        # Mark exact text strokes (+ small dilation) for background/subject inpainting
        dilated = cv2.dilate(stroke_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
        text_inpaint_mask[y0:y1, x0:x1] = np.maximum(text_inpaint_mask[y0:y1, x0:x1], dilated)
        bg_inpaint_mask[y0:y1, x0:x1] = np.maximum(bg_inpaint_mask[y0:y1, x0:x1], dilated)

        # Infer horizontal alignment relative to canvas center
        cx = (x0 + x1) / 2.0
        if abs(cx - width / 2.0) < width * 0.08:
            align = "center"
        elif x0 > width * 0.65:
            align = "right"
        else:
            align = "left"

        # Produce raster visual preview for the text layer
        if not args.rerender_text:
            # High-fidelity un-premultiplied source glyphs (preserves multi-color highlights & exact fonts with zero halo)
            crop_rgba = np.zeros((bh, bw, 4), dtype=np.uint8)
            crop_rgba[..., :3] = recovered_rgb
            crop_rgba[..., 3] = soft_alpha_u8
            txt_img = Image.fromarray(crop_rgba, "RGBA")
            t_left, t_top = x0, y0
        else:
            rendered = render_text_crop(txt, bw, bh, est_font_size, rgb, bold=is_bold, font_name="pingfang" if is_cjk else "helvetica", align="left")
            res = tight_crop_rgba(rendered)
            if res is None:
                continue
            txt_img, rx, ry = res
            t_left = max(0, x0)
            t_top = max(0, y0)

        fname = f"layers/{seq:03d}_text_{slug(txt[:18], f'text_{idx}')}.png"
        seq += 1
        txt_img.save(out_dir / fname)

        ps_font = (
            ("PingFangSC-Semibold" if is_bold else "PingFangSC-Regular")
            if is_cjk
            else ("HelveticaNeue-Bold" if is_bold else "HelveticaNeue")
        )

        text_layers_specs.append({
            "name": f"T_{txt[:28]}",
            "file": fname,
            "preCropped": True,
            "left": int(t_left),
            "top": int(t_top),
            "visible": True,
            "opacity": 1.0,
            "text": {
                "text": txt,
                "left": int(x0),
                "top": int(y0),
                "width": int(bw),
                "height": int(bh),
                "pixelFontSize": float(est_font_size),
                "psFont": ps_font,
                "color": list(rgb),
                "justification": align,
                "tracking": 0,
                "shapeType": "box",
            },
        })

    # 2) Add any manual text layers
    for idx, spec in enumerate(args.text_layer, start=1):
        fields = spec.split("|")
        if len(fields) < 6:
            raise ValueError("Manual text spec: name|text|x,y|size|font|r,g,b|align(optional)")
        name, txt, pt_s, size_s, font_name, rgb_s = fields[:6]
        align = fields[6] if len(fields) > 6 else "left"
        px, py = parse_point(pt_s)
        fsize = int(float(size_s))
        rgb = parse_rgb(rgb_s)
        is_cjk = has_cjk(txt)
        est_w = max(fsize * 2, int(len(txt) * fsize * (1.05 if is_cjk else 0.65)))
        est_h = int(fsize * 1.4)
        rendered = render_text_crop(txt, est_w, est_h, fsize, rgb, bold=False, font_name=font_name, align=align)
        res = tight_crop_rgba(rendered)
        if res is None:
            continue
        txt_img, _, _ = res
        fname = f"layers/{seq:03d}_manual_text_{slug(name)}.png"
        seq += 1
        txt_img.save(out_dir / fname)
        text_layers_specs.append({
            "name": name,
            "file": fname,
            "preCropped": True,
            "left": px,
            "top": py,
            "visible": True,
            "opacity": 1.0,
            "text": {
                "text": txt.replace("\\n", "\n"),
                "left": px,
                "top": py,
                "width": txt_img.width,
                "height": txt_img.height,
                "pixelFontSize": float(fsize),
                "font": font_name,
                "color": list(rgb),
                "justification": align,
                "shapeType": "box",
            },
        })

    # Prepare text-cleaned RGB source for subjects if text overlaps them
    subject_rgb_source = rgb_arr
    if not args.no_inpaint_subject_text and np.count_nonzero(text_inpaint_mask) > 0:
        subject_rgb_source = multi_scale_inpaint(rgb_arr, text_inpaint_mask)

    # 3) Process Vision foreground subject instances
    for subj in vision_data.get("subjects", []):
        mask_path = vision_dir / subj["file"]
        if not mask_path.exists():
            continue
        mask_img = Image.open(mask_path).convert("L")
        if mask_img.size != (width, height):
            mask_img = mask_img.resize((width, height), Image.Resampling.BILINEAR)
        mask_arr = np.array(mask_img)

        # Add dilated subject mask to background inpaint mask
        subj_bin = (mask_arr > 25).astype(np.uint8) * 255
        subj_dilated = cv2.dilate(subj_bin, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)))
        bg_inpaint_mask = np.maximum(bg_inpaint_mask, subj_dilated)

        # Build tight cropped RGBA layer with soft Vision alpha
        ys, xs = np.where(mask_arr > 8)
        if ys.size == 0 or xs.size == 0:
            continue
        x0, x1 = int(xs.min()), int(xs.max()) + 1
        y0, y1 = int(ys.min()), int(ys.max()) + 1

        patch = np.zeros((y1 - y0, x1 - x0, 4), dtype=np.uint8)
        patch[..., :3] = subject_rgb_source[y0:y1, x0:x1]
        patch[..., 3] = mask_arr[y0:y1, x0:x1]

        fname = f"layers/{seq:03d}_subject_{subj['id']:02d}.png"
        seq += 1
        Image.fromarray(patch, "RGBA").save(out_dir / fname)

        subject_layers_specs.append({
            "name": f"Subject_{subj['id']:02d} (前景主体)",
            "file": fname,
            "preCropped": True,
            "left": x0,
            "top": y0,
            "visible": True,
            "opacity": 1.0,
        })

    # 4) Manual crop layers (if specified)
    for spec in args.crop_layer:
        fields = spec.split("|")
        if len(fields) < 3:
            raise ValueError("Manual crop spec: name|x0,y0,x1,y1|mask|opacity")
        name = fields[0]
        box = parse_box(fields[1])
        mask_kind = fields[2]
        opacity = float(fields[3]) if len(fields) > 3 else 1.0
        cropped = manual_crop_layer(source_rgba, box, mask_kind, opacity=opacity)
        res = tight_crop_rgba(cropped)
        if res is None:
            continue
        tight_img, dx, dy = res
        fname = f"layers/{seq:03d}_crop_{slug(name)}.png"
        seq += 1
        tight_img.save(out_dir / fname)
        # Also mark for background inpaint
        alpha_np = np.array(cropped.getchannel("A"))
        bg_inpaint_mask[box[1]:box[3], box[0]:box[2]] = np.maximum(
            bg_inpaint_mask[box[1]:box[3], box[0]:box[2]],
            cv2.dilate((alpha_np > 30).astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))),
        )
        subject_layers_specs.append({
            "name": name,
            "file": fname,
            "preCropped": True,
            "left": box[0] + dx,
            "top": box[1] + dy,
            "visible": True,
            "opacity": 1.0,
        })

    # 4b) Externally generated transparent PNG asset layers (preferred for icons/badges/decorations)
    for spec in args.asset_layer:
        fields = spec.split("|")
        if len(fields) < 3:
            raise ValueError("Asset layer spec: name|asset.png|x0,y0,x1,y1|opacity(optional)|inpaint|keep(optional)")
        name = fields[0]
        asset_path = Path(fields[1]).expanduser().resolve()
        if not asset_path.exists():
            raise SystemExit(f"Asset image not found: {asset_path}")
        box = parse_box(fields[2])
        opacity = float(fields[3]) if len(fields) > 3 and fields[3] != "" else 1.0
        bg_mode = fields[4].strip().lower() if len(fields) > 4 and fields[4].strip() else "inpaint"

        asset_rgba = Image.open(asset_path).convert("RGBA")
        tight_res = tight_crop_rgba(asset_rgba)
        if tight_res is None:
            continue
        asset_tight, _, _ = tight_res

        box_w = max(1, box[2] - box[0])
        box_h = max(1, box[3] - box[1])
        scale = min(box_w / asset_tight.width, box_h / asset_tight.height)
        new_w = max(1, int(round(asset_tight.width * scale)))
        new_h = max(1, int(round(asset_tight.height * scale)))
        fitted = asset_tight.resize((new_w, new_h), Image.Resampling.LANCZOS)
        place_x = box[0] + (box_w - new_w) // 2
        place_y = box[1] + (box_h - new_h) // 2

        fname = f"layers/{seq:03d}_asset_{slug(name)}.png"
        seq += 1
        fitted.save(out_dir / fname)

        if bg_mode != "keep":
            bx0 = max(0, min(width, box[0]))
            by0 = max(0, min(height, box[1]))
            bx1 = max(bx0, min(width, box[2]))
            by1 = max(by0, min(height, box[3]))
            if bx1 > bx0 and by1 > by0:
                bg_inpaint_mask[by0:by1, bx0:bx1] = 255

        subject_layers_specs.append({
            "name": name,
            "file": fname,
            "preCropped": True,
            "left": int(place_x),
            "top": int(place_y),
            "visible": True,
            "opacity": max(0.0, min(1.0, opacity)),
        })

    # 5) Reconstruct clean background via multi-scale OpenCV inpainting
    bg_rgb = multi_scale_inpaint(rgb_arr, bg_inpaint_mask)
    bg_rel = f"layers/{seq:03d}_background_clean.png"
    seq += 1
    Image.fromarray(bg_rgb, "RGB").save(out_dir / bg_rel)

    # 6) Assemble nested manifest (top-to-bottom visual Photoshop panel order)
    manifest_layers = [
        {
            "name": "reference_hidden (原图对齐参考)",
            "file": source_rel,
            "visible": False,
            "opacity": 0.35,
            "preCropped": True,
            "left": 0,
            "top": 0,
        }
    ]

    if text_layers_specs:
        manifest_layers.append({
            "type": "group",
            "name": "Text_Layers (可编辑文字)",
            "opened": True,
            "visible": True,
            "children": text_layers_specs,
        })

    if subject_layers_specs:
        manifest_layers.append({
            "type": "group",
            "name": "Subjects (抠出前景主体)",
            "opened": True,
            "visible": True,
            "children": subject_layers_specs,
        })

    manifest_layers.append({
        "name": "Background_Clean (修补纯净背景)",
        "file": bg_rel,
        "visible": True,
        "opacity": 1.0,
        "preCropped": True,
        "left": 0,
        "top": 0,
    })

    manifest = {
        "mode": "image-to-psd",
        "source": str(src_path),
        "width": width,
        "height": height,
        "ppi": args.dpi,
        "preview": "preview.png",
        "layers": manifest_layers,
    }

    # Compose true layer preview (not raw source copy!) for honest visual QA
    preview = compose_preview_from_manifest(out_dir, manifest)
    preview.convert("RGB").save(out_dir / "preview.png", quality=95)

    manifest_path = out_dir / "layer_manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    if not args.no_psd:
        out_psd = Path(args.out).resolve() if args.out else (out_dir / f"{src_path.stem}.psd")
        subprocess.run(["node", str(MANIFEST_TO_PSD), str(manifest_path), str(out_psd)], check=True)


if __name__ == "__main__":
    main()
