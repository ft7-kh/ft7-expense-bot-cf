// store-file.js — Node storage backend: data/store.json on disk (local dev, Railway volume).
const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "store.json");
const memoryState = {};

function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify({ expenses: [], settlements: [] }, null, 2));
  }
}

function write(data) {
  ensureStore();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function read() {
  ensureStore();
  const raw = fs.readFileSync(DB_FILE, "utf-8");
  try {
    return JSON.parse(raw);
  } catch (e) {
    fs.copyFileSync(DB_FILE, DB_FILE + `.corrupt.${Date.now()}`);
    const fresh = { expenses: [], settlements: [] };
    write(fresh);
    return fresh;
  }
}

module.exports = { read, write, state: () => memoryState };
