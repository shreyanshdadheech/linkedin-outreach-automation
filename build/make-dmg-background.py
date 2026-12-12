#!/usr/bin/env python3
"""Generate the DMG installer background (a branded drag-to-Applications backdrop).

Draws at 2x (1200x840), saves build/dmg-background@2x.png, and downsamples to
build/dmg-background.png (600x420). Palette matches the app (cream + amber). Run:  python3 build/make-dmg-background.py
The icon slots (app left, Applications right) are left empty — electron-builder drops
the real app icon and Applications alias onto those coordinates.
"""
import os
from PIL import Image, ImageDraw, ImageFont

W, H = 600, 420          # 1x window size (must match electron-builder.yml dmg.window)
S = 2                    # supersample factor
BW, BH = W * S, H * S
LEFT_X, RIGHT_X, ICON_Y = 155, 445, 200  # icon centres (1x); mirrored below in electron-builder.yml

CREAM_TOP = (247, 241, 229)
CREAM_BOT = (237, 227, 208)
AMBER = (211, 133, 58)
AMBER_SOFT = (224, 161, 94)
INK = (58, 47, 34)
MUTED = (124, 106, 78)


def load_font(size, bold=False):
    candidates = (
        ["/System/Library/Fonts/SFNSDisplay-Bold.otf", "/Library/Fonts/Arial Bold.ttf",
         "/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/HelveticaNeue.ttc"]
        if bold else
        ["/System/Library/Fonts/SFNSText.ttf", "/System/Library/Fonts/SFNS.ttf",
         "/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/HelveticaNeue.ttc"]
    )
    for p in candidates:
        try:
            if os.path.exists(p):
                return ImageFont.truetype(p, size)
        except Exception:
            pass
    return ImageFont.load_default()


def centered(draw, y, text, font, fill):
    box = draw.textbbox((0, 0), text, font=font)
    w = box[2] - box[0]
    draw.text(((BW - w) / 2, y), text, font=font, fill=fill)


img = Image.new("RGB", (BW, BH), CREAM_TOP)
d = ImageDraw.Draw(img)

# 1) Soft vertical gradient.
for y in range(BH):
    t = y / BH
    d.line(
        [(0, y), (BW, y)],
        fill=(
            int(CREAM_TOP[0] + (CREAM_BOT[0] - CREAM_TOP[0]) * t),
            int(CREAM_TOP[1] + (CREAM_BOT[1] - CREAM_TOP[1]) * t),
            int(CREAM_TOP[2] + (CREAM_BOT[2] - CREAM_TOP[2]) * t),
        ),
    )

# 2) A faint amber halo behind the arrow, to lift the middle.
halo = Image.new("RGBA", (BW, BH), (0, 0, 0, 0))
hd = ImageDraw.Draw(halo)
cx, cy = BW / 2, ICON_Y * S
hd.ellipse([cx - 150 * S, cy - 70 * S, cx + 150 * S, cy + 70 * S], fill=(224, 161, 94, 34))
img.paste(Image.alpha_composite(img.convert("RGBA"), halo).convert("RGB"), (0, 0))
d = ImageDraw.Draw(img)

# 2b) Mid-tone tiles behind each icon slot. Finder colours the icon LABELS by appearance — white in
#     dark mode, near-black in light mode — and neither reads well on plain cream. A medium warm
#     taupe plate gives both enough contrast, and visually frames the drag gesture.
tiles = Image.new("RGBA", (BW, BH), (0, 0, 0, 0))
td = ImageDraw.Draw(tiles)
for slot_x in (LEFT_X, RIGHT_X):
    cx_ = slot_x * S
    td.rounded_rectangle(
        [cx_ - 62 * S, (ICON_Y - 74) * S, cx_ + 62 * S, (ICON_Y + 56) * S],
        radius=16 * S,
        fill=(150, 130, 100, 80),
    )
img = Image.alpha_composite(img.convert("RGBA"), tiles).convert("RGB")
d = ImageDraw.Draw(img)

# 3) Title + subtitle.
title = load_font(30 * S, bold=True)
sub = load_font(14 * S)
centered(d, 46 * S, "LinkedIn Outreach", title, INK)
centered(d, 300 * S, "Drag the app onto the Applications folder to install", sub, MUTED)
centered(d, 322 * S, "then open it from Applications.", sub, MUTED)

# 4) The arrow between the two icon slots (drawn at the icon centre height).
ay = ICON_Y * S
x0, x1 = (LEFT_X + 78) * S, (RIGHT_X - 78) * S
shaft_h = 10 * S
d.rounded_rectangle([x0, ay - shaft_h / 2, x1 - 22 * S, ay + shaft_h / 2], radius=shaft_h / 2, fill=AMBER_SOFT)
d.polygon([(x1, ay), (x1 - 30 * S, ay - 24 * S), (x1 - 30 * S, ay + 24 * S)], fill=AMBER)

# 5) Faint brand footer.
foot = load_font(12 * S)
centered(d, (H - 34) * S, "by Genetrix", foot, (170, 152, 120))

# Save @2x, then a crisp downscaled @1x.
os.makedirs("build", exist_ok=True)
img.save("build/dmg-background@2x.png")
img.resize((W, H), Image.LANCZOS).save("build/dmg-background.png")
print("wrote build/dmg-background.png (%dx%d) and @2x (%dx%d)" % (W, H, BW, BH))
