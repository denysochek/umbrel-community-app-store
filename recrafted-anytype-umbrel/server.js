const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');

const DATA_DIR = '/data';
const CONFIG_PATH = path.join(DATA_DIR, 'client-config.yml');
const WEB_DATA_DIR = '/web-data';
const SETTINGS_PATH = path.join(WEB_DATA_DIR, 'settings.json');

try { fs.mkdirSync(WEB_DATA_DIR, { recursive: true }); } catch {}

function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')); }
  catch { return { pinHash: null, tailscaleHost: '' }; }
}

function writeSettings(s) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(s, null, 2));
}

function hashPin(pin) {
  return crypto.createHash('sha256').update(String(pin)).digest('hex');
}

function parseCookies(req) {
  const list = {};
  const rc = req.headers.cookie;
  if (rc) rc.split(';').forEach(c => {
    const parts = c.split('=');
    list[parts.shift().trim()] = decodeURI(parts.join('='));
  });
  return list;
}

function isAuthorized(req, settings) {
  if (!settings.pinHash) return true;
  const cookies = parseCookies(req);
  return cookies.anytype_auth === settings.pinHash;
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); }
    });
  });
}

function applyTailscale(config, tailscaleHost) {
  if (!config || !tailscaleHost) return config;
  const cleanHost = tailscaleHost.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!cleanHost) return config;
  return config.replace(/(\s*-\s*)([^\s:]+)(:33010|:33020)/g, function(m, p1, p2, p3) { return p1 + cleanHost + p3; });
}

function getDirSize(dir) {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) total += getDirSize(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    }
  } catch {}
  return total;
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function checkPort(host, port) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
    socket.connect(port, host);
  });
}

const HTML = `<!DOCTYPE html>
<html lang="uk">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Anytype Sync — Self-Hosted</title>
  <script src="https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js"></script>
  <style>
    :root {
      --bg: #ffffff;
      --bg-card: #f7f7f8;
      --bg-code: #f0f0f2;
      --text: #141414;
      --text-muted: #6e6e77;
      --border: #e5e5e8;
      --accent: #141414;
      --accent-text: #ffffff;
      --green: #16a34a;
      --green-bg: rgba(22, 163, 74, 0.12);
      --red: #dc2626;
      --red-bg: rgba(220, 38, 38, 0.12);
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bg: #121214;
        --bg-card: #1b1b1f;
        --bg-code: #232329;
        --text: #f4f4f6;
        --text-muted: #9a9aa6;
        --border: #2a2a32;
        --accent: #ffffff;
        --accent-text: #121214;
        --green: #4ade80;
        --green-bg: rgba(74, 222, 128, 0.14);
        --red: #f87171;
        --red-bg: rgba(248, 113, 113, 0.14);
      }
    }
    [data-theme="dark"] {
      --bg: #121214;
      --bg-card: #1b1b1f;
      --bg-code: #232329;
      --text: #f4f4f6;
      --text-muted: #9a9aa6;
      --border: #2a2a32;
      --accent: #ffffff;
      --accent-text: #121214;
      --green: #4ade80;
      --green-bg: rgba(74, 222, 128, 0.14);
      --red: #f87171;
      --red-bg: rgba(248, 113, 113, 0.14);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      min-height: 100vh;
      padding: 24px 16px 48px;
      transition: background 0.2s, color 0.2s;
    }
    .container { max-width: 800px; margin: 0 auto; }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 24px;
      flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 14px; }
    .brand svg { width: 44px; height: 44px; border-radius: 12px; flex-shrink: 0; }
    .brand h1 { font-size: 1.35rem; font-weight: 700; letter-spacing: -0.02em; }
    .brand p { font-size: 0.875rem; color: var(--text-muted); }
    .controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .btn-ghost {
      background: var(--bg-card);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 7px 12px;
      border-radius: 10px;
      font-size: 0.85rem;
      font-weight: 500;
      cursor: pointer;
      transition: opacity 0.15s;
    }
    .btn-ghost:hover { opacity: 0.85; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 18px;
    }
    .stat-label { font-size: 0.8rem; color: var(--text-muted); margin-bottom: 6px; }
    .stat-value { font-size: 1.1rem; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.82rem;
      font-weight: 600;
    }
    .badge.ok { background: var(--green-bg); color: var(--green); }
    .badge.err { background: var(--red-bg); color: var(--red); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
    .section { margin-bottom: 20px; }
    .section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    .section-title { font-size: 1.05rem; font-weight: 600; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .btn-primary {
      background: var(--accent);
      color: var(--accent-text);
      border: none;
      padding: 9px 16px;
      border-radius: 10px;
      font-size: 0.875rem;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .btn-primary:hover { opacity: 0.9; }
    .input-row { display: flex; gap: 8px; flex-wrap: wrap; }
    input[type="text"], input[type="password"] {
      flex: 1;
      min-width: 200px;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 9px 12px;
      border-radius: 10px;
      font-size: 0.9rem;
      outline: none;
    }
    input:focus { border-color: var(--text-muted); }
    pre {
      background: var(--bg-code);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.8rem;
      overflow-x: auto;
      max-height: 260px;
      color: var(--text);
    }
    .qr-box {
      display: none;
      margin-top: 14px;
      padding: 16px;
      background: #ffffff;
      border-radius: 12px;
      width: fit-content;
      border: 1px solid var(--border);
    }
    .qr-box.visible { display: block; }
    ol { padding-left: 20px; color: var(--text-muted); font-size: 0.92rem; }
    ol li { margin-bottom: 8px; }
    ol li strong { color: var(--text); }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.55);
      backdrop-filter: blur(4px);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 100;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 24px;
      width: 100%;
      max-width: 360px;
    }
    .modal h2 { font-size: 1.15rem; margin-bottom: 8px; }
    .modal p { font-size: 0.85rem; color: var(--text-muted); margin-bottom: 14px; }
    .modal-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 14px; }
    .lock-screen {
      max-width: 360px;
      margin: 80px auto;
      text-align: center;
    }
    .hidden { display: none !important; }
    footer {
      margin-top: 28px;
      text-align: center;
      font-size: 0.8rem;
      color: var(--text-muted);
    }
    footer a { color: var(--text); text-decoration: underline; }
  </style>
</head>
<body>
  <div id="lockScreen" class="card lock-screen hidden">
    <h2 style="margin-bottom:8px" data-i18n="lockTitle">Введіть 6-значний PIN</h2>
    <p style="font-size:0.85rem;color:var(--text-muted);margin-bottom:16px" data-i18n="lockSub">Доступ до панелі Anytype Sync захищено</p>
    <input type="password" id="unlockPinInput" maxlength="6" inputmode="numeric" placeholder="••••••" style="text-align:center;font-size:1.25rem;letter-spacing:0.3em;width:100%;margin-bottom:12px" />
    <div id="unlockErr" style="color:var(--red);font-size:0.82rem;margin-bottom:10px;display:none" data-i18n="pinWrong">Невірний PIN-код</div>
    <button class="btn-primary" style="width:100%;justify-content:center" onclick="unlockApp()" data-i18n="unlockBtn">Розблокувати</button>
  </div>

  <div id="mainApp" class="container hidden">
    <header>
      <div class="brand">
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path d="M113.8 0h284.4C461.1 0 512 50.9 512 113.8v284.4C512 461 461.1 512 398.2 512H113.8C50.9 512 0 461.1 0 398.2V113.8C0 50.9 50.9 0 113.8 0"/><linearGradient id="a" x1="177.352" x2="325.524" y1="346.31" y2="715.234" gradientTransform="translate(0 -278)" gradientUnits="userSpaceOnUse"><stop offset=".5" style="stop-color:#fff"/><stop offset=".664" style="stop-color:#ffedbe"/><stop offset=".839" style="stop-color:#ffbcc3"/></linearGradient><path d="M334.2 163.6v-64H135.3v64zm0 0v248.9h64V163.6zM202.7 412.4c56.9 0 103.1-46.2 103.1-103.1s-46.2-103.1-103.1-103.1S99.6 252.4 99.6 309.3s46.1 103.1 103.1 103.1" style="fill-rule:evenodd;clip-rule:evenodd;fill:url(#a)"/></svg>
        <div>
          <h1 data-i18n="title">Anytype Sync</h1>
          <p data-i18n="subtitle">Локальний сервер синхронізації (any-sync-bundle)</p>
        </div>
      </div>
      <div class="controls">
        <button class="btn-ghost" id="pinBtn" onclick="openPinModal()" data-i18n="setPinBtn">🔒 PIN</button>
        <button class="btn-ghost" id="langBtn" onclick="toggleLang()">EN</button>
        <button class="btn-ghost" id="themeBtn" onclick="toggleTheme()">🌓</button>
      </div>
    </header>

    <div class="grid">
      <div class="card">
        <div class="stat-label" data-i18n="statusLabel">Статус вузла</div>
        <div class="stat-value" id="statusBadge"><span class="badge">...</span></div>
      </div>
      <div class="card">
        <div class="stat-label" data-i18n="portsLabel">Порти синхронізації</div>
        <div class="stat-value">33010 (TCP) · 33020 (UDP)</div>
      </div>
      <div class="card">
        <div class="stat-label" data-i18n="storageLabel">Розмір сховища (/data)</div>
        <div class="stat-value" id="storageSize">...</div>
      </div>
    </div>

    <div class="card section">
      <div class="section-header">
        <div class="section-title" data-i18n="tsTitle">Tailscale / Віддалений доступ</div>
      </div>
      <p style="font-size:0.85rem;color:var(--text-muted);margin-bottom:10px" data-i18n="tsDesc">Вкажіть ваш Tailscale IP або MagicDNS (напр. umbrel.tail1234.ts.net), щоб client-config.yml одразу працював віддалено:</p>
      <div class="input-row">
        <input type="text" id="tsInput" placeholder="100.x.y.z або umbrel.tailnet.ts.net" />
        <button class="btn-primary" onclick="saveTailscale()" data-i18n="saveBtn">Зберегти</button>
      </div>
    </div>

    <div class="card section">
      <div class="section-header">
        <div class="section-title" data-i18n="configTitle">Конфігурація клієнта (client-config.yml)</div>
        <div class="actions">
          <button class="btn-ghost" onclick="toggleQR()" id="qrBtn" data-i18n="qrBtn">QR-код</button>
          <button class="btn-ghost" onclick="copyConfig()" id="copyBtn" data-i18n="copyBtn">Копіювати</button>
          <a class="btn-primary" href="/api/config/download" download="client-config.yml" data-i18n="downloadBtn">Завантажити .yml</a>
        </div>
      </div>
      <pre id="configPreview">Loading...</pre>
      <div id="qrBox" class="qr-box"></div>
    </div>

    <div class="card section">
      <div class="section-header">
        <div class="section-title" data-i18n="guideTitle">Як підключити клієнт Anytype</div>
      </div>
      <ol>
        <li data-i18n="step1">Завантажте файл <strong>client-config.yml</strong> кнопкою вище (або відскануйте QR).</li>
        <li data-i18n="step2">Відкрийте <strong>Anytype</strong> на комп'ютері (Mac/Windows/Linux) або смартфоні (iOS/Android).</li>
        <li data-i18n="step3">На екрані входу або в налаштуваннях мережі виберіть <strong>Self-hosted</strong> та імпортуйте завантажений файл.</li>
      </ol>
    </div>

    <footer>
      <span data-i18n="footer">Працює на базі</span>
      <a href="https://github.com/grishy/any-sync-bundle" target="_blank">any-sync-bundle</a> ·
      <a href="https://tech.anytype.io/how-to/self-hosting" target="_blank">Anytype Docs</a>
    </footer>
  </div>

  <div id="pinModal" class="modal-backdrop">
    <div class="modal">
      <h2 data-i18n="pinModalTitle">6-значний PIN-код</h2>
      <p data-i18n="pinModalDesc">Введіть 6 цифр для захисту панелі (або залиште порожнім, щоб вимкнути).</p>
      <input type="password" id="newPinInput" maxlength="6" inputmode="numeric" placeholder="000000" style="width:100%;text-align:center;font-size:1.2rem;letter-spacing:0.25em" />
      <div class="modal-actions">
        <button class="btn-ghost" onclick="closePinModal()" data-i18n="cancelBtn">Скасувати</button>
        <button class="btn-primary" onclick="savePin()" data-i18n="saveBtn">Зберегти</button>
      </div>
    </div>
  </div>

  <script>
    const i18n = {
      uk: {
        title: 'Anytype Sync',
        subtitle: 'Локальний сервер синхронізації (any-sync-bundle)',
        setPinBtn: '🔒 PIN',
        statusLabel: 'Статус вузла',
        portsLabel: 'Порти синхронізації',
        storageLabel: 'Розмір сховища (/data)',
        tsTitle: 'Tailscale / Віддалений доступ',
        tsDesc: 'Вкажіть ваш Tailscale IP або MagicDNS (напр. umbrel.tail1234.ts.net), щоб client-config.yml одразу працював віддалено:',
        saveBtn: 'Зберегти',
        configTitle: 'Конфігурація клієнта (client-config.yml)',
        qrBtn: 'QR-код',
        copyBtn: 'Копіювати',
        copiedBtn: 'Скопійовано!',
        downloadBtn: 'Завантажити .yml',
        guideTitle: 'Як підключити клієнт Anytype',
        step1: 'Завантажте файл <strong>client-config.yml</strong> кнопкою вище (або відскануйте QR).',
        step2: 'Відкрийте <strong>Anytype</strong> на комп\\'ютері (Mac/Windows/Linux) або смартфоні (iOS/Android).',
        step3: 'На екрані входу або в налаштуваннях мережі виберіть <strong>Self-hosted</strong> та імпортуйте завантажений файл.',
        footer: 'Працює на базі',
        online: 'Онлайн',
        offline: 'Офлайн',
        noConfig: 'Файл client-config.yml ще не згенеровано. Зачекайте кілька секунд і оновіть сторінку.',
        lockTitle: 'Введіть 6-значний PIN',
        lockSub: 'Доступ до панелі Anytype Sync захищено',
        pinWrong: 'Невірний PIN-код',
        unlockBtn: 'Розблокувати',
        pinModalTitle: '6-значний PIN-код',
        pinModalDesc: 'Введіть 6 цифр для захисту панелі (або залиште порожнім, щоб вимкнути).',
        cancelBtn: 'Скасувати'
      },
      en: {
        title: 'Anytype Sync',
        subtitle: 'Self-hosted synchronization node (any-sync-bundle)',
        setPinBtn: '🔒 PIN',
        statusLabel: 'Node Status',
        portsLabel: 'Sync Ports',
        storageLabel: 'Storage Used (/data)',
        tsTitle: 'Tailscale / Remote Access',
        tsDesc: 'Enter your Tailscale IP or MagicDNS (e.g. umbrel.tail1234.ts.net) so client-config.yml works remotely:',
        saveBtn: 'Save',
        configTitle: 'Client Configuration (client-config.yml)',
        qrBtn: 'QR Code',
        copyBtn: 'Copy',
        copiedBtn: 'Copied!',
        downloadBtn: 'Download .yml',
        guideTitle: 'How to connect Anytype client',
        step1: 'Download <strong>client-config.yml</strong> using the button above (or scan QR).',
        step2: 'Open <strong>Anytype</strong> on Desktop (Mac/Windows/Linux) or Mobile (iOS/Android).',
        step3: 'On the login screen or Network settings, choose <strong>Self-hosted</strong> and import the downloaded file.',
        footer: 'Powered by',
        online: 'Online',
        offline: 'Offline',
        noConfig: 'client-config.yml is not generated yet. Wait a few seconds and refresh.',
        lockTitle: 'Enter 6-digit PIN',
        lockSub: 'Anytype Sync dashboard is protected',
        pinWrong: 'Invalid PIN code',
        unlockBtn: 'Unlock',
        pinModalTitle: '6-digit PIN code',
        pinModalDesc: 'Enter 6 digits to protect the dashboard (or leave empty to disable).',
        cancelBtn: 'Cancel'
      }
    };

    let lang = localStorage.getItem('anytype_lang') || (navigator.language.startsWith('uk') ? 'uk' : 'en');
    let theme = localStorage.getItem('anytype_theme') || 'auto';
    let rawConfig = '';

    function applyTheme() {
      if (theme === 'auto') document.documentElement.removeAttribute('data-theme');
      else document.documentElement.setAttribute('data-theme', theme);
      document.getElementById('themeBtn').textContent = theme === 'dark' ? '🌙' : theme === 'light' ? '☀️' : '🌓';
    }

    function toggleTheme() {
      theme = theme === 'auto' ? 'dark' : theme === 'dark' ? 'light' : 'auto';
      localStorage.setItem('anytype_theme', theme);
      applyTheme();
    }

    function applyLang() {
      const t = i18n[lang];
      document.documentElement.lang = lang;
      document.getElementById('langBtn').textContent = lang === 'uk' ? 'EN' : 'UK';
      document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.getAttribute('data-i18n');
        if (t[key]) el.innerHTML = t[key];
      });
    }

    function toggleLang() {
      lang = lang === 'uk' ? 'en' : 'uk';
      localStorage.setItem('anytype_lang', lang);
      applyLang();
      loadStatus();
    }

    async function loadStatus() {
      const t = i18n[lang];
      try {
        const res = await fetch('/api/status');
        if (res.status === 401) {
          document.getElementById('lockScreen').classList.remove('hidden');
          document.getElementById('mainApp').classList.add('hidden');
          return;
        }
        document.getElementById('lockScreen').classList.add('hidden');
        document.getElementById('mainApp').classList.remove('hidden');
        const data = await res.json();
        document.getElementById('statusBadge').innerHTML = data.online
          ? '<span class="badge ok"><span class="dot"></span>' + t.online + '</span>'
          : '<span class="badge err"><span class="dot"></span>' + t.offline + '</span>';
        document.getElementById('storageSize').textContent = data.storageFormatted;
        if (document.activeElement !== document.getElementById('tsInput')) {
          document.getElementById('tsInput').value = data.tailscaleHost || '';
        }
        rawConfig = data.config || '';
        document.getElementById('configPreview').textContent = rawConfig || t.noConfig;
      } catch {}
    }

    async function unlockApp() {
      const pin = document.getElementById('unlockPinInput').value.trim();
      const res = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin })
      });
      if (res.ok) {
        document.getElementById('unlockErr').style.display = 'none';
        loadStatus();
      } else {
        document.getElementById('unlockErr').style.display = 'block';
      }
    }

    function openPinModal() { document.getElementById('pinModal').classList.add('open'); }
    function closePinModal() { document.getElementById('pinModal').classList.remove('open'); }

    async function savePin() {
      const pin = document.getElementById('newPinInput').value.trim();
      if (pin && !/^\d{6}$/.test(pin)) return alert('PIN must be 6 digits');
      await fetch('/api/pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin })
      });
      closePinModal();
      loadStatus();
    }

    async function saveTailscale() {
      const tailscaleHost = document.getElementById('tsInput').value.trim();
      await fetch('/api/tailscale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tailscaleHost })
      });
      loadStatus();
    }

    function toggleQR() {
      const box = document.getElementById('qrBox');
      if (box.classList.contains('visible')) {
        box.classList.remove('visible');
        return;
      }
      if (!rawConfig || typeof qrcode === 'undefined') return;
      const qr = qrcode(0, 'L');
      qr.addData(rawConfig);
      qr.make();
      box.innerHTML = qr.createImgTag(4, 8);
      box.classList.add('visible');
    }

    function copyConfig() {
      if (!rawConfig) return;
      navigator.clipboard.writeText(rawConfig).then(() => {
        const btn = document.getElementById('copyBtn');
        btn.textContent = i18n[lang].copiedBtn;
        setTimeout(() => { btn.textContent = i18n[lang].copyBtn; }, 1500);
      });
    }

    applyTheme();
    applyLang();
    loadStatus();
    setInterval(loadStatus, 10000);
  </script>
</body>
</html>`;

http.createServer(async (req, res) => {
  const settings = readSettings();

  if (req.url === '/api/auth' && req.method === 'POST') {
    const { pin } = await readBody(req);
    if (!settings.pinHash || hashPin(pin) === settings.pinHash) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'anytype_auth=' + (settings.pinHash || '') + '; Path=/; HttpOnly; SameSite=Lax'
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false }));
  }

  if (req.url.startsWith('/api/') && !isAuthorized(req, settings)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Unauthorized' }));
  }

  if (req.url === '/api/pin' && req.method === 'POST') {
    const { pin } = await readBody(req);
    settings.pinHash = pin ? hashPin(pin) : null;
    writeSettings(settings);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'anytype_auth=' + (settings.pinHash || '') + '; Path=/; HttpOnly; SameSite=Lax'
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.url === '/api/tailscale' && req.method === 'POST') {
    const { tailscaleHost } = await readBody(req);
    settings.tailscaleHost = (tailscaleHost || '').trim();
    writeSettings(settings);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.url === '/api/status') {
    const online = await checkPort('server', 33010);
    const storageBytes = getDirSize(DATA_DIR);
    let config = '';
    try { config = applyTailscale(fs.readFileSync(CONFIG_PATH, 'utf8'), settings.tailscaleHost); } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      online,
      storageBytes,
      storageFormatted: formatBytes(storageBytes),
      tailscaleHost: settings.tailscaleHost || '',
      config
    }));
  }

  if (req.url === '/api/config/download') {
    try {
      const config = applyTailscale(fs.readFileSync(CONFIG_PATH, 'utf8'), settings.tailscaleHost);
      res.writeHead(200, {
        'Content-Type': 'application/x-yaml; charset=utf-8',
        'Content-Disposition': 'attachment; filename="client-config.yml"'
      });
      return res.end(config);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('client-config.yml not found');
    }
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HTML);
}).listen(8080, '0.0.0.0', () => console.log('Web UI listening on 8080'));
