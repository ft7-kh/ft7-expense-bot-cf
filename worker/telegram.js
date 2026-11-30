// worker/telegram.js — drop-in replacement for node-telegram-bot-api on Cloudflare Workers.
// Same methods bot.js uses, but updates arrive by webhook (processUpdate) instead of polling.
// Every API call goes through one queue, so replies keep their order, and idle() waits for all of them.

class TelegramBot {
  constructor(token) {
    this.token = token;
    this.base = (globalThis.process && process.env.TELEGRAM_API_BASE) || "https://api.telegram.org";
    this.textHandlers = [];
    this.handlers = {};
    this.queue = Promise.resolve();
    this.pending = new Set();
    TelegramBot.instance = this;
  }

  onText(regexp, fn) { this.textHandlers.push([regexp, fn]); }
  on(event, fn) { (this.handlers[event] = this.handlers[event] || []).push(fn); }

  _track(value) {
    if (!value || typeof value.then !== "function") return;
    const p = Promise.resolve(value).catch((err) => console.error("handler error:", err && err.message ? err.message : err));
    this.pending.add(p);
    p.finally(() => this.pending.delete(p));
  }

  _emit(event, payload) {
    for (const fn of this.handlers[event] || []) {
      try { this._track(fn(payload)); } catch (err) { console.error(`${event} handler error:`, err); }
    }
  }

  async _call(method, params) {
    const res = await fetch(`${this.base}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
    });
    const body = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
    if (!body.ok) {
      const err = new Error(`ETELEGRAM: ${body.error_code || res.status} ${body.description || ""}`.trim());
      err.response = { body };
      throw err;
    }
    return body.result;
  }

  _api(method, params) {
    const p = this.queue.then(() => this._call(method, params));
    this.queue = p.catch(() => {});
    this._track(p);
    return p;
  }

  sendMessage(chatId, text, opts = {}) { return this._api("sendMessage", { ...opts, chat_id: chatId, text }); }
  editMessageText(text, opts = {}) { return this._api("editMessageText", { ...opts, text }); }
  editMessageReplyMarkup(replyMarkup, opts = {}) { return this._api("editMessageReplyMarkup", { ...opts, reply_markup: replyMarkup }); }
  answerCallbackQuery(id, opts = {}) { return this._api("answerCallbackQuery", { ...opts, callback_query_id: id }); }
  async getFileLink(fileId) {
    const file = await this._api("getFile", { file_id: fileId });
    return `${this.base}/file/bot${this.token}/${file.file_path}`;
  }
  setWebHook(url, opts = {}) { return this._api("setWebhook", { ...opts, url }); }

  /** Dispatch one Telegram update the same way node-telegram-bot-api does. */
  processUpdate(update) {
    const msg = update.message;
    if (msg) {
      this._emit("message", msg);
      if (msg.photo) this._emit("photo", msg);
      if (typeof msg.text === "string") {
        for (const [re, fn] of this.textHandlers) {
          re.lastIndex = 0;
          const match = re.exec(msg.text);
          if (match) {
            try { this._track(fn(msg, match)); } catch (err) { console.error("onText handler error:", err); }
          }
        }
      }
    }
    if (update.callback_query) this._emit("callback_query", update.callback_query);
  }

  /** Resolve once every handler and every queued API call has finished. */
  async idle() {
    while (this.pending.size) {
      await Promise.allSettled([...this.pending]);
      await this.queue;
    }
  }
}

module.exports = TelegramBot;
