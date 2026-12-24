const { sendTelegramAlert } = require('./notifier');

function startTelegramCommandListener(monitor) {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  const rawChatIds = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  const allowedChatIds = new Set(
    rawChatIds
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  );

  if (!token || allowedChatIds.size === 0) {
    console.log('Telegram command listener skipped (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable /liveclas).');
    return;
  }

  let offset = 0;
  let running = true;

  async function poll() {
    while (running) {
      try {
        const res = await fetch(
          `https://api.telegram.org/bot${token}/getUpdates?timeout=25&offset=${offset}`
        );
        if (!res.ok) {
          await sleep(5000);
          continue;
        }

        const data = await res.json();
        const updates = data.result || [];

        for (const update of updates) {
          offset = update.update_id + 1;
          const msg = update.message;
          if (!msg || !msg.text) continue;

          const chatId = String(msg.chat?.id || '');
          if (!allowedChatIds.has(chatId)) {
            console.log(
              `[Telegram] Ignored message from chatId ${chatId} (expected: ${[...allowedChatIds].join(', ')})`
            );
            continue;
          }

          const cmd = msg.text.trim().split(/\s+/)[0].toLowerCase();

          if (cmd === '/liveclas' || cmd === '/liveclass') {
            await sendTelegramAlert('Checking website for live class...');
            try {
              const result = await monitor.checkOnce();
              if (result.skipped) {
                await sendTelegramAlert('Check already in progress. Please wait a moment.');
              } else if (result.error) {
                await sendTelegramAlert(`Error: ${result.error}`);
              } else if (result.isLive) {
                const streams =
                  result.streamUrls && result.streamUrls.length > 0
                    ? `\n\nStream (.m3u8) Links:\n${result.streamUrls.join('\n')}`
                    : '\n\n(No .m3u8 stream link captured yet)';
                const preview = (result.preview || '').slice(0, 1000);
                await sendTelegramAlert(
                  `LIVE CLASS ACTIVE!\n${result.title}\n${result.url}${streams}\n\n${preview}`
                );
              } else {
                await sendTelegramAlert(
                  `Abhi koi live class nahi chal rahi.\nLast checked: ${result.lastChecked}\nURL: ${result.url || result.targetUrl}`
                );
              }
            } catch (err) {
              await sendTelegramAlert(`Check failed: ${err.message}`);
            }
          } else if (cmd === '/status') {
            const st = monitor.getStatus(true);
            await sendTelegramAlert(
              `Bot Status:\nMonitoring: ${st.isMonitoring}\nLive Now: ${st.isLive}\nLast Checked: ${st.lastChecked || 'Never'}\nError: ${st.lastError || 'None'}`
            );
          }
        }
      } catch (err) {
        const detail = err.cause ? `${err.message} (${err.cause.code || err.cause.message})` : err.message;
        console.error('Telegram polling error:', detail);
        await sleep(5000);
      }
    }
  }

  poll();
  console.log('Telegram command listener started (/liveclas, /status).');
  return () => {
    running = false;
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { startTelegramCommandListener };
