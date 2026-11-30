// Worker smoke test: runs the real Worker in workerd (wrangler dev, local D1) against a fake Telegram API.
// Run: npm run test:worker
const http = require("http");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const TG_PORT = 8790, W_PORT = 8787, SECRET = "test-secret";
const calls = [];
let msgId = 5000;

const tg = http.createServer((req, res) => {
  if (req.url.startsWith("/file/")) { calls.push({ method: "download", params: {} }); res.end(Buffer.from([0xff, 0xd8, 0xff])); return; }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const method = req.url.split("/").pop();
    const params = body ? JSON.parse(body) : {};
    calls.push({ method, params });
    let result = true;
    if (method === "sendMessage") result = { message_id: ++msgId, chat: { id: params.chat_id }, text: params.text };
    if (method === "editMessageText") result = { message_id: params.message_id };
    if (method === "setWebhook") result = true;
    if (method === "getFile") result = { file_id: params.file_id, file_path: "photos/slip.jpg" };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, result }));
  });
}).listen(TG_PORT);

const stateDir = path.join(ROOT, ".wrangler", "smoke-state");
fs.rmSync(stateDir, { recursive: true, force: true });
fs.writeFileSync(path.join(ROOT, ".dev.vars"), `TELEGRAM_BOT_TOKEN=123:fake\nWEBHOOK_SECRET=${SECRET}\nTELEGRAM_API_BASE=http://127.0.0.1:${TG_PORT}\n`);

let worker;
function startWorker() {
  return new Promise((resolve, reject) => {
    worker = spawn("npx", ["wrangler", "dev", "--local", "--port", String(W_PORT), "--persist-to", stateDir, "--ip", "127.0.0.1"], { cwd: ROOT, detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" } });
    let log = "";
    const t = setTimeout(() => reject(new Error("wrangler dev did not start:\n" + log)), 90000);
    const onData = (d) => { log += d; if (/Ready on/.test(log)) { clearTimeout(t); setTimeout(resolve, 500); } };
    worker.stdout.on("data", onData);
    worker.stderr.on("data", onData);
    worker.__log = () => log;
  });
}
function stopWorker() {
  return new Promise((r) => {
    if (!worker || worker.exitCode !== null) return r();
    worker.on("exit", () => r());
    try { process.kill(-worker.pid, "SIGINT"); } catch {}
    setTimeout(() => { try { process.kill(-worker.pid, "SIGKILL"); } catch {} r(); }, 5000);
  });
}

const base = `http://127.0.0.1:${W_PORT}`;
let updateId = 100;
const GROUP = -100777, AT = { id: 1, first_name: "At" };
async function post(update, secret = SECRET) {
  return fetch(`${base}/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(update) });
}
async function say(text) {
  const before = calls.length;
  const u = { update_id: ++updateId, message: { message_id: ++msgId, chat: { id: GROUP, type: "group" }, from: AT, date: 0, text } };
  await post(u);
  return { out: calls.slice(before), update: u };
}
async function tap(data) {
  const before = calls.length;
  await post({ update_id: ++updateId, callback_query: { id: "cb" + updateId, from: AT, data, message: { message_id: 1, chat: { id: GROUP } } } });
  return calls.slice(before);
}
const texts = (out) => out.filter((c) => c.params.text).map((c) => c.params.text).join("\n---\n");

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: !!ok, detail: ok ? "" : detail });

setTimeout(() => { console.log('❌ smoke test timed out'); process.exit(1); }, 240000).unref();

(async () => {
  try {
    await startWorker();

    check("health check", (await (await fetch(base + "/")).text()).includes("running"));
    check("webhook rejects wrong secret", (await post({ update_id: 1 }, "nope")).status === 401);
    check("export rejects missing key", (await fetch(base + "/export")).status === 401);

    let r = await say("5.50 lunch");
    check("text entry replies once", r.out.filter((c) => c.method === "sendMessage").length === 1, texts(r.out));
    check("entry shows amount", texts(r.out).includes("$5.50"), texts(r.out));

    r = await say("20000 riel taxi");
    check("KHR entry", texts(r.out).includes("៛20,000"), texts(r.out));

    // Duplicate delivery of the same update must not log twice
    const before = calls.length;
    await post(r.update);
    check("duplicate update ignored", calls.length === before, texts(calls.slice(before)));

    let exp = await (await fetch(`${base}/export?key=${SECRET}`)).json();
    check("D1 has 2 entries", exp.expenses.length === 2, JSON.stringify(exp.expenses.length));

    // Partial settle: button tap and typed amount are two separate requests (state saved in D1)
    let out = await tap("action_partial_settle");
    const partialPrompt = texts(out);
    r = await say("2.50 USD");
    check("partial settle across requests", /2\.50|\$3\.00/.test(texts(r.out)), partialPrompt + "\n===\n" + texts(r.out));

    exp = await (await fetch(`${base}/export?key=${SECRET}`)).json();
    const lunch = exp.expenses.find((e) => e.note === "lunch");
    check("partial payment saved", lunch && lunch.remainingAmount === 3 && lunch.paidAmount === 2.5, JSON.stringify(lunch));

    out = (await say("/log")).out;
    check("/log statement works", texts(out).includes("STATEMENT"), texts(out));

    // Restart the Worker: data must survive (persisted in D1)
    await stopWorker();
    await startWorker();
    exp = await (await fetch(`${base}/export?key=${SECRET}`)).json();
    check("data survives restart", exp.expenses.length === 2, String(exp.expenses.length));

    // Import refuses to overwrite, accepts with force
    const imp = { expenses: [{ id: "old-1", chatId: GROUP, amount: 10, currency: "USD", note: "imported", createdAt: "2026-10-01T00:00:00.000Z", settled: false }], settlements: [] };
    let res = await fetch(`${base}/import?key=${SECRET}`, { method: "POST", body: JSON.stringify(imp) });
    check("import refuses overwrite", res.status === 409);
    res = await fetch(`${base}/import?key=${SECRET}&force=1`, { method: "POST", body: JSON.stringify(imp) });
    check("import with force", res.status === 200, await res.text());
    r = await say("/sum");
    check("imported (old-format) data used", texts(r.out).includes("$10.00"), texts(r.out));
    r = await say("1 coffee");
    check("logging after import (no dup-skip)", texts(r.out).includes("$1.00"), texts(r.out));

    // Slip photo: downloads the file; local dev has no Workers AI, so the bot must fall back politely
    let before2 = calls.length;
    await post({ update_id: ++updateId, message: { message_id: ++msgId, chat: { id: GROUP }, from: AT, date: 0, photo: [{ file_id: "small" }, { file_id: "big" }] } });
    const pc = calls.slice(before2);
    check("photo: fetches largest file", pc.some((c) => c.method === "getFile" && c.params.file_id === "big") && pc.some((c) => c.method === "download"), JSON.stringify(pc.map((c) => c.method)));
    check("photo: graceful message when OCR unavailable", texts(pc).includes("type the amount manually"), texts(pc));

    // setWebhook
    res = await (await fetch(`${base}/setup?key=${SECRET}`)).json();
    const sw = calls.filter((c) => c.method === "setWebhook").pop();
    check("setup calls setWebhook with secret + max_connections 1", sw && sw.params.secret_token === SECRET && sw.params.max_connections === 1 && sw.params.url.endsWith("/webhook"), JSON.stringify(sw));
  } catch (e) {
    results.push({ name: "threw", ok: false, detail: e.stack + "\n" + (worker && worker.__log ? worker.__log().slice(-3000) : "") });
  } finally {
    if (worker) await stopWorker();
    tg.close();
    fs.rmSync(path.join(ROOT, ".dev.vars"), { force: true });
    for (const t of results) console.log(`${t.ok ? "✅" : "❌"} ${t.name}${t.ok ? "" : "\n   " + t.detail}`);
    const passed = results.filter((t) => t.ok).length;
    console.log(`\n${passed}/${results.length} worker checks passed`);
    process.exit(passed === results.length ? 0 : 1);
  }
})();
