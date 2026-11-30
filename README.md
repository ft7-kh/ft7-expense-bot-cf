# FT7 Expense Bot

Telegram expense/income tracker with OCR, full settlement, partial settlement, history, undo and reports.

## Features

- 📝 Type an expense: `5.50 lunch`, `20000 riel taxi`, `$5.50 lunch`
- 📸 Send a slip/invoice photo — OCR detects the amount and currency
- 🧾 **Chat log** — every saved entry shows one clean message: amount, note, category, person, time, ID and the updated outstanding balance
- 🗑 **Delete button** — tap under any saved entry to remove it (blocked once settled/paid)
- 📒 **Statement** — `/log` or the 📒 button: every amount owed (🔴) and every repayment (✅ full / 🌓 partial) in date order with the running balance; `/log 40` for more lines
- 🧾 **Settle receipts** — after Settle / Partial Settle, shows which entries were paid back and what is left on each
- 💰 **Sum** — dashboard for Expenses, Income, Net, people and recent unsettled items
- 🌓 **Partial Settle** — click the button and type the amount directly; oldest expenses are paid first
- ↩️ **Undo** — undo the latest partial settlement
- ✅ **Settle** — settle all current transactions
- 📜 **History** — full and partial settlement details
- 📋 `/details ID` — inspect original, paid and remaining amount for an expense
- 📅 `/today` — today's report
- 📆 `/month` — current month report; `/month 2026-09` for a specific month
- 💰 KHQR bank notifications are recorded as income
- 🏷 Basic expense categories are inferred from notes

## Partial settlement

Click **🌓 Partial Settle** and type the amount immediately.

If only one currency is outstanding:

```text
70
```

If both currencies are outstanding:

```text
70 USD
100000 KHR
```

The payment is allocated oldest-first. Expense records preserve `originalAmount`, `paidAmount` and `remainingAmount`.

## Amounts without a currency

`20000 taxi` → ៛20,000 (1000 or more = KHR). `12 coffee` → $12 (under 1000 = USD). Add `$`, `usd`, `riel`, `khr`, `៛` or `r` to be explicit.

## Tests

```bash
npm test             # 133 bot scenarios + Workers AI OCR adapter
npm run test:worker  # runs the real Worker locally (workerd + local D1) against a fake Telegram API
```

## Hosting: Cloudflare Workers (free)

The bot runs on Cloudflare Workers in **webhook mode**: Telegram calls the Worker only when someone sends
a message, so there is no server running all day. Data lives in **D1** (Cloudflare's free SQLite).
Slip photos are read with **Workers AI** (Llama 3.2 Vision) instead of Tesseract.

The same `bot.js`, `db.js` and `ocr.js` run in both places; `wrangler.toml` swaps in Worker versions of
`node-telegram-bot-api` (`worker/telegram.js`) and `tesseract.js` (`worker/tesseract-ai.js`).

Free-plan limits that matter: 100,000 requests/day, 10 ms CPU per request, D1 5 GB, Workers AI
10,000 neurons/day (roughly a few hundred slip photos).

### First deploy

```bash
npm install
npx wrangler login
npx wrangler d1 create ft7-expense          # copy the database_id into wrangler.toml
npx wrangler secret put TELEGRAM_BOT_TOKEN  # from @BotFather
npx wrangler secret put WEBHOOK_SECRET      # any long random string: letters, numbers, _ and -
npx wrangler deploy                         # prints https://ft7-expense-bot.<you>.workers.dev
```

Then open once in a browser: `https://ft7-expense-bot.<you>.workers.dev/setup?key=<WEBHOOK_SECRET>`
— this points Telegram at the Worker.

### Move data from Railway

```bash
railway ssh -s ft7-expense-bot -- cat /app/data/store.json > store.json
node -e "const d=JSON.parse(require('fs').readFileSync('store.json'));console.log(d.expenses.length,'entries')"
curl -X POST "https://ft7-expense-bot.<you>.workers.dev/import?key=<WEBHOOK_SECRET>" --data-binary @store.json
```

### Backup any time

`https://ft7-expense-bot.<you>.workers.dev/export?key=<WEBHOOK_SECRET>` downloads `store.json`.

### Auto-deploy from GitHub (no Node.js needed)

Cloudflare dashboard → Workers & Pages → Create → Import a repository → pick this repo.
Deploy command: `npx wrangler deploy`. Every push to `main` deploys.
Set secrets in the Worker's Settings → Variables and Secrets.

## Run locally with Node (optional)

```bash
npm install
cp .env.example .env
npm start
```

In Node mode the bot uses polling and stores data in `data/store.json`. Don't run it with the same token
while the Cloudflare webhook is active.
