require('dotenv').config();

// Keys saved from the dashboard (Settings → API Keys) override .env on start.
try {
  const fs = require('fs');
  const path = require('path');
  const keysFile = path.join(__dirname, '..', 'data', 'api-keys.json');
  if (fs.existsSync(keysFile)) {
    const saved = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
    if (saved && Array.isArray(saved.groqKeys) && saved.groqKeys.length) {
      saved.groqKeys.forEach((k, i) => { process.env[`GROQ_API_KEY${i ? '_' + (i + 1) : ''}`] = k; });
    }
    if (saved && Array.isArray(saved.geminiKeys) && saved.geminiKeys.length) {
      saved.geminiKeys.forEach((k, i) => { process.env[`GEMINI_API_KEY${i ? '_' + (i + 1) : ''}`] = k; });
    }
    if (saved && saved.elevenLabsKey) process.env.ELEVENLABS_API_KEY = saved.elevenLabsKey;
  }
} catch (e) {
  console.warn('Could not load saved API keys:', e.message);
}

const { EventEmitter } = require('events');
const { Store } = require('./store');
const { AI } = require('./ai');
const { DeviceManager } = require('./devices');
const { startWeb } = require('./web/server');

const store = new Store();
const ai = new AI(
  [process.env.GROQ_API_KEY, process.env.GROQ_API_KEY_2, process.env.GROQ_API_KEY_3],
  [process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEY_2]
);

const events = new EventEmitter();
events.setMaxListeners(100);

const state = {
  devices: [],
  stats: {
    messages: 0,
    replies: 0,
    startedAt: Date.now()
  }
};

let manager;

function getStatus() {
  return {
    aiEnabled: store.isEnabled(),
    adminNumber: store.getConfig().adminNumber || '',
    schedule: store.getScheduleState(),
    silentWords: (store.config.skipWords || []).length,
    stats: {
      messages: state.stats.messages,
      replies: state.stats.replies,
      contacts: store.getContactCount(),
      uptimeMs: Date.now() - state.stats.startedAt
    },
    devices: manager ? manager.getDevices() : []
  };
}

const port = Number(store.getConfig().webPort) || 3000;

manager = new DeviceManager({ store, ai, events, state });
startWeb({ store, state, events, getStatus, port, manager, ai });
manager.startAll();
manager.watchdog();

process.on('uncaughtException', (e) => {
  console.error('Uncaught exception:', e.message);
  events.emit('log', {
    level: 'error',
    message: 'Uncaught exception: ' + e.message,
    time: Date.now()
  });
});

process.on('unhandledRejection', (e) => {
  console.error('Unhandled rejection:', e);
  events.emit('log', {
    level: 'error',
    message: 'Unhandled rejection: ' + (e && e.message ? e.message : String(e)),
    time: Date.now()
  });
});

console.log('🔐 WA AI Studio starting…');
