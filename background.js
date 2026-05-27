// background.js — bblab
// Uses chrome.cookies to read Underdog's session_refresh cookie,
// then exchanges it for a Bearer token via Underdog's OAuth endpoint.

const UNDERDOG = {
  tokenUrl: 'https://login.underdogsports.com/oauth/token',
  clientId: 'cQvYz1T2BAFbix4dYR37dyD9O0Thf1s6',
  audience: 'https://api.underdogfantasy.com',
  scope: 'offline_access',
  cookieName: 'session_refresh',
  cookieUrls: [
    'https://login.underdogsports.com/',
    'https://app.underdogsports.com/',
    'https://login.underdogfantasy.com/',
    'https://app.underdogfantasy.com/',
  ],
  // Refresh proactively after 20 minutes — well within typical token lifetime
  TOKEN_MAX_AGE_MS: 20 * 60 * 1000,
};

function isUnderdogTab(url) {
  return url && (url.includes('underdogfantasy.com') || url.includes('underdogsports.com'));
}

// Keep service worker alive
chrome.alarms.create('keepAlive', { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener(() => {});

// ── Get session_refresh cookie ────────────────────────────────────────────────
async function getSessionCookie() {
  for (const url of UNDERDOG.cookieUrls) {
    try {
      const cookie = await chrome.cookies.get({ url, name: UNDERDOG.cookieName });
      if (cookie?.value) {
        console.log('[bblab] Found session_refresh cookie at', url);
        return cookie.value;
      }
    } catch (e) {
      console.log('[bblab] Cookie error for', url, e.message);
    }
  }
  return null;
}

// ── Exchange session cookie for Bearer token ──────────────────────────────────
async function exchangeTokens(refreshToken) {
  const response = await fetch(UNDERDOG.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: UNDERDOG.clientId,
      refresh_token: refreshToken,
      audience: UNDERDOG.audience,
      scope: UNDERDOG.scope,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Token exchange failed: ${response.status} ${text}`);
  }

  const data = await response.json();
  return data.access_token;
}

// ── Main: get token via cookie → OAuth exchange ───────────────────────────────
async function captureToken(tabId) {
  try {
    const sessionCookie = await getSessionCookie();
    if (!sessionCookie) {
      console.log('[bblab] No session_refresh cookie found — user needs to visit Underdog first');
      return null;
    }

    const token = await exchangeTokens(sessionCookie);
    if (!token) {
      console.log('[bblab] Token exchange returned no token');
      return null;
    }

    console.log('[bblab] Token captured via OAuth exchange');
    await chrome.storage.local.set({ bbm_token: token, bbm_token_ts: Date.now() });

    // Notify the tab
    if (tabId) {
      chrome.tabs.sendMessage(tabId, { type: 'TOKEN_READY' }).catch(() => {});
    } else {
      chrome.tabs.query({}, (tabs) => {
        for (const tab of tabs) {
          if (isUnderdogTab(tab.url)) {
            chrome.tabs.sendMessage(tab.id, { type: 'TOKEN_READY' }).catch(() => {});
          }
        }
      });
    }

    return token;
  } catch (e) {
    console.log('[bblab] captureToken error:', e.message);
    return null;
  }
}

// ── Messages ──────────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  if (msg.type === 'CAPTURE_TOKEN') {
    captureToken(sender.tab?.id).then(token => sendResponse({ ok: !!token, token }));
    return true;
  }

  if (msg.type === 'GET_TOKEN') {
    chrome.storage.local.get(['bbm_token', 'bbm_token_ts'], async (data) => {
      const token = data.bbm_token;
      const ts    = data.bbm_token_ts;
      const age   = ts ? Date.now() - ts : Infinity;

      // Token is stale — try to silently re-exchange before returning
      if (!token || age > UNDERDOG.TOKEN_MAX_AGE_MS) {
        console.log(`[bblab] Token is ${Math.round(age / 60000)}m old — refreshing`);
        const fresh = await captureToken(null);
        sendResponse({ token: fresh || token || null, ts: fresh ? Date.now() : ts });
      } else {
        sendResponse({ token, ts });
      }
    });
    return true;
  }

  if (msg.type === 'CLEAR_TOKEN') {
    chrome.storage.local.remove(['bbm_token', 'bbm_token_ts'], () => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'OPEN_APP') {
    chrome.tabs.create({ url: chrome.runtime.getURL('app.html') });
    sendResponse({ ok: true });
  }

  return true;
});

// ── Auto-capture when user visits Underdog ────────────────────────────────────
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && isUnderdogTab(tab.url)) {
    captureToken(tabId);
  }
});

// ── Periodic token refresh (every 15 minutes) ─────────────────────────────────
// Keeps the token fresh even if the app page is sitting open
chrome.alarms.create('tokenRefresh', { periodInMinutes: 15 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'tokenRefresh') {
    chrome.storage.local.get(['bbm_token', 'bbm_token_ts'], (data) => {
      const age = data.bbm_token_ts ? Date.now() - data.bbm_token_ts : Infinity;
      if (age > UNDERDOG.TOKEN_MAX_AGE_MS) {
        console.log('[bblab] Periodic refresh: token is stale, re-exchanging');
        captureToken(null);
      }
    });
  }
});

// ── Icon click ────────────────────────────────────────────────────────────────
chrome.action.onClicked.addListener((tab) => {
  if (isUnderdogTab(tab.url)) {
    chrome.tabs.sendMessage(tab.id, { type: 'SHOW_SYNC_UI' });
  } else {
    chrome.tabs.create({ url: chrome.runtime.getURL('app.html') });
  }
});
