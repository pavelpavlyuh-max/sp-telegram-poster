#!/usr/bin/env python3
"""Smart Position — автопостинг в Telegram через GitHub Actions.

Очередь:  queue/<YYYY-MM-DD>/<N>/post.json (+ картинка)
  post.json = {"at": ISO, "topic": "...", "text": HTML, "image": "post.png", "rev": 1}
  Claude пишет ТОЛЬКО файлы в queue/. Бот пишет ТОЛЬКО state.json — так нет конфликтов в git.
Правка поста: Claude кладёт новый post.json с rev+1 — бот сам пришлёт новую версию на утверждение.
"""
import json, os, re, sys, uuid, urllib.request, urllib.error
from datetime import datetime, timezone, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
QDIR = os.path.join(HERE, "queue")
STATE = os.path.join(HERE, "state.json")
MSK = timezone(timedelta(hours=3)); TBS = timezone(timedelta(hours=4))
WD = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"]
MON = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"]
NUM = ["0️⃣", "1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣"]


def log(msg):
    print(datetime.now(MSK).strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


def cfg():
    c = {}
    p = os.path.join(HERE, "config.env")
    if os.path.exists(p):
        for line in open(p, encoding="utf-8"):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1); c[k.strip()] = v.strip()
    c["TOKEN"] = os.environ.get("TELEGRAM_TOKEN") or c.get("TOKEN", "")
    if not c["TOKEN"]:
        sys.exit("Нет TELEGRAM_TOKEN")
    c["SLOTS"] = [s.strip() for s in c.get("SLOTS", "11:00,15:00,19:00").split(",")]
    c["BATCH_AT"] = c.get("BATCH_AT", "10:00")
    c["REMIND_UNTIL_H"] = int(c.get("REMIND_HOURS", "4"))   # сколько часов после времени поста ждать утверждения
    return c


# ───────── state ─────────
def load_state():
    s = json.load(open(STATE, encoding="utf-8")) if os.path.exists(STATE) else {}
    for k, v in (("offset", 0), ("posts", {}), ("days", {}), ("msgmap", {}), ("await", None)):
        s.setdefault(k, v)
    return s


def save_state(s):
    # не раздуваем msgmap
    if len(s["msgmap"]) > 400:
        s["msgmap"] = dict(list(s["msgmap"].items())[-300:])
    json.dump(s, open(STATE, "w", encoding="utf-8"), ensure_ascii=False, indent=1)


def ps(s, name):
    return s["posts"].setdefault(name, {"approved_rev": 0, "shown_rev": 0, "edits": []})


# ───────── telegram api ─────────
def api(c, method, fields=None, files=None):
    url = f"https://api.telegram.org/bot{c['TOKEN']}/{method}"
    fields = {k: (json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else str(v))
              for k, v in (fields or {}).items() if v is not None}
    if files:
        b = uuid.uuid4().hex; body = b""
        for k, v in fields.items():
            body += f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
        for k, path in files.items():
            body += (f'--{b}\r\nContent-Disposition: form-data; name="{k}"; filename="{os.path.basename(path)}"\r\n'
                     f'Content-Type: application/octet-stream\r\n\r\n').encode() + open(path, "rb").read() + b"\r\n"
        body += f"--{b}--\r\n".encode()
        req = urllib.request.Request(url, body, {"Content-Type": f"multipart/form-data; boundary={b}"})
    else:
        req = urllib.request.Request(url, json.dumps(fields).encode(), {"Content-Type": "application/json"})
    try:
        r = json.load(urllib.request.urlopen(req, timeout=60))
    except urllib.error.HTTPError as e:
        r = json.load(e)
    if not r.get("ok"):
        raise RuntimeError(f"{method}: {r.get('description')}")
    return r["result"]


def say(c, s, text, kb=None, reply_to=None):
    try:
        return api(c, "sendMessage", {"chat_id": s["admin_chat"], "text": text, "parse_mode": "HTML",
                                      "disable_web_page_preview": True, "reply_markup": kb,
                                      "reply_to_message_id": reply_to})
    except Exception as e:
        log(f"say error: {e}"); return None


def send_post(c, chat, post, kb=None):
    p = post["p"]
    img = os.path.join(post["dir"], p["image"]) if p.get("image") else None
    if img and os.path.exists(img):
        if len(p["text"]) <= 1024:
            return [api(c, "sendPhoto", {"chat_id": chat, "caption": p["text"], "parse_mode": "HTML",
                                         "reply_markup": kb}, {"photo": img})]
        a = api(c, "sendPhoto", {"chat_id": chat}, {"photo": img})
        return [a, api(c, "sendMessage", {"chat_id": chat, "text": p["text"], "parse_mode": "HTML",
                                          "disable_web_page_preview": True, "reply_markup": kb})]
    return [api(c, "sendMessage", {"chat_id": chat, "text": p["text"], "parse_mode": "HTML",
                                   "disable_web_page_preview": True, "reply_markup": kb})]


# ───────── queue ─────────
def load_posts(s):
    out = []
    if not os.path.isdir(QDIR):
        return out
    for day in sorted(os.listdir(QDIR)):
        dd = os.path.join(QDIR, day)
        if not os.path.isdir(dd):
            continue
        for n in sorted(os.listdir(dd)):
            f = os.path.join(dd, n, "post.json")
            if not os.path.exists(f):
                continue
            try:
                p = json.load(open(f, encoding="utf-8"))
            except Exception as e:
                log(f"битый {f}: {e}"); continue
            name = f"{day}/{n}"
            st = ps(s, name)
            at = datetime.fromisoformat(st.get("at") or p["at"])
            out.append({"name": name, "day": day, "n": n, "dir": os.path.join(dd, n), "p": p,
                        "rev": int(p.get("rev", 1)), "at": at, "st": st})
    return out


def by_name(posts, name):
    return next((x for x in posts if x["name"] == name), None)


def is_done(x):
    return x["st"].get("status") in ("published", "skipped")


def edit_pending(x):
    return any(e["rev"] >= x["rev"] for e in x["st"]["edits"])


def approved(x):
    return x["st"]["approved_rev"] == x["rev"]


def hm(dt):
    return dt.astimezone(MSK).strftime("%H:%M")


def when(dt):
    m = dt.astimezone(MSK); t = dt.astimezone(TBS)
    return f"{WD[m.weekday()]} {m.day} {MON[m.month-1]}, {m:%H:%M} МСК ({t:%H:%M} Тбилиси)"


def day_title(day):
    d = datetime.fromisoformat(day)
    return f"{WD[d.weekday()]} {d.day} {MON[d.month-1]}"


def status_icon(x):
    st = x["st"].get("status")
    if st == "published": return "📣"
    if st == "skipped": return "⏭"
    if edit_pending(x): return "✏️"
    return "✅" if approved(x) else "⏳"


def day_list(posts, day):
    rows = sorted([x for x in posts if x["day"] == day], key=lambda x: x["at"])
    lines = [f"• <b>{hm(x['at'])}</b> — {x['p'].get('topic', x['name'])} {status_icon(x)}" for x in rows]
    return "\n".join(lines)


def day_kb(posts, day, only=None):
    rows = sorted(only if only is not None else [x for x in posts if x["day"] == day and not is_done(x)], key=lambda x: x["at"])
    return {"inline_keyboard": [[{"text": f"{hm(x['at'])} · {x['p'].get('topic', '')[:40]}",
                                  "callback_data": f"show:{x['name']}"}] for x in rows]}


LEGEND = "⏳ ждёт утверждения · ✅ утверждён · ✏️ ждёт правок · 📣 вышел · ⏭ пропущен"


def post_kb(name):
    return {"inline_keyboard": [
        [{"text": "✅ Опубликовать", "callback_data": f"ok:{name}"},
         {"text": "🕒 Время", "callback_data": f"time:{name}"}],
        [{"text": "✏️ Правки", "callback_data": f"edit:{name}"},
         {"text": "❌ Пропустить", "callback_data": f"no:{name}"}],
        [{"text": "📋 Все посты дня", "callback_data": f"list:{name.split('/')[0]}"}]]}


def time_kb(c, name):
    row = [{"text": sl, "callback_data": f"set:{name}:{sl.replace(':', '')}"} for sl in c["SLOTS"]]
    return {"inline_keyboard": [row, [{"text": "⚡ Сейчас", "callback_data": f"set:{name}:now"}]]}


def show(c, s, x, title="👀 Превью"):
    say(c, s, f"{title}: <b>{x['p'].get('topic', x['name'])}</b>")
    msgs = send_post(c, s["admin_chat"], x)
    st = x["st"]
    state = "✅ утверждён" if approved(x) else "⏳ ждёт утверждения"
    ctl = say(c, s, f"🗓 Выйдет: <b>{when(x['at'])}</b>\nСтатус: {state}\n\n"
                    f"Ответь на этот пост сообщением — это будут правки.", post_kb(x["name"]))
    for m in msgs + ([ctl] if ctl else []):
        s["msgmap"][str(m["message_id"])] = x["name"]
    st["shown_rev"] = x["rev"]


# ───────── time parsing (по умолчанию МСК) ─────────
def parse_time(txt, old):
    t = txt.lower().strip()
    tz = TBS if re.search(r"тб|тбил", t) else MSK
    now = datetime.now(tz)
    m = re.match(r"^\+\s*(\d+)\s*(ч|час|h)", t)
    if m: return now + timedelta(hours=int(m.group(1)))
    m = re.match(r"^\+\s*(\d+)\s*(м|мин|m)", t)
    if m: return now + timedelta(minutes=int(m.group(1)))
    if t.startswith("сейчас"): return now
    m = re.search(r"(\d{1,2})\.(\d{1,2})\D+(\d{1,2})[:.](\d{2})", t)
    if m:
        d, mo, h, mi = map(int, m.groups())
        return now.replace(month=mo, day=d, hour=h, minute=mi, second=0, microsecond=0)
    m = re.search(r"(\d{1,2})[:.](\d{2})", t)
    if m:
        h, mi = map(int, m.groups())
        base = old.astimezone(tz)
        if "завтра" in t: base = now + timedelta(days=1)
        return base.replace(hour=h, minute=mi, second=0, microsecond=0)
    return None


def set_time(c, s, posts, x, new):
    """Ставит время; если в это же время стоит другой пост этого дня — меняет их местами."""
    other = next((o for o in posts if o["day"] == x["day"] and o is not x and not is_done(o)
                  and abs((o["at"] - new).total_seconds()) < 60), None)
    if other:
        other["st"]["at"] = x["at"].isoformat(); other["at"] = x["at"]
    x["st"]["at"] = new.isoformat(); x["at"] = new
    note = f"\n🔁 Поменял местами с «{other['p'].get('topic', '')}»" if other else ""
    late = "\n⚡ Время уже наступило — пост утверждён, публикую сейчас." if approved(x) and new <= datetime.now(MSK) else ""
    say(c, s, f"🕒 <b>Время обновлено.</b>{note}{late}\n\nПосты на {day_title(x['day'])}:\n"
              f"{day_list(posts, x['day'])}", day_kb(posts, x["day"]))


# ───────── updates ─────────
def ack(c, cq, text):
    try: api(c, "answerCallbackQuery", {"callback_query_id": cq["id"], "text": text})
    except Exception: pass   # старые кнопки Telegram уже не принимает — не страшно


def add_edit(c, s, x, text, reply_to=None):
    x["st"]["edits"].append({"rev": x["rev"], "text": text, "ts": datetime.now(MSK).isoformat()})
    x["st"]["approved_rev"] = 0
    s["await"] = None
    say(c, s, f"✍️ <b>Правки записаны</b> для «{x['p'].get('topic', '')}».\n"
              f"Claude забирает их раз в час (10:00–22:00 Тбилиси) и пришлёт сюда новую версию на утверждение.",
        reply_to=reply_to)


def handle_updates(c, s, posts):
    ups = api(c, "getUpdates", {"offset": s["offset"] + 1 if s["offset"] else None, "timeout": 0})
    for u in ups:
        s["offset"] = u["update_id"]
        if "callback_query" in u:
            cq = u["callback_query"]
            if cq["from"]["id"] != s["admin_chat"]:
                continue
            act, _, arg = cq.get("data", "").partition(":")
            if act == "list":
                ack(c, cq, "✍️ Записал")
                say(c, s, f"📋 Посты на {day_title(arg)}:\n{day_list(posts, arg)}\n\n<i>{LEGEND}</i>", day_kb(posts, arg))
                continue
            name = arg
            if act == "set":
                name, _, val = arg.rpartition(":")
            x = by_name(posts, name)
            if not x:
                ack(c, cq, "Пост не найден"); continue
            if is_done(x):
                ack(c, cq, "Этот пост уже закрыт")
                say(c, s, f"Пост «{x['p'].get('topic', '')}» уже {'вышел' if x['st']['status'] == 'published' else 'пропущен'}.")
                continue
            ack(c, cq, "✍️ Записал")
            topic = x["p"].get("topic", name)
            if act == "show":
                show(c, s, x)
            elif act == "ok":
                if edit_pending(x):
                    say(c, s, f"✏️ По «{topic}» ждём новую версию с правками — утвердишь её, когда придёт.")
                    continue
                x["st"]["approved_rev"] = x["rev"]
                if x["at"] <= datetime.now(MSK):
                    say(c, s, f"✅ <b>Утверждено:</b> «{topic}». Время уже наступило — публикую сейчас.")
                else:
                    say(c, s, f"✅ <b>Утверждено:</b> «{topic}».\nВыйдет {when(x['at'])}.")
            elif act == "no":
                x["st"]["status"] = "skipped"
                say(c, s, f"⏭ Пропускаю «{topic}».\n\n{day_list(posts, x['day'])}")
            elif act == "time":
                s["await"] = {"kind": "time", "name": name}
                say(c, s, f"🕒 «{topic}» сейчас стоит на <b>{hm(x['at'])} МСК</b>.\n"
                          f"Выбери слот кнопкой (если он занят — посты поменяются местами) "
                          f"или напиши время: <code>16:30</code>, <code>+2ч</code>, <code>завтра 12:00</code>, "
                          f"<code>07.12 19:00</code>. По умолчанию МСК, для Тбилиси допиши «тб».", time_kb(c, name))
            elif act == "set":
                if val == "now":
                    new = datetime.now(MSK)
                else:
                    new = x["at"].astimezone(MSK).replace(hour=int(val[:2]), minute=int(val[2:]), second=0, microsecond=0)
                s["await"] = None
                set_time(c, s, posts, x, new)
            elif act == "edit":
                s["await"] = {"kind": "edit", "name": name}
                say(c, s, f"✏️ Напиши одним сообщением, что поменять в «{topic}» (текст, заголовок, картинка, тон).")
            continue

        m = u.get("message")
        if not m or m["chat"]["id"] != s["admin_chat"] or "text" not in m:
            continue
        txt = m["text"].strip()
        rep = m.get("reply_to_message")
        if rep and str(rep["message_id"]) in s["msgmap"]:
            x = by_name(posts, s["msgmap"][str(rep["message_id"])])
            if x and not is_done(x):
                add_edit(c, s, x, txt, m["message_id"]); continue
        aw = s.get("await")
        if aw:
            x = by_name(posts, aw["name"])
            if x and aw["kind"] == "edit":
                add_edit(c, s, x, txt, m["message_id"]); continue
            if x and aw["kind"] == "time":
                new = parse_time(txt, x["at"])
                if not new:
                    say(c, s, "Не понял время 🤔 Примеры: <code>16:30</code>, <code>+2ч</code>, <code>завтра 12:00</code>"); continue
                s["await"] = None
                set_time(c, s, posts, x, new); continue
        if txt in ("/start", "/help", "/list"):
            today = datetime.now(MSK).date().isoformat()
            days = sorted({x["day"] for x in posts if x["day"] >= today})
            if not days:
                say(c, s, "Сейчас в очереди пусто. Пачка постов приходит в 10:00 МСК."); continue
            for d in days:
                say(c, s, f"📋 Посты на {day_title(d)}:\n{day_list(posts, d)}", day_kb(posts, d))
            continue
        say(c, s, "Чтобы внести правки — ответь (reply) на нужный пост или нажми «✏️ Правки». Список постов: /list")


# ───────── main loop ─────────
def publish(c, s, x):
    msgs = send_post(c, c["CHANNEL"], x)
    mid = msgs[-1]["message_id"]
    x["st"].update(status="published", url=f"https://t.me/{c['CHANNEL'].lstrip('@')}/{mid}",
                   published_at=datetime.now(MSK).isoformat())
    log(f"опубликовано {x['name']}")
    say(c, s, f"📣 <b>Опубликовано:</b> «{x['p'].get('topic', '')}»\n{x['st']['url']}")


def run(c):
    s = load_state()
    if not s.get("admin_chat"):
        sys.exit("admin_chat не задан в state.json")
    posts = load_posts(s)
    handle_updates(c, s, posts)
    now = datetime.now(MSK)
    today = now.date().isoformat()

    # 1) утренняя пачка
    bh, bm = map(int, c["BATCH_AT"].split(":"))
    for day in sorted({x["day"] for x in posts}):
        dstate = s["days"].setdefault(day, {})
        if dstate.get("batch_sent") or day < today:
            continue
        batch_time = datetime.fromisoformat(day).replace(hour=bh, minute=bm, tzinfo=MSK)
        if day == today and now >= batch_time or day < today:
            rows = sorted([x for x in posts if x["day"] == day], key=lambda x: x["at"])
            for x in rows: x["st"]["shown_rev"] = x["st"]["shown_rev"] or -1   # пачка = «показано»
            say(c, s, f"☀️ <b>Посты на {day_title(day)}</b>\n\n{day_list(posts, day)}\n\n"
                      f"Нажми на пост — пришлю его целиком с меню.", day_kb(posts, day))
            dstate.update(batch_sent=True, last_remind=now.isoformat())

    # 2) новые версии после правок, публикация, пропуски
    for x in sorted(posts, key=lambda x: x["at"]):
        st = x["st"]
        if is_done(x) or not s["days"].get(x["day"], {}).get("batch_sent"):
            continue
        if st["shown_rev"] not in (0, -1) and x["rev"] > st["shown_rev"]:
            show(c, s, x, title=f"✏️ Новая версия (v{x['rev']})")
        if approved(x) and x["at"] <= now:
            try:
                publish(c, s, x)
            except Exception as e:
                log(f"ошибка публикации {x['name']}: {e}")
                say(c, s, f"⚠️ Не смог опубликовать «{x['p'].get('topic', '')}»: {e}")
            continue
        if not approved(x) and now >= x["at"] + timedelta(hours=c["REMIND_UNTIL_H"]):
            st["status"] = "skipped"
            say(c, s, f"⏭ «{x['p'].get('topic', '')}» не утверждён до {hm(x['at'] + timedelta(hours=c['REMIND_UNTIL_H']))} МСК — считаю пропущенным.")

    # 3) напоминания раз в час
    for day, dstate in s["days"].items():
        if not dstate.get("batch_sent") or day != today:
            continue
        last = datetime.fromisoformat(dstate.get("last_remind", now.isoformat()))
        if now - last < timedelta(minutes=58):
            continue
        wait = [x for x in posts if x["day"] == day and not is_done(x) and not approved(x) and not edit_pending(x)]
        if not wait:
            continue
        dstate["last_remind"] = now.isoformat()
        lines = "\n".join(f"• <b>{hm(x['at'])}</b> — «{x['p'].get('topic', '')}»"
                          f" (жду до {hm(x['at'] + timedelta(hours=c['REMIND_UNTIL_H']))})" for x in sorted(wait, key=lambda x: x["at"]))
        say(c, s, f"⏰ <b>Нужно утвердить:</b>\n{lines}", day_kb(posts, day, wait))

    save_state(s)


if __name__ == "__main__":
    run(cfg())
