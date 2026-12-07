const path = require('path');
const { ROOT_DATA_DIR } = require('./store');

// WhatsApp Web is a heavy page; on slow/loaded servers (free sandboxes, small
// VPS) the default 30s auth timeout fires long before the page is ready and
// the bot never reaches the QR screen. Raised to 180s / 5m.
const AUTH_TIMEOUT_MS = Number(process.env.WWEB_AUTH_TIMEOUT_MS) || 180000;
const PROTOCOL_TIMEOUT_MS = Number(process.env.WWEB_PROTOCOL_TIMEOUT_MS) || 300000;
const LAUNCH_TIMEOUT_MS = Number(process.env.WWEB_LAUNCH_TIMEOUT_MS) || 120000;

// Low-memory Chromium flags. One browser + one renderer, no GPU, no audio,
// no background services: WhatsApp Web needs nothing else.
const commonArgs = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--disable-sync',
  '--disable-default-apps',
  '--disable-translate',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-accelerated-2d-canvas',
  '--disable-features=Translate,MediaRouter,OptimizationHints,BackForwardCache',
  '--metrics-recording-only',
  '--mute-audio',
  // Cap renderer processes without collapsing the whole browser into one
  // process: --single-process / --no-zygote break WhatsApp Web device
  // linking (QR scans fail with "couldn't link device").
  '--renderer-process-limit=2',
  '--js-flags=--max-old-space-size=256'
];

const extraArgs = commonArgs;

function clientOptions({ authStrategy, executablePath }) {
  return {
    authStrategy,
    authTimeoutMs: AUTH_TIMEOUT_MS,
    qrMaxRetries: 0,
    takeoverOnConflict: false,
    webVersionCache: {
      type: 'local',
      path: path.join(ROOT_DATA_DIR, '..', '.wwebjs_cache')
    },
    puppeteer: {
      headless: true,
      protocolTimeout: PROTOCOL_TIMEOUT_MS,
      timeout: LAUNCH_TIMEOUT_MS,
      ...(executablePath ? { executablePath } : {}),
      args: extraArgs
    }
  };
}

module.exports = { clientOptions };
