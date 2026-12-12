"""Generate two finite, data-driven GIF charts from the interactive guide."""
import json
from PIL import Image, ImageDraw

from render_brand_assets import (
    ASSETS, ROOT, CYAN, GRAPHITE, GREEN, OFF_WHITE,
    finish, label, mark, new_canvas, rounded, rule,
)

SIZE = (1120, 556)
MUTED = (175, 195, 216)
RULE = (43, 62, 85)
TRACK = (27, 44, 64)
BASE = (108, 136, 166)


def draw_chart(locale, rows, ui):
    fr = locale == "fr"
    scene = new_canvas(*SIZE, GRAPHITE)
    draw = ImageDraw.Draw(scene)
    mark(draw, (40, 28, 91, 79))
    label(draw, (108, 52), ui["gainTitle"], 33, bold=True, fill=OFF_WHITE,
          anchor="lm", max_width=690)
    label(draw, (1076, 53), ui["localTest"], 21, fill=CYAN, anchor="rm")
    bars = []
    for i, row in enumerate(rows):
        top = 104 + i * 143
        rule(draw, (42, top, 1078, top), fill=RULE, width=1)
        label(draw, (44, top+43), row["title"], 27, fill=OFF_WHITE, bold=True, anchor="lm")
        label(draw, (44, top+84), row["sample"], 21, fill=MUTED, anchor="lm", max_width=270)
        compact = row["id"] == "compact"
        modes = (ui["standardList"], ui["compactList"]) if compact else ("v0.3.4", "v0.4.0")
        assert 0 < row["after"] < row["before"]
        for j, field in enumerate(("before", "after")):
            y = top + 48 + j * 46
            amount = row[field]
            color = CYAN if j else BASE
            label(draw, (327, y), modes[j], 20, fill=MUTED if not j else CYAN, anchor="lm")
            x = 432
            end = x + round(246 * amount / row["before"])
            rounded(draw, (x, y-7, x+246, y+7), fill=TRACK, radius=4)
            rounded(draw, (x, y-7, end, y+7), fill=color, radius=4)
            bars.append((x, end, y))
            number = f"{amount:,}".replace(",", " ") if fr else f"{amount:,}"
            label(draw, (918, y), f"{number} {row['unit']}", 21, fill=OFF_WHITE,
                  anchor="rm", max_width=222)
        percent = f"{100 * (1 - row['after']/row['before']):.1f}"
        delta = "−" + (percent.replace(".", ",") + " %" if fr else percent + "%")
        label(draw, (1078, top+71), delta, 30, fill=GREEN, bold=True, anchor="rm", max_width=148)
    return finish(scene, SIZE), bars


def render(locale, rows, ui):
    base, bars = draw_chart(locale, rows, ui)
    # A single sweep per pair. All values and final bar lengths remain readable
    # in the first frame, on slow connections, and once motion stops.
    palette = base.quantize(colors=128)
    frames = []
    for tick in range(46):
        image = base.copy()
        draw = ImageDraw.Draw(image)
        for i, (start, end, y) in enumerate(bars):
            elapsed = tick - 13 * (i // 2)
            if 0 < elapsed < 18:
                pos = start + (end-start) * elapsed / 18
                for trail in range(16, 0, -1):
                    x = round(pos) - trail
                    if start + 2 <= x < end - 2:
                        alpha = (16 - trail) / 18
                        color = CYAN if i % 2 else BASE
                        light = tuple(round(v + (255-v) * alpha) for v in color)
                        draw.line((x, y-5, x, y+5), fill=light)
                draw.rounded_rectangle((round(pos)-3, y-9, round(pos)+3, y+9),
                                       radius=3, fill=OFF_WHITE)
        frames.append(image.quantize(palette=palette, dither=Image.Dither.NONE))
    out = ASSETS / f"transfer-measures-{locale}.gif"
    frames[0].save(out, save_all=True, append_images=frames[1:], duration=90, disposal=1, optimize=True)
    with Image.open(out) as result:
        assert result.size == SIZE and 40 <= result.n_frames <= len(frames)
        assert "loop" not in result.info
        duration = 0
        for index in range(result.n_frames):
            result.seek(index)
            duration += result.info["duration"]
        assert duration == 90 * len(frames)
        assert out.stat().st_size < 200_000
        print(out.name, result.n_frames, duration, out.stat().st_size)


if __name__ == "__main__":
    data = json.loads((ROOT / "site/project-data.json").read_text(encoding="utf-8"))
    labels = json.loads((ROOT / "site/i18n.json").read_text(encoding="utf-8"))
    for lang in ("fr", "en"):
        render(lang, data["locales"][lang]["comparisons"], labels[lang]["dynamic"])
