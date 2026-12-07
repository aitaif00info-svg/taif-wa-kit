const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

let config = {};
let rules = [];
let menus = [];
let status = { devices: [], stats: {} };
let qrDeviceId = null;
let pendingQrId = null;
let editingRuleId = null;
let ruleVoice = null;
let editingMenuId = null;
let voiceList = [];

const PAGE_META = {
  dashboard: ['Dashboard', 'Control your WhatsApp AI assistant'],
  autoreply: ['Auto-Reply', 'Fixed replies for specific keywords'],
  media: ['Media Triggers', 'Auto-send links, images and videos'],
  menus: ['Menus', 'Numbered menu flows with custom options'],
  devices: ['Devices', 'Connect and manage multiple WhatsApp numbers'],
  settings: ['Settings', 'Personality, owner name and behaviour']
};

/* ---------------- helpers ---------------- */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  if (res.status === 401 || res.status === 428) {
    location.href = res.status === 428 ? '/login?google=1' : '/login';
    throw new Error('Not logged in');
  }
  if (!res.ok) {
    let msg = 'Request failed';
    try {
      msg = (await res.json()).error || msg;
    } catch (e) {}
    throw new Error(msg);
  }
  return res.json();
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}

let toastTimer;
function toast(msg, type = 'info') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast show' + (type === 'error' ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = 'toast'), 2800);
}

function initials(name) {
  const clean = String(name || 'AI').replace(/[^\p{L}\p{N} ]/gu, '').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (!parts.length) return 'AI';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function daysSummary(days) {
  if (!Array.isArray(days) || !days.length || days.length === 7) return 'Every day';
  const sorted = [...new Set(days.map(Number))].sort((a, b) => a - b);
  if (sorted.length === 5 && sorted.every((d) => d >= 1 && d <= 5)) return 'Weekdays';
  if (sorted.length === 2 && sorted.includes(0) && sorted.includes(6)) return 'Weekends';
  return sorted.map((d) => DAY_NAMES[d] || '').filter(Boolean).join(', ');
}

function formatDuration(minutes) {
  if (minutes >= 1440) return '24 hours';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

/* ---------------- navigation ---------------- */
function showPage(page) {
  const known = PAGE_META[page] ? page : 'dashboard';
  $$('.nav-item, .bottom-nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.page === known);
  });
  $$('.page').forEach((el) => el.classList.toggle('active', el.id === 'page-' + known));
  const meta = PAGE_META[known] || PAGE_META.dashboard;
  if ($('#pageTitle')) $('#pageTitle').textContent = meta[0];
  if ($('#pageSubtitle')) $('#pageSubtitle').textContent = meta[1];
  const fab = $('#helpFab');
  if (fab) fab.classList.toggle('is-hidden', known !== 'dashboard');
  if (location.hash !== '#' + known) history.replaceState(null, '', '#' + known);
  window.scrollTo(0, 0);
}

$$('.nav-item, .bottom-nav-item, [data-page-link]').forEach((el) => {
  el.addEventListener('click', (e) => {
    const page = el.dataset.page || el.dataset.pageLink;
    if (!PAGE_META[page]) return;
    e.preventDefault();
    showPage(page);
  });
});

const topBell = $('#topBell');
if (topBell) {
  topBell.addEventListener('click', () => {
    if (!$('#page-dashboard').classList.contains('active')) showPage('dashboard');
    setTimeout(() => {
      const activity = $('#activityCard');
      if (activity) activity.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 70);
  });
}

const topLogout = $('#topLogout');
if (topLogout) {
  topLogout.addEventListener('click', async () => {
    try {
      await api('/api/logout', { method: 'POST', body: '{}' });
    } catch (e) {}
    location.href = '/login';
  });
}

window.addEventListener('hashchange', () => {
  const page = (location.hash || '#dashboard').slice(1);
  if (PAGE_META[page]) showPage(page);
});

/* ---------------- status ---------------- */
function primaryDevice() {
  const devices = status.devices || [];
  return devices.find((d) => d.connected) || devices[0] || null;
}

function applyStatus(s) {
  status = s;
  const devices = s.devices || [];
  const connected = devices.filter((d) => d.connected);
  const anyConnected = connected.length > 0;
  const primary = connected[0] || devices[0] || null;

  const pill = $('#topStatus');
  pill.textContent = anyConnected ? '● Online' : '● Disconnected';
  pill.className = 'pill ' + (anyConnected ? 'online' : 'offline');

  const topCount = $('#topDeviceCount');
  if (topCount) topCount.textContent = `${connected.length}/${devices.length}`;
  const topChip = $('#topDeviceChip');
  if (topChip) {
    topChip.classList.toggle('offline', !anyConnected);
    topChip.title = anyConnected
      ? `${connected.length} of ${devices.length} device(s) online`
      : 'No device connected — open Devices';
  }

  const side = $('#sideConnection');
  side.className = 'connection ' + (anyConnected ? 'online' : 'offline');
  $('#sideConnText').textContent = devices.length
    ? `${connected.length}/${devices.length} device(s)`
    : 'No devices yet';

  $('#statConnection').textContent = anyConnected ? 'Online' : 'Offline';
  $('#statNumber').textContent = primary && primary.botNumber
    ? '+' + primary.botNumber + (primary.pushname ? ' · ' + primary.pushname : '')
    : '—';
  $('#statMessages').textContent = s.stats ? s.stats.messages : 0;
  $('#statReplies').textContent = s.stats ? s.stats.replies : 0;
  $('#statContacts').textContent = s.stats ? s.stats.contacts : 0;

  // header avatar + greeting
  const displayName = config.ownerName || (primary && primary.pushname) || 'WA AI Studio';
  const avatar = $('#topAvatar');
  if (avatar) {
    avatar.title = `Open settings — ${displayName}`;
    avatar.setAttribute('aria-label', `Open settings — ${displayName}`);
  }
  const ownerName = String(config.ownerName || 'OWNER').trim().split(/\s+/)[0] || 'OWNER';
  const greeting = $('#heroGreeting');
  if (greeting) {
    greeting.innerHTML = `HI, ${esc(ownerName.toUpperCase())} <span class="wave">👋</span>`;
  }
  const heroSub = $('#heroSub');
  if (heroSub) {
    heroSub.textContent = anyConnected
      ? `${connected.length} of ${devices.length} WhatsApp device${devices.length === 1 ? '' : 's'} online`
      : devices.length
        ? 'WhatsApp is offline — scan the QR to reconnect'
        : 'No WhatsApp device yet — add one to get started';
  }

  $('#aiToggle').checked = !!s.aiEnabled;
  const schedule = s.schedule || {};
  const scheduleOn = schedule.enabled === true;
  const scheduleActive = !scheduleOn || schedule.active === true;
  const silent = Number(s.silentWords || 0);
  const aiState = $('#aiState');
  aiState.textContent = !s.aiEnabled ? 'OFF' : scheduleActive ? 'ON' : 'PAUSED';
  aiState.classList.toggle('off', !s.aiEnabled);
  aiState.classList.toggle('paused', !!s.aiEnabled && !scheduleActive);

  const chip = $('#aiChip');
  chip.textContent = !s.aiEnabled ? 'AI OFF' : scheduleActive ? 'AI ON' : 'AI PAUSED';
  chip.classList.toggle('off', !s.aiEnabled);
  chip.classList.toggle('paused', !!s.aiEnabled && !scheduleActive);

  // schedule status line
  const schedLine = $('#aiSchedule');
  const schedText = $('#aiScheduleText');
  schedLine.classList.remove('active', 'paused');
  if (!scheduleOn) {
    schedText.textContent = 'Schedule off — replies anytime';
    schedLine.title = 'Turn on a reply schedule in Settings';
  } else {
    const dayPrefix =
      schedule.nextChangeDay && schedule.nextChangeDay !== 'today'
        ? schedule.nextChangeDay + ' '
        : '';
    if (schedule.active) {
      schedLine.classList.add('active');
      schedText.innerHTML = schedule.nextChangeLabel
        ? `<strong>Active now</strong> · until ${esc(dayPrefix + schedule.nextChangeLabel)}`
        : '<strong>Active now</strong> · all day';
    } else {
      schedLine.classList.add('paused');
      const when = schedule.nextChangeLabel
        ? dayPrefix + schedule.nextChangeLabel
        : schedule.start;
      schedText.innerHTML = `<strong>Paused</strong> · resumes ${esc(when)}`;
    }
    schedLine.title = `${schedule.start}–${schedule.end} · ${daysSummary(schedule.days)}`;
  }

  // silent words chip
  const silentChip = $('#aiSilentChip');
  if (silentChip) {
    silentChip.style.display = silent ? '' : 'none';
    silentChip.textContent = `${silent} silent word${silent === 1 ? '' : 's'}`;
  }

  // top notice / safety banner
  const noticeBar = $('#noticeBar');
  const noticeText = $('#noticeText');
  if (noticeBar && noticeText) {
    const dayPrefix =
      schedule.nextChangeDay && schedule.nextChangeDay !== 'today'
        ? schedule.nextChangeDay + ' '
        : '';
    const resumeAt = schedule.nextChangeLabel
      ? dayPrefix + schedule.nextChangeLabel
      : schedule.start;
    let notice;
    let variant = 'active';
    if (!anyConnected) {
      notice = devices.length
        ? 'WhatsApp is offline — open Devices to reconnect and scan the QR.'
        : 'No WhatsApp device connected yet — open Devices to add your first number.';
      variant = 'off';
    } else if (!s.aiEnabled) {
      notice = 'AI replies are paused. Open Settings or flip the master switch to resume.';
      variant = 'warn';
    } else if (scheduleOn && !schedule.active) {
      notice = `Reply schedule paused — the bot will resume ${resumeAt}.`;
      variant = 'warn';
    } else if (scheduleOn) {
      notice = `AI is live ${schedule.start}–${schedule.end} · ${daysSummary(schedule.days)}${silent ? ` · ${silent} silent word${silent === 1 ? '' : 's'}` : ''}.`;
    } else {
      notice = `AI is live 24/7${silent ? ` · ${silent} silent word${silent === 1 ? '' : 's'}` : ''}.`;
    }
    noticeText.textContent = notice;
    noticeBar.className = 'notice-strip ' + variant;
    noticeBar.title = notice + ' Click to open settings.';
  }

  // QR card
  const qrDot = $('#qrStatusDot');
  if (qrDot) qrDot.classList.toggle('on', anyConnected);
  const connectionCard = $('.connection-card');
  if (connectionCard) connectionCard.classList.toggle('connected', anyConnected);
  const connectionStateText = $('#connectionStateText');
  if (connectionStateText) {
    connectionStateText.textContent = primary && primary.botNumber
      ? `+${primary.botNumber} · online and ready`
      : 'Bot is online and ready.';
  }
  const img = $('#qrImage');
  const empty = $('#qrEmpty');
  const qrWrap = $('.qr-wrap');
  if (anyConnected) {
    qrWrap.classList.add('connected');
    img.style.display = 'none';
    empty.style.display = 'block';
    empty.textContent = '✅ WhatsApp connected';
    $('#qrHint').textContent = 'Bot is online and ready.';
  } else if (primary && primary.qr) {
    qrWrap.classList.remove('connected');
    img.src = primary.qr;
    img.style.display = 'block';
    empty.style.display = 'none';
    $('#qrHint').textContent = 'WhatsApp → Linked Devices → Link a Device';
  } else {
    qrWrap.classList.remove('connected');
    img.style.display = 'none';
    empty.style.display = 'block';
    if (primary && primary.starting) {
      const secs = primary.startedAt
        ? Math.max(0, Math.floor((Date.now() - primary.startedAt) / 1000))
        : 0;
      empty.textContent = `Starting WhatsApp… ${secs}s`;
    } else {
      empty.textContent = 'Waiting for QR…';
    }
  }

  // keep the admin number in sync with the linked WhatsApp account
  const anyLinked = devices.some((d) => d.connected);
  if (s.adminNumber && anyLinked) {
    const adminEl = $('#setAdminNumber');
    if (adminEl && document.activeElement !== adminEl) adminEl.value = s.adminNumber;
    const chip = $('#accountChip');
    if (chip) {
      const num = String(s.adminNumber).replace(/@c\.us$/, '');
      chip.textContent = '📱 +' + num;
      chip.style.display = '';
      chip.title = 'Linked WhatsApp number';
    }
  }

  // keep the QR modal fresh
  if (qrDeviceId) {
    const d = devices.find((x) => x.id === qrDeviceId);
    if (d && d.qr) $('#qrModalImg').src = d.qr;
    if (d && d.connected) {
      $('#qrModal').classList.remove('show');
      qrDeviceId = null;
      toast('Device connected ✅');
    }
  }

  renderDevices();

  // A newly added device: open its QR as soon as WhatsApp generates it.
  if (pendingQrId) {
    const waiting = devices.find((x) => x.id === pendingQrId);
    if (!waiting) {
      pendingQrId = null;
    } else if (waiting.qr && !waiting.connected) {
      const id = pendingQrId;
      pendingQrId = null;
      openQr(id);
    }
  }
}

const es = new EventSource('/api/events');
es.addEventListener('status', (e) => applyStatus(JSON.parse(e.data)));
es.addEventListener('log', (e) => addLog(JSON.parse(e.data)));
es.onerror = () => {
  // If the session cookie stops being accepted, go back to the login page.
  fetch('/api/auth')
    .then((r) => r.json())
    .then((d) => {
      if (!d.authed) location.href = '/login';
    })
    .catch(() => {});
};

/* ---------------- logs ---------------- */
function logTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function addLog(entry) {
  const list = $('#logList');
  const li = document.createElement('li');
  li.innerHTML = `<span class="log-time">${logTime(entry.time)}</span>
    <span class="log-level ${esc(entry.level)}">${esc(entry.level)}</span>
    <span>${esc(entry.message)}</span>`;
  list.prepend(li);
  while (list.children.length > 60) list.removeChild(list.lastChild);
}

async function loadLogs() {
  try {
    const items = await api('/api/logs');
    const list = $('#logList');
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<li class="log-empty">No activity yet. New events will appear here live.</li>';
      return;
    }
    // addLog prepends, so replay oldest → newest to end with newest on top.
    items.slice().reverse().forEach(addLog);
  } catch (e) {}
}

$('#refreshLogs').addEventListener('click', loadLogs);

/* ---------------- config ---------------- */
async function loadConfig() {
  config = await api('/api/config');
  $('#setOwnerName').value = config.ownerName || '';
  $('#setAdminNumber').value = config.adminNumber || '';
  $('#setDelayMin').value = config.replyDelayMinSec ?? 0;
  $('#setDelayMax').value = config.replyDelayMaxSec ?? 0;
  $('#setMaxLen').value = config.maxReplyLength ?? 500;
  $('#setGroups').checked = !!config.enableGroups;
  $('#setWelcome').checked = config.welcomeEnabled !== false;
  if ($('#setFixedOnly')) $('#setFixedOnly').checked = config.fixedOnly === true;
  $('#setWelcomeMsg').value = config.welcomeMessage || '';
  $('#setPrompt').value = config.systemPrompt || '';
  $('#setBlocklist').value = (config.blocklist || []).join('\n');

  $('#setScheduleEnabled').checked = config.scheduleEnabled === true;
  $('#setScheduleStart').value = config.scheduleStart || '09:00';
  $('#setScheduleEnd').value = config.scheduleEnd || '23:00';
  const scheduleDays =
    Array.isArray(config.scheduleDays) && config.scheduleDays.length
      ? config.scheduleDays.map(Number)
      : [0, 1, 2, 3, 4, 5, 6];
  $$('#scheduleDays input').forEach((el) => {
    el.checked = scheduleDays.includes(Number(el.value));
  });

  const skipWords = Array.isArray(config.skipWords)
    ? config.skipWords
    : String(config.skipWords || '').split(/\r?\n/);
  $('#setSkipWords').value = skipWords.join('\n');

  if ($('#setVoiceEnabled')) $('#setVoiceEnabled').checked = config.voiceEnabled === true;
  if ($('#setVoiceSendText'))
    $('#setVoiceSendText').value = config.voiceSendText === false ? '0' : '1';
  if ($('#setVoiceName')) {
    if (!voiceList.length) {
      try { await loadVoices(); } catch (e) { /* ignore */ }
    }
    $('#setVoiceName').value = config.voiceName || 'bn-BD-NabanitaNeural';
  }
  updateScheduleHint();
}

async function loadVoices() {
  voiceList = await api('/api/voices');
  const select = $('#setVoiceName');
  if (!select) return;
  const current = select.value;
  select.innerHTML = voiceList
    .map((v) => `<option value="${esc(v.id)}">${esc(v.label)}</option>`)
    .join('');
  if (current) select.value = current;
}

const voiceTestBtn = $('#voiceTestBtn');
if (voiceTestBtn) {
  voiceTestBtn.addEventListener('click', async () => {
    const text = $('#voiceTestText').value.trim() || 'হ্যালো!';
    voiceTestBtn.disabled = true;
    const original = voiceTestBtn.innerHTML;
    voiceTestBtn.innerHTML = 'GENERATING…';
    try {
      const res = await api('/api/voices/test', {
        method: 'POST',
        body: JSON.stringify({ text, voice: $('#setVoiceName').value })
      });
      const audio = $('#voiceTestAudio');
      audio.src = res.audio;
      await audio.play().catch(() => {});
      toast('Playing voice sample');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      voiceTestBtn.disabled = false;
      voiceTestBtn.innerHTML = original;
    }
  });
}

function updateScheduleHint() {
  const start = $('#setScheduleStart').value || '09:00';
  const end = $('#setScheduleEnd').value || '23:00';
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  let minutes = (eh * 60 + em - (sh * 60 + sm) + 1440) % 1440;
  if (minutes === 0) minutes = 1440;
  $('#scheduleDuration').textContent = formatDuration(minutes);

  const enabled = $('#setScheduleEnabled').checked;
  const dayCount = $$('#scheduleDays input:checked').length;
  const daysText =
    dayCount === 7
      ? 'every day'
      : dayCount === 0
        ? 'no days selected'
        : `${dayCount} day${dayCount === 1 ? '' : 's'}`;
  $('#scheduleHint').textContent = enabled
    ? `Active ${formatDuration(minutes)} per selected day (${daysText}). Outside this window the bot sends nothing. Times use this PC's local time.`
    : `Schedule is off — the bot can reply anytime. Times use this PC's local time.`;
}

['#setScheduleEnabled', '#setScheduleStart', '#setScheduleEnd'].forEach((sel) => {
  $(sel).addEventListener('input', updateScheduleHint);
  $(sel).addEventListener('change', updateScheduleHint);
});
$$('#scheduleDays input').forEach((el) => el.addEventListener('change', updateScheduleHint));

$$('.preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    const start = $('#setScheduleStart').value || '09:00';
    const [h, m] = start.split(':').map(Number);
    const total = (h * 60 + m + Number(btn.dataset.hours) * 60) % 1440;
    $('#setScheduleEnd').value =
      `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
    updateScheduleHint();
  });
});

$('#editSchedule').addEventListener('click', () => {
  showPage('settings');
  setTimeout(() => {
    const box = document.querySelector('.schedule-box');
    if (box) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, 120);
});

/* ---------------- rules ---------------- */
function ruleRow(r) {
  return `<tr>
    <td><strong>${esc(r.keyword)}</strong></td>
    <td>${esc(r.matchType)}</td>
    <td class="truncate" title="${esc(r.content)}">${esc(r.content)}</td>
    <td><button class="chip ${r.enabled ? 'on' : 'off'}" data-toggle="${esc(r.id)}">${r.enabled ? 'Enabled' : 'Disabled'}</button></td>
    <td><button class="btn ghost sm" data-edit-rule="${esc(r.id)}">Edit</button></td>
    <td><button class="btn danger" data-del="${esc(r.id)}">Delete</button></td>
  </tr>`;
}

function renderRules() {
  const textRules = rules.filter((r) => r.replyType === 'text' || r.replyType === 'link');
  const mediaRules = rules.filter((r) => r.replyType !== 'text' && r.replyType !== 'link');

  $('#textRulesTable tbody').innerHTML = textRules.map(ruleRow).join('');
  $('#textRulesEmpty').style.display = textRules.length ? 'none' : 'block';

  $('#mediaRulesTable tbody').innerHTML = mediaRules
    .map((r) => `<tr>
      <td><strong>${esc(r.keyword)}</strong></td>
      <td>${esc(r.replyType)}</td>
      <td class="truncate" title="${esc(r.content)}">${esc(r.content)}</td>
      <td><button class="chip ${r.enabled ? 'on' : 'off'}" data-toggle="${esc(r.id)}">${r.enabled ? 'Enabled' : 'Disabled'}</button></td>
      <td><button class="btn ghost sm" data-edit-rule="${esc(r.id)}">Edit</button></td>
      <td><button class="btn danger" data-del="${esc(r.id)}">Delete</button></td>
    </tr>`)
    .join('');
  $('#mediaRulesEmpty').style.display = mediaRules.length ? 'none' : 'block';
}

async function loadRules() {
  rules = await api('/api/rules');
  renderRules();
}

function resetTextRuleForm() {
  editingRuleId = null;
  ruleVoice = null;
  $('#textRuleForm').reset();
  $('#ruleVoiceInfo').style.display = 'none';
  $('#ruleVoicePreview').removeAttribute('src');
  $('#textRuleSubmit').innerHTML = '<svg class="icon"><use href="#i-plus" /></svg> ADD AUTO-REPLY';
  $('#cancelTextRuleEdit').style.display = 'none';
}

function resetMediaRuleForm() {
  editingRuleId = null;
  $('#mediaRuleForm').reset();
  $('#mediaRuleSubmit').innerHTML = '<svg class="icon"><use href="#i-plus" /></svg> ADD TRIGGER';
  $('#cancelMediaRuleEdit').style.display = 'none';
}

function startEditRule(id) {
  const r = rules.find((x) => x.id === id);
  if (!r) return;
  editingRuleId = id;
  const isMedia = r.replyType !== 'text' && r.replyType !== 'link';
  if (!isMedia) {
    const form = $('#textRuleForm');
    form.keyword.value = r.keyword || '';
    form.matchType.value = r.matchType || 'contains';
    form.content.value = r.content || '';
    ruleVoice = r.voice || null;
    if (ruleVoice && ruleVoice.url) {
      $('#ruleVoicePreview').src = ruleVoice.url;
      $('#ruleVoiceInfo').style.display = '';
    } else {
      $('#ruleVoicePreview').removeAttribute('src');
      $('#ruleVoiceInfo').style.display = 'none';
    }
    $('#textRuleSubmit').innerHTML = '<svg class="icon"><use href="#i-check" /></svg> UPDATE AUTO-REPLY';
    $('#cancelTextRuleEdit').style.display = '';
    showPage('autoreply');
    form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  const form = $('#mediaRuleForm');
  form.keyword.value = r.keyword || '';
  form.matchType.value = r.matchType || 'contains';
  $('#mediaType').value = r.replyType;
  $('#mediaContent').value = /^\/uploads\//.test(r.content || '') ? '' : r.content || '';
  form.caption.value = r.caption || '';
  $('#mediaRuleSubmit').innerHTML = '<svg class="icon"><use href="#i-check" /></svg> UPDATE TRIGGER';
  $('#cancelMediaRuleEdit').style.display = '';
  showPage('media');
  form.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

$('#cancelTextRuleEdit').addEventListener('click', resetTextRuleForm);

$('#ruleVoiceFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    ruleVoice = await uploadVoice(file);
    $('#ruleVoicePreview').src = ruleVoice.url;
    $('#ruleVoiceInfo').style.display = '';
    toast('Voice ready — save the reply');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#removeRuleVoice').addEventListener('click', () => {
  ruleVoice = null;
  $('#ruleVoiceFile').value = '';
  $('#ruleVoiceInfo').style.display = 'none';
});
$('#cancelMediaRuleEdit').addEventListener('click', resetMediaRuleForm);

/* ---------------- menus ---------------- */
function menuOptionsForSelect() {
  return menus.filter((m) => m.id !== editingMenuId);
}

function extrasAsText(extras) {
  return (extras || [])
    .map((m) => (m && typeof m === 'object' ? m.text || '' : m))
    .filter(Boolean)
    .join('\n');
}

function addOptionRow(key, label, reply, extras, nextMenuId, voice) {
  const wrap = $('#menuOptions');
  const next = key || (wrap.children.length + 1);
  const row = document.createElement('div');
  row.className = 'option-row';
  const choices = menuOptionsForSelect()
    .map(
      (m) =>
        `<option value="${esc(m.id)}" ${m.id === nextMenuId ? 'selected' : ''}>${esc(m.keyword)}</option>`
    )
    .join('');
  row.innerHTML = `
    <input class="opt-key" value="${esc(next)}" title="Option number" />
    <input class="opt-label" placeholder="Label (e.g. Help)" value="${esc(label || '')}" />
    <input class="opt-reply" placeholder="Fixed reply (optional)" value="${esc(reply || '')}" />
    <button type="button" class="btn danger sm remove-opt">✕</button>
    <div class="option-extra">
      <textarea class="opt-more" rows="2" placeholder="Extra replies sent after this one (one per line)">${esc(
        extrasAsText(extras)
      )}</textarea>
      <select class="opt-next" title="Show another menu after this option">
        <option value="">No next menu</option>
        ${choices}
      </select>
    </div>
    <div class="option-voice">
      <label class="muted small">🎤 নিজের ভয়েস (optional):</label>
      <input type="file" class="opt-voice-file" accept="audio/*,.ogg,.webm,.mp3,.m4a,.wav" />
      <div class="opt-voice-info" style="display:none">
        <audio class="opt-voice-preview" controls></audio>
        <button type="button" class="btn ghost sm remove-opt-voice">Remove</button>
      </div>
    </div>`;
  if (voice && voice.url) {
    const info = row.querySelector('.opt-voice-info');
    info.style.display = '';
    row.querySelector('.opt-voice-preview').src = voice.url;
    row._voice = voice;
  }
  wrap.appendChild(row);
}

$('#addOptionBtn').addEventListener('click', () => addOptionRow());

async function uploadVoice(file) {
  const fd = new FormData();
  fd.append('file', file);
  const res = await fetch('/api/upload', { method: 'POST', body: fd });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Voice upload failed');
  return { url: data.url, name: data.name, mimetype: data.mimetype || '' };
}

async function gatherOptions() {
  const rows = $$('#menuOptions .option-row');
  const out = [];
  for (const row of rows) {
    const label = row.querySelector('.opt-label').value.trim();
    if (!label) continue;

    let voice = row._voice || null;
    const file = row.querySelector('.opt-voice-file').files[0];
    if (file) voice = await uploadVoice(file);

    const extraVoices = (row._extraVoices || []).slice();
    const messages = row
      .querySelector('.opt-more')
      .value.split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((text, i) => (extraVoices[i] ? { text, voice: extraVoices[i] } : text));

    out.push({
      key: row.querySelector('.opt-key').value.trim(),
      label,
      reply: row.querySelector('.opt-reply').value.trim(),
      voice,
      messages,
      nextMenuId: row.querySelector('.opt-next').value
    });
  }
  return out;
}

function renderMenus() {
  const list = $('#menusList');
  list.innerHTML = menus
    .map(
      (m) => `<div class="menu-card">
        <div class="menu-card-head">
          <strong>${esc(m.keyword)} <span style="color:var(--muted);font-weight:400">· ${esc(m.matchType)}</span></strong>
          <div>
            <button class="chip ${m.enabled ? 'on' : 'off'}" data-menu-toggle="${esc(m.id)}">${m.enabled ? 'Enabled' : 'Disabled'}</button>
            <button class="btn ghost sm" data-menu-edit="${esc(m.id)}">Edit</button>
            <button class="btn danger sm" data-menu-del="${esc(m.id)}">Delete</button>
          </div>
        </div>
        <div class="muted">${esc(m.title)}</div>
        <div class="menu-opts">
          ${(m.options || [])
            .map((o) => {
              const parts = [];
              if (o.reply) parts.push(esc(String(o.reply).slice(0, 80)));
              if (o.messages && o.messages.length)
                parts.push(`+${o.messages.length} follow-up${o.messages.length === 1 ? '' : 's'}`);
              const next = o.nextMenuId ? menus.find((x) => x.id === o.nextMenuId) : null;
              if (next) parts.push(`→ menu "${esc(next.keyword)}"`);
              const detail = parts.length ? ' — ' + parts.join(' · ') : ' <em>(no reply)</em>';
              return `<div class="menu-opt"><b>${esc(o.key)}.</b> ${esc(o.label)}${detail}</div>`;
            })
            .join('')}
        </div>
      </div>`
    )
    .join('');
  $('#menusEmpty').style.display = menus.length ? 'none' : 'block';
}

async function loadMenus() {
  menus = await api('/api/menus');
  renderMenus();
  refreshOptionSelects();
}

function refreshOptionSelects() {
  $$('#menuOptions .option-row').forEach((row) => {
    const select = row.querySelector('.opt-next');
    if (!select) return;
    const current = select.value;
    select.innerHTML =
      '<option value="">No next menu</option>' +
      menuOptionsForSelect()
        .map((m) => `<option value="${esc(m.id)}">${esc(m.keyword)}</option>`)
        .join('');
    if (current && select.querySelector(`option[value="${current}"]`)) select.value = current;
  });
}

function resetMenuForm() {
  editingMenuId = null;
  const form = $('#menuForm');
  form.reset();
  form.title.value = 'Choose an option:';
  form.footer.value = 'Reply with the number of your choice.';
  $('#menuOptions').innerHTML = '';
  addOptionRow();
  $('#menuEditBanner').style.display = 'none';
  $('#menuSubmitBtn').innerHTML = '<svg class="icon"><use href="#i-check" /></svg> SAVE MENU';
}

function startEditMenu(id) {
  const m = menus.find((x) => x.id === id);
  if (!m) return;
  editingMenuId = id;
  const form = $('#menuForm');
  form.keyword.value = m.keyword || '';
  form.matchType.value = m.matchType || 'contains';
  form.title.value = m.title || 'Choose an option:';
  form.footer.value = m.footer || '';
  $('#menuOptions').innerHTML = '';
  const options = m.options || [];
  if (options.length) {
    options.forEach((o) => addOptionRow(o.key, o.label, o.reply, o.messages, o.nextMenuId, o.voice));
  } else {
    addOptionRow();
  }
  $('#menuEditBanner').style.display = 'flex';
  $('#menuEditName').textContent = m.keyword;
  $('#menuSubmitBtn').innerHTML = '<svg class="icon"><use href="#i-check" /></svg> UPDATE MENU';
  showPage('menus');
  form.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

$('#cancelMenuEdit').addEventListener('click', resetMenuForm);

$('#menuOptions').addEventListener('change', async (e) => {
  const input = e.target.closest('.opt-voice-file');
  if (!input || !input.files[0]) return;
  const row = input.closest('.option-row');
  const info = row.querySelector('.opt-voice-info');
  try {
    row._voice = await uploadVoice(input.files[0]);
    row.querySelector('.opt-voice-preview').src = row._voice.url;
    info.style.display = '';
    toast('Voice ready — save the menu');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#menuOptions').addEventListener('click', (e) => {
  const btn = e.target.closest('.remove-opt-voice');
  if (!btn) return;
  const row = btn.closest('.option-row');
  row._voice = null;
  row.querySelector('.opt-voice-file').value = '';
  row.querySelector('.opt-voice-info').style.display = 'none';
});

/* ---------------- devices ---------------- */
function renderDevices() {
  const devices = status.devices || [];
  const list = $('#devicesList');
  list.innerHTML = devices
    .map(
      (d) => `<div class="device-card">
        <div class="device-avatar">${esc((d.name || 'D').slice(0, 1).toUpperCase())}</div>
        <div class="device-info">
          <div class="device-name">${esc(d.name)}</div>
          <div class="device-num">
            <span class="state-dot ${d.connected ? 'on' : ''}"></span>
            ${d.connected ? '+' + esc(d.botNumber) + (d.pushname ? ' · ' + esc(d.pushname) : '') : d.starting ? 'Starting…' : 'Not connected'}
          </div>
        </div>
        <div class="device-actions">
          ${!d.connected && d.qr ? `<button class="btn sm" data-qr="${esc(d.id)}">Show QR</button>` : ''}
          <button class="btn ghost sm" data-reconnect="${esc(d.id)}">Reconnect</button>
          <button class="btn danger sm" data-remove="${esc(d.id)}">Remove</button>
        </div>
      </div>`
    )
    .join('');
  $('#devicesEmpty').style.display = devices.length ? 'none' : 'block';
}

function openQr(deviceId) {
  const d = (status.devices || []).find((x) => x.id === deviceId);
  if (!d || !d.qr) return toast('QR not ready yet — wait a moment', 'error');
  qrDeviceId = deviceId;
  $('#qrModalTitle').textContent = 'Scan for ' + d.name;
  $('#qrModalImg').src = d.qr;
  $('#qrModal').classList.add('show');
}

$('#qrModalClose').addEventListener('click', () => {
  $('#qrModal').classList.remove('show');
  qrDeviceId = null;
});

$('#qrModal').addEventListener('click', (e) => {
  if (e.target.id === 'qrModal') {
    $('#qrModal').classList.remove('show');
    qrDeviceId = null;
  }
});

const helpModal = $('#helpModal');
const helpFab = $('#helpFab');
if (helpFab && helpModal) {
  helpFab.addEventListener('click', () => helpModal.classList.add('show'));
  $('#helpModalClose').addEventListener('click', () => helpModal.classList.remove('show'));
  helpModal.addEventListener('click', (e) => {
    if (e.target === helpModal) helpModal.classList.remove('show');
  });
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (helpModal) helpModal.classList.remove('show');
  $('#qrModal').classList.remove('show');
  qrDeviceId = null;
});

/* ---------------- click delegation ---------------- */
document.addEventListener('click', async (e) => {
  const qr = e.target.closest('[data-qr]');
  const re = e.target.closest('[data-reconnect]');
  const rm = e.target.closest('[data-remove]');
  const mt = e.target.closest('[data-menu-toggle]');
  const md = e.target.closest('[data-menu-del]');
  const me = e.target.closest('[data-menu-edit]');
  const rt = e.target.closest('[data-toggle]');
  const rd = e.target.closest('[data-del]');
  const er = e.target.closest('[data-edit-rule]');
  const ro = e.target.closest('.remove-opt');

  try {
    if (qr) openQr(qr.dataset.qr);

    if (re) {
      await api('/api/devices/' + re.dataset.reconnect + '/reconnect', { method: 'POST' });
      toast('Reconnecting…');
    }

    if (rm) {
      if (!confirm('Remove this device and its WhatsApp session?')) return;
      await api('/api/devices/' + rm.dataset.remove, { method: 'DELETE' });
      toast('Device removed');
    }

    if (mt) {
      const m = menus.find((x) => x.id === mt.dataset.menuToggle);
      if (m) {
        await api('/api/menus/' + m.id, {
          method: 'PUT',
          body: JSON.stringify({ enabled: !m.enabled })
        });
        await loadMenus();
      }
    }

    if (md) {
      await api('/api/menus/' + md.dataset.menuDel, { method: 'DELETE' });
      if (editingMenuId === md.dataset.menuDel) resetMenuForm();
      await loadMenus();
      toast('Menu deleted');
    }

    if (me) startEditMenu(me.dataset.menuEdit);

    if (er) startEditRule(er.dataset.editRule);

    if (rt) {
      const r = rules.find((x) => x.id === rt.dataset.toggle);
      if (r) {
        await api('/api/rules/' + r.id, {
          method: 'PUT',
          body: JSON.stringify({ enabled: !r.enabled })
        });
        await loadRules();
      }
    }

    if (rd) {
      await api('/api/rules/' + rd.dataset.del, { method: 'DELETE' });
      await loadRules();
      toast('Deleted');
    }

    if (ro) ro.closest('.option-row').remove();
  } catch (err) {
    toast(err.message, 'error');
  }
});

/* ---------------- forms ---------------- */
$('#aiToggle').addEventListener('change', async (e) => {
  try {
    await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ enabled: e.target.checked })
    });
    toast(e.target.checked ? 'AI replies enabled' : 'AI replies disabled');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#textRuleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const payload = {
    keyword: fd.get('keyword'),
    matchType: fd.get('matchType'),
    replyType: 'text',
    content: fd.get('content'),
    voice: ruleVoice
  };
  try {
    if (editingRuleId) {
      await api('/api/rules/' + editingRuleId, { method: 'PUT', body: JSON.stringify(payload) });
      toast('Auto-reply updated');
    } else {
      await api('/api/rules', { method: 'POST', body: JSON.stringify(payload) });
      toast('Auto-reply added');
    }
    resetTextRuleForm();
    await loadRules();
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#mediaRuleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  let content = (fd.get('content') || '').trim();
  const file = $('#mediaFile').files[0];

  try {
    if (file) {
      const up = new FormData();
      up.append('file', file);
      const res = await fetch('/api/upload', { method: 'POST', body: up });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      content = data.url;
    }
    if (!content && !editingRuleId) return toast('Add a URL or upload a file', 'error');

    const payload = {
      keyword: fd.get('keyword'),
      matchType: fd.get('matchType'),
      replyType: fd.get('replyType'),
      caption: fd.get('caption') || ''
    };
    if (content) payload.content = content;

    if (editingRuleId) {
      await api('/api/rules/' + editingRuleId, { method: 'PUT', body: JSON.stringify(payload) });
      toast('Trigger updated');
    } else {
      await api('/api/rules', { method: 'POST', body: JSON.stringify(payload) });
      toast('Media trigger added');
    }
    resetMediaRuleForm();
    await loadRules();
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#menuForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const options = await gatherOptions();
  if (!options.length) return toast('Add at least one option', 'error');

  const payload = {
    keyword: fd.get('keyword'),
    matchType: fd.get('matchType'),
    title: fd.get('title'),
    footer: fd.get('footer'),
    options
  };

  try {
    if (editingMenuId) {
      await api('/api/menus/' + editingMenuId, { method: 'PUT', body: JSON.stringify(payload) });
      toast('Menu updated');
    } else {
      await api('/api/menus', { method: 'POST', body: JSON.stringify(payload) });
      toast('Menu saved');
    }
    resetMenuForm();
    await loadMenus();
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#deviceForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = new FormData(e.target).get('name');
  try {
    const d = await api('/api/devices', { method: 'POST', body: JSON.stringify({ name }) });
    e.target.reset();
    toast('Device added — QR will appear shortly');
    pendingQrId = d && d.id ? d.id : null;
    // refresh device list quickly
    const devices = await api('/api/devices');
    status = { ...status, devices };
    renderDevices();
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const scheduleEnabled = $('#setScheduleEnabled').checked;
  const scheduleStart = $('#setScheduleStart').value || '09:00';
  const scheduleEnd = $('#setScheduleEnd').value || '23:00';
  const scheduleDays = $$('#scheduleDays input:checked').map((el) => Number(el.value));

  if (scheduleStart === scheduleEnd) {
    toast('Start and end time cannot be the same', 'error');
    return;
  }
  if (scheduleEnabled && scheduleDays.length === 0) {
    toast('Choose at least one active day', 'error');
    return;
  }

  const patch = {
    ownerName: $('#setOwnerName').value.trim(),
    adminNumber: $('#setAdminNumber').value.trim(),
    replyDelayMinSec: Number($('#setDelayMin').value) || 0,
    replyDelayMaxSec: Number($('#setDelayMax').value) || 0,
    maxReplyLength: Number($('#setMaxLen').value) || 500,
    enableGroups: $('#setGroups').checked,
    welcomeEnabled: $('#setWelcome').checked,
    welcomeMessage: $('#setWelcomeMsg').value,
    systemPrompt: $('#setPrompt').value,
    blocklist: $('#setBlocklist').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    scheduleEnabled,
    scheduleStart,
    scheduleEnd,
    scheduleDays: scheduleDays.length ? scheduleDays : [0, 1, 2, 3, 4, 5, 6],
    skipWords: $('#setSkipWords').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    voiceEnabled: $('#setVoiceEnabled') ? $('#setVoiceEnabled').checked : false,
    voiceName: $('#setVoiceName') ? $('#setVoiceName').value : 'bn-BD-NabanitaNeural',
    voiceSendText: $('#setVoiceSendText') ? $('#setVoiceSendText').value === '1' : true,
    fixedOnly: $('#setFixedOnly') ? $('#setFixedOnly').checked : false
  };
  try {
    await api('/api/config', { method: 'PUT', body: JSON.stringify(patch) });
    await loadConfig();
    applyStatus(await api('/api/status'));
    toast('Settings saved');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#clearContactsBtn').addEventListener('click', async () => {
  if (!window.confirm('Clear all contacts? The welcome note will be sent again on their next message.')) return;
  try {
    await api('/api/clear-contacts', { method: 'POST' });
    toast('Contacts cleared — welcome note will send again ✅');
  } catch (err) {
    toast(err.message, 'error');
  }
});

async function loadApiStatus() {
  try {
    const d = await api('/api/api-status');
    const el = (id) => document.getElementById(id);
    if (el('apiGroqCount')) el('apiGroqCount').textContent = String(d.groqRequests ?? 0);
    if (el('apiGeminiCount')) el('apiGeminiCount').textContent = String(d.geminiRequests ?? 0);
    if (el('apiRepliesCount')) el('apiRepliesCount').textContent = String(d.repliesSent ?? 0);
    if (el('apiProviderStatus')) {
      el('apiProviderStatus').textContent =
        `Groq keys: ${d.groqKeys} · Gemini keys: ${d.geminiKeys} · Active: ${d.activeProvider}`;
    }
  } catch (e) {}
}

if ($('#refreshApiStatusBtn')) {
  $('#refreshApiStatusBtn').addEventListener('click', loadApiStatus);
  loadApiStatus();
}

if ($('#saveApiKeysBtn')) {
  $('#saveApiKeysBtn').addEventListener('click', async () => {
    try {
      const body = {
        groqKeys: $('#apiGroqKeys').value,
        geminiKeys: $('#apiGeminiKeys').value,
        elevenLabsKey: $('#apiElevenLabsKey').value
      };
      const r = await api('/api/api-keys', { method: 'POST', body: JSON.stringify(body) });
      toast(r.message || 'API keys saved');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  // pre-fill from file (without revealing full keys is fine here — local dashboard)
  (async () => {
    try {
      const k = await api('/api/api-keys');
      if ($('#apiGroqKeys')) $('#apiGroqKeys').value = k.groqKeys || '';
      if ($('#apiGeminiKeys')) $('#apiGeminiKeys').value = k.geminiKeys || '';
      if ($('#apiElevenLabsKey')) $('#apiElevenLabsKey').value = k.elevenLabsKey || '';
    } catch (e) {}
  })();
}

/* ---------------- init ---------------- */
async function init() {
  const page = (location.hash || '#dashboard').slice(1);
  showPage(PAGE_META[page] ? page : 'dashboard');

  try {
    const auth = await api('/api/auth');
    const chip = $('#accountChip');
    if (chip && auth.account && auth.account.email) {
      chip.textContent = '✓ ' + auth.account.email;
      chip.style.display = '';
    }
    await loadVoices();
    await loadConfig();
    await loadRules();
    await loadMenus();
    addOptionRow();
    addOptionRow();
    addOptionRow();
    applyStatus(await api('/api/status'));
  } catch (e) {
    toast('Could not load data: ' + e.message, 'error');
  }
  loadLogs();
}

init();

// Refresh the "Starting WhatsApp… Xs" counter once per second.
setInterval(() => {
  const list = status && status.devices;
  if (Array.isArray(list) && list.some((d) => d.starting)) applyStatus(status);
}, 1000);

// Keep the schedule countdown/status live even when no messages arrive.
// Poll a bit faster right after load so a freshly started device's QR
// shows up promptly (WhatsApp needs a few seconds to generate it).
let _fastPoll = 0;
const _fastTimer = setInterval(async () => {
  try { applyStatus(await api('/api/status')); } catch (e) {}
  if (++_fastPoll >= 15) clearInterval(_fastTimer);
}, 2000);
setInterval(async () => {
  try {
    applyStatus(await api('/api/status'));
  } catch (e) {
    /* server may be restarting */
  }
}, 30000);
