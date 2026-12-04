"""生成 WorkBuddy Account Center 的图标（ICO / PNG）。

纯 Pillow 绘制，不依赖外部素材；可重复运行覆盖 assets/ 与 public/ 下的图标。
用法：python scripts/make-icon.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
PUBLIC = ROOT / "public"
ASSETS.mkdir(exist_ok=True)
PUBLIC.mkdir(exist_ok=True)

S = 1024
MARGIN = 64
RADIUS = 228


def mix(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def background():
    start = (91, 91, 240)   # #5B5BF0
    end = (147, 51, 234)    # #9333EA
    px = []
    for y in range(S):
        for x in range(S):
            t = (x + y) / (2 * S)
            r, g, b = mix(start, end, t)
            # 左上角柔光，让图标在深色任务栏上也有层次
            d = ((x - S * 0.28) ** 2 + (y - S * 0.22) ** 2) ** 0.5 / S
            lift = max(0, 1 - d * 2.4) * 34
            px.append((min(255, int(r + lift)), min(255, int(g + lift)), min(255, int(b + lift)), 255))
    img = Image.new("RGBA", (S, S))
    img.putdata(px)

    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (MARGIN, MARGIN, S - MARGIN, S - MARGIN), radius=RADIUS, fill=255
    )
    img.putalpha(mask)

    # 斜向高光带
    shine = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shine)
    sd.polygon(
        [(MARGIN, S * 0.46), (S * 0.62, MARGIN), (S * 0.78, MARGIN), (MARGIN, S * 0.78)],
        fill=(255, 255, 255, 16),
    )
    shine.putalpha(Image.composite(shine.getchannel("A"), Image.new("L", (S, S), 0), mask))
    img = Image.alpha_composite(img, shine)
    return img


def draw_icon():
    img = background()
    d = ImageDraw.Draw(img)

    # 主体 W
    font_w = ImageFont.truetype("C:/Windows/Fonts/segoeuib.ttf", 452)
    d.text((S * 0.455, S * 0.475), "W", font=font_w, fill=(255, 255, 255, 255), anchor="mm")

    # 右下角金币，暗示积分/余额
    cx, cy, r = S * 0.715, S * 0.715, S * 0.158
    d.ellipse((cx - r + 12, cy - r + 18, cx + r + 12, cy + r + 18), fill=(28, 18, 74, 90))
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 209, 102, 255), outline=(255, 240, 186, 255), width=10)
    d.ellipse((cx - r * 0.78, cy - r * 0.78, cx + r * 0.78, cy + r * 0.78), outline=(226, 162, 46, 170), width=7)
    font_y = ImageFont.truetype("C:/Windows/Fonts/msyhbd.ttc", 156)
    d.text((cx, cy + 6), "¥", font=font_y, fill=(104, 58, 12, 255), anchor="mm")

    # 两颗小星点
    for sx, sy, sr in ((0.19, 0.23, 0.016), (0.84, 0.30, 0.012)):
        x, y, rr = S * sx, S * sy, S * sr
        d.ellipse((x - rr, y - rr, x + rr, y + rr), fill=(255, 255, 255, 190))
    return img


def main():
    icon = draw_icon()
    ico = ASSETS / "wb-account-center.ico"
    icon.save(ico, format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])

    png = icon.resize((512, 512), Image.LANCZOS)
    png.save(PUBLIC / "icon.png", format="PNG", optimize=True)
    print(f"wrote {ico}")
    print(f"wrote {PUBLIC / 'icon.png'}")


if __name__ == "__main__":
    main()
