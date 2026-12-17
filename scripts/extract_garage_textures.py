#!/usr/bin/env python3
"""
Photorealistic Garage Man Cave ("The Man Cave") Texture & Artwork Pipeline
===========================================================================
Extracts, perspective-rectifies, white-balances, homomorphically de-lights,
and reconstructs all wall murals, cutouts, framed prints, beer pong tabletop,
signs, arcade art, and seamless PBR indoor surfaces for Blender 4.5 Cycles
baking & Three.js real-time rendering.

Usage:
    C:\\Python314\\python.exe scripts/extract_garage_textures.py
    C:\\Python314\\python.exe scripts/extract_garage_textures.py --src-dir <path> --out-dir public/assets/garage/textures
"""

from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageEnhance, ImageFilter, ImageFont

# ---------------------------------------------------------------------------
# Color-Space, Letterbox Stripping, Projective Rectification & De-Lighting
# ---------------------------------------------------------------------------

DRYWALL_RGB = (220, 214, 204)  # #dcd6cc neutral off-white latex drywall albedo
DRYWALL_NORM = np.array(DRYWALL_RGB, dtype=np.float32) / 255.0


def srgb_to_linear(arr: np.ndarray) -> np.ndarray:
    return np.where(arr <= 0.04045, arr / 12.92, np.power(np.maximum((arr + 0.055) / 1.055, 0.0), 2.4))


def linear_to_srgb(arr: np.ndarray) -> np.ndarray:
    arr = np.clip(arr, 0.0, 1.0)
    return np.where(arr <= 0.0031308, arr * 12.92, 1.055 * np.power(np.maximum(arr, 1e-10), 1.0 / 2.4) - 0.055)


def strip_letterbox(im: Image.Image) -> Image.Image:
    """Strip vertical iPhone black letterbox bars & iOS home indicator bar."""
    arr = np.asarray(im.convert("RGB"))
    row_means = arr.mean(axis=(1, 2))
    mask = row_means > 12.0
    best_len, best_s, best_e = 0, 0, arr.shape[0]
    s = None
    for i, v in enumerate(mask):
        if v and s is None:
            s = i
        elif not v and s is not None:
            if i - s > best_len:
                best_len, best_s, best_e = i - s, s, i
            s = None
    if s is not None and len(mask) - s > best_len:
        best_len, best_s, best_e = len(mask) - s, s, len(mask)
    y0 = max(0, best_s + 2)
    y1 = min(arr.shape[0], best_e - 2)
    return im.crop((0, int(y0), im.width, int(y1)))


def chroma_denoise(im: Image.Image, radius: float = 1.0) -> Image.Image:
    """Gently smooth JPEG chroma blocking in YCbCr while preserving sharp luminance edges."""
    ycbcr = im.convert("YCbCr")
    y, cb, cr = ycbcr.split()
    cb = cb.filter(ImageFilter.GaussianBlur(radius))
    cr = cr.filter(ImageFilter.GaussianBlur(radius))
    return Image.merge("YCbCr", (y, cb, cr)).convert("RGB")


def rectify_quad(
    im: Image.Image,
    src_quad: Sequence[Tuple[float, float]],
    out_size: Tuple[int, int],
) -> Image.Image:
    """Exact projective homography rectification: src_quad = [TL, TR, BR, BL] -> rectangle."""
    w, h = out_size
    dst_quad = [(0.0, 0.0), (float(w), 0.0), (float(w), float(h)), (0.0, float(h))]
    A, B = [], []
    for (sx, sy), (dx, dy) in zip(src_quad, dst_quad):
        A.append([dx, dy, 1.0, 0.0, 0.0, 0.0, -sx * dx, -sx * dy])
        A.append([0.0, 0.0, 0.0, dx, dy, 1.0, -sy * dx, -sy * dy])
        B.extend([sx, sy])
    coeffs = np.linalg.solve(np.array(A, dtype=np.float64), np.array(B, dtype=np.float64)).tolist()
    return im.transform((w, h), Image.Transform.PERSPECTIVE, coeffs, Image.Resampling.BICUBIC)


def delight_to_albedo(
    im: Image.Image,
    wb_rgb: Tuple[float, float, float] = (1.0, 0.70, 0.50),
    blur_frac: int = 8,
    flatten_strength: float = 0.72,
    gain_clip: Tuple[float, float] = (0.68, 1.50),
    target_mean: Optional[float] = None,
    sat_boost: float = 1.06,
    sharpen_radius: float = 1.4,
    sharpen_pct: int = 135,
) -> Image.Image:
    """
    Removes 2700K tungsten room tint, vignetting, & uneven room lighting so Cycles GI
    does not double-bake warm room light onto albedo textures.
    """
    rgb_im = im.convert("RGB")
    arr = np.asarray(rgb_im, dtype=np.float32) / 255.0
    lin = srgb_to_linear(arr)

    # 1. White-balance neutralization in linear space (normalized so luminance stays stable)
    wb = np.array(wb_rgb, dtype=np.float32)
    wb = wb / float(np.dot(wb, np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)))
    lin = lin / wb[None, None, :]

    # 2. Homomorphic low-frequency illumination flattening
    if flatten_strength > 0.0:
        r = max(16, min(rgb_im.size) // blur_frac)
        illum = np.asarray(rgb_im.filter(ImageFilter.GaussianBlur(r)), dtype=np.float32) / 255.0
        illum_lin = np.maximum(srgb_to_linear(illum) / wb[None, None, :], 0.05)
        lum = (
            0.2126 * illum_lin[:, :, 0]
            + 0.7152 * illum_lin[:, :, 1]
            + 0.0722 * illum_lin[:, :, 2]
        )[:, :, None]
        raw_gain = float(np.median(lum)) / np.maximum(lum, 0.04)
        gain = np.clip(np.power(raw_gain, flatten_strength), gain_clip[0], gain_clip[1])
        lin = lin * gain

    # 3. Optional target brightness alignment for consistent PBR albedo range
    if target_mean is not None:
        cur_lum = float(
            np.mean(0.2126 * lin[:, :, 0] + 0.7152 * lin[:, :, 1] + 0.0722 * lin[:, :, 2])
        )
        if cur_lum > 1e-4:
            scale = np.clip(target_mean / cur_lum, 0.55, 2.2)
            lin = lin * scale

    # 4. Smooth highlight rolloff above 0.88 to prevent clipped glare flats
    knee = 0.86
    lin = np.where(lin > knee, knee + (1.0 - knee) * (1.0 - np.exp(-(lin - knee) / (1.0 - knee))), lin)
    lin = np.clip(lin, 0.0, 1.0)

    srgb = linear_to_srgb(lin)
    out = Image.fromarray(np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8), "RGB")

    if sat_boost != 1.0:
        out = ImageEnhance.Color(out).enhance(sat_boost)
    if sharpen_pct > 0:
        out = out.filter(ImageFilter.UnsharpMask(radius=sharpen_radius, percent=sharpen_pct, threshold=3))
    return out


def feather_border_to_color(
    im: Image.Image,
    bg_rgb: Tuple[int, int, int] = DRYWALL_RGB,
    margins: Tuple[int, int, int, int] = (24, 24, 24, 24),
) -> Image.Image:
    """Smoothly feather outer edges of a wall mural into exact drywall albedo color."""
    w, h = im.size
    ml, mt, mr, mb = margins
    arr = np.asarray(im.convert("RGB"), dtype=np.float32)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)

    alpha = np.ones((h, w), dtype=np.float32)
    if ml > 0:
        alpha = np.minimum(alpha, np.clip(xx / float(ml), 0.0, 1.0))
    if mr > 0:
        alpha = np.minimum(alpha, np.clip((w - 1 - xx) / float(mr), 0.0, 1.0))
    if mt > 0:
        alpha = np.minimum(alpha, np.clip(yy / float(mt), 0.0, 1.0))
    if mb > 0:
        alpha = np.minimum(alpha, np.clip((h - 1 - yy) / float(mb), 0.0, 1.0))
    # Smoothstep
    alpha = alpha * alpha * (3.0 - 2.0 * alpha)
    bg = np.array(bg_rgb, dtype=np.float32)[None, None, :]
    blended = arr * alpha[:, :, None] + bg * (1.0 - alpha[:, :, None])
    return Image.fromarray(np.clip(np.round(blended), 0, 255).astype(np.uint8), "RGB")


def add_subtle_micrograin(im: Image.Image, strength: float = 2.6, seed: int = 42) -> Image.Image:
    """Adds very fine paint/paper surface micro-grain to eliminate digital upscaling smoothness."""
    rng = np.random.default_rng(seed)
    arr = np.asarray(im.convert("RGB"), dtype=np.float32)
    noise = rng.normal(0.0, strength, size=(arr.shape[0], arr.shape[1], 1)).astype(np.float32)
    out = np.clip(arr + noise, 0, 255).astype(np.uint8)
    return Image.fromarray(out, "RGB")


# ---------------------------------------------------------------------------
# Tileable Periodic Noise, Normal Maps & Font Utilities
# ---------------------------------------------------------------------------

def periodic_noise(h: int, w: int, grid_y: int, grid_x: int, rng: np.random.Generator) -> np.ndarray:
    """100% seamless periodic bicubic/cosine-interpolated value noise in [0, 1]."""
    grid = rng.random((grid_y, grid_x), dtype=np.float32)
    ys = np.linspace(0.0, grid_y, h, endpoint=False, dtype=np.float32)
    xs = np.linspace(0.0, grid_x, w, endpoint=False, dtype=np.float32)
    y0 = np.floor(ys).astype(np.int32) % grid_y
    x0 = np.floor(xs).astype(np.int32) % grid_x
    y1 = (y0 + 1) % grid_y
    x1 = (x0 + 1) % grid_x
    fy = ys - np.floor(ys)
    fx = xs - np.floor(xs)
    # Quintic smoothstep for zero-artifact C2 derivatives
    sy = fy * fy * fy * (fy * (fy * 6.0 - 15.0) + 10.0)
    sx = fx * fx * fx * (fx * (fx * 6.0 - 15.0) + 10.0)
    v00 = grid[y0[:, None], x0[None, :]]
    v10 = grid[y0[:, None], x1[None, :]]
    v01 = grid[y1[:, None], x0[None, :]]
    v11 = grid[y1[:, None], x1[None, :]]
    top = v00 * (1.0 - sx[None, :]) + v10 * sx[None, :]
    bot = v01 * (1.0 - sx[None, :]) + v11 * sx[None, :]
    return top * (1.0 - sy[:, None]) + bot * sy[:, None]


def periodic_fbm(
    h: int,
    w: int,
    octaves: Sequence[Tuple[int, int, float]],
    seed: int = 0,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    acc = np.zeros((h, w), dtype=np.float32)
    wt = 0.0
    for gy, gx, weight in octaves:
        acc += weight * periodic_noise(h, w, gy, gx, rng)
        wt += weight
    return acc / max(wt, 1e-6)


def height_to_normal_map(height: np.ndarray, strength: float = 2.5) -> Image.Image:
    """
    Convert periodic 2D height field [0..1] to OpenGL tangent-space normal map (+X right, +Y up, +Z out).
    Uses Sobel-weighted periodic roll gradients so output tiles seamlessly.
    """
    h = height.astype(np.float32)
    # Sobel X (positive right)
    gx = (
        np.roll(np.roll(h, -1, axis=1), 1, axis=0)
        + 2.0 * np.roll(h, -1, axis=1)
        + np.roll(np.roll(h, -1, axis=1), -1, axis=0)
        - np.roll(np.roll(h, 1, axis=1), 1, axis=0)
        - 2.0 * np.roll(h, 1, axis=1)
        - np.roll(np.roll(h, 1, axis=1), -1, axis=0)
    ) / 8.0
    # Sobel Y (row-1 is UP in OpenGL UV space)
    gy = (
        np.roll(np.roll(h, 1, axis=0), -1, axis=1)
        + 2.0 * np.roll(h, 1, axis=0)
        + np.roll(np.roll(h, 1, axis=0), 1, axis=1)
        - np.roll(np.roll(h, -1, axis=0), -1, axis=1)
        - 2.0 * np.roll(h, -1, axis=0)
        - np.roll(np.roll(h, -1, axis=0), 1, axis=1)
    ) / 8.0

    nx = -gx * strength
    ny = -gy * strength
    nz = np.ones_like(h)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)
    r = np.clip((nx * inv * 0.5 + 0.5) * 255.0, 0, 255)
    g = np.clip((ny * inv * 0.5 + 0.5) * 255.0, 0, 255)
    b = np.clip((nz * inv * 0.5 + 0.5) * 255.0, 0, 255)
    rgb = np.stack([r, g, b], axis=-1).astype(np.uint8)
    return Image.fromarray(rgb, "RGB")


FONT_DIR = Path(r"C:\Windows\Fonts")


def get_font(candidates: Sequence[str], size: int) -> ImageFont.FreeTypeFont:
    for name in candidates:
        p = FONT_DIR / name
        if p.exists():
            return ImageFont.truetype(str(p), size)
    return ImageFont.truetype(str(FONT_DIR / "arialbd.ttf"), size)


def draw_centered_text(
    draw: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    text: str,
    font: ImageFont.FreeTypeFont,
    fill,
    stroke_width: int = 0,
    stroke_fill=None,
) -> Tuple[float, float, float, float]:
    bbox = draw.textbbox((0, 0), text, font=font, stroke_width=stroke_width)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    x = cx - tw / 2.0 - bbox[0]
    y = cy - th / 2.0 - bbox[1]
    draw.text((x, y), text, font=font, fill=fill, stroke_width=stroke_width, stroke_fill=stroke_fill)
    return (x + bbox[0], y + bbox[1], x + bbox[2], y + bbox[3])


def add_tin_weathering(im: Image.Image, strength: float = 1.0, seed: int = 7) -> Image.Image:
    """Adds subtle authentic vintage enamel tin patina, brushed sheen & faint edge wear."""
    w, h = im.size
    arr = np.asarray(im.convert("RGB"), dtype=np.float32)
    rng = np.random.default_rng(seed)

    # Fine surface patina
    patina = periodic_fbm(h, w, [(6, 6, 0.45), (18, 18, 0.35), (64, 64, 0.20)], seed=seed)
    arr *= 1.0 + (patina[:, :, None] - 0.5) * 0.08 * strength

    # Subtle distressed edge rust/scuff border
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    edge_d = np.minimum(np.minimum(xx, w - 1 - xx), np.minimum(yy, h - 1 - yy))
    edge_noise = periodic_fbm(h, w, [(12, 12, 0.5), (40, 40, 0.5)], seed=seed + 101)
    edge_mask = np.clip((10.0 * edge_noise - edge_d) / 8.0, 0.0, 1.0) * 0.42 * strength
    rust_col = np.array([62.0, 44.0, 32.0], dtype=np.float32)[None, None, :]
    arr = arr * (1.0 - edge_mask[:, :, None]) + rust_col * edge_mask[:, :, None]

    # Tiny random micro-speckle
    arr += rng.normal(0.0, 1.6 * strength, size=(h, w, 1))
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")


# ---------------------------------------------------------------------------
# TIER 3: Seamless Photorealistic Indoor Surface Maps
# ---------------------------------------------------------------------------

def generate_beige_carpet(out_dir: Path) -> None:
    """1024x1024 seamless warm beige/taupe low-pile flecked residential garage carpet."""
    S = 1024
    rng = np.random.default_rng(101)

    # Low-pile Berber/nylon loop tuft structure: subtle horizontal row weave + tufted knots
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)
    tuft_x = np.sin(2.0 * math.pi * xx * 128.0 / S)
    tuft_y = np.sin(2.0 * math.pi * yy * 192.0 / S)
    warp = periodic_fbm(S, S, [(8, 8, 0.5), (24, 24, 0.35), (64, 64, 0.15)], seed=102)
    tuft_pattern = 0.5 + 0.25 * np.sin(2.0 * math.pi * (xx * 128.0 / S + 0.35 * warp)) * np.cos(
        2.0 * math.pi * (yy * 160.0 / S + 0.25 * warp)
    )

    # Fine multi-fiber nylon loop height & soft continuous flecked yarn variation (NO blocky camo thresholds!)
    fine_fiber = periodic_fbm(S, S, [(96, 96, 0.30), (192, 192, 0.35), (384, 384, 0.35)], seed=103)
    tuft_micro = periodic_fbm(S, S, [(128, 128, 0.45), (256, 256, 0.55)], seed=107)
    micro = rng.normal(0.0, 0.09, size=(S, S)).astype(np.float32)
    macro_wear = periodic_fbm(S, S, [(2, 2, 0.48), (5, 5, 0.34), (12, 12, 0.18)], seed=104)
    # Soft continuous multi-tone nylon yarn flecks (high-frequency woven tufts)
    fleck_n = periodic_fbm(S, S, [(160, 160, 0.45), (320, 320, 0.55)], seed=105)
    fleck_dark = np.clip((fleck_n - 0.56) * 2.6, 0.0, 1.0) ** 1.6
    fleck_light = np.clip((0.44 - fleck_n) * 2.6, 0.0, 1.0) ** 1.6

    height = np.clip(0.38 * tuft_pattern + 0.36 * fine_fiber + 0.16 * tuft_micro + 0.10 * macro_wear + micro * 0.5, 0.0, 1.0)

    # Warm neutral beige/taupe garage carpet palette (de-lit so 2700K Cycles light warms it accurately)
    base = np.array([182.0, 165.0, 146.0], dtype=np.float32)[None, None, :]
    dark_yarn = np.array([138.0, 121.0, 104.0], dtype=np.float32)[None, None, :]
    light_yarn = np.array([204.0, 191.0, 174.0], dtype=np.float32)[None, None, :]

    col = base * (0.91 + 0.18 * macro_wear[:, :, None])
    col = col * (0.90 + 0.20 * height[:, :, None])
    col = col * (1.0 - 0.36 * fleck_dark[:, :, None]) + dark_yarn * (0.36 * fleck_dark[:, :, None])
    col = col * (1.0 - 0.28 * fleck_light[:, :, None]) + light_yarn * (0.28 * fleck_light[:, :, None])
    col += rng.normal(0.0, 5.2, size=(S, S, 3)).astype(np.float32)
    diff = Image.fromarray(np.clip(col, 0, 255).astype(np.uint8), "RGB")

    nor = height_to_normal_map(height, strength=4.2)
    # High matte roughness 0.88..0.98 (slight compression sheen on worn macro areas)
    rough_arr = np.clip((0.91 + 0.07 * (1.0 - height) - 0.04 * (macro_wear - 0.5)) * 255.0, 212, 252).astype(
        np.uint8
    )
    rough = Image.fromarray(rough_arr, "L")

    diff.save(out_dir / "beige_carpet_diff.png", optimize=True)
    nor.save(out_dir / "beige_carpet_nor.png", optimize=True)
    rough.save(out_dir / "beige_carpet_rough.png", optimize=True)


def generate_drywall(out_dir: Path) -> None:
    """1024x1024 seamless garage drywall with subtle taped mud seams & orange-peel paint roller stipple."""
    S = 1024
    rng = np.random.default_rng(201)

    # Paint roller orange-peel stipple (fine bubbly latex sheen texture)
    stipple = periodic_fbm(S, S, [(48, 48, 0.25), (128, 128, 0.40), (256, 256, 0.35)], seed=202)
    macro_paint = periodic_fbm(S, S, [(3, 3, 0.5), (8, 8, 0.35), (20, 20, 0.15)], seed=203)
    roller_tracks = periodic_fbm(S, S, [(4, 24, 0.6), (8, 48, 0.4)], seed=204)

    # Taped & mudded garage drywall seams (1 horizontal + 1 vertical seam per 1024 tile)
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)
    v_dist = np.minimum(np.abs(xx - S * 0.5), S - np.abs(xx - S * 0.5))
    h_dist = np.minimum(np.abs(yy - S * 0.5), S - np.abs(yy - S * 0.5))
    v_mud = np.exp(-0.5 * (v_dist / 36.0) ** 2)
    h_mud = np.exp(-0.5 * (h_dist / 34.0) ** 2)
    mud_band = np.clip(np.maximum(v_mud, h_mud * 0.85), 0.0, 1.0)
    # Faint screw dimples along vertical stud line
    screws = np.zeros((S, S), dtype=np.float32)
    for sy in (128, 384, 640, 896):
        d2 = (xx - S * 0.5) ** 2 + (yy - sy) ** 2
        screws += 0.25 * np.exp(-d2 / (12.0 ** 2))

    # Color: neutral builder off-white (#dcd6cc) with slightly chalkier lighter mudded seams (#e3dfd6)
    base = np.array(DRYWALL_RGB, dtype=np.float32)[None, None, :]
    mud_col = np.array([229.0, 224.0, 216.0], dtype=np.float32)[None, None, :]
    col = base * (0.965 + 0.065 * macro_paint[:, :, None] + 0.018 * (roller_tracks[:, :, None] - 0.5))
    col = col * (1.0 - 0.45 * mud_band[:, :, None]) + mud_col * (0.45 * mud_band[:, :, None])
    col += (stipple[:, :, None] - 0.5) * 4.5 + rng.normal(0.0, 1.1, size=(S, S, 1))
    diff = Image.fromarray(np.clip(col, 0, 255).astype(np.uint8), "RGB")

    # Height: roller stipple + subtle feathered drywall joint hump
    height = np.clip(0.55 * stipple + 0.25 * mud_band + 0.10 * macro_paint - 0.08 * screws, 0.0, 1.0)
    nor = height_to_normal_map(height, strength=1.7)

    diff.save(out_dir / "drywall_diff.png", optimize=True)
    nor.save(out_dir / "drywall_nor.png", optimize=True)


def generate_concrete_curb(out_dir: Path) -> None:
    """1024x1024 seamless scuffed grey residential garage foundation concrete & steps."""
    S = 1024
    rng = np.random.default_rng(301)

    macro = periodic_fbm(S, S, [(3, 3, 0.45), (8, 8, 0.35), (20, 20, 0.20)], seed=302)
    aggregate = periodic_fbm(S, S, [(48, 48, 0.35), (128, 128, 0.35), (256, 256, 0.30)], seed=303)
    trowel = periodic_fbm(S, S, [(16, 4, 0.6), (48, 8, 0.4)], seed=304)
    pores = (periodic_fbm(S, S, [(96, 96, 0.5), (220, 220, 0.5)], seed=305) < 0.27).astype(np.float32)
    scuffs = periodic_fbm(S, S, [(6, 18, 0.5), (14, 36, 0.5)], seed=306)

    # Neutral cool-warm residential concrete grey (#8f8d88)
    base = np.array([145.0, 141.0, 134.0], dtype=np.float32)[None, None, :]
    col = base * (0.82 + 0.32 * macro[:, :, None] + 0.08 * (trowel[:, :, None] - 0.5))
    col += (aggregate[:, :, None] - 0.5) * 20.0
    col -= pores[:, :, None] * 26.0
    # Subtle dusty boot scuffs & concrete variation
    dust = np.clip((scuffs - 0.58) * 2.5, 0.0, 1.0)
    col = col * (1.0 - 0.16 * dust[:, :, None]) + np.array([175.0, 170.0, 160.0]) * (0.16 * dust[:, :, None])
    col += rng.normal(0.0, 2.5, size=(S, S, 3)).astype(np.float32)
    diff = Image.fromarray(np.clip(col, 0, 255).astype(np.uint8), "RGB")

    height = np.clip(0.45 * aggregate + 0.28 * macro + 0.17 * trowel - 0.28 * pores, 0.0, 1.0)
    nor = height_to_normal_map(height, strength=3.2)

    diff.save(out_dir / "concrete_curb_diff.png", optimize=True)
    nor.save(out_dir / "concrete_curb_nor.png", optimize=True)


def generate_couch_stripe(out_dir: Path) -> None:
    """512x512 seamless vintage dark-brown, taupe & burgundy ribbed/striped upholstery fabric."""
    S = 512
    rng = np.random.default_rng(401)
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)

    # 8 full vertical stripe repeats across 512 px -> 64 px period (matches Photo 1 & 3!)
    period = 64.0
    phase = (xx % period) / period  # [0, 1)

    # Color bands matching Photo 1 & Photo 3:
    # dark espresso -> warm taupe rib -> dark espresso -> thin burgundy/rust accent -> taupe -> chocolate
    col = np.zeros((S, S, 3), dtype=np.float32)
    rib_h = np.zeros((S, S), dtype=np.float32)

    bands = [
        (0.00, 0.18, (46.0, 35.0, 28.0), 0.35),   # deep chocolate
        (0.18, 0.30, (124.0, 102.0, 84.0), 0.78), # warm taupe rib
        (0.30, 0.44, (38.0, 28.0, 23.0), 0.30),   # dark espresso
        (0.44, 0.54, (98.0, 52.0, 44.0), 0.68),   # vintage burgundy-brown pinstripe
        (0.54, 0.68, (42.0, 32.0, 26.0), 0.32),   # dark espresso
        (0.68, 0.80, (132.0, 110.0, 90.0), 0.80), # light taupe rib
        (0.80, 0.90, (66.0, 50.0, 40.0), 0.52),   # medium brown
        (0.90, 1.00, (46.0, 35.0, 28.0), 0.35),   # deep chocolate
    ]
    for b0, b1, rgb, rh in bands:
        mask = (phase >= b0) & (phase < b1)
        # Soft sub-band rounded rib crown
        local = np.clip((phase - b0) / max(b1 - b0, 1e-4), 0.0, 1.0)
        crown = np.sin(local * math.pi)
        for c in range(3):
            col[:, :, c] = np.where(mask, rgb[c] * (0.90 + 0.16 * crown), col[:, :, c])
        rib_h = np.where(mask, rh + 0.15 * crown, rib_h)

    # Fine horizontal weft + vertical warp chenille weave
    weft = 0.5 + 0.5 * np.sin(2.0 * math.pi * yy * 128.0 / S)
    warp = 0.5 + 0.5 * np.sin(2.0 * math.pi * xx * 192.0 / S)
    weave = 0.55 * weft + 0.45 * warp
    macro = periodic_fbm(S, S, [(4, 4, 0.6), (12, 12, 0.4)], seed=402)

    col *= (0.86 + 0.20 * weave[:, :, None]) * (0.92 + 0.16 * macro[:, :, None])
    col += rng.normal(0.0, 3.0, size=(S, S, 3)).astype(np.float32)

    # Slight horizontal smoothing at stripe edges for woven realism
    diff = Image.fromarray(np.clip(col, 0, 255).astype(np.uint8), "RGB").filter(
        ImageFilter.GaussianBlur(0.5)
    )
    height = np.clip(0.58 * rib_h + 0.34 * weave + 0.08 * macro, 0.0, 1.0)
    nor = height_to_normal_map(height, strength=3.4)

    diff.save(out_dir / "couch_stripe.png", optimize=True)
    nor.save(out_dir / "couch_stripe_nor.png", optimize=True)


# ---------------------------------------------------------------------------
# TIER 1: Rectified & De-Lit Real Photo Murals, Cutouts & Galleries
# ---------------------------------------------------------------------------

def extract_west_mario_mural(p3: Image.Image, out_dir: Path) -> None:
    """2048x1024 exact hand-painted 'THE MAN CAVE' Mario & Luigi + Piranha Plant mural."""
    # Exact quad on stripped Photo 3 (472x350): starts cleanly BELOW ceiling string lights & excludes North frame
    quad = [(204.0, 50.0), (457.0, 41.0), (457.0, 232.0), (204.0, 234.0)]
    clean_src = chroma_denoise(p3, radius=0.8)
    rect = rectify_quad(clean_src, quad, (2048, 1024))

    # Photo 3 measured drywall lin_norm=[1.0, 0.60, 0.43] -> calibrated tungsten neutralization
    delit = delight_to_albedo(
        rect,
        wb_rgb=(1.0, 0.72, 0.56),
        blur_frac=6,
        flatten_strength=0.68,
        gain_clip=(0.72, 1.42),
        target_mean=0.40,
        sat_boost=1.14,
        sharpen_radius=1.8,
        sharpen_pct=150,
    )

    # Cleanly extend bottom band where couch backrest clips the very bottom of Luigi's boots & pipe
    arr = np.asarray(delit, dtype=np.float32).copy()
    h, w, _ = arr.shape
    # Sample clean drywall tone from white regions in this mural to match seamlessly
    white_mask = (arr[:, :, 0] > 185) & (arr[:, :, 1] > 180) & (arr[:, :, 2] > 170)
    if white_mask.sum() > 500:
        mural_white = np.median(arr[white_mask], axis=0)
        # Gently pull overall white balance toward exact DRYWALL_RGB so mural blends invisibly on West wall
        wb_shift = np.array(DRYWALL_RGB, dtype=np.float32) / np.maximum(mural_white, 80.0)
        wb_shift = np.clip(wb_shift, 0.88, 1.15)
        arr = np.clip(arr * wb_shift[None, None, :], 0, 255)

    # Cleanly extend full vertical green Warp Pipe width (x in 640..985) down to bottom edge (zero stair-step!)
    pipe_sample = arr[905:950, 640:985, :].mean(axis=0, keepdims=True)
    for y in range(955, h):
        t = (y - 955) / float(h - 955)
        arr[y, 640:985, :] = arr[y, 640:985, :] * (1.0 - t) + pipe_sample[0] * t

    # Gently clean the very bottom 34px where dark couch top touches the lower margin (except pipe)
    dry_col = np.array(DRYWALL_RGB, dtype=np.float32)
    for y in range(978, h):
        t = (y - 978) / float(h - 978)
        t = t * t * (3.0 - 2.0 * t)
        row_mask = np.ones(w, dtype=np.float32)
        row_mask[640:985] = 0.08
        blend = (t * row_mask)[:, None]
        arr[y, :, :] = arr[y, :, :] * (1.0 - blend) + dry_col[None, :] * blend

    out = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")
    # Neat feathered drywall background edges on left, top, right
    out = feather_border_to_color(out, DRYWALL_RGB, margins=(44, 38, 48, 12))
    out = add_subtle_micrograin(out, strength=2.4, seed=501)
    out.save(out_dir / "west_mario_mural.png", optimize=True)


def extract_west_simpsons_mural(p3: Image.Image, out_dir: Path) -> None:
    """
    1024x1024 exact hand-painted Homer, Bart & Otto mural from Photo 3,
    rectified, de-lit, with ceiling lights cropped cleanly out and foreground steel track
    pipes & arcade cabinet softly cleaned to drywall!
    """
    # Start cleanly BELOW ceiling string lights (y=66..202)
    quad = [(28.0, 66.0), (203.0, 59.0), (203.0, 198.0), (28.0, 202.0)]
    clean_src = chroma_denoise(p3, radius=0.8)
    rect = rectify_quad(clean_src, quad, (1024, 640))
    delit = delight_to_albedo(
        rect,
        wb_rgb=(1.0, 0.72, 0.56),
        blur_frac=6,
        flatten_strength=0.65,
        gain_clip=(0.72, 1.40),
        target_mean=0.48,
        sat_boost=1.18,
        sharpen_radius=1.6,
        sharpen_pct=145,
    )

    arr = np.asarray(delit, dtype=np.float32).copy()
    white_mask = (arr[:, :, 0] > 185) & (arr[:, :, 1] > 175) & (arr[:, :, 2] > 165)
    if white_mask.sum() > 500:
        mural_white = np.median(arr[white_mask], axis=0)
        wb_shift = np.clip(np.array(DRYWALL_RGB, dtype=np.float32) / np.maximum(mural_white, 80.0), 0.85, 1.18)
        arr = np.clip(arr * wb_shift[None, None, :], 0, 255)

    dry = np.array(DRYWALL_RGB, dtype=np.float32)
    h, w, _ = arr.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)

    # 1. Remove vertical ceiling-hanger steel pipes cleanly by interpolating left/right neighbors
    for px0, px1, py1 in [(414, 450, 295), (754, 792, 305), (792, 822, 265)]:
        patch = arr[0:py1, px0:px1, :]
        left_ref = arr[0:py1, max(0, px0 - 16) : px0, :].mean(axis=1, keepdims=True)
        right_ref = arr[0:py1, px1 : min(w, px1 + 16), :].mean(axis=1, keepdims=True)
        t_x = np.linspace(0.0, 1.0, px1 - px0, dtype=np.float32)[None, :, None]
        interp = left_ref * (1.0 - t_x) + right_ref * t_x
        lum = patch.mean(axis=2, keepdims=True)
        sat = patch.max(axis=2, keepdims=True) - patch.min(axis=2, keepdims=True)
        is_pipe = ((lum < 175.0) & (sat < 48.0)).astype(np.float32)
        arr[0:py1, px0:px1, :] = patch * (1.0 - 0.92 * is_pipe) + interp * (0.92 * is_pipe)

    # 2. Remove the horizontal galvanized garage track rail running across y ~ 258..300 (x in 0..840)
    # Use clean vertical above/below neighbor interpolation wherever low-saturation grey steel sits!
    py0, py1 = 250, 312
    band = arr[py0:py1, :850, :]
    above_ref = arr[max(0, py0 - 16) : py0, :850, :].mean(axis=0, keepdims=True)
    below_ref = arr[py1 : min(h, py1 + 16), :850, :].mean(axis=0, keepdims=True)
    t_y = np.linspace(0.0, 1.0, py1 - py0, dtype=np.float32)[:, None, None]
    v_interp = above_ref * (1.0 - t_y) + below_ref * t_y
    b_lum = band.mean(axis=2, keepdims=True)
    b_sat = band.max(axis=2, keepdims=True) - band.min(axis=2, keepdims=True)
    is_rail = ((b_lum < 178.0) & (b_sat < 50.0)).astype(np.float32)
    # Smoothly feather the rail mask vertically
    rail_im = Image.fromarray((is_rail[:, :, 0] * 255.0).astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(2.5))
    rm = (np.asarray(rail_im, dtype=np.float32) / 255.0)[:, :, None]
    arr[py0:py1, :850, :] = band * (1.0 - 0.92 * rm) + v_interp * (0.92 * rm)

    # 3. Clean out foreground black stereo cabinet & curved arcade cabinet silhouette with wide soft feather
    cab_mask = np.clip((yy - 448.0) / 36.0, 0.0, 1.0) * np.clip((480.0 - xx) / 40.0, 0.0, 1.0)
    # Curved arcade silhouette starting cleanly right of Bart (x > 602) & cleanly covering yellow marquee top (y > 296)
    arc_x = np.clip((xx - 595.0) / 30.0, 0.0, 1.0) * np.clip((928.0 - xx) / 34.0, 0.0, 1.0)
    arc_y = np.clip((yy - 294.0) / 28.0, 0.0, 1.0)
    arc_mask = arc_x * arc_y
    bot_mask = np.clip((yy - 505.0) / 48.0, 0.0, 1.0)

    clean_mask = np.clip(np.maximum(np.maximum(cab_mask, arc_mask), bot_mask), 0.0, 1.0)
    clean_mask = clean_mask * clean_mask * (3.0 - 2.0 * clean_mask)
    arr = arr * (1.0 - clean_mask[:, :, None]) + dry[None, None, :] * clean_mask[:, :, None]

    cleaned = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")
    cleaned = feather_border_to_color(cleaned, DRYWALL_RGB, margins=(38, 32, 38, 52))

    canvas = Image.new("RGB", (1024, 1024), DRYWALL_RGB)
    canvas.paste(cleaned, (0, 155))
    canvas = add_subtle_micrograin(canvas, strength=2.4, seed=502)
    canvas.save(out_dir / "west_simpsons_mural.png", optimize=True)


def extract_coors_bottle_cutout(p1: Image.Image, out_dir: Path) -> None:
    """
    1024x384 RGBA exact diagonal Coors Light bottle w/ Toronto Blue Jays crest & crimped cap
    from Photo 1, rectified horizontally with razor-clean anti-aliased silhouette alpha cutout.
    """
    # Calibrated tilted quad along bottle centerline P0=(224,178) -> P1=(383,74), half_w=35.6 px
    quad = [
        (204.5, 148.2),  # TL (top of base)
        (363.5, 44.2),   # TR (top of cap)
        (402.5, 103.8),  # BR (bottom of cap)
        (243.5, 207.8),  # BL (bottom of base)
    ]
    clean_src = chroma_denoise(p1, radius=0.6)
    rect = rectify_quad(clean_src, quad, (1024, 384))
    delit = delight_to_albedo(
        rect,
        wb_rgb=(1.0, 0.68, 0.48),
        blur_frac=8,
        flatten_strength=0.45,
        gain_clip=(0.76, 1.32),
        target_mean=0.34,
        sat_boost=1.22,
        sharpen_radius=1.5,
        sharpen_pct=155,
    )

    arr = np.asarray(delit, dtype=np.float32).copy()
    H, W = 384, 1024

    # Build a razor-clean symmetric beer-bottle + circular crimped bottle-cap alpha silhouette
    # measured directly from the rectified bottle pixels!
    # First inspect & refine silhouette mathematically using smooth bottle profile r(x)
    # Profile calibrated to exact rectified Coors Light MDF cutout proportions:
    # - Base: x in [24..50] rounded heel, flat base at x=24
    # - Main cylindrical body: x in [50..505], half-height = 148 px
    # - Smooth shoulder S-curve: x in [505..670], tapering from 148 px -> 82 px
    # - Tapered bottle neck: x in [670..868], tapering from 82 px -> 66 px
    # - Giant circular crimped silver bottle cap centered at (915, 192), radius = 94 px w/ 21 crimps!
    # Render at 2x supersampling for silky smooth anti-aliased edges
    SS = 2
    hs, ws = H * SS, W * SS
    yy, xx = np.mgrid[0:hs, 0:ws].astype(np.float32) / float(SS)
    cy = 192.0
    dy = np.abs(yy - cy)

    # Bottle body half-width profile r(x) — tightened ~6px on neck so ZERO beige wall halo leaks in!
    r_prof = np.zeros_like(xx)
    # Heel + cylindrical body (x: 24..502)
    in_body = (xx >= 24.0) & (xx <= 502.0)
    heel = np.where(xx < 46.0, np.sqrt(np.maximum(1.0 - ((46.0 - xx) / 22.0) ** 2, 0.0)), 1.0)
    r_prof = np.where(in_body, 144.0 * (0.86 + 0.14 * heel), r_prof)
    # Shoulder S-curve (x: 502..668)
    in_sh = (xx > 502.0) & (xx <= 668.0)
    t = np.clip((xx - 502.0) / 166.0, 0.0, 1.0)
    s = t * t * (3.0 - 2.0 * t)
    r_prof = np.where(in_sh, 144.0 * (1.0 - s) + 76.0 * s, r_prof)
    # Neck (x: 668..885)
    in_nk = (xx > 668.0) & (xx <= 885.0)
    tn = np.clip((xx - 668.0) / 217.0, 0.0, 1.0)
    r_prof = np.where(in_nk, 76.0 * (1.0 - tn) + 60.0 * tn, r_prof)

    bottle_mask = (xx >= 24.0) & (xx <= 885.0) & (dy <= r_prof)

    # Circular crimped bottle cap centered at (912, 192), nominal radius 91 px + 21 scalloped crimps
    cap_cx, cap_cy = 912.0, 192.0
    cdx = xx - cap_cx
    cdy = yy - cap_cy
    cdist = np.sqrt(cdx * cdx + cdy * cdy)
    cang = np.arctan2(cdy, cdx)
    cap_r = 90.0 + 4.8 * np.cos(21.0 * cang)
    cap_mask = cdist <= cap_r

    full_mask_ss = (bottle_mask | cap_mask).astype(np.float32)
    alpha_im = Image.fromarray((full_mask_ss * 255.0).astype(np.uint8), "L").resize(
        (W, H), Image.Resampling.LANCZOS
    )
    alpha = np.asarray(alpha_im, dtype=np.float32) / 255.0

    # Clean up the tiny bottom-left base corner where Photo 1's yellow Penguins sign clips the bottle base:
    # sample actual dark charcoal-brown glass color directly from the bottle body for invisible seam!
    dark_bottle = np.median(arr[60:110, 480:530, :].reshape(-1, 3), axis=0)
    yy1, xx1 = np.mgrid[0:H, 0:W].astype(np.float32)
    in_corner = (xx1 < 170.0) & (yy1 > 245.0) & (alpha > 0.1)
    is_yellow_or_wall = (arr[:, :, 0] > 88.0) & ((arr[:, :, 0] - arr[:, :, 2]) > 18.0)
    fix_mask = (in_corner & is_yellow_or_wall).astype(np.float32)
    fix_im = Image.fromarray((fix_mask * 255.0).astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(4.0))
    fm = np.clip(np.asarray(fix_im, dtype=np.float32) / 130.0, 0.0, 1.0)
    arr = arr * (1.0 - fm[:, :, None]) + dark_bottle[None, None, :] * fm[:, :, None]

    # Defringe outer 6px rim along bottle body & neck so ZERO tan drywall halo leaks inside!
    dist_to_edge = np.asarray(
        Image.fromarray((alpha * 255.0).astype(np.uint8), "L").filter(ImageFilter.MinFilter(7)),
        dtype=np.float32,
    ) / 255.0
    rim_zone = (alpha > 0.02) & (dist_to_edge < 0.98) & (xx1 < 835.0)
    bright_tan = (arr[:, :, 0] > 95.0) & (arr[:, :, 1] > 82.0) & ((arr[:, :, 0] - arr[:, :, 2]) < 45.0)
    defringe = rim_zone & bright_tan
    arr[defringe] = arr[defringe] * 0.25 + dark_bottle * 0.75

    # Add subtle crisp black ink outline & subtle glossy bottle sheen along outer contour
    edge = np.clip(alpha * (1.0 - alpha) * 4.0, 0.0, 1.0)
    arr = arr * (1.0 - 0.35 * edge[:, :, None]) + np.array([22.0, 20.0, 19.0]) * (0.35 * edge[:, :, None])

    rgba = np.dstack([np.clip(arr, 0, 255).astype(np.uint8), np.clip(alpha * 255.0, 0, 255).astype(np.uint8)])
    Image.fromarray(rgba, "RGBA").save(out_dir / "coors_bottle_cutout.png", optimize=True)


def generate_coors_beer_splash(out_dir: Path) -> None:
    """
    512x512 RGBA hand-painted golden-yellow pouring beer splash w/ bold black comic outlines
    matching Photo 1 (`p1_coors_tins.png`) cleanly onto drywall (zero beige halo!).
    """
    S = 512
    SS = 2
    W = S * SS
    im = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)

    gold_fill = (232, 190, 32, 255)
    gold_hi = (250, 224, 96, 255)
    ink = (22, 20, 18, 255)

    def eval_cubic_bezier(ctrl: List[Tuple[float, float]], widths: List[float], steps: int = 24):
        p0, p1, p2, p3 = [np.array(p, dtype=np.float64) for p in ctrl]
        ts = np.linspace(0.0, 1.0, steps)
        spts, sws = [], []
        w0, w1, w2, w3 = widths
        for t in ts:
            mt = 1.0 - t
            pt = (mt ** 3) * p0 + 3 * (mt ** 2) * t * p1 + 3 * mt * (t ** 2) * p2 + (t ** 3) * p3
            ww = (mt ** 3) * w0 + 3 * (mt ** 2) * t * w1 + 3 * mt * (t ** 2) * w2 + (t ** 3) * w3
            spts.append((float(pt[0]), float(pt[1])))
            sws.append(float(ww))
        return spts, sws

    def draw_smooth_tendril(ctrl: List[Tuple[float, float]], widths: List[float], inset: float, fill_col) -> None:
        pts, ws = eval_cubic_bezier(ctrl, widths, steps=28)
        left_pts, right_pts = [], []
        n = len(pts)
        for i in range(n):
            p = np.array(pts[i], dtype=np.float64)
            if i == 0:
                tang = np.array(pts[1], dtype=np.float64) - p
            elif i == n - 1:
                tang = p - np.array(pts[i - 1], dtype=np.float64)
            else:
                tang = np.array(pts[i + 1], dtype=np.float64) - np.array(pts[i - 1], dtype=np.float64)
            norm = np.linalg.norm(tang)
            tang = tang / max(norm, 1e-5)
            perp = np.array([-tang[1], tang[0]])
            hw = max(2.0, ws[i] - inset)
            left_pts.append(tuple((p + perp * hw).tolist()))
            right_pts.append(tuple((p - perp * hw).tolist()))
        d.polygon(left_pts + list(reversed(right_pts)), fill=fill_col)
        r_tip = max(2.0, ws[-1] - inset + 3.0)
        d.ellipse([pts[-1][0] - r_tip, pts[-1][1] - r_tip, pts[-1][0] + r_tip, pts[-1][1] + r_tip], fill=fill_col)

    # Exact smooth Bezier pouring stream & radial bouquet of arcing splash tendrils matching Photo 1!
    tendrils = [
        ([(558, 20), (550, 175), (540, 355), (532, 540)], [24, 21, 20, 36]),
        ([(520, 520), (435, 385), (300, 330), (200, 365)], [25, 22, 16, 10]),
        ([(518, 535), (390, 445), (245, 435), (138, 500)], [25, 20, 15, 9]),
        ([(510, 560), (370, 520), (235, 550), (142, 650)], [26, 20, 15, 10]),
        ([(505, 580), (390, 595), (290, 660), (232, 750)], [24, 18, 14, 9]),
        ([(525, 505), (470, 365), (410, 290), (338, 288)], [21, 17, 13, 8]),
        ([(550, 510), (615, 410), (680, 380), (728, 422)], [21, 16, 12, 8]),
        ([(555, 545), (660, 485), (770, 505), (858, 590)], [26, 21, 16, 10]),
        ([(550, 575), (655, 585), (745, 665), (808, 790)], [24, 19, 15, 10]),
        ([(542, 600), (620, 660), (670, 765), (696, 900)], [22, 17, 13, 8]),
        ([(530, 580), (532, 700), (534, 830), (536, 955)], [36, 32, 28, 22]),
    ]

    # Pass 1: Bold hand-painted black outlines
    for ctrl, widths in tendrils:
        draw_smooth_tendril(ctrl, widths, inset=0.0, fill_col=ink)
    d.ellipse([462, 490, 604, 636], fill=ink)
    droplets = [(265, 295, 14), (172, 418, 13), (670, 325, 13), (835, 470, 15), (900, 645, 14), (168, 725, 13)]
    for dx, dy, dr in droplets:
        d.ellipse([dx - dr - 7, dy - dr - 7, dx + dr + 7, dy + dr + 7], fill=ink)

    # Pass 2: Golden yellow beer fill
    for ctrl, widths in tendrils:
        draw_smooth_tendril(ctrl, widths, inset=9.0, fill_col=gold_fill)
    d.ellipse([474, 502, 592, 624], fill=gold_fill)
    for dx, dy, dr in droplets:
        d.ellipse([dx - dr, dy - dr, dx + dr, dy + dr], fill=gold_fill)

    # Pass 3: Smooth curved specular highlights strictly inside stream & main splash arcs
    for idx in (0, 1, 2, 7, 10):
        ctrl, widths = tendrils[idx]
        draw_smooth_tendril(ctrl, [w * 0.45 for w in widths], inset=4.5, fill_col=gold_hi)
    d.ellipse([505, 524, 560, 572], fill=gold_hi)

    out = im.resize((S, S), Image.Resampling.LANCZOS)
    out.save(out_dir / "coors_beer_splash.png", optimize=True)


def generate_door_purple_plaque(out_dir: Path) -> None:
    """
    512x680 RGBA ornate scalloped plum-purple 'THE MAN CAVE' plaque from the white entry door
    matching Photo 1 (`p1_left_door.png`) with crisp beveled silhouette & vintage lettering.
    """
    W, H = 512, 680
    SS = 2
    ws, hs = W * SS, H * SS
    im = Image.new("RGBA", (ws, hs), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)

    # Build exact baroque stepped + top/bottom domed silhouette from Photo 1!
    mask = Image.new("L", (ws, hs), 0)
    dm = ImageDraw.Draw(mask)
    # Main tall central rectangle
    dm.rectangle([100, 190, ws - 100, hs - 190], fill=255)
    # Inner stepped shoulder rectangle
    dm.rectangle([175, 130, ws - 175, hs - 130], fill=255)
    # Top semicircular dome
    dm.ellipse([255, 22, ws - 255, 360], fill=255)
    # Bottom semicircular dome
    dm.ellipse([255, hs - 360, ws - 255, hs - 22], fill=255)

    # Wood-painted plum-purple base texture (#572e5c) with subtle bevel & painted sheen
    rng = np.random.default_rng(601)
    wood_grain = periodic_fbm(hs, ws, [(4, 32, 0.55), (12, 96, 0.45)], seed=602)
    base = np.zeros((hs, ws, 3), dtype=np.float32)
    base[:, :, 0] = 88.0 + (wood_grain - 0.5) * 14.0
    base[:, :, 1] = 48.0 + (wood_grain - 0.5) * 9.0
    base[:, :, 2] = 94.0 + (wood_grain - 0.5) * 14.0

    # Subtle edge darkening bevel from distance-like eroded mask
    mask_blur = np.asarray(mask.filter(ImageFilter.GaussianBlur(14)), dtype=np.float32) / 255.0
    bevel = np.clip(mask_blur * 1.15, 0.55, 1.0)
    base *= bevel[:, :, None]
    base += rng.normal(0.0, 2.0, size=(hs, ws, 3))

    plaque_rgb = Image.fromarray(np.clip(base, 0, 255).astype(np.uint8), "RGB")
    im = Image.merge("RGBA", (*plaque_rgb.split(), mask))
    d = ImageDraw.Draw(im)

    # Ornate thin cream/lavender inner line frame & decorative vintage typography
    cream = (224, 210, 218, 238)
    gold_tint = (208, 186, 168, 228)
    # Decorative horizontal rules matching Photo 1's centered text lockup
    d.line([(200, 445), (ws - 200, 445)], fill=gold_tint, width=4)
    d.line([(200, 456), (ws - 200, 456)], fill=gold_tint, width=2)
    d.line([(180, 748), (ws - 180, 748)], fill=gold_tint, width=4)
    d.line([(180, 759), (ws - 180, 759)], fill=gold_tint, width=2)

    f_small = get_font(["GARA.TTF", "georgiab.ttf", "timesbd.ttf"], 66)
    f_med = get_font(["ALGER.TTF", "CASTELAR.TTF", "BOD_B.TTF", "georgiab.ttf"], 98)
    f_big = get_font(["BOD_BLAR.TTF", "ROCKB.TTF", "georgiab.ttf"], 114)
    f_sub = get_font(["GARAIT.TTF", "georgiai.ttf", "timesi.ttf"], 48)

    draw_centered_text(d, ws / 2, 365, "WELCOME TO", f_small, gold_tint)
    draw_centered_text(d, ws / 2, 520, "THE", f_med, cream)
    draw_centered_text(d, ws / 2, 650, "MAN CAVE", f_big, cream, stroke_width=2, stroke_fill=(44, 20, 48, 255))
    draw_centered_text(d, ws / 2, 830, "Cold Beer • Good Times", f_sub, gold_tint)
    draw_centered_text(d, ws / 2, 905, "No Whining Allowed", f_sub, gold_tint)

    # Subtle top & bottom flourish diamonds
    for fy in (250, 1085):
        d.polygon([(ws / 2, fy - 24), (ws / 2 + 28, fy), (ws / 2, fy + 24), (ws / 2 - 28, fy)], outline=gold_tint, width=4)
        d.line([(ws / 2 - 110, fy), (ws / 2 - 42, fy)], fill=gold_tint, width=3)
        d.line([(ws / 2 + 42, fy), (ws / 2 + 110, fy)], fill=gold_tint, width=3)

    # Re-apply crisp silhouette alpha
    r, g, b, _ = im.split()
    im = Image.merge("RGBA", (r, g, b, mask))
    out = im.resize((W, H), Image.Resampling.LANCZOS)
    out.save(out_dir / "door_purple_plaque.png", optimize=True)


def extract_lemieux_print(p1: Image.Image, out_dir: Path) -> None:
    """512x720 rectified & de-lit Mario Lemieux #66 Penguins portrait print from Photo 1."""
    quad = [(187.0, 40.0), (217.0, 40.0), (217.0, 96.0), (187.0, 96.0)]
    rect = rectify_quad(chroma_denoise(p1, 0.6), quad, (512, 720))
    delit = delight_to_albedo(
        rect,
        wb_rgb=(1.0, 0.72, 0.54),
        blur_frac=6,
        flatten_strength=0.45,
        target_mean=0.46,
        sat_boost=0.35,  # Classic black-and-white / subtle warm monochrome Penguins print
        sharpen_radius=1.6,
        sharpen_pct=150,
    )
    delit = ImageEnhance.Contrast(delit).enhance(1.18)
    delit = add_subtle_micrograin(delit, strength=3.0, seed=610)
    delit.save(out_dir / "lemieux_print.png", optimize=True)


def extract_north_tins(p1: Image.Image, out_dir: Path) -> None:
    """
    Rectified, de-lit vintage beer/whiskey/Coca-Cola tin gallery clusters + NW posters from Photo 1:
    - north_tins_left.png (512x1024): 4-tin vertical stack below Lemieux
    - north_tins_upper.png (1024x512): upper beer/whiskey tin cluster above Coors bottle
    - north_tins_right.png (768x1024): right tin cluster + 'ICE' pin-up poster
    - nw_coke_framed.png (1024x640): framed vintage Coca-Cola art left of door
    - nw_hockey_poster.png (512x640): glossy red/orange hockey poster lower-left of door
    """
    src = chroma_denoise(p1, 0.7)

    # 1. north_tins_left (4 stacked tins between door and Coors bottle)
    q_left = [(186.0, 98.0), (216.0, 98.0), (216.0, 194.0), (186.0, 194.0)]
    t_left = delight_to_albedo(
        rectify_quad(src, q_left, (512, 1024)),
        wb_rgb=(1.0, 0.68, 0.48),
        blur_frac=6,
        flatten_strength=0.55,
        target_mean=0.38,
        sat_boost=1.18,
        sharpen_radius=1.5,
        sharpen_pct=155,
    )
    t_left = add_subtle_micrograin(t_left, strength=2.4, seed=611)
    t_left.save(out_dir / "north_tins_left.png", optimize=True)

    # 2. north_tins_upper (above Coors bottle: pub frames, Jack Daniel's, Jim Beam, Coors, Jays, Budweiser)
    # Cropped cleanly at y=[40..91] so it sits cleanly ABOVE the Coors bottle with zero bottle cap sticker!
    q_upper = [(218.0, 40.0), (358.0, 40.0), (358.0, 91.0), (218.0, 91.0)]
    t_upper = delight_to_albedo(
        rectify_quad(src, q_upper, (1024, 512)),
        wb_rgb=(1.0, 0.68, 0.48),
        blur_frac=7,
        flatten_strength=0.72,
        target_mean=0.40,
        sat_boost=1.18,
        sharpen_radius=1.5,
        sharpen_pct=150,
    )
    arr = np.asarray(t_upper, dtype=np.float32).copy()
    yy, xx = np.mgrid[0:512, 0:1024].astype(np.float32)
    # Smoothly de-glare the bright ceiling lamp specular hotspot at upper-left frame
    glare = np.exp(-(((xx - 188.0) / 48.0) ** 2 + ((yy - 325.0) / 62.0) ** 2))
    sepia = np.array([180.0, 162.0, 140.0], dtype=np.float32)[None, None, :]
    bright = np.clip((arr.mean(axis=2) - 210.0) / 45.0, 0.0, 1.0)
    gmask = np.clip(glare * bright * 0.88, 0.0, 0.88)[:, :, None]
    arr = arr * (1.0 - gmask) + sepia * gmask

    # Softly blend the tiny bottom-right corner where the bottle top touches into local sampled wall tone
    local_wall = np.median(arr[260:330, 810:880, :].reshape(-1, 3), axis=0)
    cap_d = np.sqrt(((xx - 1030.0) / 145.0) ** 2 + ((yy - 525.0) / 185.0) ** 2)
    cap_clean = np.clip((1.15 - cap_d) * 2.2, 0.0, 1.0)
    cap_clean = cap_clean * cap_clean * (3.0 - 2.0 * cap_clean)
    arr = arr * (1.0 - cap_clean[:, :, None]) + local_wall[None, None, :] * cap_clean[:, :, None]

    t_upper = add_subtle_micrograin(Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB"), 2.3, 612)
    t_upper.save(out_dir / "north_tins_upper.png", optimize=True)

    # 3. north_tins_right (cleanly RIGHT of bottle cap & beer splash: x=389..458 -> zero duplicate cap/splash!)
    q_right = [(389.0, 40.0), (458.0, 40.0), (458.0, 184.0), (389.0, 184.0)]
    t_right = delight_to_albedo(
        rectify_quad(src, q_right, (768, 1024)),
        wb_rgb=(1.0, 0.66, 0.46),
        blur_frac=6,
        flatten_strength=0.65,
        target_mean=0.38,
        sat_boost=1.20,
        sharpen_radius=1.5,
        sharpen_pct=150,
    )
    t_right = add_subtle_micrograin(t_right, 2.3, 613)
    t_right.save(out_dir / "north_tins_right.png", optimize=True)

    # 4. Bonus NW wall framed vintage Coca-Cola art & glossy hockey poster
    q_nw_coke = [(32.0, 44.0), (98.0, 44.0), (98.0, 89.0), (32.0, 89.0)]
    nw_coke = delight_to_albedo(
        rectify_quad(src, q_nw_coke, (1024, 640)),
        wb_rgb=(1.0, 0.68, 0.48),
        blur_frac=6,
        flatten_strength=0.55,
        target_mean=0.34,
        sat_boost=1.18,
        sharpen_radius=1.5,
        sharpen_pct=145,
    )
    add_subtle_micrograin(nw_coke, 2.2, 614).save(out_dir / "nw_coke_framed.png", optimize=True)

    q_nw_hock = [(43.0, 173.0), (89.0, 173.0), (89.0, 226.0), (43.0, 226.0)]
    nw_hock = delight_to_albedo(
        rectify_quad(src, q_nw_hock, (512, 640)),
        wb_rgb=(1.0, 0.68, 0.48),
        blur_frac=6,
        flatten_strength=0.50,
        target_mean=0.34,
        sat_boost=1.22,
        sharpen_radius=1.5,
        sharpen_pct=150,
    )
    add_subtle_micrograin(nw_hock, 2.2, 615).save(out_dir / "nw_hockey_poster.png", optimize=True)


def extract_east_movie_posters(p2: Image.Image, out_dir: Path) -> None:
    """
    Rectified, de-lit movie posters from Photo 2 with crisp sharpened title typography:
    - east_posters_left.png (1024x512): 4 dark thriller/action posters
    - east_scarface.png (1024x700): Scarface landscape poster + crisp title overlay
    - east_anchorman.png (768x1024): Anchorman poster + crisp title overlay
    - east_borat.png (720x1024): Borat poster + crisp title overlay
    """
    src = chroma_denoise(p2, 0.6)
    wb_p2 = (1.0, 0.66, 0.48)

    # 1. Four dark thriller/action posters (left of Pepsi chalkboard)
    q_left = [(27.0, 80.0), (168.0, 67.0), (168.0, 134.0), (27.0, 136.0)]
    p_left = delight_to_albedo(
        rectify_quad(src, q_left, (1024, 512)),
        wb_rgb=wb_p2,
        blur_frac=6,
        flatten_strength=0.60,
        target_mean=0.28,
        sat_boost=1.15,
        sharpen_radius=1.5,
        sharpen_pct=150,
    )
    add_subtle_micrograin(p_left, 2.2, 620).save(out_dir / "east_posters_left.png", optimize=True)

    # 2. SCARFACE (1024x700) — rectified photo + crisp white right-field & razor-sharp red title block
    q_scar = [(240.0, 56.0), (309.0, 49.0), (309.0, 102.0), (240.0, 106.0)]
    scar = delight_to_albedo(
        rectify_quad(src, q_scar, (1024, 700)),
        wb_rgb=wb_p2,
        blur_frac=6,
        flatten_strength=0.55,
        target_mean=0.45,
        sat_boost=1.16,
        sharpen_radius=1.5,
        sharpen_pct=145,
    )
    # Clean crisp white right side without clipping SCARFACE text or cutting harshly across Tony Montana
    arr = np.asarray(scar, dtype=np.float32).copy()
    yy, xx = np.mgrid[0:700, 0:1024].astype(np.float32)
    clean_r1 = np.clip((xx - 455.0) / 55.0, 0.0, 1.0) * np.clip((340.0 - yy) / 48.0, 0.0, 1.0)
    clean_r2 = np.clip((xx - 670.0) / 55.0, 0.0, 1.0) * np.clip((yy - 310.0) / 48.0, 0.0, 1.0)
    cm = np.clip(np.maximum(clean_r1, clean_r2), 0.0, 1.0)
    cm = cm * cm * (3.0 - 2.0 * cm)
    paper = np.array([235.0, 231.0, 224.0], dtype=np.float32)[None, None, :]
    arr = arr * (1.0 - 0.90 * cm[:, :, None]) + paper * (0.90 * cm[:, :, None])
    scar = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")
    d = ImageDraw.Draw(scar)
    f_scar = get_font(["BOD_BLAR.TTF", "impact.ttf", "ariblk.ttf"], 76)
    f_pacino = get_font(["BOD_B.TTF", "georgiab.ttf", "arialbd.ttf"], 40)
    f_tag = get_font(["ARIALNB.TTF", "arialbd.ttf"], 22)
    f_bill = get_font(["ARIALN.TTF", "arial.ttf"], 18)

    d.rectangle([8, 8, 1016, 692], outline=(28, 26, 26), width=4)
    draw_centered_text(d, 742, 64, "THE WORLD IS YOURS", f_tag, (40, 36, 36))
    draw_centered_text(d, 742, 146, "SCARFACE", f_scar, (182, 24, 24))
    draw_centered_text(d, 805, 236, "AL PACINO", f_pacino, (28, 24, 24))
    bill_lines = [
        "A BRIAN DE PALMA FILM",
        "STEVEN BAUER  MICHELLE PFEIFFER",
        "MARY ELIZABETH MASTRANTONIO",
        "ROBERT LOGGIA  F. MURRAY ABRAHAM",
        "MUSIC BY GIORGIO MORODER",
        "WRITTEN BY OLIVER STONE",
        "PRODUCED BY MARTIN BREGMAN",
        "DIRECTED BY BRIAN DE PALMA",
    ]
    for idx, line in enumerate(bill_lines):
        d.text((710, 345 + idx * 36), line, font=f_bill, fill=(45, 42, 42))
    add_subtle_micrograin(scar, 2.0, 621).save(out_dir / "east_scarface.png", optimize=True)

    # 3. ANCHORMAN (768x1024) — rectified photo + crisp sharpened bottom title block
    q_anch = [(315.0, 48.0), (372.0, 42.0), (372.0, 118.0), (315.0, 120.0)]
    anch = delight_to_albedo(
        rectify_quad(src, q_anch, (768, 1024)),
        wb_rgb=wb_p2,
        blur_frac=6,
        flatten_strength=0.55,
        target_mean=0.28,
        sat_boost=1.24,
        sharpen_radius=1.6,
        sharpen_pct=155,
    )
    arr_a = np.asarray(anch, dtype=np.float32).copy()
    yy, xx = np.mgrid[0:1024, 0:768].astype(np.float32)
    # Dark navy studio backdrop behind top tagline (y < 145) & bottom title block (y > 760)
    top_band = np.clip((145.0 - yy) / 28.0, 0.0, 1.0)
    bot_band = np.clip((yy - 755.0) / 36.0, 0.0, 1.0)
    navy = np.array([18.0, 22.0, 38.0], dtype=np.float32)[None, None, :]
    arr_a = arr_a * (1.0 - 0.78 * top_band[:, :, None]) + navy * (0.78 * top_band[:, :, None])
    arr_a = arr_a * (1.0 - 0.88 * bot_band[:, :, None]) + navy * (0.88 * bot_band[:, :, None])
    anch = Image.fromarray(np.clip(arr_a, 0, 255).astype(np.uint8), "RGB")
    da = ImageDraw.Draw(anch)
    f_atag = get_font(["ARIALNB.TTF", "arialbd.ttf"], 28)
    f_will = get_font(["ROCKB.TTF", "arialbd.ttf"], 46)
    f_anch = get_font(["ROCKEB.TTF", "ariblk.ttf", "impact.ttf"], 94)
    f_sub = get_font(["ARIALNB.TTF", "arialbd.ttf"], 30)
    draw_centered_text(da, 384, 52, "THEY BROUGHT YOU THE NEWS", f_atag, (226, 220, 206))
    draw_centered_text(da, 384, 92, "NOW THEY'RE MAKING HISTORY", f_atag, (226, 220, 206))
    draw_centered_text(da, 384, 804, "WILL FERRELL", f_will, (228, 174, 58), stroke_width=2, stroke_fill=(20, 14, 14))
    draw_centered_text(da, 384, 888, "ANCHORMAN", f_anch, (242, 238, 228), stroke_width=3, stroke_fill=(16, 18, 28))
    draw_centered_text(da, 384, 964, "THE LEGEND OF RON BURGUNDY", f_sub, (214, 182, 118))
    add_subtle_micrograin(anch, 2.0, 622).save(out_dir / "east_anchorman.png", optimize=True)

    # 4. BORAT (720x1024) — rectified photo + crisp top navy banner & bold stamped BORAT title
    q_bor = [(380.0, 41.0), (428.0, 35.0), (428.0, 118.0), (380.0, 119.0)]
    bor = delight_to_albedo(
        rectify_quad(src, q_bor, (720, 1024)),
        wb_rgb=wb_p2,
        blur_frac=6,
        flatten_strength=0.58,
        target_mean=0.34,
        sat_boost=1.08,
        sharpen_radius=1.5,
        sharpen_pct=150,
    )
    arr_b = np.asarray(bor, dtype=np.float32).copy()
    yy, xx = np.mgrid[0:1024, 0:720].astype(np.float32)
    # Clean dark-blue top banner (y < 235) & dark thin bottom margin (y > 965)
    t_ban = np.clip((238.0 - yy) / 14.0, 0.0, 1.0)
    b_ban = np.clip((yy - 958.0) / 14.0, 0.0, 1.0)
    dk_blue = np.array([22.0, 28.0, 38.0], dtype=np.float32)[None, None, :]
    arr_b = arr_b * (1.0 - 0.90 * t_ban[:, :, None]) + dk_blue * (0.90 * t_ban[:, :, None])
    arr_b = arr_b * (1.0 - 0.90 * b_ban[:, :, None]) + dk_blue * (0.90 * b_ban[:, :, None])
    bor = Image.fromarray(np.clip(arr_b, 0, 255).astype(np.uint8), "RGB")
    db = ImageDraw.Draw(bor)
    f_b1 = get_font(["ARIALNB.TTF", "arialbd.ttf"], 36)
    f_b2 = get_font(["ariblk.ttf", "impact.ttf"], 66)
    f_btitle = get_font(["STENCIL.TTF", "ROCKEB.TTF", "ariblk.ttf"], 124)
    db.rectangle([16, 16, 704, 1008], outline=(26, 32, 42), width=18)
    draw_centered_text(db, 360, 74, "PLEASE BUY MY", f_b1, (224, 212, 182))
    draw_centered_text(db, 360, 152, "MOVIE FILM", f_b2, (230, 216, 180))
    draw_centered_text(db, 360, 622, "BORAT", f_btitle, (30, 28, 26), stroke_width=4, stroke_fill=(226, 216, 192))
    add_subtle_micrograin(bor, 2.2, 623).save(out_dir / "east_borat.png", optimize=True)


def extract_cardboard_box(p1: Image.Image, out_dir: Path) -> None:
    """
    1024x640 exact leaning brown kraft cardboard box with black shipping icons & twin cutouts
    from Photo 1, with the bottom-right pong-table occlusion cleanly painted back to kraft cardboard!
    """
    # Move top 3px down cleanly below the yellow Penguins street sign!
    quad = [(194.0, 201.0), (360.0, 202.0), (360.0, 281.0), (192.0, 280.0)]
    rect = rectify_quad(chroma_denoise(p1, 0.7), quad, (1024, 640))
    delit = delight_to_albedo(
        rect,
        wb_rgb=(1.0, 0.72, 0.52),
        blur_frac=6,
        flatten_strength=0.60,
        target_mean=0.32,
        sat_boost=1.08,
        sharpen_radius=1.4,
        sharpen_pct=135,
    )
    arr = np.asarray(delit, dtype=np.float32).copy()

    # Sample clean kraft brown cardboard tone from left blank area + match local brightness smoothly
    kraft = np.median(arr[40:580, 20:130, :].reshape(-1, 3), axis=0)
    yy, xx = np.mgrid[0:640, 0:1024].astype(np.float32)
    flute = np.sin(2.0 * math.pi * yy / 10.0) * 1.1
    kraft_noise = periodic_fbm(640, 1024, [(8, 8, 0.5), (32, 32, 0.5)], seed=630)
    kraft_tex = kraft[None, None, :] * (0.95 + 0.10 * kraft_noise[:, :, None]) + flute[:, :, None]

    # Seamless feathered heal over bottom-right pong-table occlusion (x > 610, y > 470)
    pong_mask = np.clip((xx - 600.0) / 42.0, 0.0, 1.0) * np.clip((yy - 468.0) / 40.0, 0.0, 1.0)
    pong_mask = pong_mask * pong_mask * (3.0 - 2.0 * pong_mask)
    arr = arr * (1.0 - pong_mask[:, :, None]) + kraft_tex * pong_mask[:, :, None]

    # Also crisp up the left kraft strip and draw razor-sharp black shipping icons over the exact photo placement
    # (in Photo 1, icons sit at x in [155..275], y in [100..540])
    icon_bg = np.clip((xx - 140.0) / 14.0, 0.0, 1.0) * np.clip((290.0 - xx) / 14.0, 0.0, 1.0) * np.clip(
        (yy - 85.0) / 14.0, 0.0, 1.0
    ) * np.clip((565.0 - yy) / 14.0, 0.0, 1.0)
    arr = arr * (1.0 - 0.85 * icon_bg[:, :, None]) + kraft_tex * (0.85 * icon_bg[:, :, None])

    box = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")
    d = ImageDraw.Draw(box)
    ink = (28, 24, 22)

    # 4 rotated black corrugated-box shipping icons (matching Photo 1: top=handle/do-not-clamp, 2=keep-dry/up arrows, 3=arrows, 4=fragile wineglass!)
    # 1. Stacking / box clamp icon (y ~ 155)
    d.rectangle([162, 118, 266, 198], outline=ink, width=5)
    d.line([(182, 118), (182, 198)], fill=ink, width=5)
    d.line([(246, 118), (246, 198)], fill=ink, width=5)
    d.rectangle([196, 138, 232, 178], fill=ink)

    # 2. Horizontal double THIS-WAY-UP arrows (y ~ 260, pointing left as box lies on its side!)
    d.line([(162, 238), (266, 238)], fill=ink, width=7)
    d.polygon([(156, 238), (182, 222), (182, 254)], fill=ink)
    d.line([(162, 280), (266, 280)], fill=ink, width=7)
    d.polygon([(156, 280), (182, 264), (182, 296)], fill=ink)
    d.line([(272, 218), (272, 300)], fill=ink, width=6)

    # 3. Single bold handling arrow / keep dry umbrella (y ~ 382)
    d.line([(170, 380), (266, 380)], fill=ink, width=8)
    d.polygon([(156, 380), (188, 360), (188, 400)], fill=ink)
    d.arc([246, 376, 272, 404], 0, 180, fill=ink, width=6)

    # 4. Fragile wineglass icon (sideways, y ~ 495)
    d.chord([160, 456, 224, 530], 90, 270, fill=ink)
    d.line([(220, 493), (264, 493)], fill=ink, width=7)
    d.line([(264, 466), (264, 520)], fill=ink, width=7)

    # Subtle kraft border & crease shadow
    d.rectangle([0, 0, 1023, 639], outline=(88, 64, 42), width=6)
    add_subtle_micrograin(box, 2.5, 631).save(out_dir / "cardboard_box.png", optimize=True)


def generate_sticker_cabinet(out_dir: Path) -> None:
    """
    512x640 white sticker-bombed Monster Energy / Rockstar / skate cabinet door matching Photo 3 (`p3_stickers.png`).
    """
    W, H = 512, 640
    im = Image.new("RGB", (W, H), (226, 221, 210))
    arr = np.asarray(im, dtype=np.float32)
    paint = periodic_fbm(H, W, [(6, 6, 0.5), (24, 24, 0.5)], seed=640)
    arr *= 0.94 + 0.10 * paint[:, :, None]
    im = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")
    d = ImageDraw.Draw(im)

    # Subtle cabinet door bevel border
    d.rectangle([8, 8, W - 9, H - 9], outline=(176, 170, 158), width=4)
    d.rectangle([16, 16, W - 17, H - 17], outline=(238, 234, 225), width=2)

    # Helper to draw 5-point star sticker (Rockstar style)
    def draw_star(cx, cy, r_out, r_in, fill, outline):
        pts = []
        for i in range(10):
            ang = -math.pi / 2 + i * math.pi / 5.0
            r = r_out if i % 2 == 0 else r_in
            pts.append((cx + r * math.cos(ang), cy + r * math.sin(ang)))
        d.polygon(pts, fill=fill, outline=outline)
        for i in range(10):
            d.line([pts[i], pts[(i + 1) % 10]], fill=outline, width=4)

    # 1. Top radioactive / yellow hazard bar & green block sticker (matching top of Photo 3 door)
    d.rectangle([170, 32, 336, 98], fill=(235, 198, 30), outline=(28, 26, 24), width=3)
    for ang in (0, 120, 240):
        d.pieslice([224, 38, 282, 94], ang, ang + 60, fill=(28, 26, 24))
    d.ellipse([246, 59, 260, 73], fill=(235, 198, 30), outline=(28, 26, 24), width=2)
    d.rectangle([346, 36, 444, 86], fill=(42, 132, 52), outline=(24, 24, 24), width=3)
    d.rectangle([72, 46, 156, 92], fill=(32, 34, 38), outline=(210, 210, 210), width=2)

    # 2. Two iconic yellow/gold Rockstar stars flanking upper-center!
    draw_star(132, 195, 76, 32, (236, 196, 36), (26, 24, 22))
    draw_star(132, 195, 44, 18, (26, 24, 22), (236, 196, 36))
    draw_star(382, 178, 72, 30, (236, 196, 36), (26, 24, 22))
    draw_star(382, 178, 42, 17, (26, 24, 22), (236, 196, 36))

    # 3. Center-top dark skull / skate badge
    d.rounded_rectangle([226, 114, 288, 192], radius=14, fill=(28, 28, 30), outline=(228, 228, 228), width=3)
    d.ellipse([240, 128, 274, 162], fill=(230, 226, 218))
    d.ellipse([246, 138, 254, 148], fill=(24, 24, 26))
    d.ellipse([260, 138, 268, 148], fill=(24, 24, 26))

    # 4. HERO CENTER: Iconic 3-claw Monster Energy style lime-green/black jagged M decal!
    d.rounded_rectangle([196, 216, 324, 388], radius=12, fill=(24, 26, 24))
    claw_green = (128, 224, 42)
    # Three vertical jagged claw slashes
    d.polygon([(210, 232), (236, 238), (232, 368), (222, 378), (218, 250)], fill=claw_green)
    d.polygon([(248, 226), (274, 232), (268, 376), (258, 382), (254, 246)], fill=claw_green)
    d.polygon([(286, 234), (312, 242), (302, 364), (292, 372), (290, 254)], fill=claw_green)
    d.line([(208, 236), (312, 240)], fill=claw_green, width=8)

    # 5. Lower-left yellow circular hand/surf emblem (matches Photo 3!)
    d.ellipse([52, 294, 190, 432], fill=(236, 200, 32), outline=(26, 26, 24), width=6)
    d.ellipse([66, 308, 176, 418], outline=(26, 26, 24), width=3)
    # Stylized dark palm/shaka silhouette inside yellow circle
    d.polygon([(94, 388), (86, 344), (100, 340), (108, 366), (114, 328), (128, 328), (130, 364),
               (142, 336), (154, 344), (144, 392)], fill=(26, 24, 22))

    # 6. Lower-right tall vertical oval surf/skate S-emblem (matches Photo 3!)
    d.ellipse([362, 298, 456, 496], fill=(240, 238, 232), outline=(24, 28, 32), width=7)
    d.arc([382, 324, 438, 405], 110, 350, fill=(24, 28, 32), width=12)
    d.arc([380, 392, 436, 472], 290, 170, fill=(24, 28, 32), width=12)

    # 7. Red/black circular badge + lower skate brand text decals ("WCC", "ELEMENT", "VOLCOM" style)
    d.ellipse([322, 278, 368, 324], fill=(196, 34, 34), outline=(24, 24, 24), width=3)
    d.rectangle([194, 402, 344, 456], fill=(30, 28, 26))
    f_sk = get_font(["impact.ttf", "ariblk.ttf"], 34)
    f_sk2 = get_font(["ROCKB.TTF", "arialbd.ttf"], 38)
    draw_centered_text(d, 269, 429, "MONSTER", f_sk, (132, 224, 48))

    draw_centered_text(d, 118, 478, "WCC", f_sk2, (28, 34, 48))
    d.rounded_rectangle([54, 514, 212, 578], radius=8, fill=(28, 30, 34), outline=(220, 42, 42), width=4)
    draw_centered_text(d, 133, 546, "DC SHOES", get_font(["ariblk.ttf", "arialbd.ttf"], 26), (240, 238, 232))

    d.rounded_rectangle([232, 488, 362, 558], radius=8, fill=(208, 42, 38), outline=(24, 24, 24), width=3)
    draw_centered_text(d, 297, 523, "SKATE", get_font(["impact.ttf", "arialbd.ttf"], 36), (248, 244, 232))

    d.ellipse([378, 522, 452, 594], fill=(32, 118, 186), outline=(24, 24, 24), width=4)
    draw_centered_text(d, 415, 558, "420", get_font(["ariblk.ttf"], 24), (245, 245, 245))

    im = add_subtle_micrograin(im, strength=2.4, seed=641)
    im.save(out_dir / "sticker_cabinet.png", optimize=True)


# ---------------------------------------------------------------------------
# TIER 2: Razor-Sharp Procedural / Typographic Hero Reconstructions
# ---------------------------------------------------------------------------

def generate_pong_tabletop(out_dir: Path) -> None:
    """
    2048x1024 custom Beer Pong tabletop ('K R A Z' alternating red & sky-blue varsity block letters)
    + matching 2048x1024 clearcoat micro-roughness map ('pong_tabletop_rough.png').
    ZERO baked cyan glare so Three.js clearcoat + PMREM reflects the real glowing fridge dynamically!

    UV orientation:
      U (0..1, left..right, 2048px) = Table length South -> North: [ K | R | A | Z ]
      V (0..1, top..bottom, 1024px) = Table width West edge (top) -> East/fridge edge (bottom)
      Matches BOTH Photo 1 (North Z + A) and Photo 2 (South K + R + A + Z) to the millimeter!
    """
    W, H = 2048, 1024
    # Subtle plywood base grain under paint (barely shows through warm white paint + clearcoat)
    wood = periodic_fbm(H, W, [(4, 16, 0.50), (16, 64, 0.35), (48, 192, 0.15)], seed=701)

    # Outer border: warm medium grey painted perimeter (#8a837b) matching Photo 1 & 2!
    grey_col = np.array([140.0, 133.0, 125.0], dtype=np.float32)
    white_col = np.array([239.0, 235.0, 226.0], dtype=np.float32)
    arr = np.broadcast_to(grey_col, (H, W, 3)).copy()
    arr *= 0.96 + 0.08 * wood[:, :, None]

    im = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")
    d = ImageDraw.Draw(im)

    w_fill = (240, 236, 227)
    g_fill = (138, 131, 122)
    red_paint = (218, 28, 34)      # Vivid varsity red (#da1c22)
    blue_paint = (48, 146, 214)    # Vivid sky-blue (#3092d6)
    seam_dark = (58, 52, 46)

    # Geometry matching Photo 1 & Photo 2 exact frame tape stripes!
    # Outer grey margin ~72px on top/bottom, ~66px on left/right, crossed by crisp 28px white frame stripes
    # extending all the way to the outer plywood edge (forming iconic grey corner squares!)
    bw = 26  # white frame line thickness
    my = 76  # top/bottom inner border start
    mx = 68  # left/right inner border start

    # 4 letter panel inner boxes (with center fold seam at x=1024 and twin white stripes between panels!)
    # Half 1 (South, left): x in [mx .. 1024], Half 2 (North, right): x in [1024 .. W-mx]
    # Panel X intervals (inside white borders):
    # Left half:  K = [94..506], divider grey+white [506..560], R = [560..988]
    # Center fold: [988..1060] (white | grey | hinge seam | grey | white)
    # Right half: A = [1060..1488], divider [1488..1542], Z = [1542..1954]
    panels = [
        ("K", red_paint, 96, 514),
        ("R", blue_paint, 566, 984),
        ("A", red_paint, 1064, 1482),
        ("Z", blue_paint, 1534, 1952),
    ]

    # Paint crisp warm-white panel interiors
    for _, _, x0, x1 in panels:
        d.rectangle([x0 - bw, my, x1 + bw, H - my], fill=w_fill)

    # Full-width horizontal white border stripes extending edge-to-edge (exact Photo 1 & 2 detail!)
    d.rectangle([0, my, W, my + bw], fill=w_fill)
    d.rectangle([0, H - my - bw, W, H - my], fill=w_fill)

    # Full-height vertical white border stripes extending edge-to-edge on outer ends & between panels!
    for vx in [mx, 514, 540, 984, 1038, 1482, 1508, W - mx - bw]:
        d.rectangle([vx, 0, vx + bw, H], fill=w_fill)

    # Narrow grey divider strips between double white lines (exact match to Photo 1 between Z & A!)
    for gx0, gx1 in [(514 + bw, 540), (1482 + bw, 1508)]:
        d.rectangle([gx0, 0, gx1, H], fill=g_fill)

    # Center folding hinge zone (x = 1010..1038): grey strip + thin dark hinged table split at x = 1024!
    d.rectangle([1010, 0, 1038, H], fill=g_fill)
    d.rectangle([1021, 0, 1027, H], fill=seam_dark)

    # Draw custom razor-sharp giant geometric varsity block letters K, R, A, Z filling each panel!
    # Vertical span inside panel: y_top = my + bw + 28 = 130, y_bot = H - my - bw - 28 = 894 (height = 764 px!)
    yt, yb = 132, 892
    # Render each letter cleanly with crisp vector geometry matching the bold painted strokes in Photos 1 & 2!

    # --- 1. RED 'K' (Southmost, x in [120..490]) ---
    kx0, kx1 = 122, 488
    sw = 112  # stroke thickness
    # Left vertical spine
    d.rectangle([kx0, yt, kx0 + sw, yb], fill=red_paint)
    # Upper diagonal arm (meets spine around y=515, flares to top-right)
    d.polygon([(kx0 + sw - 12, 470), (kx1 - 102, yt), (kx1, yt), (kx0 + sw + 38, 520)], fill=red_paint)
    # Lower diagonal leg (kicks out from upper arm down to bottom-right)
    d.polygon([(kx0 + sw + 20, 445), (kx0 + sw + 106, 378), (kx1, yb), (kx1 - 110, yb)], fill=red_paint)

    # --- 2. SKY-BLUE 'R' (Center-South, x in [590..958]) ---
    rx0, rx1 = 590, 958
    # Left spine
    d.rectangle([rx0, yt, rx0 + sw, yb], fill=blue_paint)
    # Rounded upper bowl (y in [yt..545])
    d.rounded_rectangle([rx0, yt, rx1, 554], radius=165, fill=blue_paint)
    # Square off left side of bowl
    d.rectangle([rx0, yt, rx0 + 180, 554], fill=blue_paint)
    # Inner white counter of R bowl
    d.rounded_rectangle([rx0 + sw, yt + 96, rx1 - 102, 456], radius=70, fill=w_fill)
    d.rectangle([rx0 + sw, yt + 96, rx0 + sw + 90, 456], fill=w_fill)
    # Lower diagonal kicking leg of R
    d.polygon([(rx0 + sw + 40, 516), (rx0 + sw + 154, 516), (rx1, yb), (rx1 - 116, yb)], fill=blue_paint)

    # --- 3. RED 'A' (Center-North, x in [1090..1456]) — matches BOTH Photo 1 & Photo 2 exact arch-top A! ---
    ax0, ax1 = 1090, 1456
    # Bold rounded-top varsity 'A' (looks identical to the curved-arch red shape in Photo 1 & 2!)
    d.rounded_rectangle([ax0, yt, ax1, yb], radius=178, fill=red_paint)
    # Square off bottom of legs
    d.rectangle([ax0, yb - 200, ax1, yb], fill=red_paint)
    # Upper counter hole (flat bottom, rounded arch top — exact match to Photo 1!)
    d.rounded_rectangle([ax0 + sw, yt + 102, ax1 - sw, 476], radius=68, fill=w_fill)
    d.rectangle([ax0 + sw, 360, ax1 - sw, 476], fill=w_fill)
    # Lower open space between legs below crossbar (y in [580..yb])
    d.rectangle([ax0 + sw, 582, ax1 - sw, yb + 4], fill=w_fill)

    # --- 4. SKY-BLUE 'Z' (Northmost, x in [1560..1926]) — exact razor-clean diagonal corners! ---
    zx0, zx1 = 1560, 1926
    d.rectangle([zx0, yt, zx1, yt + 106], fill=blue_paint)
    d.rectangle([zx0, yb - 106, zx1, yb], fill=blue_paint)
    d.polygon([(zx1 - 120, yt), (zx1, yt), (zx1, yt + 106), (zx0 + 120, yb), (zx0, yb), (zx0, yb - 106)], fill=blue_paint)

    # Subtle authentic clearcoat/wood finish micro-variation (very subtle so table stays razor-sharp!)
    final_arr = np.asarray(im, dtype=np.float32)
    final_arr *= 0.985 + 0.03 * wood[:, :, None]
    # Re-sharpen hinge seam line & tiny plywood chamfer along outer 10px edge
    final_arr[:, 1021:1027, :] *= 0.45
    ply_rim = np.array([172.0, 140.0, 102.0], dtype=np.float32)
    final_arr[:8, :, :] = ply_rim
    final_arr[-8:, :, :] = ply_rim
    final_arr[:, :8, :] = ply_rim
    final_arr[:, -8:, :] = ply_rim

    Image.fromarray(np.clip(final_arr, 0, 255).astype(np.uint8), "RGB").save(
        out_dir / "pong_tabletop.png", optimize=True
    )

    # --- Matching 2048x1024 Clearcoat Roughness Map (`pong_tabletop_rough.png`) ---
    # Very glossy epoxy surface (roughness ~0.08..0.15) with authentic subtle beer-pong cup-rack rings,
    # slight hand/elbow wear patches, and matte roughness on the outer plywood edge & center fold seam!
    rng = np.random.default_rng(705)
    micro_r = periodic_fbm(H, W, [(6, 12, 0.45), (24, 48, 0.35), (96, 192, 0.20)], seed=706)
    rough = 0.09 + 0.06 * micro_r

    # Add subtle 10-cup triangle water/beer ring imprints on BOTH ends of the table!
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    for side in (-1, 1):
        # Triangle rack near each end (x ~ 270 and x ~ 1778)
        for row in range(4):
            for col_i in range(row + 1):
                cx = (210 + row * 72) if side < 0 else (W - 210 - row * 72)
                cy = H / 2.0 + (col_i - row / 2.0) * 78.0
                dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
                ring = np.exp(-0.5 * ((dist - 31.0) / 3.2) ** 2) * 0.11
                rough += ring

    # Faint scattered stray cup rings & hairline micro-scuffs
    for _ in range(14):
        cx = rng.uniform(180, W - 180)
        cy = rng.uniform(140, H - 140)
        dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
        rough += np.exp(-0.5 * ((dist - rng.uniform(28, 35)) / 3.0) ** 2) * rng.uniform(0.04, 0.09)

    # Matte center fold seam & outer plywood edge
    rough[:, 1018:1030] = 0.72
    rough[:10, :] = 0.68
    rough[-10:, :] = 0.68
    rough[:, :10] = 0.68
    rough[:, -10:] = 0.68

    rough_u8 = np.clip(np.round(rough * 255.0), 16, 220).astype(np.uint8)
    Image.fromarray(rough_u8, "L").save(out_dir / "pong_tabletop_rough.png", optimize=True)


def generate_garage_signs(out_dir: Path) -> None:
    """
    Razor-sharp procedural/typographic reconstructions of all 11 hero signs + dartboard + door red sign
    matching Photos 1 & 2 exact layouts & vintage palettes (ZERO blur, ZERO glare!).
    """
    # 1. coke_5c_header.png (1024x340) — Above white entry door ("DRINK Coca-Cola IN BOTTLES 5¢")
    im = Image.new("RGB", (1024, 340), (236, 230, 218))
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 1023, 339], outline=(24, 24, 26), width=38)
    d.rectangle([48, 48, 975, 291], outline=(36, 34, 34), width=5)
    f_drink = get_font(["BOD_B.TTF", "georgiab.ttf"], 30)
    f_coke = get_font(["BRUSHSCI.TTF", "SCRIPTBL.TTF", "VIVALDII.TTF", "georgiab.ttf"], 172)
    f_bot = get_font(["BOD_BLAR.TTF", "ROCKB.TTF", "arialbd.ttf"], 34)
    f_5c = get_font(["BOD_BLAR.TTF", "georgiab.ttf"], 66)
    draw_centered_text(d, 512, 82, "DRINK", f_drink, (168, 22, 26))
    draw_centered_text(d, 512, 162, "Coca-Cola", f_coke, (176, 22, 26), stroke_width=2, stroke_fill=(110, 12, 14))
    draw_centered_text(d, 448, 256, "IN BOTTLES", f_bot, (26, 24, 24))
    draw_centered_text(d, 692, 248, "5¢", f_5c, (26, 24, 24))
    add_tin_weathering(im, strength=0.65, seed=710).save(out_dir / "coke_5c_header.png", optimize=True)

    # 2. coke_sold_here.png (1024x180) — Crimson vintage tin ("Coca-Cola SOLD HERE")
    im = Image.new("RGB", (1024, 180), (172, 24, 28))
    d = ImageDraw.Draw(im)
    d.rectangle([10, 10, 1013, 169], outline=(235, 228, 214), width=5)
    # Mounting grommets
    for gx, gy in [(32, 32), (991, 32), (32, 147), (991, 147)]:
        d.ellipse([gx - 8, gy - 8, gx + 8, gy + 8], fill=(224, 216, 202), outline=(45, 22, 22), width=2)
    f_c2 = get_font(["BRUSHSCI.TTF", "SCRIPTBL.TTF"], 112)
    f_sold = get_font(["HATTEN.TTF", "ARIALNB.TTF", "impact.ttf"], 98)
    draw_centered_text(d, 280, 88, "Coca-Cola", f_c2, (240, 236, 226))
    draw_centered_text(d, 745, 92, "SOLD HERE", f_sold, (240, 234, 220))
    add_tin_weathering(im, strength=0.85, seed=711).save(out_dir / "coke_sold_here.png", optimize=True)

    # 3. puck_stops_here.png (1024x160) — Dark navy hockey street plaque ("THE PUCK STOPS HERE")
    im = Image.new("RGB", (1024, 160), (26, 32, 44))
    d = ImageDraw.Draw(im)
    d.rectangle([10, 10, 1013, 149], outline=(228, 224, 214), width=6)
    d.rectangle([20, 20, 1003, 139], outline=(110, 122, 142), width=2)
    # Hockey puck icon on left
    d.ellipse([48, 52, 128, 114], fill=(14, 15, 18), outline=(224, 220, 212), width=3)
    d.ellipse([48, 44, 128, 86], fill=(38, 42, 50), outline=(224, 220, 212), width=3)
    f_puck = get_font(["HATTEN.TTF", "impact.ttf", "ARIALNB.TTF"], 92)
    draw_centered_text(d, 565, 82, "THE PUCK STOPS HERE", f_puck, (236, 234, 226))
    add_tin_weathering(im, strength=0.80, seed=712).save(out_dir / "puck_stops_here.png", optimize=True)

    # 4. whiteboard_hockey.png (1024x440) — Black-framed Molson Canadian / Hockey 3-bottle dry-erase board
    im = Image.new("RGB", (1024, 440), (240, 238, 232))
    d = ImageDraw.Draw(im)
    # Thick black frame + crisp red inner pinstripe border (exact match to Photo 1!)
    d.rectangle([0, 0, 1023, 439], outline=(20, 20, 22), width=24)
    d.rounded_rectangle([34, 32, 989, 407], radius=16, outline=(182, 24, 28), width=5)

    # Left third: 3 amber-red Molson Canadian bottles with white neck labels & red maple leaves
    def draw_beer_bottle(bx: int, top_y: int, bw_b: int, bh_b: int) -> None:
        # Neck
        nw = int(bw_b * 0.36)
        d.rectangle([bx - nw // 2, top_y, bx + nw // 2, top_y + int(bh_b * 0.34)], fill=(96, 22, 18))
        # Cap
        d.rectangle([bx - nw // 2 - 4, top_y - 6, bx + nw // 2 + 4, top_y + 12], fill=(210, 178, 62))
        # Shoulder + body
        d.pieslice([bx - bw_b // 2, top_y + int(bh_b * 0.24), bx + bw_b // 2, top_y + int(bh_b * 0.56)], 180, 360, fill=(112, 24, 20))
        d.rectangle([bx - bw_b // 2, top_y + int(bh_b * 0.40), bx + bw_b // 2, top_y + bh_b], fill=(116, 24, 20))
        # Gloss highlight stripe
        d.rectangle([bx - bw_b // 2 + 10, top_y + int(bh_b * 0.42), bx - bw_b // 2 + 20, top_y + bh_b - 12], fill=(176, 68, 56))
        # White & red Canadian label
        ly0 = top_y + int(bh_b * 0.48)
        ly1 = top_y + int(bh_b * 0.78)
        d.rectangle([bx - bw_b // 2 + 6, ly0, bx + bw_b // 2 - 6, ly1], fill=(238, 234, 226), outline=(176, 24, 28), width=3)
        # Red maple diamond/leaf crest
        cy = (ly0 + ly1) // 2
        d.polygon([(bx, cy - 22), (bx + 18, cy), (bx, cy + 22), (bx - 18, cy)], fill=(190, 24, 28))

    draw_beer_bottle(102, 142, 76, 260)
    draw_beer_bottle(266, 134, 80, 268)
    draw_beer_bottle(184, 96, 92, 306)

    # Top-center hockey header & maple leaf scoreboard
    f_wb1 = get_font(["ARIALNB.TTF", "arialbd.ttf"], 28)
    f_wb2 = get_font(["ariblk.ttf", "arialbd.ttf"], 34)
    f_wb_hand = get_font(["segoesc.ttf", "Inkfree.ttf", "comic.ttf"], 28)
    draw_centered_text(d, 632, 78, "THERE'S NOTHING LIKE A", f_wb1, (180, 24, 28))
    draw_centered_text(d, 632, 114, "COLD ONE ON GAME NIGHT", f_wb2, (28, 28, 32))

    # Maple leaf crest flanked by score boxes
    d.rectangle([488, 152, 566, 198], fill=(192, 26, 30), outline=(28, 28, 30), width=2)
    draw_centered_text(d, 527, 175, "HOME", get_font(["ARIALNB.TTF"], 22), (245, 242, 236))
    d.rectangle([698, 152, 776, 198], fill=(192, 26, 30), outline=(28, 28, 30), width=2)
    draw_centered_text(d, 737, 175, "AWAY", get_font(["ARIALNB.TTF"], 22), (245, 242, 236))
    # Stylized red/black maple leaf
    mx_c, my_c = 632, 175
    d.polygon(
        [(mx_c, my_c - 30), (mx_c + 12, my_c - 10), (mx_c + 30, my_c - 12), (mx_c + 18, my_c + 8),
         (mx_c + 24, my_c + 20), (mx_c + 4, my_c + 16), (mx_c + 4, my_c + 30), (mx_c - 4, my_c + 30),
         (mx_c - 4, my_c + 16), (mx_c - 24, my_c + 20), (mx_c - 18, my_c + 8), (mx_c - 30, my_c - 12),
         (mx_c - 12, my_c - 10)],
        fill=(32, 30, 30),
    )
    # Subtle dry-erase tally marks & notes (clean spacing well clear of bottom-right CANADIAN badge!)
    d.text((420, 222), "PENS  4  -  2  LEAFS", font=f_wb_hand, fill=(68, 72, 86))
    d.text((420, 270), "WASHERS CHAMPS:", font=f_wb_hand, fill=(142, 52, 56))
    d.text((420, 318), "RED  |||   BLUE  ||", font=f_wb_hand, fill=(58, 66, 82))
    # Small Molson-style red badge bottom right
    d.rounded_rectangle([820, 342, 958, 390], radius=8, fill=(186, 26, 30))
    draw_centered_text(d, 889, 366, "CANADIAN", get_font(["ARIALNB.TTF", "arialbd.ttf"], 24), (246, 244, 238))
    add_subtle_micrograin(im, 1.8, 713).save(out_dir / "whiteboard_hockey.png", optimize=True)

    # 5. penguins_street.png (1024x160) — Gold yellow "PITTSBURGH PENGUINS AVE" street sign
    im = Image.new("RGB", (1024, 160), (234, 174, 24))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([8, 8, 1015, 151], radius=16, outline=(22, 20, 18), width=8)
    f_pg1 = get_font(["ARIALNB.TTF", "arialbd.ttf"], 36)
    f_pg2 = get_font(["HATTEN.TTF", "impact.ttf", "ARIALNB.TTF"], 108)
    f_pg3 = get_font(["ARIALNB.TTF", "arialbd.ttf"], 46)
    draw_centered_text(d, 150, 82, "PITTSBURGH", f_pg1, (20, 18, 16))
    draw_centered_text(d, 560, 82, "PENGUINS", f_pg2, (20, 18, 16))
    draw_centered_text(d, 916, 82, "AVE", f_pg3, (20, 18, 16))
    add_tin_weathering(im, strength=0.75, seed=714).save(out_dir / "penguins_street.png", optimize=True)

    # 6. pong_house_rules.png (768x1024) — Vintage yellow/parchment "BEER PONG HOUSE RULES" poster
    im = Image.new("RGB", (768, 1024), (218, 186, 78))
    d = ImageDraw.Draw(im)
    d.rectangle([20, 20, 747, 1003], outline=(34, 28, 20), width=6)
    d.rectangle([32, 32, 735, 991], outline=(138, 42, 24), width=3)
    f_hr_t = get_font(["impact.ttf", "HATTEN.TTF", "ariblk.ttf"], 94)
    f_hr_s = get_font(["HATTEN.TTF", "ARIALNB.TTF", "impact.ttf"], 66)
    f_hr_h = get_font(["ARIALNB.TTF", "arialbd.ttf"], 30)
    f_hr_b = get_font(["ARIALN.TTF", "arial.ttf"], 22)
    draw_centered_text(d, 384, 92, "BEER PONG", f_hr_t, (30, 24, 18))
    draw_centered_text(d, 384, 174, "HOUSE RULES", f_hr_s, (158, 34, 22))
    d.line([(64, 220), (704, 220)], fill=(34, 28, 20), width=5)

    rules = [
        ("1. EYE-TO-EYE FOR FIRST SHOT", "Shoot simultaneously while making eye contact."),
        ("2. ELBOWS BEHIND THE TABLE", "Watch the line! Any elbow violation voids the cup."),
        ("3. BOUNCE SHOTS COUNT AS TWO", "Bounced shots may be swatted away by defense."),
        ("4. ROLLBACKS & BALLS BACK", "Both teammates sink a cup -> balls come right back!"),
        ("5. HEATING UP & ON FIRE", "Hit 2 in a row to call Heating Up; 3rd = shoot til miss."),
        ("6. TWO RE-RACKS PER GAME", "Allowed at 6, 4, 3, or 2 cups. No mid-turn re-racks."),
        ("7. DEATH CUP & ISLAND", "Sink the cup in opponent's hand = instant game over!"),
        ("8. REDEMPTION / REBUTTAL", "Losing team shoots until a miss to force overtime."),
    ]
    y_cur = 258
    for title, desc in rules:
        draw_centered_text(d, 384, y_cur, title, f_hr_h, (30, 24, 18))
        draw_centered_text(d, 384, y_cur + 32, desc, f_hr_b, (56, 46, 30))
        d.line([(96, y_cur + 58), (672, y_cur + 58)], fill=(120, 98, 42), width=2)
        y_cur += 88
    add_tin_weathering(im, strength=0.95, seed=715).save(out_dir / "pong_house_rules.png", optimize=True)

    # 7. pong_cup_sign.png (1024x736) — Aged cream vintage "BEER PONG" red Solo cup pyramid poster
    im = Image.new("RGB", (1024, 736), (210, 190, 152))
    d = ImageDraw.Draw(im)
    # Subtle vintage sunburst rays radiating from center
    cx_s, cy_s = 512, 390
    for k in range(18):
        a0 = k * (2 * math.pi / 18.0)
        a1 = a0 + (math.pi / 18.0)
        p1 = (cx_s + 720 * math.cos(a0), cy_s + 720 * math.sin(a0))
        p2 = (cx_s + 720 * math.cos(a1), cy_s + 720 * math.sin(a1))
        d.polygon([(cx_s, cy_s), p1, p2], fill=(198, 174, 134))

    d.rectangle([18, 18, 1005, 717], outline=(94, 62, 38), width=8)
    d.rectangle([32, 32, 991, 703], outline=(168, 36, 34), width=3)

    # Draw iconic perspective 10-cup red Solo cup pyramid with frothy foam rims (matching Photo 2!)
    def draw_solo_cup(cx: float, cy: float, w_top: float, h_cup: float) -> None:
        w_bot = w_top * 0.72
        # Cup body trapezoid
        d.polygon(
            [(cx - w_top / 2, cy), (cx + w_top / 2, cy), (cx + w_bot / 2, cy + h_cup), (cx - w_bot / 2, cy + h_cup)],
            fill=(196, 32, 40),
            outline=(118, 16, 22),
        )
        # Subtle ribbed highlight lines
        d.line([(cx - w_top * 0.45, cy + h_cup * 0.25), (cx + w_top * 0.45, cy + h_cup * 0.25)], fill=(224, 72, 74), width=3)
        d.line([(cx - w_top * 0.41, cy + h_cup * 0.55), (cx + w_top * 0.41, cy + h_cup * 0.55)], fill=(154, 20, 26), width=3)
        # White top rim + frothy beer foam
        d.ellipse([cx - w_top / 2 - 2, cy - 16, cx + w_top / 2 + 2, cy + 16], fill=(242, 238, 228), outline=(146, 132, 118), width=3)
        d.ellipse([cx - w_top * 0.42, cy - 11, cx + w_top * 0.42, cy + 11], fill=(236, 202, 108))

    # Back row (4 cups) -> front tip (1 cup)
    rows_cups = [
        (4, 286, 110, 175),
        (3, 336, 114, 182),
        (2, 388, 118, 190),
        (1, 444, 124, 196),
    ]
    for cnt, ry, wt, hc in rows_cups:
        spacing = wt * 0.94
        start_x = 512 - (cnt - 1) * spacing / 2.0
        for i in range(cnt):
            draw_solo_cup(start_x + i * spacing, ry, wt, hc)

    # Floating white ping pong balls
    for bx, by, br in [(220, 415, 26), (795, 368, 24), (725, 588, 22)]:
        d.ellipse([bx - br, by - br, bx + br, by + br], fill=(248, 244, 232), outline=(130, 118, 102), width=3)

    f_bp = get_font(["ROCKB.TTF", "COOPBL.TTF", "impact.ttf"], 114)
    f_bp_sub = get_font(["ARIALNB.TTF", "arialbd.ttf"], 34)
    draw_centered_text(d, 512, 116, "BEER PONG", f_bp, (184, 30, 32), stroke_width=5, stroke_fill=(242, 234, 214))
    draw_centered_text(d, 512, 194, "SINK IT • DRINK IT • CHAMPIONSHIP PLAY", f_bp_sub, (72, 48, 30))
    add_tin_weathering(im, strength=1.0, seed=716).save(out_dir / "pong_cup_sign.png", optimize=True)

    # 8. pong_racks.png (768x1024) — Vintage teal "BEER PONG RACKS" formation poster (exact match to Photo 2!)
    im = Image.new("RGB", (768, 1024), (26, 104, 124))
    d = ImageDraw.Draw(im)
    # Red top header banner
    d.rectangle([18, 18, 749, 1005], outline=(218, 210, 186), width=5)
    d.rectangle([28, 28, 739, 126], fill=(182, 34, 34))
    f_rt = get_font(["impact.ttf", "HATTEN.TTF", "ariblk.ttf"], 66)
    draw_centered_text(d, 384, 76, "BEER PONG RACKS", f_rt, (242, 236, 218))

    # Large hero 10-cup starting triangle rack at top center
    for row in range(4):
        n_c = 4 - row
        sx = 384 - (n_c - 1) * 52 / 2.0
        cy = 186 + row * 48
        for i in range(n_c):
            cx = sx + i * 52
            d.ellipse([cx - 21, cy - 21, cx + 21, cy + 21], fill=(220, 102, 44), outline=(242, 234, 212), width=4)
            d.ellipse([cx - 12, cy - 12, cx + 12, cy + 12], fill=(238, 196, 88))
    draw_centered_text(d, 384, 386, "CLASSIC 10-CUP TRIANGLE", get_font(["ARIALNB.TTF", "arialbd.ttf"], 26), (238, 230, 204))
    d.line([(56, 414), (712, 414)], fill=(190, 208, 208), width=3)

    # 4x4 grid of classic Beer Pong re-rack diagrams (matching Photo 2's iconic teal poster!)
    formations = [
        ("6 TRIANGLE", [(-1, 0), (0, 0), (1, 0), (-0.5, 1), (0.5, 1), (0, 2)]),
        ("6 DIAMOND", [(0, 0), (-0.7, 0.8), (0.7, 0.8), (-0.7, 1.6), (0.7, 1.6), (0, 2.4)]),
        ("6 BOWTIE", [(-0.8, 0), (0.8, 0), (0, 0.9), (-0.8, 1.8), (0.8, 1.8), (0, 2.4)]),
        ("6 LINE", [(0, 0), (0, 0.5), (0, 1.0), (0, 1.5), (0, 2.0), (0, 2.5)]),
        ("4 DIAMOND", [(0, 0), (-0.7, 0.9), (0.7, 0.9), (0, 1.8)]),
        ("4 SQUARE", [(-0.6, 0.3), (0.6, 0.3), (-0.6, 1.5), (0.6, 1.5)]),
        ("4 ZIPPER", [(-0.5, 0), (0.5, 0.6), (-0.5, 1.2), (0.5, 1.8)]),
        ("4 T-RACK", [(-0.9, 0.2), (0, 0.2), (0.9, 0.2), (0, 1.3)]),
        ("3 TRIANGLE", [(-0.6, 0.3), (0.6, 0.3), (0, 1.3)]),
        ("3 STOPLIGHT", [(0, 0), (0, 0.9), (0, 1.8)]),
        ("3 REVERSE", [(0, 0.2), (-0.6, 1.2), (0.6, 1.2)]),
        ("3 OFFSET", [(-0.7, 0.2), (0.7, 0.8), (-0.7, 1.5)]),
        ("2 GENTLEMAN", [(0, 0.3), (0, 1.4)]),
        ("2 SIDE-BY-SIDE", [(-0.65, 0.9), (0.65, 0.9)]),
        ("2 DIAGONAL", [(-0.6, 0.4), (0.6, 1.4)]),
        ("1 CHAMPION", [(0, 0.9)]),
    ]
    f_rf = get_font(["ARIALNB.TTF", "arialbd.ttf"], 18)
    for idx, (label, pts) in enumerate(formations):
        col_i = idx % 4
        row_i = idx // 4
        gx = 116 + col_i * 178
        gy = 456 + row_i * 138
        for px, py in pts:
            cx = gx + px * 28
            cy = gy + py * 28
            d.ellipse([cx - 11, cy - 11, cx + 11, cy + 11], fill=(238, 228, 198), outline=(182, 46, 36), width=3)
        draw_centered_text(d, gx, gy + 94, label, f_rf, (238, 232, 214))

    add_tin_weathering(im, strength=0.90, seed=717).save(out_dir / "pong_racks.png", optimize=True)

    # 9. pepsi_chalkboard.png (768x1024) — Vintage distressed PEPSI tin & charcoal chalkboard (matches Photo 2!)
    im = Image.new("RGB", (768, 1024), (226, 220, 206))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([14, 14, 753, 1009], radius=48, outline=(36, 44, 62), width=10)
    # Vintage Pepsi red/white/blue globe crest at top
    d.ellipse([296, 36, 472, 212], fill=(238, 234, 224), outline=(30, 42, 76), width=6)
    d.pieslice([304, 44, 464, 204], 185, 355, fill=(192, 28, 36))
    d.pieslice([304, 44, 464, 204], 5, 175, fill=(24, 64, 142))
    # Bold PEPSI lettering across top
    f_pep = get_font(["ariblk.ttf", "impact.ttf"], 108)
    draw_centered_text(d, 384, 128, "PEPSI", f_pep, (242, 238, 230), stroke_width=6, stroke_fill=(24, 42, 86))
    d.line([(68, 228), (700, 228)], fill=(192, 28, 36), width=8)
    d.line([(68, 240), (700, 240)], fill=(24, 64, 142), width=8)

    # Charcoal matte chalkboard interior with subtle chalk smudges
    d.rounded_rectangle([54, 268, 714, 944], radius=24, fill=(26, 29, 32), outline=(146, 138, 126), width=6)
    arr_p = np.asarray(im, dtype=np.float32)
    chalk = periodic_fbm(1024, 768, [(6, 6, 0.5), (18, 18, 0.5)], seed=718)
    board_mask = np.zeros((1024, 768), dtype=np.float32)
    board_mask[276:936, 62:706] = 1.0
    arr_p += (chalk[:, :, None] * 18.0) * board_mask[:, :, None]
    im = Image.fromarray(np.clip(arr_p, 0, 255).astype(np.uint8), "RGB")
    d = ImageDraw.Draw(im)
    f_ch_h = get_font(["segoesc.ttf", "Inkfree.ttf", "comic.ttf"], 38)
    f_ch = get_font(["segoesc.ttf", "Inkfree.ttf", "comic.ttf"], 32)
    draw_centered_text(d, 384, 356, "MAN CAVE SPECIALS", f_ch_h, (198, 204, 206))
    d.line([(124, 396), (644, 396)], fill=(142, 148, 152), width=3)
    draw_centered_text(d, 384, 476, "• COLD COORS LIGHT", f_ch, (184, 192, 196))
    draw_centered_text(d, 384, 560, "• BEER PONG — WINNER STAYS", f_ch, (184, 192, 196))
    draw_centered_text(d, 384, 644, "• HOLYBOARD TOURNEY", f_ch, (184, 192, 196))
    add_tin_weathering(im, strength=0.95, seed=719).save(out_dir / "pepsi_chalkboard.png", optimize=True)

    # 10. coke_red_strip.png (1024x300) — Bright red Coca-Cola tin strip under Beer Pong Racks
    im = Image.new("RGB", (1024, 300), (196, 22, 30))
    d = ImageDraw.Draw(im)
    d.rectangle([16, 16, 1007, 283], outline=(242, 238, 230), width=7)
    f_cs = get_font(["BRUSHSCI.TTF", "SCRIPTBL.TTF"], 186)
    draw_centered_text(d, 512, 144, "Coca-Cola", f_cs, (246, 242, 236))
    add_tin_weathering(im, strength=0.60, seed=720).save(out_dir / "coke_red_strip.png", optimize=True)

    # 11. door_red_sign.png (512x340) — Red metal warning sign mounted low on the white entry door in Photo 1
    im = Image.new("RGB", (512, 340), (186, 24, 26))
    d = ImageDraw.Draw(im)
    d.rectangle([12, 12, 499, 327], outline=(238, 232, 220), width=5)
    draw_centered_text(d, 256, 78, "WARNING", get_font(["impact.ttf", "ariblk.ttf"], 66), (244, 238, 226))
    d.line([(48, 124), (464, 124)], fill=(238, 232, 220), width=4)
    draw_centered_text(d, 256, 178, "ENTER AT YOUR OWN RISK", get_font(["ARIALNB.TTF", "arialbd.ttf"], 34), (244, 238, 226))
    draw_centered_text(d, 256, 232, "COLD BEER • LOUD GAMES", get_font(["ARIALNB.TTF", "arialbd.ttf"], 30), (238, 212, 152))
    draw_centered_text(d, 256, 282, "MAN CAVE RULES APPLY", get_font(["ARIALNB.TTF", "arialbd.ttf"], 28), (244, 238, 226))
    add_tin_weathering(im, strength=0.65, seed=721).save(out_dir / "door_red_sign.png", optimize=True)

    # 12. dartboard.png (1024x1024 RGBA) — Authentic regulation bristle dartboard w/ silver wire spider
    S = 1024
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    cx = cy = S / 2.0
    # Outer black surround ring (radius 498)
    d.ellipse([cx - 498, cy - 498, cx + 498, cy + 498], fill=(18, 18, 18, 255))

    # Regulation dartboard radii (scaled to playing double outer = 382 px)
    r_double_out = 382
    r_double_in = 356
    r_treble_out = 240
    r_treble_in = 216
    r_outer_bull = 38
    r_inner_bull = 16

    black_seg = (24, 22, 20, 255)
    cream_seg = (226, 212, 182, 255)
    red_seg = (192, 28, 30, 255)
    green_seg = (28, 108, 52, 255)

    # Exact regulation clockwise numbering starting from 12 o'clock (20 at -90 deg)
    numbers = [20, 1, 18, 4, 13, 6, 10, 15, 2, 17, 3, 19, 7, 16, 8, 11, 14, 9, 12, 5]
    for i, num in enumerate(numbers):
        a0 = -90.0 - 9.0 + i * 18.0
        a1 = a0 + 18.0
        is_dark = (i % 2 == 0)
        seg_col = black_seg if is_dark else cream_seg
        ring_col = red_seg if is_dark else green_seg

        # Double ring
        d.pieslice([cx - r_double_out, cy - r_double_out, cx + r_double_out, cy + r_double_out], a0, a1, fill=ring_col)
        # Outer single
        d.pieslice([cx - r_double_in, cy - r_double_in, cx + r_double_in, cy + r_double_in], a0, a1, fill=seg_col)
        # Treble ring
        d.pieslice([cx - r_treble_out, cy - r_treble_out, cx + r_treble_out, cy + r_treble_out], a0, a1, fill=ring_col)
        # Inner single
        d.pieslice([cx - r_treble_in, cy - r_treble_in, cx + r_treble_in, cy + r_treble_in], a0, a1, fill=seg_col)

    # Outer & inner bull
    d.ellipse([cx - r_outer_bull, cy - r_outer_bull, cx + r_outer_bull, cy + r_outer_bull], fill=green_seg)
    d.ellipse([cx - r_inner_bull, cy - r_inner_bull, cx + r_inner_bull, cy + r_inner_bull], fill=red_seg)

    # Metallic silver spider wires
    wire = (196, 198, 202, 255)
    for r_w in (r_double_out, r_double_in, r_treble_out, r_treble_in, r_outer_bull, r_inner_bull):
        d.ellipse([cx - r_w, cy - r_w, cx + r_w, cy + r_w], outline=wire, width=3)
    for i in range(20):
        ang = math.radians(-90.0 - 9.0 + i * 18.0)
        x0 = cx + r_outer_bull * math.cos(ang)
        y0 = cy + r_outer_bull * math.sin(ang)
        x1 = cx + r_double_out * math.cos(ang)
        y1 = cy + r_double_out * math.sin(ang)
        d.line([(x0, y0), (x1, y1)], fill=wire, width=3)

    # Outer metallic number ring & crisp white wire numbers
    d.ellipse([cx - 472, cy - 472, cx + 472, cy + 472], outline=(146, 148, 152, 255), width=3)
    f_dn = get_font(["arialbd.ttf", "ARIALNB.TTF"], 48)
    for i, num in enumerate(numbers):
        ang = math.radians(-90.0 + i * 18.0)
        nx = cx + 436 * math.cos(ang)
        ny = cy + 436 * math.sin(ang)
        draw_centered_text(d, nx, ny, str(num), f_dn, (232, 232, 230, 255))

    # Add realistic fine sisal bristle fiber noise inside playing board
    arr_d = np.asarray(im, dtype=np.float32)
    rng = np.random.default_rng(722)
    sisal = rng.normal(0.0, 6.5, size=(S, S, 1))
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)
    inside = (np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2) < r_double_out).astype(np.float32)[:, :, None]
    arr_d[:, :, :3] = np.clip(arr_d[:, :, :3] + sisal * inside, 0, 255)
    Image.fromarray(arr_d.astype(np.uint8), "RGBA").save(out_dir / "dartboard.png", optimize=True)


def generate_arcade_art(out_dir: Path) -> None:
    """
    Glowing retro arcade artwork matching Photo 3's upright cabinet:
    - arcade_marquee.png (512x160): glowing gold/red 'TOURNAMENT PLAY' marquee
    - arcade_screen.png (512x512): glowing classic retro CRT attract screen w/ scanlines
    """
    # 1. arcade_marquee.png (512x160)
    W, H = 512, 160
    im = Image.new("RGB", (W, H), (28, 12, 8))
    arr = np.asarray(im, dtype=np.float32)
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    # Warm fluorescent marquee backlight gradient (bright amber-gold center, warm red edges)
    glow = np.exp(-(((xx - W / 2.0) / 260.0) ** 2 + ((yy - H / 2.0) / 96.0) ** 2))
    arr[:, :, 0] = np.clip(165.0 + 90.0 * glow, 0, 255)
    arr[:, :, 1] = np.clip(48.0 + 165.0 * glow, 0, 255)
    arr[:, :, 2] = np.clip(12.0 + 54.0 * glow, 0, 255)
    im = Image.fromarray(arr.astype(np.uint8), "RGB")
    d = ImageDraw.Draw(im)

    # Outer retro arcade bezel border & corner bolts
    d.rectangle([6, 6, W - 7, H - 7], outline=(245, 206, 68), width=6)
    d.rectangle([16, 16, W - 17, H - 17], outline=(168, 22, 18), width=4)
    # Classic dark-red LED display window in center (matching Photo 3's TOURNAMENT marquee!)
    d.rounded_rectangle([62, 66, W - 62, 118], radius=6, fill=(44, 8, 8), outline=(248, 212, 82), width=3)
    # Glowing red LED digits inside
    f_led = get_font(["OCRAEXT.TTF", "consolab.ttf", "arialbd.ttf"], 34)
    draw_centered_text(d, W / 2, 92, "HI-SCORE  98450", f_led, (255, 72, 42))

    f_mq = get_font(["ariblk.ttf", "impact.ttf"], 38)
    f_play = get_font(["ariblk.ttf", "arialbd.ttf"], 24)
    draw_centered_text(d, W / 2, 40, "TOURNAMENT", f_mq, (255, 242, 168), stroke_width=3, stroke_fill=(96, 14, 10))
    draw_centered_text(d, W / 2, 138, "ARCADE PLAY", f_play, (255, 232, 130), stroke_width=2, stroke_fill=(84, 14, 10))
    # Vector 5-point gold stars flanking ARCADE PLAY (no missing font glyph!)
    for sx in (130, W - 130):
        pts = []
        for i in range(10):
            ang = -math.pi / 2 + i * math.pi / 5.0
            r = 12.0 if i % 2 == 0 else 5.2
            pts.append((sx + r * math.cos(ang), 138.0 + r * math.sin(ang)))
        d.polygon(pts, fill=(255, 232, 130), outline=(84, 14, 10))
    im.save(out_dir / "arcade_marquee.png", optimize=True)

    # 2. arcade_screen.png (512x512) — Glowing retro CRT attract screen with glowing playfield targets & scanlines
    S = 512
    im = Image.new("RGB", (S, S), (8, 12, 24))
    arr = np.asarray(im, dtype=np.float32)
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)

    # Deep retro blue-green golf/space arcade horizon & glowing radial screen glow
    horizon = np.clip((yy - 165.0) / 220.0, 0.0, 1.0)
    arr[:, :, 0] += 10.0 + 12.0 * (1.0 - horizon)
    arr[:, :, 1] += 24.0 + 48.0 * horizon * np.exp(-((xx - 256.0) / 220.0) ** 2)
    arr[:, :, 2] += 46.0 + 42.0 * (1.0 - horizon)
    im = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")
    d = ImageDraw.Draw(im)

    # Top retro HUD bar
    f_hud = get_font(["OCRAEXT.TTF", "consolab.ttf"], 24)
    f_title = get_font(["ariblk.ttf", "impact.ttf"], 54)
    d.text((28, 20), "1UP  042800", font=f_hud, fill=(255, 236, 98))
    d.text((296, 20), "HI   098450", font=f_hud, fill=(92, 238, 255))

    # Perspective neon fairway / synth grid lines
    for gx in range(-4, 5):
        d.line([(256 + gx * 32, 192), (256 + gx * 110, 445)], fill=(36, 146, 118), width=2)
    for gy in (210, 240, 280, 330, 390, 445):
        d.line([(24, gy), (488, gy)], fill=(36, 146, 118), width=2)

    # Glowing green & cyan targets / arcade sprites (echoing Photo 3's bright CRT dots!)
    d.ellipse([186, 268, 326, 332], fill=(42, 172, 74), outline=(146, 255, 166), width=3)
    d.line([(256, 298), (256, 212)], fill=(248, 248, 248), width=3)
    d.polygon([(256, 212), (298, 226), (256, 242)], fill=(255, 58, 48))

    # Bright phosphor balls & glowing arcade lights with smooth Gaussian radial halos!
    lights = [
        (132, 260, 13, (255, 210, 110)),
        (214, 248, 11, (255, 92, 74)),
        (312, 254, 15, (255, 246, 205)),
        (376, 262, 11, (82, 236, 255)),
        (256, 368, 10, (255, 252, 236)),
    ]
    draw_centered_text(d, 256, 112, "GOLDEN TEE", f_title, (255, 214, 64), stroke_width=4, stroke_fill=(146, 32, 22))
    draw_centered_text(d, 256, 162, "CHAMPIONSHIP EDITION", get_font(["OCRAEXT.TTF", "arialbd.ttf"], 22), (114, 244, 255))
    draw_centered_text(d, 256, 474, "INSERT COIN  •  PRESS 1P / 2P", f_hud, (255, 234, 112))

    # Subtle CRT bloom + smooth radial phosphor glows + authentic scanlines + curved CRT corner vignette
    bloom = im.filter(ImageFilter.GaussianBlur(5))
    arr_s = np.asarray(im, dtype=np.float32) * 0.85 + np.asarray(bloom, dtype=np.float32) * 0.45
    for lx, ly, lr, lcol in lights:
        d2 = (xx - lx) ** 2 + (yy - ly) ** 2
        halo = np.exp(-d2 / (2.0 * (lr * 2.2) ** 2)) * 0.65 + np.exp(-d2 / (2.0 * (lr * 0.72) ** 2)) * 1.15
        for c in range(3):
            arr_s[:, :, c] += halo * float(lcol[c])
    scan = 0.84 + 0.16 * np.sin(2.0 * math.pi * yy / 4.0)
    vig = np.clip(1.12 - 0.55 * (((xx - 256.0) / 260.0) ** 2 + ((yy - 256.0) / 260.0) ** 2), 0.30, 1.0)
    arr_s *= scan[:, :, None] * vig[:, :, None]
    Image.fromarray(np.clip(arr_s, 0, 255).astype(np.uint8), "RGB").save(out_dir / "arcade_screen.png", optimize=True)


# ---------------------------------------------------------------------------
# Manifest Generation & CLI Entrypoint
# ---------------------------------------------------------------------------

def build_manifest(out_dir: Path) -> Dict:
    entries_meta = {
        # Tier 1: Rectified & De-Lit Real Photo Murals & Bespoke Art
        "west_mario_mural.png": {
            "tier": "rectified_photo",
            "wall": "west",
            "recommended_world_size_m": [3.85, 2.00],
            "notes": "Hand-painted THE MAN CAVE Mario/Luigi/Piranha Plant mural from Photo 3; feathered into #dcd6cc drywall.",
        },
        "west_simpsons_mural.png": {
            "tier": "rectified_photo",
            "wall": "west",
            "recommended_world_size_m": [2.60, 2.60],
            "character_uv_v_band": [0.12, 0.78],
            "notes": "Hand-painted Homer/Bart/Otto mural from Photo 3; foreground steel pipes & arcade cleaned to #dcd6cc drywall; 1:1 physical aspect inside 1024x1024.",
        },
        "coors_bottle_cutout.png": {
            "tier": "rectified_photo",
            "wall": "north",
            "recommended_world_size_m": [2.45, 0.92],
            "rotZ_deg": 31.0,
            "notes": "RGBA horizontal cutout (base left, cap right) for 12mm beveled 3D MDF mesh rotated +31 deg Z.",
        },
        "coors_beer_splash.png": {
            "tier": "hybrid_artwork",
            "wall": "north",
            "recommended_world_size_m": [0.58, 0.68],
            "notes": "RGBA hand-painted yellow pouring beer splash w/ bold black outlines below Coors cap.",
        },
        "door_purple_plaque.png": {
            "tier": "hybrid_artwork",
            "wall": "north_door",
            "recommended_world_size_m": [0.54, 0.72],
            "notes": "RGBA ornate scalloped plum-purple Man Cave door plaque.",
        },
        "door_red_sign.png": {
            "tier": "procedural_hero",
            "wall": "north_door",
            "recommended_world_size_m": [0.42, 0.28],
            "notes": "Red warning sign mounted lower on the white entry door.",
        },
        "lemieux_print.png": {
            "tier": "rectified_photo",
            "wall": "north",
            "recommended_world_size_m": [0.42, 0.60],
            "notes": "Monochrome Mario Lemieux #66 Penguins portrait print.",
        },
        "north_tins_left.png": {
            "tier": "rectified_photo",
            "wall": "north",
            "recommended_world_size_m": [0.36, 1.05],
            "notes": "4-tin vertical vintage gallery stack below Lemieux (bottles, Ice Cold Coke, Man Cave, green/red tin).",
        },
        "north_tins_upper.png": {
            "tier": "rectified_photo",
            "wall": "north",
            "recommended_world_size_m": [2.10, 0.92],
            "notes": "Upper beer/whiskey tin cluster above Coors bottle (pub prints, Jack Daniel's, Jim Beam, Coors, Jays, Budweiser).",
        },
        "north_tins_right.png": {
            "tier": "rectified_photo",
            "wall": "north",
            "recommended_world_size_m": [1.20, 1.60],
            "notes": "Right-side vintage tin gallery + ICE pin-up poster cluster.",
        },
        "nw_coke_framed.png": {
            "tier": "rectified_photo",
            "wall": "north",
            "recommended_world_size_m": [0.88, 0.54],
            "notes": "Framed vintage Coca-Cola art upper-left of entry door.",
        },
        "nw_hockey_poster.png": {
            "tier": "rectified_photo",
            "wall": "north",
            "recommended_world_size_m": [0.56, 0.68],
            "notes": "Glossy red/orange hockey player poster lower-left of entry door.",
        },
        "east_posters_left.png": {
            "tier": "rectified_photo",
            "wall": "east",
            "recommended_world_size_m": [2.45, 0.82],
            "notes": "4 dark thriller/action movie posters left of Pepsi chalkboard (UV slices U=[0..0.24, 0.25..0.48, 0.50..0.72, 0.74..1.0]).",
        },
        "east_scarface.png": {
            "tier": "rectified_photo",
            "wall": "east",
            "recommended_world_size_m": [0.94, 0.64],
            "notes": "Rectified Scarface landscape poster w/ crisp sharpened title block.",
        },
        "east_anchorman.png": {
            "tier": "rectified_photo",
            "wall": "east",
            "recommended_world_size_m": [0.78, 1.00],
            "notes": "Rectified Anchorman portrait poster w/ crisp sharpened title block.",
        },
        "east_borat.png": {
            "tier": "rectified_photo",
            "wall": "east",
            "recommended_world_size_m": [0.68, 0.96],
            "notes": "Rectified Borat portrait poster w/ crisp sharpened title block.",
        },
        "cardboard_box.png": {
            "tier": "rectified_photo",
            "wall": "north_floor",
            "recommended_world_size_m": [2.24, 1.04],
            "notes": "Leaning kraft brown cardboard box w/ crisp black shipping icons & twin cutouts; pong table occlusion removed.",
        },
        "arcade_screen.png": {
            "tier": "procedural_hero",
            "wall": "west_arcade",
            "recommended_world_size_m": [0.52, 0.44],
            "notes": "Glowing retro CRT attract screen for ArcadeScreenGlow emissive material.",
        },
        "arcade_marquee.png": {
            "tier": "procedural_hero",
            "wall": "west_arcade",
            "recommended_world_size_m": [0.62, 0.19],
            "notes": "Glowing TOURNAMENT arcade marquee for ArcadeMarqueeGlow emissive material.",
        },
        "sticker_cabinet.png": {
            "tier": "procedural_hero",
            "wall": "west_nw",
            "recommended_world_size_m": [0.64, 0.78],
            "notes": "White sticker-bombed Monster/Rockstar/skate cabinet door matching Photo 3.",
        },
        "couch_stripe.png": {
            "tier": "pbr_surface",
            "tileable": True,
            "notes": "Tileable vintage dark-brown, taupe & burgundy ribbed/striped upholstery fabric.",
        },
        "couch_stripe_nor.png": {
            "tier": "pbr_surface",
            "tileable": True,
            "colorspace": "Non-Color",
            "notes": "OpenGL tangent-space normal map matching couch_stripe.png.",
        },
        # Tier 2: Procedural / Typographic Hero Reconstructions
        "pong_tabletop.png": {
            "tier": "procedural_hero",
            "wall": "east_prop",
            "recommended_world_size_m": [2.50, 0.90],
            "notes": "Clean zero-glare painted K-R-A-Z Beer Pong tabletop (U=South->North, V=West->East).",
        },
        "pong_tabletop_rough.png": {
            "tier": "procedural_hero",
            "colorspace": "Non-Color",
            "notes": "Clearcoat micro-roughness map w/ subtle cup-rack rings & matte fold seam for PongTableGloss.",
        },
        "coke_5c_header.png": {
            "tier": "procedural_hero",
            "wall": "north",
            "recommended_world_size_m": [1.04, 0.34],
            "notes": "Drink Coca-Cola IN BOTTLES 5c framed header above entry door.",
        },
        "coke_sold_here.png": {
            "tier": "procedural_hero",
            "wall": "north",
            "recommended_world_size_m": [0.80, 0.14],
            "notes": "Crimson Coca-Cola SOLD HERE tin sign.",
        },
        "puck_stops_here.png": {
            "tier": "procedural_hero",
            "wall": "north",
            "recommended_world_size_m": [0.80, 0.12],
            "notes": "Dark-navy THE PUCK STOPS HERE hockey plaque.",
        },
        "whiteboard_hockey.png": {
            "tier": "procedural_hero",
            "wall": "north",
            "recommended_world_size_m": [1.10, 0.46],
            "notes": "Black-framed hockey/beer dry-erase scoreboard.",
        },
        "penguins_street.png": {
            "tier": "procedural_hero",
            "wall": "north",
            "recommended_world_size_m": [0.92, 0.13],
            "notes": "Gold-yellow PITTSBURGH PENGUINS AVE street sign.",
        },
        "pong_house_rules.png": {
            "tier": "procedural_hero",
            "wall": "east",
            "recommended_world_size_m": [0.56, 0.76],
            "notes": "Vintage yellow BEER PONG HOUSE RULES poster.",
        },
        "pong_cup_sign.png": {
            "tier": "procedural_hero",
            "wall": "east",
            "recommended_world_size_m": [0.78, 0.56],
            "notes": "Aged cream BEER PONG red Solo-cup pyramid poster.",
        },
        "pong_racks.png": {
            "tier": "procedural_hero",
            "wall": "east",
            "recommended_world_size_m": [0.64, 0.82],
            "notes": "Vintage teal BEER PONG RACKS 16-formation chart poster.",
        },
        "pepsi_chalkboard.png": {
            "tier": "procedural_hero",
            "wall": "east",
            "recommended_world_size_m": [0.52, 0.70],
            "notes": "Distressed vintage PEPSI tin & charcoal chalkboard sign.",
        },
        "coke_red_strip.png": {
            "tier": "procedural_hero",
            "wall": "east",
            "recommended_world_size_m": [0.54, 0.16],
            "notes": "Bright red Coca-Cola tin strip mounted on wood planks.",
        },
        "dartboard.png": {
            "tier": "procedural_hero",
            "wall": "east",
            "recommended_world_size_m": [0.46, 0.46],
            "notes": "RGBA regulation bristle dartboard with exact clockwise numbering & wire spider.",
        },
        # Tier 3: Seamless Indoor Surface Maps
        "beige_carpet_diff.png": {
            "tier": "pbr_surface",
            "tileable": True,
            "recommended_repeat": [6, 8],
            "notes": "Seamless warm beige/taupe low-pile flecked residential garage carpet diffuse.",
        },
        "beige_carpet_nor.png": {
            "tier": "pbr_surface",
            "tileable": True,
            "colorspace": "Non-Color",
            "notes": "OpenGL tangent-space carpet loop-pile normal map.",
        },
        "beige_carpet_rough.png": {
            "tier": "pbr_surface",
            "tileable": True,
            "colorspace": "Non-Color",
            "notes": "Matte low-pile carpet roughness map (0.88..0.98).",
        },
        "drywall_diff.png": {
            "tier": "pbr_surface",
            "tileable": True,
            "recommended_repeat": [4, 2],
            "notes": "Seamless #dcd6cc garage drywall with subtle taped mud seams & orange-peel paint stipple.",
        },
        "drywall_nor.png": {
            "tier": "pbr_surface",
            "tileable": True,
            "colorspace": "Non-Color",
            "notes": "OpenGL tangent-space orange-peel paint roller & mud-seam normal map.",
        },
        "concrete_curb_diff.png": {
            "tier": "pbr_surface",
            "tileable": True,
            "recommended_repeat": [4, 1],
            "notes": "Seamless scuffed residential garage foundation concrete & steps diffuse.",
        },
        "concrete_curb_nor.png": {
            "tier": "pbr_surface",
            "tileable": True,
            "colorspace": "Non-Color",
            "notes": "OpenGL tangent-space concrete aggregate & trowel normal map.",
        },
    }

    manifest = {
        "schema_version": 1,
        "drywall_albedo_hex": "#dcd6cc",
        "normal_map_convention": "OpenGL (+X right, +Y up, +Z out)",
        "textures": {},
    }
    for fname, meta in entries_meta.items():
        p = out_dir / fname
        if not p.exists():
            raise FileNotFoundError(f"Expected generated texture missing: {p}")
        with Image.open(p) as im:
            w, h = im.size
            mode = im.mode
        manifest["textures"][fname] = {
            "file": fname,
            "width": w,
            "height": h,
            "aspect_ratio": round(w / h, 4),
            "mode": mode,
            "has_alpha": "A" in mode,
            "bytes": p.stat().st_size,
            **meta,
        }

    with open(out_dir / "manifest.json", "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    return manifest


def resolve_source_photos(src_dir: Optional[str]) -> Tuple[Path, Path, Path]:
    candidates_dirs = []
    if src_dir:
        candidates_dirs.append(Path(src_dir))
    candidates_dirs.extend(
        [
            Path(r"C:\Users\webst\.gemini\antigravity\brain\b17dcaf9-6632-47e0-8564-012cf48773fb\scratch\ref_photos"),
            Path(r"C:\Users\webst\.gemini\antigravity\brain\d3bef37b-f161-4e8b-b90c-de6e683aa30b\.user_uploaded"),
        ]
    )
    name_sets = [
        ("photo1_north.jpg", "photo2_east.jpg", "photo3_west.jpg"),
        (
            "media_1797515137549_624f56cc.jpg",
            "media_1797515143532_d46a447a.jpg",
            "media_1797515146840_9c2bb717.jpg",
        ),
    ]
    for d in candidates_dirs:
        if not d.exists():
            continue
        for n1, n2, n3 in name_sets:
            p1, p2, p3 = d / n1, d / n2, d / n3
            if p1.exists() and p2.exists() and p3.exists():
                return p1, p2, p3
    raise FileNotFoundError(
        "Could not locate the 3 reference photos. Pass --src-dir pointing to photo1_north.jpg / photo2_east.jpg / photo3_west.jpg."
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract and generate photorealistic garage textures.")
    parser.add_argument("--src-dir", type=str, default=None, help="Directory containing the 3 reference photos.")
    parser.add_argument(
        "--out-dir",
        type=str,
        default="public/assets/garage/textures",
        help="Output texture directory.",
    )
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    p1_path, p2_path, p3_path = resolve_source_photos(args.src_dir)
    print(f"[garage_textures] Loading source photos from: {p1_path.parent}")
    p1 = strip_letterbox(Image.open(p1_path).convert("RGB"))
    p2 = strip_letterbox(Image.open(p2_path).convert("RGB"))
    p3 = strip_letterbox(Image.open(p3_path).convert("RGB"))
    print(f"[garage_textures] Stripped sizes: P1={p1.size}, P2={p2.size}, P3={p3.size}")

    print("[garage_textures] 1/5 Generating seamless indoor PBR surfaces...")
    generate_beige_carpet(out_dir)
    generate_drywall(out_dir)
    generate_concrete_curb(out_dir)
    generate_couch_stripe(out_dir)

    print("[garage_textures] 2/5 Extracting & de-lighting West murals + North Coors cutout & galleries...")
    extract_west_mario_mural(p3, out_dir)
    extract_west_simpsons_mural(p3, out_dir)
    extract_coors_bottle_cutout(p1, out_dir)
    generate_coors_beer_splash(out_dir)
    generate_door_purple_plaque(out_dir)
    extract_lemieux_print(p1, out_dir)
    extract_north_tins(p1, out_dir)
    extract_cardboard_box(p1, out_dir)
    generate_sticker_cabinet(out_dir)

    print("[garage_textures] 3/5 Extracting & sharpening East movie posters...")
    extract_east_movie_posters(p2, out_dir)

    print("[garage_textures] 4/5 Reconstructing hero Beer Pong tabletop, signs, dartboard & arcade art...")
    generate_pong_tabletop(out_dir)
    generate_garage_signs(out_dir)
    generate_arcade_art(out_dir)

    print("[garage_textures] 5/5 Writing manifest.json...")
    manifest = build_manifest(out_dir)
    total_kb = sum(v["bytes"] for v in manifest["textures"].values()) / 1024.0
    print(
        f"[garage_textures] Done! Generated {len(manifest['textures'])} textures "
        f"({total_kb:.1f} KB total) -> {out_dir}"
    )


if __name__ == "__main__":
    main()
