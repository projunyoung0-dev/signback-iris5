/* SignBack — app. Vanilla JS single-page app, no build step, no dependencies. */
(function () {
  'use strict';

  var API = window.SignBackApi;
  var CFG = window.SIGNBACK_CONFIG || {};
  var main = document.getElementById('main');

  var K_PROGRESS = 'signback_progress_v1';
  var K_CUSTOM = 'signback_custom_sets_v1';
  var K_TYPE = 'signback_textsize_v1';
  var K_DRAFT = 'signback_build_draft_v1';

  var BUILTIN = [];
  var currentCleanup = null;

  /* ---------------- small helpers ---------------- */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  var LS = {
    get: function (key, fallback) {
      try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
    },
    set: function (key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
    }
  };

  var toastTimer = null;
  function toast(msg) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2800);
  }

  function speak(text) {
    if (!('speechSynthesis' in window)) { toast('This browser cannot speak text aloud.'); return; }
    try {
      window.speechSynthesis.cancel();
      var u = new SpeechSynthesisUtterance(text);
      u.lang = 'en-US';
      u.rate = 0.95;
      window.speechSynthesis.speak(u);
    } catch (e) { toast('This browser cannot speak text aloud.'); }
  }

  function b64urlEncode(str) {
    return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDecode(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return decodeURIComponent(escape(atob(s)));
  }

  /* ---------------- answer scoring ---------------- */

  function normText(s) {
    return String(s || '').toLowerCase()
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[^a-z0-9' ]+/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }

  function tokenMatches(alt, tokens, text) {
    var a = normText(alt);
    if (!a) return false;
    if (a.indexOf(' ') !== -1) return text.indexOf(a) !== -1;
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (t === a) return true;
      if (t === a + 's' || t === a + 'es' || t === a + 'd' || t === a + 'ed') return true;
      if (a.length >= 4 && t.indexOf(a) === 0) return true;
    }
    return false;
  }

  function scoreAnswer(phrase, recognized) {
    var text = normText(recognized);
    var tokens = text ? text.split(' ') : [];
    var groups = phrase.keys || [];
    var matched = groups.map(function (g) {
      var ok = false;
      for (var i = 0; i < g.length; i++) { if (tokenMatches(g[i], tokens, text)) { ok = true; break; } }
      return { key: g[0], ok: ok };
    });
    var hit = matched.filter(function (m) { return m.ok; }).length;
    var total = groups.length;
    return {
      text: text, tokens: tokens, matched: matched, hit: hit, total: total,
      score: total ? Math.round(100 * hit / total) : 0
    };
  }

  var STOP = ['a', 'an', 'the', 'is', 'are', 'am', 'be', 'to', 'of', 'in', 'on', 'at', 'for', 'and', 'or',
    'i', "i'm", 'im', 'my', 'your', 'you', 'me', 'it', 'that', 'this', 'do', 'does', 'did', 'we', 'they',
    'he', 'she', 'with', 'have', 'has', 'had', 'will', 'would', 'can', 'could', 'very', 'really', 'just'];

  function suggestKeys(text) {
    var toks = normText(text).split(' ').filter(Boolean);
    var words = toks.filter(function (t) { return STOP.indexOf(t) === -1 && t.length > 1; });
    if (!words.length) words = toks;
    words = words.slice(0, 4).map(function (w) { return w.replace(/'s$/, ''); });
    return words.join(', ');
  }

  function parseKeys(spec, text) {
    var raw = String(spec || '').trim();
    if (!raw) raw = suggestKeys(text);
    var groups = raw.split(',').map(function (g) {
      return g.split('|').map(function (a) { return normText(a); }).filter(Boolean);
    }).filter(function (g) { return g.length; });
    return groups;
  }

  function keysInline(keys) {
    return (keys || []).map(function (g) { return '<span class="key-pill">' + esc(g[0]) + '</span>'; }).join(' ');
  }

  /* ---------------- sets ---------------- */

  function customSets() { return LS.get(K_CUSTOM, []); }

  function allSets() { return BUILTIN.concat(customSets()); }

  function findSet(id) {
    var list = allSets();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function progressKey(setId, phraseId) { return setId + '/' + phraseId; }

  function setProgress(setId, phrases) {
    var prog = LS.get(K_PROGRESS, {});
    var done = 0;
    phrases.forEach(function (p) { if (prog[progressKey(setId, p.id)]) done++; });
    return { done: done, total: phrases.length };
  }

  function saveResult(setId, phraseId, score) {
    var prog = LS.get(K_PROGRESS, {});
    var k = progressKey(setId, phraseId);
    var cur = prog[k] || { best: 0, tries: 0 };
    cur.tries += 1;
    cur.best = Math.max(cur.best || 0, score);
    prog[k] = cur;
    LS.set(K_PROGRESS, prog);
  }

  /* ---------------- text size ---------------- */

  var TS_LABELS = ['Normal', 'Large', 'Larger'];
  function restoreTextSize() {
    var idx = LS.get(K_TYPE, 0);
    applyTextSize(idx);
  }
  function applyTextSize(idx) {
    idx = Math.max(0, Math.min(2, idx | 0));
    document.documentElement.classList.remove('ts-1', 'ts-2');
    if (idx === 1) document.documentElement.classList.add('ts-1');
    if (idx === 2) document.documentElement.classList.add('ts-2');
    LS.set(K_TYPE, idx);
  }
  function cycleTextSize() {
    var idx = (LS.get(K_TYPE, 0) + 1) % 3;
    applyTextSize(idx);
    toast('Text size: ' + TS_LABELS[idx]);
  }

  /* ---------------- header / modal ---------------- */

  var dlg, dlgVideo, dlgSlow, dlgTitle;
  function setupModal() {
    dlg = document.getElementById('demo-dialog');
    dlgVideo = document.getElementById('demo-video');
    dlgSlow = document.getElementById('demo-slow');
    dlgTitle = document.getElementById('demo-title');
    if (!dlg) return;

    document.getElementById('demo-close').addEventListener('click', closeDemo);
    dlgSlow.addEventListener('change', function () {
      dlgVideo.playbackRate = dlgSlow.checked ? 0.5 : 1;
    });
    dlg.addEventListener('close', function () {
      try { dlgVideo.pause(); } catch (e) {}
      dlgVideo.removeAttribute('src');
      try { dlgVideo.load(); } catch (e) {}
    });
    dlg.addEventListener('click', function (e) { if (e.target === dlg) closeDemo(); });
  }

  function openDemo(phrase) {
    if (!dlg || !phrase) return;
    var src = 'assets/demo/' + phrase.id + '.mp4';
    dlgTitle.textContent = 'Signing avatar — “' + phrase.text + '”';
    dlgVideo.src = src;
    dlgVideo.playbackRate = dlgSlow.checked ? 0.5 : 1;
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    var p = dlgVideo.play();
    if (p && p.catch) p.catch(function () {});
  }
  function closeDemo() {
    if (!dlg) return;
    if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open');
  }

  /* ---------------- routing ---------------- */

  function parts() {
    return location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  }

  function route() {
    if (currentCleanup) { try { currentCleanup(); } catch (e) {} currentCleanup = null; }
    var p = parts();
    window.scrollTo(0, 0);
    if (p.length === 0) return renderHome();
    if (p[0] === 'about') return renderAbout();
    if (p[0] === 'build') return renderBuild();
    if (p[0] === 'done' && p[1]) return renderDone(p[1]);
    if (p[0] === 'set' && p[1] === 'shared' && p[2]) return renderShared(p[2]);
    if (p[0] === 'set' && p[1]) return openSet(p[1]);
    return renderHome();
  }

  function openSet(id) {
    var set = findSet(id);
    if (!set) { renderHome(); toast('That practice set could not be found.'); return; }
    renderPractice(set, {});
  }

  /* ---------------- home ---------------- */

  function setCardHtml(set) {
    var pr = setProgress(set.id, set.phrases);
    var pct = pr.total ? Math.round(100 * pr.done / pr.total) : 0;
    return '<a class="set-card" href="#/set/' + encodeURIComponent(set.id) + '">' +
      '<span class="set-name">' + esc(set.name) + '</span>' +
      '<span class="set-desc">' + esc(set.desc || '') + '</span>' +
      '<span class="set-foot"><span class="bar" aria-hidden="true"><i style="width:' + pct + '%"></i></span>' +
      '<span>' + pr.done + ' of ' + pr.total + ' practised</span></span>' +
      '</a>';
  }

  function renderHome() {
    var cards = BUILTIN.map(setCardHtml).join('');
    var custom = customSets();
    var customHtml = custom.length
      ? '<h2 class="section-title">Your sets</h2><p class="section-sub">Practice sets you made, kept in this browser.</p>' +
        '<div class="set-grid">' + custom.map(function (s) {
          return '<div class="set-card">' +
            '<a class="set-name" href="#/set/' + encodeURIComponent(s.id) + '" style="text-decoration:none;color:inherit">' + esc(s.name) + '</a>' +
            '<span class="set-desc">' + s.phrases.length + ' phrase' + (s.phrases.length === 1 ? '' : 's') + '</span>' +
            '<span class="set-foot"><a href="#/set/' + encodeURIComponent(s.id) + '" style="font-weight:700">Practise</a>' +
            '<button class="fb-btn" type="button" data-del="' + esc(s.id) + '" style="margin-left:auto">Delete</button></span>' +
            '</div>';
        }).join('') + '</div>'
      : '';

    main.innerHTML =
      '<section class="hero">' +
        '<h1>Sign it. <span class="thin">See it understood.</span></h1>' +
        '<p class="lede">ASL practice that reads your signing — not your voice. Pick a set, sign your answer to the camera, and get instant feedback from SignSpeak’s IRIS 5 model.</p>' +
        '<div class="hero-actions">' +
          '<a class="btn-primary" href="#/set/basics">Start with First Signs</a>' +
          '<a class="btn-secondary" href="#/build">Make your own set</a>' +
        '</div>' +
      '</section>' +

      '<h2 class="section-title">Practice sets</h2>' +
      '<p class="section-sub">Short sets of everyday phrases. Tick them off one sign at a time.</p>' +
      '<div class="set-grid">' + cards +
        '<a class="set-card build" href="#/build"><span class="set-name">Make your own set</span>' +
        '<span class="set-desc">Pick your own phrases — and the key signs SignBack should listen for.</span></a>' +
      '</div>' +
      customHtml +

      '<h2 class="section-title">How it works</h2>' +
      '<ol class="how-list">' +
        '<li><h3>Sign your answer</h3><p>Pick a phrase, press <strong>Start signing</strong> and sign it to your camera.</p></li>' +
        '<li><h3>IRIS 5 writes it down</h3><p>SignSpeak’s IRIS 5 model reads your ASL and turns it into English text while you sign.</p></li>' +
        '<li><h3>See what came through</h3><p>SignBack checks the key signs, shows what it heard, and lets you try again, watch the signing avatar, or tell Sign-Speak when a sign was read wrong.</p></li>' +
      '</ol>' +

      '<div class="note-strip">' +
        '<span><strong>No sound needed.</strong> Everything here works in silence: text, symbols and a signing avatar.</span>' +
        '<span><strong>No account.</strong> Progress stays in this browser.</span>' +
        '<span><strong>Private.</strong> Camera video goes straight to Sign-Speak only while you are signing.</span>' +
      '</div>';

    Array.prototype.forEach.call(main.querySelectorAll('[data-del]'), function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-del');
        var list = customSets().filter(function (s) { return s.id !== id; });
        LS.set(K_CUSTOM, list);
        renderHome();
        toast('Set deleted.');
      });
    });
  }

  /* ---------------- about ---------------- */

  function renderAbout() {
    var repo = CFG.repoUrl || 'https://github.com/projunyoung0-dev/signback-iris5';
    main.innerHTML =
      '<section class="about">' +
        '<h1>How SignBack works</h1>' +
        '<p>SignBack is a small browser app for practising American Sign Language. It is built around one idea: a signing learner should not need a microphone, a voice, or a script to get feedback.</p>' +

        '<h2>What the Sign-Speak API does here</h2>' +
        '<table class="api-table">' +
          '<tr><th>Live practice</th><td><code>POST /v1/realtime/client_secrets</code> → WebRTC call to <code>POST /v1/realtime/calls</code>. A data channel named <code>sign-speak-events</code> carries <code>slr.start</code>, <code>slr.stop</code>, <code>slr.transcript.delta</code> and <code>slr.transcript.done</code>. Final model <code>iris.5.glance</code>, interim <code>iris.5.glimpse</code>.</td></tr>' +
          '<tr><th>Upload a video</th><td><code>POST /v1/files</code> (purpose: input) → <code>POST /v1/sign/translations</code> (model <code>iris.5.glance</code>, <code>sign_language: ase</code>) → poll <code>GET /v1/sign/translations/{id}</code> for the text and timed segments.</td></tr>' +
          '<tr><th>Signing avatar</th><td><code>POST /v1/sign/generations</code> (model <code>slg.3.md</code>, avatar <code>v2-subject-2</code>) made the “Watch the signing avatar” clips for each phrase. They are played in slow motion (<code>playbackRate 0.5</code>).</td></tr>' +
          '<tr><th>Community feedback</th><td>After each answer, <code>POST /v1/feedback</code> sends a rating (<code>good</code> / <code>bad</code>) and an optional correction for the recognised segment, straight back to Sign-Speak.</td></tr>' +
        '</table>' +

        '<h2>Privacy</h2>' +
        '<ul>' +
          '<li>The camera stream goes from your browser directly to Sign-Speak over WebRTC. SignBack has no server of its own, and no video or audio is stored by SignBack.</li>' +
          '<li>No accounts, no cookies, no analytics. Your progress, custom sets and text-size choice live in this browser’s local storage.</li>' +
          '<li>The page uses a Sign-Speak <em>publishable</em> key meant for browsers, capped by a credit budget. No secret key is ever sent to the browser.</li>' +
        '</ul>' +

        '<h2>Accessibility</h2>' +
        '<ul>' +
          '<li>Text-first: every step can be done without hearing anything.</li>' +
          '<li>Large, high-contrast controls; the <strong>Aa</strong> button in the header changes text size.</li>' +
          '<li>Keyboard operable, with live regions so a screen reader announces status, transcript and results.</li>' +
        '</ul>' +

        '<h2>Good to know</h2>' +
        '<ul>' +
          '<li>SignBack checks <em>key signs</em>, not exact wording — ASL and English do not line up word for word. Each phrase lists the key signs it listens for.</li>' +
          '<li>This is a practice tool, not a certified interpreter. Recognition can be wrong; if it is, use the feedback buttons so Sign-Speak can improve.</li>' +
          '<li>The shared demo runs on free hackathon API credits. When they run out, SignBack says so kindly.</li>' +
        '</ul>' +

        '<h2>Open source</h2>' +
        '<p>Source code and licence: <a href="' + esc(repo) + '" rel="noopener">' + esc(repo.replace(/^https?:\/\//, '')) + '</a> (MIT).</p>' +
        '<p class="muted-small">Built for The IRIS 5 Hackathon (Sign-Speak, December 2026 – January 2027) by Mujeok Notes.</p>' +
      '</section>';
  }

  /* ---------------- practice ---------------- */

  function renderPractice(set, opts) {
    opts = opts || {};
    var P = {
      set: set, index: 0, phase: 'idle', session: null, busy: false,
      interrupted: false, result: null, queuePos: null,
      interimText: '', finalText: '', segments: [], lastMode: null,
      procTimer: null, resultHandlers: null
    };

    var isShared = !!opts.shared;
    var canDemo = set.source === 'builtin';

    main.innerHTML =
      '<section class="practice">' +
        '<nav class="crumbs" aria-label="Breadcrumb">' +
          '<a href="#/">← All sets</a><span class="sep">·</span><span>' + esc(set.name) + '</span>' +
        '</nav>' +
        (isShared
          ? '<div class="banner"><p><strong>Shared set:</strong> “' + esc(set.name) + '” — ' + set.phrases.length + ' phrases, sent to you with SignBack.</p><button class="btn-secondary" id="save-shared" type="button">Save to my sets</button></div>'
          : (set.custom ? '<div class="banner"><p><strong>Your set:</strong> “' + esc(set.name) + '”.</p><button class="btn-secondary" id="share-set" type="button">Copy share link</button></div>' : '')) +

        '<div class="prompt-card">' +
          '<div class="prompt-top">' +
            '<span class="phrase-count" id="p-count"></span>' +
            '<span class="dots" id="p-dots" aria-hidden="true"></span>' +
          '</div>' +
          '<p class="prompt-label">Sign this</p>' +
          '<h1 class="prompt-text" id="p-prompt"></h1>' +
          '<p class="prompt-keys" id="p-keys"></p>' +
          '<div class="prompt-actions">' +
            '<button class="btn-secondary" id="p-demo" type="button"' + (canDemo ? '' : ' hidden') + '>▶ Watch the signing avatar</button>' +
            '<button class="btn-secondary" id="p-hear" type="button">🔊 Hear it in English</button>' +
          '</div>' +
        '</div>' +

        '<div class="practice-grid">' +
          '<div class="camera-card" id="p-cam">' +
            '<video id="p-video" autoplay muted playsinline aria-label="Camera preview"></video>' +
            '<div class="cam-empty" id="p-cam-empty">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h8A2.5 2.5 0 0 1 16 7.5v9A2.5 2.5 0 0 1 13.5 19h-8A2.5 2.5 0 0 1 3 16.5z"/><path d="m16 10 5-3v10l-5-3"/></svg>' +
              '<span class="cam-big">Your camera is off</span>' +
              '<span class="cam-sub">Press “Turn on camera”. Video goes straight to Sign-Speak only while you practise.</span>' +
            '</div>' +
            '<div class="status" id="p-status" role="status" aria-live="polite"></div>' +
          '</div>' +

          '<div class="side">' +
            '<button class="btn-primary btn-xl" id="p-main" type="button">Turn on camera</button>' +
            '<button class="btn-quiet" id="p-upload-btn" type="button">No camera? Use a video instead</button>' +
            '<input id="p-file" type="file" accept="video/*" hidden aria-label="Choose a sign language video">' +
            '<div class="transcript-card">' +
              '<h2>What IRIS 5 read</h2>' +
              '<p class="transcript empty" id="p-transcript" aria-live="polite">Your words will appear here as you sign.</p>' +
            '</div>' +
          '</div>' +
        '</div>' +

        '<div id="p-result"></div>' +
      '</section>';

    var el = {
      count: document.getElementById('p-count'),
      dots: document.getElementById('p-dots'),
      prompt: document.getElementById('p-prompt'),
      keys: document.getElementById('p-keys'),
      demo: document.getElementById('p-demo'),
      hear: document.getElementById('p-hear'),
      cam: document.getElementById('p-cam'),
      video: document.getElementById('p-video'),
      status: document.getElementById('p-status'),
      mainBtn: document.getElementById('p-main'),
      uploadBtn: document.getElementById('p-upload-btn'),
      file: document.getElementById('p-file'),
      transcript: document.getElementById('p-transcript'),
      result: document.getElementById('p-result')
    };

    function phrase() { return P.set.phrases[P.index]; }

    function setStatus(text, tone) {
      el.status.textContent = text || '';
      el.status.setAttribute('data-tone', tone || 'idle');
    }

    function renderTranscript(text, isInterim) {
      if (!text) {
        el.transcript.classList.add('empty');
        el.transcript.textContent = 'Your words will appear here as you sign.';
        return;
      }
      el.transcript.classList.remove('empty');
      el.transcript.innerHTML = isInterim
        ? '<span class="interim">' + esc(text) + '</span>'
        : esc(text);
    }

    function refreshMainButton() {
      var b = el.mainBtn;
      b.classList.remove('signing');
      b.disabled = false;
      b.style.display = '';
      switch (P.phase) {
        case 'idle': b.textContent = 'Turn on camera'; break;
        case 'connecting': b.textContent = 'Connecting to IRIS 5…'; b.disabled = true; break;
        case 'waiting': b.textContent = 'Waiting for a free slot…'; b.disabled = true; break;
        case 'ready': b.textContent = 'Start signing'; break;
        case 'starting': b.textContent = 'Starting…'; b.disabled = true; break;
        case 'signing': b.textContent = 'Done signing'; b.classList.add('signing'); break;
        case 'processing': b.textContent = 'Reading your sign…'; b.disabled = true; break;
        case 'result': b.style.display = 'none'; break;
      }
    }

    function setPhase(phase) {
      P.phase = phase;
      refreshMainButton();
    }

    function showPhrase() {
      var ph = phrase();
      var n = P.set.phrases.length;
      el.count.textContent = 'Phrase ' + (P.index + 1) + ' of ' + n;
      el.prompt.textContent = ph.text;
      el.keys.innerHTML = 'Key signs: ' + keysInline(ph.keys);
      var dots = '';
      for (var i = 0; i < n; i++) {
        var done = !!LS.get(K_PROGRESS, {})[progressKey(P.set.id, P.set.phrases[i].id)];
        dots += '<i class="' + (i === P.index ? 'now' : (done ? 'done' : '')) + '"></i>';
      }
      el.dots.innerHTML = dots;
      el.demo.hidden = !canDemo;
      P.interimText = ''; P.finalText = ''; P.segments = []; P.result = null;
      renderTranscript('', false);
      el.result.innerHTML = '';
      clearTimeout(P.procTimer);
      clearTimeout(P.startTimer);
    }

    /* ---- live session ---- */

    function attachStream(stream) {
      if (stream) {
        el.video.srcObject = stream;
        el.cam.classList.add('live');
        var pr = el.video.play();
        if (pr && pr.catch) pr.catch(function () {});
      } else {
        el.cam.classList.remove('live');
        try { el.video.srcObject = null; } catch (e) {}
      }
    }

    async function connectLive() {
      if (P.busy) return;
      P.busy = true;
      setPhase('connecting');
      setStatus('Asking for your camera…', 'busy');
      var session = new API.LiveSession({
        onMedia: attachStream,
        onStatus: function (text, tone) { setStatus(text, tone); },
        onEvent: handleEvent
      });
      P.session = session;
      try {
        await session.connect();
        // session.admitted can arrive before connect() resolves — don't undo it.
        if (P.phase === 'connecting' || P.phase === 'waiting') {
          setPhase('waiting');
          setStatus('Waiting for a free IRIS 5 slot…', 'wait');
        }
      } catch (err) {
        if (P.session === session) P.session = null;
        try { await session.close(); } catch (e) {}
        setPhase('idle');
        showError(err);
      } finally {
        P.busy = false;
      }
    }

    function handleEvent(msg) {
      switch (msg.type) {
        case 'session.created':
          break;
        case 'session.waiting':
          P.queuePos = msg.queue_position;
          if (P.phase !== 'signing' && P.phase !== 'processing') setPhase('waiting');
          setStatus('Waiting for a free IRIS 5 slot…' + (msg.queue_position ? ' (#' + msg.queue_position + ')' : ''), 'wait');
          break;
        case 'session.admitted':
          P.queuePos = null;
          if (P.phase !== 'signing' && P.phase !== 'processing' && P.phase !== 'result') {
            setPhase('ready');
            setStatus('Ready — press “Start signing”', 'ready');
          }
          break;
        case 'slr.started':
          clearTimeout(P.startTimer);
          if (P.phase !== 'result') { setPhase('signing'); setStatus('Listening — sign now', 'live'); }
          break;
        case 'slr.stopped':
          if (P.phase === 'processing') setStatus('Reading your sign…', 'busy');
          break;
        case 'slr.transcript.delta':
          P.interimText = msg.text || '';
          renderTranscript(P.interimText, true);
          break;
        case 'slr.transcript.done':
          finishWithResult({
            text: msg.text || '', segments: msg.segments || [],
            confidence: msg.confidence, source: 'live', model: msg.model
          });
          break;
        case 'error':
          clearTimeout(P.procTimer);
          clearTimeout(P.startTimer);
          if (P.session) { try { P.session.close(); } catch (e) {} P.session = null; }
          attachStream(null);
          setPhase('idle');
          showError({ code: msg.code || (msg.error && msg.error.code) || 'realtime_error', message: msg.message || (msg.error && msg.error.message) || 'The live session stopped.' });
          break;
        case 'session.ended':
          if (P.session && P.session.closedByUs) break;
          clearTimeout(P.procTimer);
          if (P.phase === 'starting' || P.phase === 'signing' || P.phase === 'processing' || P.phase === 'ready' || P.phase === 'waiting') {
            P.session = null;
            attachStream(null);
            setPhase('idle');
            showError({ code: msg.reason || 'session_ended', message: 'The live session ended (' + (msg.reason || 'closed') + '). Press “Try again”.' });
          }
          break;
      }
    }

    function startSigning() {
      if (!P.session || !P.session.admitted) return;
      P.interimText = ''; P.finalText = ''; P.segments = []; P.result = null;
      P.lastMode = 'live';
      el.result.innerHTML = '';
      renderTranscript('', false);
      try { P.session.start(); } catch (err) { showError(err); return; }
      setPhase('starting');
      setStatus('Getting ready to listen…', 'busy');
      clearTimeout(P.startTimer);
      P.startTimer = setTimeout(function () {
        if (P.phase === 'starting') {
          setPhase('ready');
          setStatus('Ready — press “Start signing”', 'ready');
          toast('IRIS 5 didn’t start in time. Press “Start signing” again.');
        }
      }, 12000);
    }

    function stopSigning() {
      if (!P.session) return;
      try { P.session.stop(); } catch (err) { showError(err); return; }
      setPhase('processing');
      setStatus('Reading your sign…', 'busy');
      clearTimeout(P.procTimer);
      P.procTimer = setTimeout(function () {
        if (P.phase === 'processing') {
          setPhase('ready');
          setStatus('Ready — press “Start signing”', 'ready');
          toast('IRIS 5 did not answer in time. Try again.');
        }
      }, 25000);
    }

    el.mainBtn.addEventListener('click', function () {
      if (P.busy) return;
      if (!P.session) { connectLive(); return; }
      if (P.phase === 'ready') startSigning();
      else if (P.phase === 'signing') stopSigning();
    });

    /* ---- results ---- */

    function finishWithResult(res) {
      clearTimeout(P.procTimer);
      clearTimeout(P.startTimer);
      P.session && (P.session.queuePos = null);
      var text = (res.text || '').trim();
      P.finalText = text;
      P.segments = res.segments || [];
      renderTranscript(text, false);
      var analysis = scoreAnswer(phrase(), text);
      P.result = {
        phrase: phrase(), text: text, segments: res.segments || [],
        confidence: res.confidence, source: res.source, analysis: analysis,
        segmentId: (res.segments && res.segments[0] && res.segments[0].id) || null
      };
      saveResult(P.set.id, phrase().id, analysis.score);
      setPhase('result');
      setStatus('Done', 'ready');
      renderResult();
      refreshDots();
    }

    function refreshDots() {
      var n = P.set.phrases.length;
      var out = '';
      for (var i = 0; i < n; i++) out += '<i class="' + (i === P.index ? 'now' : (LS.get(K_PROGRESS, {})[progressKey(P.set.id, P.set.phrases[i].id)] ? 'done' : '')) + '"></i>';
      el.dots.innerHTML = out;
    }

    function renderResult() {
      var r = P.result;
      var a = r.analysis;
      var cls = a.score >= 100 ? 'good' : (a.score >= 50 ? 'close' : 'miss');
      var title, sub;
      if (!a.text) {
        title = 'We didn’t catch a sign';
        sub = 'Try again with both hands inside the frame, and sign a little slower.';
      } else if (a.score >= 100) {
        title = 'Nailed it!';
        sub = a.total === 1 ? 'Your key sign came through.' : 'All ' + a.total + ' key signs came through.';
      } else if (a.score > 0) {
        title = 'Almost there';
        sub = 'You got ' + a.hit + ' of ' + a.total + ' key signs. Try again, or keep going.';
      } else {
        title = 'Not quite';
        sub = 'None of the key signs came through yet — try again, a little slower.';
      }
      var chips = a.matched.map(function (m) {
        return '<li class="' + (m.ok ? 'ok' : 'miss') + '"><span aria-hidden="true">' + (m.ok ? '✓' : '○') + '</span> ' +
          (m.ok ? 'matched: ' : 'missed: ') + esc(m.key) + '</li>';
      }).join('');
      var isLast = P.index === P.set.phrases.length - 1;
      var hasSeg = !!r.segmentId;

      el.result.innerHTML =
        '<div class="result-card ' + cls + '" role="region" aria-label="Your result">' +
          '<div class="score-row">' +
            '<div class="score-num">' + a.score + '%</div>' +
            '<div><p class="result-title">' + esc(title) + '</p><p class="result-sub">' + esc(sub) + '</p></div>' +
          '</div>' +
          '<ul class="chips" aria-label="Key signs">' + chips + '</ul>' +
          '<div class="result-actions">' +
            '<button class="btn-secondary" id="r-again" type="button">Try again</button>' +
            '<button class="btn-primary" id="r-next" type="button">' + (isLast ? 'Finish set →' : 'Next phrase →') + '</button>' +
          '</div>' +
          '<div class="fb-row" id="fb-row">' +
            (hasSeg ? '<span class="fb-q">Did IRIS 5 read your sign right?</span>' +
              '<button class="fb-btn" id="fb-good" type="button">👍 Yes</button>' +
              '<button class="fb-btn" id="fb-bad" type="button">👎 Not quite</button>' : '') +
            '<button class="fb-btn" id="fb-speak" type="button">🔊 Speak my words</button>' +
          '</div>' +
          '<div id="fb-form-slot"></div>' +
        '</div>';

      document.getElementById('r-again').addEventListener('click', tryAgain);
      document.getElementById('r-next').addEventListener('click', function () {
        if (isLast) { location.hash = '#/done/' + encodeURIComponent(P.set.id); }
        else { P.index += 1; showPhrase(); restoreAfterPhrase(); }
      });
      var sp = document.getElementById('fb-speak');
      if (sp) sp.addEventListener('click', function () { speak(r.text || phrase().text); });

      if (hasSeg) {
        var good = document.getElementById('fb-good');
        var bad = document.getElementById('fb-bad');
        var slot = document.getElementById('fb-form-slot');
        var send = function (rating, correction) {
          API.sendFeedback({ segmentId: r.segmentId, rating: rating, correction: correction || undefined })
            .then(function () {
              document.getElementById('fb-row').innerHTML = '<p class="fb-thanks">Thank you — your feedback was sent to Sign-Speak.</p>';
              slot.innerHTML = '';
            })
            .catch(function (err) {
              toast('Feedback could not be sent: ' + (err.message || 'try again later'));
            });
        };
        if (good) good.addEventListener('click', function () { send('good'); });
        if (bad) bad.addEventListener('click', function () {
          slot.innerHTML =
            '<div class="fb-form">' +
              '<input type="text" id="fb-correction" placeholder="What did you sign? (optional)" aria-label="What did you sign?">' +
              '<button class="btn-secondary" id="fb-send" type="button">Send correction</button>' +
            '</div>';
          var inp = document.getElementById('fb-correction');
          inp.focus();
          document.getElementById('fb-send').addEventListener('click', function () {
            send('bad', inp.value.trim());
          });
        });
      }
    }

    function restoreAfterPhrase() {
      if (P.session && P.session.admitted) {
        setPhase('ready');
        setStatus('Ready — press “Start signing”', 'ready');
      } else if (P.session && !P.session.admitted) {
        setPhase('waiting');
        setStatus('Waiting for a free IRIS 5 slot…', 'wait');
      } else {
        setPhase('idle');
        setStatus('');
      }
    }

    function tryAgain() {
      P.result = null;
      el.result.innerHTML = '';
      P.interimText = ''; P.finalText = ''; P.segments = [];
      renderTranscript('', false);
      if (P.session && P.session.admitted) {
        setPhase('ready');
        setStatus('Ready — press “Start signing”', 'ready');
      } else if (P.session) {
        setPhase('waiting');
        setStatus('Waiting for a free IRIS 5 slot…', 'wait');
      } else if (P.lastMode === 'upload') {
        setPhase('idle'); setStatus('');
        el.file.click();
      } else {
        setPhase('idle'); setStatus('');
      }
    }

    function showError(err) {
      clearTimeout(P.procTimer);
      var code = err && err.code;
      var msg = (err && err.message) || 'Something went wrong.';
      if (code === 'insufficient_credits' || code === 'account_suspended' || code === 'quota_exceeded') {
        msg = 'The free hackathon credits for this shared demo have run out. Thank you for trying SignBack!';
      } else if (code === 'rate_limited') {
        msg = 'Too many requests right now. Wait a few seconds and press “Try again”.';
      } else if (code === 'camera_denied' || code === 'no_media_devices' || code === 'NotFoundError' || code === 'NotAllowedError') {
        if (!err.message || code === 'NotFoundError' || code === 'NotAllowedError') {
          msg = 'The camera and microphone were not available. Allow them in your browser, or use a video instead.';
        }
      }
      el.result.innerHTML =
        '<div class="result-card miss" role="alert">' +
          '<p class="result-title">Something went wrong</p>' +
          '<p class="result-sub">' + esc(msg) + '</p>' +
          '<div class="result-actions" style="margin-top:14px"><button class="btn-secondary" id="err-again" type="button">Try again</button></div>' +
        '</div>';
      var again = document.getElementById('err-again');
      if (again) again.addEventListener('click', function () {
        el.result.innerHTML = '';
        if (P.session && P.session.admitted) { setPhase('ready'); setStatus('Ready — press “Start signing”', 'ready'); }
        else { attachStream(null); P.session = null; setPhase('idle'); setStatus('Camera is off. Press “Turn on camera” again.', 'idle'); }
      });
    }

    /* ---- upload path ---- */

    el.uploadBtn.addEventListener('click', function () { el.file.click(); });

    el.file.addEventListener('change', async function () {
      var file = el.file.files && el.file.files[0];
      el.file.value = '';
      if (!file) return;
      if (P.phase === 'signing' || P.phase === 'processing' || P.busy) { toast('Wait for the current try to finish.'); return; }
      if (file.size > 150 * 1024 * 1024) { toast('That video is very large. Try a clip under 150 MB (about a minute).'); return; }
      P.lastMode = 'upload';
      P.busy = true;
      el.result.innerHTML = '';
      renderTranscript('', false);
      setPhase('processing');
      setStatus('Uploading your video…', 'busy');
      try {
        var tr = await API.translateVideo(file, function (stage) {
          if (stage === 'uploading') setStatus('Uploading your video…', 'busy');
          if (stage === 'translating') setStatus('Reading your video with IRIS 5… (about 30 seconds)', 'busy');
        });
        P.busy = false;
        finishWithResult({ text: tr.text || '', segments: tr.segments || [], confidence: tr.confidence, source: 'upload', model: tr.model });
      } catch (err) {
        P.busy = false;
        setPhase('idle');
        setStatus('Something went wrong', 'err');
        showError(err);
      }
    });

    /* ---- prompt tools ---- */

    el.demo.addEventListener('click', function () { if (canDemo) openDemo(phrase()); });
    el.hear.addEventListener('click', function () { speak(phrase().text.replace(/…/g, '')); });

    /* ---- banner actions ---- */

    var shareBtn = document.getElementById('share-set');
    if (shareBtn) shareBtn.addEventListener('click', function () {
      var payload = { n: P.set.name, p: P.set.phrases.map(function (ph) { return [ph.text, ph.keys.map(function (g) { return g.join('|'); }).join(', ')]; }) };
      var link = location.origin + location.pathname + '#/set/shared/' + b64urlEncode(JSON.stringify(payload));
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(function () { toast('Share link copied.'); }, function () { toast('Copy failed — your browser blocked the clipboard.'); });
      } else {
        toast('Clipboard is not available in this browser.');
      }
    });

    var saveShared = document.getElementById('save-shared');
    if (saveShared) saveShared.addEventListener('click', function () {
      var list = customSets();
      var copy = JSON.parse(JSON.stringify(P.set));
      copy.id = 'custom-' + Date.now().toString(36);
      copy.custom = true; copy.source = 'custom'; copy.shared = false;
      copy.desc = 'A shared set you saved.';
      list.push(copy); LS.set(K_CUSTOM, list);
      toast('Saved to your sets.');
      location.hash = '#/set/' + encodeURIComponent(copy.id);
    });

    /* ---- boot phrase ---- */

    showPhrase();
    setPhase('idle');
    setStatus('', 'idle');

    currentCleanup = function () {
      clearTimeout(P.procTimer);
      clearTimeout(P.startTimer);
      if (P.session) {
        var s = P.session;
        P.session = null;
        try { s.close(); } catch (e) {}
      }
      try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (e) {}
    };
  }

  /* ---------------- shared set ---------------- */

  function renderShared(b64) {
    var data;
    try { data = JSON.parse(b64urlDecode(b64)); } catch (e) { data = null; }
    if (!data || !data.p || !data.p.length) { renderHome(); toast('That share link could not be read.'); return; }
    var phrases = data.p.map(function (row, i) {
      return { id: 's' + i, text: String(row[0] || '').slice(0, 120), keys: parseKeys(row[1], row[0]) };
    }).filter(function (ph) { return ph.text; });
    if (!phrases.length) { renderHome(); toast('That share link had no phrases.'); return; }
    var set = {
      id: 'shared', source: 'shared', shared: true, custom: false,
      name: String(data.n || 'Shared set').slice(0, 60), desc: 'A set shared with you.',
      phrases: phrases
    };
    renderPractice(set, { shared: true });
  }

  /* ---------------- done ---------------- */

  function renderDone(setId) {
    var set = findSet(setId);
    if (!set) { renderHome(); return; }
    var prog = LS.get(K_PROGRESS, {});
    var practised = 0, sum = 0, best = 0;
    set.phrases.forEach(function (ph) {
      var e = prog[progressKey(set.id, ph.id)];
      if (e) { practised++; sum += e.best || 0; best = Math.max(best, e.best || 0); }
    });
    var avg = practised ? Math.round(sum / practised) : 0;
    var idx = -1;
    for (var i = 0; i < BUILTIN.length; i++) if (BUILTIN[i].id === set.id) idx = i;
    var next = idx >= 0 && idx + 1 < BUILTIN.length ? BUILTIN[idx + 1] : null;

    main.innerHTML =
      '<div class="done-card">' +
        '<h1>You finished “' + esc(set.name) + '”</h1>' +
        '<p class="muted">Nice signing. Come back any time — your progress is saved in this browser.</p>' +
        '<div class="done-stats">' +
          '<div class="stat"><b>' + practised + ' / ' + set.phrases.length + '</b><span>phrases practised</span></div>' +
          '<div class="stat"><b>' + avg + '%</b><span>average best</span></div>' +
          '<div class="stat"><b>' + best + '%</b><span>best score</span></div>' +
        '</div>' +
        '<div class="result-actions" style="justify-content:center">' +
          '<a class="btn-secondary" href="#/set/' + encodeURIComponent(set.id) + '">Practise again</a>' +
          (next ? '<a class="btn-primary" href="#/set/' + encodeURIComponent(next.id) + '">Next set: ' + esc(next.name) + ' →</a>'
                : '<a class="btn-primary" href="#/">Back to all sets</a>') +
        '</div>' +
        '<p style="margin-top:16px"><a href="#/">← All sets</a></p>' +
      '</div>';
  }

  /* ---------------- builder ---------------- */

  function renderBuild() {
    var draft = LS.get(K_DRAFT, null);
    if (!draft || !draft.phrases || !draft.phrases.length) draft = { name: '', phrases: [{ text: '', keys: '', auto: true }] };

    main.innerHTML =
      '<section class="builder">' +
        '<h1>Make your own set</h1>' +
        '<p class="muted">For ASL tutors, families and study buddies: write the phrases you want to practise. SignBack listens for the <em>key signs</em> you list — no exact wording needed.</p>' +
        '<div class="field">' +
          '<label for="b-name">Set name</label>' +
          '<input type="text" id="b-name" maxlength="50" placeholder="e.g. Weekend at Grandma’s" value="' + esc(draft.name) + '">' +
        '</div>' +
        '<div id="b-rows"></div>' +
        '<div class="builder-actions">' +
          '<button class="btn-secondary" id="b-add" type="button">+ Add phrase</button>' +
          '<button class="btn-primary" id="b-save" type="button">Save this set</button>' +
        '</div>' +
        '<p class="hint muted-small" style="margin-top:12px">Saved sets stay in this browser. After saving you can copy a share link to send the set to someone else.</p>' +
      '</section>';

    var rowsEl = document.getElementById('b-rows');
    var nameEl = document.getElementById('b-name');

    function saveDraft() {
      var rows = Array.prototype.map.call(rowsEl.querySelectorAll('.b-row'), function (r) {
        return { text: r.querySelector('.b-text').value, keys: r.querySelector('.b-keys').value, auto: r.querySelector('.b-keys').getAttribute('data-auto') !== '0' };
      });
      draft = { name: nameEl.value, phrases: rows };
      LS.set(K_DRAFT, draft);
    }

    function renderRows() {
      rowsEl.innerHTML = draft.phrases.map(function (r, i) {
        return '<div class="b-row" data-i="' + i + '">' +
          '<div class="b-fields">' +
            '<input type="text" class="b-text" maxlength="90" aria-label="Phrase ' + (i + 1) + '" placeholder="Phrase to practise (e.g. Thank you)" value="' + esc(r.text) + '">' +
            '<label class="b-keys-label">Key signs SignBack listens for — comma between signs, | between alternatives' +
              '<input type="text" class="b-keys" data-auto="' + (r.auto === false ? '0' : '1') + '" maxlength="120" aria-label="Key signs for phrase ' + (i + 1) + '" placeholder="thank|thanks" value="' + esc(r.keys) + '">' +
            '</label>' +
          '</div>' +
          '<button class="icon-btn b-del" type="button" aria-label="Remove phrase ' + (i + 1) + '"' + (draft.phrases.length === 1 ? ' disabled' : '') + '>✕</button>' +
        '</div>';
      }).join('');

      Array.prototype.forEach.call(rowsEl.querySelectorAll('.b-row'), function (row, i) {
        var t = row.querySelector('.b-text');
        var k = row.querySelector('.b-keys');
        t.addEventListener('input', function () {
          if (k.getAttribute('data-auto') === '1') k.value = suggestKeys(t.value);
          draft.phrases[i].text = t.value;
          draft.phrases[i].keys = k.value;
          saveDraft();
        });
        k.addEventListener('input', function () {
          k.setAttribute('data-auto', '0');
          draft.phrases[i].keys = k.value;
          saveDraft();
        });
        row.querySelector('.b-del').addEventListener('click', function () {
          saveDraft();
          draft.phrases.splice(i, 1);
          if (!draft.phrases.length) draft.phrases.push({ text: '', keys: '', auto: true });
          LS.set(K_DRAFT, draft);
          renderRows();
        });
      });
    }

    nameEl.addEventListener('input', saveDraft);

    document.getElementById('b-add').addEventListener('click', function () {
      saveDraft();
      draft.phrases.push({ text: '', keys: '', auto: true });
      LS.set(K_DRAFT, draft);
      renderRows();
      var all = rowsEl.querySelectorAll('.b-text');
      if (all.length) all[all.length - 1].focus();
    });

    document.getElementById('b-save').addEventListener('click', function () {
      saveDraft();
      var phrases = draft.phrases.map(function (r) { return { text: (r.text || '').trim(), keys: r.keys || '' }; })
        .filter(function (r) { return r.text.length > 0; })
        .map(function (r, i) {
          return { id: 'c' + i, text: r.text.slice(0, 90), keys: parseKeys(r.keys, r.text) };
        });
      if (!phrases.length) { toast('Add at least one phrase first.'); return; }
      var set = {
        id: 'custom-' + Date.now().toString(36),
        source: 'custom', custom: true,
        name: (draft.name || '').trim().slice(0, 50) || 'My set',
        desc: 'Your own set.',
        phrases: phrases
      };
      var list = customSets(); list.push(set); LS.set(K_CUSTOM, list);
      try { localStorage.removeItem(K_DRAFT); } catch (e) {}
      toast('Saved — find it under “Your sets”.');
      location.hash = '#/set/' + encodeURIComponent(set.id);
    });

    renderRows();
  }

  /* ---------------- init ---------------- */

  async function init() {
    restoreTextSize();
    document.getElementById('ts-toggle').addEventListener('click', cycleTextSize);
    setupModal();
    try {
      var res = await fetch('data/sets.json');
      var json = await res.json();
      BUILTIN = (json.sets || []).map(function (s) { s.source = 'builtin'; return s; });
    } catch (e) { BUILTIN = []; }
    window.addEventListener('hashchange', route);
    route();
  }

  init();
})();
