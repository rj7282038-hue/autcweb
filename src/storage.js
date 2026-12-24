const fs = require('fs/promises');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SESSION_FILE = path.join(DATA_DIR, 'session.json');
const UPDATES_FILE = path.join(DATA_DIR, 'updates.json');
const MAX_UPDATES = 100;

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function readJson(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

async function writeJson(filePath, data) {
  await ensureDataDir();
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

async function saveSession(sessionData) {
  await writeJson(SESSION_FILE, {
    ...sessionData,
    updatedAt: new Date().toISOString(),
  });
}

async function loadSession() {
  return readJson(SESSION_FILE, null);
}

async function getUpdates() {
  return readJson(UPDATES_FILE, []);
}

async function addUpdate(entry) {
  const updates = await getUpdates();
  const next = [
    {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      ...entry,
    },
    ...updates,
  ].slice(0, MAX_UPDATES);

  await writeJson(UPDATES_FILE, next);
  return next[0];
}

module.exports = {
  saveSession,
  loadSession,
  getUpdates,
  addUpdate,
};
