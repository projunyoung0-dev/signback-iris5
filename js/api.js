/* SignBack — Sign-Speak API client (browser, publishable key).
 *
 * Endpoints used:
 *   POST   /realtime/client_secrets   mint a one-session client secret (s8k_cs_…)
 *   POST   /realtime/calls            WebRTC offer (SDP) with the client secret
 *   PATCH  /realtime/calls/{id}       trickle ICE candidates
 *   DELETE /realtime/calls/{id}       hang up
 *   POST   /files                     upload a recorded or chosen video
 *   GET    /files/{id}                wait for file status: ready
 *   POST   /sign/translations         translate a sign video with IRIS 5
 *   GET    /sign/translations/{id}    poll the result
 *   POST   /feedback                  rate or correct a recognised segment
 */
(function () {
  'use strict';

  const CFG = window.SIGNBACK_CONFIG || {};
  const API_BASE = CFG.apiBase || 'https://api.sign-speak.com/v1';

  function authHeaders(extra) {
    return Object.assign({ Authorization: 'Bearer ' + (CFG.publishableKey || '') }, extra || {});
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function safeJson(text) { try { return JSON.parse(text); } catch (e) { return null; } }

  class ApiError extends Error {
    constructor(status, payload) {
      const err = (payload && payload.error) || {};
      super(err.message || ('Request failed (' + status + ')'));
      this.name = 'ApiError';
      this.status = status;
      this.code = err.code || ('http_' + status);
      this.param = err.param || null;
      this.requestId = payload && payload.request_id;
    }
  }

  async function asJson(res) {
    const text = await res.text();
    const data = safeJson(text);
    if (!res.ok) throw new ApiError(res.status, data || {});
    return data;
  }

  /* ---------- Realtime ---------- */

  async function mintRealtimeSecret(opts) {
    opts = opts || {};
    const body = {
      session: {
        modalities: ['slr'],
        slr: {
          model: opts.model || 'iris.5.glance',
          interim: { model: opts.interimModel || 'iris.5.glimpse', rate_hz: opts.rateHz || 4 }
        }
      }
    };
    const res = await fetch(API_BASE + '/realtime/client_secrets', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    });
    const data = await asJson(res);
    return {
      clientSecret: data.client_secret && data.client_secret.value,
      expiresAt: data.client_secret && data.client_secret.expires_at,
      iceServers: data.ice_servers || []
    };
  }

  /**
   * One live ASL recognition session over WebRTC.
   * handlers: { onMedia(stream), onStatus(statusText, tone), onEvent(msg) }
   */
  class LiveSession {
    constructor(handlers) {
      this.h = handlers || {};
      this.pc = null;
      this.dc = null;
      this.callUrl = null;
      this.clientSecret = null;
      this.mediaStream = null;
      this.pending = [];
      this.closedByUs = false;
      this.admitted = false;
    }

    _say(text, tone) { if (this.h.onStatus) this.h.onStatus(text, tone || 'busy'); }

    async connect() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        const e = new Error('This browser cannot use a camera. Try a recent Chrome, Edge, Safari or Firefox.');
        e.code = 'no_media_devices';
        throw e;
      }
      this._say('Asking for your camera…', 'busy');
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }
        });
      } catch (err) {
        const e = new Error('The camera and microphone were not available. Allow them in your browser, or use a video instead.');
        e.code = 'camera_denied';
        e.cause = err;
        throw e;
      }
      this.mediaStream = stream;
      if (this.h.onMedia) this.h.onMedia(stream);

      this._say('Connecting to IRIS 5…', 'busy');
      const cs = await mintRealtimeSecret();
      this.clientSecret = cs.clientSecret;

      const pc = new RTCPeerConnection({ iceServers: cs.iceServers });
      this.pc = pc;

      const dc = pc.createDataChannel('sign-speak-events');
      this.dc = dc;
      dc.onmessage = (e) => {
        const msg = safeJson(e.data);
        if (!msg) return;
        if (msg.type === 'session.admitted') this.admitted = true;
        if (msg.type === 'session.ended') this.admitted = false;
        if (this.h.onEvent) this.h.onEvent(msg);
      };

      pc.onicecandidate = (ev) => {
        this.pending.push(ev.candidate);
        if (this.callUrl) this._trickle();
      };

      // Audio section first, then video — the server reads the first media
      // section as audio and the second as video.
      stream.getAudioTracks().forEach((t) => pc.addTrack(t, stream));
      stream.getVideoTracks().forEach((t) => pc.addTrack(t, stream));

      await pc.setLocalDescription(await pc.createOffer());

      const res = await fetch(API_BASE + '/realtime/calls', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + this.clientSecret, 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp
      });
      if (res.status !== 201) {
        const text = await res.text();
        throw new ApiError(res.status, safeJson(text) || {});
      }
      const loc = res.headers.get('Location');
      this.callUrl = new URL(loc, 'https://api.sign-speak.com').toString();
      await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
      this._trickle();
    }

    _trickle() {
      if (!this.pending.length) return;
      const byMid = new Map();
      let done = false;
      for (const c of this.pending.splice(0)) {
        if (!c || !c.candidate) { done = true; continue; }
        if (!byMid.has(c.sdpMid)) byMid.set(c.sdpMid, []);
        byMid.get(c.sdpMid).push('a=' + c.candidate);
      }
      const lines = [];
      for (const [mid, cands] of byMid) {
        const tr = this.pc.getTransceivers().find((t) => t.mid === mid);
        const kind = tr && tr.receiver && tr.receiver.track ? tr.receiver.track.kind : 'audio';
        lines.push('m=' + kind + ' 9 UDP/TLS/RTP/SAVPF 0', 'a=mid:' + mid, ...cands);
      }
      if (done) lines.push('a=end-of-candidates');
      if (!lines.length) return;
      fetch(this.callUrl, {
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer ' + this.clientSecret,
          'Content-Type': 'application/trickle-ice-sdpfrag'
        },
        body: lines.join('\r\n') + '\r\n'
      }).catch(() => {});
    }

    _send(ev) {
      if (!this.dc || this.dc.readyState !== 'open') {
        const e = new Error('The live session is not connected yet.');
        e.code = 'not_connected';
        throw e;
      }
      const id = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : 'evt-' + Date.now() + '-' + Math.random().toString(16).slice(2);
      this.dc.send(JSON.stringify(Object.assign({ event_id: id }, ev)));
    }

    start() { this._send({ type: 'slr.start' }); }
    stop() { this._send({ type: 'slr.stop' }); }

    async close() {
      this.closedByUs = true;
      this.admitted = false;
      const url = this.callUrl;
      const secret = this.clientSecret;
      this.callUrl = null;
      if (url && secret) {
        try {
          await fetch(url, { method: 'DELETE', headers: { Authorization: 'Bearer ' + secret } });
        } catch (e) { /* the call may already be gone */ }
      }
      try { if (this.dc) this.dc.close(); } catch (e) {}
      try { if (this.pc) this.pc.close(); } catch (e) {}
      if (this.mediaStream) this.mediaStream.getTracks().forEach((t) => t.stop());
      this.mediaStream = null;
      if (this.h.onMedia) this.h.onMedia(null);
    }
  }

  /* ---------- Upload a video and translate it (REST) ---------- */

  async function translateVideo(file, onStage) {
    const stage = (s) => { if (onStage) onStage(s); };
    stage('uploading');

    const fd = new FormData();
    fd.append('purpose', 'input');               // purpose must come before file
    fd.append('file', file, file.name || 'answer.mp4');

    const upRes = await fetch(API_BASE + '/files', { method: 'POST', headers: authHeaders(), body: fd });
    let f = await asJson(upRes);

    const t0 = Date.now();
    while (f.status === 'processing' || f.status === 'pending') {
      if (Date.now() - t0 > 45000) {
        throw new ApiError(408, { error: { code: 'file_timeout', message: 'The video is taking too long to prepare. Try a shorter clip.' } });
      }
      await sleep(1200);
      const r = await fetch(API_BASE + '/files/' + encodeURIComponent(f.id), { headers: authHeaders() });
      f = await asJson(r);
    }
    if (f.status === 'rejected') {
      const why = (f.error && (f.error.message || f.error.code)) || 'That file could not be used.';
      throw new ApiError(422, { error: { code: 'file_rejected', message: why } });
    }
    if (f.status !== 'ready') {
      throw new ApiError(500, { error: { code: 'file_not_ready', message: 'The video is not ready yet.' } });
    }

    stage('translating');
    const trRes = await fetch(API_BASE + '/sign/translations', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: 'iris.5.glance', input: { file_id: f.id }, sign_language: 'ase', language: 'en' })
    });
    let tr = await asJson(trRes);

    const t1 = Date.now();
    while (tr.status !== 'completed' && tr.status !== 'failed' && tr.status !== 'canceled') {
      if (Date.now() - t1 > 240000) {
        throw new ApiError(408, { error: { code: 'translation_timeout', message: 'Translation is taking too long. Try again.' } });
      }
      await sleep(2000);
      const r = await fetch(API_BASE + '/sign/translations/' + encodeURIComponent(tr.id), { headers: authHeaders() });
      tr = await asJson(r);
    }
    if (tr.status !== 'completed') {
      const e = tr.error || {};
      throw new ApiError(500, { error: { code: e.code || 'translation_failed', message: e.message || 'IRIS 5 could not read that video.' } });
    }
    stage('done');
    return tr;
  }

  /* ---------- Community feedback ---------- */

  async function sendFeedback(o) {
    const body = { segment_id: o.segmentId, rating: o.rating };
    if (o.correction) body.correction = o.correction;
    if (o.comment) body.comment = o.comment;
    const res = await fetch(API_BASE + '/feedback', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    });
    return asJson(res);
  }

  window.SignBackApi = {
    ApiError: ApiError,
    LiveSession: LiveSession,
    mintRealtimeSecret: mintRealtimeSecret,
    translateVideo: translateVideo,
    sendFeedback: sendFeedback
  };
})();
