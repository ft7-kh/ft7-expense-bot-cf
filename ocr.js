// ocr.js — reads text off invoice/slip photos, guesses the amount, and detects currency (USD / KHR).

const Tesseract = require("tesseract.js");

// Keywords that usually sit next to the real total on receipts/bank slips
// (English + Khmer). Lines containing these are preferred when guessing amount.
const TOTAL_KEYWORDS = [
  "total",
  "grand total",
  "amount",
  "amount due",
  "paid",
  "សរុប", // total
  "ត្រូវបង់", // amount to pay
  "ចំនួន", // amount
];

const RIEL_MARKERS = ["៛", "khr", "riel"];
const USD_MARKERS = ["$", "usd", "us$", "dollar"];

/**
 * When no explicit currency tag is given, guess by size: everyday USD cash
 * amounts in Cambodia rarely reach four digits, while Riel almost always does
 * (~4,000 KHR = $1). So an untagged 20000 is read as Riel, not $20,000.
 */
function guessCurrencyByMagnitude(amount) {
  return amount >= 1000 ? "KHR" : "USD";
}

/**
 * Run OCR on an image buffer and return raw text.
 */
async function extractText(imageBuffer) {
  const {
    data: { text },
  } = await Tesseract.recognize(imageBuffer, "eng");
  return text || "";
}

/**
 * Detect which currency a chunk of text is talking about.
 * Defaults to null if no marker found (caller decides the fallback).
 */
function detectCurrency(text) {
  const lower = text.toLowerCase();
  const hasRiel = RIEL_MARKERS.some((m) => lower.includes(m));
  const hasUsd = USD_MARKERS.some((m) => lower.includes(m));
  if (hasRiel && !hasUsd) return "KHR";
  if (hasUsd && !hasRiel) return "USD";
  if (hasUsd && hasRiel) return "MIXED"; // caller should look closer (e.g. per-line)
  return null;
}

/**
 * Pull the most likely amount + currency out of OCR'd receipt text.
 * Strategy:
 *  1. Look at lines containing total/amount keywords, grab the number + currency on that line.
 *  2. If none found, fall back to the largest plausible number in the whole text,
 *     with currency detected from the whole text (defaulting to USD).
 * Returns { amount, currency } or null.
 */
function guessAmount(text, defaultCurrency = null) {
  const lines = text.split(/\r?\n/);
  const numberPattern = /[\d][\d,]*\.?\d{0,2}/g;

  const parseNum = (raw) => {
    const cleaned = raw.replace(/,/g, "");
    const val = parseFloat(cleaned);
    return Number.isFinite(val) ? val : null;
  };

  // Pass 1: keyword lines
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (TOTAL_KEYWORDS.some((kw) => lower.includes(kw))) {
      const matches = line.match(numberPattern);
      if (matches && matches.length) {
        const nums = matches.map(parseNum).filter((n) => n !== null && n > 0);
        if (nums.length) {
          const lineCurrency = detectCurrency(line);
          const amount = Math.max(...nums);
          const currency =
            lineCurrency && lineCurrency !== "MIXED"
              ? lineCurrency
              : defaultCurrency || guessCurrencyByMagnitude(amount);
          return { amount, currency };
        }
      }
    }
  }

  // Pass 2: largest plausible number anywhere in the text
  const allMatches = text.match(numberPattern);
  if (allMatches && allMatches.length) {
    const nums = allMatches.map(parseNum).filter((n) => n !== null && n > 0);
    if (nums.length) {
      const wholeCurrency = detectCurrency(text);
      const amount = Math.max(...nums);
      const currency =
        wholeCurrency && wholeCurrency !== "MIXED"
          ? wholeCurrency
          : defaultCurrency || guessCurrencyByMagnitude(amount);
      return { amount, currency };
    }
  }

  return null;
}

/**
 * Parse a manually typed message like:
 *   "5.50 lunch"          -> USD (default), 5.50, "lunch"
 *   "$5.50 lunch"         -> USD
 *   "5.50 usd lunch"      -> USD
 *   "20000 riel taxi"     -> KHR
 *   "20000៛ taxi"         -> KHR
 *   "20000r taxi"         -> KHR
 * Returns { amount, currency, note } or null if no leading number found.
 */
function parseTextExpense(message, defaultCurrency = null) {
  const trimmed = message.trim();

  // Leading currency symbol, e.g. "$5.50 lunch" or "៛20000 taxi"
  const leadingSymbolMatch = trimmed.match(/^([$៛])\s*(\d[\d,]*\.?\d{0,2})\s*(.*)$/);
  if (leadingSymbolMatch) {
    const amount = parseFloat(leadingSymbolMatch[2].replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const currency = leadingSymbolMatch[1] === "៛" ? "KHR" : "USD";
    return { amount, currency, note: leadingSymbolMatch[3].trim() };
  }

  // Number first, then optional currency word/symbol, then note
  const match = trimmed.match(
    /^(\d[\d,]*\.?\d{0,2})\s*(usd|us\$|\$|riel|khr|៛|r)?\s*(.*)$/i
  );
  if (!match) return null;

  const amount = parseFloat(match[1].replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const marker = (match[2] || "").toLowerCase();
  let currency = defaultCurrency || guessCurrencyByMagnitude(amount);
  if (["usd", "us$", "$"].includes(marker)) currency = "USD";
  else if (["riel", "khr", "៛", "r"].includes(marker)) currency = "KHR";

  const note = match[3].trim();
  return { amount, currency, note };
}

/**
 * Parse Cambodian KHQR bank notifications like:
 * "Received 190,000 KHR from VAN LIDA/100003385463,Foreign Trade Bank of Cambodia by KHQR,on 25-Aug-2026 07:20AM, at SOKKHAK AQUA PARADISE , STAND:0000982714 (Hash. ea2f5a1e). Purpose: Bakong Wallet Desc"
 * "Received 10.00 USD from SOVANDAROTH CHUM,ABA Bank by KHQR,on 25-Aug-2026 08:17AM, at SOKKHAK AQUA PARADISE , STAND:0000982714 (Hash. cb442471)."
 */
function parseBankNotification(message) {
  const trimmed = message.trim();
  if (!/^Received\s+/i.test(trimmed)) return null;

  // Extract amount and currency
  const amountMatch = trimmed.match(/Received\s+([\d,]+(?:\.\d+)?)\s+(KHR|USD)/i);
  if (!amountMatch) return null;
  const amount = parseFloat(amountMatch[1].replace(/,/g, ""));
  const currency = amountMatch[2].toUpperCase();
  if (!Number.isFinite(amount) || amount <= 0) return null;

  // Extract sender name (after "from", before comma or "by")
  const fromMatch = trimmed.match(/from\s+([^,/]+)/i);
  const sender = fromMatch ? fromMatch[1].trim() : "Unknown";

  // Extract purpose if present
  const purposeMatch = trimmed.match(/Purpose:\s*(.+)/i);
  const purpose = purposeMatch ? purposeMatch[1].trim() : null;

  // Extract location
  const atMatch = trimmed.match(/at\s+([^,]+)/i);
  const location = atMatch ? atMatch[1].trim() : null;

  let note = `Received from ${sender}`;
  if (purpose) note += ` — ${purpose}`;
  if (location) note += ` at ${location}`;

  return { amount, currency, note, isIncome: true };
}

module.exports = { extractText, guessAmount, parseTextExpense, parseBankNotification, detectCurrency };
