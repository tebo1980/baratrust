/**
 * Capybara Detective: Spot the 5 Leaks
 * Standalone mobile-first interactive business challenge for BaraTrust (https://www.baratrust.com/game).
 */
(function () {
  'use strict';

  const CANONICAL_GAME_URL = 'https://www.baratrust.com/game';
  const GA_MEASUREMENT_ID = 'G-YWB4NTYLR8';

  // ==================== EVERGREEN GAME DATA ====================
  const LEAKS = {
    map: {
      label: 'Outdated Map Pin',
      hint: 'Check the wall on the left—are customers getting sent to the right address?',
      finding: 'Outdated Map Pin! A public directory listing is still pointing customers to an old address.'
    },
    laptop: {
      label: 'Website & Hours Error',
      hint: 'Look closely at the open laptop screen—first impressions matter when shoppers check your hours.',
      finding: 'Website Typos & Broken Hours Page! Confusing hours and broken links make it harder for customers to visit.'
    },
    grant: {
      label: 'Missed Deadline',
      hint: 'Scan the corkboard on the right wall—an important local deadline might be buried under the clutter.',
      finding: 'Missed Local Program Deadline! In this shop, an application deadline pinned to the corkboard is slipping by unnoticed.'
    },
    phone: {
      label: 'Unanswered Reviews',
      hint: 'Check the smartphone on the desk—customers have been leaving feedback.',
      finding: 'Unanswered Customer Reviews! Unread feedback sitting on a public profile leaves customer questions hanging.'
    },
    bills: {
      label: 'Unreviewed Bills',
      hint: 'Inspect the stack of envelopes on the right side of the desk—recurring charges are easy to overlook.',
      finding: 'Unreviewed Utility & Vendor Bills! Forgotten software tools and unchecked recurring vendor charges can quietly add up over time.'
    }
  };

  const LEAK_IDS = Object.keys(LEAKS);

  const DECOYS = {
    coffee: 'Fresh local coffee—definitely not a leak! Small business owners run on this.',
    plant: 'Looking healthy and green! Wish we could say the same for those unread reviews.',
    photo: "That's my official detective portrait! Keep scanning the office for the 5 hidden leaks."
  };

  // ==================== LIGHTWEIGHT NON-PII ANALYTICS ====================
  const ALLOWED_GAME_EVENTS = new Set([
    'game_view',
    'game_start',
    'game_complete',
    'game_share',
    'game_replay',
    'game_reality_check_click'
  ]);

  const ALLOWED_SHARE_METHODS = new Set(['web_share', 'clipboard', 'manual_copy']);

  function isProductionBrowser() {
    try {
      const host = window.location && window.location.hostname;
      if (host !== 'www.baratrust.com' && host !== 'baratrust.com') {
        return false;
      }
      if (navigator.webdriver) {
        return false;
      }
      const ua = (navigator.userAgent || '');
      if (/HeadlessChrome|Playwright|Puppeteer/i.test(ua)) {
        return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function initProductionAnalytics() {
    if (!isProductionBrowser()) return;
    try {
      window.dataLayer = window.dataLayer || [];
      window.gtag = window.gtag || function () {
        window.dataLayer.push(arguments);
      };
      const script = document.createElement('script');
      script.async = true;
      script.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_MEASUREMENT_ID;
      document.head.appendChild(script);

      window.gtag('js', new Date());
      // Explicitly pass canonical URL without query parameters so no URL PII can ever be recorded
      window.gtag('config', GA_MEASUREMENT_ID, {
        page_title: document.title,
        page_location: CANONICAL_GAME_URL,
        page_path: '/game'
      });
    } catch (_) {
      // Non-blocking
    }
  }

  function sanitizeAnalyticsParams(raw) {
    const clean = {};
    if (!raw || typeof raw !== 'object') return clean;
    if (typeof raw.elapsed_seconds === 'number' && Number.isFinite(raw.elapsed_seconds)) {
      clean.elapsed_seconds = Math.max(0, Math.round(raw.elapsed_seconds));
    }
    if (typeof raw.hints_used === 'number' && Number.isFinite(raw.hints_used)) {
      clean.hints_used = Math.max(0, Math.round(raw.hints_used));
    }
    if (typeof raw.round_number === 'number' && Number.isFinite(raw.round_number)) {
      clean.round_number = Math.max(1, Math.round(raw.round_number));
    }
    if (typeof raw.share_method === 'string' && ALLOWED_SHARE_METHODS.has(raw.share_method)) {
      clean.share_method = raw.share_method;
    }
    return clean;
  }

  function trackGameEvent(eventName, rawParams) {
    if (!ALLOWED_GAME_EVENTS.has(eventName)) return;
    const params = sanitizeAnalyticsParams(rawParams);

    try {
      if (!Array.isArray(window.__baratrustGameEvents)) {
        window.__baratrustGameEvents = [];
      }
      if (window.__baratrustGameEvents.length >= 50) {
        window.__baratrustGameEvents.shift();
      }
      window.__baratrustGameEvents.push({ eventName: eventName, params: params });
    } catch (_) {
      // Non-blocking
    }

    if (!isProductionBrowser()) return;
    try {
      if (typeof window.gtag === 'function') {
        const gaPayload = { event_category: 'capybara_detective_game' };
        Object.keys(params).forEach(function (k) {
          gaPayload[k] = params[k];
        });
        window.gtag('event', eventName, gaPayload);
      }
    } catch (_) {
      // Non-blocking
    }
  }

  // ==================== STATE ====================
  const state = {
    started: false,
    finished: false,
    found: new Set(),
    startTimestampMs: 0,
    displayedSeconds: 0,
    finalElapsedSeconds: 0,
    hintsUsed: 0,
    roundNumber: 1,
    timerId: null,
    victoryTimeoutId: null,
    startHideTimeoutId: null,
    muted: false,
    audioCtx: null
  };

  // ==================== DOM REFERENCES ====================
  const gameShell = document.getElementById('game-shell');
  const srAnnouncer = document.getElementById('sr-announcer');
  const startOverlay = document.getElementById('start-overlay');
  const startBtn = document.getElementById('start-btn');
  const leakCountEl = document.getElementById('leak-count');
  const timerEl = document.getElementById('timer-display');
  const hintBtn = document.getElementById('hint-btn');
  const soundBtn = document.getElementById('sound-btn');
  const soundIcon = document.getElementById('sound-icon');
  const soundLabel = document.getElementById('sound-label');
  const dialogueText = document.getElementById('dialogue-text');
  const dialogueBadge = document.getElementById('dialogue-badge');
  const portraitBtn = document.getElementById('portrait-btn');
  const portraitSvg = document.getElementById('portrait-svg');
  const sceneContainer = document.getElementById('scene-container');
  const floatingLayer = document.getElementById('floating-layer');
  const victoryModal = document.getElementById('victory-modal');
  const finalTimeEl = document.getElementById('final-time');
  const victoryPrimaryCta = document.getElementById('victory-primary-cta');
  const shareBtn = document.getElementById('share-btn');
  const shareFeedback = document.getElementById('share-feedback');
  const manualShareBox = document.getElementById('manual-share-box');
  const manualShareInput = document.getElementById('manual-share-input');
  const playAgainBtn = document.getElementById('play-again-btn');

  // ==================== MONOTONIC TIMESTAMP TIMER ====================
  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  function formatTime(sec) {
    const safeSec = Math.max(0, Math.floor(sec));
    const m = String(Math.floor(safeSec / 60)).padStart(2, '0');
    const s = String(safeSec % 60).padStart(2, '0');
    return m + ':' + s;
  }

  function computeElapsedSeconds() {
    if (!state.started) return 0;
    if (state.finished) return state.finalElapsedSeconds;
    return Math.max(0, Math.floor((nowMs() - state.startTimestampMs) / 1000));
  }

  function syncTimerDisplay() {
    if (!state.started || state.finished) return;
    const elapsed = computeElapsedSeconds();
    if (elapsed !== state.displayedSeconds) {
      state.displayedSeconds = elapsed;
      timerEl.textContent = formatTime(elapsed);
    }
  }

  function clearActiveTimers() {
    if (state.timerId !== null) {
      clearInterval(state.timerId);
      state.timerId = null;
    }
    if (state.victoryTimeoutId !== null) {
      clearTimeout(state.victoryTimeoutId);
      state.victoryTimeoutId = null;
    }
  }

  function startAccurateTimer() {
    if (state.timerId !== null) {
      clearInterval(state.timerId);
      state.timerId = null;
    }
    state.startTimestampMs = nowMs();
    state.displayedSeconds = 0;
    state.finalElapsedSeconds = 0;
    timerEl.textContent = '00:00';
    state.timerId = setInterval(syncTimerDisplay, 200);
  }

  function freezeFinalTimer() {
    const finalSec = Math.max(0, Math.floor((nowMs() - state.startTimestampMs) / 1000));
    state.finalElapsedSeconds = finalSec;
    state.displayedSeconds = finalSec;
    timerEl.textContent = formatTime(finalSec);
    if (state.timerId !== null) {
      clearInterval(state.timerId);
      state.timerId = null;
    }
    return finalSec;
  }

  // ==================== SYNTHESIZED WEB AUDIO SFX ====================
  function ensureAudio() {
    if (state.muted) return;
    try {
      if (!state.audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) {
          state.audioCtx = new Ctx();
        }
      }
      if (state.audioCtx && state.audioCtx.state === 'suspended') {
        const resumePromise = state.audioCtx.resume();
        if (resumePromise && typeof resumePromise.catch === 'function') {
          resumePromise.catch(function () { /* ignore autoplay restriction */ });
        }
      }
    } catch (_) {
      // Unsupported or blocked Web Audio never prevents gameplay
    }
  }

  function playTone(freq, dur, type, vol, delay) {
    if (state.muted || !state.audioCtx) return;
    try {
      if (state.audioCtx.state !== 'running' && state.audioCtx.state !== 'suspended') return;
      const t = state.audioCtx.currentTime + (delay || 0);
      const osc = state.audioCtx.createOscillator();
      const gain = state.audioCtx.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.exponentialRampToValueAtTime(vol || 0.12, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
      osc.connect(gain);
      gain.connect(state.audioCtx.destination);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    } catch (_) {
      // Non-blocking
    }
  }

  function playSound(kind) {
    if (state.muted) return;
    ensureAudio();
    if (kind === 'leak') {
      playTone(523.25, 0.14, 'triangle', 0.13, 0);
      playTone(659.25, 0.15, 'triangle', 0.13, 0.08);
      playTone(783.99, 0.24, 'sine', 0.13, 0.16);
    } else if (kind === 'decoy') {
      playTone(220, 0.09, 'sine', 0.1, 0);
      playTone(170, 0.11, 'sine', 0.08, 0.05);
    } else if (kind === 'hint') {
      playTone(698.46, 0.12, 'sine', 0.08, 0);
      playTone(880.0, 0.18, 'sine', 0.08, 0.08);
    } else if (kind === 'victory') {
      [523.25, 659.25, 783.99, 1046.5].forEach(function (f, i) {
        playTone(f, 0.26, 'triangle', 0.14, i * 0.1);
      });
    }
  }

  function syncSoundButtonUi() {
    soundLabel.textContent = state.muted ? 'Off' : 'On';
    soundIcon.textContent = state.muted ? '🔇' : '🔊';
    soundBtn.setAttribute('aria-pressed', state.muted ? 'false' : 'true');
  }

  // ==================== ACCESSIBILITY & MODAL FOCUS HELPERS ====================
  function announceForScreenReader(message) {
    if (!srAnnouncer) return;
    srAnnouncer.textContent = '';
    window.setTimeout(function () {
      srAnnouncer.textContent = message;
    }, 20);
  }

  function setBackgroundInert(isInert) {
    if (!gameShell) return;
    if (isInert) {
      gameShell.setAttribute('inert', '');
      gameShell.setAttribute('aria-hidden', 'true');
    } else {
      gameShell.removeAttribute('inert');
      gameShell.removeAttribute('aria-hidden');
    }
  }

  function focusSafely(el) {
    if (!el || typeof el.focus !== 'function') return;
    try {
      el.focus({ preventScroll: true });
    } catch (_) {
      try {
        el.focus();
      } catch (__) { /* ignore */ }
    }
  }

  function getActiveModal() {
    if (startOverlay && !startOverlay.classList.contains('hidden') && !startOverlay.classList.contains('pointer-events-none')) {
      return startOverlay;
    }
    if (victoryModal && !victoryModal.classList.contains('hidden')) {
      return victoryModal;
    }
    return null;
  }

  function handleModalFocusTrap(e) {
    if (e.key !== 'Tab') return;
    const modal = getActiveModal();
    if (!modal) return;

    const focusables = Array.prototype.slice.call(
      modal.querySelectorAll('a[href], button:not([disabled]), textarea, input, [tabindex]:not([tabindex="-1"])')
    ).filter(function (node) {
      return node.offsetParent !== null;
    });

    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    if (e.shiftKey) {
      if (document.activeElement === first || !modal.contains(document.activeElement)) {
        e.preventDefault();
        focusSafely(last);
      }
    } else {
      if (document.activeElement === last || !modal.contains(document.activeElement)) {
        e.preventDefault();
        focusSafely(first);
      }
    }
  }

  // ==================== UI HELPERS ====================
  function setDialogue(text, badge, srPrefix) {
    dialogueText.textContent = text;
    if (badge) {
      dialogueBadge.textContent = badge;
      dialogueBadge.classList.remove('hidden');
    } else {
      dialogueBadge.classList.add('hidden');
    }
    portraitSvg.classList.remove('capy-hop');
    void portraitSvg.offsetWidth;
    portraitSvg.classList.add('capy-hop');

    announceForScreenReader((srPrefix ? srPrefix + ': ' : '') + text);
  }

  function spawnToast(targetGroup, event, text) {
    const rect = sceneContainer.getBoundingClientRect();
    let x = rect.width / 2;
    let y = rect.height / 2;

    if (event && typeof event.clientX === 'number' && typeof event.clientY === 'number' && (event.clientX !== 0 || event.clientY !== 0)) {
      x = event.clientX - rect.left;
      y = event.clientY - rect.top;
    } else if (targetGroup && typeof targetGroup.getBoundingClientRect === 'function') {
      const groupRect = targetGroup.getBoundingClientRect();
      if (groupRect.width > 0 && groupRect.height > 0) {
        x = (groupRect.left + groupRect.width / 2) - rect.left;
        y = (groupRect.top + groupRect.height / 2) - rect.top;
      }
    }

    const el = document.createElement('div');
    el.className = 'float-toast bg-[#0F172A] text-[#FBBF24] border-2 border-white font-bold text-xs sm:text-sm px-3 py-1 rounded-full shadow-lg whitespace-nowrap';
    el.textContent = text;
    floatingLayer.appendChild(el);

    const halfWidth = Math.ceil((el.offsetWidth || 128) / 2) + 8;
    const minX = Math.min(halfWidth, rect.width / 2);
    const maxX = Math.max(minX, rect.width - halfWidth);
    const clampedX = Math.max(minX, Math.min(maxX, x));
    const clampedY = Math.max(30, Math.min(Math.max(30, rect.height - 28), y));

    el.style.left = clampedX + 'px';
    el.style.top = clampedY + 'px';

    window.setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 1200);
  }

  function clearHints() {
    document.querySelectorAll('.hint-shimmer').forEach(function (el) {
      el.classList.remove('hint-active');
      el.style.display = 'none';
    });
  }

  function clearFloatingToasts() {
    if (!floatingLayer) return;
    while (floatingLayer.firstChild) {
      floatingLayer.removeChild(floatingLayer.firstChild);
    }
  }

  function resetShareUi() {
    if (shareFeedback) {
      shareFeedback.textContent = '';
      shareFeedback.classList.add('hidden');
    }
    if (manualShareBox) {
      manualShareBox.classList.add('hidden');
    }
    if (manualShareInput) {
      manualShareInput.value = '';
    }
  }

  function updateLeakHotspotAria(id, discovered) {
    const group = document.getElementById('leak-' + id);
    if (!group) return;
    const base = group.getAttribute('data-base-label') || id;
    if (discovered) {
      group.setAttribute('aria-label', base + ' — Found: ' + LEAKS[id].label);
    } else {
      group.setAttribute('aria-label', base);
    }
  }

  function updateChecklistItem(id, discovered) {
    const li = document.getElementById('check-' + id);
    if (!li) return;
    const spanClass = id === 'bills' ? 'col-span-2 sm:col-span-2 md:col-span-1 ' : '';
    li.innerHTML = '';

    const badgeSpan = document.createElement('span');
    badgeSpan.setAttribute('aria-hidden', 'true');
    const textSpan = document.createElement('span');
    textSpan.className = 'leading-tight break-words';

    if (discovered) {
      li.className = spanClass + 'flex items-center gap-1.5 bg-[#DCFCE7] border border-[#16A34A] rounded-lg px-2 py-1.5 text-[#111827] min-w-0';
      badgeSpan.className = 'w-4 h-4 rounded-full bg-[#15803D] text-white flex items-center justify-center text-[10px] font-extrabold shrink-0';
      badgeSpan.textContent = '✓';
      textSpan.textContent = LEAKS[id].label;
    } else {
      li.className = spanClass + 'flex items-center gap-1.5 bg-white border border-slate-300 rounded-lg px-2 py-1.5 text-slate-600 min-w-0';
      badgeSpan.className = 'w-4 h-4 rounded-full border-2 border-slate-500 flex items-center justify-center text-[10px] font-bold shrink-0';
      badgeSpan.textContent = '?';
      textSpan.textContent = 'Undiscovered';
    }

    li.appendChild(badgeSpan);
    li.appendChild(textSpan);
  }

  // ==================== GAME FLOW ====================
  function startGame() {
    if (state.started && !state.finished) return;
    ensureAudio();

    state.started = true;
    state.finished = false;
    state.hintsUsed = 0;

    if (state.startHideTimeoutId !== null) {
      clearTimeout(state.startHideTimeoutId);
      state.startHideTimeoutId = null;
    }

    setBackgroundInert(false);
    startOverlay.classList.add('opacity-0', 'pointer-events-none');
    state.startHideTimeoutId = window.setTimeout(function () {
      startOverlay.classList.add('hidden');
      state.startHideTimeoutId = null;
    }, 200);

    setDialogue('Case open! Tap any item in the office that looks like a hidden business leak.', 'Investigating');
    startAccurateTimer();
    focusSafely(document.getElementById('leak-map'));

    trackGameEvent('game_start', { round_number: state.roundNumber });
  }

  function openVictoryModal() {
    playSound('victory');
    finalTimeEl.textContent = formatTime(state.finalElapsedSeconds);
    resetShareUi();
    setBackgroundInert(true);
    victoryModal.classList.remove('hidden');
    focusSafely(victoryPrimaryCta);
    announceForScreenReader(
      'All 5 leaks found in ' + formatTime(state.finalElapsedSeconds) + '. You found all five leaks. What might your real business be missing?'
    );
  }

  function handleLeakClick(id, event) {
    if (!state.started || state.finished) return;
    const leak = LEAKS[id];
    if (!leak) return;

    if (state.found.has(id)) {
      setDialogue('Already logged: ' + leak.label + '. Keep scanning for the remaining leaks!', 'Logged');
      return;
    }

    clearHints();
    state.found.add(id);
    playSound('leak');

    const group = document.getElementById('leak-' + id);
    if (group) {
      const badge = group.querySelector('.found-badge');
      if (badge) badge.style.display = 'block';
    }

    const foundCount = state.found.size;
    leakCountEl.textContent = foundCount + '/5';
    updateChecklistItem(id, true);
    updateLeakHotspotAria(id, true);
    setDialogue(leak.finding, foundCount + ' of 5', 'Leak ' + foundCount + ' of 5 found');
    spawnToast(group, event, '+1 Leak Found!');

    if (foundCount === LEAK_IDS.length) {
      state.finished = true;
      const finalSec = freezeFinalTimer();
      trackGameEvent('game_complete', {
        elapsed_seconds: finalSec,
        hints_used: state.hintsUsed
      });
      state.victoryTimeoutId = window.setTimeout(function () {
        state.victoryTimeoutId = null;
        openVictoryModal();
      }, 650);
    }
  }

  function handleDecoyClick(decoyId) {
    if (!state.started || state.finished) return;
    if (!DECOYS[decoyId]) return;
    playSound('decoy');
    setDialogue(DECOYS[decoyId], 'Not a Leak', 'Not a leak');
  }

  function triggerHint() {
    if (!state.started || state.finished) return;
    const unfound = LEAK_IDS.filter(function (id) {
      return !state.found.has(id);
    });
    if (unfound.length === 0) return;

    state.hintsUsed += 1;
    clearHints();
    const targetId = unfound[0];
    const group = document.getElementById('leak-' + targetId);
    if (group) {
      const shimmer = group.querySelector('.hint-shimmer');
      if (shimmer) {
        shimmer.style.display = 'block';
        void shimmer.offsetWidth;
        shimmer.classList.add('hint-active');
      }
    }
    playSound('hint');
    setDialogue(LEAKS[targetId].hint, 'Hint', 'Hint');
  }

  // ==================== SCORE SHARING (WEB SHARE -> CLIPBOARD -> MANUAL FALLBACK) ====================
  function buildShareMessage() {
    const timeStr = formatTime(state.finalElapsedSeconds);
    return (
      'I spotted all 5 hidden business leaks in ' +
      timeStr +
      ' playing Capybara Detective by BaraTrust! Can you beat my time?\n\n' +
      CANONICAL_GAME_URL
    );
  }

  function isUserCanceledShareError(err) {
    if (!err) return false;
    const name = String(err.name || '');
    const msg = String(err.message || '');
    return name === 'AbortError' || /abort|cancel/i.test(msg);
  }

  function showShareSuccess(message, method) {
    if (manualShareBox) manualShareBox.classList.add('hidden');
    if (shareFeedback) {
      shareFeedback.textContent = message;
      shareFeedback.classList.remove('hidden');
    }
    trackGameEvent('game_share', {
      elapsed_seconds: state.finalElapsedSeconds,
      hints_used: state.hintsUsed,
      share_method: method
    });
  }

  function showManualCopyFallback(text) {
    if (!manualShareBox || !manualShareInput) return;
    if (shareFeedback) {
      shareFeedback.textContent = '';
      shareFeedback.classList.add('hidden');
    }
    manualShareInput.value = text;
    manualShareBox.classList.remove('hidden');
    focusSafely(manualShareInput);
    try {
      manualShareInput.select();
      manualShareInput.setSelectionRange(0, text.length);
    } catch (_) {
      // Non-blocking
    }
  }

  async function handleShareScore() {
    resetShareUi();
    const text = buildShareMessage();

    // 1. Native Web Share API where supported
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      const shareData = {
        title: 'Capybara Detective: Spot the 5 Leaks',
        text: text
      };
      let canUseWebShare = true;
      if (typeof navigator.canShare === 'function') {
        try {
          canUseWebShare = Boolean(navigator.canShare(shareData));
        } catch (_) {
          canUseWebShare = false;
        }
      }
      if (canUseWebShare) {
        try {
          await navigator.share(shareData);
          showShareSuccess('Score shared!', 'web_share');
          return;
        } catch (err) {
          if (isUserCanceledShareError(err)) {
            // User canceled the native share sheet: do not display an error or false success
            return;
          }
          // Non-abort error: fall through to modern Clipboard API
        }
      }
    }

    // 2. Modern Clipboard API fallback
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      try {
        await navigator.clipboard.writeText(text);
        showShareSuccess('Score & game link copied to clipboard!', 'clipboard');
        return;
      } catch (_) {
        // Fall through to accessible manual-copy box
      }
    }

    // 3. Accessible manual-copy fallback (only claims copied if user actually copies)
    showManualCopyFallback(text);
  }

  function resetGame() {
    clearActiveTimers();
    clearHints();
    clearFloatingToasts();
    resetShareUi();

    state.found.clear();
    state.hintsUsed = 0;
    state.finished = false;
    state.started = true;
    state.roundNumber += 1;

    leakCountEl.textContent = '0/5';

    LEAK_IDS.forEach(function (id) {
      updateChecklistItem(id, false);
      updateLeakHotspotAria(id, false);
      const group = document.getElementById('leak-' + id);
      if (group) {
        const badge = group.querySelector('.found-badge');
        if (badge) badge.style.display = 'none';
      }
    });

    victoryModal.classList.add('hidden');
    setBackgroundInert(false);
    syncSoundButtonUi();
    setDialogue('Fresh case file! See if you can spot all 5 hidden business leaks even faster.', 'New Round');

    startAccurateTimer();
    focusSafely(document.getElementById('leak-map'));

    trackGameEvent('game_replay', { round_number: state.roundNumber });
  }

  // ==================== ONE-TIME EVENT LISTENERS ====================
  startBtn.addEventListener('click', startGame);
  hintBtn.addEventListener('click', triggerHint);
  shareBtn.addEventListener('click', function () {
    void handleShareScore();
  });
  playAgainBtn.addEventListener('click', resetGame);

  soundBtn.addEventListener('click', function () {
    state.muted = !state.muted;
    syncSoundButtonUi();
    if (!state.muted) {
      ensureAudio();
    }
  });

  if (victoryPrimaryCta) {
    victoryPrimaryCta.addEventListener('click', function () {
      trackGameEvent('game_reality_check_click', {
        elapsed_seconds: state.finalElapsedSeconds,
        hints_used: state.hintsUsed
      });
    });
  }

  if (manualShareInput) {
    manualShareInput.addEventListener('copy', function () {
      showShareSuccess('Score & game link copied to clipboard!', 'manual_copy');
    });
  }

  document.querySelectorAll('[data-leak]').forEach(function (el) {
    const id = el.getAttribute('data-leak');
    el.addEventListener('click', function (e) {
      handleLeakClick(id, e);
    });
    el.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleLeakClick(id, e);
      }
    });
  });

  document.querySelectorAll('[data-decoy]').forEach(function (el) {
    const id = el.getAttribute('data-decoy');
    el.addEventListener('click', function () {
      handleDecoyClick(id);
    });
    el.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleDecoyClick(id);
      }
    });
  });

  portraitBtn.addEventListener('click', function () {
    if (!state.started || state.finished) return;
    handleDecoyClick('photo');
  });

  document.addEventListener('keydown', handleModalFocusTrap);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) {
      syncTimerDisplay();
    }
  });

  // ==================== INITIALIZATION ====================
  syncSoundButtonUi();
  setBackgroundInert(true);
  focusSafely(startBtn);
  initProductionAnalytics();
  trackGameEvent('game_view', {});
})();
