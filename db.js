// db.js — expense/settlement logic on a single JSON document.
// Expenses keep originalAmount / paidAmount / remainingAmount for audit-friendly partial settlements.

// Storage is pluggable: Node (local / Railway) uses ./store-file.js (data/store.json);
// the Cloudflare Worker plugs in an in-memory store that is loaded from / saved to D1 per update.
const EPS = 1e-9;

let backend = null;
function getBackend() {
  if (!backend) backend = require("./store-file");
  return backend;
}
/** Swap the storage backend: { read() -> data, write(data), state() -> object }. */
function setBackend(b) {
  backend = b;
}

function migrateExpense(e) {
  if (e.originalAmount == null) e.originalAmount = Number(e.amount) || 0;
  if (e.remainingAmount == null) e.remainingAmount = e.settled ? 0 : (Number(e.amount) || 0);
  if (e.paidAmount == null) e.paidAmount = Math.max(0, e.originalAmount - e.remainingAmount);
  if (e.amount == null) e.amount = e.remainingAmount;
  if (!e.category) e.category = e.isIncome ? "Income" : "Other";
  return e;
}

function read() {
  const data = getBackend().read();
  data.expenses = Array.isArray(data.expenses) ? data.expenses.map(migrateExpense) : [];
  data.settlements = Array.isArray(data.settlements) ? data.settlements : [];
  return data;
}

function write(data) {
  getBackend().write(data);
}

/**
 * Conversation state (pending OCR confirmations, pending partial-settle prompts).
 * Returns a live view: in Node it lives in memory as before; in the Worker it is
 * saved with the store, so a button tap and the next typed message can hit different instances.
 */
function stateBucket(name) {
  const target = () => {
    const s = getBackend().state();
    if (!s[name] || typeof s[name] !== "object") s[name] = {};
    return s[name];
  };
  return new Proxy({}, {
    get: (_, k) => target()[k],
    set: (_, k, v) => { target()[k] = v; return true; },
    deleteProperty: (_, k) => { delete target()[k]; return true; },
    has: (_, k) => k in target(),
    ownKeys: () => Reflect.ownKeys(target()),
    getOwnPropertyDescriptor: (_, k) => {
      const d = Object.getOwnPropertyDescriptor(target(), k);
      if (d) d.configurable = true;
      return d;
    },
  });
}

function normCurrency(c) {
  return String(c || "USD").toUpperCase() === "KHR" ? "KHR" : "USD";
}

function roundAmount(value, currency) {
  return Number(Number(value).toFixed(currency === "KHR" ? 0 : 2));
}

function expenseRemaining(e) {
  if (e.remainingAmount != null) return Number(e.remainingAmount) || 0;
  return Number(e.amount) || 0;
}

function addExpense(entry) {
  const data = read();
  const amount = Number(entry.amount);
  const currency = normCurrency(entry.currency);
  const record = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    chatId: entry.chatId,
    amount,
    originalAmount: amount,
    paidAmount: 0,
    remainingAmount: amount,
    currency,
    note: entry.note || "",
    category: entry.category || (entry.isIncome ? "Income" : "Other"),
    source: entry.source,
    userId: entry.userId || "",
    userName: entry.userName || "",
    isIncome: entry.isIncome || false,
    settled: false,
    createdAt: new Date().toISOString(),
  };
  data.expenses.push(record);
  write(data);
  return record;
}

function getUnsettled(chatId, currency = null) {
  const data = read();
  return data.expenses.filter(
    (e) => e.chatId === chatId && !e.settled && expenseRemaining(e) > EPS && (!currency || e.currency === currency)
  );
}

function getSummary(chatId) {
  const items = getUnsettled(chatId);
  const expenses = { USD: 0, KHR: 0 };
  const income = { USD: 0, KHR: 0 };
  for (const e of items) {
    const amount = expenseRemaining(e);
    if (e.isIncome) income[e.currency] += amount;
    else expenses[e.currency] += amount;
  }
  const net = {
    USD: expenses.USD - income.USD,
    KHR: expenses.KHR - income.KHR,
  };
  return { expenses, income, net, count: items.length };
}

function getSumUnsettled(chatId) {
  return getSummary(chatId).net;
}

function buildByPerson(items, useRemaining = false) {
  const byPerson = {};
  for (const e of items) {
    const name = e.userName || "Unknown";
    if (!byPerson[name]) byPerson[name] = { userName: name, totals: { USD: 0, KHR: 0 }, count: 0 };
    const amount = useRemaining ? expenseRemaining(e) : Number(e.amount) || 0;
    if (e.isIncome) byPerson[name].totals[e.currency] -= amount;
    else byPerson[name].totals[e.currency] += amount;
    byPerson[name].count += 1;
  }
  return Object.values(byPerson).sort((a, b) => b.totals.USD - a.totals.USD);
}

function settle(chatId) {
  const data = read();
  const toSettle = data.expenses.filter((e) => e.chatId === chatId && !e.settled && expenseRemaining(e) > EPS);
  if (toSettle.length === 0) return null;

  const totals = { USD: 0, KHR: 0 };
  const allocations = [];
  for (const e of toSettle) {
    const amount = expenseRemaining(e);
    if (e.isIncome) totals[e.currency] -= amount;
    else totals[e.currency] += amount;
    allocations.push({
      id: e.id,
      note: e.note,
      userName: e.userName,
      currency: e.currency,
      isIncome: !!e.isIncome,
      applied: amount,
      remaining: 0,
      fullySettled: true,
    });
  }

  const settledAt = new Date().toISOString();
  const settlementRecord = {
    id: `settle-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    chatId,
    type: "full",
    totals,
    byPerson: buildByPerson(toSettle, true),
    count: toSettle.length,
    settledAt,
    expenseIds: toSettle.map((e) => e.id),
    allocations,
  };

  for (const e of toSettle) {
    const remaining = expenseRemaining(e);
    e.amount = 0;
    e.remainingAmount = 0;
    e.paidAmount = roundAmount((e.paidAmount || 0) + remaining, e.currency);
    e.settled = true;
    e.settledAt = settledAt;
    e.settlementId = settlementRecord.id;
  }

  data.settlements.push(settlementRecord);
  write(data);
  return settlementRecord;
}

/** Partial payment: oldest expense first. Income records are never consumed. */
function partialSettle(chatId, amount, currency) {
  const data = read();
  const normalizedCurrency = normCurrency(currency);
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) return { error: "INVALID_AMOUNT" };

  const unsettled = data.expenses
    .filter((e) => e.chatId === chatId && !e.settled && !e.isIncome && e.currency === normalizedCurrency && expenseRemaining(e) > EPS)
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

  const total = unsettled.reduce((sum, e) => sum + expenseRemaining(e), 0);
  if (total <= EPS) return { error: "NO_POSITIVE_BALANCE", total: 0 };
  if (numericAmount > total + EPS) return { error: "EXCEEDS_BALANCE", total };

  let remainingToApply = numericAmount;
  const affected = [];
  const settledAt = new Date().toISOString();

  for (const e of unsettled) {
    if (remainingToApply <= EPS) break;
    const before = expenseRemaining(e);
    const applied = Math.min(before, remainingToApply);
    const after = roundAmount(before - applied, normalizedCurrency);

    e.remainingAmount = after;
    e.amount = after; // backwards-compatible field: current outstanding amount
    e.paidAmount = roundAmount((e.paidAmount || 0) + applied, normalizedCurrency);
    e.partiallySettled = true;
    e.lastPartialSettledAt = settledAt;

    if (after <= EPS) {
      e.remainingAmount = 0;
      e.amount = 0;
      e.settled = true;
      e.settledAt = settledAt;
    }

    affected.push({
      id: e.id,
      note: e.note,
      userName: e.userName,
      currency: normalizedCurrency,
      originalBefore: before,
      applied: roundAmount(applied, normalizedCurrency),
      remaining: e.remainingAmount,
      fullySettled: e.settled,
    });
    remainingToApply = roundAmount(remainingToApply - applied, normalizedCurrency);
  }

  const settlementRecord = {
    id: `partial-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    chatId,
    type: "partial",
    currency: normalizedCurrency,
    amount: roundAmount(numericAmount, normalizedCurrency),
    totals: { USD: normalizedCurrency === "USD" ? numericAmount : 0, KHR: normalizedCurrency === "KHR" ? numericAmount : 0 },
    byPerson: buildByPerson(
      affected.map((a) => ({ userName: a.userName, currency: normalizedCurrency, amount: a.applied, isIncome: false })),
      false
    ),
    count: affected.length,
    settledAt,
    expenseIds: affected.map((e) => e.id),
    allocations: affected,
  };

  data.settlements.push(settlementRecord);
  write(data);
  return {
    settlement: settlementRecord,
    affected,
    remainingTotal: roundAmount(total - numericAmount, normalizedCurrency),
  };
}

/** Undo only the latest partial settlement for a chat. */
function undoLastPartialSettle(chatId) {
  const data = read();
  const index = data.settlements
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.chatId === chatId)
    .sort((a, b) => new Date(b.s.settledAt) - new Date(a.s.settledAt))[0];

  if (!index || index.s.type !== "partial") return { error: "NO_PARTIAL" };
  const settlement = index.s;

  for (const allocation of settlement.allocations || []) {
    const e = data.expenses.find((item) => item.id === allocation.id);
    if (!e) return { error: "EXPENSE_NOT_FOUND" };
    e.remainingAmount = roundAmount((e.remainingAmount || 0) + allocation.applied, e.currency);
    e.amount = e.remainingAmount;
    e.paidAmount = roundAmount(Math.max(0, (e.paidAmount || 0) - allocation.applied), e.currency);
    e.settled = false;
    delete e.settledAt;
    delete e.settlementId;
  }

  data.settlements.splice(index.i, 1);
  write(data);
  return { settlement };
}

function getHistory(chatId, limit = 20) {
  const data = read();
  return data.settlements
    .filter((s) => s.chatId === chatId)
    .sort((a, b) => new Date(b.settledAt) - new Date(a.settledAt))
    .slice(0, limit);
}

function listUnsettled(chatId, limit = 20) {
  return getUnsettled(chatId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, limit);
}

function getSumByPerson(chatId) {
  return buildByPerson(getUnsettled(chatId), true);
}

function getExpense(chatId, id) {
  const data = read();
  const needle = String(id || "").trim().replace(/^#/, "");
  return data.expenses.find((e) =>
    e.chatId === chatId && needle.length >= 4 &&
    (String(e.id) === needle || String(e.id).startsWith(needle) || String(e.id).endsWith(needle))
  ) || null;
}

function deleteLast(chatId, userId) {
  const data = read();
  const idx = data.expenses.findLastIndex(
    (e) => e.chatId === chatId && !e.settled && String(e.userId) === String(userId)
  );
  if (idx === -1) return null;
  const removed = data.expenses.splice(idx, 1)[0];
  write(data);
  return removed;
}

/** Delete one unsettled, untouched entry by id (used by the 🗑 button on each log message). */
function deleteById(chatId, id) {
  const data = read();
  const idx = data.expenses.findIndex((e) => e.chatId === chatId && String(e.id) === String(id));
  if (idx === -1) return { error: "NOT_FOUND" };
  const e = data.expenses[idx];
  if (e.settled || (Number(e.paidAmount) || 0) > EPS) return { error: "ALREADY_SETTLED", record: e };
  const removed = data.expenses.splice(idx, 1)[0];
  write(data);
  return { removed };
}

/**
 * Debt ledger: every owed entry (+) and every repayment (−) in time order,
 * with the running balance owed after each line. Income records are excluded.
 */
function getLedger(chatId) {
  const data = read();
  const byId = new Map(data.expenses.map((e) => [e.id, e]));
  const events = [];

  for (const e of data.expenses) {
    if (e.chatId !== chatId || e.isIncome) continue;
    events.push({
      type: "owed",
      at: e.createdAt,
      currency: e.currency,
      amount: Number(e.originalAmount ?? e.amount) || 0,
      note: e.note,
      category: e.category,
      userName: e.userName,
      id: e.id,
    });
  }

  for (const s of data.settlements) {
    if (s.chatId !== chatId) continue;
    const paid = { USD: 0, KHR: 0 };
    const items = [];
    for (const a of s.allocations || []) {
      const e = byId.get(a.id);
      if (!e || e.isIncome) continue;
      paid[e.currency] += Number(a.applied) || 0;
      items.push({ note: a.note, applied: Number(a.applied) || 0, currency: e.currency, fullySettled: a.fullySettled });
    }
    for (const c of ["USD", "KHR"]) {
      if (paid[c] <= EPS) continue;
      events.push({
        type: s.type === "partial" ? "partial" : "full",
        at: s.settledAt,
        currency: c,
        amount: roundAmount(paid[c], c),
        items: items.filter((i) => i.currency === c),
        id: s.id,
      });
    }
  }

  events.sort((a, b) => new Date(a.at) - new Date(b.at) || (a.type === "owed" ? -1 : 1));

  const balance = { USD: 0, KHR: 0 };
  for (const ev of events) {
    balance[ev.currency] = roundAmount(balance[ev.currency] + (ev.type === "owed" ? ev.amount : -ev.amount), ev.currency);
    ev.balance = { ...balance };
  }

  const totals = { owed: { USD: 0, KHR: 0 }, repaid: { USD: 0, KHR: 0 } };
  for (const ev of events) {
    if (ev.type === "owed") totals.owed[ev.currency] += ev.amount;
    else totals.repaid[ev.currency] += ev.amount;
  }

  return { events, balance, totals };
}

/** All entries for one local calendar day, oldest first. */
function getEntriesForDate(chatId, dateKey, timezone = "Asia/Phnom_Penh") {
  const data = read();
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  return data.expenses
    .filter((e) => {
      if (e.chatId !== chatId) return false;
      const o = Object.fromEntries(formatter.formatToParts(new Date(e.createdAt)).map((p) => [p.type, p.value]));
      return `${o.year}-${o.month}-${o.day}` === dateKey;
    })
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}

/** Reporting data using a local calendar date/month in the supplied IANA timezone. */
function getReport(chatId, period, timezone = "Asia/Phnom_Penh") {
  const data = read();
  const key = String(period || "");
  const monthMode = /^\d{4}-\d{2}$/.test(key);
  const dateMode = /^\d{4}-\d{2}-\d{2}$/.test(key);
  if (!monthMode && !dateMode) return { expenses: { USD: 0, KHR: 0 }, income: { USD: 0, KHR: 0 }, net: { USD: 0, KHR: 0 }, transactions: 0, byPerson: [] };

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const rows = data.expenses.filter((e) => {
    if (e.chatId !== chatId) return false;
    const parts = formatter.formatToParts(new Date(e.createdAt));
    const obj = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const localKey = `${obj.year}-${obj.month}-${obj.day}`;
    return monthMode ? localKey.startsWith(key) : localKey === key;
  });

  const expenses = { USD: 0, KHR: 0 };
  const income = { USD: 0, KHR: 0 };
  const byPerson = {};
  const byCategory = {};
  let transactions = 0;

  for (const e of rows) {
    transactions += 1;
    const amount = Number(e.originalAmount ?? e.amount) || 0;
    const keyPerson = e.userName || "Unknown";
    if (!byPerson[keyPerson]) byPerson[keyPerson] = { userName: keyPerson, totals: { USD: 0, KHR: 0 }, count: 0 };
    if (e.isIncome) {
      income[e.currency] += amount;
      byPerson[keyPerson].totals[e.currency] -= amount;
    } else {
      expenses[e.currency] += amount;
      byPerson[keyPerson].totals[e.currency] += amount;
    }
    byPerson[keyPerson].count += 1;

    if (!e.isIncome) {
      const category = e.category || "Other";
      if (!byCategory[category]) byCategory[category] = { category, totals: { USD: 0, KHR: 0 }, count: 0 };
      byCategory[category].totals[e.currency] += amount;
      byCategory[category].count += 1;
    }
  }

  return {
    expenses,
    income,
    net: { USD: expenses.USD - income.USD, KHR: expenses.KHR - income.KHR },
    transactions,
    byPerson: Object.values(byPerson).sort((a, b) => b.totals.USD - a.totals.USD),
    byCategory: Object.values(byCategory).sort((a, b) => (b.totals.USD + b.totals.KHR) - (a.totals.USD + a.totals.KHR)),
  };
}

module.exports = {
  setBackend,
  stateBucket,
  addExpense,
  getUnsettled,
  getSumUnsettled,
  getSummary,
  getSumByPerson,
  settle,
  partialSettle,
  undoLastPartialSettle,
  getHistory,
  listUnsettled,
  getExpense,
  getReport,
  deleteLast,
  deleteById,
  getEntriesForDate,
  getLedger,
};
