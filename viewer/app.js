'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const video = $('screen');
  const annot = $('annot');
  const annotCtx = annot.getContext('2d');

  // ---- Storage keys (Address Book & Recent Sessions) ----
  const AB_KEY = 'rd_address_book_v1';
  const REC_KEY = 'rd_recent_sessions_v1';
  const loadJson = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) || def; } catch { return def; } };
  const saveJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

  // ---- Session state ----
  let ws = null, pc = null, ctl = null, mv = null, filesCh = null;
  let active = false, statsTimer = null, clockTimer = null, sessionStart = 0;
  let ice = [], sigChain = Promise.resolve();
  let viewOnly = false, drawMode = false, drawColor = '#ef4444', drawing = false;
  let currentTarget = '', currentAlias = null;
  let currentCwd = '', parentCwd = null;
  let hostPermissions = { input: true, clipboard: true, files: true, chat: true, sysinfo: true, lockScreen: true };
  let activeDrawer = null, unreadChat = 0;
  let mediaRecorder = null, recordedChunks = [];
  const downloads = new Map(); // id -> { name, size, chunks: [] }
  let prevStats = null;

  // ---- Toast helper ----
  function toast(text, level = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${level === 'warn' ? 'warn' : level === 'ok' ? 'ok' : ''}`;
    el.textContent = text;
    $('toasts').appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  function formatBytes(n) {
    if (!n) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function formatDuration(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (x) => String(x).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  // ==================== Address Book & Recent ====================
  const MONITOR_SVG = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>';
  const FOLDER_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>';
  const FILE_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/></svg>';
  const STAR_FILLED_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
  const STAR_OUTLINE_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
  const TRASH_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';
  const DL_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>';
  const REC_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/></svg>';
  const STOP_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';

  // ---- Theme toggle (light default + dark mode, SVG icons handled in CSS) ----
  const THEME_KEY = 'rd_theme_v1';
  const applyTheme = (t) => document.documentElement.setAttribute('data-theme', t);
  applyTheme(loadJson(THEME_KEY, 'light'));
  $('theme-toggle').onclick = () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    saveJson(THEME_KEY, next);
    applyTheme(next);
  };

  // ---- Sidebar navigation + section subtabs ----
  function selectSection(sec) {
    document.querySelectorAll('.subtab').forEach((t) => t.classList.toggle('active', t.dataset.sec === sec));
    $('sec-recent').classList.toggle('hidden', sec !== 'recent');
    $('sec-address').classList.toggle('hidden', sec !== 'address');
  }
  document.querySelectorAll('.subtab').forEach((tab) => {
    tab.onclick = () => selectSection(tab.dataset.sec);
  });
  document.querySelectorAll('.nav-item').forEach((item) => {
    item.onclick = () => {
      document.querySelectorAll('.nav-item').forEach((n) => n.classList.toggle('active', n === item));
      const target = item.dataset.nav;
      if (target === 'recent' || target === 'address') {
        selectSection(target);
        document.querySelector('.card-sessions').scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    };
  });

  function renderAddressBook() {
    const q = ($('ab-search').value || '').trim().toLowerCase();
    const list = loadJson(AB_KEY, [])
      .filter((e) => !q || `${e.name} ${e.id} ${e.note || ''}`.toLowerCase().includes(q))
      .sort((a, b) => (b.fav ? 1 : 0) - (a.fav ? 1 : 0) || a.name.localeCompare(b.name));
    const el = $('ab-list');
    el.innerHTML = '';
    if (!list.length) {
      el.innerHTML = '<div class="empty-hint">No saved desks yet. Click "+ Add Desk" or check "Save to Address Book" when connecting.</div>';
      return;
    }
    for (const item of list) {
      const row = document.createElement('div');
      row.className = 'desk-item';
      const preview = document.createElement('div');
      preview.className = 'desk-tile-preview';
      preview.innerHTML = MONITOR_SVG;
      const meta = document.createElement('div');
      meta.className = 'desk-meta';
      const name = document.createElement('div');
      name.className = 'desk-name';
      name.textContent = item.name;
      const sub = document.createElement('div');
      sub.className = 'desk-sub';
      sub.textContent = `${item.id}${item.note ? ' · ' + item.note : ''}`;
      meta.append(name, sub);

      const acts = document.createElement('div');
      acts.className = 'desk-actions';
      const favBtn = document.createElement('button');
      favBtn.className = 'btn-soft btn-sm';
      favBtn.innerHTML = item.fav ? STAR_FILLED_SVG : STAR_OUTLINE_SVG;
      favBtn.style.color = item.fav ? '#eab308' : '';
      favBtn.title = item.fav ? 'Remove favorite' : 'Favorite';
      favBtn.onclick = () => {
        const all = loadJson(AB_KEY, []);
        const found = all.find((x) => x.id === item.id);
        if (found) found.fav = !found.fav;
        saveJson(AB_KEY, all);
        renderAddressBook();
      };
      const connBtn = document.createElement('button');
      connBtn.className = 'btn-accent btn-sm';
      connBtn.textContent = 'Connect';
      connBtn.onclick = () => { $('id').value = item.id; $('pw').focus(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
      const delBtn = document.createElement('button');
      delBtn.className = 'btn-soft btn-sm';
      delBtn.innerHTML = TRASH_SVG;
      delBtn.title = 'Remove';
      delBtn.onclick = () => {
        saveJson(AB_KEY, loadJson(AB_KEY, []).filter((x) => x.id !== item.id));
        renderAddressBook();
      };
      acts.append(connBtn, favBtn, delBtn);
      row.append(preview, meta, acts);
      el.appendChild(row);
    }
  }

  function renderRecent() {
    const q = ($('ab-search').value || '').trim().toLowerCase();
    const list = loadJson(REC_KEY, [])
      .filter((e) => !q || `${e.label || ''} ${e.id}`.toLowerCase().includes(q));
    const el = $('recent-list');
    el.innerHTML = '';
    if (!list.length) {
      el.innerHTML = '<div class="empty-hint">Your recent remote sessions will appear here as quick-connect tiles.</div>';
      return;
    }
    for (const item of list.slice(0, 8)) {
      const row = document.createElement('div');
      row.className = 'desk-item';
      const preview = document.createElement('div');
      preview.className = 'desk-tile-preview';
      preview.innerHTML = MONITOR_SVG;
      const meta = document.createElement('div');
      meta.className = 'desk-meta';
      const name = document.createElement('div');
      name.className = 'desk-name';
      name.textContent = item.label || item.id;
      const sub = document.createElement('div');
      sub.className = 'desk-sub';
      sub.textContent = `${item.id} · ${new Date(item.at).toLocaleString()}`;
      meta.append(name, sub);

      const acts = document.createElement('div');
      acts.className = 'desk-actions';
      const btn = document.createElement('button');
      btn.className = 'btn-accent btn-sm';
      btn.textContent = 'Connect';
      btn.onclick = () => { $('id').value = item.id; $('pw').focus(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
      acts.append(btn);
      row.append(preview, meta, acts);
      el.appendChild(row);
    }
  }

  function recordRecent(id, label) {
    const list = loadJson(REC_KEY, []).filter((x) => x.id !== id);
    list.unshift({ id, label: label || id, at: Date.now() });
    saveJson(REC_KEY, list.slice(0, 12));
    renderRecent();
  }

  function upsertAddressBook(id, name, note = '') {
    const list = loadJson(AB_KEY, []);
    const idx = list.findIndex((x) => x.id === id);
    if (idx >= 0) { list[idx].name = name; if (note) list[idx].note = note; }
    else list.push({ id, name, note, fav: false });
    saveJson(AB_KEY, list);
    renderAddressBook();
  }

  $('save-book').addEventListener('change', (e) => {
    $('save-name').classList.toggle('hidden', !e.target.checked);
  });
  $('ab-add-toggle').onclick = () => {
    document.querySelector('[data-sec="address"]').click();
    $('ab-form').classList.toggle('hidden');
  };
  $('ab-search').addEventListener('input', () => { renderAddressBook(); renderRecent(); });
  $('ab-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const id = $('ab-id').value.trim();
    const name = $('ab-name').value.trim();
    const note = $('ab-note').value.trim();
    if (!id || !name) return;
    upsertAddressBook(id, name, note);
    $('ab-form').reset();
    $('ab-form').classList.add('hidden');
    toast(`Saved ${name} to Address Book`, 'ok');
  });
  $('recent-clear').onclick = () => { saveJson(REC_KEY, []); renderRecent(); };

  renderAddressBook();
  renderRecent();

  // ==================== Signaling & Login ====================
  const DENY = {
    'bad-credentials': 'Wrong ID/alias or password.',
    'locked': 'Too many attempts. Try again in a minute.',
    'busy': 'Someone is already connected to that computer.',
    'rejected-by-host': 'The remote user declined the connection.',
  };

  $('login').addEventListener('submit', (e) => {
    e.preventDefault();
    const target = $('id').value.trim();
    const pw = $('pw').value;
    if (!target || !pw) return;
    currentTarget = target;
    if ($('save-book').checked) {
      upsertAddressBook(target, $('save-name').value.trim() || target);
    }
    $('go').disabled = true;
    $('msg').textContent = 'Connecting…';
    let wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    if (desktopBridge && desktopWsUrl) wsUrl = desktopWsUrl;
    ws = new WebSocket(wsUrl);
    ws.onopen = () => wsSend({ t: 'connect', id: target, pw });
    ws.onmessage = onWsMessage;
    ws.onclose = () => {
      if (active && !pc) end('Signaling closed');
      else if (!active) resetLogin();
    };
  });

  const wsSend = (o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
  function resetLogin(text) {
    $('go').disabled = false;
    if (text !== undefined) $('msg').textContent = text;
  }

  function onWsMessage(ev) {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.t === 'waiting') {
      ice = m.ice || [];
      currentAlias = m.alias || null;
      $('msg').textContent = m.unattended
        ? 'Authenticated with unattended password. Starting session…'
        : 'Waiting for the remote user to accept…';
    } else if (m.t === 'ready') {
      currentAlias = m.alias || currentAlias;
      startSession();
    } else if (m.t === 'signal') {
      sigChain = sigChain.then(() => onSignal(m.d)).catch((e) => console.error(e));
    } else if (m.t === 'denied') {
      resetLogin(DENY[m.reason] || 'Connection denied.');
      ws.close();
    } else if (m.t === 'ended') {
      end(m.reason === 'host-offline' ? 'Host went offline' : 'Session ended by host');
    }
  }

  // ==================== WebRTC Session ====================
  function startSession() {
    active = true;
    sessionStart = Date.now();
    recordRecent(currentTarget, currentAlias ? `${currentAlias}@ad` : currentTarget);
    $('home').classList.add('hidden');
    $('session').classList.remove('hidden');
    $('peer-label').textContent = currentAlias ? `${currentAlias}@ad` : currentTarget;
    $('status').textContent = 'Negotiating…';
    $('conn-dot').className = 'dot';
    clearInterval(clockTimer);
    clockTimer = setInterval(() => {
      $('timer').textContent = formatDuration(Date.now() - sessionStart);
    }, 1000);

    pc = new RTCPeerConnection({ iceServers: ice });
    pc.onicecandidate = (e) => {
      if (e.candidate) wsSend({ t: 'signal', d: { candidate: e.candidate.candidate, mid: e.candidate.sdpMid } });
    };
    pc.ontrack = (e) => {
      video.srcObject = e.streams[0] || new MediaStream([e.track]);
      try { e.receiver.jitterBufferTarget = 0; } catch {}
      try { e.receiver.playoutDelayHint = 0; } catch {}
      video.play().catch(() => {});
      video.focus();
    };
    pc.ondatachannel = (e) => {
      const ch = e.channel;
      if (ch.label === 'ctl') {
        ctl = ch;
        ch.onmessage = (ev) => onCtlMessage(ev.data);
        ch.onopen = () => {
          sendCtl({ t: 'sysinfo' });
          sendCtl({ t: 'displays' });
        };
      } else if (ch.label === 'move') {
        mv = ch;
      } else if (ch.label === 'files') {
        filesCh = ch;
        ch.onmessage = (ev) => onFileMessage(ev.data);
      }
    };
    pc.onconnectionstatechange = () => {
      if (!pc) return;
      if (pc.connectionState === 'connected') {
        $('status').textContent = 'Connected';
        $('conn-dot').className = 'dot ok';
        clearInterval(statsTimer);
        statsTimer = setInterval(pollStats, 2000);
      } else if (pc.connectionState === 'failed') {
        end('Connection failed. Both sides may be behind strict NATs: configure a TURN server.');
      } else if (pc.connectionState === 'disconnected') {
        $('status').textContent = 'Unstable…';
        $('conn-dot').className = 'dot err';
      }
    };
  }

  async function onSignal(d) {
    if (!pc || !d) return;
    if (d.sdp) {
      await pc.setRemoteDescription({ type: d.type, sdp: d.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsSend({ t: 'signal', d: { type: answer.type, sdp: answer.sdp } });
    } else if (d.candidate) {
      await pc.addIceCandidate({ candidate: d.candidate, sdpMid: d.mid });
    }
  }

  function sendCtl(o) { if (ctl && ctl.readyState === 'open') ctl.send(JSON.stringify(o)); }
  function sendFiles(o) { if (filesCh && filesCh.readyState === 'open') filesCh.send(JSON.stringify(o)); }
  function sendInput(e, reliable) {
    if (viewOnly || drawMode) return;
    const ch = !reliable && mv && mv.readyState === 'open' ? mv : ctl;
    if (ch && ch.readyState === 'open') ch.send(JSON.stringify(e));
  }

  // ==================== Control channel messages from host ====================
  function onCtlMessage(raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'host-info' && m.info) {
      renderSysInfo(m.info);
      if (Array.isArray(m.info.displays)) renderDisplays(m.info.displays);
      if (m.info.permissions) applyPermissions(m.info.permissions);
    } else if (m.t === 'displays' && Array.isArray(m.displays)) {
      renderDisplays(m.displays);
    } else if (m.t === 'permissions' && m.permissions) {
      applyPermissions(m.permissions);
      toast('Host updated session permissions', 'info');
    } else if (m.t === 'clip-data') {
      $('clip-text').value = m.text || '';
      if (activeDrawer !== 'clipboard') toast('Received remote clipboard text', 'ok');
    } else if (m.t === 'clip-ack') {
      toast(m.ok ? 'Clipboard sent to remote' : 'Host failed to set clipboard', m.ok ? 'ok' : 'warn');
    } else if (m.t === 'chat') {
      appendChat(m.from === 'host' ? 'host' : 'me', m.text, m.ts);
      if (m.from === 'host' && activeDrawer !== 'chat') {
        unreadChat += 1;
        $('chat-badge').textContent = unreadChat;
        $('chat-badge').classList.remove('hidden');
        toast(`Chat: ${m.text.slice(0, 60)}`, 'info');
      }
    } else if (m.t === 'notice') {
      toast(m.text, m.level === 'warn' ? 'warn' : 'info');
    } else if (m.t === 'quality-ack') {
      toast(`Quality: ${m.preset} (${Math.round(m.bitrate / 1000)} kbps cap)`, 'ok');
    }
  }

  function renderDisplays(list) {
    const sel = $('display-select');
    if (!list.length) { sel.classList.add('hidden'); return; }
    sel.innerHTML = '';
    for (const d of list) {
      const opt = document.createElement('option');
      opt.value = d.id;
      opt.textContent = d.name || `Display ${d.index + 1}`;
      if (d.active) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.classList.toggle('hidden', list.length < 1);
  }

  function applyPermissions(p) {
    hostPermissions = { ...hostPermissions, ...p };
    const el = $('perm-grid');
    el.innerHTML = '';
    const labels = {
      input: 'Control',
      clipboard: 'Clipboard',
      files: 'Files',
      chat: 'Chat',
      sysinfo: 'SysInfo',
      lockScreen: 'Lock',
    };
    for (const [k, label] of Object.entries(labels)) {
      const chip = document.createElement('span');
      chip.className = `perm-chip ${hostPermissions[k] ? '' : 'off'}`;
      chip.textContent = `${label}: ${hostPermissions[k] ? 'On' : 'Off'}`;
      el.appendChild(chip);
    }
  }

  function renderSysInfo(info) {
    const rows = [
      ['Hostname', info.hostname],
      ['OS', `${info.platform} ${info.release} (${info.arch})`],
      ['User', info.user],
      ['CPU', `${info.cpuCores} cores · ${info.cpuModel}`],
      ['Memory', `${info.freeMemMB} MB free / ${info.totalMemMB} MB`],
      ['Uptime', formatDuration((info.uptimeSec || 0) * 1000)],
      ['Backend', info.backend],
      ['File Root', info.fileRoot || '-'],
    ];
    $('sysinfo-grid').innerHTML = rows.map(([k, v]) => `<div class="kv-k">${k}</div><div class="kv-v"></div>`).join('');
    const vals = $('sysinfo-grid').querySelectorAll('.kv-v');
    rows.forEach(([, v], i) => { vals[i].textContent = String(v ?? '-'); });
  }

  // ==================== Stats ====================
  async function pollStats() {
    if (!pc) return;
    const stats = await pc.getStats();
    let inb = null, pair = null;
    stats.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'video') inb = r;
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated) pair = r;
    });
    if (!inb) return;
    let path = 'direct', rtt = '-';
    if (pair) {
      const l = stats.get(pair.localCandidateId);
      if (l) path = l.candidateType === 'relay' ? 'TURN relay' : 'Direct P2P';
      if (typeof pair.currentRoundTripTime === 'number') rtt = `${Math.round(pair.currentRoundTripTime * 1000)} ms`;
    }
    if (prevStats) {
      const dt = Math.max(0.1, (inb.timestamp - prevStats.timestamp) / 1000);
      const kbps = Math.round(((inb.bytesReceived - prevStats.bytesReceived) * 8) / dt / 1000);
      const lost = inb.packetsLost - prevStats.packetsLost;
      const got = inb.packetsReceived - prevStats.packetsReceived;
      const loss = got + lost > 0 ? Math.max(0, lost) / (got + Math.max(0, lost)) : 0;
      const res = video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : '-';
      const fps = Math.round(inb.framesPerSecond || 0);
      $('stats-grid').innerHTML = [
        ['Resolution', res],
        ['FPS', `${fps}`],
        ['Bitrate', `${kbps} kbps`],
        ['Packet Loss', `${(loss * 100).toFixed(1)}%`],
        ['RTT Latency', rtt],
        ['Route', path],
      ].map(([k, v]) => `<div class="kv-k">${k}</div><div class="kv-v">${v}</div>`).join('');
      sendCtl({ t: 'stats', loss });
    }
    prevStats = inb;
  }

  // ==================== File Manager ====================
  function onFileMessage(raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'file-list-res') {
      currentCwd = m.cwd || '';
      parentCwd = m.parent;
      $('fm-path').textContent = `${m.root}${currentCwd ? '/' + currentCwd : ''}`;
      renderFileList(m.items || []);
    } else if (m.t === 'file-op-ok') {
      toast(`${m.op === 'mkdir' ? 'Folder created' : 'Deleted'}`, 'ok');
      refreshFiles();
    } else if (m.t === 'file-error') {
      toast(m.error || 'File operation failed', 'warn');
      $('fm-progress').classList.add('hidden');
    } else if (m.t === 'file-ul-progress') {
      const pct = m.size ? Math.min(100, Math.round((m.received / m.size) * 100)) : 100;
      setProgress(pct, `Uploading… ${pct}%`);
    } else if (m.t === 'file-ul-done-ack') {
      setProgress(100, `Uploaded ${m.name}`);
      setTimeout(() => $('fm-progress').classList.add('hidden'), 1200);
      toast(`Uploaded ${m.name}`, 'ok');
      refreshFiles();
    } else if (m.t === 'file-dl-start') {
      downloads.set(m.id, { name: m.name, size: m.size, chunks: [], got: 0 });
      setProgress(0, `Downloading ${m.name}…`);
    } else if (m.t === 'file-dl-chunk') {
      const dl = downloads.get(m.id);
      if (!dl) return;
      const bin = atob(m.data);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      dl.chunks.push(arr);
      dl.got += arr.length;
      const pct = dl.size ? Math.min(100, Math.round((dl.got / dl.size) * 100)) : 100;
      setProgress(pct, `Downloading… ${pct}%`);
    } else if (m.t === 'file-dl-done') {
      const dl = downloads.get(m.id);
      downloads.delete(m.id);
      if (!dl) return;
      const blob = new Blob(dl.chunks);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = dl.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      $('fm-progress').classList.add('hidden');
      toast(`Downloaded ${dl.name}`, 'ok');
    }
  }

  function setProgress(pct, label) {
    $('fm-progress').classList.remove('hidden');
    $('fm-progress-bar').style.width = `${pct}%`;
    $('fm-progress-text').textContent = label;
  }

  function refreshFiles(dir = currentCwd) {
    sendFiles({ t: 'file-list', path: dir, reqId: String(Date.now()) });
  }

  function renderFileList(items) {
    const el = $('fm-list');
    el.innerHTML = '';
    if (!items.length) {
      el.innerHTML = '<div class="empty-hint">Folder is empty.</div>';
      return;
    }
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'fm-row';
      const name = document.createElement('div');
      name.className = 'fm-name';
      name.innerHTML = it.isDir ? FOLDER_SVG : FILE_SVG;
      const label = document.createElement('span');
      label.textContent = it.name;
      name.appendChild(label);
      name.title = it.name;
      if (it.isDir) name.onclick = () => refreshFiles(it.rel);
      const size = document.createElement('span');
      size.className = 'fm-size';
      size.textContent = it.isDir ? '' : formatBytes(it.size);
      const acts = document.createElement('div');
      acts.className = 'fm-acts';
      if (!it.isDir) {
        const dlBtn = document.createElement('button');
        dlBtn.className = 'btn-soft btn-sm';
        dlBtn.innerHTML = DL_SVG;
        dlBtn.title = 'Download';
        dlBtn.onclick = () => sendFiles({ t: 'file-dl', path: it.rel, id: `dl-${Date.now()}` });
        acts.appendChild(dlBtn);
      }
      const delBtn = document.createElement('button');
      delBtn.className = 'btn-soft btn-sm';
      delBtn.innerHTML = TRASH_SVG;
      delBtn.title = 'Delete';
      delBtn.onclick = () => {
        if (confirm(`Delete "${it.name}" on remote computer?`)) {
          sendFiles({ t: 'file-delete', path: it.rel, reqId: String(Date.now()) });
        }
      };
      acts.appendChild(delBtn);
      row.append(name, size, acts);
      el.appendChild(row);
    }
  }

  $('fm-up').onclick = () => { if (parentCwd !== null) refreshFiles(parentCwd); };
  $('fm-refresh').onclick = () => refreshFiles();
  $('fm-mkdir').onclick = () => {
    const name = prompt('New folder name:');
    if (name && name.trim()) sendFiles({ t: 'file-mkdir', path: currentCwd, name: name.trim(), reqId: String(Date.now()) });
  };
  $('fm-upload').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!filesCh || filesCh.readyState !== 'open') return toast('File channel not ready', 'warn');
    const id = `ul-${Date.now()}`;
    sendFiles({ t: 'file-ul-start', id, dir: currentCwd, name: file.name, size: file.size });
    const chunkSize = 32 * 1024;
    let offset = 0;
    while (offset < file.size) {
      const slice = file.slice(offset, offset + chunkSize);
      const buf = new Uint8Array(await slice.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
      sendFiles({ t: 'file-ul-chunk', id, data: btoa(bin) });
      offset += buf.length;
      if (filesCh.bufferedAmount > 512 * 1024) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    sendFiles({ t: 'file-ul-done', id });
  });

  // ==================== Chat ====================
  function appendChat(who, text, ts = Date.now()) {
    const wrap = document.createElement('div');
    wrap.className = `chat-bubble ${who}`;
    const body = document.createElement('div');
    body.textContent = text;
    const meta = document.createElement('div');
    meta.className = 'chat-meta';
    meta.textContent = `${who === 'me' ? 'You' : 'Host'} · ${new Date(ts).toLocaleTimeString()}`;
    wrap.append(body, meta);
    $('chat-messages').appendChild(wrap);
    $('chat-messages').scrollTop = $('chat-messages').scrollHeight;
  }

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('chat-input').value.trim();
    if (!text) return;
    sendCtl({ t: 'chat', text });
    $('chat-input').value = '';
  });

  // ==================== Clipboard ====================
  $('clip-send').onclick = () => sendCtl({ t: 'clip-set', text: $('clip-text').value });
  $('clip-get').onclick = () => sendCtl({ t: 'clip-get' });
  $('clip-copy-local').onclick = async () => {
    try { await navigator.clipboard.writeText($('clip-text').value); toast('Copied to local clipboard', 'ok'); }
    catch { toast('Browser blocked clipboard write', 'warn'); }
  };
  $('clip-paste-local').onclick = async () => {
    try { $('clip-text').value = await navigator.clipboard.readText(); toast('Pasted from local clipboard', 'ok'); }
    catch { toast('Browser blocked clipboard read', 'warn'); }
  };

  // ==================== Toolbar & Drawers ====================
  const DRAWER_TITLES = {
    files: 'File Manager',
    chat: 'Session Chat',
    clipboard: 'Clipboard Sync',
    actions: 'Special Actions',
    info: 'System Info & Stats',
  };

  function toggleDrawer(name) {
    if (activeDrawer === name) {
      activeDrawer = null;
      $('drawer').classList.add('hidden');
      document.querySelectorAll('[data-drawer]').forEach((b) => b.classList.remove('active'));
      return;
    }
    activeDrawer = name;
    $('drawer').classList.remove('hidden');
    $('drawer-title').textContent = DRAWER_TITLES[name] || name;
    document.querySelectorAll('[data-drawer]').forEach((b) => b.classList.toggle('active', b.dataset.drawer === name));
    Object.keys(DRAWER_TITLES).forEach((k) => $(`panel-${k}`).classList.toggle('hidden', k !== name));
    if (name === 'files') refreshFiles();
    if (name === 'info') { sendCtl({ t: 'sysinfo' }); }
    if (name === 'chat') {
      unreadChat = 0;
      $('chat-badge').classList.add('hidden');
      $('chat-input').focus();
    }
  }

  document.querySelectorAll('[data-drawer]').forEach((b) => {
    b.onclick = () => toggleDrawer(b.dataset.drawer);
  });
  $('drawer-close').onclick = () => activeDrawer && toggleDrawer(activeDrawer);

  $('display-select').addEventListener('change', (e) => sendCtl({ t: 'set-display', id: Number(e.target.value) }));
  $('quality-select').addEventListener('change', (e) => sendCtl({ t: 'quality', preset: e.target.value }));
  $('btn-fit').onclick = () => {
    const orig = video.classList.toggle('original-size');
    $('btn-fit').textContent = orig ? '1:1' : 'Fit';
    $('btn-fit').classList.toggle('active', orig);
  };
  $('btn-viewonly').onclick = () => {
    viewOnly = !viewOnly;
    $('btn-viewonly').textContent = viewOnly ? 'View Only' : 'Control';
    $('btn-viewonly').classList.toggle('warn', viewOnly);
    toast(viewOnly ? 'View-only mode enabled locally' : 'Remote control re-enabled', 'info');
  };
  $('btn-full').onclick = () => {
    if (!document.fullscreenElement) $('session').requestFullscreen().catch(() => {});
    else document.exitFullscreen().catch(() => {});
  };
  $('btn-refresh-info').onclick = () => { sendCtl({ t: 'sysinfo' }); sendCtl({ t: 'displays' }); };

  // ==================== Actions: Screenshot & Recording ====================
  $('act-shot').onclick = () => {
    if (!video.videoWidth) return toast('No video frame yet', 'warn');
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    const a = document.createElement('a');
    a.href = c.toDataURL('image/png');
    a.download = `remote-desk-${Date.now()}.png`;
    a.click();
    toast('Screenshot saved (PNG)', 'ok');
  };

  $('act-record').onclick = () => {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      mediaRecorder.stop();
      return;
    }
    const stream = video.srcObject;
    if (!stream || typeof MediaRecorder === 'undefined') return toast('Recording not supported in this browser', 'warn');
    recordedChunks = [];
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
    try {
      mediaRecorder = new MediaRecorder(stream, { mimeType: mime });
    } catch {
      mediaRecorder = new MediaRecorder(stream);
    }
    mediaRecorder.ondataavailable = (ev) => { if (ev.data.size) recordedChunks.push(ev.data); };
    mediaRecorder.onstop = () => {
      const blob = new Blob(recordedChunks, { type: 'video/webm' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `remote-desk-session-${Date.now()}.webm`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      $('rec-badge').classList.add('hidden');
      $('act-record').innerHTML = `${REC_ICON_SVG}<span>Start Recording</span>`;
      toast('Session recording saved (.webm)', 'ok');
    };
    mediaRecorder.start(1000);
    $('rec-badge').classList.remove('hidden');
    $('act-record').innerHTML = `${STOP_ICON_SVG}<span>Stop Recording</span>`;
    toast('Recording started', 'ok');
  };

  $('act-keyframe').onclick = () => sendCtl({ t: 'action', name: 'keyframe' });
  $('act-release').onclick = () => sendCtl({ t: 'action', name: 'release-all' });
  $('act-lock').onclick = () => sendCtl({ t: 'action', name: 'lock-screen' });
  $('act-cad').onclick = () => sendCtl({ t: 'action', name: 'ctrl-alt-del' });

  // ==================== Whiteboard / Annotation Overlay ====================
  function resizeAnnot() {
    const r = $('stage').getBoundingClientRect();
    annot.width = r.width;
    annot.height = r.height;
  }
  window.addEventListener('resize', () => { if (drawMode) resizeAnnot(); });
  $('btn-draw').onclick = () => {
    drawMode = !drawMode;
    $('btn-draw').classList.toggle('active', drawMode);
    $('btn-clear-draw').classList.toggle('hidden', !drawMode);
    annot.classList.toggle('hidden', !drawMode);
    $('draw-palette').classList.toggle('hidden', !drawMode);
    if (drawMode) resizeAnnot();
  };
  const clearAnnot = () => annotCtx.clearRect(0, 0, annot.width, annot.height);
  $('btn-clear-draw').onclick = clearAnnot;
  $('draw-eraser').onclick = clearAnnot;
  document.querySelectorAll('#draw-palette button[data-color]').forEach((b) => {
    b.onclick = () => { drawColor = b.dataset.color; };
  });
  annot.addEventListener('pointerdown', (e) => {
    drawing = true;
    const r = annot.getBoundingClientRect();
    annotCtx.strokeStyle = drawColor;
    annotCtx.lineWidth = 3;
    annotCtx.lineCap = 'round';
    annotCtx.beginPath();
    annotCtx.moveTo(e.clientX - r.left, e.clientY - r.top);
  });
  annot.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const r = annot.getBoundingClientRect();
    annotCtx.lineTo(e.clientX - r.left, e.clientY - r.top);
    annotCtx.stroke();
  });
  const stopDraw = () => { drawing = false; };
  annot.addEventListener('pointerup', stopDraw);
  annot.addEventListener('pointerleave', stopDraw);

  // ==================== End session ====================
  function end(text) {
    active = false;
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      try { mediaRecorder.stop(); } catch {}
    }
    clearInterval(statsTimer); statsTimer = null;
    clearInterval(clockTimer); clockTimer = null;
    prevStats = null;
    try { pc && pc.close(); } catch {}
    try { ws && ws.close(); } catch {}
    pc = ctl = mv = filesCh = null;
    video.srcObject = null;
    viewOnly = false; drawMode = false; activeDrawer = null; unreadChat = 0;
    $('btn-viewonly').textContent = 'Control';
    $('btn-viewonly').classList.remove('warn');
    $('btn-draw').classList.remove('active');
    $('btn-clear-draw').classList.add('hidden');
    $('annot').classList.add('hidden');
    $('draw-palette').classList.add('hidden');
    $('drawer').classList.add('hidden');
    $('chat-badge').classList.add('hidden');
    $('session').classList.add('hidden');
    $('home').classList.remove('hidden');
    $('pw').value = '';
    resetLogin(text || '');
  }
  $('end').onclick = () => { wsSend({ t: 'end' }); end('Disconnected'); };

  // ==================== Input forwarding ====================
  const mods = (e) => ['shift', 'ctrl', 'alt', 'meta'].filter((k) => e[k + 'Key']);
  function norm(e) {
    const r = video.getBoundingClientRect();
    const vw = video.videoWidth || r.width, vh = video.videoHeight || r.height;
    const s = Math.min(r.width / vw, r.height / vh);
    const w = vw * s, h = vh * s;
    const ox = r.left + (r.width - w) / 2, oy = r.top + (r.height - h) / 2;
    return { x: Math.min(1, Math.max(0, (e.clientX - ox) / w)), y: Math.min(1, Math.max(0, (e.clientY - oy) / h)) };
  }
  const btn = (e) => (e.button === 2 ? 2 : e.button === 1 ? 1 : 0);

  let moveQueued = null;
  video.addEventListener('mousemove', (e) => {
    const first = moveQueued === null;
    moveQueued = norm(e);
    if (first) requestAnimationFrame(() => { sendInput({ t: 'move', ...moveQueued }); moveQueued = null; });
  });
  video.addEventListener('mousedown', (e) => {
    e.preventDefault();
    video.focus();
    sendInput({ t: 'down', b: btn(e), n: e.detail || 1, ...norm(e) }, true);
  });
  video.addEventListener('mouseup', (e) => sendInput({ t: 'up', b: btn(e), n: e.detail || 1, ...norm(e) }, true));
  video.addEventListener('contextmenu', (e) => e.preventDefault());
  video.addEventListener('wheel', (e) => {
    e.preventDefault();
    sendInput({ t: 'scroll', dx: e.deltaX, dy: e.deltaY }, true);
  }, { passive: false });
  video.addEventListener('keydown', (e) => {
    e.preventDefault();
    sendInput({ t: 'key', down: true, code: e.code, m: mods(e) }, true);
  });
  video.addEventListener('keyup', (e) => {
    e.preventDefault();
    sendInput({ t: 'key', down: false, code: e.code, m: mods(e) }, true);
  });
  window.addEventListener('blur', () => {
    if (active) sendCtl({ t: 'action', name: 'release-all' });
  });

  // ==================== Electron Desktop Integration ====================
  const desktopBridge = window.remoteDeskDesktop || null;
  let desktopWsUrl = null;
  if (desktopBridge && desktopBridge.isDesktop) {
    $('desktop-live-box').classList.remove('hidden');
    $('browser-guide-box').classList.add('hidden');
    const formatId = (id) => (id ? id.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3') : '--- --- ---');
    const renderDesktop = (data) => {
      if (!data) return;
      const { settings, host } = data;
      if (settings && settings.serverUrl) {
        desktopWsUrl = settings.serverUrl;
        if (!$('hs-server').matches(':focus')) $('hs-server').value = settings.serverUrl;
      }
      if (settings && !$('hs-alias').matches(':focus')) $('hs-alias').value = settings.alias || '';
      if (!host) return;
      $('my-id').textContent = formatId(host.id);
      $('my-alias').textContent = host.alias ? `Alias: ${host.alias}@ad` : '';
      $('my-pw').textContent = host.password || '••••••••';
      $('my-unattended').textContent = host.unattended ? 'Unattended access: ENABLED' : 'One-time session password';
      const badge = $('host-status-badge');
      badge.textContent = host.status.toUpperCase();
      badge.className = `badge ${host.status === 'online' || host.status === 'busy' ? 'badge-ok' : ''}`;
      $('host-toggle-btn').textContent = host.running ? 'Stop Host' : 'Start Host';
      $('host-end-btn').classList.toggle('hidden', host.status !== 'busy');
      $('host-error').textContent = host.lastError || '';
      $('server-badge').textContent = desktopWsUrl ? new URL(desktopWsUrl).host : 'Desktop';
    };

    desktopBridge.getState().then(renderDesktop);
    desktopBridge.onState(renderDesktop);

    $('copy-my-id').onclick = () => {
      const id = $('my-id').textContent.replace(/\s/g, '');
      if (id && !id.includes('-')) { desktopBridge.copyText(id); toast('Desk ID copied', 'ok'); }
    };
    $('copy-my-pw').onclick = () => {
      const pw = $('my-pw').textContent;
      if (pw && !pw.includes('•')) { desktopBridge.copyText(pw); toast('Session password copied', 'ok'); }
    };
    $('host-toggle-btn').onclick = () => {
      const running = $('host-toggle-btn').textContent === 'Stop Host';
      running ? desktopBridge.stopHost() : desktopBridge.startHost();
    };
    $('host-end-btn').onclick = () => desktopBridge.endSession();
    $('host-settings-toggle').onclick = () => $('host-settings-form').classList.toggle('hidden');
    $('host-settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const serverUrl = $('hs-server').value.trim();
      const alias = $('hs-alias').value.trim();
      const unatt = $('hs-unattended').value;
      if (unatt) {
        const r = await desktopBridge.setUnattended(unatt);
        if (!r.ok) return toast(r.error || 'Invalid unattended password', 'warn');
        $('hs-unattended').value = '';
      }
      await desktopBridge.saveSettings({ serverUrl, alias });
      $('host-settings-form').classList.add('hidden');
      toast('Settings saved & host restarted', 'ok');
    });
  }
})();
