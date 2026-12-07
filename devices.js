const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROOT_DATA_DIR } = require('./store');
const { clientOptions } = require('./wweb');

// One global registry; every device remembers which Google account owns it.
const ALL_DEVICES_FILE = path.join(ROOT_DATA_DIR, 'devices-all.json');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// Chrome fails to load WhatsApp Web from a deeply nested user-data-dir,
// so every account uses the same flat root and only the session name differs.
function authDataPath(accountKey) {
  return path.join(__dirname, '..', '.wwebjs_auth');
}

function authClientId(device) {
  // Keep it short: very long Chrome user-data-dir names break WhatsApp Web.
  const owner = device && device.accountKey ? String(device.accountKey).slice(0, 6) + '-' : '';
  const id = device && device.defaultSession ? 'default' : String((device && device.id) || 'x').slice(0, 8);
  return owner + id;
}
const { createHandler } = require('./handler');
const { parseCommand } = require('./commands');

const BROWSER_PATHS = [
  path.join(__dirname, '..', 'browser', 'chrome.exe'),
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
];

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

class DeviceManager {
  constructor({ store, ai, events, state }) {
    this.store = store;
    this.ai = ai;
    this.events = events;
    this.state = state;
    this.clients = new Map();
    this.devices = [];
    this.executablePath = BROWSER_PATHS.find((p) => fs.existsSync(p));

    this.log = (level, message, device) => {
      const entry = {
        level,
        message,
        deviceId: device ? device.id : '',
        deviceName: device ? device.name : '',
        accountKey: device ? (device.accountKey || '') : '',
        time: Date.now()
      };
      this.events.emit('log', entry);
      console.log(`[${level}] ${message}`);
    };

    this.handle = createHandler({
      store,
      ai,
      events,
      state,
      log: this.log
    });

    this._load();
  }

  _load() {
    let devices = [];
    try {
      devices = JSON.parse(fs.readFileSync(ALL_DEVICES_FILE, 'utf8'));
    } catch (e) {
      // Migrate the old single-account device list.
      try {
        devices = JSON.parse(fs.readFileSync(this.store.devicesFile, 'utf8'));
      } catch (e2) {
        devices = [];
      }
    }
    if (!Array.isArray(devices)) devices = [];
    // Single shared store: every device belongs to the install, not a Gmail.
    devices = devices.map((d) => ({ ...d, accountKey: '' }));
    if (devices.length === 0) {
      devices = [
        { id: 'default', name: 'Main Device', defaultSession: true, accountKey: '', createdAt: Date.now() }
      ];
    }
    this.devices = devices;
    this._save();
    this._syncState();
  }

  _save(devices = this.devices) {
    try {
      ensureDir(ROOT_DATA_DIR);
      fs.writeFileSync(ALL_DEVICES_FILE, JSON.stringify(devices, null, 2));
    } catch (e) {
      /* ignore */
    }
  }

  /** Devices visible in the dashboard for the currently logged-in Gmail. */
  visibleDevices() {
    return this.devices.filter((d) => (d.accountKey || '') === (this.store.accountKey || ''));
  }

  _syncState() {
    this.state.devices = this.visibleDevices().map((d) => this.getDeviceStatus(d.id));
    this.events.emit('status');
  }

  getDeviceStatus(id) {
    const d = this.devices.find((x) => x.id === id);
    if (!d) return null;
    const r = this.clients.get(id);
    return {
      id: d.id,
      name: d.name,
      defaultSession: !!d.defaultSession,
      // Trust the live client first: if it has a wid it is truly connected,
      // even if the 'ready' flag was lost after a reconnect.
      connected: r
        ? !!(r.connected || (r.client && r.client.info && r.client.info.wid))
        : false,
      botNumber: r ? r.botNumber : '',
      pushname: r ? r.pushname : '',
      qr: r ? r.qr : null,
      starting: r ? r.starting : false,
      startedAt: r ? r.startedAt : null,
      lastError: r ? r.lastError : ''
    };
  }

  getDevices() {
    return this.visibleDevices().map((d) => this.getDeviceStatus(d.id));
  }

  addDevice(name) {
    const device = {
      id: crypto.randomUUID(),
      name: (name || 'WhatsApp Device').trim(),
      defaultSession: false,
      accountKey: this.store.accountKey || '',
      createdAt: Date.now()
    };
    this.devices.push(device);
    this._save();
    this.start(device.id);
    this._syncState();
    return this.getDeviceStatus(device.id);
  }

  _forceKillBrowser(client) {
    try {
      const browser = client && client.pupBrowser;
      const proc = browser && typeof browser.process === 'function' ? browser.process() : null;
      if (proc && proc.exitCode === null) proc.kill();
    } catch (e) {
      /* ignore */
    }
  }

  async removeDevice(id) {
    const device = this.devices.find((d) => d.id === id);
    if (!device) return false;

    const r = this.clients.get(id);
    if (r) {
      r.reconnecting = true;
      if (r.client) {
        try {
          await withTimeout(r.client.destroy(), 8000);
        } catch (e) {
          this._forceKillBrowser(r.client);
        }
      }
    }
    this.clients.delete(id);
    this.devices = this.devices.filter((d) => d.id !== id);
    this._save();

    try {
      const dir = path.join(
        authDataPath(device.accountKey || ''),
        'session-' + authClientId(device)
      );
      // Windows keeps the Chrome profile locked for a moment after destroy().
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (e) {
      this.log('warn', `Could not delete session folder for "${device.name}": ${e.message}`);
    }

    this._syncState();
    this.log('warn', `Removed device "${device.name}"`);
    return true;
  }

  async reconnect(id) {
    const device = this.devices.find((d) => d.id === id);
    if (!device) return false;
    const current = this.clients.get(id);
    if (current && current.reconnecting) return false;
    if (current) current.reconnecting = true;

    this.log('info', `Reconnecting "${device.name}"…`, device);

    if (current && current.client) {
      try {
        // A dead browser can never finish destroy(); never hang the watchdog.
        await withTimeout(current.client.destroy(), 8000);
      } catch (e) {
        this._forceKillBrowser(current.client);
      }
    }
    this.clients.delete(id);
    // Give Puppeteer a moment to fully release the old browser profile.
    setTimeout(() => this.start(id), 1500);
    return true;
  }

  start(id) {
    this.startWithRetry(id, 0);
  }

  async startWithRetry(id, attempt) {
    const MAX_RETRIES = 5;
    const device = this.devices.find((d) => d.id === id);
    if (!device) return;
    if (this.clients.has(id)) return;

    // A half-initialised profile from a failed start blocks the QR forever.
    // Only wipe on genuine profile errors, not timeout or network issues.
    if (/waiting failed|socket/i.test(String(device.lastError || ''))) {
      try {
        fs.rmSync(
          path.join(authDataPath(device.accountKey || ''), 'session-' + authClientId(device)),
          { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }
        );
      } catch (e) {
        /* ignore */
      }
      device.lastError = '';
      this._save();
    }

    // If already retrying, avoid multiple attempts
    if (attempt > 0 && device.lastError && /timeout|network|timed out|failed to start/i.test(device.lastError)) {
      this.log('warn', `Attempt ${attempt}/${MAX_RETRIES} for "${device.name}"...`, device);
    }

    const auth = new LocalAuth({
      clientId: authClientId(device),
      dataPath: authDataPath(device.accountKey || '')
    });

    const client = new Client(clientOptions({
      authStrategy: auth,
      executablePath: this.executablePath
    }));

    const runtime = {
      client,
      connected: false,
      botNumber: '',
      pushname: '',
      wid: '',
      qr: null,
      starting: true,
      lastError: '',
      startedAt: Date.now(),
      reconnectScheduled: false
    };

    this.clients.set(id, runtime);
    this._syncState();

    client.on('qr', async (qr) => {
      try {
        runtime.qr = await qrcode.toDataURL(qr, {
          margin: 0,
          width: 256,
          errorCorrectionLevel: 'L'
        });
      } catch (e) {
        runtime.qr = null;
      }
      runtime.connected = false;
      runtime.starting = false;
      this._syncState();
      this.log('info', `QR ready for "${device.name}" — scan to connect`, device);
    });

    client.on('authenticated', () => {
      runtime.qr = null;
      this.log('success', `Authenticated "${device.name}"`, device);
    });

    client.on('ready', () => {
      runtime.connected = true;
      runtime.qr = null;
      runtime.starting = false;
      runtime.lastError = '';
      runtime.botNumber = client.info.wid.user;
      runtime.pushname = client.info.pushname || '';
      runtime.wid = client.info.wid._serialized;

      // The scanned number becomes the admin for this Gmail account automatically.
      try {
        const currentKey = this.store.accountKey;
        const ownerKey = device.accountKey || '';
        if (ownerKey !== currentKey) this.store.useAccount(ownerKey);
        this.store.config.adminNumber = runtime.wid;
        this.store.saveConfig();
        if (ownerKey !== currentKey) this.store.useAccount(currentKey);
        this.log('success', `Admin number set to ${runtime.wid}`, device);
      } catch (e) {
        this.log('warn', `Could not set admin number: ${e.message}`, device);
      }

      this._syncState();
      this.log(
        'success',
        `Connected "${device.name}" as ${runtime.botNumber} (${runtime.pushname || 'no name'})`,
        device
      );
    });

    client.on('auth_failure', (m) => {
      runtime.starting = false;
      runtime.qr = null;
      runtime.lastError = String(m);
      this._syncState();
      this.log('error', `Auth failed for "${device.name}": ${m}`, device);
    });

    client.on('disconnected', (reason) => {
      runtime.connected = false;
      runtime.starting = false;
      runtime.qr = null;
      runtime.lastError = String(reason);
      this._syncState();
      this.log('error', `Disconnected "${device.name}": ${reason}`, device);
      this.scheduleReconnect(id);
    });

    client.on('change_state', (s) => {
      if (s === 'CONFLICT' || s === 'UNPAIRED' || s === 'UNLAUNCHED') {
        this.log('warn', `State ${s} for "${device.name}"`, device);
      }
    });

    client.on('message', async (msg) => {
      try {
        await this.handle(client, device, runtime, msg);
      } catch (e) {
        this.log('error', 'Handler: ' + e.message, device);
      }
    });

    client.on('message_create', async (msg) => {
      try {
        if (msg.from !== msg.to) return;
        this.store.reloadConfig();
        const body = (msg.body || '').trim();
        if (!body) return;
        if (parseCommand(body, this.store, msg)) {
          this.log('info', 'Admin command via self-chat', device);
          this._syncState();
        }
      } catch (e) {
        /* ignore */
      }
    });

    client.initialize().catch((e) => {
      runtime.starting = false;
      runtime.lastError = e.message;
      device.lastError = e.message;
      this._save();
      this._syncState();
      this.log('error', `Failed to start "${device.name}": ${e.message}`, device);

      // Auto-retry on timeout or network errors after a delay
      if (attempt < MAX_RETRIES && /timeout|network|timed out|failed to start|Network\.getResponseBody/i.test(e.message)) {
        const delay = Math.min(5000 * Math.pow(2, attempt), 30000); // 5s, 10s, 20s, 30s max
        this.log('warn', `Will retry "${device.name}" in ${delay}ms... (attempt ${attempt + 1}/${MAX_RETRIES})`, device);
        setTimeout(() => {
          if (!this.clients.has(id)) {
            this.startWithRetry(id, attempt + 1);
          }
        }, delay);
      }
    });

    this.log('info', `Starting "${device.name}"…`, device);
  }

  startAll() {
    // One shared install: start every saved device immediately so the QR
    // appears without waiting for a login.
    for (const d of this.devices) this.start(d.id);
  }

  /** Make sure the main device exists and is starting. */
  ensureDevice() {
    let device = this.devices[0];
    if (!device) {
      device = {
        id: crypto.randomUUID(),
        name: 'Main Device',
        defaultSession: false,
        accountKey: '',
        createdAt: Date.now()
      };
      this.devices.push(device);
      this._save();
    }
    if (!this.clients.has(device.id)) this.start(device.id);
    this._syncState();
    return device;
  }

  /** Old name kept so nothing breaks. */
  ensureDeviceForAccount() {
    return this.ensureDevice();
  }

  scheduleReconnect(id) {
    const runtime = this.clients.get(id);
    if (!runtime || runtime.reconnectScheduled) return;
    runtime.reconnectScheduled = true;
    setTimeout(() => {
      // The runtime may have been replaced by a manual/automatic reconnect.
      if (this.clients.get(id) !== runtime) return;
      if (runtime.connected) return;
      runtime.reconnectScheduled = false;
      const device = this.devices.find((d) => d.id === id);
      this.log('info', `Auto-reconnecting "${device ? device.name : id}"…`, device);
      this.reconnect(id);
    }, 8000);
  }

  watchdog() {
    setInterval(async () => {
      for (const [id, r] of Array.from(this.clients.entries())) {
        if (!r.client || r.reconnecting) continue;
        const device = this.devices.find((d) => d.id === id);
        const name = device ? device.name : id;

        // Puppeteer can keep the Client object "connected" after Chrome has
        // been killed. Check the real browser process/CDP connection too.
        let browserDead = false;
        try {
          const browser = r.client.pupBrowser;
          if (browser) {
            if (browser.connected === false) browserDead = true;
            const proc = typeof browser.process === 'function' ? browser.process() : null;
            if (proc && (proc.exitCode !== null || proc.killed)) browserDead = true;
          }
          if (r.client.pupPage && r.client.pupPage.isClosed()) browserDead = true;
        } catch (e) {
          browserDead = true;
        }

        if (browserDead) {
          this.log('warn', `Browser closed for "${name}"; reconnecting…`, device);
          this.reconnect(id);
          continue;
        }

        // A new client that never produced a QR or connected is stuck.
        if (r.starting && !r.qr && Date.now() - r.startedAt > 180000) {
          this.log('warn', `Startup stuck for "${name}"; reconnecting…`, device);
          this.reconnect(id);
          continue;
        }

        if (!r.connected) continue;

        // We are connected: only fatal states should force a reconnect.
        // OPENING / PAIRING are normal transient states and must be ignored,
        // otherwise we would tear down a perfectly healthy client.
        try {
          const st = await withTimeout(r.client.getState(), 10000);
          if (st === 'CONNECTED') {
            r.stateFailures = 0;
            continue;
          }
          if (['UNPAIRED', 'CONFLICT', 'UNLAUNCHED'].includes(st)) {
            this.log('warn', `State ${st} for "${name}"; reconnecting…`, device);
            this.reconnect(id);
          }
        } catch (e) {
          r.stateFailures = (r.stateFailures || 0) + 1;
          if (r.stateFailures >= 2) {
            r.stateFailures = 0;
            this.log('warn', `State check failed for "${name}"; reconnecting…`, device);
            this.reconnect(id);
          }
        }
      }
    }, 30000);
  }
}

module.exports = { DeviceManager };
