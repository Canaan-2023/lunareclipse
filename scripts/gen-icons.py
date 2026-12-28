# -*- coding: utf-8 -*-
"""LunarEclipse 应用图标生成器

源图：`app/assets/brand/lunar-eclipse-icon.png`（1024 方形，圆外已透明）。
图标与品牌视觉必须同源，否则任务栏图标、窗口图标和登录页会各是一套视觉。

小尺寸适配：整幅立绘缩到 32px 以下会糊成色块，因此
- 48px 及以下：裁掉底部字标，聚焦「月牙 + 侧脸」的方形区域；
- 24px 及以下：再向内收一点，只保留月牙与面部；
- 64px 及以上：保留完整构图。

输出：`app/build/icon-{16,24,32,48,64,128,256,512,1024}.png` + `app/build/icon.ico`
（ICO 内含 16~256 多尺寸；Windows 任务栏/资源管理器按 DPI 自选）。
"""
import os
from PIL import Image

SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets", "brand", "lunar-eclipse-icon.png")
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "build")
PNG_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024]
ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]


def crop_for(size, side):
    """按目标尺寸选择裁切区域，返回 (left, top, right, bottom)。"""
    if size <= 24:
        box_side = int(side * 0.56)
        left = int((side - box_side) / 2 - side * 0.02)
        top = int(side * 0.04)
    elif size <= 48:
        box_side = int(side * 0.66)
        left = int((side - box_side) / 2 + side * 0.02)
        top = int(side * 0.02)
    else:
        return (0, 0, side, side)
    return (left, top, left + box_side, top + box_side)


def build_icon():
    if not os.path.exists(SRC):
        raise SystemExit(f"缺少图标源图：{SRC}")
    os.makedirs(OUT_DIR, exist_ok=True)
    src = Image.open(SRC).convert("RGBA")
    if src.width != src.height:
        side = max(src.width, src.height)
        canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
        canvas.alpha_composite(src, ((side - src.width) // 2, (side - src.height) // 2))
        src = canvas

    png_paths = {}
    for size in PNG_SIZES:
        region = src.crop(crop_for(size, src.width))
        im = region if size == src.width else region.resize((size, size), Image.Resampling.LANCZOS)
        path = os.path.join(OUT_DIR, f"icon-{size}.png")
        im.save(path, "PNG", optimize=True)
        png_paths[size] = path

    ico_path = os.path.join(OUT_DIR, "icon.ico")
    # 以 256 为主图，PIL 会按 sizes 写入多帧；不要从 1024 直接存 ICO（部分 Windows 版本只读首帧）
    src.resize((256, 256), Image.Resampling.LANCZOS).save(
        ico_path, format="ICO", sizes=[(s, s) for s in ICO_SIZES]
    )
    return ico_path, png_paths


if __name__ == "__main__":
    ico, pngs = build_icon()
    print("ICO:", ico, os.path.getsize(ico))
    for s, p in sorted(pngs.items()):
        print(f"PNG-{s}:", p, os.path.getsize(p))
