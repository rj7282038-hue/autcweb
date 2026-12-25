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
    console.log(
      'Telegram command listener skipped (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable /liveclas).'
    );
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

          await handleCommand(msg.text.trim(), monitor, chatId);
        }
      } catch (err) {
        const detail = err.cause
          ? `${err.message} (${err.cause.code || err.cause.message})`
          : err.message;
        console.error('Telegram polling error:', detail);
        await sleep(5000);
      }
    }
  }

  poll();
  console.log('Telegram command listener started (/liveclas, /lectures, /play, /status, /help).');
  return () => {
    running = false;
  };
}

async function handleCommand(text, monitor, chatId) {
  const parts = text.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const arg = parts.slice(1).join(' ').trim();

  if (cmd === '/help' || cmd === '/start') {
    await sendTelegramAlert(
      [
        'Commands:',
        '/liveclas - Live lectures ke names aur stream check karein',
        '/lectures - Aaj aur recent lectures date-wise dekhein',
        '/lectures today - Sirf aaj ke lectures dekhein',
        '/play <number> - Lecture play karke master.m3u8 link lein (aur video band karein)',
        '/status - Bot status dekhein',
      ].join('\n'),
      chatId
    );
    return;
  }

  if (cmd === '/liveclas' || cmd === '/liveclass') {
    await sendTelegramAlert('Checking website for live classes...', chatId);
    try {
      const result = await monitor.checkOnce();
      if (result.skipped) {
        await sendTelegramAlert('Check already in progress. Please wait a moment.', chatId);
      } else if (result.error) {
        await sendTelegramAlert(`Error: ${result.error}`, chatId);
      } else if (result.isLive) {
        const liveList = (result.lectures || []).filter((l) => l.isLive);
        const listText =
          liveList.length > 0
            ? `\n\nLive Lectures:\n${liveList
                .map((l, i) => `${i + 1}. ${l.title} (${l.date})`)
                .join('\n')}\n\nPlay & master.m3u8 ke liye bhejein: /play 1`
            : '';
        const streams =
          result.streamUrls && result.streamUrls.length > 0
            ? `\n\nStream (.m3u8) Links:\n${result.streamUrls.join('\n')}`
            : '';
        await sendTelegramAlert(
          `LIVE CLASS ACTIVE!\n${result.title}\n${result.url}${listText}${streams}`,
          chatId
        );
      } else {
        await sendTelegramAlert(
          `Abhi koi live class nahi chal rahi.\nLast checked: ${result.lastChecked}\nRecorded lectures dekhne ke liye /lectures bhejein.`,
          chatId
        );
      }
    } catch (err) {
      await sendTelegramAlert(`Check failed: ${err.message}`, chatId);
    }
    return;
  }

  if (cmd === '/lectures') {
    await sendTelegramAlert(
      arg ? `Lectures fetch ho rahe hain (filter: ${arg})...` : 'Date-wise lectures fetch ho rahe hain...',
      chatId
    );
    try {
      const res = await monitor.listLectures({ dateFilter: arg });
      if (res.error) {
        await sendTelegramAlert(`Error: ${res.error}`, chatId);
        return;
      }
      if (!res.lectures || res.lectures.length === 0) {
        await sendTelegramAlert(
          'Koi lecture card nahi mila. Apne batch page par jakar Extension se Sync karein, phir /lectures try karein.',
          chatId
        );
        return;
      }
      const lines = res.lectures.map(
        (l, idx) => `${idx + 1}. [${l.date}] ${l.isLive ? '🔴 ' : ''}${l.title}`
      );
      await sendTelegramAlert(
        `Lectures (${res.lectures.length}):\n\n${lines.join('\n')}\n\nKisi bhi video ka master.m3u8 link lene ke liye bhejein:\n/play <number> (ya sirf number bhejein)`,
        chatId
      );
    } catch (err) {
      await sendTelegramAlert(`Lectures fetch failed: ${err.message}`, chatId);
    }
    return;
  }

  const isBareNumber = /^\d+$/.test(cmd);
  if (cmd === '/play' || isBareNumber) {
    const num = isBareNumber ? Number(cmd) : Number(arg);
    if (!Number.isInteger(num) || num < 1) {
      await sendTelegramAlert('Use: /play 1 (lecture number dein)', chatId);
      return;
    }

    await sendTelegramAlert(`Lecture #${num} open karke master.m3u8 nikal raha hoon...`, chatId);
    try {
      const res = await monitor.playLecture(num);
      const links =
        res.masterUrls.length > 0
          ? res.masterUrls
          : res.fallbackUrls;

      if (links.length > 0) {
        await sendTelegramAlert(
          `✅ ${res.lecture.title}\n\n${
            res.masterUrls.length > 0 ? 'master.m3u8 Link:' : 'Stream (.m3u8) Link:'
          }\n${links.join('\n')}\n\n(Video server par close kar diya gaya hai.)`,
          chatId
        );
      } else {
        const dbg = res.debug
          ? `\n\nDebug:\nURL: ${res.debug.url}\nVideos: ${res.debug.videos}, Iframes: ${res.debug.iframes}\nRecent APIs:\n${(res.debug.recentRequests || []).join('\n')}`
          : '';
        await sendTelegramAlert(
          `Lecture "${res.lecture.title}" open hua par koi .m3u8 link capture nahi hua (video close kar diya gaya hai).${dbg}`,
          chatId
        );
      }
    } catch (err) {
      await sendTelegramAlert(`Play failed: ${err.message}`, chatId);
    }
    return;
  }

  if (cmd === '/status') {
    const st = monitor.getStatus(true);
    await sendTelegramAlert(
      `Bot Status:\nMonitoring: ${st.isMonitoring}\nLive Now: ${st.isLive}\nCached Lectures: ${st.cachedLectures}\nLast Checked: ${st.lastChecked || 'Never'}\nError: ${st.lastError || 'None'}`,
      chatId
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { startTelegramCommandListener };
