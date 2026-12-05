# sp-telegram-poster

Автопостинг в @smartposition_media через бота @sp_posting_bot. Работает на Cloudflare Worker (кнопки мгновенно, проверка раз в минуту) — Mac не нужен. `poster.py` — запасная версия на GitHub Actions (выключена).

- `queue/<дата>/<N>/post.json` — посты (пишет Claude)
- `state.json` — утверждения, время, правки (пишет бот)
- `tools/card.py` — картинки в стиле канала
- Токен — только в Settings → Secrets → `TELEGRAM_TOKEN`
