// worker/index.js — Cloudflare Worker entry for FT7 Expense Bot (webhook mode, data in D1).
//
// Routes
//   GET  /                         health check
//   POST /webhook                  Telegram updates (checked with WEBHOOK_SECRET)
//   GET  /setup?key=SECRET         point the bot's webhook at this Worker
//   GET  /export?key=SECRET        download all data as store.json (backup)
//   POST /import?key=SECRET        load a store.json (refuses to overwrite data unless &force=1)

import TelegramBot from "./telegram.js";
import store from "./d1-store.js";
import db from "../db.js";

let botLoaded = false;

function applyEnv(env) {
  globalThis.process = globalThis.process || { env: {} };
  process.env = process.env || {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") process.env[k] = v;
  globalThis.__FT7_AI = env.AI;
}

function loadBot() {
  if (!botLoaded) {
    require("../bot.js"); // registers all handlers on TelegramBot.instance
    botLoaded = true;
  }
  return TelegramBot.instance;
}

function authorized(url, env) {
  return Boolean(env.WEBHOOK_SECRET) && url.searchParams.get("key") === env.WEBHOOK_SECRET;
}

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj, null, 2), { status, headers: { "content-type": "application/json", ...headers } });

async function handleUpdate(update, env) {
  const raw = await store.loadRaw(env.DB);
  const data = store.parse(raw);
  data.meta = data.meta || {};

  // Telegram re-sends an update if it thinks we missed it: never log the same message twice.
  if (typeof update.update_id === "number" && update.update_id <= (data.meta.lastUpdateId || 0)) return;

  const backend = store.memoryBackend(data);
  db.setBackend(backend);
  const bot = loadBot();
  try {
    bot.processUpdate(update);
    await bot.idle();
  } finally {
    const next = backend.data;
    next.meta = next.meta || {};
    if (typeof update.update_id === "number") next.meta.lastUpdateId = update.update_id;
    const out = JSON.stringify(next);
    if (out !== raw) await store.saveRaw(env.DB, out);
  }
}

export default {
  async fetch(request, env) {
    applyEnv(env);
    const url = new URL(request.url);

    if (!env.TELEGRAM_BOT_TOKEN || !env.WEBHOOK_SECRET) {
      return new Response("Missing TELEGRAM_BOT_TOKEN or WEBHOOK_SECRET secret.", { status: 500 });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      if (request.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
        return new Response("unauthorized", { status: 401 });
      }
      const update = await request.json().catch(() => null);
      if (update) {
        try {
          await handleUpdate(update, env);
        } catch (err) {
          console.error("update failed:", err && err.stack ? err.stack : err);
        }
      }
      return new Response("ok"); // always 200 so Telegram does not retry forever
    }

    if (url.pathname === "/setup") {
      if (!authorized(url, env)) return new Response("unauthorized", { status: 401 });
      const bot = loadBot();
      const result = await bot.setWebHook(`${url.origin}/webhook`, {
        secret_token: env.WEBHOOK_SECRET,
        max_connections: 1, // one update at a time, so two quick taps can't overwrite each other
        allowed_updates: ["message", "callback_query"],
      });
      return json({ ok: true, webhook: `${url.origin}/webhook`, telegram: result });
    }

    if (url.pathname === "/export") {
      if (!authorized(url, env)) return new Response("unauthorized", { status: 401 });
      const data = store.parse(await store.loadRaw(env.DB));
      return json(data, 200, { "content-disposition": 'attachment; filename="store.json"' });
    }

    if (url.pathname === "/import" && request.method === "POST") {
      if (!authorized(url, env)) return new Response("unauthorized", { status: 401 });
      let incoming;
      try {
        incoming = JSON.parse(await request.text());
      } catch {
        return json({ ok: false, error: "Body is not valid JSON" }, 400);
      }
      if (!incoming || !Array.isArray(incoming.expenses)) {
        return json({ ok: false, error: "Expected a store.json with an expenses array" }, 400);
      }
      const existing = store.parse(await store.loadRaw(env.DB));
      if ((existing.expenses || []).length && url.searchParams.get("force") !== "1") {
        return json({ ok: false, error: `D1 already has ${existing.expenses.length} entries. Add &force=1 to replace them.` }, 409);
      }
      incoming.settlements = Array.isArray(incoming.settlements) ? incoming.settlements : [];
      incoming.meta = existing.meta || incoming.meta || {};
      await store.saveRaw(env.DB, JSON.stringify(incoming));
      return json({ ok: true, expenses: incoming.expenses.length, settlements: incoming.settlements.length });
    }

    if (url.pathname === "/") return new Response("FT7 Expense Bot is running (Cloudflare Workers).");
    return new Response("not found", { status: 404 });
  },
};
