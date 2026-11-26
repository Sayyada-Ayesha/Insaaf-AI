'use strict';

const { app, BrowserWindow, Menu, shell, dialog, session } = require('electron');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const APP_ROOT = app.isPackaged
  ? path.join(process.resourcesPath, 'app')
  : path.resolve(__dirname, '..');

const IS_SMOKE_TEST = process.env.INSAAF_DESKTOP_SMOKE_TEST === '1';
const BLOCK_EXTERNAL_NET = process.env.INSAAF_DESKTOP_BLOCK_EXTERNAL === '1' || IS_SMOKE_TEST;

let mainWindow = null;
let backendChild = null;
let backendPort = null;
let backendLogs = [];
let blockedExternalUrls = [];
let isQuitting = false;

function appendLog(line) {
  const entry = `[${new Date().toISOString()}] ${String(line).trimEnd()}`;
  backendLogs.push(entry);
  if (backendLogs.length > 200) backendLogs.shift();
  try {
    const logDir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'desktop-backend.log'), entry + '\n', 'utf8');
  } catch {
    // Non-fatal if userData is not yet ready
  }
}

function findFreePort() {
  const explicit = Number(process.env.INSAAF_DESKTOP_PORT || 0);
  if (explicit > 0 && explicit < 65536) return Promise.resolve(explicit);
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 3001;
      srv.close(() => resolve(port));
    });
  });
}

function httpGetJson(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(body)); } catch { resolve({ raw: body }); }
        } else {
          reject(new Error(`HTTP ${res.statusCode}`));
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

async function waitForBackend(port, child, timeoutMs = 60000) {
  const start = Date.now();
  const healthUrl = `http://127.0.0.1:${port}/api/health`;
  while (Date.now() - start < timeoutMs) {
    if (child.exitCode !== null) {
      throw new Error(`Backend process exited early with code ${child.exitCode}`);
    }
    try {
      const health = await httpGetJson(healthUrl, 1500);
      return health;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error(`Backend did not respond on ${healthUrl} within ${timeoutMs}ms`);
}

function resolveOptionalHfCache() {
  if (process.env.HF_CACHE_DIR && fs.existsSync(process.env.HF_CACHE_DIR)) {
    return process.env.HF_CACHE_DIR;
  }
  const bundled = path.join(APP_ROOT, 'hf-cache');
  if (fs.existsSync(bundled)) return bundled;
  const externalBesideExe = path.join(path.dirname(process.execPath), 'hf-cache');
  if (fs.existsSync(externalBesideExe)) return externalBesideExe;
  return process.env.HF_CACHE_DIR || 'D:/hf-cache';
}

function startBackend(port) {
  const serverEntry = path.join(APP_ROOT, 'server', 'index.js');
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`Backend entry point not found: ${serverEntry}`);
  }
  const distIndex = path.join(APP_ROOT, 'dist', 'index.html');
  if (!fs.existsSync(distIndex)) {
    throw new Error(`Built frontend not found at ${distIndex}. Run "npm run build" first.`);
  }

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: process.env.NODE_ENV || 'production',
    PORT: String(port),
    AI_PROVIDER: 'insaaf',
    INSAF_MODEL_PROVIDER: 'deterministic',
    INSAAF_DESKTOP: '1',
    HF_CACHE_DIR: resolveOptionalHfCache()
  };

  appendLog(`Starting Insaaf AI backend on 127.0.0.1:${port} (cwd=${APP_ROOT})`);
  const child = spawn(process.execPath, [serverEntry], {
    cwd: APP_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  child.stdout.on('data', (d) => appendLog(`[stdout] ${d}`));
  child.stderr.on('data', (d) => appendLog(`[stderr] ${d}`));
  child.on('exit', (code, signal) => {
    appendLog(`Backend exited (code=${code}, signal=${signal})`);
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
      showErrorPage(mainWindow, `The local Insaaf AI backend stopped unexpectedly (code ${code}).`);
    }
  });

  return child;
}

function stopBackend() {
  if (!backendChild) return;
  const child = backendChild;
  backendChild = null;
  if (child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
      killer.unref();
    } catch {
      // ignore
    }
  }
}

function splashDataUrl() {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Insaaf AI — Starting</title>
<style>
  body { margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
         font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
         background: linear-gradient(145deg, #012e14 0%, #01411C 60%, #065f2a 100%); color: #fff; }
  .card { text-align: center; padding: 36px 44px; border-radius: 16px;
          background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.16); max-width: 420px; }
  .badge { display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 12px;
           background: rgba(255,255,255,0.15); margin-bottom: 14px; letter-spacing: 0.4px; }
  h1 { margin: 0 0 10px; font-size: 26px; font-weight: 700; }
  p { margin: 0; font-size: 14px; opacity: 0.9; line-height: 1.5; }
  .spinner { width: 32px; height: 32px; border: 3px solid rgba(255,255,255,0.25);
             border-top-color: #fff; border-radius: 50%; margin: 22px auto 0;
             animation: spin 0.9s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">OFFLINE PAKISTANI LEGAL ENGINE</div>
    <h1>Insaaf AI</h1>
    <p>Starting local legal corpus and RAG engine on this device…<br/>No internet connection required.</p>
    <div class="spinner"></div>
  </div>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function showErrorPage(win, message) {
  const tail = backendLogs.slice(-12).join('\n').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Insaaf AI — Startup Notice</title>
<style>
  body { margin: 0; padding: 36px; font-family: "Segoe UI", system-ui, sans-serif; background: #f8fafc; color: #0f172a; }
  .box { max-width: 680px; margin: 24px auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; }
  h1 { margin: 0 0 12px; font-size: 20px; color: #991b1b; }
  p { line-height: 1.5; font-size: 14px; }
  pre { background: #0f172a; color: #e2e8f0; padding: 14px; border-radius: 8px; overflow: auto; font-size: 12px; max-height: 260px; }
</style>
</head>
<body>
  <div class="box">
    <h1>Insaaf AI could not start the local legal engine</h1>
    <p>${String(message).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</p>
    <pre>${tail || '(no backend output captured)'}</pre>
  </div>
</body>
</html>`;
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function buildAppMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: () => { if (mainWindow) mainWindow.webContents.reload(); }
        },
        {
          label: 'Print Document',
          accelerator: 'CmdOrCtrl+P',
          click: () => { if (mainWindow) mainWindow.webContents.print(); }
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit Insaaf AI' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Desktop Runtime Status',
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'Insaaf AI Desktop Status',
              message: 'Insaaf AI Offline Desktop',
              detail: [
                `Local Engine URL: http://127.0.0.1:${backendPort || 'starting'}`,
                'Answer Engine: Insaaf AI Deterministic Owned Model (Offline)',
                `Corpus Root: ${path.join(APP_ROOT, 'rag')}`,
                `Log Folder: ${path.join(app.getPath('userData'), 'logs')}`,
                '',
                'Offline features: Legal Chat, Legal Agent, Drafting, Document Text Analysis, Law Library, Local History.',
                'Internet-only features: Firebase Sign-In / Cloud Sync, Scanned-Image OCR (unless traineddata cached), Browser Voice STT.'
              ].join('\n')
            });
          }
        },
        {
          label: 'Open Logs Folder',
          click: () => {
            const logDir = path.join(app.getPath('userData'), 'logs');
            fs.mkdirSync(logDir, { recursive: true });
            shell.openPath(logDir);
          }
        }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    show: !IS_SMOKE_TEST,
    title: 'Insaaf AI — Justice for All (Offline Desktop)',
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  // External links (e.g. pakistancode.gov.pk, bisp.gov.pk, hec.gov.pk) open in
  // the user's default OS browser instead of replacing the desktop app view.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const localOrigin = backendPort ? `http://127.0.0.1:${backendPort}` : '';
    if (localOrigin && url.startsWith(localOrigin)) {
      return { action: 'allow' };
    }
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    const localOrigin = backendPort ? `http://127.0.0.1:${backendPort}` : '';
    if (url.startsWith('data:') || url.startsWith('blob:')) return;
    if (localOrigin && url.startsWith(localOrigin)) return;
    if (/^https?:\/\//i.test(url)) {
      event.preventDefault();
      shell.openExternal(url).catch(() => {});
    }
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  win.loadURL(splashDataUrl());
  return win;
}

async function runSmokeTest(win, port) {
  const report = {
    desktopLaunched: true,
    port,
    health: null,
    uiTitle: null,
    uiRootChars: 0,
    offlineChatCheck: null,
    memoryMB: {}
  };

  report.health = await httpGetJson(`http://127.0.0.1:${port}/api/health`, 3000);
  report.uiTitle = await win.webContents.executeJavaScript('document.title');
  report.uiRootChars = await win.webContents.executeJavaScript(
    '(document.getElementById("root")?.innerText || "").trim().length'
  );

  // Run live deterministic legal queries directly from the Electron renderer
  // against the managed local Express backend (verifying end-to-end UI->API):
  // 1) Pakistani tenancy (English), 2) Section 489-F (English), 3) Roman Urdu tenancy.
  report.offlineChatCheck = await win.webContents.executeJavaScript(`
    (async () => {
      async function ask(userQuery, preferredLanguage) {
        const res = await fetch('/api/ai/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userQuery, history: [], preferredLanguage })
        });
        const raw = await res.text();
        let text = '';
        let sources = [];
        let verdict = null;
        for (const line of raw.split('\\n')) {
          if (!line.startsWith('data: ')) continue;
          const payload = line.slice(6).trim();
          if (payload === '[DONE]') break;
          try {
            const j = JSON.parse(payload);
            if (typeof j.chunk === 'string') text += j.chunk;
            if (j.meta && Array.isArray(j.meta.sources)) sources = j.meta.sources;
            if (Array.isArray(j.sources)) sources = j.sources;
            if (j.evidence && j.evidence.verdict) verdict = j.evidence.verdict;
          } catch {}
        }
        return { status: res.status, verdict, sourceCount: sources.length, chars: text.length, text };
      }

      const tenancy = await ask(
        'Can my landlord kick me out of my rented house in Lahore without any notice?',
        'en'
      );
      const cheque489f = await ask(
        'What is the punishment under Section 489-F PPC for a dishonoured cheque in Pakistan?',
        'en'
      );
      const romanUrdu = await ask(
        'Mera kiraydaar 3 mahine se kiraya nahi de raha aur makan khali bhi nahi kar raha',
        'roman_urdu'
      );

      return {
        status: tenancy.status,
        verdict: tenancy.verdict,
        sourceCount: tenancy.sourceCount,
        hasPunjabAct: /Punjab Rented Premises Act/i.test(tenancy.text),
        hasDirectNo: /No — a landlord cannot lawfully force/i.test(tenancy.text),
        chars: tenancy.chars,
        preview: tenancy.text.slice(0, 220),
        tenancy: {
          status: tenancy.status,
          verdict: tenancy.verdict,
          sourceCount: tenancy.sourceCount,
          hasPunjabAct: /Punjab Rented Premises Act/i.test(tenancy.text),
          chars: tenancy.chars,
          preview: tenancy.text.slice(0, 200)
        },
        section489F: {
          status: cheque489f.status,
          verdict: cheque489f.verdict,
          sourceCount: cheque489f.sourceCount,
          has489F: /489-?F/i.test(cheque489f.text),
          chars: cheque489f.chars,
          preview: cheque489f.text.slice(0, 200)
        },
        romanUrdu: {
          status: romanUrdu.status,
          verdict: romanUrdu.verdict,
          sourceCount: romanUrdu.sourceCount,
          hasRelevantTerms: /kiray|rent|vacat|evict|khali/i.test(romanUrdu.text),
          chars: romanUrdu.chars,
          preview: romanUrdu.text.slice(0, 200)
        }
      };
    })()
  `);

  const appMetrics = app.getAppMetrics();
  const totalElectronKB = appMetrics.reduce((sum, m) => sum + ((m.memory && m.memory.workingSetSize) || 0), 0);
  let backendWorkingSetMB = null;
  if (process.platform === 'win32' && backendChild && backendChild.pid) {
    try {
      const tl = execFileSync('tasklist', ['/FI', `PID eq ${backendChild.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
      const m = tl.match(/"([\d,]+)\s*K"/);
      if (m) backendWorkingSetMB = Math.round(Number(m[1].replace(/,/g, '')) / 1024);
    } catch {
      // non-fatal
    }
  }
  const electronMB = Math.round(totalElectronKB / 1024);
  report.offlineIsolation = {
    externalRequestsBlocked: BLOCK_EXTERNAL_NET,
    blockedCount: blockedExternalUrls.length,
    blockedHosts: [...new Set(blockedExternalUrls.map((u) => {
      try { return new URL(u).hostname; } catch { return u; }
    }))]
  };
  report.memoryMB = {
    electronTotalWorkingSetMB: electronMB,
    backendWorkingSetMB,
    combinedTotalMB: backendWorkingSetMB !== null ? electronMB + backendWorkingSetMB : null,
    electronProcessCount: appMetrics.length
  };

  console.log('INSAAF_DESKTOP_SMOKE_RESULT=' + JSON.stringify(report));
  const passed = report.health && report.health.status === 'ok'
    && report.uiRootChars > 100
    && report.offlineChatCheck
    && report.offlineChatCheck.tenancy && report.offlineChatCheck.tenancy.status === 200 && report.offlineChatCheck.tenancy.hasPunjabAct
    && report.offlineChatCheck.section489F && report.offlineChatCheck.section489F.status === 200 && report.offlineChatCheck.section489F.has489F
    && report.offlineChatCheck.romanUrdu && report.offlineChatCheck.romanUrdu.status === 200 && report.offlineChatCheck.romanUrdu.hasRelevantTerms;

  isQuitting = true;
  stopBackend();
  app.exit(passed ? 0 : 1);
}

const gotLock = IS_SMOKE_TEST ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    if (BLOCK_EXTERNAL_NET) {
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        const u = details.url || '';
        const isLocal = u.startsWith('http://127.0.0.1')
          || u.startsWith('http://localhost')
          || u.startsWith('data:')
          || u.startsWith('blob:')
          || u.startsWith('devtools:')
          || u.startsWith('chrome-extension:');
        if (isLocal) {
          callback({ cancel: false });
        } else {
          blockedExternalUrls.push(u);
          callback({ cancel: true });
        }
      });
    }
    buildAppMenu();
    mainWindow = createWindow();

    try {
      backendPort = await findFreePort();
      backendChild = startBackend(backendPort);
      const health = await waitForBackend(backendPort, backendChild, 60000);
      appendLog(`Backend healthy on 127.0.0.1:${backendPort}: ${JSON.stringify(health)}`);
      const appUrl = `http://127.0.0.1:${backendPort}/`;
      await mainWindow.loadURL(appUrl);
      if (IS_SMOKE_TEST) {
        // Give React a moment to hydrate the initial route cleanly
        await new Promise((r) => setTimeout(r, 1500));
        await runSmokeTest(mainWindow, backendPort);
      }
    } catch (err) {
      appendLog(`Startup failure: ${err.message}`);
      if (IS_SMOKE_TEST) {
        console.error('INSAAF_DESKTOP_SMOKE_ERROR=' + err.message);
        isQuitting = true;
        stopBackend();
        app.exit(1);
        return;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        showErrorPage(mainWindow, err.message);
      }
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopBackend();
  });

  app.on('window-all-closed', () => {
    isQuitting = true;
    stopBackend();
    if (process.platform !== 'darwin') app.quit();
  });

  process.on('SIGINT', () => { isQuitting = true; stopBackend(); app.quit(); });
  process.on('SIGTERM', () => { isQuitting = true; stopBackend(); app.quit(); });
}

