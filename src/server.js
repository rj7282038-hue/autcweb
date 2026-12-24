require('dns').setDefaultResultOrder('ipv4first');
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { saveSession, loadSession, getUpdates } = require('./storage');
const { ClassMonitor } = require('./monitor');
const { startTelegramCommandListener } = require('./telegramBot');

const app = express();
const port = Number(process.env.PORT || 3000);
const monitor = new ClassMonitor();

app.use(cors());
app.use(express.json({ limit: '2mb' }));

function requireSecret(req, res, next) {
  const configured = process.env.BOT_SECRET;
  if (!configured) return next();
  const provided = req.headers['x-bot-secret'];
  if (provided !== configured) {
    return res.status(401).json({ error: 'Invalid or missing x-bot-secret header' });
  }
  return next();
}

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'live-class-bot', uptime: process.uptime() });
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

app.get('/api/status', requireSecret, async (_req, res) => {
  const session = await loadSession();
  res.json(monitor.getStatus(Boolean(session && session.targetUrl)));
});

app.post('/api/session', requireSecret, async (req, res) => {
  const {
    targetUrl,
    cookies = [],
    localStorage = {},
    sessionStorage = {},
    userAgent,
  } = req.body || {};
  if (!targetUrl) {
    return res.status(400).json({ error: 'targetUrl is required' });
  }
  await saveSession({ targetUrl, cookies, localStorage, sessionStorage, userAgent });
  res.json({ ok: true, message: 'Session synced to bot server' });
});

app.post('/api/monitor/start', requireSecret, async (_req, res) => {
  const session = await loadSession();
  if (!session || !session.targetUrl) {
    return res.status(400).json({ error: 'Sync a website session first' });
  }
  monitor.start();
  res.json({ ok: true, status: monitor.getStatus(true) });
});

app.post('/api/monitor/stop', requireSecret, async (_req, res) => {
  monitor.stop();
  const session = await loadSession();
  res.json({ ok: true, status: monitor.getStatus(Boolean(session && session.targetUrl)) });
});

app.post('/api/check-now', requireSecret, async (_req, res) => {
  try {
    const result = await monitor.checkOnce();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/updates', requireSecret, async (_req, res) => {
  const updates = await getUpdates();
  res.json({ updates });
});

app.listen(port, async () => {
  console.log(`Live Class Bot server listening on port ${port}`);
  startTelegramCommandListener(monitor);
  const session = await loadSession();
  if (session && session.targetUrl) {
    console.log('Saved session found, starting background monitor...');
    monitor.start();
  }
});
