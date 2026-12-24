async function sendTelegramAlert(text, targetChatId) {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  const rawChatIds = targetChatId || process.env.TELEGRAM_CHAT_ID || '';
  const chatIds = String(rawChatIds)
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (!token || chatIds.length === 0) return;

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  for (const chatId of chatIds) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: text.slice(0, 4000),
        }),
      });
      if (!res.ok) {
        console.error('Telegram alert failed:', res.status, await res.text());
      }
    } catch (err) {
      const detail = err.cause ? `${err.message} (${err.cause.code || err.cause.message})` : err.message;
      console.error('Telegram alert error:', detail);
    }
  }
}

module.exports = { sendTelegramAlert };
