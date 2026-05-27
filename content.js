// content.js — bblab
(function() {
  'use strict';
  if (window.__bblabHooked) return;
  window.__bblabHooked = true;

  let tokenReady = false;
  let storedToken = null;

  chrome.runtime.sendMessage({ type: 'GET_TOKEN' }, (resp) => {
    if (resp?.token) {
      storedToken = resp.token;
      tokenReady = true;
      updateSyncButton('ready');
    }
  });

  const storagePoll = setInterval(() => {
    chrome.storage.local.get('bbm_token', (data) => {
      if (data.bbm_token && data.bbm_token !== storedToken) {
        clearInterval(storagePoll);
        storedToken = data.bbm_token;
        tokenReady = true;
        updateSyncButton('ready');
        showToast('✓ bblab synced');
      }
    });
  }, 1000);
  setTimeout(() => clearInterval(storagePoll), 30000);

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.type !== '__BBM_TOKEN__') return;
    handleToken(e.data.token);
  });

  function handleToken(token) {
    if (!token || token.length < 50 || token === storedToken) return;
    storedToken = token;
    tokenReady = true;
    chrome.runtime.sendMessage({ type: 'TOKEN_FOUND', token }, (resp) => {
      if (resp?.ok) { updateSyncButton('ready'); showToast('✓ bblab synced'); }
    });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'TOKEN_READY') { tokenReady = true; updateSyncButton('ready'); showToast('✓ bblab synced'); }
    if (msg.type === 'SHOW_SYNC_UI') showSyncOverlay();
  });

  // ── Nav button ──────────────────────────────────────────────────────────────
  function makeButton() {
    const btn = document.createElement('button');
    btn.id = 'bblab-nav-btn';
    btn.innerHTML = `<span id="bblab-btn-label">bblab</span>`;
    Object.assign(btn.style, {
      display: 'inline-flex', alignItems: 'center',
      padding: '3px 10px',
      background: 'rgba(74,222,128,0.08)',
      border: '1px solid rgba(74,222,128,0.25)',
      borderRadius: '6px',
      color: '#4ade80', fontFamily: 'inherit', fontSize: '14px',
      fontWeight: '700', cursor: 'pointer', flexShrink: '0',
      whiteSpace: 'nowrap', letterSpacing: '-0.5px',
      transition: 'background 0.15s, border-color 0.15s', lineHeight: '1.6',
    });
    btn.addEventListener('mouseenter', () => {
      btn.style.background = 'rgba(74,222,128,0.16)';
      btn.style.borderColor = 'rgba(74,222,128,0.5)';
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.background = 'rgba(74,222,128,0.08)';
      btn.style.borderColor = 'rgba(74,222,128,0.25)';
    });
    btn.addEventListener('click', showSyncOverlay);
    return btn;
  }

  function injectNavButton() {
    if (!document.body) return;
    if (document.getElementById('bblab-nav-btn')) return;

    const btn = makeButton();
    if (!tryPlaceButton(btn)) return; // retry later via timeouts
    if (tokenReady) updateSyncButton('ready');
  }

  function tryPlaceButton(btn) {
    // Strategy: find the primary nav links (Pick'em, Drafts, Live etc.)
    // then get their common ancestor header and append there.
    // We want the TOPMOST occurrence — use the one with smallest getBoundingClientRect().top
    const PRIMARY_TABS = ["Pick'em", 'Drafts', 'Live', 'Results', 'Rankings', 'News feed'];

    let bestParent = null;
    let bestTop = Infinity;

    for (const el of document.querySelectorAll('a, button, [role="link"], [role="tab"]')) {
      if (!PRIMARY_TABS.includes(el.textContent?.trim())) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top < bestTop && rect.top >= 0) {
        bestTop = rect.top;
        bestParent = el.parentNode;
      }
    }

    if (bestParent) {
      bestParent.appendChild(btn);
      return true;
    }

    // Fallback: first header element
    const header = document.querySelector('header');
    if (header) { header.appendChild(btn); return true; }

    return false;
  }

  function updateSyncButton(state) {
    const label = document.getElementById('bblab-btn-label');
    const btn   = document.getElementById('bblab-nav-btn');
    if (!label || !btn) return;
    if (state === 'ready') {
      label.textContent = 'bblab ✓';
      btn.style.color = '#4ade80';
      btn.style.borderColor = 'rgba(74,222,128,0.5)';
      btn.style.background = 'rgba(74,222,128,0.12)';
    } else {
      label.textContent = 'bblab';
      btn.style.color = '#4ade80';
      btn.style.borderColor = 'rgba(74,222,128,0.25)';
      btn.style.background = 'rgba(74,222,128,0.08)';
      btn.style.opacity = '0.6';
    }
  }

  // ── Overlay popup ───────────────────────────────────────────────────────────
  function showSyncOverlay() {
    if (!document.body) return;
    const existing = document.getElementById('bblab-sync-overlay');
    if (existing) { existing.remove(); return; }

    const btn  = document.getElementById('bblab-nav-btn');
    const rect = btn ? btn.getBoundingClientRect() : { left: 100, bottom: 48 };
    const overlayWidth = 260;
    const leftPos = Math.min(rect.left, window.innerWidth - overlayWidth - 16);

    const overlay = document.createElement('div');
    overlay.id = 'bblab-sync-overlay';
    Object.assign(overlay.style, {
      position: 'fixed', top: (rect.bottom + 8) + 'px', left: leftPos + 'px',
      zIndex: '99999', background: '#0f1318', border: '1px solid #2a3545',
      borderRadius: '10px', padding: '16px 18px', width: overlayWidth + 'px',
      boxShadow: '0 8px 32px rgba(0,0,0,0.7)', fontFamily: 'system-ui, sans-serif',
    });

    overlay.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">
        <span style="font-weight:800;font-size:18px;letter-spacing:-1px;color:#fff;">bb<span style="color:#4ade80;">lab</span></span>
        <button id="bblab-close" style="background:none;border:none;color:#555;cursor:pointer;font-size:18px;padding:0;line-height:1;">✕</button>
      </div>
      <div style="font-size:12px;color:#aaa;margin-bottom:14px;line-height:1.5;">
        ${tokenReady ? '<span style="color:#4ade80;">✓</span> Ready to open.' : 'Visit any Underdog page to connect automatically.'}
      </div>
      <button id="bblab-open-app" style="
        width:100%;padding:11px;margin-bottom:8px;
        background:${tokenReady ? '#4ade80' : '#1a2a1a'};
        border:1px solid ${tokenReady ? '#4ade80' : '#2a3a2a'};
        border-radius:6px; color:${tokenReady ? '#0f1318' : '#4a6a4a'};
        font-weight:700;font-size:14px;
        cursor:${tokenReady ? 'pointer' : 'not-allowed'};
        font-family:inherit; letter-spacing:-0.3px;">
        Open bblab →
      </button>
      <button id="bblab-reset" style="
        width:100%;padding:6px;background:none;
        border:1px solid #2a3545;border-radius:5px;
        color:#555;font-size:11px;cursor:pointer;font-family:inherit;">
        ↺ Re-sync
      </button>
    `;

    document.body.appendChild(overlay);
    document.getElementById('bblab-close').addEventListener('click', () => overlay.remove());
    document.getElementById('bblab-open-app').addEventListener('click', () => {
      if (!tokenReady) return;
      chrome.runtime.sendMessage({ type: 'OPEN_APP' });
      overlay.remove();
    });
    document.getElementById('bblab-reset').addEventListener('click', () => {
      overlay.remove();
      tokenReady = false; storedToken = null;
      updateSyncButton('reset');
      showToast('Re-syncing...');
      chrome.runtime.sendMessage({ type: 'CAPTURE_TOKEN' }, (resp) => {
        if (resp?.token) {
          storedToken = resp.token; tokenReady = true;
          updateSyncButton('ready'); showToast('✓ bblab synced');
        } else {
          showToast('Re-sync failed — are you logged into Underdog?');
        }
      });
    });
    setTimeout(() => {
      document.addEventListener('click', function handler(e) {
        if (!overlay.contains(e.target) && !e.target.closest('#bblab-nav-btn')) {
          overlay.remove(); document.removeEventListener('click', handler);
        }
      });
    }, 100);
  }

  // ── Toast — bottom left to avoid Underdog's bottom-right UI ────────────────
  function showToast(text) {
    if (!document.body) return;
    const el = document.createElement('div');
    el.textContent = text;
    Object.assign(el.style, {
      position: 'fixed', bottom: '20px', left: '20px', zIndex: '99999',
      background: '#0f1318', border: '1px solid #4ade80', color: '#4ade80',
      fontFamily: 'system-ui, sans-serif', fontSize: '13px', fontWeight: '600',
      padding: '10px 16px', borderRadius: '8px',
      boxShadow: '0 4px 20px rgba(0,0,0,0.5)',
      opacity: '0', transition: 'opacity 0.3s', pointerEvents: 'none',
    });
    document.body.appendChild(el);
    setTimeout(() => { el.style.opacity = '1'; }, 50);
    setTimeout(() => { el.style.opacity = '0'; }, 3000);
    setTimeout(() => { el.remove(); }, 3400);
  }

  // ── Inject with retries for SPA ─────────────────────────────────────────────
  if (document.body) injectNavButton();
  else document.addEventListener('DOMContentLoaded', injectNavButton);
  setTimeout(injectNavButton, 800);
  setTimeout(injectNavButton, 2000);
  setTimeout(injectNavButton, 4000);

  // Re-inject on SPA navigation
  let lastUrl = location.href;
  new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      setTimeout(() => {
        if (!document.getElementById('bblab-nav-btn')) injectNavButton();
      }, 800);
    }
  }).observe(document.body, { childList: true, subtree: true });

})();
