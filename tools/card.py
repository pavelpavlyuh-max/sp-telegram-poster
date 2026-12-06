#!/usr/bin/env python3
"""Брутальная карточка Smart Position 1080x1350.
python3 tools/card.py spec.json out.png

spec = {
 "num": "007", "date": "06.12.2026",
 "title": ["ТЕКСТ ЗАГОЛОВКА", "ВТОРАЯ СТРОКА"],      # капс, 1–3 строки
 "big": "72%", "big_label": ["ИСЛАМ МАХАЧЕВ", "ШАНС ПО РЫНКУ"],  # крупная цифра (опц.)
 "chart": {"series": [{"name": "ДА", "points": [[0,26],[5,40],[10,72]], "accent": true},
                      {"name": "НЕТ", "points": [[0,74],[10,28]]}],
           "x_labels": [[0,"ИЮН"],[10,"ДЕК"]], "x_max": 10},           # линия (опц.)
 "rows": [["01","ВАРИАНТ","45%"], ...],                               # таблица исходов (опц.)
 "shot": "screenshot.png",                                            # скрин рынка (опц.)
 "now": "СЕЙЧАС: 312 ПОСТОВ ЗА НЕДЕЛЮ",                                # текущая ситуация (опц.)
 "footer": "ДАННЫЕ: POLYMARKET"
}
"""
import json, os, sys
from PIL import Image, ImageDraw, ImageFont
T = os.path.dirname(os.path.abspath(__file__))
W, H = 1080, 1350
BG = (10, 10, 10); WH = (240, 240, 236); GR = (120, 120, 118); DIM = (58, 58, 56); ACC = (48, 209, 88)
def D(s, w="Black"): return ImageFont.truetype(f"{T}/fonts/InterDisplay-{w}.otf", s)
def M(s, b=False): return ImageFont.truetype(f"{T}/fonts/DejaVuSansMono{'-Bold' if b else ''}.ttf", s)

def fit(text, w, size, weight="Black", minsize=40):
    while size > minsize and D(size, weight).getlength(text) > w: size -= 2
    return size

def render(sp, out):
    im = Image.new("RGB", (W, H), BG); d = ImageDraw.Draw(im)
    d.text((64, 84), f"SMART POSITION  /  {sp.get('num','')}  /  {sp.get('date','')}", font=M(24), fill=GR, anchor="lm")
    mk = Image.open(f"{T}/assets/sp_mark.png").convert("RGBA")
    mk = mk.resize((84, int(mk.height * 84 / mk.width)), Image.LANCZOS); im.paste(mk, (W - 148, 60), mk)
    d.line([(64, 130), (W - 64, 130)], fill=DIM, width=2)
    d.line([(64, H - 120), (W - 64, H - 120)], fill=DIM, width=2)
    d.text((W - 64, H - 78), "t.me/smartposition_media", font=M(24), fill=GR, anchor="rm")
    d.text((64, H - 78), sp.get("footer", "ДАННЫЕ: POLYMARKET"), font=M(22), fill=GR, anchor="lm")
    y = 180
    title = sp.get("title", [])
    shot_mode = bool(sp.get("shot"))          # со скрином — компактная шапка, скрин во всю ширину
    tmax = 70 if shot_mode else 96
    size = min(fit(t, W - 128, tmax) for t in title) if title else tmax
    for t in title:
        d.text((60, y), t, font=D(size), fill=WH); y += int(size * 1.06)
    y += 10 if shot_mode else 20
    if sp.get("big"):
        bs = fit(sp["big"], 600, 140 if shot_mode else 190)
        d.text((60, y), sp["big"], font=D(bs), fill=ACC, anchor="la")
        ly = y + (25 if shot_mode else 50)
        for i, l in enumerate(sp.get("big_label", [])):
            d.text((W - 64, ly), l, font=D(44, "Bold") if i == 0 else M(22), fill=WH if i == 0 else GR, anchor="ra")
            ly += 60
        y += bs + (25 if shot_mode else 40)
    if sp.get("now"):
        d.rectangle((64, y, W - 64, y + 64), outline=ACC, width=2)
        d.text((88, y + 32), sp["now"], font=M(26, True), fill=WH, anchor="lm"); y += 84 if shot_mode else 100
    bottom = H - 150 if shot_mode else H - 170
    if sp.get("shot"):
        sh = Image.open(sp["shot"]).convert("RGB")
        bw, bh = W - 128, bottom - y
        r = min(bw / sh.width, bh / sh.height); sh = sh.resize((int(sh.width * r), int(sh.height * r)), Image.LANCZOS)
        x = (W - sh.width) // 2; im.paste(sh, (x, y)); d.rectangle((x - 2, y - 2, x + sh.width + 1, y + sh.height + 1), outline=DIM, width=2)
    elif sp.get("rows"):
        for r in sp["rows"]:
            d.line([(64, y), (W - 64, y)], fill=DIM, width=2)
            d.text((64, y + 38), r[0], font=M(28, True), fill=GR, anchor="lm")
            d.text((150, y + 38), r[1], font=D(fit(r[1], 640, 40, "Bold"), "Bold"), fill=WH, anchor="lm")
            d.text((W - 64, y + 38), r[2], font=D(44), fill=ACC if len(r) > 3 and r[3] else WH, anchor="rm")
            y += 76
        d.line([(64, y), (W - 64, y)], fill=DIM, width=2)
    elif sp.get("chart"):
        ch = sp["chart"]; x0, y0, x1, y1 = 64, y + 30, W - 150, bottom - 30
        xm = ch.get("x_max") or max(p[0] for s_ in ch["series"] for p in s_["points"])
        P = lambda a, b: (x0 + (x1 - x0) * a / xm, y1 - (y1 - y0) * b / 100)
        for v in (0, 50, 100):
            _, yy = P(0, v); d.line([(x0, yy), (x1, yy)], fill=DIM, width=1)
            d.text((x1 + 16, yy), f"{v}%", font=M(22), fill=GR, anchor="lm")
        for a, lab in ch.get("x_labels", []):
            d.text((P(a, 0)[0], y1 + 28), lab, font=M(22), fill=GR, anchor="mm")
        for s_ in ch["series"]:
            col = ACC if s_.get("accent") else GR
            pts = [P(a, b) for a, b in s_["points"]]
            d.line(pts, fill=col, width=5, joint="curve")
            xx, yy = pts[-1]; d.rectangle((xx - 7, yy - 7, xx + 7, yy + 7), fill=col)
            d.text((xx - 12, yy - 18), f"{s_['name']} {s_['points'][-1][1]:g}%", font=M(22, True), fill=col, anchor="rb")
    im.save(out)

if __name__ == "__main__":
    render(json.load(open(sys.argv[1], encoding="utf-8")), sys.argv[2])
