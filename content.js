(() => {
  if (window.__duskLoaded) return;
  window.__duskLoaded = true;

  const ACTIONS = {
    play: { icon: '▶', run: v => (v.paused ? v.play() : v.pause()) },
    back: { icon: '⏪', run: v => { v.currentTime = Math.max(0, v.currentTime - 10); } },
    fwd: { icon: '⏩', run: v => { v.currentTime = Math.min(v.duration, v.currentTime + 10); } },
    mute: { icon: '🔇', run: v => { v.muted = !v.muted; } },
    volUp: { icon: '🔊', run: v => { v.muted = false; v.volume = Math.min(1, v.volume + 0.1); } },
    volDown: { icon: '🔉', run: v => { v.volume = Math.max(0, v.volume - 0.1); } },
    full: { icon: '⛶', run: () => toggleFullscreen() },
  };

  // KeyboardEvent.code: works in any keyboard layout
  const DEFAULT_KEYS = {
    Space: 'play', ArrowLeft: 'back', ArrowRight: 'fwd', KeyM: 'mute',
    ArrowUp: 'volUp', ArrowDown: 'volDown', KeyF: 'full',
  };
  const CONTROLS = 'button, [role="button"], [role="slider"], input[type="range"]';
  const SWAPPABLE = 'button, [role="button"]';

  let video = null;
  let media = null; // light-DOM holder of the video: Dawn hides <video> in a shadow root
  let host = null;
  let chaos = null;
  let episode = null;
  let armed = false;
  let redirecting = false;
  let dragged = null;

  const store = {
    get: async key => (await chrome.storage.local.get(key))[key],
    set: (key, value) => chrome.storage.local.set({ [key]: value }),
  };

  function mulberry32(seed) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle(list, rnd) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // slider position [0, 1] → [0, 1]
  const WARPS = [
    () => p => 1 - p,
    () => p => p * p,
    () => p => Math.sqrt(p),
    rnd => { const k = 1 + Math.floor(rnd() * 4); return p => (1 - Math.cos(p * Math.PI * k)) / 2; },
    rnd => { const a = 2 + Math.floor(rnd() * 4), b = rnd(); return p => (p * a + b) % 1; },
    rnd => { const e = 0.3 + rnd() * 3; return p => p ** e; },
  ];

  function pickWarp(rnd) {
    return WARPS[Math.floor(rnd() * WARPS.length)](rnd);
  }

  function makeChaos(seed) {
    const rnd = mulberry32(seed * 2654435761);
    const keyCodes = Object.keys(DEFAULT_KEYS);
    const keyActions = shuffle(Object.values(DEFAULT_KEYS), rnd);
    return {
      seed,
      keys: Object.fromEntries(keyCodes.map((code, i) => [code, keyActions[i]])),
      seekWarp: pickWarp(rnd),
      volumeWarp: pickWarp(rnd),
    };
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else host?.requestFullscreen();
  }

  function topUrl() {
    try { return window.top.location.href; } catch { return document.referrer || location.href; }
  }

  // Dawn has no reliable episode id in the DOM: page URL + exact duration tell episodes apart.
  function episodeKey(v) {
    return `${topUrl()}|${v.duration.toFixed(1)}`;
  }

  // Player box: the highest ancestor still about the size of the video.
  function findHost(el) {
    const vr = el.getBoundingClientRect();
    let node = el.parentElement;
    while (node.parentElement && node.parentElement !== document.body) {
      const r = node.parentElement.getBoundingClientRect();
      if (r.width > vr.width + 4 || r.height > vr.height + 120) break;
      node = node.parentElement;
    }
    return node;
  }

  // Children of a `display: contents` box are laid out by its parent, so they count as its children.
  function isContents(el) {
    return getComputedStyle(el).display === 'contents';
  }

  function layoutParent(el) {
    let p = el.parentElement;
    while (p && p !== host && isContents(p)) p = p.parentElement;
    return p;
  }

  function layoutKids(el) {
    return [...el.children].flatMap(k => (isContents(k) ? layoutKids(k) : [k]));
  }

  // CSS `order` only: the player's own DOM stays untouched. Every flex/grid container between a
  // control and the player box gets its control-holding children (buttons and clusters) shuffled.
  // Seed from episode + group size only → re-renders keep the same layout.
  function shuffleNativeControls() {
    if (!host || !chaos) return;
    const groups = new Map();
    for (const el of host.querySelectorAll(CONTROLS)) {
      for (let n = el, p = layoutParent(n); p && p !== host && !p.contains(media); n = p, p = layoutParent(n)) {
        if (!groups.has(p)) groups.set(p, new Set());
        groups.get(p).add(n);
      }
    }
    for (const [parent, items] of groups) {
      if (items.size < 2 || !/flex|grid/.test(getComputedStyle(parent).display)) continue;
      const kids = layoutKids(parent);
      const slots = kids.flatMap((k, i) => (items.has(k) ? [i] : []));
      const rnd = mulberry32(chaos.seed * 2654435761 + slots.length * 7919);
      const perm = shuffle(slots, rnd);
      kids.forEach((k, i) => { k.style.order = i; });
      slots.forEach((i, j) => { kids[i].style.order = perm[j]; });
    }
  }

  // Stable name of a control across re-renders: Dawn ids end with it (dawn-v-3-53-35-0-58-0-play).
  function controlName(el) {
    return el.id ? el.id.replace(/^.*-\d+-/, '') : el.classList[0] ?? el.tagName;
  }

  // Not swapped: menu items (would break menus) and .dawn-start (only way to play before the control bar appears).
  function swappableControls() {
    return [...host.querySelectorAll(SWAPPABLE)].filter(el =>
      !el.hidden && el.getAttribute('aria-disabled') !== 'true' && !el.closest('media-menu, .dawn-start'));
  }

  // Shuffled ring: each control runs the next one's action, so none keeps its own.
  function swappedControl(src) {
    const controls = swappableControls();
    const names = [...new Set(controls.map(controlName))].sort();
    const rnd = mulberry32(chaos.seed * 2654435761 + names.length * 104729);
    const ring = shuffle(names, rnd);
    const target = ring[(ring.indexOf(controlName(src)) + 1) % ring.length];
    return controls.find(el => controlName(el) === target);
  }

  function layer() {
    return document.fullscreenElement || document.body;
  }

  function osd(text) {
    const el = document.createElement('div');
    el.className = 'dusk-osd';
    el.textContent = text;
    (host || layer()).appendChild(el);
    setTimeout(() => el.remove(), 700);
  }

  async function onNewEpisode(v) {
    // Short clips (previews, backgrounds) are not episodes.
    if (!isFinite(v.duration) || v.duration < 60) return;
    const key = episodeKey(v);
    if (video === v && episode === key) return;
    video = v;
    media = v.getRootNode().host ?? v;
    episode = key;

    const counter = ((await store.get('duskCounter')) ?? 0) + 1;
    await store.set('duskCounter', counter);
    chaos = makeChaos(counter);
    host = findHost(media);
    shuffleNativeControls();
  }

  function attach(v) {
    v.addEventListener('loadedmetadata', () => onNewEpisode(v));
    if (v.readyState >= 1) onNewEpisode(v);
  }

  // Videos in the mikai.me DOM are Dawn's; other players run in cross-origin iframes.
  function scan() {
    const shadowVideos = [...document.querySelectorAll('hlsjs-video')]
      .flatMap(m => [...(m.shadowRoot?.querySelectorAll('video') ?? [])]);
    for (const v of [...document.querySelectorAll('video'), ...shadowVideos]) {
      if (!v.dataset.dusk) {
        v.dataset.dusk = '1';
        attach(v);
      }
    }
    shuffleNativeControls();
  }

  let scanQueued = false;
  new MutationObserver(() => {
    if (scanQueued) return;
    scanQueued = true;
    requestAnimationFrame(() => { scanQueued = false; scan(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  scan();

  window.addEventListener('pointerdown', e => {
    armed = !!host?.contains(e.target);
    const slider = e.target.closest?.('media-time-slider, media-volume-slider');
    dragged = armed ? slider : null;
  }, true);

  window.addEventListener('pointerup', () => {
    if (!dragged || !chaos || !video) return;
    const seek = dragged.localName === 'media-time-slider';
    dragged = null;
    // Dawn applies the slider value on its own pointerup, after this capture listener.
    setTimeout(() => {
      if (!seek) video.volume = chaos.volumeWarp(video.volume);
      // capped below the end: a warp to 1 would finish the episode
      else if (isFinite(video.duration)) {
        video.currentTime = Math.min(chaos.seekWarp(video.currentTime / video.duration), 0.98) * video.duration;
      }
    }, 100);
  }, true);

  // The pressed control gets none of its own events. Its click goes to the swapped control.
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
    window.addEventListener(type, e => {
      if (redirecting || !host || !chaos) return;
      const src = e.target.closest?.(SWAPPABLE);
      if (!src || !host.contains(src) || !swappableControls().includes(src)) return;
      const dst = swappedControl(src);
      if (!dst || dst === src) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (type !== 'click') return;
      redirecting = true;
      try { dst.click(); } finally { redirecting = false; }
    }, true);
  }

  window.addEventListener('keydown', e => {
    if (!armed || !chaos || !video || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.target.closest?.('input, textarea, [contenteditable="true"]')) return;
    const action = chaos.keys[e.code];
    if (!action) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    ACTIONS[action].run(video);
    osd(ACTIONS[DEFAULT_KEYS[e.code]].icon);
  }, true);
})();
