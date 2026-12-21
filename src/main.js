const { app, BrowserWindow, ClipboardItem, Menu, clipboard, dialog, ipcMain, screen, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { fileKind, isSupported, needsConversion, toFileUrl, fileVersion, dialogFilters } = require('./formats');
const { createDecoderPool } = require('./decoder-pool');
const { MIN_SIZE, clampBounds, defaultBounds, readState, writeState } = require('./window-state');
const video = require('./video');

const TITLE_BAR = { color: '#1a1d24', symbolColor: '#e8eaed', height: 44 }; // matches #toolbar in styles.css

let mainWindow = null;
let pendingOpenPath = null;
const decoder = createDecoderPool();

function pickPathFromArgv(argv) {
  // Skip the executable and (in dev) the app directory argument
  const args = argv.slice(app.isPackaged ? 1 : 2);
  for (const a of args) {
    if (a.startsWith('-')) continue;
    try {
      if (fs.statSync(a).isFile()) return path.resolve(a);
    } catch { /* not a file */ }
  }
  return null;
}

// ---------- window ----------

const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

// The resolution or scaling changed, or a monitor was unplugged: pull the window back inside the screen.
function keepWindowOnScreen() {
  if (!mainWindow || mainWindow.isMaximized() || mainWindow.isMinimized() || mainWindow.isFullScreen()) return;
  const bounds = mainWindow.getBounds();
  const wanted = clampBounds(bounds, screen.getDisplayMatching(bounds).workArea);
  if (Object.keys(wanted).some((k) => wanted[k] !== bounds[k])) mainWindow.setBounds(wanted);
}

function createWindow() {
  const saved = readState(stateFile());
  const bounds = saved.bounds
    ? clampBounds(saved.bounds, screen.getDisplayMatching(saved.bounds).workArea)
    : defaultBounds(screen.getPrimaryDisplay().workArea);

  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    backgroundColor: '#111318',
    // The toolbar is the title bar; Windows only draws the minimize/maximize/close buttons over its right end
    titleBarStyle: 'hidden',
    titleBarOverlay: TITLE_BAR,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (saved.maximized) mainWindow.maximize();
    mainWindow.show();
  });

  mainWindow.on('close', () => {
    writeState(stateFile(), { bounds: mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized() });
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  // The window only ever shows its own page
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());

  mainWindow.webContents.on('did-finish-load', () => {
    // Undo a UI zoom saved by versions that still had Ctrl +/- wired to it
    mainWindow.webContents.setZoomFactor(1);
    if (pendingOpenPath) {
      mainWindow.webContents.send('open-path', pendingOpenPath);
      pendingOpenPath = null;
    }
  });

  if (!app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') mainWindow.webContents.toggleDevTools();
    });
  }

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // The default menu is invisible here, but its shortcuts are not: Ctrl +/- would scale the whole UI
  Menu.setApplicationMenu(null);

  app.on('second-instance', (_event, argv) => {
    if (!mainWindow) return;
    const p = pickPathFromArgv(argv);
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    if (!p) return;
    if (mainWindow.webContents.isLoading()) pendingOpenPath = p;
    else mainWindow.webContents.send('open-path', p);
  });

  app.whenReady().then(() => {
    pendingOpenPath = pickPathFromArgv(process.argv);
    video.cleanStart();
    createWindow();
    screen.on('display-metrics-changed', keepWindowOnScreen);
    screen.on('display-removed', keepWindowOnScreen);
  });
}

app.on('window-all-closed', () => app.quit());

app.on('quit', () => {
  video.shutdown();
  decoder.terminate();
});

// window.close() in the page would skip the 'close' event that saves the window state
ipcMain.handle('window:close', () => mainWindow.close());

// ---------- IPC: files ----------

ipcMain.handle('dialog:open', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Open media file',
    properties: ['openFile'],
    filters: dialogFilters
  });
  return result.canceled ? null : result.filePaths[0] || null;
});

// Describes a file without decoding it; the renderer compares `version` with what it already has prepared.
ipcMain.handle('file:load', async (_event, filePath) => {
  const kind = fileKind(filePath);
  if (kind === 'unknown') throw new Error(`Unsupported format: ${path.extname(filePath) || '(no extension)'}`);
  const { version, size, modified } = await fileVersion(filePath);
  const type = kind === 'heif' || kind === 'tiff' ? 'raster' : kind;
  return {
    type,
    name: path.basename(filePath),
    path: filePath,
    version,
    size,
    modified,
    url: type === 'raster' ? null : toFileUrl(filePath, version),
    needsConversion: needsConversion(filePath)
  };
});

const decodeKey = (filePath, version) => `${filePath.toLowerCase()}|${version}`;

ipcMain.handle('file:decode', (_event, filePath, version, urgent) =>
  decoder.run(decodeKey(filePath, version), filePath, fileKind(filePath), { urgent }));

// The user moved to a file that is still waiting in the prefetch queue
ipcMain.handle('file:promote', (_event, filePath, version) => decoder.promote(decodeKey(filePath, version)));

ipcMain.handle('file:siblings', async (_event, filePath) => {
  const dir = path.dirname(filePath);
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return { files: [filePath], index: 0 };
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const files = entries
    .filter((e) => e.isFile() && isSupported(e.name))
    .map((e) => e.name)
    .sort(collator.compare)
    .map((name) => path.join(dir, name));
  let index = files.findIndex((f) => f.toLowerCase() === filePath.toLowerCase());
  if (index === -1) index = files.push(filePath) - 1;
  return { files, index };
});

ipcMain.handle('file:showInFolder', (_event, filePath) => shell.showItemInFolder(filePath));

ipcMain.handle('file:confirmTrash', async (_event, filePath) => {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['Move to Recycle Bin', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    title: 'OmniView',
    message: `Move "${path.basename(filePath)}" to the Recycle Bin?`
  });
  return response === 0;
});

// A video that was just playing stays locked for a moment after the page lets go of it
ipcMain.handle('file:trash', async (_event, filePath) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await shell.trashItem(filePath);
    } catch (err) {
      if (attempt === 10) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
});

ipcMain.handle('image:save', async (_event, { suggestedName, data, format }) => {
  const ext = format === 'jpeg' ? 'jpg' : 'png';
  const base = suggestedName.replace(/\.[^.]+$/, '');
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save as',
    defaultPath: `${base}.${ext}`,
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }]
  });
  if (result.canceled || !result.filePath) return null;
  await fsp.writeFile(result.filePath, data);
  return result.filePath;
});

ipcMain.handle('image:copy', (_event, png) =>
  clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]));

// ---------- IPC: video ----------

ipcMain.handle('video:info', (_event, filePath) => video.videoInfo(filePath));

ipcMain.handle('video:prepare', (event, filePath, mode = 'auto') =>
  video.prepare(filePath, mode, (progress) => {
    if (!event.sender.isDestroyed()) event.sender.send('video:progress', progress);
  }));

ipcMain.handle('video:cancel', () => video.cancel());
