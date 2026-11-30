// End-to-end scenario tests: runs the real bot.js + db.js against a simulated Telegram.
// Run: node test/scenarios.test.js
const path = require("path");
const fs = require("fs");
const Module = require("module");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const STORE = path.join(DATA_DIR, "store.json");

// ---------- Fake Telegram ----------
const out = []; // every bot output, in order
let msgId = 1000;
const H = { text: [], on: {} };
global.__ocrText = "";

class FakeBot {
  onText(re, fn) { H.text.push([re, fn]); }
  on(ev, fn) { (H.on[ev] = H.on[ev] || []).push(fn); }
  async sendMessage(chatId, text, opts = {}) { const id = ++msgId; out.push({ kind: "send", chatId, text, opts, id }); return { message_id: id }; }
  async editMessageText(text, opts = {}) { out.push({ kind: "edit", chatId: opts.chat_id, text, opts }); return {}; }
  async editMessageReplyMarkup(markup, opts = {}) { out.push({ kind: "markup", chatId: opts.chat_id, markup }); return {}; }
  async answerCallbackQuery(id, opts = {}) { out.push({ kind: "answer", text: opts.text || "", alert: !!opts.show_alert }); return true; }
  async getFileLink() { return "https://example.invalid/photo.jpg"; }
}
global.fetch = async () => ({ arrayBuffer: async () => new ArrayBuffer(8) });

const origLoad = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === "node-telegram-bot-api") return FakeBot;
  if (req === "http") return { createServer: () => ({ listen() {} }) };
  if (req === "dotenv") return { config() {} };
  if (req === "./ocr" && parent && parent.filename && parent.filename.endsWith("bot.js")) {
    const real = origLoad.call(this, req, parent, ...rest);
    return { ...real, extractText: async () => global.__ocrText };
  }
  return origLoad.call(this, req, parent, ...rest);
};

process.env.TELEGRAM_BOT_TOKEN = "test";
process.env.ALLOWED_USER_IDS = "";
const realLog = console.log, realErr = console.error;
console.log = () => {};
require(path.join(ROOT, "bot.js"));
const db = require(path.join(ROOT, "db.js"));
console.log = realLog;

// ---------- Helpers ----------
const GROUP = -100123;
const AT = { id: 1, first_name: "At" };
const DARA = { id: 2, first_name: "Dara" };
const SOK = { id: 3, first_name: "Sok" };
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => String(s || "").replace(/<\/?(b|i|s|code)>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function say(text, from = AT, chatId = GROUP) {
  const before = out.length;
  const msg = { chat: { id: chatId }, from, text, message_id: ++msgId };
  for (const [re, fn] of H.text) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) fn(msg, m);
  }
  for (const fn of H.on.message || []) fn(msg);
  await tick();
  return out.slice(before);
}
async function tap(data, from = AT, chatId = GROUP, messageId = 1) {
  const before = out.length;
  for (const fn of H.on.callback_query || []) fn({ id: "cb", from, data, message: { chat: { id: chatId }, message_id: messageId } });
  await tick();
  return out.slice(before);
}
async function photo(caption, from = AT, chatId = GROUP) {
  const before = out.length;
  for (const fn of H.on.photo || []) fn({ chat: { id: chatId }, from, caption, photo: [{ file_id: "f1" }] });
  await tick(30);
  return out.slice(before);
}
const lastText = (msgs) => strip((msgs.filter((m) => m.kind === "send" || m.kind === "edit").pop() || {}).text);
const allText = (msgs) => msgs.filter((m) => m.text).map((m) => strip(m.text)).join("\n---\n");
const buttons = (msgs) => {
  const m = msgs.filter((x) => x.opts && x.opts.reply_markup).pop();
  return m ? m.opts.reply_markup.inline_keyboard.flat() : [];
};
const outstanding = (chatId = GROUP) => {
  const t = { USD: 0, KHR: 0 };
  for (const e of db.getUnsettled(chatId)) if (!e.isIncome) t[e.currency] += Number(e.remainingAmount) || 0;
  return { USD: Number(t.USD.toFixed(2)), KHR: Math.round(t.KHR) };
};
function reset() { if (fs.existsSync(DATA_DIR)) fs.rmSync(DATA_DIR, { recursive: true, force: true }); }

// ---------- Tiny test runner ----------
const results = [];
let current = "";
function check(name, cond, detail = "") {
  results.push({ group: current, name, ok: !!cond, detail: cond ? "" : detail });
}
async function scenario(name, fn) {
  current = name;
  reset();
  try { await fn(); } catch (e) { results.push({ group: name, name: "threw", ok: false, detail: e.stack }); }
}

// Silence expected error logs from the bot during tests
console.error = () => {};

(async () => {
  // 1 ─ Entry parsing, both currencies
  await scenario("1. Logging amounts (USD + KHR)", async () => {
    const cases = [
      ["5.50 lunch", 5.5, "USD", "lunch"],
      ["$5.50 lunch", 5.5, "USD", "lunch"],
      ["40$", 40, "USD", ""],
      ["40 usd", 40, "USD", ""],
      ["50 riel", 50, "KHR", ""],
      ["20000 riel taxi", 20000, "KHR", "taxi"],
      ["20000 khr", 20000, "KHR", ""],
      ["៛20000 market", 20000, "KHR", "market"],
      ["20,000៛", 20000, "KHR", ""],
      ["1,500 riel water", 1500, "KHR", "water"],
      ["15000r", 15000, "KHR", ""],
    ];
    for (const [input, amt, cur, note] of cases) {
      const msgs = await say(input);
      const rec = db.getUnsettled(GROUP).slice(-1)[0];
      check(`"${input}" → ${cur} ${amt}`, rec && rec.amount === amt && rec.currency === cur && rec.note === note,
        `got ${rec && JSON.stringify({ amount: rec.amount, currency: rec.currency, note: rec.note })}`);
      check(`"${input}" → one reply only`, msgs.filter((m) => m.kind === "send").length === 1, `${msgs.length} messages`);
    }
    const t = outstanding();
    check("Outstanding USD = 91.00", t.USD === 91, JSON.stringify(t));
    check("Outstanding KHR = ៛96,550", t.KHR === 96550, JSON.stringify(t));
  });

  // 2 ─ Untagged big numbers
  await scenario("2. Untagged amounts", async () => {
    await say("20000 taxi");
    const rec = db.getUnsettled(GROUP).slice(-1)[0];
    check(`"20000 taxi" (no currency) is read as KHR, not $20,000`, rec && rec.currency === "KHR", `got ${rec && rec.currency} ${rec && rec.amount}`);
    await say("12 coffee");
    const rec2 = db.getUnsettled(GROUP).slice(-1)[0];
    check(`"12 coffee" (no currency) is read as USD`, rec2 && rec2.currency === "USD", `got ${rec2 && rec2.currency}`);
    await say("999 big");
    check(`"999" → USD, "1000" → KHR boundary`, db.getUnsettled(GROUP).slice(-1)[0].currency === "USD", "");
    global.__ocrText = "Total 25000";
    const r = await photo();
    check("Slip with untagged 25000 → ៛25,000", /៛25,000/.test(r.map((m) => m.text).join("")), allText(r));
  });

  // 3 ─ Invalid input
  await scenario("3. Invalid input", async () => {
    for (const bad of ["hello", "lunch 5", "0", "0 riel", "-5", "abc$"]) {
      const msgs = await say(bad);
      check(`"${bad}" not saved`, db.getUnsettled(GROUP).length === 0, allText(msgs));
      check(`"${bad}" gets help reply`, /Didn't catch an amount/.test(lastText(msgs)), lastText(msgs));
    }
    const msgs = await say("📊 Report");
    check(`Button text "📊 Report" typed is ignored`, msgs.length === 0 && db.getUnsettled(GROUP).length === 0, allText(msgs));
  });

  // 4 ─ Saved message format
  await scenario("4. Saved entry message", async () => {
    const msgs = await say("40$ <b>dinner</b> & co_ffee *x*", DARA);
    const t = lastText(msgs);
    check("Shows EXPENSE SAVED", /EXPENSE SAVED/.test(t), t);
    check("Shows amount", /\$40\.00/.test(t), t);
    check("Special characters in note shown safely", t.includes("<b>dinner</b> & co_ffee *x*"), t);
    check("No user name shown", !/Dara|👤/.test(t), t);
    check("Shows short ID", /#[a-z0-9]{6}/.test(t), t);
    check("Shows Outstanding USD", /USD\s+\$40\.00/.test(t), t);
    check("Hides KHR when zero", !/KHR/.test(t), t);
    check("Uses HTML parse mode", msgs.pop().opts.parse_mode === "HTML", "");
    const b = buttons(out.slice(-1));
    check("Has 🗑 Delete button", b.some((x) => x.text.includes("Delete") && x.callback_data.startsWith("del:")), JSON.stringify(b));
    check("Delete callback ≤ 64 bytes", b.every((x) => Buffer.byteLength(x.callback_data) <= 64), "");
    check("Has Report/Statement/Partial/Settle", ["Report", "Statement", "Partial", "Settle"].every((k) => b.some((x) => x.text.includes(k))), "");
  });

  // 5 ─ Group: many users, one shared total
  await scenario("5. Group with several users", async () => {
    await say("20 lunch", AT);
    await say("40$", DARA);
    await say("50000 riel", SOK);
    const t = outstanding();
    check("All users add into one USD total ($60)", t.USD === 60, JSON.stringify(t));
    check("KHR from another user counted (៛50,000)", t.KHR === 50000, JSON.stringify(t));
    await say("10 snack", AT, -999);
    check("Another group/chat keeps its own separate total", outstanding().USD === 60 && outstanding(-999).USD === 10, "");
  });

  // 6 ─ Delete button
  await scenario("6. Delete entry", async () => {
    await say("10 a");
    const m2 = await say("20 b");
    const delData = buttons(m2).find((x) => x.callback_data.startsWith("del:")).callback_data;
    const r = await tap(delData, DARA);
    check("Delete removes that entry", outstanding().USD === 10, JSON.stringify(outstanding()));
    check("Delete message shows DELETED + new outstanding", /DELETED[\s\S]*\$10\.00/.test(lastText(r)), lastText(r));
    const r2 = await tap(delData);
    check("Tapping Delete again is harmless", outstanding().USD === 10 && r2.some((m) => m.kind === "answer" && /Already deleted/.test(m.text)), allText(r2));
    const m3 = await say("30 c");
    const del3 = buttons(m3).find((x) => x.callback_data.startsWith("del:")).callback_data;
    await tap("action_settle"); await tap("settle_confirm");
    const r3 = await tap(del3);
    check("Can't delete an entry that's already paid back", r3.some((m) => m.kind === "answer" && m.alert), allText(r3));
    check("Paid-back history kept after blocked delete", db.getLedger(GROUP).events.length >= 3, "");
  });

  // 7 ─ /delete command
  await scenario("7. /delete last entry", async () => {
    await say("10 a", AT); await say("20 b", DARA);
    await say("/delete", AT);
    check("/delete removes your own latest entry only", outstanding().USD === 20, JSON.stringify(outstanding()));
    const r = await say("/delete", SOK);
    check("/delete with nothing of yours → 'Nothing to delete'", /Nothing to delete/.test(lastText(r)), lastText(r));
  });

  // 8 ─ Partial settle, one currency
  await scenario("8. Partial repayment (USD only)", async () => {
    await say("50 lend"); await tick(5); await say("20 lunch"); await tick(5); await say("30 taxi");
    let r = await tap("action_partial_settle");
    check("Prompt asks for amount only (one currency)", /Type the amount directly/.test(lastText(r)), lastText(r));
    r = await say("60");
    const t = lastText(r);
    check("Applies $60", /PAID BACK \(PARTIAL\)\s+−\$60\.00/.test(t), t);
    check("Oldest first: lend fully paid", /\$50\.00 lend\s+✅/.test(t), t);
    check("Then lunch partly: $10 applied, $10 left", /\$10\.00 lunch\s+🟡 left \$10\.00/.test(t), t);
    check("Taxi untouched", !/taxi/.test(t), t);
    check("Outstanding now $40", outstanding().USD === 40, JSON.stringify(outstanding()));
    const lunch = db.getUnsettled(GROUP).find((e) => e.note === "lunch");
    check("Lunch keeps original 20 / paid 10 / remaining 10", lunch.originalAmount === 20 && lunch.paidAmount === 10 && lunch.remainingAmount === 10, JSON.stringify(lunch));
  });

  // 9 ─ Partial settle validation
  await scenario("9. Partial repayment validation", async () => {
    await say("50 a"); await say("100000 riel b");
    let r = await tap("action_partial_settle");
    check("Both currencies → asks for amount + currency", /amount \+ currency/.test(lastText(r)), lastText(r));
    r = await say("60");
    check("'60' without currency → asks for currency", /include the currency/.test(lastText(r)) && outstanding().USD === 50, lastText(r));
    r = await say("70 USD");
    check("More than owed → rejected", /exceeds/i.test(lastText(r)) && outstanding().USD === 50, lastText(r));
    r = await say("0 USD");
    check("Zero → rejected", /valid positive amount/.test(lastText(r)) && outstanding().USD === 50, lastText(r));
    r = await say("40000 riel");
    check("'40000 riel' pays KHR only", outstanding().KHR === 60000 && outstanding().USD === 50, JSON.stringify(outstanding()));
    r = await tap("action_partial_settle");
    r = await tap("partial_cancel");
    check("Cancel closes prompt", /cancelled/i.test(lastText(r)), lastText(r));
    r = await say("5");
    check("After cancel, '5' is logged as a new $5 entry", outstanding().USD === 55, JSON.stringify(outstanding()));
    await tap("action_partial_settle");
    await say("10 coffee");
    check("Typing a normal entry during prompt logs it (not swallowed)", db.getUnsettled(GROUP).some((e) => e.note === "coffee"), "");
    r = await tap("action_partial_settle", AT, -555);
    check("Nothing owed → 'Nothing available'", /Nothing available/.test(lastText(r)), lastText(r));
  });

  // 10 ─ Partial prompt belongs to the person who tapped it
  await scenario("10. Partial prompt in a group", async () => {
    await say("50 a");
    await tap("action_partial_settle", AT);
    await say("20", DARA);
    check("Dara typing '20' while At's prompt is open → logged as new entry, not a repayment", outstanding().USD === 70, JSON.stringify(outstanding()));
    await say("30", AT);
    check("At's '30' → repayment", outstanding().USD === 40, JSON.stringify(outstanding()));
  });

  // 11 ─ Undo
  await scenario("11. Undo partial repayment", async () => {
    await say("50 a"); await tick(5); await say("20 b");
    await tap("action_partial_settle"); await say("60");
    let r = await say("/undo");
    check("Undo restores $70", outstanding().USD === 70 && /undone/.test(lastText(r)), lastText(r));
    const a = db.getUnsettled(GROUP).find((e) => e.note === "a");
    check("Entry 'a' back to unpaid", a && a.remainingAmount === 50 && a.paidAmount === 0 && !a.settled, JSON.stringify(a));
    check("Statement no longer shows the undone payment", !db.getLedger(GROUP).events.some((e) => e.type !== "owed"), "");
    r = await say("/undo");
    check("Undo again → nothing to undo", /no latest partial/i.test(lastText(r)), lastText(r));
    await tap("action_settle"); await tap("settle_confirm");
    r = await say("/undo");
    check("Undo does not reverse a full settle", outstanding().USD === 0 && /no latest partial/i.test(lastText(r)), lastText(r));
  });

  // 12 ─ Full settle
  await scenario("12. Full repayment", async () => {
    let r = await tap("action_settle");
    check("Nothing owed → 'Nothing to settle'", /Nothing to settle/.test(lastText(r)), lastText(r));
    await say("20 a"); await say("40000 riel b");
    r = await tap("action_settle");
    check("Asks for confirmation", /Settle everything now/.test(lastText(r)), lastText(r));
    r = await tap("settle_cancel");
    check("Cancel keeps balance", outstanding().USD === 20 && /cancelled/i.test(lastText(r)), lastText(r));
    await tap("action_settle");
    r = await tap("settle_confirm");
    const t = lastText(r);
    check("Receipt shows both currencies", /PAID BACK IN FULL[\s\S]*\$20\.00[\s\S]*៛40,000/.test(t), t);
    check("Receipt lists entries", /\$20\.00 a\s+✅/.test(t) && /៛40,000 b\s+✅/.test(t), t);
    check("Everything settled", outstanding().USD === 0 && outstanding().KHR === 0 && /All settled/.test(t), t);
    r = await tap("settle_confirm");
    check("Double-tap confirm → 'Nothing to settle'", /Nothing to settle/.test(lastText(r)), lastText(r));
  });

  // 13 ─ Full settle after a partial
  await scenario("13. Partial then full", async () => {
    await say("50 a"); await tick(5); await say("20 b");
    await tap("action_partial_settle"); await say("60");
    await tap("action_settle"); const r = await tap("settle_confirm");
    check("Full settle pays only the remaining $10", /PAID BACK IN FULL\s+\$10\.00/.test(lastText(r)), lastText(r));
    const L = db.getLedger(GROUP);
    check("Total paid back = $70 = total owed", L.totals.repaid.USD === 70 && L.totals.owed.USD === 70, JSON.stringify(L.totals));
  });

  // 14 ─ Statement
  await scenario("14. Statement", async () => {
    let r = await say("/log");
    check("Empty → 'No records yet'", /No records yet/.test(lastText(r)), lastText(r));
    await say("50 lend"); await tick(5); await say("40000 riel taxi"); await tick(5);
    await tap("action_partial_settle"); await say("30 USD"); await tick(5);
    await say("15 card");
    r = await tap("action_log");
    const t = lastText(r);
    check("USD section", /💵 USD/.test(t), t);
    check("KHR section", /៛ KHR/.test(t), t);
    check("USD running balance 50 → 20 → 35", /\+\$50\.00 lend\s+→ bal \$50\.00[\s\S]*Paid back −\$30\.00\s+→ bal \$20\.00[\s\S]*\+\$15\.00 card\s+→ bal \$35\.00/.test(t), t);
    check("USD totals line", /Owed \$65\.00 · Paid back \$30\.00/.test(t) && /Still owed: \$35\.00/.test(t), t);
    check("KHR still owed ៛40,000", /Still owed: ៛40,000/.test(t), t);
    check("Statement matches Outstanding", outstanding().USD === 35 && outstanding().KHR === 40000, "");
    check("/log@BotName works in groups", /STATEMENT/.test(lastText(await say("/log@FT7ExpenseBot"))), "");
    check("/logout does not trigger statement", !(await say("/logout")).some((m) => /STATEMENT/.test(m.text || "")), "");
  });

  // 15 ─ Long statement
  await scenario("15. Long statement (80 entries)", async () => {
    for (let i = 1; i <= 80; i++) db.addExpense({ chatId: GROUP, amount: i, currency: i % 2 ? "USD" : "KHR", note: "item" + i });
    let r = await say("/log");
    let t = r.filter((m) => m.kind === "send").pop().text;
    check("Fits Telegram 4096-char limit", t.length <= 4096, `${t.length} chars`);
    check("Shows 'older lines' hint", /older lines/.test(strip(t)), "");
    r = await say("/log 60");
    t = r.filter((m) => m.kind === "send").pop().text;
    check("/log 60 also fits the limit", t.length <= 4096, `${t.length} chars`);
    r = await say("/log 999");
    check("/log 999 is capped and still sends", r.some((m) => /STATEMENT/.test(m.text || "")), "");
  });

  // 16 ─ Other commands
  await scenario("16. Other commands", async () => {
    let r = await say("/start");
    check("/start shows help with Statement", /Statement/.test(lastText(r)), lastText(r));
    await say("20 lunch"); await say("40000 riel taxi");
    r = await say("/report");
    check("/report shows both currencies", /\$20\.00/.test(lastText(r)) && /៛40,000/.test(lastText(r)), lastText(r));
    r = await say("/sum");
    check("/sum still works", /CURRENT REPORT/.test(lastText(r)), lastText(r));
    r = await say("/today");
    check("/today report", /Expenses/.test(lastText(r)) && !/By person/.test(lastText(r)), lastText(r));
    r = await say("/month");
    check("/month report", /Expenses/.test(lastText(r)), lastText(r));
    r = await say("/month 2020-01");
    check("/month 2020-01 (empty month) works", /No transactions/.test(r.map((m) => m.text).join("")), allText(r));
    const id = db.getUnsettled(GROUP)[0].id.slice(-6);
    r = await say(`/details ${id}`);
    check("/details shows the entry", /Expense Details/.test(lastText(r)) && !/Person/.test(lastText(r)), lastText(r));
    r = await say(`/details #${id}`);
    check("/details #ID (with #, as shown in chat) works", /Expense Details/.test(lastText(r)), lastText(r));
    r = await say("/details zzzzzz");
    check("/details unknown → not found", /not found/.test(lastText(r)), lastText(r));
    r = await say("/report@FT7ExpenseBot");
    check("/report@BotName works in groups", /CURRENT REPORT/.test(lastText(r)), lastText(r));
  });

  // 17 ─ KHQR income
  await scenario("17. KHQR notification (income)", async () => {
    await say("20 lunch");
    const r = await say("Received 10.00 USD from SOVANDAROTH CHUM,ABA Bank by KHQR,on 25-Aug-2026 08:17AM, at SOKKHAK AQUA PARADISE , STAND:0000982714 (Hash. cb442471).");
    check("Recognised as income", /INCOME SAVED/.test(lastText(r)), lastText(r));
    check("Income doesn't change money owed", outstanding().USD === 20, JSON.stringify(outstanding()));
    check("Income not in statement", db.getLedger(GROUP).events.every((e) => e.note !== undefined ? !/SOVANDAROTH/.test(e.note) : true), "");
  });

  // 18 ─ OCR photo
  await scenario("18. Slip photo (OCR)", async () => {
    global.__ocrText = "ABA Bank\nTransfer\nTotal: 12.50 USD\nThank you";
    let r = await photo("lunch slip");
    const btns = buttons(r);
    check("Detects $12.50", /Detected amount: \*\$12\.50/.test(r.map((m) => m.text).join("")), allText(r));
    const tok = btns.find((b) => b.callback_data.startsWith("ocr_confirm:")).callback_data.split(":")[1];
    await tap(`ocr_toggle_currency:${tok}`);
    await tap(`ocr_toggle_currency:${tok}`);
    r = await tap(`ocr_confirm:${tok}`);
    check("Confirm saves $12.50 as one message", /EXPENSE SAVED 📸[\s\S]*\$12\.50\s+lunch slip/.test(lastText(r)) && r.filter((m) => m.kind === "send").length === 0, allText(r));
    r = await tap(`ocr_confirm:${tok}`);
    check("Confirm twice → expired, not saved twice", /expired/.test(lastText(r)) && outstanding().USD === 12.5, lastText(r));
    global.__ocrText = "សរុប 25,000 ៛";
    r = await photo();
    const tok2 = buttons(r).find((b) => b.callback_data.startsWith("ocr_cancel:")).callback_data.split(":")[1];
    r = await tap(`ocr_cancel:${tok2}`);
    check("Discard → nothing saved", outstanding().KHR === 0 && /Discarded/.test(lastText(r)), lastText(r));
    global.__ocrText = "no numbers here";
    r = await photo();
    check("No amount on slip → asks to type it", /Couldn't detect/.test(lastText(r)), lastText(r));
  });

  // 19 ─ Decimal precision
  await scenario("19. Decimal precision", async () => {
    await say("0.10 a"); await tick(3); await say("0.20 b"); await tick(3); await say("0.15 c");
    await tap("action_partial_settle"); await say("0.30");
    check("0.10 + 0.20 + 0.15 − 0.30 = 0.15 exactly", outstanding().USD === 0.15, JSON.stringify(outstanding()));
    await tap("action_partial_settle"); const r = await say("0.15");
    check("Paying exact remainder clears balance", outstanding().USD === 0 && /All settled/.test(lastText(r)), lastText(r));
    const L = db.getLedger(GROUP);
    check("Statement ends at exactly $0.00", L.balance.USD === 0, JSON.stringify(L.balance));
  });

  // 20 ─ Persistence
  await scenario("20. Data survives restart / bad file", async () => {
    await say("20 a");
    const saved = JSON.parse(fs.readFileSync(STORE, "utf-8"));
    check("Saved to data/store.json", saved.expenses.length === 1, "");
    fs.writeFileSync(STORE, "{ broken json");
    const r = await say("10 b");
    const backups = fs.readdirSync(DATA_DIR).filter((f) => f.includes("corrupt"));
    check("Corrupt file is backed up, bot keeps working", backups.length === 1 && outstanding().USD === 10, JSON.stringify(backups));
    const old = { expenses: [{ id: "old-1", chatId: GROUP, amount: 5, currency: "USD", note: "legacy", settled: false, createdAt: new Date().toISOString() }], settlements: [] };
    fs.writeFileSync(STORE, JSON.stringify(old));
    check("Old-format data still read correctly", outstanding().USD === 5, JSON.stringify(outstanding()));
    const r2 = await say("/log");
    check("Old data shows in statement", /legacy/.test(lastText(r2)), lastText(r2));
  });

  // 21 ─ Allowed users
  await scenario("21. ALLOWED_USER_IDS left empty", async () => {
    const r = await say("10 x", { id: 999, first_name: "Stranger" });
    check("Empty ALLOWED_USER_IDS → any group member can log", outstanding().USD === 10, allText(r));
  });

  // ---------- Report ----------
  reset();
  console.log = realLog;
  let lastGroup = "";
  let pass = 0;
  for (const r of results) {
    if (r.group !== lastGroup) { console.log(`\n${r.group}`); lastGroup = r.group; }
    console.log(`  ${r.ok ? "✅" : "❌"} ${r.name}${r.ok ? "" : `\n      ↳ ${String(r.detail).split("\n").join("\n        ")}`}`);
    if (r.ok) pass++;
  }
  console.log(`\n${pass}/${results.length} checks passed`);
  process.exit(pass === results.length ? 0 : 1);
})();
