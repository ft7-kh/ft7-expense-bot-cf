// worker/d1-store.js — keeps the bot's JSON document in D1.
// Split into chunks so it can grow past D1's 2 MB per-row limit; saved in one atomic batch.

const CHUNK_CHARS = 250000;
let tableReady = false;

async function ensureTable(db) {
  if (tableReady) return;
  await db.prepare("CREATE TABLE IF NOT EXISTS store_chunks (idx INTEGER PRIMARY KEY, data TEXT NOT NULL)").run();
  tableReady = true;
}

async function loadRaw(db) {
  await ensureTable(db);
  const { results } = await db.prepare("SELECT data FROM store_chunks ORDER BY idx").all();
  return results.map((r) => r.data).join("");
}

function parse(raw) {
  if (!raw) return { expenses: [], settlements: [] };
  return JSON.parse(raw);
}

async function saveRaw(db, raw) {
  await ensureTable(db);
  const stmts = [db.prepare("DELETE FROM store_chunks")];
  for (let i = 0, idx = 0; i < raw.length; i += CHUNK_CHARS, idx += 1) {
    stmts.push(db.prepare("INSERT INTO store_chunks (idx, data) VALUES (?, ?)").bind(idx, raw.slice(i, i + CHUNK_CHARS)));
  }
  await db.batch(stmts);
}

/** db.js backend that works on one in-memory copy for the length of a single update. */
function memoryBackend(data) {
  let current = data;
  return {
    read: () => current,
    write: (next) => { current = next; },
    state: () => {
      if (!current.state || typeof current.state !== "object") current.state = {};
      return current.state;
    },
    get data() { return current; },
  };
}

module.exports = { loadRaw, saveRaw, parse, memoryBackend };
