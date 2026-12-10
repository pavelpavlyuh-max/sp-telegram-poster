// Smart Position — Telegram-бот на Cloudflare Workers.
// Мгновенно отвечает на кнопки (webhook) и раз в минуту публикует/напоминает (cron).
// Очередь и state.json живут в GitHub-репозитории; Claude пишет только queue/, Worker — только state.json.

const REPO = "pavelpavlyuh-max/sp-telegram-poster";
const BRANCH = "main";
const CHANNEL = "@smartposition_media";
const SLOTS = ["11:00", "15:00", "19:00"];
// Пачка на завтра приходит накануне вечером, напоминания — по расписанию (всё по Тбилиси, решение Павла 10.12)
const BATCH_TB = [22, 0];          // накануне дня постов, 22:00 Тбилиси
const REMIND_TB = [[-1, 23], [0, 0], [0, 11]];  // [смещение в днях от дня постов, час Тбилиси]
const CAP = 1024;                  // лимит подписи к картинке в Telegram
const REMIND_HOURS = 4;          // сколько ждать утверждения после времени поста
const H = 3600e3, MIN = 60e3;
const WD = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const MON = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
const LEGEND = "⏳ ждёт утверждения · ✅ утверждён · ✏️ ждёт правок · 📣 вышел · ⏭ пропущен";

import puppeteer from "@cloudflare/puppeteer";

// ───────── время (фиксированные смещения: МСК +3, Тбилиси +4) ─────────
const tzp = (d, off) => { const x = new Date(d.getTime() + off * H); return { y: x.getUTCFullYear(), mo: x.getUTCMonth() + 1, d: x.getUTCDate(), h: x.getUTCHours(), mi: x.getUTCMinutes(), wd: x.getUTCDay() }; };
const mk = (y, mo, d, h, mi, off) => new Date(Date.UTC(y, mo - 1, d, h, mi) - off * H);
const p2 = n => String(n).padStart(2, "0");
const hm = d => { const p = tzp(d, 3); return `${p2(p.h)}:${p2(p.mi)}`; };
const iso = d => { const p = tzp(d, 3); return `${p.y}-${p2(p.mo)}-${p2(p.d)}T${p2(p.h)}:${p2(p.mi)}:00+03:00`; };
const dayStr = d => { const p = tzp(d, 3); return `${p.y}-${p2(p.mo)}-${p2(p.d)}`; };
const when = d => { const m = tzp(d, 3), t = tzp(d, 4); return `${WD[m.wd]} ${m.d} ${MON[m.mo - 1]}, ${p2(m.h)}:${p2(m.mi)} МСК (${p2(t.h)}:${p2(t.mi)} Тбилиси)`; };
const dayTitle = day => { const [y, mo, d] = day.split("-").map(Number); const x = new Date(Date.UTC(y, mo - 1, d)); return `${WD[x.getUTCDay()]} ${d} ${MON[mo - 1]}`; };

function parseTime(txt, old, now) {
  const t = txt.toLowerCase().trim();
  const off = /тб|тбил/.test(t) ? 4 : 3;
  let m;
  if ((m = t.match(/^\+\s*(\d+)\s*(ч|час|h)/))) return new Date(now.getTime() + +m[1] * H);
  if ((m = t.match(/^\+\s*(\d+)\s*(м|мин|m)/))) return new Date(now.getTime() + +m[1] * MIN);
  if (t.startsWith("сейчас")) return now;
  const n = tzp(now, off);
  if ((m = t.match(/(\d{1,2})\.(\d{1,2})\D+(\d{1,2})[:.](\d{2})/))) return mk(n.y, +m[2], +m[1], +m[3], +m[4], off);
  if ((m = t.match(/(\d{1,2})[:.](\d{2})/))) {
    const b = t.includes("завтра") ? tzp(new Date(now.getTime() + 24 * H), off) : tzp(old, off);
    return mk(b.y, b.mo, b.d, +m[1], +m[2], off);
  }
  return null;
}

// ───────── GitHub ─────────
const b64enc = s => { const b = new TextEncoder().encode(s); let r = ""; for (let i = 0; i < b.length; i += 0x8000) r += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(r); };
const b64dec = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\n/g, "")), c => c.charCodeAt(0)));

// текст сообщения Telegram + entities → HTML (для «Правок обычных»)
const esc = t => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function entitiesToHtml(text, ents = []) {
  const TAG = { bold: "b", italic: "i", underline: "u", strikethrough: "s", spoiler: "tg-spoiler", code: "code", pre: "pre", blockquote: "blockquote", expandable_blockquote: "blockquote expandable" };
  const open = {}, close = {};
  for (const e of [...ents].sort((a, b) => a.offset - b.offset || b.length - a.length)) {
    let o, c;
    if (e.type === "text_link") { o = `<a href="${esc(e.url).replace(/"/g, "&quot;")}">`; c = "</a>"; }
    else if (TAG[e.type]) { o = `<${TAG[e.type]}>`; c = `</${TAG[e.type].split(" ")[0]}>`; }
    else continue;
    (open[e.offset] ||= []).push(o);
    (close[e.offset + e.length] ||= []).unshift(c);
  }
  let out = "";
  for (let i = 0; i <= text.length; i++) {
    if (close[i]) out += close[i].join("");
    if (open[i]) out += open[i].join("");
    if (i < text.length) out += esc(text[i]);
  }
  return out;
}
const visibleLen = html => html.replace(/<[^>]+>/g, "").replace(/&(lt|gt|amp|quot|#39|#x27);/g, "x").length;

async function gh(env, path, opt = {}) {
  const r = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    ...opt, headers: { "Authorization": `Bearer ${env.GH_WRITE_TOKEN}`, "Accept": "application/vnd.github+json",
      "User-Agent": "sp-worker", "X-GitHub-Api-Version": "2022-11-28", ...(opt.headers || {}) } });
  if (!r.ok && r.status !== 409 && r.status !== 422) throw new Error(`GitHub ${path}: ${r.status} ${await r.text()}`);
  return r;
}

async function loadState(env) {
  const r = await gh(env, `/contents/state.json?ref=${BRANCH}`);
  const j = await r.json();
  const s = JSON.parse(b64dec(j.content));
  for (const [k, v] of [["offset", 0], ["posts", {}], ["days", {}], ["msgmap", {}], ["await", null]]) if (!(k in s)) s[k] = v;
  return { s, sha: j.sha, orig: JSON.stringify(s) };
}

async function saveState(env, st, dirty, msg) {
  let { s, sha } = st;
  const keys = Object.keys(s.msgmap); if (keys.length > 400) s.msgmap = Object.fromEntries(keys.slice(-300).map(k => [k, s.msgmap[k]]));
  if (JSON.stringify(s) === st.orig) return;
  for (let i = 0; i < 4; i++) {
    const r = await gh(env, "/contents/state.json", { method: "PUT", body: JSON.stringify({
      message: msg, sha, branch: BRANCH, content: b64enc(JSON.stringify(s, null, 1)),
      committer: { name: "sp-worker", email: "sp-worker@users.noreply.github.com" } }) });
    if (r.ok) return;
    // конфликт: накладываем наши изменения на свежую версию
    const fresh = await loadState(env);
    for (const n of dirty.posts) fresh.s.posts[n] = s.posts[n];
    for (const d of dirty.days) fresh.s.days[d] = s.days[d];
    Object.assign(fresh.s.msgmap, s.msgmap);
    fresh.s.await = s.await; fresh.s.offset = Math.max(fresh.s.offset || 0, s.offset || 0);
    s = fresh.s; sha = fresh.sha;
  }
  throw new Error("state.json: не удалось сохранить после 4 попыток");
}

async function loadPosts(env, s, now) {
  const ref = await (await gh(env, `/git/ref/heads/${BRANCH}`)).json();
  const commit = ref.object.sha;
  const tree = await (await gh(env, `/git/trees/${commit}?recursive=1`)).json();
  const since = dayStr(new Date(now.getTime() - 24 * H));
  const files = tree.tree.filter(e => /^queue\/\d{4}-\d{2}-\d{2}\/[^/]+\/post\.json$/.test(e.path) && e.path.slice(6, 16) >= since);
  const raw = p => `https://raw.githubusercontent.com/${REPO}/${commit}/${p}`;
  const posts = await Promise.all(files.map(async e => {
    const p = await (await fetch(raw(e.path))).json();
    const [, day, n] = e.path.split("/");
    const name = `${day}/${n}`;
    const st = s.posts[name] ||= { approved_rev: 0, shown_rev: 0, edits: [] };
    st.edits ||= [];
    return { name, day, n, p, rev: +(p.rev || 1), at: new Date(st.at || p.at), st,
             img: p.image ? raw(`queue/${day}/${n}/${p.image}`) : null };
  }));
  return posts.sort((a, b) => a.at - b.at);
}

// ───────── Telegram ─────────
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) throw new Error(`${method}: ${j.description}`);
  return j.result;
}

// фото отправляем файлом: Telegram не всегда может сам скачать картинку по ссылке GitHub
async function tgPhoto(env, fields, imgUrl) {
  const r = await fetch(imgUrl);
  if (!r.ok) throw new Error(`картинка не скачалась: ${r.status}`);
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v != null) fd.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  fd.append("photo", new Blob([await r.arrayBuffer()], { type: "image/png" }), "post.png");
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendPhoto`, { method: "POST", body: fd });
  const j = await res.json();
  if (!j.ok) throw new Error(`sendPhoto: ${j.description}`);
  return j.result;
}

// ───────── логика (общая для webhook и cron) ─────────
class Bot {
  constructor(env, st, posts, now) {
    this.env = env; this.st = st; this.s = st.s; this.posts = posts; this.now = now;
    this.dirty = { posts: new Set(), days: new Set() };
  }
  touch(x) { this.dirty.posts.add(x.name); }
  day(d) { this.dirty.days.add(d); return this.s.days[d] ||= {}; }
  async say(text, kb, replyTo) {
    try {
      const body = { chat_id: this.s.admin_chat, text, parse_mode: "HTML", disable_web_page_preview: true };
      if (kb) body.reply_markup = kb;
      if (replyTo) body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
      return await tg(this.env, "sendMessage", body);
    } catch (e) {
      console.log("say", e.message);
      // запасной вариант — без кнопок и ответа, чтобы сообщение точно дошло
      try { return await tg(this.env, "sendMessage", { chat_id: this.s.admin_chat, text, parse_mode: "HTML" }); } catch { return null; }
    }
  }
  // текст поста: ручная правка Павла действует, пока Claude не выпустил новую версию (rev)
  text(x) { const m = x.st.manual; return m && m.base_rev === x.rev ? m.text : x.p.text; }
  async sendPost(chat, x, kb) {
    const text = this.text(x);
    // Telegram считает лимит подписи (1024) по видимому тексту, без HTML-тегов
    if (x.img && visibleLen(text) <= CAP) {
      try {
        return [await tgPhoto(this.env, { chat_id: chat, caption: text, parse_mode: "HTML", reply_markup: kb }, x.img)];
      } catch (e) {
        console.log("caption", e.message);   // не влезло — отправим картинку и текст отдельно
      }
    }
    const out = [];
    if (x.img) out.push(await tgPhoto(this.env, { chat_id: chat }, x.img));
    out.push(await tg(this.env, "sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: kb }));
    return out;
  }
  byName(n) { return this.posts.find(x => x.name === n); }
  done(x) { return ["published", "skipped"].includes(x.st.status); }
  editPending(x) { return x.st.edits.some(e => e.rev >= x.rev); }
  approved(x) { return x.st.approved_rev === x.rev; }
  topic(x) { return x.p.topic || x.name; }
  icon(x) { return x.st.status === "published" ? "📣" : x.st.status === "skipped" ? "⏭" : this.editPending(x) ? "✏️" : this.approved(x) ? "✅" : "⏳"; }
  dayRows(day) { return this.posts.filter(x => x.day === day).sort((a, b) => a.at - b.at); }
  dayList(day) { return this.dayRows(day).map(x => `• <b>${hm(x.at)}</b> — ${this.topic(x)} ${this.icon(x)}`).join("\n"); }
  dayKb(day, only) {
    const rows = (only || this.dayRows(day).filter(x => !this.done(x))).sort((a, b) => a.at - b.at);
    return { inline_keyboard: rows.map(x => [{ text: `${hm(x.at)} · ${this.topic(x).slice(0, 40)}`, callback_data: `show:${x.name}` }]) };
  }
  postKb(n) {
    return { inline_keyboard: [
      [{ text: "✅ Опубликовать", callback_data: `ok:${n}` }, { text: "🕒 Время", callback_data: `time:${n}` }],
      [{ text: "✏️ Правки обычные", callback_data: `man:${n}` }, { text: "🤖 Правки Клоду", callback_data: `edit:${n}` }],
      [{ text: "❌ Пропустить", callback_data: `no:${n}` }, { text: "📋 Все посты дня", callback_data: `list:${n.split("/")[0]}` }]] };
  }
  timeKb(n) {
    return { inline_keyboard: [SLOTS.map(sl => ({ text: sl, callback_data: `set:${n}:${sl.replace(":", "")}` })),
      [{ text: "⚡ Сейчас", callback_data: `set:${n}:now` }]] };
  }
  async show(x, title = "👀 Превью") {
    await this.say(`${title}: <b>${this.topic(x)}</b>`);
    let msgs;
    try { msgs = await this.sendPost(this.s.admin_chat, x); }
    catch (e) { await this.say(`⚠️ Не смог показать пост: ${e.message}\nНапиши Claude в чат — разберётся.`); return; }
    const state = this.approved(x) ? "✅ утверждён" : "⏳ ждёт утверждения";
    const ctl = await this.say(`🗓 Выйдет: <b>${when(x.at)}</b>\nСтатус: ${state}\n\n✏️ <b>Правки обычные</b> — пришли готовый текст, заменю один в один.\n🤖 <b>Правки Клоду</b> — опиши, что поменять, Claude переделает.`, this.postKb(x.name));
    for (const m of [...msgs, ctl].filter(Boolean)) this.s.msgmap[m.message_id] = x.name;
    x.st.shown_rev = x.rev; this.touch(x);
  }
  async publish(x) {
    try {
      const msgs = await this.sendPost(CHANNEL, x);
      const id = msgs[msgs.length - 1].message_id;
      Object.assign(x.st, { status: "published", url: `https://t.me/${CHANNEL.slice(1)}/${id}`, published_at: iso(this.now) });
      this.touch(x);
      await this.say(`📣 <b>Опубликовано:</b> «${this.topic(x)}»\n${x.st.url}`);
    } catch (e) {
      await this.say(`⚠️ Не смог опубликовать «${this.topic(x)}»: ${e.message}`);
    }
  }
  async setTime(x, nw) {
    const other = this.posts.find(o => o.day === x.day && o !== x && !this.done(o) && Math.abs(o.at - nw) < MIN);
    if (other) { other.st.at = iso(x.at); other.at = x.at; this.touch(other); }
    x.st.at = iso(nw); x.at = nw; this.touch(x);
    const note = other ? `\n🔁 Поменял местами с «${this.topic(other)}»` : "";
    const late = this.approved(x) && nw <= this.now ? "\n⚡ Время уже наступило — пост утверждён, публикую сейчас." : "";
    await this.say(`🕒 <b>Время обновлено.</b>${note}${late}\n\nПосты на ${dayTitle(x.day)}:\n${this.dayList(x.day)}`, this.dayKb(x.day));
    if (late) await this.publish(x);
  }
  async addEdit(x, text, replyTo) {
    x.st.edits.push({ rev: x.rev, text, ts: iso(this.now) });
    x.st.approved_rev = 0; this.touch(x); this.s.await = null;
    await this.say(`✅ <b>Учтено.</b> Правки к «${this.topic(x)}» переданы Claude.\nНовая версия придёт сюда в течение часа. Срочно — напиши Claude в чат.`, null, replyTo);
  }
  async manualEdit(x, m) {
    const html = entitiesToHtml(m.text, m.entities);
    const n = visibleLen(html);
    if (x.img && n > CAP)
      return this.say(`⚠️ <b>Не влезает:</b> ${n} символов, а лимит подписи к картинке — ${CAP}. Сократи на ${n - CAP} и пришли ещё раз (жду текст для «${this.topic(x)}»).`, null, m.message_id);
    x.st.manual = { text: html, base_rev: x.rev, ts: iso(this.now) };
    x.st.approved_rev = 0; this.touch(x); this.s.await = null;
    await this.say(`✅ Текст «${this.topic(x)}» заменён (${n} символов).`, null, m.message_id);
    return this.show(x, "✏️ Новая версия (твой текст)");
  }

  async update(u) {
    const s = this.s;
    if (u.update_id <= (s.offset || 0)) return;          // повтор от Telegram
    s.offset = u.update_id;
    if (u.callback_query) {
      const cq = u.callback_query;
      if (cq.from.id !== s.admin_chat) return;
      tg(this.env, "answerCallbackQuery", { callback_query_id: cq.id, text: "✍️ Записал" }).catch(() => {});
      const data = cq.data || ""; const i = data.indexOf(":");
      const act = data.slice(0, i); let arg = data.slice(i + 1), val = null;
      if (act === "list") return this.say(`📋 Посты на ${dayTitle(arg)}:\n${this.dayList(arg)}\n\n<i>${LEGEND}</i>`, this.dayKb(arg));
      if (act === "set") { const j = arg.lastIndexOf(":"); val = arg.slice(j + 1); arg = arg.slice(0, j); }
      const x = this.byName(arg);
      if (!x) return this.say("Пост не найден — возможно, он из старого дня.");
      if (this.done(x)) return this.say(`Пост «${this.topic(x)}» уже ${x.st.status === "published" ? "вышел" : "пропущен"}.`);
      const t = this.topic(x);
      if (act === "show") return this.show(x);
      if (act === "ok") {
        if (this.editPending(x)) return this.say(`✏️ По «${t}» ждём новую версию с правками — утвердишь её, когда придёт.`);
        x.st.approved_rev = x.rev; this.touch(x);
        if (x.at <= this.now) { await this.say(`✅ <b>Утверждено:</b> «${t}». Время уже наступило — публикую сейчас.`); return this.publish(x); }
        return this.say(`✅ <b>Утверждено:</b> «${t}».\nВыйдет ${when(x.at)}.`);
      }
      if (act === "no") { x.st.status = "skipped"; this.touch(x); return this.say(`⏭ Пропускаю «${t}».\n\n${this.dayList(x.day)}`); }
      if (act === "time") {
        s.await = { kind: "time", name: x.name };
        return this.say(`🕒 «${t}» сейчас стоит на <b>${hm(x.at)} МСК</b>.\nВыбери слот кнопкой (если он занят — посты поменяются местами) или напиши время: <code>16:30</code>, <code>+2ч</code>, <code>завтра 12:00</code>, <code>07.12 19:00</code>. По умолчанию МСК, для Тбилиси допиши «тб».`, this.timeKb(x.name));
      }
      if (act === "set") {
        let nw = this.now;
        if (val !== "now") { const b = tzp(x.at, 3); nw = mk(b.y, b.mo, b.d, +val.slice(0, 2), +val.slice(2), 3); }
        s.await = null; return this.setTime(x, nw);
      }
      if (act === "edit") { s.await = { kind: "edit", name: x.name }; return this.say(`🤖 Напиши одним сообщением, что поменять в «${t}» (текст, заголовок, картинка, тон) — Claude переделает в течение часа.`); }
      if (act === "man") { s.await = { kind: "manual", name: x.name }; return this.say(`✏️ Пришли одним сообщением готовый текст для «${t}» — заменю им текущий один в один (жирный и курсив сохранятся). Лимит — ${CAP} символов.`); }
      return;
    }
    const m = u.message;
    if (!m || m.chat.id !== s.admin_chat || !m.text) return;
    const txt = m.text.trim();
    const rep = m.reply_to_message;
    if (txt.startsWith("/")) s.await = null;          // команда отменяет ожидание правки/времени
    if (s.await) {
      const x = this.byName(s.await.name);
      if (x && s.await.kind === "manual" && !this.done(x)) return this.manualEdit(x, m);
      if (x && s.await.kind === "edit") return this.addEdit(x, txt, m.message_id);
    }
    if (rep && s.msgmap[rep.message_id]) {
      const x = this.byName(s.msgmap[rep.message_id]);
      if (x && !this.done(x)) return this.addEdit(x, txt, m.message_id);
    }
    if (s.await) {
      const x = this.byName(s.await.name);
      if (x && s.await.kind === "time") {
        const nw = parseTime(txt, x.at, this.now);
        if (!nw) return this.say("Не понял время 🤔 Примеры: <code>16:30</code>, <code>+2ч</code>, <code>завтра 12:00</code>");
        s.await = null; return this.setTime(x, nw);
      }
    }
    if (["/start", "/help", "/list"].includes(txt)) {
      const today = dayStr(this.now);
      const days = [...new Set(this.posts.map(x => x.day))].filter(d => d >= today).sort();
      if (!days.length) return this.say("Сейчас в очереди пусто. Пачка постов на завтра приходит в 22:00 по Тбилиси.");
      for (const d of days) await this.say(`📋 Посты на ${dayTitle(d)}:\n${this.dayList(d)}`, this.dayKb(d));
      return;
    }
    return this.say("Правки — кнопками под постом: «✏️ Правки обычные» (твой готовый текст) или «🤖 Правки Клоду» (описание, что поменять). Список постов: /list");
  }

  async tick() {
    const now = this.now, today = dayStr(now);
    const at = (day, dd, h) => { const [y, mo, d] = day.split("-").map(Number); return mk(y, mo, d + dd, h, 0, 4); };  // Тбилиси
    // 1) пачка на день — накануне в 22:00 Тбилиси (если посты появились позже — сразу)
    for (const day of [...new Set(this.posts.map(x => x.day))].sort()) {
      const ds = this.s.days[day] || {};
      if (ds.batch_sent || day < today) continue;
      if (now < at(day, -1, BATCH_TB[0])) continue;
      for (const x of this.dayRows(day)) if (!x.st.shown_rev) { x.st.shown_rev = -1; this.touch(x); }
      await this.say(`🌙 <b>Посты на ${dayTitle(day)}</b>\n\n${this.dayList(day)}\n\nНажми на пост — пришлю его целиком с меню.`, this.dayKb(day));
      Object.assign(this.day(day), { batch_sent: true, reminded: [] });
    }
    // 2) новые версии, публикация, пропуски
    for (const x of this.posts) {
      if (this.done(x) || !this.s.days[x.day]?.batch_sent) continue;
      if (x.st.shown_rev > 0 && x.rev > x.st.shown_rev) await this.show(x, `✏️ Новая версия (v${x.rev})`);
      if (this.approved(x) && x.at <= now) { await this.publish(x); continue; }
      const dl = new Date(x.at.getTime() + REMIND_HOURS * H);
      if (!this.approved(x) && now >= dl) {
        x.st.status = "skipped"; this.touch(x);
        await this.say(`⏭ «${this.topic(x)}» не утверждён до ${hm(dl)} МСК — считаю пропущенным.`);
      }
    }
    // 3) напоминания: 23:00 и 00:00 Тбилиси, потом 11:00 Тбилиси в день постов
    for (const day of [...new Set(this.posts.map(x => x.day))].sort()) {
      const ds = this.s.days[day];
      if (!ds?.batch_sent || day < today) continue;
      ds.reminded ||= [];
      for (const [dd, h] of REMIND_TB) {
        const key = `${dd}:${h}`, t = at(day, dd, h);
        if (ds.reminded.includes(key) || now < t) continue;
        this.day(day).reminded.push(key);
        if (now - t > 30 * MIN) continue;   // проспали (сбой) — не шлём устаревшее напоминание
        const wait = this.dayRows(day).filter(x => !this.done(x) && !this.approved(x) && !this.editPending(x));
        if (!wait.length) continue;
        const lines = wait.map(x => `• <b>${hm(x.at)}</b> — «${this.topic(x)}»`).join("\n");
        await this.say(`⏰ <b>Нужно утвердить посты на ${dayTitle(day)}:</b>\n${lines}`, this.dayKb(day, wait));
      }
    }
  }
}

async function session(env, fn, msg) {
  const now = new Date();
  const st = await loadState(env);
  const posts = await loadPosts(env, st.s, now);
  const bot = new Bot(env, st, posts, now);
  await fn(bot);
  await saveState(env, st, bot.dirty, msg);
}

async function secretOf(env) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.TELEGRAM_TOKEN));
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/tg" && req.method === "POST") {
      if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== await secretOf(env)) return new Response("no", { status: 403 });
      const u = await req.json();
      try { await session(env, b => b.update(u), "state: tap"); }
      catch (e) { console.log("update error", e.stack || e.message); }
      return new Response("ok");
    }
    if (url.pathname === "/shot") {
      // скрин рынка Polymarket: мобильный размер, тёмная тема, русский язык
      if (url.searchParams.get("key") !== await secretOf(env)) return new Response("no", { status: 403 });
      const slug = (url.searchParams.get("slug") || "").replace(/[^a-z0-9-]/gi, "");
      if (!slug) return new Response("slug?", { status: 400 });
      let browser;
      try {
        browser = await puppeteer.launch(env.BROWSER);
        const page = await browser.newPage();
        const desktop = url.searchParams.get("mode") === "desktop";
        await page.setViewport(desktop ? { width: 1280, height: 1000, deviceScaleFactor: 1.5 }
                                       : { width: 375, height: 812, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
        await page.setExtraHTTPHeaders({ "Accept-Language": "ru-RU,ru;q=0.9" });
        await page.goto(`https://polymarket.com/ru/event/${slug}`, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForSelector("h1", { timeout: 20000 }).catch(() => {});
        await new Promise(r => setTimeout(r, 6000));
        await page.addStyleTag({ content: "[id*=cookie],[class*=cookie],[class*=Cookie],[id*=intercom],iframe{display:none!important}" }).catch(() => {});
        const png = await page.screenshot({ type: "png" });
        return new Response(png, { headers: { "Content-Type": "image/png" } });
      } catch (e) {
        return new Response("shot error: " + (e.stack || e.message), { status: 500 });
      } finally { if (browser) await browser.close().catch(() => {}); }
    }
    if (url.pathname === "/health") {
      try {
        const st = await loadState(env);
        return Response.json({ ok: true, admin: !!st.s.admin_chat, days: Object.keys(st.s.days), time_msk: hm(new Date()) });
      } catch (e) { return Response.json({ ok: false, error: e.message }, { status: 500 }); }
    }
    return new Response("SP worker");
  },
  async scheduled(ev, env, ctx) {
    await session(env, b => b.tick(), "state: tick");
  },
};

export { Bot, parseTime, tzp, mk, iso, hm, when, dayStr, entitiesToHtml, visibleLen };
