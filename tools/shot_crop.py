#!/usr/bin/env python3
"""Обрезка скрина Polymarket (750x1624, мобильная тёмная тема) до блока «заголовок + график + объём».
python3 tools/shot_crop.py shot_raw.png shot.png [--full]   (--full — вместе с кнопками «Купить Да/Нет»)"""
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGB")
bottom = 1500 if "--full" in sys.argv else 1215
im.crop((0, 225, im.width, min(bottom, im.height))).save(sys.argv[2])
