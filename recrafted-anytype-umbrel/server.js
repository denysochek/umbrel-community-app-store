const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execSync, exec } = require('child_process');

const DATA_DIR = '/data';
const CONFIG_PATH = path.join(DATA_DIR, 'client-config.yml');
const WEB_DATA_DIR = '/web-data';
const SETTINGS_PATH = path.join(WEB_DATA_DIR, 'settings.json');
const DEFAULT_BACKUP_DIR = '/backups';

try { fs.mkdirSync(WEB_DATA_DIR, { recursive: true }); } catch {}
try { fs.mkdirSync(DEFAULT_BACKUP_DIR, { recursive: true }); } catch {}

const DEFAULT_BACKUP_SETTINGS = {
  dir: DEFAULT_BACKUP_DIR,
  mode: 'off', // off | basic | medium | advanced
  basic: { interval: 'daily', time: '03:00', maxKeep: 5 },
  medium: { days: [1, 3, 5], time: '03:00', maxKeep: 7 },
  advanced: {
    days: {
      '1': { count: 1, times: ['03:00'] },
      '2': { count: 1, times: ['03:00'] },
      '3': { count: 1, times: ['03:00'] },
      '4': { count: 1, times: ['03:00'] },
      '5': { count: 7, times: ['09:00', '12:00', '15:00', '18:00', '21:00'] },
      '6': { count: 2, times: ['12:00', '20:00'] },
      '0': { count: 2, times: ['12:00', '20:00'] }
    }
  }
};

function readSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    if (!s.backup) s.backup = JSON.parse(JSON.stringify(DEFAULT_BACKUP_SETTINGS));
    return s;
  } catch {
    return {
      pinHash: null,
      tailscaleHost: '',
      backup: JSON.parse(JSON.stringify(DEFAULT_BACKUP_SETTINGS))
    };
  }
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

function getDiskInfo(targetPath) {
  try {
    const out = execSync('df -k ' + JSON.stringify(targetPath)).toString().trim().split('\n');
    const parts = out[out.length - 1].trim().split(/\s+/);
    const totalBytes = parseInt(parts[1], 10) * 1024;
    const availBytes = parseInt(parts[3], 10) * 1024;
    return { totalBytes: totalBytes || 0, freeBytes: availBytes || 0 };
  } catch {
    return { totalBytes: 0, freeBytes: 0 };
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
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

function getBackupDir(settings) {
  const dir = (settings.backup && settings.backup.dir) ? settings.backup.dir.trim() : DEFAULT_BACKUP_DIR;
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

function listBackups(dir) {
  try {
    return fs.readdirSync(dir)
      .filter(f => f.endsWith('.tar.gz'))
      .map(f => {
        const st = fs.statSync(path.join(dir, f));
        return { name: f, size: st.size, sizeFormatted: formatBytes(st.size), mtime: st.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return [];
  }
}

function rotateBackups(dir, maxKeep) {
  if (!maxKeep || maxKeep <= 0) return;
  const files = listBackups(dir);
  for (let i = maxKeep; i < files.length; i++) {
    try { fs.unlinkSync(path.join(dir, files[i].name)); } catch {}
  }
}

function createBackup(dir, maxKeep) {
  return new Promise((resolve, reject) => {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const filename = `anysync-backup-${stamp}.tar.gz`;
    const outPath = path.join(dir, filename);
    exec(`tar -czf ${JSON.stringify(outPath)} -C ${JSON.stringify(DATA_DIR)} .`, (err) => {
      if (err) return reject(err);
      rotateBackups(dir, maxKeep);
      resolve(filename);
    });
  });
}

let lastRunKey = '';
setInterval(() => {
  const settings = readSettings();
  const b = settings.backup;
  if (!b || b.mode === 'off') return;

  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const day = now.getDay(); // 0=Sun..6=Sat
  const runKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${hhmm}`;
  if (lastRunKey === runKey) return;

  const dir = getBackupDir(settings);
  let shouldRun = false;
  let maxKeep = 0;

  if (b.mode === 'basic') {
    maxKeep = Number(b.basic?.maxKeep || 5);
    const targetTime = b.basic?.time || '03:00';
    const interval = b.basic?.interval || 'daily';
    if (interval === 'hourly' && now.getMinutes() === 0) shouldRun = true;
    else if (interval === 'daily' && hhmm === targetTime) shouldRun = true;
    else if (interval === 'weekly' && day === 1 && hhmm === targetTime) shouldRun = true;
    else if (interval === 'monthly' && now.getDate() === 1 && hhmm === targetTime) shouldRun = true;
  } else if (b.mode === 'medium') {
    maxKeep = Number(b.medium?.maxKeep || 7);
    const days = Array.isArray(b.medium?.days) ? b.medium.days : [];
    if (days.includes(day) && hhmm === (b.medium?.time || '03:00')) shouldRun = true;
  } else if (b.mode === 'advanced') {
    const dayCfg = b.advanced?.days?.[String(day)];
    if (dayCfg && Number(dayCfg.count) > 0 && Array.isArray(dayCfg.times) && dayCfg.times.includes(hhmm)) {
      shouldRun = true;
      maxKeep = Number(dayCfg.count);
    }
  }

  if (shouldRun) {
    lastRunKey = runKey;
    createBackup(dir, maxKeep).catch(console.error);
  }
}, 20000);

const HTML = `<!DOCTYPE html>
<html lang="uk">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AnySync — Self-Hosted</title>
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
      --bar-notes: #f59e0b;
      --bar-backups: #9a3412;
      --bar-free: #e4e4e7;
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
        --bar-free: #3f3f46;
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
      --bar-free: #3f3f46;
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
    .container { max-width: 820px; margin: 0 auto; }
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
    .btn-ghost.active { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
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
    .input-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    input[type="text"], input[type="password"], input[type="number"], input[type="time"], select {
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 8px 12px;
      border-radius: 10px;
      font-size: 0.9rem;
      outline: none;
    }
    input[type="text"] { flex: 1; min-width: 200px; }
    input:focus, select:focus { border-color: var(--text-muted); }
    pre {
      background: var(--bg-code);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.8rem;
      overflow-x: auto;
      max-height: 240px;
      color: var(--text);
    }
    /* Storage Bar (Anytype style) */
    .storage-bar {
      display: flex;
      height: 10px;
      border-radius: 999px;
      overflow: hidden;
      background: var(--bar-free);
      margin: 14px 0 12px;
      gap: 2px;
    }
    .seg-notes { background: var(--bar-notes); min-width: 4px; border-radius: 999px; }
    .seg-backups { background: var(--bar-backups); min-width: 4px; border-radius: 999px; }
    .storage-big { font-size: 1.55rem; font-weight: 700; letter-spacing: -0.02em; }
    .storage-sub { font-size: 0.95rem; color: var(--text-muted); font-weight: 400; margin-left: 6px; }
    .legend { display: flex; gap: 18px; flex-wrap: wrap; margin-top: 12px; font-size: 0.85rem; color: var(--text-muted); }
    .legend-item { display: flex; align-items: center; gap: 8px; }
    .legend-pill { width: 16px; height: 4px; border-radius: 999px; }
    /* Backup UI */
    .tabs { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
    .day-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 0;
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .day-row:last-child { border-bottom: none; }
    .times-wrap { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; flex: 1; }
    .time-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: var(--bg);
      border: 1px solid var(--border);
      padding: 4px 8px;
      border-radius: 8px;
      font-size: 0.82rem;
    }
    .time-chip button { background: none; border: none; color: var(--red); cursor: pointer; font-weight: bold; }
    .backup-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 0;
      border-bottom: 1px solid var(--border);
      font-size: 0.88rem;
      flex-wrap: wrap;
    }
    .backup-item:last-child { border-bottom: none; }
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
    .lock-screen { max-width: 360px; margin: 80px auto; text-align: center; }
    .hidden { display: none !important; }
    footer { margin-top: 28px; text-align: center; font-size: 0.8rem; color: var(--text-muted); }
    footer a { color: var(--text); text-decoration: underline; }
  </style>
</head>
<body>
  <div id="lockScreen" class="card lock-screen hidden">
    <h2 style="margin-bottom:8px" data-i18n="lockTitle">Введіть 6-значний PIN</h2>
    <p style="font-size:0.85rem;color:var(--text-muted);margin-bottom:16px" data-i18n="lockSub">Доступ до панелі AnySync захищено</p>
    <input type="password" id="unlockPinInput" maxlength="6" inputmode="numeric" placeholder="••••••" style="text-align:center;font-size:1.25rem;letter-spacing:0.3em;width:100%;margin-bottom:12px" />
    <div id="unlockErr" style="color:var(--red);font-size:0.82rem;margin-bottom:10px;display:none" data-i18n="pinWrong">Невірний PIN-код</div>
    <button class="btn-primary" style="width:100%;justify-content:center" onclick="unlockApp()" data-i18n="unlockBtn">Розблокувати</button>
  </div>

  <div id="mainApp" class="container hidden">
    <header>
      <div class="brand">
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path d="M113.8 0h284.4C461.1 0 512 50.9 512 113.8v284.4C512 461 461.1 512 398.2 512H113.8C50.9 512 0 461.1 0 398.2V113.8C0 50.9 50.9 0 113.8 0"/><linearGradient id="a" x1="177.352" x2="325.524" y1="346.31" y2="715.234" gradientTransform="translate(0 -278)" gradientUnits="userSpaceOnUse"><stop offset=".5" style="stop-color:#fff"/><stop offset=".664" style="stop-color:#ffedbe"/><stop offset=".839" style="stop-color:#ffbcc3"/></linearGradient><path d="M334.2 163.6v-64H135.3v64zm0 0v248.9h64V163.6zM202.7 412.4c56.9 0 103.1-46.2 103.1-103.1s-46.2-103.1-103.1-103.1S99.6 252.4 99.6 309.3s46.1 103.1 103.1 103.1" style="fill-rule:evenodd;clip-rule:evenodd;fill:url(#a)"/></svg>
        <div>
          <h1>AnySync</h1>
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
    </div>

    <div class="card section">
      <div class="section-header">
        <div class="section-title" data-i18n="storageTitle">Сховище</div>
      </div>
      <div class="storage-bar">
        <div id="segNotes" class="seg-notes" style="width:1%"></div>
        <div id="segBackups" class="seg-backups" style="width:0%"></div>
      </div>
      <div>
        <span class="storage-big" id="storageUsed">0 B</span>
        <span class="storage-sub" id="storageTotal">...</span>
      </div>
      <div class="legend">
        <div class="legend-item"><span class="legend-pill" style="background:var(--bar-notes)"></span><span data-i18n="legNotes">Нотатки</span>: <strong id="legNotesVal">0 B</strong></div>
        <div class="legend-item"><span class="legend-pill" style="background:var(--bar-backups)"></span><span data-i18n="legBackups">Бекапи</span>: <strong id="legBackupsVal">0 B</strong></div>
        <div class="legend-item"><span class="legend-pill" style="background:var(--bar-free)"></span><span data-i18n="legFree">Вільний простір</span>: <strong id="legFreeVal">0 B</strong></div>
      </div>
    </div>

    <div class="card section">
      <div class="section-header">
        <div class="section-title" data-i18n="backupTitle">Резервне копіювання (Backups)</div>
        <button class="btn-primary" onclick="runBackupNow()" id="backupNowBtn" data-i18n="backupNowBtn">Зробити бекап зараз</button>
      </div>

      <div style="margin-bottom:14px">
        <div class="stat-label" data-i18n="backupDirLabel">Тека для збереження бекапів</div>
        <div class="input-row">
          <input type="text" id="backupDirInput" placeholder="/backups або /umbrel-home/AnySync-Backups" />
          <button class="btn-ghost" onclick="saveBackupSettings()" data-i18n="saveBtn">Зберегти</button>
        </div>
      </div>

      <div class="stat-label" data-i18n="backupModeLabel">Рівень автоматичного бекапу</div>
      <div class="tabs">
        <button class="btn-ghost" id="tab-off" onclick="setBackupMode('off')" data-i18n="modeOff">Вимкнено</button>
        <button class="btn-ghost" id="tab-basic" onclick="setBackupMode('basic')" data-i18n="modeBasic">Базовий</button>
        <button class="btn-ghost" id="tab-medium" onclick="setBackupMode('medium')" data-i18n="modeMedium">Середній</button>
        <button class="btn-ghost" id="tab-advanced" onclick="setBackupMode('advanced')" data-i18n="modeAdvanced">Максимальний</button>
      </div>

      <div id="pane-basic" class="hidden" style="margin-bottom:14px">
        <div class="input-row">
          <select id="basicInterval">
            <option value="hourly" data-i18n="intHourly">Щогодини</option>
            <option value="daily" data-i18n="intDaily">Щодня</option>
            <option value="weekly" data-i18n="intWeekly">Щотижня</option>
            <option value="monthly" data-i18n="intMonthly">Щомісяця</option>
          </select>
          <input type="time" id="basicTime" value="03:00" />
          <input type="number" id="basicMaxKeep" min="1" max="100" value="5" style="width:90px" title="Max backups" />
          <button class="btn-primary" onclick="saveBackupSettings()" data-i18n="saveBtn">Зберегти</button>
        </div>
      </div>

      <div id="pane-medium" class="hidden" style="margin-bottom:14px">
        <div class="tabs" id="mediumDays"></div>
        <div class="input-row">
          <input type="time" id="mediumTime" value="03:00" />
          <input type="number" id="mediumMaxKeep" min="1" max="100" value="7" style="width:90px" title="Max backups" />
          <button class="btn-primary" onclick="saveBackupSettings()" data-i18n="saveBtn">Зберегти</button>
        </div>
      </div>

      <div id="pane-advanced" class="hidden" style="margin-bottom:14px">
        <div id="advancedDays"></div>
        <div style="margin-top:10px">
          <button class="btn-primary" onclick="saveBackupSettings()" data-i18n="saveBtn">Зберегти розклад</button>
        </div>
      </div>

      <div class="stat-label" style="margin-top:12px" data-i18n="backupListLabel">Історія бекапів</div>
      <div id="backupList">...</div>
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
        subtitle: 'Локальний сервер синхронізації (any-sync-bundle)',
        setPinBtn: '🔒 PIN',
        statusLabel: 'Статус вузла',
        portsLabel: 'Порти синхронізації',
        storageTitle: 'Сховище',
        legNotes: 'Нотатки',
        legBackups: 'Бекапи',
        legFree: 'Вільний простір',
        usedOf: 'використано з',
        backupTitle: 'Резервне копіювання (Backups)',
        backupNowBtn: 'Зробити бекап зараз',
        backupDirLabel: 'Тека для збереження бекапів',
        backupModeLabel: 'Рівень автоматичного бекапу',
        modeOff: 'Вимкнено',
        modeBasic: 'Базовий',
        modeMedium: 'Середній',
        modeAdvanced: 'Максимальний',
        intHourly: 'Щогодини',
        intDaily: 'Щодня',
        intWeekly: 'Щотижня',
        intMonthly: 'Щомісяця',
        backupListLabel: 'Історія бекапів',
        noBackups: 'Бекапів ще немає',
        tsTitle: 'Tailscale / Віддалений доступ',
        tsDesc: 'Вкажіть ваш Tailscale IP або MagicDNS (напр. umbrel.tail1234.ts.net), щоб client-config.yml одразу працював віддалено:',
        saveBtn: 'Зберегти',
        configTitle: 'Конфігурація клієнта (client-config.yml)',
        qrBtn: 'QR-код',
        copyBtn: 'Копіювати',
        copiedBtn: 'Скопійовано!',
        downloadBtn: 'Завантажити .yml',
        footer: 'Працює на базі',
        online: 'Онлайн',
        offline: 'Офлайн',
        noConfig: 'Файл client-config.yml ще не згенеровано.',
        lockTitle: 'Введіть 6-значний PIN',
        lockSub: 'Доступ до панелі AnySync захищено',
        pinWrong: 'Невірний PIN-код',
        unlockBtn: 'Розблокувати',
        pinModalTitle: '6-значний PIN-код',
        pinModalDesc: 'Введіть 6 цифр для захисту панелі (або залиште порожнім, щоб вимкнути).',
        cancelBtn: 'Скасувати',
        days: ['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб']
      },
      en: {
        subtitle: 'Self-hosted synchronization node (any-sync-bundle)',
        setPinBtn: '🔒 PIN',
        statusLabel: 'Node Status',
        portsLabel: 'Sync Ports',
        storageTitle: 'Storage',
        legNotes: 'Notes',
        legBackups: 'Backups',
        legFree: 'Free space',
        usedOf: 'used of',
        backupTitle: 'Backups',
        backupNowBtn: 'Backup Now',
        backupDirLabel: 'Backup folder path',
        backupModeLabel: 'Automatic backup level',
        modeOff: 'Off',
        modeBasic: 'Basic',
        modeMedium: 'Medium',
        modeAdvanced: 'Advanced',
        intHourly: 'Hourly',
        intDaily: 'Daily',
        intWeekly: 'Weekly',
        intMonthly: 'Monthly',
        backupListLabel: 'Backup history',
        noBackups: 'No backups yet',
        tsTitle: 'Tailscale / Remote Access',
        tsDesc: 'Enter your Tailscale IP or MagicDNS (e.g. umbrel.tail1234.ts.net) so client-config.yml works remotely:',
        saveBtn: 'Save',
        configTitle: 'Client Configuration (client-config.yml)',
        qrBtn: 'QR Code',
        copyBtn: 'Copy',
        copiedBtn: 'Copied!',
        downloadBtn: 'Download .yml',
        footer: 'Powered by',
        online: 'Online',
        offline: 'Offline',
        noConfig: 'client-config.yml is not generated yet.',
        lockTitle: 'Enter 6-digit PIN',
        lockSub: 'AnySync dashboard is protected',
        pinWrong: 'Invalid PIN code',
        unlockBtn: 'Unlock',
        pinModalTitle: '6-digit PIN code',
        pinModalDesc: 'Enter 6 digits to protect the dashboard (or leave empty to disable).',
        cancelBtn: 'Cancel',
        days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
      }
    };

    let lang = localStorage.getItem('anytype_lang') || (navigator.language.startsWith('uk') ? 'uk' : 'en');
    let theme = localStorage.getItem('anytype_theme') || 'auto';
    let rawConfig = '';
    let backupCfg = null;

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
      if (backupCfg) renderBackupUI();
    }

    function toggleLang() {
      lang = lang === 'uk' ? 'en' : 'uk';
      localStorage.setItem('anytype_lang', lang);
      applyLang();
      loadStatus();
    }

    function setBackupMode(mode) {
      if (!backupCfg) return;
      backupCfg.mode = mode;
      renderBackupUI();
    }

    function renderBackupUI() {
      if (!backupCfg) return;
      const t = i18n[lang];
      ['off', 'basic', 'medium', 'advanced'].forEach(m => {
        document.getElementById('tab-' + m).classList.toggle('active', backupCfg.mode === m);
        const pane = document.getElementById('pane-' + m);
        if (pane) pane.classList.toggle('hidden', backupCfg.mode !== m);
      });

      document.getElementById('basicInterval').value = backupCfg.basic?.interval || 'daily';
      document.getElementById('basicTime').value = backupCfg.basic?.time || '03:00';
      document.getElementById('basicMaxKeep').value = backupCfg.basic?.maxKeep || 5;

      const medDays = document.getElementById('mediumDays');
      medDays.innerHTML = '';
      [1,2,3,4,5,6,0].forEach(d => {
        const btn = document.createElement('button');
        btn.className = 'btn-ghost' + ((backupCfg.medium?.days || []).includes(d) ? ' active' : '');
        btn.textContent = t.days[d];
        btn.onclick = () => {
          const arr = backupCfg.medium.days || [];
          const idx = arr.indexOf(d);
          if (idx >= 0) arr.splice(idx, 1); else arr.push(d);
          renderBackupUI();
        };
        medDays.appendChild(btn);
      });
      document.getElementById('mediumTime').value = backupCfg.medium?.time || '03:00';
      document.getElementById('mediumMaxKeep').value = backupCfg.medium?.maxKeep || 7;

      const adv = document.getElementById('advancedDays');
      adv.innerHTML = '';
      [1,2,3,4,5,6,0].forEach(d => {
        const key = String(d);
        if (!backupCfg.advanced.days[key]) backupCfg.advanced.days[key] = { count: 0, times: [] };
        const cfg = backupCfg.advanced.days[key];
        const row = document.createElement('div');
        row.className = 'day-row';

        const left = document.createElement('div');
        left.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:130px';
        left.innerHTML = '<strong style="width:28px">' + t.days[d] + '</strong>';
        const cntInput = document.createElement('input');
        cntInput.type = 'number';
        cntInput.min = 0;
        cntInput.max = 200;
        cntInput.value = cfg.count;
        cntInput.style.width = '70px';
        cntInput.onchange = (e) => { cfg.count = parseInt(e.target.value || '0', 10); };
        left.appendChild(cntInput);

        const right = document.createElement('div');
        right.className = 'times-wrap';
        (cfg.times || []).forEach((tm, idx) => {
          const chip = document.createElement('span');
          chip.className = 'time-chip';
          chip.innerHTML = tm + ' <button onclick="removeAdvTime(\\'' + key + '\\',' + idx + ')">×</button>';
          right.appendChild(chip);
        });

        const tIn = document.createElement('input');
        tIn.type = 'time';
        tIn.value = '12:00';
        const addBtn = document.createElement('button');
        addBtn.className = 'btn-ghost';
        addBtn.textContent = '+';
        addBtn.onclick = () => {
          if (!cfg.times) cfg.times = [];
          if (!cfg.times.includes(tIn.value)) cfg.times.push(tIn.value);
          renderBackupUI();
        };
        right.appendChild(tIn);
        right.appendChild(addBtn);

        row.appendChild(left);
        row.appendChild(right);
        adv.appendChild(row);
      });
    }

    function removeAdvTime(dayKey, idx) {
      backupCfg.advanced.days[dayKey].times.splice(idx, 1);
      renderBackupUI();
    }

    async function saveBackupSettings() {
      if (!backupCfg) return;
      backupCfg.dir = document.getElementById('backupDirInput').value.trim() || '/backups';
      backupCfg.basic.interval = document.getElementById('basicInterval').value;
      backupCfg.basic.time = document.getElementById('basicTime').value;
      backupCfg.basic.maxKeep = parseInt(document.getElementById('basicMaxKeep').value || '5', 10);
      backupCfg.medium.time = document.getElementById('mediumTime').value;
      backupCfg.medium.maxKeep = parseInt(document.getElementById('mediumMaxKeep').value || '7', 10);

      await fetch('/api/backups/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(backupCfg)
      });
      loadStatus();
    }

    async function runBackupNow() {
      const btn = document.getElementById('backupNowBtn');
      btn.disabled = true;
      await fetch('/api/backups/now', { method: 'POST' });
      btn.disabled = false;
      loadStatus();
    }

    async function deleteBackup(name) {
      await fetch('/api/backups/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: name })
      });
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

        const total = data.diskTotalBytes || 1;
        const notesPct = Math.max(0.8, (data.notesBytes / total) * 100);
        const backupsPct = data.backupsBytes > 0 ? Math.max(0.8, (data.backupsBytes / total) * 100) : 0;
        document.getElementById('segNotes').style.width = notesPct + '%';
        document.getElementById('segBackups').style.width = backupsPct + '%';
        document.getElementById('storageUsed').textContent = data.usedFormatted;
        document.getElementById('storageTotal').textContent = t.usedOf + ' ' + data.diskTotalFormatted;
        document.getElementById('legNotesVal').textContent = data.notesFormatted;
        document.getElementById('legBackupsVal').textContent = data.backupsFormatted;
        document.getElementById('legFreeVal').textContent = data.diskFreeFormatted;

        if (!backupCfg) {
          backupCfg = data.backupSettings;
          document.getElementById('backupDirInput').value = backupCfg.dir || '/backups';
          renderBackupUI();
        }

        const listEl = document.getElementById('backupList');
        if (!data.backups || data.backups.length === 0) {
          listEl.innerHTML = '<div style="color:var(--text-muted);font-size:0.88rem">' + t.noBackups + '</div>';
        } else {
          listEl.innerHTML = data.backups.map(b =>
            '<div class="backup-item"><span><strong>' + b.name + '</strong> · ' + b.sizeFormatted + '</span>' +
            '<div class="actions"><a class="btn-ghost" href="/api/backups/download?file=' + encodeURIComponent(b.name) + '">⬇</a>' +
            '<button class="btn-ghost" onclick="deleteBackup(\\'' + b.name + '\\')">🗑</button></div></div>'
          ).join('');
        }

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
      if (pin && !/^\\d{6}$/.test(pin)) return alert('PIN must be 6 digits');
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
  const urlObj = new URL(req.url, 'http://localhost');

  if (urlObj.pathname === '/api/auth' && req.method === 'POST') {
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

  if (urlObj.pathname.startsWith('/api/') && !isAuthorized(req, settings)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Unauthorized' }));
  }

  if (urlObj.pathname === '/api/pin' && req.method === 'POST') {
    const { pin } = await readBody(req);
    settings.pinHash = pin ? hashPin(pin) : null;
    writeSettings(settings);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'anytype_auth=' + (settings.pinHash || '') + '; Path=/; HttpOnly; SameSite=Lax'
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (urlObj.pathname === '/api/tailscale' && req.method === 'POST') {
    const { tailscaleHost } = await readBody(req);
    settings.tailscaleHost = (tailscaleHost || '').trim();
    writeSettings(settings);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (urlObj.pathname === '/api/backups/settings' && req.method === 'POST') {
    const body = await readBody(req);
    settings.backup = body;
    writeSettings(settings);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (urlObj.pathname === '/api/backups/now' && req.method === 'POST') {
    try {
      const dir = getBackupDir(settings);
      const file = await createBackup(dir, 0);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, file }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  if (urlObj.pathname === '/api/backups/delete' && req.method === 'POST') {
    const { file } = await readBody(req);
    const dir = getBackupDir(settings);
    const safeName = path.basename(file || '');
    try { fs.unlinkSync(path.join(dir, safeName)); } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (urlObj.pathname === '/api/backups/download') {
    const dir = getBackupDir(settings);
    const safeName = path.basename(urlObj.searchParams.get('file') || '');
    const full = path.join(dir, safeName);
    if (!fs.existsSync(full)) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': 'attachment; filename="' + safeName + '"'
    });
    return fs.createReadStream(full).pipe(res);
  }

  if (urlObj.pathname === '/api/status') {
    const online = await checkPort('server', 33010);
    const notesBytes = getDirSize(DATA_DIR);
    const backupDir = getBackupDir(settings);
    const backupsBytes = getDirSize(backupDir);
    const disk = getDiskInfo(DATA_DIR);
    let config = '';
    try { config = applyTailscale(fs.readFileSync(CONFIG_PATH, 'utf8'), settings.tailscaleHost); } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      online,
      notesBytes,
      notesFormatted: formatBytes(notesBytes),
      backupsBytes,
      backupsFormatted: formatBytes(backupsBytes),
      usedFormatted: formatBytes(notesBytes + backupsBytes),
      diskTotalBytes: disk.totalBytes,
      diskTotalFormatted: formatBytes(disk.totalBytes),
      diskFreeFormatted: formatBytes(disk.freeBytes),
      backupSettings: settings.backup,
      backups: listBackups(backupDir),
      tailscaleHost: settings.tailscaleHost || '',
      config
    }));
  }

  if (urlObj.pathname === '/api/config/download') {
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
}).listen(8080, '0.0.0.0', () => console.log('AnySync Web UI listening on 8080'));
