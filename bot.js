// bot.js — FT7 Expense Bot
// Expense/income logging, OCR, full settlement, partial settlement and reports.

require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const db = require("./db");
const { extractText, guessAmount, parseTextExpense, parseBankNotification } = require("./ocr");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
// Untagged amounts: >= 1000 → KHR, below → USD (e.g. "20000 taxi" = ៛20,000, "12 coffee" = $12).
// Set FORCE_DEFAULT_CURRENCY=USD or KHR in .env only if you want every untagged amount in one currency.
const FORCED = (process.env.FORCE_DEFAULT_CURRENCY || "").toUpperCase();
const DEFAULT_CURRENCY = FORCED === "KHR" || FORCED === "USD" ? FORCED : null;
const REPORT_TIMEZONE = process.env.REPORT_TIMEZONE || "Asia/Phnom_Penh";
const ALLOWED_USER_IDS = (process.env.ALLOWED_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);

if (!TOKEN) {
  console.error("❌ Missing TELEGRAM_BOT_TOKEN in .env");
  process.exit(1);
}

const bot = new TelegramBot(TOKEN, { polling: true });
const http = require("http");
const PORT = process.env.PORT || 3000;

http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("FT7 Expense Bot is running.");
}).listen(PORT, () => console.log(`🌐 Health-check server listening on port ${PORT}`));

const pendingOcr = db.stateBucket("pendingOcr");
const pendingPartialSettle = db.stateBucket("pendingPartialSettle");

function makeToken() {
  return Math.random().toString(36).slice(2, 10);
}

function stateKey(chatId, userId) {
  return `${chatId}:${userId}`;
}

function isAllowed(msg) {
  return ALLOWED_USER_IDS.length === 0 || ALLOWED_USER_IDS.includes(String(msg.from.id));
}

function userLabel(msg) {
  return msg.from.first_name || msg.from.username || "someone";
}

function fmt(amount, currency) {
  if (currency === "KHR") {
    return `៛${Math.round(Number(amount) || 0).toLocaleString("en-US")}`;
  }

  return `$${(Number(amount) || 0).toFixed(2)}`;
}

function fmtTotals(totals) {
  const parts = [];

  if ((totals.USD || 0) !== 0) {
    parts.push(fmt(totals.USD, "USD"));
  }

  if ((totals.KHR || 0) !== 0) {
    parts.push(fmt(totals.KHR, "KHR"));
  }

  return parts.length ? parts.join("  +  ") : "$0.00  +  ៛0";
}

function fmtBoth(totals) {
  return `USD: ${fmt(totals.USD, "USD")}\nKHR: ${fmt(totals.KHR, "KHR")}`;
}

function fmtByPerson(byPerson) {
  if (!byPerson || !byPerson.length) {
    return "";
  }

  return byPerson
    .map((p) => `• 👤 ${p.userName}: ${fmtTotals(p.totals)} (${p.count})`)
    .join("\n");
}

function fmtDate(iso) {
  return new Date(iso).toLocaleString("en-GB", {
    timeZone: REPORT_TIMEZONE
  });
}

function localParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORT_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);

  const obj = Object.fromEntries(
    parts.map((p) => [p.type, p.value])
  );

  return {
    date: `${obj.year}-${obj.month}-${obj.day}`,
    month: `${obj.year}-${obj.month}`
  };
}

function inferCategory(note = "") {
  const s = note.toLowerCase();

  const groups = [
    ["Food", /food|lunch|dinner|breakfast|coffee|restaurant|meal|eat|drink|grocer/],
    ["Transport", /taxi|grab|passapp|fuel|gas|petrol|parking|transport|delivery/],
    ["Shopping", /shop|shopping|buy|purchase|market|supermarket/],
    ["Bills", /bill|electric|water|internet|phone|mobile|utility/],
    ["Business", /business|office|supplier|stock|inventory|work/],
    ["Health", /hospital|clinic|doctor|medicine|pharmacy|health/],
    ["Travel", /hotel|flight|travel|ticket|trip/]
  ];

  const found = groups.find(([, re]) => re.test(s));

  return found ? found[0] : "Other";
}


// ============================================================
// CHAT LOG FORMATTING
// ============================================================

const CATEGORY_EMOJI = {
  Food: "🍜",
  Transport: "🚕",
  Shopping: "🛍",
  Bills: "🧾",
  Business: "💼",
  Health: "💊",
  Travel: "✈️",
  Income: "💰",
  Other: "📌"
};

function catEmoji(category) {
  return CATEGORY_EMOJI[category] || CATEGORY_EMOJI.Other;
}

// Escape user text for Telegram HTML mode (notes with _ or * broke Markdown).
function esc(s = "") {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString("en-GB", {
    timeZone: REPORT_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit"
  });
}

function shortId(id) {
  return String(id).slice(-6);
}

// Outstanding block shown under every saved entry (replaces the 2nd report message).
function outstandingBlock(chatId) {
  const totals = { USD: 0, KHR: 0 };
  let count = 0;
  for (const e of db.getUnsettled(chatId)) {
    if (e.isIncome) continue;
    totals[e.currency] += Number(e.remainingAmount ?? e.amount) || 0;
    count += 1;
  }
  if (count === 0) return "📊 <b>Outstanding:</b> ✅ All settled";
  const lines = [];
  if (totals.USD > 1e-9) lines.push(`💵 USD  <b>${fmt(totals.USD, "USD")}</b>`);
  if (totals.KHR > 1e-9) lines.push(`៛ KHR  <b>${fmt(totals.KHR, "KHR")}</b>`);
  return `📊 <b>Outstanding</b> (${count})\n` + lines.join("\n");
}

// One receipt-style message per saved entry.
function entryMessage(record) {
  const title = record.isIncome ? "💰 <b>INCOME SAVED</b>" : "✅ <b>EXPENSE SAVED</b>";
  const sourceIcon = record.source === "photo" ? " 📸" : record.source === "bank" ? " 🏦" : "";
  return (
    `${title}${sourceIcon}\n\n` +
    `<b>${record.isIncome ? "+" : "−"}${fmt(record.amount, record.currency)}</b>` +
    (record.note ? `  ${esc(record.note)}` : "") +
    `\n${catEmoji(record.category)} ${esc(record.category || "Other")}` +
    `  ·  🕐 ${fmtTime(record.createdAt)}` +
    `  ·  <code>#${shortId(record.id)}</code>\n` +
    `━━━━━━━━━━━━━━\n` +
    outstandingBlock(record.chatId)
  );
}

function entryKeyboard(record) {
  return {
    inline_keyboard: [
      [{ text: "🗑 Delete", callback_data: `del:${record.id}` }, ...inlineMenu.inline_keyboard[0]],
      ...inlineMenu.inline_keyboard.slice(1)
    ]
  };
}

function fmtDay(iso) {
  return new Date(iso).toLocaleDateString("en-GB", {
    timeZone: REPORT_TIMEZONE,
    day: "2-digit",
    month: "short"
  });
}

function fmtBalance(b) {
  const parts = [];
  if (Math.abs(b.USD || 0) > 1e-9) parts.push(fmt(b.USD, "USD"));
  if (Math.abs(b.KHR || 0) > 1e-9) parts.push(fmt(b.KHR, "KHR"));
  return parts.length ? parts.join(" · ") : "0 ✅";
}

// 📒 Statement: money owed (+) and repayments (−) with running balance.
// /log      → latest 15 lines
// /log 40   → latest 40 lines
function sendLog(chatId, limit = 15) {
  const { events, totals } = db.getLedger(chatId);

  if (events.length === 0) {
    bot.sendMessage(chatId, "📒 <b>STATEMENT</b>\n\nNo records yet.", {
      parse_mode: "HTML",
      reply_markup: inlineMenu
    });
    return;
  }

  const sections = [];
  let truncated = false;

  for (const [cur, label] of [["USD", "💵 <b>USD</b>"], ["KHR", "៛ <b>KHR</b>"]]) {
    const all = events.filter((ev) => ev.currency === cur);
    if (!all.length) continue;

    const shown = all.slice(-limit);
    if (shown.length < all.length) truncated = true;

    let lastDay = "";
    const lines = [];
    for (const ev of shown) {
      const day = fmtDay(ev.at);
      if (day !== lastDay) {
        lines.push(`📅 <b>${day}</b>`);
        lastDay = day;
      }
      const time = `<code>${fmtTime(ev.at)}</code>`;
      const bal = `<i>bal ${fmt(ev.balance[cur], cur)}</i>`;
      if (ev.type === "owed") {
        lines.push(
          `${time} 🔴 <b>+${fmt(ev.amount, cur)}</b>` +
            (ev.note ? ` ${esc(ev.note)}` : "") +
            `  → ${bal}`
        );
      } else {
        const icon = ev.type === "full" ? "✅" : "🌓";
        lines.push(`${time} ${icon} Paid back <b>−${fmt(ev.amount, cur)}</b>  → ${bal}`);
      }
    }

    const owed = totals.owed[cur] || 0;
    const repaid = totals.repaid[cur] || 0;
    const left = all[all.length - 1].balance[cur];

    sections.push(
      `${label}\n` +
        (shown.length < all.length ? `<i>… ${all.length - shown.length} older lines</i>\n` : "") +
        `${lines.join("\n")}\n` +
        `<i>Owed ${fmt(owed, cur)} · Paid back ${fmt(repaid, cur)}</i>\n` +
        (Math.abs(left) < 1e-9 ? `✅ <b>${cur} fully paid back</b>` : `📌 <b>Still owed: ${fmt(left, cur)}</b>`)
    );
  }

  let text = `📒 <b>STATEMENT</b>\n\n` + sections.join("\n\n━━━━━━━━━━━━━━\n\n");
  if (truncated) text += `\n\n<i>/log ${Math.min(limit * 2, 60)} for more lines</i>`;
  if (text.length > 4000) text = text.slice(0, 3990) + "…";

  bot.sendMessage(chatId, text, { parse_mode: "HTML", reply_markup: inlineMenu });
}

// Receipt after a full or partial settlement: which entries were paid back.
function settleReceipt(title, allocations, currencyOf, chatId) {
  const lines = (allocations || []).map((a) => {
    const cur = currencyOf(a);
    const tag = a.fullySettled ? "✅" : `🟡 left ${fmt(a.remaining, cur)}`;
    return `• ${fmt(a.applied, cur)} ${esc(a.note || "entry")}  ${tag}`;
  });
  return (
    `${title}\n\n` +
    (lines.length ? `<b>Applied to:</b>\n${lines.join("\n")}\n` : "") +
    `━━━━━━━━━━━━━━\n` +
    outstandingBlock(chatId)
  );
}


// ============================================================
// MAIN MENU
// ============================================================

const inlineMenu = {
  inline_keyboard: [
    [
      {
        text: "📊 Report",
        callback_data: "action_report"
      },
      {
        text: "📒 Statement",
        callback_data: "action_log"
      }
    ],
    [
      {
        text: "🌓 Partial Settle",
        callback_data: "action_partial_settle"
      },
      {
        text: "✅ Settle",
        callback_data: "action_settle"
      }
    ]
  ]
};

const cancelKeyboard = (callback) => ({
  inline_keyboard: [
    [
      {
        text: "❌ Cancel",
        callback_data: callback
      }
    ]
  ]
});


// ============================================================
// START
// ============================================================

bot.onText(/\/start/, (msg) => {
  if (!isAllowed(msg)) return;

  bot.sendMessage(
    msg.chat.id,

    "👋 *FT7 Expense Bot*\n\n" +

    "• Send a slip/invoice photo for OCR.\n" +

    "• Type an expense: `5.50 lunch`, `20000 riel taxi`, `$5.50 lunch`.\n" +

    "• Paste a KHQR notification to record income.\n\n" +

    "• 📊 *Report* — show the current remaining/outstanding expenses.\n" +

    "• 📒 *Statement* — every amount owed and paid back, with running balance (`/log 40` for more lines).\n" +

    "• 🗑 *Delete* — tap under any saved entry to remove it.\n" +

    "• 🌓 *Partial Settle* — type the amount directly; oldest expenses are paid first.\n" +

    "• ✅ *Settle* — settle everything.\n\n" +

    "• `/undo` — undo the latest partial settlement.\n" +

    "• `/details ID` — view one expense.",

    {
      parse_mode: "Markdown",
      reply_markup: inlineMenu
    }
  );
});


// ============================================================
// CURRENT REPORT
// ============================================================

function sendReportCurrent(chatId) {
  const outstanding = db
    .getUnsettled(chatId)
    .filter((e) => !e.isIncome);

  const totals = {
    USD: 0,
    KHR: 0
  };

  for (const e of outstanding) {
    totals[e.currency] += Number(
      e.remainingAmount ?? e.amount
    ) || 0;
  }

  const usd = fmt(totals.USD, "USD");
  const khr = fmt(totals.KHR, "KHR");

  if (outstanding.length === 0) {
    bot.sendMessage(
      chatId,

      `*📊 CURRENT REPORT*\n\n` +

      `💵 USD  *${usd}*\n` +

      `៛ KHR  *${khr}*\n\n` +

      `✅ *All settled*`,

      {
        parse_mode: "Markdown",
        reply_markup: inlineMenu
      }
    );

    return;
  }

  bot.sendMessage(
    chatId,

    `*📊 CURRENT REPORT*\n\n` +

    `💵 USD  *${usd}*\n` +

    `៛ KHR  *${khr}*`,

    {
      parse_mode: "Markdown",
      reply_markup: inlineMenu
    }
  );
}


// New command
bot.onText(/\/report/, (msg) => {
  if (isAllowed(msg)) {
    sendReportCurrent(msg.chat.id);
  }
});


// /log    → statement, latest 15 lines
// /log 40 → latest 40 lines
bot.onText(/^\/log(?:@\w+)?(?:\s+(\d+))?\s*$/, (msg, match) => {
  if (isAllowed(msg)) {
    sendLog(msg.chat.id, Math.min(Math.max(Number(match?.[1]) || 15, 1), 60));
  }
});


// Keep /sum working as an old/backward-compatible command
bot.onText(/\/sum/, (msg) => {
  if (isAllowed(msg)) {
    sendReportCurrent(msg.chat.id);
  }
});


// ============================================================
// FULL SETTLE
// ============================================================

function sendSettlePrompt(chatId) {
  const summary = db.getSummary(chatId);

  if (summary.count === 0) {
    bot.sendMessage(
      chatId,
      "Nothing to settle. Current net: " + fmtTotals(summary.net),
      {
        reply_markup: inlineMenu
      }
    );

    return;
  }

  const text =
    `*Settle everything now?*\n\n` +

    `Expenses: ${fmtTotals(summary.expenses)}\n` +

    `Income: ${fmtTotals(summary.income)}\n` +

    `Net: ${fmtTotals(summary.net)}\n\n` +

    `This marks all current transactions as settled.`;

  bot.sendMessage(
    chatId,
    text,
    {
      parse_mode: "Markdown",

      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "✅ Yes, settle",
              callback_data: "settle_confirm"
            },
            {
              text: "❌ Cancel",
              callback_data: "settle_cancel"
            }
          ]
        ]
      }
    }
  );
}

bot.onText(/\/settle/, (msg) => {
  if (isAllowed(msg)) {
    sendSettlePrompt(msg.chat.id);
  }
});


// ============================================================
// PARTIAL SETTLE
// ============================================================

function sendPartialSettlePrompt(chatId, userId) {
  const summary = db.getSummary(chatId);

  const currencies = [];

  if (summary.expenses.USD > 0) {
    currencies.push("USD");
  }

  if (summary.expenses.KHR > 0) {
    currencies.push("KHR");
  }

  if (!currencies.length) {
    bot.sendMessage(
      chatId,

      "Nothing available for partial settlement.\n\n" +

      "Outstanding expenses: $0.00  +  ៛0",

      {
        reply_markup: inlineMenu
      }
    );

    return;
  }

  const key = stateKey(chatId, userId);

  pendingPartialSettle[key] = {
    currency: currencies.length === 1
      ? currencies[0]
      : null
  };

  const instruction =
    currencies.length === 1

      ? `Type the amount directly, e.g. *${currencies[0] === "USD" ? "70" : "100000"}*.`

      : `Type amount + currency, e.g. *70 USD* or *100000 KHR*.`;

  bot.sendMessage(
    chatId,

    `🌓 *Partial Settle*\n\n` +

    `${instruction}\n\n` +

    `Available expenses: *${currencies
      .map((c) => fmt(summary.expenses[c], c))
      .join(" + ")}*\n\n` +

    `_Oldest expenses will be settled first._`,

    {
      parse_mode: "Markdown",
      reply_markup: cancelKeyboard("partial_cancel")
    }
  );
}


function processPartialSettleInput(msg) {
  const chatId = msg.chat.id;
  const key = stateKey(chatId, msg.from.id);
  const pending = pendingPartialSettle[key];

  if (!pending) {
    return false;
  }

  const input = msg.text.trim();

  const match = input.match(
    /^(?:[$៛])?\s*(\d[\d,]*\.?\d{0,2})\s*(usd|us\$|\$|riel|khr|៛|r)?$/i
  );

  if (!match) {
    // Not an amount (e.g. "10 coffee") → close the prompt and log it as a normal entry.
    delete pendingPartialSettle[key];
    return false;
  }

  const amount = Number(
    match[1].replace(/,/g, "")
  );

  let currency = pending.currency;

  const marker = (match[2] || "").toLowerCase();

  if (["usd", "us$", "$"].includes(marker)) {
    currency = "USD";
  }

  if (["riel", "khr", "៛", "r"].includes(marker)) {
    currency = "KHR";
  }

  if (!currency) {
    bot.sendMessage(
      chatId,

      "Please include the currency: *70 USD* or *100000 KHR*.",

      {
        parse_mode: "Markdown",
        reply_markup: cancelKeyboard("partial_cancel")
      }
    );

    return true;
  }

  const summary = db.getSummary(chatId);
  const available = summary.expenses[currency] || 0;

  if (!Number.isFinite(amount) || amount <= 0) {
    bot.sendMessage(
      chatId,
      "Please enter a valid positive amount.",
      {
        reply_markup: cancelKeyboard("partial_cancel")
      }
    );

    return true;
  }

  if (amount > available + 1e-9) {
    bot.sendMessage(
      chatId,

      `Amount exceeds outstanding ${currency} expenses: *${fmt(
        available,
        currency
      )}*`,

      {
        parse_mode: "Markdown",
        reply_markup: cancelKeyboard("partial_cancel")
      }
    );

    return true;
  }

  const result = db.partialSettle(
    chatId,
    amount,
    currency
  );

  delete pendingPartialSettle[key];

  if (!result || result.error) {
    bot.sendMessage(
      chatId,

      "Unable to apply the partial settlement. Please check the current balance and try again.",

      {
        reply_markup: inlineMenu
      }
    );

    return true;
  }

  bot.sendMessage(
    chatId,
    settleReceipt(
      `🌓 <b>PAID BACK (PARTIAL)</b>  <b>−${fmt(amount, currency)}</b>`,
      result.affected,
      (a) => a.currency || currency,
      chatId
    ),
    { parse_mode: "HTML", reply_markup: inlineMenu }
  );

  return true;
}


bot.onText(/\/partialsettle/, (msg) => {
  if (isAllowed(msg)) {
    sendPartialSettlePrompt(
      msg.chat.id,
      msg.from.id
    );
  }
});


// ============================================================
// MONTH REPORT
// ============================================================

function sendReport(chatId, period, title) {
  const r = db.getReport(
    chatId,
    period,
    REPORT_TIMEZONE
  );

  if (!r.transactions) {
    bot.sendMessage(
      chatId,

      `*${title}*\n\nNo transactions recorded.`,

      {
        parse_mode: "Markdown",
        reply_markup: inlineMenu
      }
    );

    return;
  }

  const categoryLines =
    (r.byCategory || [])
      .slice(0, 8)
      .map(
        (c) =>
          `• ${c.category}: ${fmtTotals(c.totals)} (${c.count})`
      )
      .join("\n");

  const personLines =
    (r.byPerson || [])
      .slice(0, 8)
      .map(
        (p) =>
          `• ${p.userName}: ${fmtTotals(p.totals)} (${p.count})`
      )
      .join("\n");

  bot.sendMessage(
    chatId,

    `*${title}*\n\n` +

    `*Expenses*\n${fmtBoth(r.expenses)}\n\n` +

    `*Income*\n${fmtBoth(r.income)}\n\n` +

    `*Net*\n${fmtBoth(r.net)}\n\n` +

    `Transactions: *${r.transactions}*` +

    (categoryLines
      ? `\n\n*🏷 Top categories*\n${categoryLines}`
      : ""),

    {
      parse_mode: "Markdown",
      reply_markup: inlineMenu
    }
  );
}


bot.onText(/^\/today(?:@\w+)?\s*$/, (msg) => {
  if (!isAllowed(msg)) return;
  const day = localParts().date;
  sendReport(msg.chat.id, day, `📅 Today — ${day}`);
});


bot.onText(
  /\/month(?:\s+(\d{4}-\d{2}))?/,
  (msg, match) => {
    if (!isAllowed(msg)) return;

    const p = localParts();

    const month =
      match?.[1] || p.month;

    sendReport(
      msg.chat.id,
      month,
      `📆 Month — ${month}`
    );
  }
);


// ============================================================
// EXPENSE DETAILS
// ============================================================

bot.onText(
  /\/details(?:\s+(.+))?/,
  (msg, match) => {
    if (!isAllowed(msg)) return;

    const id =
      (match?.[1] || "").trim();

    if (!id) {
      bot.sendMessage(
        msg.chat.id,

        "Usage: `/details ID`\nExample: `/details 12ab34`",

        {
          parse_mode: "Markdown",
          reply_markup: inlineMenu
        }
      );

      return;
    }

    const e =
      db.getExpense(
        msg.chat.id,
        id
      );

    if (!e) {
      bot.sendMessage(
        msg.chat.id,

        "Expense not found. Use *📊 Report* to see the current balance.",

        {
          parse_mode: "Markdown",
          reply_markup: inlineMenu
        }
      );

      return;
    }

    const status =
      e.isIncome

        ? "💰 Income"

        : (
            e.settled
              ? "✅ Settled"
              : (
                  e.paidAmount > 0
                    ? "🟡 Partially paid"
                    : "🔴 Unsettled"
                )
          );

    const original =
      Number(
        e.originalAmount ?? e.amount
      ) || 0;

    const paid =
      Number(e.paidAmount) || 0;

    const remaining =
      Number(
        e.remainingAmount ?? e.amount
      );

    bot.sendMessage(
      msg.chat.id,

      `*📋 Expense Details*\n\n` +

      `ID: \\#${String(e.id).slice(-6)}\n` +

      `Type: ${status}\n` +

      `Amount: *${fmt(original, e.currency)}*\n` +

      `Paid: *${fmt(paid, e.currency)}*\n` +

      `Remaining: *${fmt(remaining, e.currency)}*\n` +

      `Category: ${e.category || "Other"}\n` +

      `Note: ${e.note || "—"}\n` +

      `Source: ${e.source || "unknown"}\n` +

      `Created: ${fmtDate(e.createdAt)}` +

      (
        e.settledAt
          ? `\nSettled: ${fmtDate(e.settledAt)}`
          : ""
      ),

      {
        parse_mode: "Markdown",
        reply_markup: inlineMenu
      }
    );
  }
);


// ============================================================
// UNDO LATEST PARTIAL SETTLEMENT
// ============================================================

function undoPartial(chatId) {
  const result =
    db.undoLastPartialSettle(chatId);

  if (!result || result.error) {
    bot.sendMessage(
      chatId,

      "There is no latest partial settlement available to undo.",

      {
        reply_markup: inlineMenu
      }
    );

    return;
  }

  const s = result.settlement;

  const restored =
    (s.allocations || [])
      .map(
        (a) =>
          `• ${fmt(a.applied, s.currency)} — ${a.note || "expense"}`
      )
      .join("\n");

  bot.sendMessage(
    chatId,

    `↩️ *Partial settlement undone*\n\n` +

    `Restored: *${fmt(s.amount, s.currency)}*\n\n` +

    `*Restored allocations:*\n${restored}\n\n` +

    `Current expenses: *${fmtTotals(
      db.getSummary(chatId).expenses
    )}*`,

    {
      parse_mode: "Markdown",
      reply_markup: inlineMenu
    }
  );
}

bot.onText(/\/undo/, (msg) => {
  if (isAllowed(msg)) {
    undoPartial(msg.chat.id);
  }
});


// ============================================================
// DELETE LAST ENTRY
// ============================================================

bot.onText(/\/delete/, (msg) => {
  if (!isAllowed(msg)) return;

  const removed =
    db.deleteLast(
      msg.chat.id,
      msg.from.id
    );

  if (!removed) {
    bot.sendMessage(
      msg.chat.id,
      "Nothing to delete.",
      {
        reply_markup: inlineMenu
      }
    );

    return;
  }

  bot.sendMessage(
    msg.chat.id,

    `${removed.isIncome ? "💰" : "🗑"} Deleted ${fmt(
      removed.remainingAmount ?? removed.amount,
      removed.currency
    )}${removed.note ? " — " + removed.note : ""}\n` +

    `Net: ${fmtTotals(
      db.getSummary(msg.chat.id).net
    )}`,

    {
      reply_markup: inlineMenu
    }
  );
});


// ============================================================
// INLINE CALLBACKS
// ============================================================

bot.on("callback_query", async (query) => {
  const chatId =
    query.message.chat.id;

  const userId =
    query.from.id;

  const data =
    query.data;

  if (
    !ALLOWED_USER_IDS.length ||
    ALLOWED_USER_IDS.includes(String(userId))
  ) {
    try {

      // ------------------------------
      // Report
      // ------------------------------

      // ------------------------------
      // Statement
      // ------------------------------

      if (data === "action_log") {
        await bot.answerCallbackQuery(query.id);
        sendLog(chatId);
        return;
      }


      // ------------------------------
      // Delete one entry (🗑 button)
      // ------------------------------

      if (data.startsWith("del:")) {
        const id = data.slice(4);
        const result = db.deleteById(chatId, id);

        if (result.error === "ALREADY_SETTLED") {
          await bot.answerCallbackQuery(query.id, {
            text: "Already settled/paid — can't delete.",
            show_alert: true
          });
          return;
        }

        if (result.error) {
          await bot.answerCallbackQuery(query.id, { text: "Already deleted." });
          bot.editMessageReplyMarkup(inlineMenu, {
            chat_id: chatId,
            message_id: query.message.message_id
          }).catch(() => {});
          return;
        }

        const r = result.removed;
        await bot.answerCallbackQuery(query.id, { text: "Deleted" });

        bot.editMessageText(
          `🗑 <b>DELETED</b>\n\n` +
            `<s>${r.isIncome ? "+" : "−"}${fmt(r.originalAmount ?? r.amount, r.currency)}` +
            (r.note ? ` ${esc(r.note)}` : "") +
            `</s>  <code>#${shortId(r.id)}</code>\n` +
            `━━━━━━━━━━━━━━\n` +
            outstandingBlock(chatId),
          {
            chat_id: chatId,
            message_id: query.message.message_id,
            parse_mode: "HTML",
            reply_markup: inlineMenu
          }
        );
        return;
      }


      if (data === "action_report") {
        await bot.answerCallbackQuery(
          query.id
        );

        sendReportCurrent(chatId);

        return;
      }


      // ------------------------------
      // Partial Settle
      // ------------------------------

      if (
        data === "action_partial_settle"
      ) {
        await bot.answerCallbackQuery(
          query.id
        );

        sendPartialSettlePrompt(
          chatId,
          userId
        );

        return;
      }


      // ------------------------------
      // Cancel Partial
      // ------------------------------

      if (
        data === "partial_cancel"
      ) {
        delete pendingPartialSettle[
          stateKey(chatId, userId)
        ];

        await bot.answerCallbackQuery(
          query.id,
          {
            text: "Cancelled"
          }
        );

        bot.editMessageText(
          "Partial settlement cancelled.",
          {
            chat_id: chatId,
            message_id:
              query.message.message_id,
            reply_markup: inlineMenu
          }
        );

        return;
      }


      // ------------------------------
      // Full Settle
      // ------------------------------

      if (
        data === "action_settle"
      ) {
        delete pendingPartialSettle[stateKey(chatId, userId)];
        await bot.answerCallbackQuery(
          query.id
        );

        sendSettlePrompt(chatId);

        return;
      }


      // ------------------------------
      // Undo Partial
      // ------------------------------

      if (
        data === "undo_partial"
      ) {
        await bot.answerCallbackQuery(
          query.id,
          {
            text: "Undoing..."
          }
        );

        undoPartial(chatId);

        return;
      }


      // ------------------------------
      // Confirm Full Settlement
      // ------------------------------

      if (
        data === "settle_confirm"
      ) {
        const result =
          db.settle(chatId);

        await bot.answerCallbackQuery(
          query.id
        );

        if (!result) {

          bot.sendMessage(
            chatId,
            "Nothing to settle.",
            {
              reply_markup: inlineMenu
            }
          );

        } else {

          bot.editMessageText(
            settleReceipt(
              `✅ <b>PAID BACK IN FULL</b>  <b>${fmtTotals(result.totals)}</b>`,
              result.allocations.filter((a) => !a.isIncome),
              (a) => a.currency || "USD",
              chatId
            ),
            {
              chat_id: chatId,
              message_id: query.message.message_id,
              parse_mode: "HTML",
              reply_markup: inlineMenu
            }
          );
        }

        return;
      }


      // ------------------------------
      // Cancel Full Settlement
      // ------------------------------

      if (
        data === "settle_cancel"
      ) {
        await bot.answerCallbackQuery(
          query.id,
          {
            text: "Cancelled"
          }
        );

        bot.editMessageText(
          "Settle cancelled.",
          {
            chat_id: chatId,
            message_id:
              query.message.message_id,
            reply_markup: inlineMenu
          }
        );

        return;
      }


      // ------------------------------
      // OCR Confirm
      // ------------------------------

      if (
        data.startsWith("ocr_confirm:")
      ) {
        const token =
          data.split(":")[1];

        const pending =
          pendingOcr[token];

        await bot.answerCallbackQuery(
          query.id
        );

        if (!pending) {

          bot.sendMessage(
            chatId,

            "That detection expired — please resend the photo."
          );

          return;
        }

        const record =
          db.addExpense({
            chatId,
            amount: pending.amount,
            currency: pending.currency,
            note: pending.note || "slip",
            category: inferCategory(
              pending.note || ""
            ),
            source: "photo",
            userId: pending.userId,
            userName: pending.userName
          });

        delete pendingOcr[token];

        await bot.editMessageText(entryMessage(record), {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: "HTML",
          reply_markup: entryKeyboard(record)
        });

        return;
      }


      // ------------------------------
      // OCR Currency Toggle
      // ------------------------------

      if (
        data.startsWith(
          "ocr_toggle_currency:"
        )
      ) {
        const token =
          data.split(":")[1];

        const pending =
          pendingOcr[token];

        await bot.answerCallbackQuery(
          query.id
        );

        if (!pending) {
          return;
        }

        pending.currency =
          pending.currency === "KHR"
            ? "USD"
            : "KHR";

        bot.editMessageText(

          `Detected amount: *${fmt(
            pending.amount,
            pending.currency
          )}*\nSave this expense?`,

          {
            chat_id: chatId,
            message_id:
              query.message.message_id,
            parse_mode: "Markdown",
            reply_markup:
              ocrKeyboard(token)
          }
        );

        return;
      }


      // ------------------------------
      // OCR Cancel
      // ------------------------------

      if (
        data.startsWith("ocr_cancel:")
      ) {
        const token =
          data.split(":")[1];

        delete pendingOcr[token];

        await bot.answerCallbackQuery(
          query.id,
          {
            text: "Discarded"
          }
        );

        bot.editMessageText(

          "Discarded. Send the photo again or type the amount manually.",

          {
            chat_id: chatId,
            message_id:
              query.message.message_id,
            reply_markup: inlineMenu
          }
        );
      }

    } catch (err) {

      console.error(
        "Callback error:",
        err
      );

      try {
        await bot.answerCallbackQuery(
          query.id,
          {
            text: "Something went wrong"
          }
        );
      } catch (_) {}
    }
  }
});


// ============================================================
// OCR KEYBOARD
// ============================================================

function ocrKeyboard(token) {
  return {
    inline_keyboard: [
      [
        {
          text: "✅ Confirm",
          callback_data:
            `ocr_confirm:${token}`
        },

        {
          text: "🔁 Switch $/៛",
          callback_data:
            `ocr_toggle_currency:${token}`
        }
      ],

      [
        {
          text: "❌ Discard",
          callback_data:
            `ocr_cancel:${token}`
        }
      ]
    ]
  };
}


// ============================================================
// PHOTO / OCR
// ============================================================

bot.on("photo", async (msg) => {
  if (!isAllowed(msg)) return;

  const chatId =
    msg.chat.id;

  const processingMsg =
    await bot.sendMessage(
      chatId,
      "🔍 Reading slip…"
    );

  try {

    const photo =
      msg.photo[
        msg.photo.length - 1
      ];

    const fileLink =
      await bot.getFileLink(
        photo.file_id
      );

    const response =
      await fetch(fileLink);

    const buffer =
      Buffer.from(
        await response.arrayBuffer()
      );

    const text =
      await extractText(buffer);

    const guess =
      guessAmount(
        text,
        DEFAULT_CURRENCY
      );

    if (!guess) {

      await bot.editMessageText(

        "Couldn't detect an amount. Please type it manually, e.g. `12.50 grocery` or `20000 riel taxi`.",

        {
          chat_id: chatId,
          message_id:
            processingMsg.message_id,
          parse_mode: "Markdown"
        }
      );

      return;
    }

    const token =
      makeToken();

    pendingOcr[token] = {
      chatId,
      amount: guess.amount,
      currency: guess.currency,
      note: msg.caption || "slip",
      userId: msg.from.id,
      userName: userLabel(msg)
    };

    await bot.editMessageText(

      `Detected amount: *${fmt(
        guess.amount,
        guess.currency
      )}*\nSave this expense?`,

      {
        chat_id: chatId,
        message_id:
          processingMsg.message_id,
        parse_mode: "Markdown",
        reply_markup:
          ocrKeyboard(token)
      }
    );

  } catch (err) {

    console.error(
      "OCR error:",
      err
    );

    await bot.editMessageText(

      "⚠️ Error reading the slip. Please type the amount manually.",

      {
        chat_id: chatId,
        message_id:
          processingMsg.message_id
      }
    );
  }
});


// ============================================================
// TEXT INPUT
// ============================================================

bot.on("message", (msg) => {

  if (
    !msg.text ||
    !isAllowed(msg)
  ) {
    return;
  }

  if (
    msg.text.startsWith("/")
  ) {
    return;
  }

  if (
    [
      "📊 Report",
      "📒 Statement",
      "🌓 Partial Settle",
      "✅ Settle"
    ].includes(
      msg.text.trim()
    )
  ) {
    return;
  }


  // Partial settlement input

  if (
    processPartialSettleInput(msg)
  ) {
    return;
  }


  // Bank notification / Income

  const bankParsed =
    parseBankNotification(
      msg.text
    );

  if (bankParsed) {

    const record =
      db.addExpense({
        chatId: msg.chat.id,
        amount: bankParsed.amount,
        currency: bankParsed.currency,
        note: bankParsed.note,
        category: "Income",
        source: "bank",
        userId: msg.from.id,
        userName: userLabel(msg),
        isIncome: true
      });

    bot.sendMessage(msg.chat.id, entryMessage(record), {
      parse_mode: "HTML",
      reply_markup: entryKeyboard(record)
    });

    return;
  }


  // Normal expense

  const parsed =
    parseTextExpense(
      msg.text,
      DEFAULT_CURRENCY
    );

  if (!parsed) {

    bot.sendMessage(

      msg.chat.id,

      "Didn't catch an amount. Try `5.50 lunch`, `20000 riel taxi`, paste a bank notification, or send a slip photo.",

      {
        parse_mode: "Markdown",
        reply_markup: inlineMenu
      }
    );

    return;
  }


  const record =
    db.addExpense({
      chatId: msg.chat.id,
      amount: parsed.amount,
      currency: parsed.currency,
      note: parsed.note,
      category: inferCategory(
        parsed.note
      ),
      source: "text",
      userId: msg.from.id,
      userName: userLabel(msg)
    });


  bot.sendMessage(msg.chat.id, entryMessage(record), {
    parse_mode: "HTML",
    reply_markup: entryKeyboard(record)
  });
});


console.log(
  "🤖 FT7 Expense Bot is running (polling)..."
);
