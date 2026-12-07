const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { ROOT_DATA_DIR, normalizeOptions } = require('../store');
const { VOICES, synthesize } = require('../voice');

function cleanOptions(options) {
  return normalizeOptions(options);
}

function startWeb({ store, state, events, getStatus, port, manager, ai }) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  /* ---------------- dashboard login ---------------- */
  const DASHBOARD_USER = (process.env.DASHBOARD_USER || 'TAIF').trim() || 'TAIF';
  const DASHBOARD_PASSWORD = (process.env.DASHBOARD_PASSWORD || 'DEVTAIF').trim() || 'DEVTAIF';
  const AUTH_COOKIE = 'wa_session';
  const SESSION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

  const authKey = crypto
    .createHash('sha256')
    .update(`wa-ai-studio:${DASHBOARD_USER}:${DASHBOARD_PASSWORD}`)
    .digest();

  function signToken(payload) {
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const mac = crypto.createHmac('sha256', authKey).update(encoded).digest('hex');
    return `${encoded}.${mac}`;
  }

  function verifyToken(token) {
    if (typeof token !== 'string') return null;
    const dot = token.lastIndexOf('.');
    if (dot < 1) return null;
    const encoded = token.slice(0, dot);
    const mac = Buffer.from(token.slice(dot + 1), 'hex');
    const expected = Buffer.from(
      crypto.createHmac('sha256', authKey).update(encoded).digest('hex'),
      'hex'
    );
    if (mac.length !== expected.length || !crypto.timingSafeEqual(mac, expected)) return null;
    try {
      const data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!data.exp || data.exp <= Date.now()) return null;
      return data;
    } catch (e) {
      return null;
    }
  }

  const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const GOOGLE_CLIENT_SECRET = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const GOOGLE_CONFIGURED = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);

  function checkPassword(user, password) {
    const a = crypto.createHash('sha256').update(String(user == null ? '' : user)).digest();
    const b = crypto.createHash('sha256').update(DASHBOARD_USER).digest();
    const c = crypto.createHash('sha256').update(String(password == null ? '' : password)).digest();
    const d = crypto.createHash('sha256').update(DASHBOARD_PASSWORD).digest();
    return crypto.timingSafeEqual(a, b) && crypto.timingSafeEqual(c, d);
  }

  function getCookie(req, name) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      if (part.slice(0, idx).trim() === name) {
        try {
          return decodeURIComponent(part.slice(idx + 1).trim());
        } catch (e) {
          return null;
        }
      }
    }
    return null;
  }

  // Basic brute-force brake: max 8 attempts per IP per 5 minutes.
  const loginFails = new Map(); // ip -> { count, resetAt }
  function failRecord(ip) {
    const now = Date.now();
    for (const [k, v] of loginFails) if (v.resetAt < now) loginFails.delete(k);
    let rec = loginFails.get(ip);
    if (!rec) {
      rec = { count: 0, resetAt: now + 5 * 60 * 1000 };
      loginFails.set(ip, rec);
    }
    return rec;
  }

  app.post('/api/login', (req, res) => {
    const ip = req.socket.remoteAddress || '?';
    const rec = failRecord(ip);
    if (rec.count >= 8) {
      return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    }
    const { user, password } = req.body || {};
    if (!checkPassword(user, password)) {
      rec.count += 1;
      // Small delay so password guessing is slow.
      setTimeout(() => res.status(401).json({ error: 'Wrong username or password' }), 600);
      return;
    }
    loginFails.delete(ip);
    const token = signToken({ exp: Date.now() + SESSION_MS, accountKey: '', email: '', google: false });
    res.setHeader(
      'Set-Cookie',
      `${AUTH_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(
        SESSION_MS / 1000
      )}`
    );
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${AUTH_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });

  app.get('/api/auth', (req, res) => {
    const session = verifyToken(getCookie(req, AUTH_COOKIE)) || {};
    res.json({
      authed: !!session.exp,
      user: DASHBOARD_USER,
      googleConfigured: GOOGLE_CONFIGURED,
      account: session.email ? { email: session.email || '' } : null,
      needsGoogle: false
    });
  });

  /* ---------------- Google sign-in (single shared store) ---------------- */
  function redirectUriFor(req) {
    const host = (req.headers.host || '').toLowerCase();
    if (host.startsWith('127.0.0.1:3999') || host.startsWith('localhost:3999')) {
      return process.env.GOOGLE_REDIRECT_URI_2 || process.env.GOOGLE_REDIRECT_URI;
    }
    return process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/api/auth/google/callback';
  }

  app.get('/api/auth/google', (req, res) => {
    if (!GOOGLE_CONFIGURED) return res.status(501).json({ error: 'Google login is not configured' });
    const state = crypto.randomBytes(18).toString('base64url');
    res.setHeader('Set-Cookie', `wa_oauth_state=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`);
    const params = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: redirectUriFor(req),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
      access_type: 'online'
    });
    res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
  });

  app.get('/api/auth/google/callback', async (req, res) => {
    const fail = (msg) => res.status(401).send(`<h3>Google sign-in failed: ${msg}</h3><a href="/login">Try again</a>`);
    try {
      const { code, state } = req.query;
      if (!code || !state) return fail('missing code or state');
      if (state !== getCookie(req, 'wa_oauth_state')) return fail('invalid state');

      const body = new URLSearchParams({
        code: String(code),
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUriFor(req),
        grant_type: 'authorization_code'
      });
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      });
      const tokens = await tokenRes.json();
      if (!tokens.access_token) return fail(tokens.error_description || tokens.error || 'token exchange failed');

      const infoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: 'Bearer ' + tokens.access_token }
      });
      const info = await infoRes.json();
      const email = String(info.email || '').trim().toLowerCase();
      if (!email) return fail('no email returned');

      // One shared data folder, so the WhatsApp session/QR is already running
      // from boot. Login only needs to remember who signed in.
      try {
        if (manager && manager.ensureDevice) {
          const dev = manager.ensureDevice();
          console.log('[auth] device ready', dev && dev.id, 'for', email);
        }
      } catch (e) {
        console.error('[auth] ensureDevice failed:', e && e.message);
      }

      const token = signToken({
        exp: Date.now() + SESSION_MS,
        accountKey: '',
        email,
        name: info.name || '',
        google: true
      });
      res.setHeader('Set-Cookie', [
        `${AUTH_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_MS / 1000)}`,
        'wa_oauth_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'
      ]);
      res.redirect('/');
    } catch (e) {
      fail(e.message || 'unexpected error');
    }
  });

  app.get('/login', (req, res) => {
    res.sendFile(path.join(__dirname, '..', '..', 'public', 'login.html'));
  });

  const publicPaths = new Set([
    '/login',
    '/api/login',
    '/api/logout',
    '/api/auth',
    '/api/auth/google',
    '/api/auth/google/callback'
  ]);
  app.use((req, res, next) => {
    if (publicPaths.has(req.path) || req.path.startsWith('/uploads/')) return next();
    const session = verifyToken(getCookie(req, AUTH_COOKIE));
    if (!session || !session.exp) {
      if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not logged in' });
      return res.redirect('/login');
    }
    next();
  });

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        const dir = store.uploadsDir;
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
      },
      filename: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        cb(null, crypto.randomUUID() + ext);
      }
    }),
    limits: { fileSize: 25 * 1024 * 1024 }
  });

  const logs = [];
  events.on('log', (entry) => {
    logs.push(entry);
    if (logs.length > 300) logs.shift();
  });

  /* ---------------- status ---------------- */
  app.get('/api/status', (req, res) => {
    res.json(getStatus());
  });

  // Forget every contact so the welcome note fires again on their next message.
  app.post('/api/clear-contacts', (req, res) => {
    try {
      if (store && typeof store.clearSeen === 'function') store.clearSeen();
      if (manager && manager.handle && typeof manager.handle.clearWelcoming === 'function') {
        manager.handle.clearWelcoming();
      }
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message || 'Could not clear contacts' });
    }
  });

  app.get('/api/api-keys', (req, res) => {
    try {
      const file = path.join(ROOT_DATA_DIR, 'api-keys.json');
      let data = {};
      try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
      // Show the original .env keys when nothing was overwritten from the UI.
      const groq = Array.isArray(data.groqKeys) && data.groqKeys.length
        ? data.groqKeys
        : [process.env.GROQ_API_KEY, process.env.GROQ_API_KEY_2, process.env.GROQ_API_KEY_3].filter(Boolean);
      const gemini = Array.isArray(data.geminiKeys) && data.geminiKeys.length
        ? data.geminiKeys
        : [process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEY_2].filter(Boolean);
      res.json({
        groqKeys: groq.join('\n'),
        geminiKeys: gemini.join('\n'),
        elevenLabsKey: data.elevenLabsKey || process.env.ELEVENLABS_API_KEY || ''
      });
    } catch (e) {
      res.status(500).json({ error: e.message || 'Could not read API keys' });
    }
  });

  app.post('/api/api-keys', (req, res) => {
    try {
      const file = path.join(ROOT_DATA_DIR, 'api-keys.json');
      let current = {};
      try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
      const groqIn = String(req.body.groqKeys || '').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
      const geminiIn = String(req.body.geminiKeys || '').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
      const elevenIn = String(req.body.elevenLabsKey || '').trim();
      // Blank field = keep the existing (.env or saved) key untouched.
      const groqKeys = groqIn.length ? groqIn : (current.groqKeys || []);
      const geminiKeys = geminiIn.length ? geminiIn : (current.geminiKeys || []);
      const elevenLabsKey = elevenIn || current.elevenLabsKey || '';
      fs.writeFileSync(file, JSON.stringify({ groqKeys, geminiKeys, elevenLabsKey }, null, 2));
      res.json({ ok: true, message: 'Keys saved. Restart the bot to apply.' });
    } catch (e) {
      res.status(500).json({ error: e.message || 'Could not save API keys' });
    }
  });

  app.get('/api/api-status', (req, res) => {
    try {
      const usage = (ai && ai.usage) || { groq: 0, gemini: 0, startedAt: Date.now() };
      res.json({
        groqKeys: ai && ai.groqKeys ? ai.groqKeys.length : 0,
        geminiKeys: ai && ai.geminiKeys ? ai.geminiKeys.length : 0,
        activeProvider: ai && ai.lastProvider ? ai.lastProvider : 'auto',
        groqRequests: usage.groq || 0,
        geminiRequests: usage.gemini || 0,
        repliesSent: (state && state.stats && state.stats.replies) || 0,
        startedAt: usage.startedAt || Date.now()
      });
    } catch (e) {
      res.status(500).json({ error: e.message || 'Could not read API status' });
    }
  });

  /* ---------------- config ---------------- */
  app.get('/api/config', (req, res) => {
    store.reloadConfig();
    res.json(store.getConfig());
  });

  app.put('/api/config', (req, res) => {
    const allowed = [
      'enabled',
      'enableGroups',
      'replyDelayMinSec',
      'replyDelayMaxSec',
      'maxReplyLength',
      'blocklist',
      'adminNumber',
      'ownerName',
      'welcomeEnabled',
      'welcomeMessage',
      'systemPrompt',
      'scheduleEnabled',
      'scheduleStart',
      'scheduleEnd',
      'scheduleDays',
      'skipWords',
      'voiceEnabled',
      'voiceName',
      'voiceSendText',
      'fixedOnly'
    ];
    const patch = {};
    for (const k of allowed) if (k in req.body) patch[k] = req.body[k];

    if ('replyDelayMinSec' in patch)
      patch.replyDelayMinSec = Math.max(0, Number(patch.replyDelayMinSec) || 0);
    if ('replyDelayMaxSec' in patch)
      patch.replyDelayMaxSec = Math.max(0, Number(patch.replyDelayMaxSec) || 0);
    if ('maxReplyLength' in patch)
      patch.maxReplyLength = Math.max(50, Number(patch.maxReplyLength) || 500);
    if ('blocklist' in patch && !Array.isArray(patch.blocklist)) {
      patch.blocklist = String(patch.blocklist)
        .split(/\r?\n|,/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    if ('scheduleEnabled' in patch) patch.scheduleEnabled = patch.scheduleEnabled === true;
    if ('voiceEnabled' in patch) patch.voiceEnabled = patch.voiceEnabled === true;
    if ('voiceSendText' in patch) patch.voiceSendText = patch.voiceSendText !== false;
    if ('voiceName' in patch) patch.voiceName = String(patch.voiceName || '').trim();

    for (const key of ['scheduleStart', 'scheduleEnd']) {
      if (!(key in patch)) continue;
      const raw = String(patch[key] || '').trim();
      const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
        return res.status(400).json({ error: 'Time must be a valid HH:MM value' });
      }
      patch[key] = `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`;
    }

    if ('scheduleDays' in patch) {
      if (!Array.isArray(patch.scheduleDays)) {
        return res.status(400).json({ error: 'Active days must be an array' });
      }
      const days = [
        ...new Set(
          patch.scheduleDays
            .map(Number)
            .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        )
      ].sort((a, b) => a - b);
      if (!days.length) {
        return res.status(400).json({ error: 'Choose at least one active day' });
      }
      patch.scheduleDays = days;
    }

    if ('skipWords' in patch) {
      const raw = Array.isArray(patch.skipWords)
        ? patch.skipWords
        : String(patch.skipWords || '').split(/\r?\n/);
      const seen = new Set();
      patch.skipWords = raw
        .map((s) => String(s).trim().slice(0, 100))
        .filter(Boolean)
        .filter((word) => {
          const key = word.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, 100);
    }

    const scheduleWillBeEnabled =
      'scheduleEnabled' in patch ? patch.scheduleEnabled === true : store.config.scheduleEnabled === true;
    const resultingStart = patch.scheduleStart || store.config.scheduleStart || '09:00';
    const resultingEnd = patch.scheduleEnd || store.config.scheduleEnd || '23:00';
    if (scheduleWillBeEnabled && resultingStart === resultingEnd) {
      return res.status(400).json({ error: 'Start and end time cannot be the same' });
    }

    const cfg = store.updateConfig(patch);
    events.emit('status');
    res.json(cfg);
  });

  /* ---------------- voices ---------------- */
  app.get('/api/voices', (req, res) => {
    res.json(
      Object.entries(VOICES).map(([id, info]) => ({ id, label: info.label, lang: info.lang }))
    );
  });

  app.post('/api/voices/test', async (req, res) => {
    const text = String((req.body && req.body.text) || '').trim() || 'হ্যালো! আমি আপনার সহকারী।';
    const voice = (req.body && req.body.voice) || store.config.voiceName;
    try {
      const { buffer, mimetype } = await synthesize(text.slice(0, 300), voice);
      res.json({ audio: `data:${mimetype};base64,${buffer.toString('base64')}` });
    } catch (e) {
      res.status(500).json({ error: e.message || 'Voice test failed' });
    }
  });

  /* ---------------- rules ---------------- */
  app.get('/api/rules', (req, res) => {
    store.reloadRules();
    res.json(store.getRules());
  });

  app.post('/api/rules', (req, res) => {
    const hasVoice = !!(req.body.voice && req.body.voice.url);
    if (!req.body.keyword || (!req.body.content && !hasVoice)) {
      return res.status(400).json({ error: 'keyword and reply text or voice are required' });
    }
    res.json(store.addRule(req.body));
  });

  app.put('/api/rules/:id', (req, res) => {
    const rule = store.updateRule(req.params.id, req.body);
    if (!rule) return res.status(404).json({ error: 'not found' });
    res.json(rule);
  });

  app.delete('/api/rules/:id', (req, res) => {
    res.json({ ok: store.deleteRule(req.params.id) });
  });

  /* ---------------- menus ---------------- */
  app.get('/api/menus', (req, res) => {
    store.reloadMenus();
    res.json(store.getMenus());
  });

  app.post('/api/menus', (req, res) => {
    const keyword = (req.body.keyword || '').trim();
    const options = cleanOptions(req.body.options);
    if (!keyword) return res.status(400).json({ error: 'keyword is required' });
    if (!options.length)
      return res.status(400).json({ error: 'add at least one option with a label' });
    res.json(store.addMenu({ ...req.body, keyword, options }));
  });

  app.put('/api/menus/:id', (req, res) => {
    const patch = { ...req.body };
    if (patch.options) patch.options = cleanOptions(patch.options);
    if (patch.keyword !== undefined && !String(patch.keyword).trim()) {
      return res.status(400).json({ error: 'keyword is required' });
    }
    const menu = store.updateMenu(req.params.id, patch);
    if (!menu) return res.status(404).json({ error: 'not found' });
    res.json(menu);
  });

  app.delete('/api/menus/:id', (req, res) => {
    res.json({ ok: store.deleteMenu(req.params.id) });
  });

  /* ---------------- devices ---------------- */
  app.get('/api/devices', (req, res) => res.json(manager.getDevices()));

  app.post('/api/devices', (req, res) => {
    const name = (req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'device name is required' });
    res.json(manager.addDevice(name));
  });

  app.delete('/api/devices/:id', async (req, res) => {
    try {
      res.json({ ok: await manager.removeDevice(req.params.id) });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/devices/:id/reconnect', async (req, res) => {
    try {
      res.json({ ok: await manager.reconnect(req.params.id) });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  /* ---------------- uploads ---------------- */
  const AUDIO_MIME = {
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.webm': 'audio/webm',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.wav': 'audio/wav',
    '.flac': 'audio/flac'
  };

  app.post('/api/upload', upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'no file' });
    const ext = path.extname(req.file.originalname || req.file.filename || '').toLowerCase();
    const mimetype = AUDIO_MIME[ext] || req.file.mimetype || '';
    res.json({
      url: '/uploads/' + req.file.filename,
      name: req.file.originalname,
      mimetype
    });
  });

  /* ---------------- logs ---------------- */
  app.get('/api/logs', (req, res) => {
    const session = verifyToken(getCookie(req, AUTH_COOKIE)) || {};
    const key = session.accountKey || '';
    const mine = logs.filter((l) => !l.accountKey || l.accountKey === key);
    res.json(mine.slice(-120).reverse());
  });

  /* ---------------- SSE ---------------- */
  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    if (res.flushHeaders) res.flushHeaders();

    // Per-Gmail isolation: this stream belongs to one account only.
    const session = verifyToken(getCookie(req, AUTH_COOKIE)) || {};
    const accountKey = session.accountKey || '';

    const send = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const scopedStatus = () => getStatus();

    send('status', scopedStatus());

    const onStatus = () => send('status', scopedStatus());
    const onQr = (d) => {
      if (!d || !d.accountKey || d.accountKey === accountKey) send('qr', d);
    };
    const onLog = (d) => {
      if (!d || !d.accountKey || d.accountKey === accountKey) send('log', d);
    };
    events.on('status', onStatus);
    events.on('qr', onQr);
    events.on('log', onLog);

    const ping = setInterval(() => res.write(': ping\n\n'), 25000);

    req.on('close', () => {
      clearInterval(ping);
      events.off('status', onStatus);
      events.off('qr', onQr);
      events.off('log', onLog);
    });
  });

  /* ---------------- static ---------------- */
  app.use('/uploads', (req, res, next) => express.static(store.uploadsDir)(req, res, next));
  app.use(express.static(path.join(__dirname, '..', '..', 'public')));

  app.use((req, res) => {
    res.sendFile(path.join(__dirname, '..', '..', 'public', 'index.html'));
  });

  function listen(p, attempt = 0) {
    const server = app.listen(p, () => {
      console.log(`🌐 Dashboard ready: http://localhost:${p}`);
      if (process.env.AUTO_OPEN !== '0') {
        try {
          const { exec } = require('child_process');
          if (process.platform === 'win32') exec(`start "" "http://localhost:${p}"`);
        } catch (e) {
          /* ignore */
        }
      }
    });
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && attempt < 10) {
        console.log(`Port ${p} busy, trying ${p + 1}…`);
        listen(p + 1, attempt + 1);
      } else {
        console.error('Web server error:', err.message);
      }
    });
    return server;
  }

  return listen(port || 3000);
}

module.exports = { startWeb };
