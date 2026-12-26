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
    this.lastLectures = [];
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
    return { ...this.state, hasSession, cachedLectures: this.lastLectures.length };
  }

  start() {
    if (this.state.isMonitoring) return;
    const rawInterval = process.env.POLL_INTERVAL_SECONDS;
    if (String(process.env.AUTO_MONITOR || '').toLowerCase() === 'false' || rawInterval === '0') {
      console.log('Auto background monitoring disabled (on-demand via /liveclas, /lectures, /play).');
      return;
    }
    const intervalMs = Math.max(60, Number(rawInterval || 300)) * 1000;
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

  async withSessionPage(onStreams) {
    const session = await loadSession();
    if (!session || !session.targetUrl) {
      throw new Error('No session synced yet. Use the Chrome Extension to sync your login.');
    }

    this.state.targetUrl = session.targetUrl;
    const browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--autoplay-policy=no-user-gesture-required',
      ],
    });

    const context = await browser.newContext({
      userAgent:
        session.userAgent ||
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    });

    // Block heavy video chunks (.ts), fonts, and 3rd-party trackers to save Render bandwidth
    await context.route('**/*', (route) => {
      const req = route.request();
      const type = req.resourceType();
      const url = req.url();
      if (
        type === 'font' ||
        type === 'media' ||
        /\.(ts|mp4|mp3|woff2?|ttf|otf)(\?|$)/i.test(url) ||
        /freshchat|clevertap|webengage|razorpay|googletagmanager|google-analytics/i.test(url)
      ) {
        return route.abort();
      }
      return route.continue();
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
    const recentRequests = [];
    const recordStream = (url) => {
      if (!url || !/\.m3u8(\?|$)/i.test(url)) return;
      capturedStreams.add(url);
      if (onStreams) onStreams(url, capturedStreams);
    };

    const attachNetworkListener = (targetPage) => {
      targetPage.on('request', (req) => {
        const reqUrl = req.url();
        const type = req.resourceType();
        if (type === 'xhr' || type === 'fetch' || type === 'media' || /\.m3u8/i.test(reqUrl)) {
          recentRequests.push(`${type}: ${reqUrl.slice(0, 120)}`);
          if (recentRequests.length > 15) recentRequests.shift();
        }
        recordStream(reqUrl);
      });
      targetPage.on('response', async (res) => {
        try {
          const resUrl = res.url();
          recordStream(resUrl);
          const ct = (res.headers()['content-type'] || '').toLowerCase();
          if (ct.includes('json') || ct.includes('mpegurl') || ct.includes('text/plain')) {
            const body = await res.text().catch(() => '');
            const matches = body.match(/https?:\/\/[^\s"'\\<>]+?\.m3u8(?:\?[^\s"'\\<>]*)?/gi);
            if (matches) {
              for (const m of matches) {
                recordStream(m.replace(/\\u0026/g, '&'));
              }
            }
          }
        } catch (_) {}
      });
    };

    context.on('page', (newPage) => {
      attachNetworkListener(newPage);
    });

    const page = await context.newPage();
    attachNetworkListener(page);

    return { browser, context, page, session, capturedStreams, recentRequests };
  }

  async checkOnce() {
    if (this.isChecking) return { skipped: true };
    this.isChecking = true;
    let browser;

    try {
      const setup = await this.withSessionPage();
      browser = setup.browser;
      const { context, page, session, capturedStreams } = setup;

      await page.goto(session.targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForSelector('text=/On:\\s*\\d{4}/i', { timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(2000);

      const scan = await scanPageState(page);

      if (scan.isLoginScreen) {
        const msg = 'Session expired on aspiremca.com. Open Chrome Extension and click Sync again.';
        this.state.isLive = false;
        this.state.streamUrls = [];
        this.state.lastChecked = new Date().toISOString();
        this.state.lastError = msg;
        if (!this.notifiedExpiry) {
          this.notifiedExpiry = true;
          await addUpdate({
            type: 'SESSION_EXPIRED',
            title: scan.title,
            url: scan.url,
            text: msg,
          });
          await sendTelegramAlert(`[SESSION_EXPIRED] ${msg}`);
        }
        return { ok: false, error: msg, ...this.state };
      }

      if (scan.lectures.length > 0) {
        this.lastLectures = scan.lectures.map((lec) => ({
          ...lec,
          sourceUrl: scan.url,
        }));
      }

      if (scan.isLive) {
        const joinBtn = await findJoinButton(page);
        if (joinBtn) {
          let resolveAnyStream;
          const streamPromise = new Promise((r) => {
            resolveAnyStream = r;
          });
          const checkTimer = setInterval(() => {
            if (capturedStreams.size > 0) {
              clearInterval(checkTimer);
              resolveAnyStream();
            }
          }, 400);

          const popupPromise = context.waitForEvent('page', { timeout: 6000 }).catch(() => null);
          await joinBtn.click({ force: true }).catch(() => {});
          const popupPage = await popupPromise;
          if (popupPage) {
            await popupPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          }
          await Promise.race([streamPromise, page.waitForTimeout(15000)]);
          clearInterval(checkTimer);
          await page.waitForTimeout(1000);
        } else {
          await page.waitForTimeout(4000);
        }
      }

      const streamUrls = sortStreams([...capturedStreams]);
      this.notifiedExpiry = false;
      const wasLive = this.state.isLive;
      this.state.isLive = scan.isLive;
      this.state.streamUrls = streamUrls;
      this.state.lastChecked = new Date().toISOString();
      this.state.lastError = null;

      const newStreams = streamUrls.filter((u) => !this.sentStreamUrls.has(u));
      const diffText = extractNewLines(this.lastSnapshot, scan.extractedText);
      const wentLive = !wasLive && scan.isLive;

      if (wentLive || newStreams.length > 0 || (scan.isLive && diffText)) {
        for (const u of newStreams) this.sentStreamUrls.add(u);
        const streamSection =
          streamUrls.length > 0 ? `\n\nStream (.m3u8) Links:\n${streamUrls.join('\n')}` : '';
        const summaryText =
          (diffText || `Live class detected on ${scan.title}`) + streamSection;

        const saved = await addUpdate({
          type: wentLive ? 'CLASS_STARTED' : newStreams.length > 0 ? 'STREAM_FOUND' : 'CONTENT_UPDATE',
          title: scan.title,
          url: scan.url,
          streamUrls,
          text: summaryText.slice(0, 2000),
        });

        await sendTelegramAlert(
          `[${saved.type}] ${scan.title}\n${scan.url}\n\n${saved.text}`
        );
      }

      this.lastSnapshot = scan.extractedText;
      return {
        ok: true,
        title: scan.title,
        url: scan.url,
        preview: scan.extractedText,
        lectures: scan.lectures,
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

  async listLectures({ onlyLive = false, dateFilter = '' } = {}) {
    let browser;
    try {
      const setup = await this.withSessionPage();
      browser = setup.browser;
      const { page, session } = setup;

      await page.goto(session.targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForSelector('text=/On:\\s*\\d{4}/i', { timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(2000);

      // Try switching to Videos / Live Classes tab if present on Classplus batch page
      let allLectures = [];
      const initialScan = await scanPageState(page);
      if (initialScan.isLoginScreen) {
        return { error: 'Session expired on aspiremca.com. Open Chrome Extension and click Sync again.' };
      }
      allLectures.push(
        ...initialScan.lectures.map((l) => ({ ...l, sourceUrl: initialScan.url }))
      );

      if (!onlyLive && !/section=liveClasses/i.test(session.targetUrl)) {
        const tabNames = ['Live Classes'];
        for (const tabName of tabNames) {
          const tabEl = page.locator(`button, a, [role="tab"], div`).filter({ hasText: new RegExp(`^${tabName}$`, 'i') }).first();
          if ((await tabEl.count()) > 0) {
            await tabEl.click({ force: true }).catch(() => {});
            await page.waitForTimeout(2500);
            const tabScan = await scanPageState(page);
            for (const l of tabScan.lectures) {
              if (!allLectures.some((existing) => existing.title === l.title)) {
                allLectures.push({ ...l, sourceUrl: tabScan.url, tab: tabName });
              }
            }
          }
        }
      }

      let filtered = allLectures;
      if (onlyLive) {
        filtered = filtered.filter((l) => l.isLive);
      }
      if (dateFilter) {
        const normalizedFilter = resolveDateFilter(dateFilter);
        filtered = filtered.filter((l) => {
          const hay = `${l.date} ${l.title}`.toLowerCase();
          return normalizedFilter.some((token) => hay.includes(token));
        });
      }

      this.lastLectures = filtered;
      return {
        ok: true,
        title: initialScan.title,
        url: initialScan.url,
        lectures: filtered,
      };
    } finally {
      if (browser) await browser.close();
    }
  }

  async playLecture(oneBasedIndex) {
    const idx = Number(oneBasedIndex) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.lastLectures.length) {
      throw new Error(
        `Invalid lecture number. Pehle /lectures ya /liveclas chalayein (total: ${this.lastLectures.length}).`
      );
    }

    const lecture = this.lastLectures[idx];
    let browser;
    try {
      let resolveMasterFound;
      const masterFoundPromise = new Promise((resolve) => {
        resolveMasterFound = resolve;
      });

      const setup = await this.withSessionPage((url) => {
        if (/master\.m3u8/i.test(url)) {
          resolveMasterFound(url);
        }
      });
      browser = setup.browser;
      const { context, page, capturedStreams, recentRequests } = setup;

      await page.goto(lecture.sourceUrl || this.state.targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 45000,
      });
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForSelector('text=/On:\\s*\\d{4}/i', { timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(2000);

      if (lecture.tab) {
        const tabEl = page
          .locator(`button, a, [role="tab"]`)
          .filter({ hasText: new RegExp(`^${lecture.tab}$`, 'i') })
          .first();
        if ((await tabEl.count()) > 0) {
          await tabEl.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2000);
        }
      }

      // Click the matching lecture card or its Play/Watch/Join button
      const clicked = await clickLectureTarget(page, context, lecture);
      if (!clicked) {
        throw new Error(`Lecture "${lecture.title}" page par nahi mila.`);
      }

      // Wait for master.m3u8 (stop early as soon as captured, max 15s)
      await Promise.race([
        masterFoundPromise,
        page.waitForTimeout(15000),
      ]);

      // Small grace period if master.m3u8 arrived just before timeout
      await page.waitForTimeout(1000);

      // Also check DOM <video> / <source> / <iframe> across all open pages
      for (const p of context.pages()) {
        const domCheck = await p.evaluate(() => {
          const srcs = [];
          document.querySelectorAll('video, source, iframe').forEach((el) => {
            if (el.src) srcs.push(el.src);
          });
          return {
            url: window.location.href,
            videoCount: document.querySelectorAll('video').length,
            iframeCount: document.querySelectorAll('iframe').length,
            srcs,
          };
        }).catch(() => null);
        if (domCheck) {
          for (const s of domCheck.srcs) {
            if (/\.m3u8/i.test(s)) capturedStreams.add(s);
          }
        }
      }

      const activePages = context.pages();
      const lastPage = activePages[activePages.length - 1] || page;
      const debugInfo = await lastPage
        .evaluate(() => ({
          url: window.location.href,
          videos: document.querySelectorAll('video').length,
          iframes: document.querySelectorAll('iframe').length,
        }))
        .catch(() => ({ url: 'unknown', videos: 0, iframes: 0 }));

      const allStreams = sortStreams([...capturedStreams]);
      const masterUrls = allStreams.filter((u) => /master\.m3u8/i.test(u));
      const fallbackUrls = allStreams.filter((u) => !/master\.m3u8/i.test(u));

      return {
        ok: true,
        lecture,
        masterUrls,
        fallbackUrls,
        debug: {
          ...debugInfo,
          recentRequests: recentRequests.slice(-5),
        },
      };
    } finally {
      // Immediately close browser/video so nothing stays playing
      if (browser) await browser.close();
    }
  }
}

async function scanPageState(page) {
  const liveSelector = (process.env.LIVE_INDICATOR_SELECTOR || '').trim();
  const contentSelector = (process.env.CONTENT_SELECTOR || '').trim();

  return page.evaluate(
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
            isLive = /\b(live now|join live class|class is live|ongoing class)\b/i.test(bodyText);
          }
        }
      }

      // Extract lecture / video / live cards (supports Classplus "On: YYYY/MM/DD" + "Join Class" layout)
      const lectures = [];
      const seenTitles = new Set();
      if (!isLoginScreen) {
        const dateRegex =
          /(?:On:\s*)?(\d{4}[/-]\d{1,2}[/-]\d{1,2}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+\d{2,4})?|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|today|yesterday)/i;
        const durationRegex = /^\d{1,2}:\d{2}(?::\d{2})?$/;
        const timeRegex = /^\d{1,2}:\d{2}\s*(?:am|pm)$/i;

        // Walk small-to-medium containers that look like individual lecture rows/cards
        const allBlocks = Array.from(document.querySelectorAll('div, li, article'));
        for (const card of allBlocks) {
          const raw = (card.innerText || '').trim();
          if (!raw || raw.length < 8 || raw.length > 350) continue;
          if (/have doubts regarding this course|talk to tutor/i.test(raw)) continue;

          // Skip parent wrappers that contain multiple "On:" dates or multiple "Join Class" buttons
          const onMatches = raw.match(/On:\s*\d{4}[/-]\d{1,2}[/-]\d{1,2}/gi);
          if (onMatches && onMatches.length > 1) continue;
          const joinMatches = raw.match(/\bjoin\s*class\b/gi);
          if (joinMatches && joinMatches.length > 1) continue;

          const hasOnDate = /On:\s*\d{4}[/-]\d{1,2}[/-]\d{1,2}/i.test(raw);
          const hasLiveTag =
            /\b(live now|join now|join class|ongoing|watch live)\b/i.test(raw) ||
            Array.from(card.querySelectorAll('button, a, span')).some((el) =>
              /^(live|join|join now|join class|ongoing)$/i.test((el.innerText || '').trim())
            );

          if (!hasOnDate && !hasLiveTag) continue;

          const rawLines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
          const lines = rawLines.filter(
            (l) =>
              l.length > 2 &&
              !durationRegex.test(l) &&
              !timeRegex.test(l) &&
              !/^by\s+/i.test(l) &&
              !/^on:\s*/i.test(l) &&
              !/^(watch|play|join|join now|join class|watch live|live|live now|live class|ongoing)$/i.test(
                l
              )
          );
          if (lines.length === 0) continue;

          const title = lines[0].slice(0, 120);
          if (seenTitles.has(title) || /^live classes\s*\(/i.test(title)) continue;
          seenTitles.add(title);

          const dateMatch = raw.match(dateRegex);
          const timeLine = rawLines.find((l) => timeRegex.test(l));
          const durationLine = rawLines.find((l) => durationRegex.test(l));

          lectures.push({
            title,
            date: dateMatch
              ? dateMatch[1]
              : hasLiveTag
                ? timeLine
                  ? `Live Now • ${timeLine}`
                  : 'Live Now'
                : 'Recent',
            duration: durationLine || '',
            isLive: hasLiveTag,
          });
        }

        // Put live classes at the very top (#1, #2...)
        lectures.sort((a, b) => Number(b.isLive) - Number(a.isLive));
      }

      const contentEl = contentSel ? document.querySelector(contentSel) : document.body;
      const extractedText = (contentEl?.innerText || '').trim();

      return {
        title: document.title || 'Aspire MCA',
        url,
        isLoginScreen,
        isLive,
        lectures: lectures.slice(0, 25),
        extractedText: extractedText.slice(0, 8000),
      };
    },
    { liveSel: liveSelector, contentSel: contentSelector }
  );
}

async function clickLectureTarget(page, context, lecture) {
  const shortTitle = lecture.title.slice(0, 45);
  const popupPromise = context.waitForEvent('page', { timeout: 6000 }).catch(() => null);

  // If this is a live lecture, click its "Join Class" / "Join" button directly
  if (lecture.isLive) {
    const joinBtn = await findJoinButton(page);
    if (joinBtn) {
      await joinBtn.scrollIntoViewIfNeeded().catch(() => {});
      await joinBtn.click({ force: true }).catch(() => {});
      const popupPage = await popupPromise;
      const activePage = popupPage || page;
      if (popupPage) {
        await popupPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      }
      await activePage.waitForTimeout(3000);
      return true;
    }
  }

  // Locate the exact lecture title element and its smallest single-lecture card in the DOM
  const coords = await page.evaluate((targetTitle) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let titleNode = null;
    while (walker.nextNode()) {
      const txt = (walker.currentNode.nodeValue || '').trim();
      if (txt && txt.toLowerCase().includes(targetTitle.toLowerCase())) {
        titleNode = walker.currentNode.parentElement;
        break;
      }
    }
    if (!titleNode) return null;

    titleNode.scrollIntoView({ block: 'center', behavior: 'instant' });

    // Walk up to find the smallest card containing an img (thumbnail) and at most one "On:" date
    let card = titleNode;
    for (let i = 0; i < 6 && card && card.parentElement; i++) {
      const parent = card.parentElement;
      const parentText = parent.innerText || '';
      const onMatches = parentText.match(/On:\s*\d{4}[/-]\d{1,2}[/-]\d{1,2}/gi) || [];
      if (onMatches.length > 1) break;
      card = parent;
      if (card.querySelector('img')) break;
    }

    const titleRect = titleNode.getBoundingClientRect();
    const thumbEl = card ? card.querySelector('img, video') : null;
    const thumbRect = thumbEl ? thumbEl.getBoundingClientRect() : null;

    return {
      titlePos:
        titleRect.width > 0 && titleRect.height > 0
          ? { x: titleRect.left + titleRect.width / 2, y: titleRect.top + titleRect.height / 2 }
          : null,
      thumbPos:
        thumbRect && thumbRect.width > 0 && thumbRect.height > 0
          ? { x: thumbRect.left + thumbRect.width / 2, y: thumbRect.top + thumbRect.height / 2 }
          : null,
    };
  }, shortTitle);

  if (!coords) {
    return false;
  }

  // Click the thumbnail / play icon first with a real mouse click
  if (coords.thumbPos) {
    await page.mouse.click(coords.thumbPos.x, coords.thumbPos.y);
    await page.waitForTimeout(2000);
  }

  // Also click the title if no <video> appeared yet
  if ((await page.locator('video').count()) === 0 && coords.titlePos) {
    await page.mouse.click(coords.titlePos.x, coords.titlePos.y);
    await page.waitForTimeout(2000);
  }

  const popupPage = await popupPromise;
  const activePage = popupPage || page;
  if (popupPage) {
    await popupPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  }

  await activePage.waitForTimeout(2500);

  const playSelectors = [
    '.vjs-big-play-button',
    'button[aria-label*="play" i]',
    '[class*="playButton" i]',
    '[class*="play-btn" i]',
    'video',
  ];
  for (const sel of playSelectors) {
    const btn = activePage.locator(sel).first();
    if ((await btn.count()) > 0) {
      await btn.click({ force: true }).catch(() => {});
      break;
    }
  }

  return true;
}

function resolveDateFilter(input) {
  const clean = input.trim().toLowerCase();
  const formatIST = (dateObj) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(dateObj); // YYYY-MM-DD
    return parts.replace(/-/g, '/'); // matches Classplus 2026/12/23
  };

  if (clean === 'today' || clean === 'aaj') {
    const todaySlash = formatIST(new Date());
    return ['today', 'live now', todaySlash, todaySlash.replace(/\//g, '-')];
  }
  if (clean === 'yesterday' || clean === 'kal') {
    const yest = new Date(Date.now() - 86400000);
    const yestSlash = formatIST(yest);
    return ['yesterday', yestSlash, yestSlash.replace(/\//g, '-')];
  }
  return [clean, clean.replace(/-/g, '/')];
}

async function findJoinButton(page) {
  const customJoinSel = (process.env.JOIN_BUTTON_SELECTOR || '').trim();
  if (customJoinSel) {
    const el = page.locator(customJoinSel).first();
    if ((await el.count()) > 0) return el;
  }

  // Match Join Class / Join Now / Join on ANY element (span, div, a, button)
  const textBtn = page
    .getByText(/^(join class|join now|join live|watch live|join)$/i)
    .first();
  if ((await textBtn.count()) > 0) {
    return textBtn;
  }

  return null;
}

function sortStreams(urls) {
  return urls.sort((a, b) => {
    const score = (u) => {
      if (/master\.m3u8/i.test(u)) return 5;
      if (/1080p/i.test(u)) return 4;
      if (/720p/i.test(u)) return 3;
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
