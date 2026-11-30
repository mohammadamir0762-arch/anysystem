'use strict';

/**
 * AnySystem desktop agent.
 *
 * Shows this computer's ID and password, asks the owner to accept each
 * incoming connection, streams the primary screen over WebRTC and applies
 * the remote mouse/keyboard input (only while a session is active and the
 * owner has control switched on).
 */

const {
  app, BrowserWindow, ipcMain, session, desktopCapturer, screen, systemPreferences, shell,
  powerSaveBlocker, protocol, net, dialog, nativeTheme,
} = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

/** Optional agent/config.json, bundled into installers: { "server": "wss://…/ws" }. */
function bundledConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}

const IS_MAC = process.platform === 'darwin';
const WEB_DIR = app.isPackaged ? path.join(process.resourcesPath, 'web') : path.join(__dirname, '..', 'web');
const DEFAULT_SERVER = process.env.ANYSYSTEM_SERVER || bundledConfig().server || 'ws://localhost:8080/ws';
const APP_ORIGIN = 'app://anysystem';

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let win = null;
let input = null;
let inputError = null;
let sessionActive = false;
let sleepBlocker = null;

function loadInput() {
  if (input || inputError) return input;
  try {
    input = require('./input');
  } catch (err) {
    inputError = err;
    console.error('[agent] could not load robotjs, remote control disabled:', err.message);
  }
  return input;
}

function fromOurWindow(event) {
  return !!win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
}

// ---------------------------------------------------------------------------
// macOS permissions
// ---------------------------------------------------------------------------

function permissions() {
  if (!IS_MAC) return { screen: 'granted', accessibility: true };
  return {
    screen: systemPreferences.getMediaAccessStatus('screen'),
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
  };
}

async function openSettings(kind) {
  if (!IS_MAC) return;
  if (kind === 'accessibility') {
    systemPreferences.isTrustedAccessibilityClient(true); // adds the app to the list + shows the prompt
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  } else if (kind === 'screen') {
    // Asking for sources registers the app in the Screen Recording list.
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  }
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

function setSession(active) {
  sessionActive = active;
  if (active) {
    if (sleepBlocker == null) sleepBlocker = powerSaveBlocker.start('prevent-display-sleep');
  } else {
    if (sleepBlocker != null) {
      powerSaveBlocker.stop(sleepBlocker);
      sleepBlocker = null;
    }
    if (input) input.releaseAll();
  }
  if (win) win.setTitle(active ? 'AnySystem Agent · sharing screen' : 'AnySystem Agent');
  if (IS_MAC && app.dock) app.dock.setBadge(active ? '●' : '');
}

function attention() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (IS_MAC) {
    app.focus({ steal: true });
    if (app.dock) app.dock.bounce('critical');
  } else {
    win.flashFrame(true);
  }
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

function createWindow() {
  win = new BrowserWindow({
    width: 460,
    height: 780,
    minWidth: 380,
    minHeight: 560,
    title: 'AnySystem Agent',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f1115' : '#f4f5f7',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // Keep WebRTC and input handling running while minimised.
      backgroundThrottling: false,
    },
  });

  win.loadURL(`${APP_ORIGIN}/host.html`);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${APP_ORIGIN}/host.html`)) event.preventDefault();
  });
  win.on('focus', () => win && win.flashFrame(false));
  win.on('close', (event) => {
    if (!sessionActive) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['End session and quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: 'A remote session is active.',
      detail: 'Quitting will disconnect the other person.',
    });
    if (choice === 1) event.preventDefault();
  });
  win.on('closed', () => {
    win = null;
  });
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => attention());

  app.whenReady().then(() => {
    // Serve ../web (or resources/web when packaged) as app://anysystem/...
    protocol.handle('app', (request) => {
      const url = new URL(request.url);
      if (url.host !== 'anysystem') return new Response('Not found', { status: 404 });
      let rel;
      try {
        rel = decodeURIComponent(url.pathname);
      } catch {
        return new Response('Bad request', { status: 400 });
      }
      const file = path.normalize(path.join(WEB_DIR, rel));
      if (!file.startsWith(WEB_DIR + path.sep)) return new Response('Forbidden', { status: 403 });
      return net.fetch(pathToFileURL(file).toString());
    });

    const ses = session.defaultSession;

    // Only what the page needs: screen capture and clipboard writes (Copy buttons).
    const ALLOWED = new Set(['display-capture', 'media', 'clipboard-sanitized-write']);
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      callback(ALLOWED.has(permission) && (details.requestingUrl || '').startsWith(APP_ORIGIN));
    });
    ses.setPermissionCheckHandler((wc, permission, origin) => ALLOWED.has(permission) && String(origin).startsWith(APP_ORIGIN));

    // getDisplayMedia() in the page shares the primary screen without a picker:
    // the owner already chose to share by clicking Accept.
    // callback(null) denies the request; getDisplayMedia() then rejects in the page.
    ses.setDisplayMediaRequestHandler((request, callback) => {
      if (!request.frame || !String(request.frame.url).startsWith(APP_ORIGIN)) return callback(null);
      desktopCapturer
        .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
        .then((sources) => {
          const primaryId = String(screen.getPrimaryDisplay().id);
          const source = sources.find((s) => s.display_id === primaryId) || sources[0];
          if (!source) console.error('[agent] no screen available to capture');
          callback(source ? { video: source } : null);
        })
        .catch((err) => {
          console.error('[agent] screen capture failed (is Screen Recording allowed?):', err);
          callback(null);
        });
    });

    ipcMain.handle('agent:get-config', () => ({
      defaultServer: DEFAULT_SERVER,
      platform: process.platform,
      version: app.getVersion(),
      control: !!loadInput(),
    }));
    ipcMain.handle('agent:permissions', () => permissions());
    ipcMain.handle('agent:open-settings', (event, kind) => (fromOurWindow(event) ? openSettings(kind) : undefined));
    ipcMain.on('agent:session', (event, active) => {
      if (fromOurWindow(event)) setSession(!!active);
    });
    ipcMain.on('agent:input', (event, msg) => {
      if (!fromOurWindow(event) || !sessionActive) return;
      const inp = loadInput();
      if (inp) inp.handle(msg);
    });
    ipcMain.on('agent:attention', (event) => {
      if (fromOurWindow(event)) attention();
    });

    loadInput();
    createWindow();
  });

  app.on('window-all-closed', () => app.quit());
}
