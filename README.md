# Sabarimala Virtual-Q Watch (browser version)

A static JavaScript copy of `darshan_watch.py` + `darshan_bot.py`. It runs in a browser tab on a timer:

- Every N minutes (default 5, aligned to the clock like the systemd timer) it fetches the darshan summary through Decodo.
- It sends the status to Telegram: always when a slot is open, otherwise a "no slot" status every 15 min.
- If your watched date is open it sends a green card; for other open dates it sends a navy/gold card.
- After an HTTP 405 it retries in 60 s (one notice per 5 min).
- It deletes old messages: status after 30 min, slot cards after 12 h, 405 notices after 5 min.
- Optional: it answers the "Get fresh update now" Telegram button, plus browser notification + sound.

## Host on GitHub Pages

```bash
cd darshan-web
git init && git add . && git commit -m "Virtual-Q watch"
git branch -M main
git remote add origin https://github.com/<you>/darshan-watch.git
git push -u origin main
```

Then in the repo go to **Settings → Pages → Build and deployment → Deploy from a branch → `main` / root**.
The site appears at `https://<you>.github.io/darshan-watch/`.

## Use

1. Open the page and fill in **Settings** (Decodo token, Telegram bot token and chat ID), then **Save**.
2. Press **Send test message** to check Telegram.
3. Press **Start auto-run**. Keep the tab open. Auto-run resumes when you reload the page.

**Secrets:** tokens live only in this browser's localStorage. Never commit them: a Pages site is public.

**Limits:** it only runs while the tab is open and the computer is awake. Browsers slow down
timers in background tabs, so a check can run up to about a minute late. Turn on "Keep the screen awake" or keep the
tab visible. Don't run it at the same time as the systemd `darshan-watch.timer`, or you will get duplicate messages.
Turn on the Telegram button option only after stopping `darshan-bot.service`.

## Run 24/7 with GitHub Actions

`.github/workflows/darshan-watch.yml` runs `runner/watch.js` on GitHub's servers, with no browser needed.
Each run loops for about 5 h 40 min and checks every 5 minutes. An hourly schedule queues the next run, so the
next one starts as soon as the current one ends. Sent-message IDs (used to delete old messages) are kept
in the Actions cache between runs.

Setup, under **repo Settings → Secrets and variables → Actions**:

| Kind | Name | Value |
|---|---|---|
| Secret | `DECODO_API_TOKEN` | Decodo token |
| Secret | `TELEGRAM_BOT_TOKEN` | Bot token |
| Secret | `TELEGRAM_CHAT_ID` | Chat ID |
| Variable (optional) | `DARSHAN_SPECIAL_DATE` | e.g. `2026-12-11` |
| Variable (optional) | `INTERVAL_MIN` / `HEARTBEAT_MIN` | default `5` / `15` |
| Variable (optional) | `LISTEN_BUTTON` | `1` to answer "Get fresh update now" (stop `darshan-bot.service` first) |

Then go to **Actions → Darshan watch → Run workflow** to start it right away. To stop it, disable the workflow there.

While Actions is running, don't also use auto-run in the web page or the systemd timer, or every message arrives
twice. The web page still works for a manual **Check now**.

Notes: GitHub pauses scheduled workflows in a public repo after 60 days with no commits. Running a non-CI
bot on Actions may go against GitHub's Actions terms, so GitHub could disable it.

Run the same watcher locally: `DECODO_API_TOKEN=… TELEGRAM_BOT_TOKEN=… TELEGRAM_CHAT_ID=… node runner/watch.js`
(one check), or add `RUN_MINUTES=60` to loop.

## Tests

```bash
node --test tests/
```
