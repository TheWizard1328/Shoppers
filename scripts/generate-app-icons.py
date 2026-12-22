#!/usr/bin/env python3
"""Regenerate EVERY RxDeliver app icon from one master.

Owner spec (Dec 22 2026): "finally we need to universalize the app icon. I am seeing
3 different icons for the app and the one I want is the one you see for the Beverly and
Londonderry icons with the transparent backgrounds."

Before this script the repo shipped three different launcher marks:
  * white-background globe mark      -> the PWA / manifest icons (the ones the owner wants)
  * near-black #0A0A0B white cross   -> capacitor/android release launcher
  * grey #D2D2D6 globe mark          -> capacitor/android debug launcher + the iOS 1024 asset

All of them are now generated from assets/app-icon-master.png, which is the platform app
logo the owner pointed at: the blue globe + green cross + "RxDeliver" wordmark with a
TRANSPARENT background. Where a platform cannot show transparency (iOS app icons and the
Android adaptive background are always opaque) the same art is composited on white, which
is exactly how the Beverly / Londonderry shortcut looks today.

Run:  python3 scripts/generate-app-icons.py
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
MASTER = ROOT / 'assets' / 'app-icon-master.png'
WHITE = (255, 255, 255, 255)

# The master is a 1024 canvas with the mark inside a 493x501 box. Crop to the mark so every
# target can place it deliberately instead of inheriting the master's padding.
_master = Image.open(MASTER).convert('RGBA')
_alpha = np.array(_master).astype(int)[:, :, 3]
_ys, _xs = np.nonzero(_alpha > 8)
ART = _master.crop((_xs.min(), _ys.min(), _xs.max() + 1, _ys.max() + 1))

# Web/PWA icons keep the master's own composition (mark ~49% of the canvas) so the shortcut
# the owner already likes looks identical. Launcher icons use the repo's established 66%
# adaptive-icon proportion so the mark is not lost next to other apps on a home screen.
WEB_ART_FRACTION = 0.489
LAUNCHER_ART_FRACTION = 0.66


def render(size, art_fraction, background=None, circular=False):
    canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    if background is not None:
        if circular:
            from PIL import ImageDraw
            ImageDraw.Draw(canvas).ellipse((0, 0, size - 1, size - 1), fill=background)
        else:
            canvas.paste(Image.new('RGBA', (size, size), background), (0, 0))
    target = max(1, round(size * art_fraction))
    scale = target / max(ART.size)
    art = ART.resize((max(1, round(ART.width * scale)), max(1, round(ART.height * scale))), Image.LANCZOS)
    canvas.alpha_composite(art, ((size - art.width) // 2, (size - art.height) // 2))
    return canvas


def save(image, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, 'PNG', optimize=True)
    return path


written = []

# --- Web / PWA -------------------------------------------------------------------------
# "any" icons keep the transparent background the owner asked for.
for size in (192, 512):
    written.append(save(render(size, WEB_ART_FRACTION), ROOT / 'public' / 'icons' / f'icon-{size}-v2.png'))

# Maskable icons are cropped by the launcher, so they need an opaque full-bleed background
# and the mark inside the 80% safe zone.
for size in (192, 512):
    written.append(save(render(size, 0.60, WHITE), ROOT / 'public' / 'icons' / f'icon-maskable-{size}.png'))

# iOS home screen icon: iOS renders alpha as BLACK, so this one must be opaque white.
written.append(save(render(180, LAUNCHER_ART_FRACTION, WHITE), ROOT / 'public' / 'apple-touch-icon.png'))

# Browser tab icon keeps transparency.
written.append(save(render(32, WEB_ART_FRACTION), ROOT / 'public' / 'favicon-32.png'))

# --- Android launcher (release + debug, identical from now on) ---------------------------
ANDROID_DENSITIES = {'mdpi': 48, 'hdpi': 72, 'xhdpi': 96, 'xxhdpi': 144, 'xxxhdpi': 192}
FOREGROUND_DENSITIES = {'mdpi': 108, 'hdpi': 162, 'xhdpi': 216, 'xxhdpi': 324, 'xxxhdpi': 432}
ANDROID_RES = [
    ROOT / 'capacitor' / 'android' / 'app' / 'src' / 'main' / 'res',
    ROOT / 'capacitor' / 'android' / 'app' / 'src' / 'debug' / 'res',
]
for res in ANDROID_RES:
    for density, size in ANDROID_DENSITIES.items():
        folder = res / f'mipmap-{density}'
        written.append(save(render(size, LAUNCHER_ART_FRACTION, WHITE), folder / 'ic_launcher.png'))
        written.append(save(render(size, LAUNCHER_ART_FRACTION, WHITE, circular=True), folder / 'ic_launcher_round.png'))
    for density, size in FOREGROUND_DENSITIES.items():
        # Adaptive foreground: transparent, sits over the white background layer.
        written.append(save(render(size, LAUNCHER_ART_FRACTION), res / f'mipmap-{density}' / 'ic_launcher_foreground.png'))

# --- Status-bar / notification small icon ------------------------------------------------
# OWNER REPORT (Dec 22 2026, 11:29): "that cross inside the circle icon inside the
# notification shade doesn't work for me I would prefer it to be the actual app icon even
# if it's in black and white or grayscale so at least the user knows that that icon
# belongs to this app right now they see this cross inside of a circle or like what's that
# for."
#
# The slot is ~24dp and Android draws it as a MONOCHROME mask of this file's alpha (the
# system tints it, so on the shade it takes the notification's accent colour - green for
# stops, red for app issues). A hand-drawn badge is therefore out: the glyph has to be the
# app's OWN mark, simplified only where the downscale would smear it:
#   * the mark fills the canvas edge to edge - no white box, no border, no padding, which
#     is the enlargement the owner asked for earlier the same day;
#   * the globe's white meridians are widened before the downscale, otherwise the sphere
#     closes into a solid disc and the mark stops reading as a globe;
#   * the "RxDeliver" wordmark stays solid, so the bottom of the icon reads as text rather
#     than a smudge.
# Same file feeds Chrome's web-push badge and the APK's ic_stat_notify, so both surfaces
# show the one app icon.
NOTIFY_ART_FRACTION = 1.0
NOTIFY_MERIDIAN_DILATE = 9   # px on the 494px master art (~1px at 24dp)


def _notify_mask():
    """The app mark as a single-colour stencil: alpha = ink, no background, no border."""
    ar = np.array(ART).astype(float)
    r, g, b, al = ar[:, :, 0], ar[:, :, 1], ar[:, :, 2], ar[:, :, 3]
    ink = np.where(al > 60, 255.0, 0.0)
    white = ((r > 185) & (g > 185) & (b > 185) & (al > 60)).astype('uint8') * 255
    widened = np.array(
        Image.fromarray(white).filter(ImageFilter.MaxFilter(NOTIFY_MERIDIAN_DILATE))
    ).astype(float)
    mask = ink.copy()
    wordmark_top = int(al.shape[0] * 0.80)   # the wordmark band keeps its solid letters
    mask[:wordmark_top] = np.where(widened[:wordmark_top] > 60, 0.0, ink[:wordmark_top])
    return Image.fromarray(mask.astype('uint8'))


NOTIFY_MASK = _notify_mask()


def render_notify(size):
    canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    target = max(1, round(size * NOTIFY_ART_FRACTION))
    scale = target / max(NOTIFY_MASK.size)
    glyph = NOTIFY_MASK.resize(
        (max(1, round(NOTIFY_MASK.width * scale)), max(1, round(NOTIFY_MASK.height * scale))),
        Image.LANCZOS,
    )
    canvas.paste(Image.new('RGBA', glyph.size, WHITE), ((size - glyph.width) // 2, (size - glyph.height) // 2), glyph)
    return canvas


# Chrome (web push) draws this as the status-bar badge.
written.append(save(render_notify(96), ROOT / 'public' / 'icons' / 'notify-badge-v2.png'))

# Android APK small icon, one per density (24dp).
NOTIFY_DENSITIES = {'mdpi': 24, 'hdpi': 36, 'xhdpi': 48, 'xxhdpi': 72, 'xxxhdpi': 96}
for density, size in NOTIFY_DENSITIES.items():
    written.append(save(render_notify(size),
                        ROOT / 'capacitor' / 'android' / 'app' / 'src' / 'main' / 'res'
                        / f'drawable-{density}' / 'ic_stat_notify.png'))

# --- iOS app icon (opaque, 1024) --------------------------------------------------------
written.append(save(
    render(1024, LAUNCHER_ART_FRACTION, WHITE),
    ROOT / 'capacitor' / 'ios' / 'App' / 'App' / 'Assets.xcassets' / 'AppIcon.appiconset' / 'AppIcon-512@2x.png',
))

for path in written:
    print('wrote', path.relative_to(ROOT), Image.open(path).size)
print(f'{len(written)} icons regenerated from {MASTER.relative_to(ROOT)}')
