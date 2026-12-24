const { chromium } = require('playwright');
const { loadSession, addUpdate } = require('./storage');
const { sendTelegramAlert } = require('./notifier');

class ClassMonitor {
  constructor() {
    this.timer = null;
    this.isChecking = false;
    this.lastSnapshot = '';
    this.notifiedExpiry = false;
    this.sentStreamUrls = new Set();
    this.state = {
      isMonitoring: false,
      isLive: false,
      lastChecked: null,
      lastError: null,
      targetUrl: null,
      streamUrls: [],
    };
  }

  getStatus(hasSession) {
    return { ...this.state, hasSession };
  }

  start() {
    if (this.state.isMonitoring) return;
    const intervalMs = Math.max(15, Number(process.env.POLL_INTERVAL_SECONDS || 60)) * 1000;
    this.state.isMonitoring = true;
    this.state.lastError = null;
    this.notifiedExpiry = false;

    this.checkOnce().catch((err) => {
      this.state.lastError = err.message;
    });
    this.timer = setInterval(() => {
      this.checkOnce().catch((err) => {
        this.state.lastError = err.message;
      });
    }, intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.state.isMonitoring = false;
  }

  async checkOnce() {
    if (this.isChecking) return { skipped: true };
    this.isChecking = true;
    let browser;

    try {
      const session = await loadSession();
      if (!session || !session.targetUrl) {
        throw new Error('No session synced yet. Use the Chrome Extension to sync your login.');
      }

      this.state.targetUrl = session.targetUrl;
      browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });

      const context = await browser.newContext({
        userAgent:
          session.userAgent ||
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      });

      if (Array.isArray(session.cookies) && session.cookies.length > 0) {
        await context.addCookies(normalizeCookies(session.cookies));
      }

      const origin = new URL(session.targetUrl).origin;
      const lsData = session.localStorage || {};
      const ssData = session.sessionStorage || {};

      if (Object.keys(lsData).length > 0 || Object.keys(ssData).length > 0) {
        await context.addInitScript(
          ({ expectedOrigin, lsEntries, ssEntries }) => {
            if (window.location.origin !== expectedOrigin) return;
            for (const [k, v] of Object.entries(lsEntries)) {
              try {
                window.localStorage.setItem(k, v);
              } catch (_) {}
            }
            for (const [k, v] of Object.entries(ssEntries)) {
              try {
                window.sessionStorage.setItem(k, v);
              } catch (_) {}
            }
          },
          { expectedOrigin: origin, lsEntries: lsData, ssEntries: ssData }
        );
      }

      const capturedStreams = new Set();
      const attachNetworkListener = (targetPage) => {
        targetPage.on('request', (req) => {
          const url = req.url();
          if (/\.m3u8(\?|$)/i.test(url)) {
            capturedStreams.add(url);
          }
        });
      };

      context.on('page', (newPage) => {
        attachNetworkListener(newPage);
      });

      const page = await context.newPage();
      attachNetworkListener(page);

      await page.goto(session.targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(3000);

      const liveSelector = (process.env.LIVE_INDICATOR_SELECTOR || '').trim();
      const contentSelector = (process.env.CONTENT_SELECTOR || '').trim();

      const result = await page.evaluate(
        ({ liveSel, contentSel }) => {
          const url = window.location.href;
          const bodyText = (document.body?.innerText || '').trim();

          const isLoginScreen =
            /\/login/i.test(url) ||
            /\b(enter your mobile number|continue with mobile|login to your account)\b/i.test(
              bodyText
            );

          let isLive = false;
          if (!isLoginScreen) {
            if (liveSel) {
              isLive = Boolean(document.querySelector(liveSel));
            } else {
              const actionEls = Array.from(
                document.querySelectorAll('button, a, span, div[class*="live" i], div[class*="Live"]')
              );
              isLive = actionEls.some((el) => {
                const txt = (el.innerText || '').trim();
                return /^(live|live now|join|join now|join class|ongoing|watch live)$/i.test(txt);
              });
              if (!isLive) {
                isLive = /\b(live now|join live class|class is live|ongoing class)\b/i.test(
                  bodyText
                );
              }
            }
          }

          const contentEl = contentSel ? document.querySelector(contentSel) : document.body;
          const extractedText = (contentEl?.innerText || '').trim();

          return {
            title: document.title || 'Aspire MCA',
            url,
            isLoginScreen,
            isLive,
            extractedText: extractedText.slice(0, 8000),
          };
        },
        { liveSel: liveSelector, contentSel: contentSelector }
      );

      if (result.isLoginScreen) {
        const msg = 'Session expired on aspiremca.com. Open Chrome Extension and click Sync again.';
        this.state.isLive = false;
        this.state.streamUrls = [];
        this.state.lastChecked = new Date().toISOString();
        this.state.lastError = msg;
        if (!this.notifiedExpiry) {
          this.notifiedExpiry = true;
          await addUpdate({
            type: 'SESSION_EXPIRED',
            title: result.title,
            url: result.url,
            text: msg,
          });
          await sendTelegramAlert(`[SESSION_EXPIRED] ${msg}`);
        }
        return { ok: false, error: msg, ...this.state };
      }

      // If live class is detected, click Join and wait for .m3u8 stream request in network tab
      if (result.isLive) {
        const joinBtn = await findJoinButton(page);
        if (joinBtn) {
          const popupPromise = context.waitForEvent('page', { timeout: 6000 }).catch(() => null);
          await joinBtn.click({ force: true }).catch(() => {});
          const popupPage = await popupPromise;
          if (popupPage) {
            await popupPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          }
          await page.waitForTimeout(7000);
        } else {
          await page.waitForTimeout(4000);
        }
      }

      const streamUrls = sortStreams([...capturedStreams]);
      this.notifiedExpiry = false;
      const wasLive = this.state.isLive;
      this.state.isLive = result.isLive;
      this.state.streamUrls = streamUrls;
      this.state.lastChecked = new Date().toISOString();
      this.state.lastError = null;

      const newStreams = streamUrls.filter((u) => !this.sentStreamUrls.has(u));
      const diffText = extractNewLines(this.lastSnapshot, result.extractedText);
      const wentLive = !wasLive && result.isLive;

      if (wentLive || newStreams.length > 0 || (result.isLive && diffText)) {
        for (const u of newStreams) this.sentStreamUrls.add(u);
        const streamSection =
          streamUrls.length > 0 ? `\n\nStream (.m3u8) Links:\n${streamUrls.join('\n')}` : '';
        const summaryText =
          (diffText || `Live class detected on ${result.title}`) + streamSection;

        const saved = await addUpdate({
          type: wentLive ? 'CLASS_STARTED' : newStreams.length > 0 ? 'STREAM_FOUND' : 'CONTENT_UPDATE',
          title: result.title,
          url: result.url,
          streamUrls,
          text: summaryText.slice(0, 2000),
        });

        await sendTelegramAlert(
          `[${saved.type}] ${result.title}\n${result.url}\n\n${saved.text}`
        );
      }

      this.lastSnapshot = result.extractedText;
      return {
        ok: true,
        title: result.title,
        url: result.url,
        preview: result.extractedText,
        ...this.state,
      };
    } catch (err) {
      this.state.lastChecked = new Date().toISOString();
      this.state.lastError = err.message;
      throw err;
    } finally {
      if (browser) await browser.close();
      this.isChecking = false;
    }
  }
}

async function findJoinButton(page) {
  const customJoinSel = (process.env.JOIN_BUTTON_SELECTOR || '').trim();
  if (customJoinSel) {
    const el = page.locator(customJoinSel).first();
    if ((await el.count()) > 0) return el;
  }

  const candidates = page.locator('button, a, [role="button"]');
  const count = await candidates.count();
  for (let i = 0; i < count; i++) {
    const el = candidates.nth(i);
    const txt = ((await el.innerText().catch(() => '')) || '').trim();
    if (/^(join|join now|join class|watch live|join live)$/i.test(txt)) {
      return el;
    }
  }
  return null;
}

function sortStreams(urls) {
  return urls.sort((a, b) => {
    const score = (u) => {
      if (/720p/i.test(u)) return 3;
      if (/1080p/i.test(u)) return 4;
      if (/master\.m3u8/i.test(u)) return 2;
      if (/480p/i.test(u)) return 1;
      return 0;
    };
    return score(b) - score(a);
  });
}

function normalizeCookies(cookies) {
  return cookies.map((c) => {
    const normalized = {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
    };
    if (c.expirationDate) {
      normalized.expires = Math.floor(c.expirationDate);
    }
    if (c.sameSite === 'no_restriction') normalized.sameSite = 'None';
    else if (c.sameSite === 'lax') normalized.sameSite = 'Lax';
    else if (c.sameSite === 'strict') normalized.sameSite = 'Strict';
    return normalized;
  });
}

function extractNewLines(prevText, nextText) {
  if (!nextText) return '';
  if (!prevText) return nextText;
  const prevSet = new Set(prevText.split('\n').map((l) => l.trim()).filter(Boolean));
  const added = nextText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !prevSet.has(l));
  return added.join('\n');
}

module.exports = { ClassMonitor };
