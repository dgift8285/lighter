const observer = require('./lib/observer');
observer.attach();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const P = require('pino');

const botState = require('./lib/state');
const { loadSession } = require('./lib/session');
const { handleMessage } = require('./lib/commands');

// ---------- Settings (all optional environment variables) ----------
const PORT = process.env.PORT || 3000;
const PAIR_KEY = process.env.PAIR_KEY || '';        // if set, the pairing form asks for it
const LOGS_TOKEN = process.env.LOGS_TOKEN || '';    // if set, /logs?token=... is required
const DEVICE_IDENTITY = process.env.DEVICE_IDENTITY || ''; // "web" turns off Android identity
const MAX_AGE_SECS = 30;                            // ignore old non-live messages

const SESSION_IDS = Object.keys(botState.sessions);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Works with Baileys 6.x (CommonJS) and 7.x (ESM only)
let baileys, makeWASocket, DisconnectReason, Browsers, fetchLatestBaileysVersion;
async function loadBaileys() {
  const ns = await import('@whiskeysockets/baileys');
  baileys = ns.default && typeof ns.default === 'object' ? ns.default : ns;
  makeWASocket = typeof baileys.default === 'function' ? baileys.default : baileys.makeWASocket;
  ({ DisconnectReason, Browsers, fetchLatestBaileysVersion } = baileys);
}

let cachedVersion = null;
async function getVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const { version, error } = await fetchLatestBaileysVersion();
    if (!error) cachedVersion = version;
    return version;
  } catch {
    return undefined;
  }
}

// ---------- Brute-force guard: 5 wrong keys per IP per 15 minutes ----------
const fails = new Map();
const tooManyFails = (ip) => {
  const f = fails.get(ip);
  return f && Date.now() - f.t < 15 * 60 * 1000 && f.n >= 5;
};
const recordFail = (ip) => {
  const f = fails.get(ip);
  if (!f || Date.now() - f.t >= 15 * 60 * 1000) fails.set(ip, { n: 1, t: Date.now() });
  else f.n++;
};

// ---------- Optional observers: any file in ./observers exporting attach(sock, id, tools) ----------
const observers = [];
const observersDir = path.join(__dirname, 'observers');
if (fs.existsSync(observersDir)) {
  for (const file of fs.readdirSync(observersDir).filter((f) => f.endsWith('.js'))) {
    try {
      const mod = require(path.join(observersDir, file));
      if (typeof mod.attach === 'function') observers.push({ name: file, attach: mod.attach });
    } catch (err) {
      console.error(`Could not load observer ${file}:`, err.message);
    }
  }
}
console.log(`Loaded ${observers.length} observer(s): ${observers.map((o) => o.name).join(', ') || 'none'}`);

// ---------- Web server ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false }));

const layout = (body) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;max-width:480px;margin:2rem auto;padding:0 1rem">${body}</body>`;

app.get('/', (req, res) => {
  const links = SESSION_IDS.map(
    (id) => `<li><a href="/${esc(id)}">${esc(id)}</a> — ${esc(botState.sessions[id].status)}</li>`
  ).join('');
  res.send(layout(`<h2>Bot Sessions</h2><ul>${links}</ul><p><a href="/logs">View logs</a></p>`));
});

app.get('/logs', (req, res) => {
  if (LOGS_TOKEN && req.query.token !== LOGS_TOKEN) return res.status(401).send('Unauthorized');
  res.type('text/plain').send(observer.getLogs() || 'No logs yet.');
});

// The pairing page polls this, so it updates by itself (needs the token it was given)
app.get('/:id/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const s = botState.sessions[req.params.id];
  if (!s || !s.token || req.query.token !== s.token) return res.json({ state: 'ended' });
  res.json({ state: s.isOnline ? 'online' : 'waiting' });
});

SESSION_IDS.forEach((id) => {
  app.get(`/${id}`, (req, res) => {
    const s = botState.sessions[id];
    if (s.status === 'connected') {
      return res.send(layout(`<h2>✅ ${esc(id)} is connected!</h2><p><a href="/">Back</a></p>`));
    }
    if (s.pairingCode) {
      const pretty = s.pairingCode.match(/.{1,4}/g)?.join('-') || s.pairingCode;
      return res.send(
        layout(`
        <h2>${esc(id)} pairing code</h2>
        <h1 style="letter-spacing:2px">${esc(pretty)}</h1>
        <p>Enter this in WhatsApp → Linked devices → Link with phone number. Do it fast.</p>
        <p id="st">Waiting for link…</p>
        <p><a href="/">Back</a></p>
        <script>
          const t = setInterval(async () => {
            try {
              const r = await (await fetch('/${esc(id)}/status?token=${esc(s.token || '')}')).json();
              if (r.state === 'online') { document.getElementById('st').textContent = '✅ Connected!'; clearInterval(t); }
              if (r.state === 'ended') { clearInterval(t); location.reload(); }
            } catch (e) {}
          }, 3000);
        </script>`)
      );
    }
    res.send(
      layout(`
      <h2>${esc(id)}: Enter WhatsApp number (country code, no + no spaces no leading 0)</h2>
      <form method="POST" action="/${esc(id)}/pair">
        <input name="number" placeholder="e.g. 254748548334" />
        ${PAIR_KEY ? '<input name="key" type="password" placeholder="Pair key" />' : ''}
        <button type="submit">Get Pairing Code</button>
      </form>
      <p><a href="/">Back</a></p>`)
    );
  });

  app.post(`/${id}/pair`, async (req, res) => {
    const ip = req.ip;
    if (tooManyFails(ip)) return res.status(429).send(layout('Too many wrong keys. Try again later.'));
    if (PAIR_KEY && req.body?.key !== PAIR_KEY) {
      recordFail(ip);
      return res.status(403).send(layout('❌ Wrong pair key. <a href="/' + esc(id) + '">Back</a>'));
    }

    const number = String(req.body.number || '').replace(/\D/g, '');
    if (!number) return res.status(400).send(layout('Enter your number with country code. <a href="/' + esc(id) + '">Back</a>'));

    const s = botState.sessions[id];
    if (s.status === 'connected') return res.redirect(`/${id}`);
    if (pairBusy) return res.status(429).send(layout('Another request is in progress. Wait a few seconds.'));

    pairBusy = true;
    try {
      // Fresh socket so the code gets its full lifetime
      await startBot(id);
      for (let i = 0; i < 40 && !s.canPair; i++) await sleep(500);
      if (!s.canPair || !s.sock) {
        return res.status(503).send(layout('Not ready yet. Wait 10 seconds and try again.'));
      }
      s.pairingCode = await s.sock.requestPairingCode(number);
      s.token = crypto.randomBytes(16).toString('hex');
    } catch (e) {
      return res.status(500).send(layout('Error generating code: ' + esc(e.message)));
    } finally {
      pairBusy = false;
    }
    res.redirect(`/${id}`);
  });
});

let pairBusy = false;

// ---------- Bot ----------
function scheduleReconnect(s, id, delay = 3000) {
  if (s.timer) return;
  // Wait longer after each failed try (3s, 6s, 12s ... up to 5 min)
  const wait = Math.min(delay * 2 ** (s.retries || 0), 5 * 60 * 1000);
  s.retries = (s.retries || 0) + 1;
  s.timer = setTimeout(() => {
    s.timer = null;
    startBot(id).catch((err) => {
      console.error(`[${id}] start failed, retrying:`, err.message);
      scheduleReconnect(s, id, 5000);
    });
  }, wait);
}

async function handleStatus(id, sock, msg) {
  if (msg.key.fromMe || !msg.key.participant) return;

  if (botState.autoViewStatus) {
    try {
      await sock.readMessages([msg.key]);
      console.log(`[${id}] Auto-viewed status from ${msg.key.participant}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-view status:`, err.message);
    }
  }

  if (botState.autoLikeStatus && botState.autoLikeEmojis?.length) {
    try {
      const emoji = botState.autoLikeEmojis[Math.floor(Math.random() * botState.autoLikeEmojis.length)];
      await sock.sendMessage(
        'status@broadcast',
        { react: { text: emoji, key: msg.key } },
        { statusJidList: [msg.key.participant, sock.user.id] }
      );
      console.log(`[${id}] Auto-liked status from ${msg.key.participant} with ${emoji}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-like status:`, err.message);
    }
  }
}

async function startBot(id) {
  const s = botState.sessions[id];
  s.gen = (s.gen || 0) + 1;
  const myGen = s.gen; // events from older sockets are ignored

  if (s.timer) {
    clearTimeout(s.timer);
    s.timer = null;
  }

  // Close the previous socket so listeners never pile up
  if (s.sock) {
    try {
      s.sock.ev.removeAllListeners();
      s.sock.end(undefined);
    } catch {}
    s.sock = null;
  }

  const { state, saveCreds, version } = await loadSession(id);
  if (myGen !== s.gen) return;

  s.canPair = false;
  s.isOnline = false;

  // Once linked, connect as an Android device so view-once media arrives.
  // While linking it stays a web device, because pairing codes break on Android.
  const registered = !!state.creds?.registered;
  const canBeAndroid = typeof Browsers.android === 'function';
  const asAndroid = registered && canBeAndroid && DEVICE_IDENTITY !== 'web';

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: 'silent' }),
    printQRInTerminal: false,
    browser: asAndroid ? Browsers.android('13') : Browsers.ubuntu('Chrome'),
    version: version || (await getVersion()),
    qrTimeout: 120000
  });
  s.sock = sock;
  console.log(`[${id}] connecting as ${asAndroid ? 'an Android' : 'a web'} device`);

  for (const o of observers) {
    try {
      o.attach(sock, id, { baileys });
    } catch (err) {
      console.error(`[${id}] observer ${o.name} failed to start:`, err.message);
    }
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (myGen !== s.gen) return;

    if (qr) s.canPair = true; // socket is ready to hand out a pairing code

    if (connection === 'open') {
      s.status = 'connected';
      s.isOnline = true;
      s.canPair = false;
      s.pairingCode = null;
      s.retries = 0;
      console.log(`✅ [${id}] Bot connected!`);
      return;
    }

    if (connection === 'close') {
      s.isOnline = false;
      s.canPair = false;
      s.pairingCode = null;

      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[${id}] Connection closed (code ${code})`);

      // Unlinked from the phone: stop, and wait for a new pairing
      if (code === DisconnectReason.loggedOut) {
        s.status = 'logged out — pair again';
        return;
      }

      // Pairing window ran out and nothing was ever linked: don't loop forever
      if (!state.creds?.registered && code === DisconnectReason.timedOut) {
        s.status = 'waiting for pairing';
        return;
      }

      // Code 440: the same login is open somewhere else. Reconnecting would start a fight.
      if (code === DisconnectReason.connectionReplaced || code === 440) {
        s.status = 'stopped — another copy is using this number';
        console.log(`[${id}] connection replaced by another copy of the bot. Not reconnecting.`);
        return;
      }

      s.status = 'reconnecting...';

      // WhatsApp always restarts the connection once right after a new link (515)
      if (code === DisconnectReason.restartRequired) {
        s.retries = 0;
        scheduleReconnect(s, id, 300);
        return;
      }

      scheduleReconnect(s, id, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (myGen !== s.gen) return; // an older socket must never reply

    for (const msg of messages) {
      try {
        if (!msg.message) {
          if (msg.messageStubType) {
            console.log(`[${id}] empty message from ${msg.key.remoteJid} (stub ${msg.messageStubType})`);
          }
          continue;
        }

        if (msg.key?.remoteJid === 'status@broadcast') {
          await handleStatus(id, sock, msg);
          continue;
        }

        // Skip old messages that are not live
        const age = Date.now() / 1000 - Number(msg.messageTimestamp || 0);
        if (type !== 'notify' && age > MAX_AGE_SECS) continue;

        await handleMessage(sock, msg);
      } catch (err) {
        console.error(`[${id}] error handling message:`, err.message);
      }
    }
  });
}

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));

(async () => {
  await loadBaileys();
  app.listen(PORT, '0.0.0.0', () => console.log(`🌐 Web server running on port ${PORT}`));

  for (const id of SESSION_IDS) {
    botState.sessions[id].gen = 0;
    startBot(id).catch((err) => {
      console.error(`[${id}] startup failed:`, err.message);
      scheduleReconnect(botState.sessions[id], id, 5000);
    });
    await sleep(1000); // stagger so sockets don't all connect at once
  }
})();
const observer = require('./lib/observer');
observer.attach();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const P = require('pino');

const botState = require('./lib/state');
const { loadSession } = require('./lib/session');
const { handleMessage } = require('./lib/commands');

// ---------- Settings (all optional environment variables) ----------
const PORT = process.env.PORT || 3000;
const PAIR_KEY = process.env.PAIR_KEY || '';        // if set, the pairing form asks for it
const LOGS_TOKEN = process.env.LOGS_TOKEN || '';    // if set, /logs?token=... is required
const DEVICE_IDENTITY = process.env.DEVICE_IDENTITY || ''; // "web" turns off Android identity
const MAX_AGE_SECS = 30;                            // ignore old non-live messages

const SESSION_IDS = Object.keys(botState.sessions);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Works with Baileys 6.x (CommonJS) and 7.x (ESM only)
let baileys, makeWASocket, DisconnectReason, Browsers, fetchLatestBaileysVersion;
async function loadBaileys() {
  const ns = await import('@whiskeysockets/baileys');
  baileys = ns.default && typeof ns.default === 'object' ? ns.default : ns;
  makeWASocket = typeof baileys.default === 'function' ? baileys.default : baileys.makeWASocket;
  ({ DisconnectReason, Browsers, fetchLatestBaileysVersion } = baileys);
}

let cachedVersion = null;
async function getVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const { version, error } = await fetchLatestBaileysVersion();
    if (!error) cachedVersion = version;
    return version;
  } catch {
    return undefined;
  }
}

// ---------- Brute-force guard: 5 wrong keys per IP per 15 minutes ----------
const fails = new Map();
const tooManyFails = (ip) => {
  const f = fails.get(ip);
  return f && Date.now() - f.t < 15 * 60 * 1000 && f.n >= 5;
};
const recordFail = (ip) => {
  const f = fails.get(ip);
  if (!f || Date.now() - f.t >= 15 * 60 * 1000) fails.set(ip, { n: 1, t: Date.now() });
  else f.n++;
};

// ---------- Optional observers: any file in ./observers exporting attach(sock, id, tools) ----------
const observers = [];
const observersDir = path.join(__dirname, 'observers');
if (fs.existsSync(observersDir)) {
  for (const file of fs.readdirSync(observersDir).filter((f) => f.endsWith('.js'))) {
    try {
      const mod = require(path.join(observersDir, file));
      if (typeof mod.attach === 'function') observers.push({ name: file, attach: mod.attach });
    } catch (err) {
      console.error(`Could not load observer ${file}:`, err.message);
    }
  }
}
console.log(`Loaded ${observers.length} observer(s): ${observers.map((o) => o.name).join(', ') || 'none'}`);

// ---------- Web server ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false }));

const layout = (body) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;max-width:480px;margin:2rem auto;padding:0 1rem">${body}</body>`;

app.get('/', (req, res) => {
  const links = SESSION_IDS.map(
    (id) => `<li><a href="/${esc(id)}">${esc(id)}</a> — ${esc(botState.sessions[id].status)}</li>`
  ).join('');
  res.send(layout(`<h2>Bot Sessions</h2><ul>${links}</ul><p><a href="/logs">View logs</a></p>`));
});

app.get('/logs', (req, res) => {
  if (LOGS_TOKEN && req.query.token !== LOGS_TOKEN) return res.status(401).send('Unauthorized');
  res.type('text/plain').send(observer.getLogs() || 'No logs yet.');
});

// The pairing page polls this, so it updates by itself (needs the token it was given)
app.get('/:id/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const s = botState.sessions[req.params.id];
  if (!s || !s.token || req.query.token !== s.token) return res.json({ state: 'ended' });
  res.json({ state: s.isOnline ? 'online' : 'waiting' });
});

SESSION_IDS.forEach((id) => {
  app.get(`/${id}`, (req, res) => {
    const s = botState.sessions[id];
    if (s.status === 'connected') {
      return res.send(layout(`<h2>✅ ${esc(id)} is connected!</h2><p><a href="/">Back</a></p>`));
    }
    if (s.pairingCode) {
      const pretty = s.pairingCode.match(/.{1,4}/g)?.join('-') || s.pairingCode;
      return res.send(
        layout(`
        <h2>${esc(id)} pairing code</h2>
        <h1 style="letter-spacing:2px">${esc(pretty)}</h1>
        <p>Enter this in WhatsApp → Linked devices → Link with phone number. Do it fast.</p>
        <p id="st">Waiting for link…</p>
        <p><a href="/">Back</a></p>
        <script>
          const t = setInterval(async () => {
            try {
              const r = await (await fetch('/${esc(id)}/status?token=${esc(s.token || '')}')).json();
              if (r.state === 'online') { document.getElementById('st').textContent = '✅ Connected!'; clearInterval(t); }
              if (r.state === 'ended') { clearInterval(t); location.reload(); }
            } catch (e) {}
          }, 3000);
        </script>`)
      );
    }
    res.send(
      layout(`
      <h2>${esc(id)}: Enter WhatsApp number (country code, no + no spaces no leading 0)</h2>
      <form method="POST" action="/${esc(id)}/pair">
        <input name="number" placeholder="e.g. 254748548334" />
        ${PAIR_KEY ? '<input name="key" type="password" placeholder="Pair key" />' : ''}
        <button type="submit">Get Pairing Code</button>
      </form>
      <p><a href="/">Back</a></p>`)
    );
  });

  app.post(`/${id}/pair`, async (req, res) => {
    const ip = req.ip;
    if (tooManyFails(ip)) return res.status(429).send(layout('Too many wrong keys. Try again later.'));
    if (PAIR_KEY && req.body?.key !== PAIR_KEY) {
      recordFail(ip);
      return res.status(403).send(layout('❌ Wrong pair key. <a href="/' + esc(id) + '">Back</a>'));
    }

    const number = String(req.body.number || '').replace(/\D/g, '');
    if (!number) return res.status(400).send(layout('Enter your number with country code. <a href="/' + esc(id) + '">Back</a>'));

    const s = botState.sessions[id];
    if (s.status === 'connected') return res.redirect(`/${id}`);
    if (pairBusy) return res.status(429).send(layout('Another request is in progress. Wait a few seconds.'));

    pairBusy = true;
    try {
      // Fresh socket so the code gets its full lifetime
      await startBot(id);
      for (let i = 0; i < 40 && !s.canPair; i++) await sleep(500);
      if (!s.canPair || !s.sock) {
        return res.status(503).send(layout('Not ready yet. Wait 10 seconds and try again.'));
      }
      s.pairingCode = await s.sock.requestPairingCode(number);
      s.token = crypto.randomBytes(16).toString('hex');
    } catch (e) {
      return res.status(500).send(layout('Error generating code: ' + esc(e.message)));
    } finally {
      pairBusy = false;
    }
    res.redirect(`/${id}`);
  });
});

let pairBusy = false;

// ---------- Bot ----------
function scheduleReconnect(s, id, delay = 3000) {
  if (s.timer) return;
  // Wait longer after each failed try (3s, 6s, 12s ... up to 5 min)
  const wait = Math.min(delay * 2 ** (s.retries || 0), 5 * 60 * 1000);
  s.retries = (s.retries || 0) + 1;
  s.timer = setTimeout(() => {
    s.timer = null;
    startBot(id).catch((err) => {
      console.error(`[${id}] start failed, retrying:`, err.message);
      scheduleReconnect(s, id, 5000);
    });
  }, wait);
}

async function handleStatus(id, sock, msg) {
  if (msg.key.fromMe || !msg.key.participant) return;

  if (botState.autoViewStatus) {
    try {
      await sock.readMessages([msg.key]);
      console.log(`[${id}] Auto-viewed status from ${msg.key.participant}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-view status:`, err.message);
    }
  }

  if (botState.autoLikeStatus && botState.autoLikeEmojis?.length) {
    try {
      const emoji = botState.autoLikeEmojis[Math.floor(Math.random() * botState.autoLikeEmojis.length)];
      await sock.sendMessage(
        'status@broadcast',
        { react: { text: emoji, key: msg.key } },
        { statusJidList: [msg.key.participant, sock.user.id] }
      );
      console.log(`[${id}] Auto-liked status from ${msg.key.participant} with ${emoji}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-like status:`, err.message);
    }
  }
}

async function startBot(id) {
  const s = botState.sessions[id];
  s.gen = (s.gen || 0) + 1;
  const myGen = s.gen; // events from older sockets are ignored

  if (s.timer) {
    clearTimeout(s.timer);
    s.timer = null;
  }

  // Close the previous socket so listeners never pile up
  if (s.sock) {
    try {
      s.sock.ev.removeAllListeners();
      s.sock.end(undefined);
    } catch {}
    s.sock = null;
  }

  const { state, saveCreds, version } = await loadSession(id);
  if (myGen !== s.gen) return;

  s.canPair = false;
  s.isOnline = false;

  // Once linked, connect as an Android device so view-once media arrives.
  // While linking it stays a web device, because pairing codes break on Android.
  const registered = !!state.creds?.registered;
  const canBeAndroid = typeof Browsers.android === 'function';
  const asAndroid = registered && canBeAndroid && DEVICE_IDENTITY !== 'web';

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: 'silent' }),
    printQRInTerminal: false,
    browser: asAndroid ? Browsers.android('13') : Browsers.ubuntu('Chrome'),
    version: version || (await getVersion()),
    qrTimeout: 120000
  });
  s.sock = sock;
  console.log(`[${id}] connecting as ${asAndroid ? 'an Android' : 'a web'} device`);

  for (const o of observers) {
    try {
      o.attach(sock, id, { baileys });
    } catch (err) {
      console.error(`[${id}] observer ${o.name} failed to start:`, err.message);
    }
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (myGen !== s.gen) return;

    if (qr) s.canPair = true; // socket is ready to hand out a pairing code

    if (connection === 'open') {
      s.status = 'connected';
      s.isOnline = true;
      s.canPair = false;
      s.pairingCode = null;
      s.retries = 0;
      console.log(`✅ [${id}] Bot connected!`);
      return;
    }

    if (connection === 'close') {
      s.isOnline = false;
      s.canPair = false;
      s.pairingCode = null;

      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[${id}] Connection closed (code ${code})`);

      // Unlinked from the phone: stop, and wait for a new pairing
      if (code === DisconnectReason.loggedOut) {
        s.status = 'logged out — pair again';
        return;
      }

      // Pairing window ran out and nothing was ever linked: don't loop forever
      if (!state.creds?.registered && code === DisconnectReason.timedOut) {
        s.status = 'waiting for pairing';
        return;
      }

      // Code 440: the same login is open somewhere else. Reconnecting would start a fight.
      if (code === DisconnectReason.connectionReplaced || code === 440) {
        s.status = 'stopped — another copy is using this number';
        console.log(`[${id}] connection replaced by another copy of the bot. Not reconnecting.`);
        return;
      }

      s.status = 'reconnecting...';

      // WhatsApp always restarts the connection once right after a new link (515)
      if (code === DisconnectReason.restartRequired) {
        s.retries = 0;
        scheduleReconnect(s, id, 300);
        return;
      }

      scheduleReconnect(s, id, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (myGen !== s.gen) return; // an older socket must never reply

    for (const msg of messages) {
      try {
        if (!msg.message) {
          if (msg.messageStubType) {
            console.log(`[${id}] empty message from ${msg.key.remoteJid} (stub ${msg.messageStubType})`);
          }
          continue;
        }

        if (msg.key?.remoteJid === 'status@broadcast') {
          await handleStatus(id, sock, msg);
          continue;
        }

        // Skip old messages that are not live
        const age = Date.now() / 1000 - Number(msg.messageTimestamp || 0);
        if (type !== 'notify' && age > MAX_AGE_SECS) continue;

        await handleMessage(sock, msg);
      } catch (err) {
        console.error(`[${id}] error handling message:`, err.message);
      }
    }
  });
}

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));

(async () => {
  await loadBaileys();
  app.listen(PORT, '0.0.0.0', () => console.log(`🌐 Web server running on port ${PORT}`));

  for (const id of SESSION_IDS) {
    botState.sessions[id].gen = 0;
    startBot(id).catch((err) => {
      console.error(`[${id}] startup failed:`, err.message);
      scheduleReconnect(botState.sessions[id], id, 5000);
    });
    await sleep(1000); // stagger so sockets don't all connect at once
  }
})();
const observer = require('./lib/observer');
observer.attach();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const P = require('pino');

const botState = require('./lib/state');
const { loadSession } = require('./lib/session');
const { handleMessage } = require('./lib/commands');

// ---------- Settings (all optional environment variables) ----------
const PORT = process.env.PORT || 3000;
const PAIR_KEY = process.env.PAIR_KEY || '';        // if set, the pairing form asks for it
const LOGS_TOKEN = process.env.LOGS_TOKEN || '';    // if set, /logs?token=... is required
const DEVICE_IDENTITY = process.env.DEVICE_IDENTITY || ''; // "web" turns off Android identity
const MAX_AGE_SECS = 30;                            // ignore old non-live messages

const SESSION_IDS = Object.keys(botState.sessions);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Works with Baileys 6.x (CommonJS) and 7.x (ESM only)
let baileys, makeWASocket, DisconnectReason, Browsers, fetchLatestBaileysVersion;
async function loadBaileys() {
  const ns = await import('@whiskeysockets/baileys');
  baileys = ns.default && typeof ns.default === 'object' ? ns.default : ns;
  makeWASocket = typeof baileys.default === 'function' ? baileys.default : baileys.makeWASocket;
  ({ DisconnectReason, Browsers, fetchLatestBaileysVersion } = baileys);
}

let cachedVersion = null;
async function getVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const { version, error } = await fetchLatestBaileysVersion();
    if (!error) cachedVersion = version;
    return version;
  } catch {
    return undefined;
  }
}

// ---------- Brute-force guard: 5 wrong keys per IP per 15 minutes ----------
const fails = new Map();
const tooManyFails = (ip) => {
  const f = fails.get(ip);
  return f && Date.now() - f.t < 15 * 60 * 1000 && f.n >= 5;
};
const recordFail = (ip) => {
  const f = fails.get(ip);
  if (!f || Date.now() - f.t >= 15 * 60 * 1000) fails.set(ip, { n: 1, t: Date.now() });
  else f.n++;
};

// ---------- Optional observers: any file in ./observers exporting attach(sock, id, tools) ----------
const observers = [];
const observersDir = path.join(__dirname, 'observers');
if (fs.existsSync(observersDir)) {
  for (const file of fs.readdirSync(observersDir).filter((f) => f.endsWith('.js'))) {
    try {
      const mod = require(path.join(observersDir, file));
      if (typeof mod.attach === 'function') observers.push({ name: file, attach: mod.attach });
    } catch (err) {
      console.error(`Could not load observer ${file}:`, err.message);
    }
  }
}
console.log(`Loaded ${observers.length} observer(s): ${observers.map((o) => o.name).join(', ') || 'none'}`);

// ---------- Web server ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false }));

const layout = (body) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;max-width:480px;margin:2rem auto;padding:0 1rem">${body}</body>`;

app.get('/', (req, res) => {
  const links = SESSION_IDS.map(
    (id) => `<li><a href="/${esc(id)}">${esc(id)}</a> — ${esc(botState.sessions[id].status)}</li>`
  ).join('');
  res.send(layout(`<h2>Bot Sessions</h2><ul>${links}</ul><p><a href="/logs">View logs</a></p>`));
});

app.get('/logs', (req, res) => {
  if (LOGS_TOKEN && req.query.token !== LOGS_TOKEN) return res.status(401).send('Unauthorized');
  res.type('text/plain').send(observer.getLogs() || 'No logs yet.');
});

// The pairing page polls this, so it updates by itself (needs the token it was given)
app.get('/:id/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const s = botState.sessions[req.params.id];
  if (!s || !s.token || req.query.token !== s.token) return res.json({ state: 'ended' });
  res.json({ state: s.isOnline ? 'online' : 'waiting' });
});

SESSION_IDS.forEach((id) => {
  app.get(`/${id}`, (req, res) => {
    const s = botState.sessions[id];
    if (s.status === 'connected') {
      return res.send(layout(`<h2>✅ ${esc(id)} is connected!</h2><p><a href="/">Back</a></p>`));
    }
    if (s.pairingCode) {
      const pretty = s.pairingCode.match(/.{1,4}/g)?.join('-') || s.pairingCode;
      return res.send(
        layout(`
        <h2>${esc(id)} pairing code</h2>
        <h1 style="letter-spacing:2px">${esc(pretty)}</h1>
        <p>Enter this in WhatsApp → Linked devices → Link with phone number. Do it fast.</p>
        <p id="st">Waiting for link…</p>
        <p><a href="/">Back</a></p>
        <script>
          const t = setInterval(async () => {
            try {
              const r = await (await fetch('/${esc(id)}/status?token=${esc(s.token || '')}')).json();
              if (r.state === 'online') { document.getElementById('st').textContent = '✅ Connected!'; clearInterval(t); }
              if (r.state === 'ended') { clearInterval(t); location.reload(); }
            } catch (e) {}
          }, 3000);
        </script>`)
      );
    }
    res.send(
      layout(`
      <h2>${esc(id)}: Enter WhatsApp number (country code, no + no spaces no leading 0)</h2>
      <form method="POST" action="/${esc(id)}/pair">
        <input name="number" placeholder="e.g. 254748548334" />
        ${PAIR_KEY ? '<input name="key" type="password" placeholder="Pair key" />' : ''}
        <button type="submit">Get Pairing Code</button>
      </form>
      <p><a href="/">Back</a></p>`)
    );
  });

  app.post(`/${id}/pair`, async (req, res) => {
    const ip = req.ip;
    if (tooManyFails(ip)) return res.status(429).send(layout('Too many wrong keys. Try again later.'));
    if (PAIR_KEY && req.body?.key !== PAIR_KEY) {
      recordFail(ip);
      return res.status(403).send(layout('❌ Wrong pair key. <a href="/' + esc(id) + '">Back</a>'));
    }

    const number = String(req.body.number || '').replace(/\D/g, '');
    if (!number) return res.status(400).send(layout('Enter your number with country code. <a href="/' + esc(id) + '">Back</a>'));

    const s = botState.sessions[id];
    if (s.status === 'connected') return res.redirect(`/${id}`);
    if (pairBusy) return res.status(429).send(layout('Another request is in progress. Wait a few seconds.'));

    pairBusy = true;
    try {
      // Fresh socket so the code gets its full lifetime
      await startBot(id);
      for (let i = 0; i < 40 && !s.canPair; i++) await sleep(500);
      if (!s.canPair || !s.sock) {
        return res.status(503).send(layout('Not ready yet. Wait 10 seconds and try again.'));
      }
      s.pairingCode = await s.sock.requestPairingCode(number);
      s.token = crypto.randomBytes(16).toString('hex');
    } catch (e) {
      return res.status(500).send(layout('Error generating code: ' + esc(e.message)));
    } finally {
      pairBusy = false;
    }
    res.redirect(`/${id}`);
  });
});

let pairBusy = false;

// ---------- Bot ----------
function scheduleReconnect(s, id, delay = 3000) {
  if (s.timer) return;
  // Wait longer after each failed try (3s, 6s, 12s ... up to 5 min)
  const wait = Math.min(delay * 2 ** (s.retries || 0), 5 * 60 * 1000);
  s.retries = (s.retries || 0) + 1;
  s.timer = setTimeout(() => {
    s.timer = null;
    startBot(id).catch((err) => {
      console.error(`[${id}] start failed, retrying:`, err.message);
      scheduleReconnect(s, id, 5000);
    });
  }, wait);
}

async function handleStatus(id, sock, msg) {
  if (msg.key.fromMe || !msg.key.participant) return;

  if (botState.autoViewStatus) {
    try {
      await sock.readMessages([msg.key]);
      console.log(`[${id}] Auto-viewed status from ${msg.key.participant}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-view status:`, err.message);
    }
  }

  if (botState.autoLikeStatus && botState.autoLikeEmojis?.length) {
    try {
      const emoji = botState.autoLikeEmojis[Math.floor(Math.random() * botState.autoLikeEmojis.length)];
      await sock.sendMessage(
        'status@broadcast',
        { react: { text: emoji, key: msg.key } },
        { statusJidList: [msg.key.participant, sock.user.id] }
      );
      console.log(`[${id}] Auto-liked status from ${msg.key.participant} with ${emoji}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-like status:`, err.message);
    }
  }
}

async function startBot(id) {
  const s = botState.sessions[id];
  s.gen = (s.gen || 0) + 1;
  const myGen = s.gen; // events from older sockets are ignored

  if (s.timer) {
    clearTimeout(s.timer);
    s.timer = null;
  }

  // Close the previous socket so listeners never pile up
  if (s.sock) {
    try {
      s.sock.ev.removeAllListeners();
      s.sock.end(undefined);
    } catch {}
    s.sock = null;
  }

  const { state, saveCreds, version } = await loadSession(id);
  if (myGen !== s.gen) return;

  s.canPair = false;
  s.isOnline = false;

  // Once linked, connect as an Android device so view-once media arrives.
  // While linking it stays a web device, because pairing codes break on Android.
  const registered = !!state.creds?.registered;
  const canBeAndroid = typeof Browsers.android === 'function';
  const asAndroid = registered && canBeAndroid && DEVICE_IDENTITY !== 'web';

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: 'silent' }),
    printQRInTerminal: false,
    browser: asAndroid ? Browsers.android('13') : Browsers.ubuntu('Chrome'),
    version: version || (await getVersion()),
    qrTimeout: 120000
  });
  s.sock = sock;
  console.log(`[${id}] connecting as ${asAndroid ? 'an Android' : 'a web'} device`);

  for (const o of observers) {
    try {
      o.attach(sock, id, { baileys });
    } catch (err) {
      console.error(`[${id}] observer ${o.name} failed to start:`, err.message);
    }
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (myGen !== s.gen) return;

    if (qr) s.canPair = true; // socket is ready to hand out a pairing code

    if (connection === 'open') {
      s.status = 'connected';
      s.isOnline = true;
      s.canPair = false;
      s.pairingCode = null;
      s.retries = 0;
      console.log(`✅ [${id}] Bot connected!`);
      return;
    }

    if (connection === 'close') {
      s.isOnline = false;
      s.canPair = false;
      s.pairingCode = null;

      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[${id}] Connection closed (code ${code})`);

      // Unlinked from the phone: stop, and wait for a new pairing
      if (code === DisconnectReason.loggedOut) {
        s.status = 'logged out — pair again';
        return;
      }

      // Pairing window ran out and nothing was ever linked: don't loop forever
      if (!state.creds?.registered && code === DisconnectReason.timedOut) {
        s.status = 'waiting for pairing';
        return;
      }

      // Code 440: the same login is open somewhere else. Reconnecting would start a fight.
      if (code === DisconnectReason.connectionReplaced || code === 440) {
        s.status = 'stopped — another copy is using this number';
        console.log(`[${id}] connection replaced by another copy of the bot. Not reconnecting.`);
        return;
      }

      s.status = 'reconnecting...';

      // WhatsApp always restarts the connection once right after a new link (515)
      if (code === DisconnectReason.restartRequired) {
        s.retries = 0;
        scheduleReconnect(s, id, 300);
        return;
      }

      scheduleReconnect(s, id, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (myGen !== s.gen) return; // an older socket must never reply

    for (const msg of messages) {
      try {
        if (!msg.message) {
          if (msg.messageStubType) {
            console.log(`[${id}] empty message from ${msg.key.remoteJid} (stub ${msg.messageStubType})`);
          }
          continue;
        }

        if (msg.key?.remoteJid === 'status@broadcast') {
          await handleStatus(id, sock, msg);
          continue;
        }

        // Skip old messages that are not live
        const age = Date.now() / 1000 - Number(msg.messageTimestamp || 0);
        if (type !== 'notify' && age > MAX_AGE_SECS) continue;

        await handleMessage(sock, msg);
      } catch (err) {
        console.error(`[${id}] error handling message:`, err.message);
      }
    }
  });
}

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));

(async () => {
  await loadBaileys();
  app.listen(PORT, '0.0.0.0', () => console.log(`🌐 Web server running on port ${PORT}`));

  for (const id of SESSION_IDS) {
    botState.sessions[id].gen = 0;
    startBot(id).catch((err) => {
      console.error(`[${id}] startup failed:`, err.message);
      scheduleReconnect(botState.sessions[id], id, 5000);
    });
    await sleep(1000); // stagger so sockets don't all connect at once
  }
})();
const observer = require('./lib/observer');
observer.attach();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const P = require('pino');

const botState = require('./lib/state');
const { loadSession } = require('./lib/session');
const { handleMessage } = require('./lib/commands');

// ---------- Settings (all optional environment variables) ----------
const PORT = process.env.PORT || 3000;
const PAIR_KEY = process.env.PAIR_KEY || '';        // if set, the pairing form asks for it
const LOGS_TOKEN = process.env.LOGS_TOKEN || '';    // if set, /logs?token=... is required
const DEVICE_IDENTITY = process.env.DEVICE_IDENTITY || ''; // "web" turns off Android identity
const MAX_AGE_SECS = 30;                            // ignore old non-live messages

const SESSION_IDS = Object.keys(botState.sessions);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Works with Baileys 6.x (CommonJS) and 7.x (ESM only)
let baileys, makeWASocket, DisconnectReason, Browsers, fetchLatestBaileysVersion;
async function loadBaileys() {
  const ns = await import('@whiskeysockets/baileys');
  baileys = ns.default && typeof ns.default === 'object' ? ns.default : ns;
  makeWASocket = typeof baileys.default === 'function' ? baileys.default : baileys.makeWASocket;
  ({ DisconnectReason, Browsers, fetchLatestBaileysVersion } = baileys);
}

let cachedVersion = null;
async function getVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const { version, error } = await fetchLatestBaileysVersion();
    if (!error) cachedVersion = version;
    return version;
  } catch {
    return undefined;
  }
}

// ---------- Brute-force guard: 5 wrong keys per IP per 15 minutes ----------
const fails = new Map();
const tooManyFails = (ip) => {
  const f = fails.get(ip);
  return f && Date.now() - f.t < 15 * 60 * 1000 && f.n >= 5;
};
const recordFail = (ip) => {
  const f = fails.get(ip);
  if (!f || Date.now() - f.t >= 15 * 60 * 1000) fails.set(ip, { n: 1, t: Date.now() });
  else f.n++;
};

// ---------- Optional observers: any file in ./observers exporting attach(sock, id, tools) ----------
const observers = [];
const observersDir = path.join(__dirname, 'observers');
if (fs.existsSync(observersDir)) {
  for (const file of fs.readdirSync(observersDir).filter((f) => f.endsWith('.js'))) {
    try {
      const mod = require(path.join(observersDir, file));
      if (typeof mod.attach === 'function') observers.push({ name: file, attach: mod.attach });
    } catch (err) {
      console.error(`Could not load observer ${file}:`, err.message);
    }
  }
}
console.log(`Loaded ${observers.length} observer(s): ${observers.map((o) => o.name).join(', ') || 'none'}`);

// ---------- Web server ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false }));

const layout = (body) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;max-width:480px;margin:2rem auto;padding:0 1rem">${body}</body>`;

app.get('/', (req, res) => {
  const links = SESSION_IDS.map(
    (id) => `<li><a href="/${esc(id)}">${esc(id)}</a> — ${esc(botState.sessions[id].status)}</li>`
  ).join('');
  res.send(layout(`<h2>Bot Sessions</h2><ul>${links}</ul><p><a href="/logs">View logs</a></p>`));
});

app.get('/logs', (req, res) => {
  if (LOGS_TOKEN && req.query.token !== LOGS_TOKEN) return res.status(401).send('Unauthorized');
  res.type('text/plain').send(observer.getLogs() || 'No logs yet.');
});

// The pairing page polls this, so it updates by itself (needs the token it was given)
app.get('/:id/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const s = botState.sessions[req.params.id];
  if (!s || !s.token || req.query.token !== s.token) return res.json({ state: 'ended' });
  res.json({ state: s.isOnline ? 'online' : 'waiting' });
});

SESSION_IDS.forEach((id) => {
  app.get(`/${id}`, (req, res) => {
    const s = botState.sessions[id];
    if (s.status === 'connected') {
      return res.send(layout(`<h2>✅ ${esc(id)} is connected!</h2><p><a href="/">Back</a></p>`));
    }
    if (s.pairingCode) {
      const pretty = s.pairingCode.match(/.{1,4}/g)?.join('-') || s.pairingCode;
      return res.send(
        layout(`
        <h2>${esc(id)} pairing code</h2>
        <h1 style="letter-spacing:2px">${esc(pretty)}</h1>
        <p>Enter this in WhatsApp → Linked devices → Link with phone number. Do it fast.</p>
        <p id="st">Waiting for link…</p>
        <p><a href="/">Back</a></p>
        <script>
          const t = setInterval(async () => {
            try {
              const r = await (await fetch('/${esc(id)}/status?token=${esc(s.token || '')}')).json();
              if (r.state === 'online') { document.getElementById('st').textContent = '✅ Connected!'; clearInterval(t); }
              if (r.state === 'ended') { clearInterval(t); location.reload(); }
            } catch (e) {}
          }, 3000);
        </script>`)
      );
    }
    res.send(
      layout(`
      <h2>${esc(id)}: Enter WhatsApp number (country code, no + no spaces no leading 0)</h2>
      <form method="POST" action="/${esc(id)}/pair">
        <input name="number" placeholder="e.g. 254748548334" />
        ${PAIR_KEY ? '<input name="key" type="password" placeholder="Pair key" />' : ''}
        <button type="submit">Get Pairing Code</button>
      </form>
      <p><a href="/">Back</a></p>`)
    );
  });

  app.post(`/${id}/pair`, async (req, res) => {
    const ip = req.ip;
    if (tooManyFails(ip)) return res.status(429).send(layout('Too many wrong keys. Try again later.'));
    if (PAIR_KEY && req.body?.key !== PAIR_KEY) {
      recordFail(ip);
      return res.status(403).send(layout('❌ Wrong pair key. <a href="/' + esc(id) + '">Back</a>'));
    }

    const number = String(req.body.number || '').replace(/\D/g, '');
    if (!number) return res.status(400).send(layout('Enter your number with country code. <a href="/' + esc(id) + '">Back</a>'));

    const s = botState.sessions[id];
    if (s.status === 'connected') return res.redirect(`/${id}`);
    if (pairBusy) return res.status(429).send(layout('Another request is in progress. Wait a few seconds.'));

    pairBusy = true;
    try {
      // Fresh socket so the code gets its full lifetime
      await startBot(id);
      for (let i = 0; i < 40 && !s.canPair; i++) await sleep(500);
      if (!s.canPair || !s.sock) {
        return res.status(503).send(layout('Not ready yet. Wait 10 seconds and try again.'));
      }
      s.pairingCode = await s.sock.requestPairingCode(number);
      s.token = crypto.randomBytes(16).toString('hex');
    } catch (e) {
      return res.status(500).send(layout('Error generating code: ' + esc(e.message)));
    } finally {
      pairBusy = false;
    }
    res.redirect(`/${id}`);
  });
});

let pairBusy = false;

// ---------- Bot ----------
function scheduleReconnect(s, id, delay = 3000) {
  if (s.timer) return;
  // Wait longer after each failed try (3s, 6s, 12s ... up to 5 min)
  const wait = Math.min(delay * 2 ** (s.retries || 0), 5 * 60 * 1000);
  s.retries = (s.retries || 0) + 1;
  s.timer = setTimeout(() => {
    s.timer = null;
    startBot(id).catch((err) => {
      console.error(`[${id}] start failed, retrying:`, err.message);
      scheduleReconnect(s, id, 5000);
    });
  }, wait);
}

async function handleStatus(id, sock, msg) {
  if (msg.key.fromMe || !msg.key.participant) return;

  if (botState.autoViewStatus) {
    try {
      await sock.readMessages([msg.key]);
      console.log(`[${id}] Auto-viewed status from ${msg.key.participant}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-view status:`, err.message);
    }
  }

  if (botState.autoLikeStatus && botState.autoLikeEmojis?.length) {
    try {
      const emoji = botState.autoLikeEmojis[Math.floor(Math.random() * botState.autoLikeEmojis.length)];
      await sock.sendMessage(
        'status@broadcast',
        { react: { text: emoji, key: msg.key } },
        { statusJidList: [msg.key.participant, sock.user.id] }
      );
      console.log(`[${id}] Auto-liked status from ${msg.key.participant} with ${emoji}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-like status:`, err.message);
    }
  }
}

async function startBot(id) {
  const s = botState.sessions[id];
  s.gen = (s.gen || 0) + 1;
  const myGen = s.gen; // events from older sockets are ignored

  if (s.timer) {
    clearTimeout(s.timer);
    s.timer = null;
  }

  // Close the previous socket so listeners never pile up
  if (s.sock) {
    try {
      s.sock.ev.removeAllListeners();
      s.sock.end(undefined);
    } catch {}
    s.sock = null;
  }

  const { state, saveCreds, version } = await loadSession(id);
  if (myGen !== s.gen) return;

  s.canPair = false;
  s.isOnline = false;

  // Once linked, connect as an Android device so view-once media arrives.
  // While linking it stays a web device, because pairing codes break on Android.
  const registered = !!state.creds?.registered;
  const canBeAndroid = typeof Browsers.android === 'function';
  const asAndroid = registered && canBeAndroid && DEVICE_IDENTITY !== 'web';

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: 'silent' }),
    printQRInTerminal: false,
    browser: asAndroid ? Browsers.android('13') : Browsers.ubuntu('Chrome'),
    version: version || (await getVersion()),
    qrTimeout: 120000
  });
  s.sock = sock;
  console.log(`[${id}] connecting as ${asAndroid ? 'an Android' : 'a web'} device`);

  for (const o of observers) {
    try {
      o.attach(sock, id, { baileys });
    } catch (err) {
      console.error(`[${id}] observer ${o.name} failed to start:`, err.message);
    }
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (myGen !== s.gen) return;

    if (qr) s.canPair = true; // socket is ready to hand out a pairing code

    if (connection === 'open') {
      s.status = 'connected';
      s.isOnline = true;
      s.canPair = false;
      s.pairingCode = null;
      s.retries = 0;
      console.log(`✅ [${id}] Bot connected!`);
      return;
    }

    if (connection === 'close') {
      s.isOnline = false;
      s.canPair = false;
      s.pairingCode = null;

      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[${id}] Connection closed (code ${code})`);

      // Unlinked from the phone: stop, and wait for a new pairing
      if (code === DisconnectReason.loggedOut) {
        s.status = 'logged out — pair again';
        return;
      }

      // Pairing window ran out and nothing was ever linked: don't loop forever
      if (!state.creds?.registered && code === DisconnectReason.timedOut) {
        s.status = 'waiting for pairing';
        return;
      }

      // Code 440: the same login is open somewhere else. Reconnecting would start a fight.
      if (code === DisconnectReason.connectionReplaced || code === 440) {
        s.status = 'stopped — another copy is using this number';
        console.log(`[${id}] connection replaced by another copy of the bot. Not reconnecting.`);
        return;
      }

      s.status = 'reconnecting...';

      // WhatsApp always restarts the connection once right after a new link (515)
      if (code === DisconnectReason.restartRequired) {
        s.retries = 0;
        scheduleReconnect(s, id, 300);
        return;
      }

      scheduleReconnect(s, id, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (myGen !== s.gen) return; // an older socket must never reply

    for (const msg of messages) {
      try {
        if (!msg.message) {
          if (msg.messageStubType) {
            console.log(`[${id}] empty message from ${msg.key.remoteJid} (stub ${msg.messageStubType})`);
          }
          continue;
        }

        if (msg.key?.remoteJid === 'status@broadcast') {
          await handleStatus(id, sock, msg);
          continue;
        }

        // Skip old messages that are not live
        const age = Date.now() / 1000 - Number(msg.messageTimestamp || 0);
        if (type !== 'notify' && age > MAX_AGE_SECS) continue;

        await handleMessage(sock, msg);
      } catch (err) {
        console.error(`[${id}] error handling message:`, err.message);
      }
    }
  });
}

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));

(async () => {
  await loadBaileys();
  app.listen(PORT, '0.0.0.0', () => console.log(`🌐 Web server running on port ${PORT}`));

  for (const id of SESSION_IDS) {
    botState.sessions[id].gen = 0;
    startBot(id).catch((err) => {
      console.error(`[${id}] startup failed:`, err.message);
      scheduleReconnect(botState.sessions[id], id, 5000);
    });
    await sleep(1000); // stagger so sockets don't all connect at once
  }
})();
const observer = require('./lib/observer');
observer.attach();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const P = require('pino');

const botState = require('./lib/state');
const { loadSession } = require('./lib/session');
const { handleMessage } = require('./lib/commands');

// ---------- Settings (all optional environment variables) ----------
const PORT = process.env.PORT || 3000;
const PAIR_KEY = process.env.PAIR_KEY || '';        // if set, the pairing form asks for it
const LOGS_TOKEN = process.env.LOGS_TOKEN || '';    // if set, /logs?token=... is required
const DEVICE_IDENTITY = process.env.DEVICE_IDENTITY || ''; // "web" turns off Android identity
const MAX_AGE_SECS = 30;                            // ignore old non-live messages

const SESSION_IDS = Object.keys(botState.sessions);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Works with Baileys 6.x (CommonJS) and 7.x (ESM only)
let baileys, makeWASocket, DisconnectReason, Browsers, fetchLatestBaileysVersion;
async function loadBaileys() {
  const ns = await import('@whiskeysockets/baileys');
  baileys = ns.default && typeof ns.default === 'object' ? ns.default : ns;
  makeWASocket = typeof baileys.default === 'function' ? baileys.default : baileys.makeWASocket;
  ({ DisconnectReason, Browsers, fetchLatestBaileysVersion } = baileys);
}

let cachedVersion = null;
async function getVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const { version, error } = await fetchLatestBaileysVersion();
    if (!error) cachedVersion = version;
    return version;
  } catch {
    return undefined;
  }
}

// ---------- Brute-force guard: 5 wrong keys per IP per 15 minutes ----------
const fails = new Map();
const tooManyFails = (ip) => {
  const f = fails.get(ip);
  return f && Date.now() - f.t < 15 * 60 * 1000 && f.n >= 5;
};
const recordFail = (ip) => {
  const f = fails.get(ip);
  if (!f || Date.now() - f.t >= 15 * 60 * 1000) fails.set(ip, { n: 1, t: Date.now() });
  else f.n++;
};

// ---------- Optional observers: any file in ./observers exporting attach(sock, id, tools) ----------
const observers = [];
const observersDir = path.join(__dirname, 'observers');
if (fs.existsSync(observersDir)) {
  for (const file of fs.readdirSync(observersDir).filter((f) => f.endsWith('.js'))) {
    try {
      const mod = require(path.join(observersDir, file));
      if (typeof mod.attach === 'function') observers.push({ name: file, attach: mod.attach });
    } catch (err) {
      console.error(`Could not load observer ${file}:`, err.message);
    }
  }
}
console.log(`Loaded ${observers.length} observer(s): ${observers.map((o) => o.name).join(', ') || 'none'}`);

// ---------- Web server ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false }));

const layout = (body) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;max-width:480px;margin:2rem auto;padding:0 1rem">${body}</body>`;

app.get('/', (req, res) => {
  const links = SESSION_IDS.map(
    (id) => `<li><a href="/${esc(id)}">${esc(id)}</a> — ${esc(botState.sessions[id].status)}</li>`
  ).join('');
  res.send(layout(`<h2>Bot Sessions</h2><ul>${links}</ul><p><a href="/logs">View logs</a></p>`));
});

app.get('/logs', (req, res) => {
  if (LOGS_TOKEN && req.query.token !== LOGS_TOKEN) return res.status(401).send('Unauthorized');
  res.type('text/plain').send(observer.getLogs() || 'No logs yet.');
});

// The pairing page polls this, so it updates by itself (needs the token it was given)
app.get('/:id/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const s = botState.sessions[req.params.id];
  if (!s || !s.token || req.query.token !== s.token) return res.json({ state: 'ended' });
  res.json({ state: s.isOnline ? 'online' : 'waiting' });
});

SESSION_IDS.forEach((id) => {
  app.get(`/${id}`, (req, res) => {
    const s = botState.sessions[id];
    if (s.status === 'connected') {
      return res.send(layout(`<h2>✅ ${esc(id)} is connected!</h2><p><a href="/">Back</a></p>`));
    }
    if (s.pairingCode) {
      const pretty = s.pairingCode.match(/.{1,4}/g)?.join('-') || s.pairingCode;
      return res.send(
        layout(`
        <h2>${esc(id)} pairing code</h2>
        <h1 style="letter-spacing:2px">${esc(pretty)}</h1>
        <p>Enter this in WhatsApp → Linked devices → Link with phone number. Do it fast.</p>
        <p id="st">Waiting for link…</p>
        <p><a href="/">Back</a></p>
        <script>
          const t = setInterval(async () => {
            try {
              const r = await (await fetch('/${esc(id)}/status?token=${esc(s.token || '')}')).json();
              if (r.state === 'online') { document.getElementById('st').textContent = '✅ Connected!'; clearInterval(t); }
              if (r.state === 'ended') { clearInterval(t); location.reload(); }
            } catch (e) {}
          }, 3000);
        </script>`)
      );
    }
    res.send(
      layout(`
      <h2>${esc(id)}: Enter WhatsApp number (country code, no + no spaces no leading 0)</h2>
      <form method="POST" action="/${esc(id)}/pair">
        <input name="number" placeholder="e.g. 254748548334" />
        ${PAIR_KEY ? '<input name="key" type="password" placeholder="Pair key" />' : ''}
        <button type="submit">Get Pairing Code</button>
      </form>
      <p><a href="/">Back</a></p>`)
    );
  });

  app.post(`/${id}/pair`, async (req, res) => {
    const ip = req.ip;
    if (tooManyFails(ip)) return res.status(429).send(layout('Too many wrong keys. Try again later.'));
    if (PAIR_KEY && req.body?.key !== PAIR_KEY) {
      recordFail(ip);
      return res.status(403).send(layout('❌ Wrong pair key. <a href="/' + esc(id) + '">Back</a>'));
    }

    const number = String(req.body.number || '').replace(/\D/g, '');
    if (!number) return res.status(400).send(layout('Enter your number with country code. <a href="/' + esc(id) + '">Back</a>'));

    const s = botState.sessions[id];
    if (s.status === 'connected') return res.redirect(`/${id}`);
    if (pairBusy) return res.status(429).send(layout('Another request is in progress. Wait a few seconds.'));

    pairBusy = true;
    try {
      // Fresh socket so the code gets its full lifetime
      await startBot(id);
      for (let i = 0; i < 40 && !s.canPair; i++) await sleep(500);
      if (!s.canPair || !s.sock) {
        return res.status(503).send(layout('Not ready yet. Wait 10 seconds and try again.'));
      }
      s.pairingCode = await s.sock.requestPairingCode(number);
      s.token = crypto.randomBytes(16).toString('hex');
    } catch (e) {
      return res.status(500).send(layout('Error generating code: ' + esc(e.message)));
    } finally {
      pairBusy = false;
    }
    res.redirect(`/${id}`);
  });
});

let pairBusy = false;

// ---------- Bot ----------
function scheduleReconnect(s, id, delay = 3000) {
  if (s.timer) return;
  // Wait longer after each failed try (3s, 6s, 12s ... up to 5 min)
  const wait = Math.min(delay * 2 ** (s.retries || 0), 5 * 60 * 1000);
  s.retries = (s.retries || 0) + 1;
  s.timer = setTimeout(() => {
    s.timer = null;
    startBot(id).catch((err) => {
      console.error(`[${id}] start failed, retrying:`, err.message);
      scheduleReconnect(s, id, 5000);
    });
  }, wait);
}

async function handleStatus(id, sock, msg) {
  if (msg.key.fromMe || !msg.key.participant) return;

  if (botState.autoViewStatus) {
    try {
      await sock.readMessages([msg.key]);
      console.log(`[${id}] Auto-viewed status from ${msg.key.participant}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-view status:`, err.message);
    }
  }

  if (botState.autoLikeStatus && botState.autoLikeEmojis?.length) {
    try {
      const emoji = botState.autoLikeEmojis[Math.floor(Math.random() * botState.autoLikeEmojis.length)];
      await sock.sendMessage(
        'status@broadcast',
        { react: { text: emoji, key: msg.key } },
        { statusJidList: [msg.key.participant, sock.user.id] }
      );
      console.log(`[${id}] Auto-liked status from ${msg.key.participant} with ${emoji}`);
    } catch (err) {
      console.error(`[${id}] Failed to auto-like status:`, err.message);
    }
  }
}

async function startBot(id) {
  const s = botState.sessions[id];
  s.gen = (s.gen || 0) + 1;
  const myGen = s.gen; // events from older sockets are ignored

  if (s.timer) {
    clearTimeout(s.timer);
    s.timer = null;
  }

  // Close the previous socket so listeners never pile up
  if (s.sock) {
    try {
      s.sock.ev.removeAllListeners();
      s.sock.end(undefined);
    } catch {}
    s.sock = null;
  }

  const { state, saveCreds, version } = await loadSession(id);
  if (myGen !== s.gen) return;

  s.canPair = false;
  s.isOnline = false;

  // Once linked, connect as an Android device so view-once media arrives.
  // While linking it stays a web device, because pairing codes break on Android.
  const registered = !!state.creds?.registered;
  const canBeAndroid = typeof Browsers.android === 'function';
  const asAndroid = registered && canBeAndroid && DEVICE_IDENTITY !== 'web';

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: 'silent' }),
    printQRInTerminal: false,
    browser: asAndroid ? Browsers.android('13') : Browsers.ubuntu('Chrome'),
    version: version || (await getVersion()),
    qrTimeout: 120000
  });
  s.sock = sock;
  console.log(`[${id}] connecting as ${asAndroid ? 'an Android' : 'a web'} device`);

  for (const o of observers) {
    try {
      o.attach(sock, id, { baileys });
    } catch (err) {
      console.error(`[${id}] observer ${o.name} failed to start:`, err.message);
    }
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (myGen !== s.gen) return;

    if (qr) s.canPair = true; // socket is ready to hand out a pairing code

    if (connection === 'open') {
      s.status = 'connected';
      s.isOnline = true;
      s.canPair = false;
      s.pairingCode = null;
      s.retries = 0;
      console.log(`✅ [${id}] Bot connected!`);
      return;
    }

    if (connection === 'close') {
      s.isOnline = false;
      s.canPair = false;
      s.pairingCode = null;

      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[${id}] Connection closed (code ${code})`);

      // Unlinked from the phone: stop, and wait for a new pairing
      if (code === DisconnectReason.loggedOut) {
        s.status = 'logged out — pair again';
        return;
      }

      // Pairing window ran out and nothing was ever linked: don't loop forever
      if (!state.creds?.registered && code === DisconnectReason.timedOut) {
        s.status = 'waiting for pairing';
        return;
      }

      // Code 440: the same login is open somewhere else. Reconnecting would start a fight.
      if (code === DisconnectReason.connectionReplaced || code === 440) {
        s.status = 'stopped — another copy is using this number';
        console.log(`[${id}] connection replaced by another copy of the bot. Not reconnecting.`);
        return;
      }

      s.status = 'reconnecting...';

      // WhatsApp always restarts the connection once right after a new link (515)
      if (code === DisconnectReason.restartRequired) {
        s.retries = 0;
        scheduleReconnect(s, id, 300);
        return;
      }

      scheduleReconnect(s, id, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (myGen !== s.gen) return; // an older socket must never reply

    for (const msg of messages) {
      try {
        if (!msg.message) {
          if (msg.messageStubType) {
            console.log(`[${id}] empty message from ${msg.key.remoteJid} (stub ${msg.messageStubType})`);
          }
          continue;
        }

        if (msg.key?.remoteJid === 'status@broadcast') {
          await handleStatus(id, sock, msg);
          continue;
        }

        // Skip old messages that are not live
        const age = Date.now() / 1000 - Number(msg.messageTimestamp || 0);
        if (type !== 'notify' && age > MAX_AGE_SECS) continue;

        await handleMessage(sock, msg);
      } catch (err) {
        console.error(`[${id}] error handling message:`, err.message);
      }
    }
  });
}

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));

(async () => {
  await loadBaileys();
  app.listen(PORT, '0.0.0.0', () => console.log(`🌐 Web server running on port ${PORT}`));

  for (const id of SESSION_IDS) {
    botState.sessions[id].gen = 0;
    startBot(id).catch((err) => {
      console.error(`[${id}] startup failed:`, err.message);
      scheduleReconnect(botState.sessions[id], id, 5000);
    });
    await sleep(1000); // stagger so sockets don't all connect at once
  }
})();
