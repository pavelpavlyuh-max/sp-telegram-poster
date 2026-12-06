#!/usr/bin/env python3
"""Обрезка скрина Polymarket до блока «заголовок + исходы + график + объём».
python3 tools/shot_crop.py shot_raw.png shot.png [--full]
Десктоп (1920 px, по умолчанию): левая колонка без панели торговли.
--sports — страница отдельного матча/боя (слева меню видов спорта, справа исход): берём центральную колонку.
Мобильный (750 px): --full — вместе с кнопками «Купить Да/Нет»."""
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGB")
if im.width >= 1500 and "--sports" in sys.argv:   # десктоп, страница матча (слева меню видов спорта)
    im.crop((395, 215, 1300, 1000)).save(sys.argv[2])
elif im.width >= 1500:                    # десктоп 1280x1000 @1.5
    im.crop((30, 190, 1345, 875)).save(sys.argv[2])
else:                                     # мобильный 375x812 @2
    bottom = 1500 if "--full" in sys.argv else 1215
    im.crop((0, 225, im.width, min(bottom, im.height))).save(sys.argv[2])
