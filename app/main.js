// EchoForge — main process: splash, window, storage, scanning, firmware checks, hardware probe, launching.
const { app, BrowserWindow, ipcMain, dialog, shell, nativeImage, globalShortcut, protocol } = require('electron');
// Covers and backgrounds reach the page as efimg:// addresses, so the browser caches and frees them like any web image.
// (They used to be sent as base64 text, which the page kept forever: browsing grew the window's memory by gigabytes.)
protocol.registerSchemesAsPrivileged([{ scheme: 'efimg', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' };
const quit = require('./quit');
const pauseMenu = require('./pausemenu');
const synopsis = require('./synopsis');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { tally, binProblem, recycleAll } = require('./recycle');
const appx = require('./appx');
const anyps5 = require('./anyps5');
const screens = require('./screens');
// Moves a game's window onto the game screen once it appears (app/winplace.ps1, run hidden for the first minute).
function placeOnGameScreen(pid, r) {
  const script = path.join(__dirname.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked'), 'winplace.ps1');
  if (!fs.existsSync(script)) return;
  try {
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script,
      '-ProcId', String(pid), '-X', String(r.x), '-Y', String(r.y), '-W', String(r.width), '-H', String(r.height)], { windowsHide: true, stdio: 'ignore' });
  } catch {}
}

const DATA_FILE = () => path.join(app.getPath('userData'), 'echoforge-data.json');
const ICON = path.join(__dirname, 'assets', 'icon.png');

let splash = null;
let win = null;
let running = null; // { child, gameId, started }

if (process.env.EF_PROFILE) app.setPath('userData', process.env.EF_PROFILE); // isolated test profile
const hue = require('./hue');
let finishing = false, finished = false, reopen = false; // see will-quit below
if (!app.requestSingleInstanceLock()) app.quit();
// Opening EchoForge again brings this window forward (it's checked first: a window that's gone can't be shown).
app.on('second-instance', () => { if (finishing) { reopen = true; return; } if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });

// Hardware acceleration can be turned off from Settings → Advanced (takes effect on restart).
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE(), 'utf8'));
  if (raw && raw.settings && raw.settings.disableGpu) app.disableHardwareAcceleration();
} catch { /* first run */ }

// Splash screen: Settings → Appearance → Splash screen. A style, a size, and optionally your own picture or video
// (copied into EchoForge's folder, so moving the original doesn't break it).
const SPLASH_STYLES = ['forge', 'cartridge', 'disc', 'orb', 'cube', 'neon', 'minimal', 'custom'];
const SPLASH_MEDIA = /\.(png|jpe?g|webp|gif|mp4|webm|m4v)$/i;
const splashDir = () => path.join(app.getPath('userData'), 'splash');
function splashSettings(o) {
  let st = o;
  if (!st) { try { st = JSON.parse(fs.readFileSync(DATA_FILE(), 'utf8')).settings || {}; } catch { st = {}; } }
  const file = typeof st.splashFile === 'string' ? path.join(splashDir(), path.basename(st.splashFile)) : '';
  let style = SPLASH_STYLES.includes(st.splash) ? st.splash : 'forge';
  if (style === 'custom' && !(file && SPLASH_MEDIA.test(file) && fs.existsSync(file))) style = 'forge';
  // 1920 × 1080 is the default. Settings saved before it existed (no splashSizeV) get it too.
  const size = st.splashSizeV === 2 && ['card', 'large', 'hd', 'full'].includes(st.splashSize) ? st.splashSize : 'hd';
  return { style, file: style === 'custom' ? file : '', size,
    min: Math.min(10, Math.max(1, Number(st.splashMin) || 2.4)), toEnd: st.splashToEnd !== false, sound: !!st.splashSound, fit: st.splashFit === 'contain' ? 'contain' : 'cover' };
}
// 1920 × 1080 (or the largest 16:9 that fits a smaller screen), centered on the game screen: the middle of three
// monitors, the middle part of one spanned across three, or else the main screen (app/screens.js). The intro and the
// main window both open there.
function hdBounds() {
  const { screen } = require('electron');
  const gs = screens.gameScreen(screen.getAllDisplays().map(d => d.bounds));
  const area = gs.multi ? gs.rect : screen.getPrimaryDisplay().bounds, k = Math.min(1, area.width / 1920, area.height / 1080);
  const width = Math.round(1920 * k), height = Math.round(1080 * k);
  return { x: Math.round(area.x + (area.width - width) / 2), y: Math.round(area.y + (area.height - height) / 2), width, height };
}
function openSplash(o) {
  const { screen } = require('electron');
  const area = screen.getPrimaryDisplay().bounds;
  const dims = o.size === 'full' ? { x: area.x, y: area.y, width: area.width, height: area.height }
    : o.size === 'hd' ? hdBounds()
    : o.size === 'large' ? { width: 980, height: 560 } : { width: 560, height: 380 };
  const w = new BrowserWindow({
    ...dims, frame: false, transparent: !['full', 'hd'].includes(o.size), backgroundColor: ['full', 'hd'].includes(o.size) ? '#000000' : undefined, resizable: false,
    alwaysOnTop: true, skipTaskbar: true, show: false, icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'splash-preload.js'), contextIsolation: true, sandbox: true, autoplayPolicy: 'no-user-gesture-required' }
  });
  const query = { style: o.style, size: o.size, fit: o.fit, sound: o.sound ? '1' : '0' };
  if (o.file) query.media = require('url').pathToFileURL(o.file).href;
  w.loadFile(path.join(__dirname, 'splash.html'), { query });
  w.once('ready-to-show', () => w.show());
  return w;
}
let splashOpts = null, splashMediaEnded = null;
function createSplash() {
  splashOpts = splashSettings();
  splash = openSplash(splashOpts);
}
// A video splash can play to its end (up to 15 s) before EchoForge opens.
const splashMediaDone = () => new Promise(res => { splashMediaEnded = res; setTimeout(res, 15000); });
ipcMain.on('splash:mediaEnd', () => { if (splashMediaEnded) splashMediaEnded(); });
ipcMain.handle('splash:pick', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a picture or video for the splash screen', properties: ['openFile'],
    filters: [{ name: 'Pictures and videos', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'm4v'] }] });
  if (r.canceled || !r.filePaths[0]) return { ok: false };
  const src = r.filePaths[0];
  if (!SPLASH_MEDIA.test(src)) return { ok: false, error: 'Choose a PNG, JPEG, WebP or GIF picture, or an MP4 or WebM video.' };
  const size = (await fsp.stat(src)).size;
  if (size > 300 * 1024 * 1024) return { ok: false, error: 'That file is over 300 MB. Choose a shorter video.' };
  await fsp.mkdir(splashDir(), { recursive: true });
  const name = 'custom-' + Date.now() + path.extname(src).toLowerCase();
  await fsp.copyFile(src, path.join(splashDir(), name));
  for (const f of await fsp.readdir(splashDir())) if (f !== name) await fsp.rm(path.join(splashDir(), f), { force: true }); // only the newest is kept
  return { ok: true, file: name, original: path.basename(src) };
});
let previewWin = null;
ipcMain.handle('splash:preview', async (_e, st) => {
  if (previewWin && !previewWin.isDestroyed()) previewWin.destroy();
  const o = splashSettings(st || {});
  const w = previewWin = openSplash(o);
  const video = o.file && /\.(mp4|webm|m4v)$/i.test(o.file);
  await new Promise(res => w.once('ready-to-show', res));
  await Promise.all([new Promise(r => setTimeout(r, Math.max(2400, o.min * 1000))), video && o.toEnd ? splashMediaDone() : null]);
  if (!w.isDestroyed()) { w.webContents.send('splash:done'); setTimeout(() => { if (!w.isDestroyed()) w.destroy(); }, 500); }
  return { ok: true, style: o.style };
});

function createMain() {
  win = new BrowserWindow({
    ...hdBounds(), minWidth: 1040, minHeight: 640, // opens at 1920 × 1080 every time
    frame: false, backgroundColor: '#0b0c10', show: false, icon: ICON,
    title: 'EchoForge',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  // Closing the main window quits EchoForge. Other windows (the in-game menu is a hidden one) would otherwise keep it
  // running unseen, and opening it again then found a window that no longer existed.
  win.on('closed', () => { win = null; app.quit(); });
  win.on('maximize', () => win.webContents.send('win:state', true));
  win.on('unmaximize', () => win.webContents.send('win:state', false));
  // Links never open inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  // The window only ever shows EchoForge: a dropped file or a link never replaces it (a dropped page would get its access).
  win.webContents.on('will-navigate', (e, url) => { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); });
}

app.whenReady().then(() => {
  // Only picture files are served, and only to EchoForge's own window.
  // With w=, a smaller copy is served (made once, kept in userData\thumbs): a 184-pixel card doesn't need a
  // 1920-pixel picture decoded in memory.
  protocol.handle('efimg', async req => {
    const q = new URL(req.url).searchParams, p = q.get('p') || '', w = Math.min(2000, parseInt(q.get('w'), 10) || 0);
    let type = IMAGE_TYPES[path.extname(p).toLowerCase()];
    if (!type || !path.isAbsolute(p)) return new Response(null, { status: 404 });
    const headers = t => ({ 'content-type': t, 'cache-control': 'max-age=31536000, immutable', 'access-control-allow-origin': '*' });
    try {
      if (w) {
        const thumb = await thumbOf(p, q.get('v') || '', w, type);
        if (thumb) return new Response(await fsp.readFile(thumb.file), { headers: headers(thumb.type) });
      }
      return new Response(await fsp.readFile(p), { headers: headers(type) });
    } catch { return new Response(null, { status: 404 }); }
  });
  createSplash();
  const shownAt = Date.now();
  createMain();
  // Renderer says when the library is loaded; the splash stays at least as long as Settings asks (2.4 s by default)
  // so the animation finishes, and a video splash can play to its end.
  const video = splashOpts.file && /\.(mp4|webm|m4v)$/i.test(splashOpts.file);
  const mediaDone = video && splashOpts.toEnd ? splashMediaDone() : Promise.resolve();
  ipcMain.once('app:ready', async () => {
    await mediaDone;
    const wait = Math.max(0, splashOpts.min * 1000 - (Date.now() - shownAt));
    setTimeout(() => {
      if (splash) { splash.webContents.send('splash:done'); }
      setTimeout(() => { if (splash) splash.destroy(); splash = null; win.show(); win.focus(); }, 450);
    }, wait);
  });
});
app.on('window-all-closed', () => app.quit());
// Closing EchoForge while the lights are still going back: finish that first, unseen, for up to 25 seconds. Opening
// EchoForge again in the meantime starts it as soon as that's done.
app.on('will-quit', e => {
  if (finished || !hue.mustFinish()) return;
  e.preventDefault(); if (finishing) return;
  finishing = true;
  hue.finish().finally(() => { finished = true; if (reopen) app.relaunch(); app.quit(); });
});

ipcMain.on('splash:status', (_e, msg) => { if (splash) splash.webContents.send('splash:status', msg); });

// Dev aid, from source only: EF_SNAP=<dir> saves screenshots (and the visible text) of the splash and main window, then quits.
// Screenshots fail while the display is off or locked; the .txt files are still written.
if (process.env.EF_SNAP && !app.isPackaged) {
  // Keep painting while covered by other windows, or captures come back as stale frames.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.whenReady().then(() => {
    const dir = process.env.EF_SNAP; fs.mkdirSync(dir, { recursive: true });
    const snap = async (wc, name) => {
      try { fs.writeFileSync(path.join(dir, name + '.png'), (await wc.capturePage()).toPNG()); } catch (e) { console.log('snap capture failed', name, e.message); }
      fs.writeFileSync(path.join(dir, name + '.txt'), String(await wc.executeJavaScript('document.body.innerText').catch(() => '')));
      const mem = app.getAppMetrics().filter(m => m.type === 'Tab').map(m => ({ pid: m.pid, workingSetMB: Math.round(m.memory.workingSetSize / 1024), privateMB: Math.round((m.memory.privateBytes || 0) / 1024) }));
      fs.writeFileSync(path.join(dir, name + '.mem.json'), JSON.stringify(mem));
    };
    setTimeout(() => { if (splash) snap(splash.webContents, 'splash'); }, 1900);
    setTimeout(async () => {
      await snap(win.webContents, 'main');
      if (process.env.EF_SNAP_JS) {
        for (const [i, js] of process.env.EF_SNAP_JS.split('|||').entries()) {
          await win.webContents.executeJavaScript(js).catch(e => console.log('snap js error', e.message));
          await new Promise(r => setTimeout(r, 900));
          await snap(win.webContents, `view${i + 1}`);
        }
      }
      app.exit(0);
    }, 5200);
  });
}

// ---------- storage ----------
// Library file: a copy is kept for each of the last 7 days. If the file is ever damaged (a power cut, a disk error),
// it's set aside as .damaged and the newest good copy is loaded, so the library is never replaced by an empty one.
const backupDir = () => path.join(app.getPath('userData'), 'library-backups');
async function readLibrary(file) { const raw = await fsp.readFile(file, 'utf8'); const d = JSON.parse(raw); if (!d || typeof d !== 'object' || !Array.isArray(d.games)) throw new Error('not a library'); return d; }
ipcMain.handle('store:load', async () => {
  const f = DATA_FILE();
  if (!fs.existsSync(f)) return null; // first run
  try { return await readLibrary(f); } catch {}
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try { await fsp.rename(f, f.replace(/\.json$/, `.damaged-${stamp}.json`)); } catch {}
  let copies = []; try { copies = (await fsp.readdir(backupDir())).filter(n => /^echoforge-data-\d{4}-\d\d-\d\d\.json$/.test(n)).sort().reverse(); } catch {}
  for (const n of copies) {
    try { const d = await readLibrary(path.join(backupDir(), n)); d.restoredFrom = n.slice(15, 25); return d; } catch {}
  }
  return { damaged: true, games: [] }; // nothing to restore: start fresh, but say so
});
let saveChain = Promise.resolve();
ipcMain.handle('store:save', (_e, data) => {
  // Write to a temp file, then rename: a crash mid-write never corrupts the library.
  saveChain = saveChain.then(async () => {
    const f = DATA_FILE(); const tmp = f + '.tmp';
    await fsp.mkdir(path.dirname(f), { recursive: true });
    // Once a day, the library as it was is copied before it's replaced; the last 7 copies are kept.
    const day = path.join(backupDir(), `echoforge-data-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(day) && fs.existsSync(f)) {
      try {
        await readLibrary(f); // only a good file is worth keeping
        await fsp.mkdir(backupDir(), { recursive: true }); await fsp.copyFile(f, day);
        const old = (await fsp.readdir(backupDir())).filter(n => /^echoforge-data-.*\.json$/.test(n)).sort().reverse().slice(7);
        for (const n of old) await fsp.rm(path.join(backupDir(), n), { force: true });
      } catch {}
    }
    const { restoredFrom, damaged, ...clean } = data || {};
    await fsp.writeFile(tmp, JSON.stringify(clean, null, 1));
    await fsp.rename(tmp, f);
    return true;
  }).catch(e => { console.error('save failed', e.message); return false; });
  return saveChain;
});
ipcMain.handle('store:export', async (_e, data) => {
  const r = await dialog.showSaveDialog(win, { title: 'Back up EchoForge', defaultPath: `echoforge-backup-${new Date().toISOString().slice(0, 10)}.json`, filters: [{ name: 'EchoForge backup', extensions: ['json'] }] });
  if (r.canceled) return false;
  await fsp.writeFile(r.filePath, JSON.stringify(data, null, 1)); return r.filePath;
});
// Skins (see app/skins.js): a .efskin file is JSON with colors and an optional picture, never code.
ipcMain.handle('skin:export', async (_e, data) => {
  const name = String((data && data.name) || 'skin').replace(/[^\w -]/g, '').trim() || 'skin';
  const r = await dialog.showSaveDialog(win, { title: 'Share this skin', defaultPath: `${name}.efskin`, filters: [{ name: 'EchoForge skin', extensions: ['efskin'] }] });
  if (r.canceled) return false;
  await fsp.writeFile(r.filePath, JSON.stringify({ echoforgeSkin: 1, ...data })); return r.filePath;
});
ipcMain.handle('skin:import', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Add a skin', properties: ['openFile'], filters: [{ name: 'EchoForge skin', extensions: ['efskin', 'json'] }] });
  if (r.canceled) return null;
  try {
    const st = await fsp.stat(r.filePaths[0]); if (st.size > 9e6) return { error: 'That file is too big to be a skin.' };
    const o = JSON.parse(await fsp.readFile(r.filePaths[0], 'utf8'));
    return o && o.echoforgeSkin ? o : { error: 'That file isn’t an EchoForge skin.' };
  } catch { return { error: 'That file isn’t an EchoForge skin.' }; }
});
// Saves a skin's picture into EchoForge's own folder: plain JPEG/PNG/WebP data only.
ipcMain.handle('skin:saveWall', async (_e, { id, data }) => {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(data || ''));
  if (!m || !/^[\w-]{1,40}$/.test(String(id || '')) || m[2].length > 8.2e6) return null;
  const dir = path.join(app.getPath('userData'), 'skins'); await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${id}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`);
  await fsp.writeFile(file, Buffer.from(m[2], 'base64')); return file;
});
ipcMain.handle('store:import', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Restore EchoForge backup', properties: ['openFile'], filters: [{ name: 'EchoForge backup', extensions: ['json'] }] });
  if (r.canceled) return null;
  return JSON.parse(await fsp.readFile(r.filePaths[0], 'utf8'));
});

// ---------- dialogs / shell ----------
ipcMain.handle('dialog:file', async (_e, opts = {}) => {
  const r = await dialog.showOpenDialog(win, { title: opts.title || 'Choose a file', defaultPath: opts.defaultPath, properties: ['openFile'], filters: opts.filters });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('dialog:folder', async (_e, opts = {}) => {
  const r = await dialog.showOpenDialog(win, { title: opts.title || 'Choose a folder', defaultPath: opts.defaultPath, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('shell:external', (_e, url) => { if (/^https:\/\//.test(url)) return shell.openExternal(url); });
// Opens folders only: opening a program file would run it.
ipcMain.handle('shell:path', async (_e, p) => { try { if ((await fsp.stat(p)).isDirectory()) return shell.openPath(p); } catch {} return 'Not a folder'; });
ipcMain.handle('shell:reveal', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('app:loginItem', (_e, on) => { app.setLoginItemSettings({ openAtLogin: !!on }); return true; });
ipcMain.handle('app:relaunch', () => { app.relaunch(); app.exit(0); });
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('app:paths', () => ({ userData: app.getPath('userData'), home: os.homedir() }));

ipcMain.on('win:min', () => win.minimize());
ipcMain.on('win:max', () => (win.isMaximized() ? win.unmaximize() : win.maximize()));
ipcMain.on('win:close', () => win.close());
ipcMain.on('win:fullscreen', (_e, on) => win.setFullScreen(!!on));

// ---------- filesystem ----------
ipcMain.handle('fs:exists', async (_e, p) => { try { await fsp.access(p); return true; } catch { return false; } });
ipcMain.handle('fs:existsMany', async (_e, list) => Promise.all(list.map(async p => { try { await fsp.access(p); return true; } catch { return false; } })));
ipcMain.handle('fs:readText', async (_e, p) => { try { return (await fsp.readFile(p, 'utf8')).slice(0, 4096); } catch { return null; } });
ipcMain.handle('fs:mkdirs', async (_e, list) => { for (const d of list) { try { await fsp.mkdir(d, { recursive: true }); } catch {} } return true; });
// A smaller copy of a picture, or null when the picture is already small (or can't be read): JPEG for photos,
// PNG when the picture has see-through parts (game icons).
const thumbsBusy = new Map();
async function thumbOf(p, v, w, type) {
  const dir = path.join(app.getPath('userData'), 'thumbs'), key = crypto.createHash('sha1').update(`${p}|${v}|${w}`).digest('hex');
  for (const [ext, t] of [['.jpg', 'image/jpeg'], ['.png', 'image/png']]) { const f = path.join(dir, key + ext); if (fs.existsSync(f)) return { file: f, type: t }; }
  const small = path.join(dir, key + '.none'); if (fs.existsSync(small)) return null;
  if (thumbsBusy.has(key)) return thumbsBusy.get(key);
  const job = (async () => {
    await fsp.mkdir(dir, { recursive: true });
    const img = nativeImage.createFromPath(p); if (img.isEmpty()) return null;
    const { width } = img.getSize();
    if (width <= w * 1.25) { await fsp.writeFile(small, ''); return null; }
    const r = img.resize({ width: w, quality: 'good' });
    const alpha = type === 'image/png' && (() => { const b = r.toBitmap(); for (let i = 3; i < b.length; i += 4) if (b[i] < 250) return true; return false; })();
    const file = path.join(dir, key + (alpha ? '.png' : '.jpg'));
    await fsp.writeFile(file, alpha ? r.toPNG() : r.toJPEG(86));
    return { file, type: alpha ? 'image/png' : 'image/jpeg' };
  })().finally(() => thumbsBusy.delete(key));
  thumbsBusy.set(key, job); return job;
}
// Retro Forge: EchoForge Retro Gaming runs its page on 127.0.0.1:8765. It's started without its own window (it shuts
// itself down 90 seconds after its page goes away), and EchoForge shows that page in place of the main area.
const RETRO_URL = 'http://127.0.0.1:8765/';
const retroUp = () => new Promise(res => {
  const r = require('http').get(RETRO_URL + 'api/status', { timeout: 1000 }, x => { x.resume(); res(x.statusCode === 200); });
  r.on('error', () => res(false)); r.on('timeout', () => { r.destroy(); res(false); });
});
ipcMain.handle('retro:start', async () => {
  if (await retroUp()) return { ok: true, url: RETRO_URL };
  const dir = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'EchoForge Retro Gaming');
  const py = path.join(dir, 'python', 'pythonw.exe'), script = path.join(dir, 'app', 'jl_retro.pyw');
  if (!fs.existsSync(py) || !fs.existsSync(script)) return { ok: false, notInstalled: true, error: 'EchoForge Retro Gaming isn’t installed on this PC.' };
  try { spawn(py, [script, '--no-window'], { cwd: path.dirname(script), detached: true, stdio: 'ignore', windowsHide: true }).unref(); }
  catch (e) { return { ok: false, error: e.message }; }
  for (let i = 0; i < 60; i++) { await new Promise(r => setTimeout(r, 300)); if (await retroUp()) return { ok: true, url: RETRO_URL }; }
  return { ok: false, error: 'EchoForge Retro Gaming didn’t start. Try opening it from the Start menu.' };
});

// The address of a picture, or null when it's missing. The file's change time is part of it, so a replaced cover shows at once.
ipcMain.handle('fs:imageUrl', async (_e, p, w) => {
  if (typeof p !== 'string' || !IMAGE_TYPES[path.extname(p).toLowerCase()]) return null;
  try { const st = await fsp.stat(p); return `efimg://img/?p=${encodeURIComponent(p)}&v=${Math.round(st.mtimeMs)}${w > 0 ? `&w=${Math.round(w)}` : ''}`; } catch { return null; }
});
ipcMain.handle('fs:readImage', async (_e, p) => {
  try { const b = await fsp.readFile(p); return 'data:image/' + (p.toLowerCase().endsWith('.jpg') || p.toLowerCase().endsWith('.jpeg') ? 'jpeg' : 'png') + ';base64,' + b.toString('base64'); } catch { return null; }
});

async function dirSize(dir) {
  let total = 0, ents; try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory()) total += await dirSize(p); else { try { total += (await fsp.stat(p)).size; } catch {} } }
  return total;
}
// A .cue is a few bytes of text; the game is the .bin track(s) it lists.
async function cueSize(cue) {
  let total = 0, txt = ''; try { txt = await fsp.readFile(cue, 'utf8'); } catch { return 0; }
  for (const m of txt.matchAll(/^\s*FILE\s+"?([^"\r\n]+?)"?\s+\w+\s*$/gim)) { try { total += (await fsp.stat(path.join(path.dirname(cue), m[1]))).size; } catch {} }
  return total;
}
// Folder games (EBOOT.BIN etc.): the game root is above PS3_GAME\USRDIR, or the eboot's own folder for PS4.
function gameRoot(file) {
  let d = path.dirname(file);
  if (path.basename(d).toLowerCase() === 'usrdir') d = path.dirname(d);
  if (path.basename(d).toLowerCase() === 'ps3_game') d = path.dirname(d);
  return d;
}

// ---------- moving games between drives ----------
// What "the game" is on disk: a whole folder (PS3/PS4/360 folder games), a .cue plus its tracks, or one file.
async function gameUnit(file, libFolders = []) {
  const low = path.basename(file).toLowerCase();
  if (['eboot.bin', 'default.xex', 'appxmanifest.xml'].includes(low)) { const root = gameRoot(file); return { dir: root, rel: path.relative(root, file) }; }
  const files = [file];
  if (low.endsWith('.cue')) {
    let txt = ''; try { txt = await fsp.readFile(file, 'utf8'); } catch {}
    for (const m of txt.matchAll(/^\s*FILE\s+"?([^"\r\n]+?)"?\s+\w+\s*$/gim)) files.push(path.join(path.dirname(file), m[1]));
  }
  // A game alone in its own subfolder (e.g. Playstation\Crash Bandicoot (USA)\) moves with that folder, never a library folder itself.
  const parent = path.dirname(file);
  if (!libFolders.some(f => f.toLowerCase().replace(/[\\/]+$/, '') === parent.toLowerCase())) {
    let names = []; try { names = (await fsp.readdir(parent)).map(n => n.toLowerCase()); } catch {}
    const mine = new Set(files.map(f => path.basename(f).toLowerCase()));
    if (names.length && names.every(n => mine.has(n))) return { dir: parent, rel: path.basename(file) };
  }
  return { files };
}
ipcMain.handle('game:move', async (_e, { file, destDir, libFolders }) => {
  try {
    const u = await gameUnit(file, libFolders || []);
    const pairs = (u.dir ? [u.dir] : u.files).map(s => [s, path.join(destDir, path.basename(s))]);
    if (pairs.some(([s, d]) => s.toLowerCase() === d.toLowerCase())) return { ok: false, error: 'It is already there.' };
    for (const [, d] of pairs) if (fs.existsSync(d)) return { ok: false, error: `${d} already exists.` };
    const before = []; let need = 0;
    for (const [s] of pairs) { const t = await tally(s); before.push(t); need += t.bytes; }
    await fsp.mkdir(destDir, { recursive: true });
    const st = await fsp.statfs(destDir);
    if (st.bavail * st.bsize < need + 2 * 1024 ** 3) return { ok: false, error: `Not enough space on ${destDir.slice(0, 2)} (needs ${(need / 1024 ** 3).toFixed(1)} GB plus 2 GB spare).` };
    for (const [s, d] of pairs) await fsp.cp(s, d, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
    for (let i = 0; i < pairs.length; i++) { // verify every byte count before touching the original
      const after = await tally(pairs[i][1]);
      if (after.bytes !== before[i].bytes || after.files !== before[i].files) {
        for (const [, d] of pairs) await fsp.rm(d, { recursive: true, force: true });
        return { ok: false, error: 'The copy did not match the original, so nothing was moved.' };
      }
    }
    for (const [s] of pairs) await fsp.rm(s, { recursive: true, force: true });
    const moved = u.dir ? path.join(destDir, path.basename(u.dir), u.rel) : path.join(destDir, path.basename(file));
    return { ok: true, path: moved, bytes: need };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---------- sending a game to the Recycle Bin ----------
// What would go, or why it can't: never a drive root, and never a folder that holds a library folder, another game or an emulator.
async function recyclePlan({ file, libFolders, keep }) {
  const u = await gameUnit(file, libFolders || []);
  const norm = p => path.resolve(p).toLowerCase().replace(/[\\/]+$/, '');
  if (u.dir) {
    const d = norm(u.dir);
    if (path.parse(u.dir).root.toLowerCase().replace(/[\\/]+$/, '') === d) return { error: 'The game sits at the top of a drive, so EchoForge can’t tell which files are its own.' };
    if ((keep || []).some(k => norm(k) === d || norm(k).startsWith(d + path.sep))) return { error: `${u.dir} also holds a library folder, another game or an emulator, so EchoForge won’t recycle it. Remove the game’s files by hand.` };
  }
  const paths = u.dir ? [u.dir] : u.files.filter(f => fs.existsSync(f));
  if (!paths.length) throw new Error('The game’s file wasn’t found.');
  let bytes = 0, files = 0;
  for (const p of paths) { const t = await tally(p); bytes += t.bytes; files += t.files; }
  const problem = await binProblem(paths, bytes);
  if (problem) return { error: problem };
  return { paths, bytes, files };
}
ipcMain.handle('game:recycleInfo', async (_e, o) => {
  try { const p = await recyclePlan(o); return p.error ? { ok: false, error: p.error } : { ok: true, ...p }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('game:recycle', async (_e, o) => {
  try {
    const p = await recyclePlan(o); if (p.error) return { ok: false, error: p.error };
    const x = await recycleAll(shell, p.paths);
    if (!x.ok) return { ok: false, recycled: x.recycled, error: `Windows wouldn’t put it in the Recycle Bin, so ${x.recycled.length ? 'the rest was' : 'nothing was'} left where it is. It may be in use. (${x.error})` };
    return { ok: true, paths: p.paths, bytes: p.bytes };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---------- box art ----------
// Covers come from the libretro thumbnails library (the open collection RetroArch uses). Only console + game names are sent.
// thumbnails.libretro.com is tried first; when it doesn't answer (it stopped listing its folders in November 2026), the same
// collection's official copy on GitHub (github.com/libretro-thumbnails, one repository per system) is used instead.
const ART_BASE = 'https://thumbnails.libretro.com/';
const ART_GH = 'https://raw.githubusercontent.com/libretro-thumbnails/';
const artRepo = sys => sys.replace(/ /g, '_'); // "Sony - PlayStation 2" -> "Sony_-_PlayStation_2"
const ART_SYSTEMS = { ps1: 'Sony - PlayStation', ps2: 'Sony - PlayStation 2', ps3: 'Sony - PlayStation 3', ps4: 'Sony - PlayStation 4', psp: 'Sony - PlayStation Portable', gc: 'Nintendo - GameCube', wii: 'Nintendo - Wii', xbox: 'Microsoft - Xbox', x360: 'Microsoft - Xbox 360' };
const artLists = new Map();
// kind: Named_Boxarts (covers), Named_Snaps (in-game screenshots) or Named_Titles (title screens).
async function artList(sys, kind = 'Named_Boxarts') {
  const key = sys + '|' + kind; if (artLists.has(key)) return artLists.get(key);
  const cache = path.join(app.getPath('userData'), 'art-index', sys + (kind === 'Named_Boxarts' ? '' : ' ' + kind) + '.json');
  try { if (Date.now() - (await fsp.stat(cache)).mtimeMs < 7 * 864e5) { const l = JSON.parse(await fsp.readFile(cache, 'utf8')); artLists.set(key, l); return l; } } catch {}
  let list = null;
  try { list = await artIndexLibretro(sys, kind); } catch {}
  if (!list) try { list = await artIndexGitHub(sys, kind); } catch {}
  if (!list) { // both unreachable: last week's list is better than none
    try { list = JSON.parse(await fsp.readFile(cache, 'utf8')); } catch { throw new Error(kind + ' list unavailable'); }
    artLists.set(key, list); return list;
  }
  await fsp.mkdir(path.dirname(cache), { recursive: true }); await fsp.writeFile(cache, JSON.stringify(list));
  artLists.set(key, list); return list;
}
async function artIndexLibretro(sys, kind) {
  const res = await fetch(ART_BASE + encodeURIComponent(sys) + '/' + kind + '/', { headers: { 'User-Agent': 'EchoForge' } });
  if (!res.ok) return null;
  const list = [...(await res.text()).matchAll(/href="([^"]+\.png)"/g)].map(m => decodeURIComponent(m[1]));
  return list.length ? list : null;
}
// The system's repository: its top folder, then the one folder (Named_Boxarts etc.). Two GitHub API calls per system a week.
async function artIndexGitHub(sys, kind) {
  const api = 'https://api.github.com/repos/libretro-thumbnails/' + artRepo(sys) + '/git/trees/';
  const get = async sha => { const r = await fetch(api + sha, { headers: { 'User-Agent': 'EchoForge', Accept: 'application/vnd.github+json' } }); if (!r.ok) throw new Error('GitHub HTTP ' + r.status); return r.json(); };
  const top = await get('HEAD'), dir = (top.tree || []).find(t => t.path === kind && t.type === 'tree');
  if (!dir) return [];
  return ((await get(dir.sha)).tree || []).filter(t => t.type === 'blob' && /\.png$/i.test(t.path)).map(t => t.path);
}
// One picture from the collection, from libretro's server or else GitHub. null when neither has it.
async function artFile(sys, kind, name) {
  for (const url of [ART_BASE + encodeURIComponent(sys) + '/' + kind + '/' + encodeURIComponent(name),
    ART_GH + artRepo(sys) + '/master/' + kind + '/' + encodeURIComponent(name)]) {
    try { const res = await fetch(url, { headers: { 'User-Agent': 'EchoForge' } }); if (res.ok) return Buffer.from(await res.arrayBuffer()); } catch {}
  }
  return null;
}
// Loose name key: no regions/tags, "Title, The" -> "The Title", no articles or "vs.", only letters and digits.
const artKey = s => s.toLowerCase().replace(/\.png$/, '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/^(.*?),\s*the\b/, 'the $1')
  .replace(/&/g, ' and ').replace(/[™®]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\b(the|a|an|vs|versus)\b/g, ' ').replace(/\s+/g, ' ').trim();
const artSafe = s => s.replace(/[&*/:`<>?\\|"]/g, '_'); // libretro's file-name substitutions
function pickArt(list, names) {
  const lower = new Map(list.map(n => [n.toLowerCase(), n]));
  for (const n of names) { const hit = lower.get(artSafe(n).toLowerCase() + '.png'); if (hit) return hit; } // exact No-Intro/Redump name
  for (const n of names) {
    const k = artKey(n); if (!k) continue;
    const hits = list.filter(x => artKey(x) === k);
    if (hits.length) return hits.find(x => /\(USA/.test(x)) || hits.find(x => /\(World/.test(x)) || hits[0];
  }
  return null;
}
// Xbox 360: libretro has almost no covers, so fall back to XboxUnity (the database Aurora uses), keyed by the disc's title ID.
const XDVDFS_MAGIC = 'MICROSOFT*XBOX*MEDIA', XSECTOR = 2048;
async function readAt(fh, pos, len) { const b = Buffer.alloc(len); await fh.read(b, 0, len, pos); return b; }
function xexTitleId(head) {
  if (head.toString('latin1', 0, 4) !== 'XEX2') return null;
  const count = head.readUInt32BE(0x14);
  for (let i = 0; i < count && 0x1C + i * 8 < head.length; i++) {
    if (head.readUInt32BE(0x18 + i * 8) !== 0x00040006) continue; // execution info: media id, version, base version, title id
    const off = head.readUInt32BE(0x1C + i * 8);
    return off + 16 <= head.length ? head.readUInt32BE(off + 12).toString(16).toUpperCase().padStart(8, '0') : null;
  }
  return null;
}
async function x360TitleId(file) {
  const fh = await fsp.open(file, 'r');
  try {
    let xexPos;
    if (/\.xex$/i.test(file)) xexPos = 0;
    else {
      // Disc image: the game partition starts at 0xFD90000 (XGD2), 0x2080000 (XGD3) or 0 (trimmed XISO); its volume descriptor is 32 sectors in.
      let base = null;
      for (const p of [0xFD90000, 0x2080000, 0]) if ((await readAt(fh, p + 32 * XSECTOR, 20)).toString('latin1') === XDVDFS_MAGIC) { base = p; break; }
      if (base === null) return null;
      const vd = await readAt(fh, base + 32 * XSECTOR, 28);
      const dir = await readAt(fh, base + vd.readUInt32LE(20) * XSECTOR, Math.min(vd.readUInt32LE(24), 1 << 20));
      const find = off => { // root directory is a binary tree of 4-byte-aligned entries
        const e = off * 4; if (e + 14 > dir.length) return null;
        const left = dir.readUInt16LE(e), right = dir.readUInt16LE(e + 2); if (left === 0xFFFF && right === 0xFFFF) return null;
        if (dir.toString('latin1', e + 14, e + 14 + dir[e + 13]).toLowerCase() === 'default.xex') return dir.readUInt32LE(e + 4);
        return (left && find(left)) || (right && find(right)) || null;
      };
      const sec = find(0); if (sec == null) return null;
      xexPos = base + sec * XSECTOR;
    }
    const first = await readAt(fh, xexPos, 0x18);
    if (first.toString('latin1', 0, 4) !== 'XEX2') return null;
    return xexTitleId(await readAt(fh, xexPos, Math.min(first.readUInt32BE(0x08), 0x40000)));
  } finally { await fh.close(); }
}
async function xboxUnityCover(titleId) {
  const info = await fetch('https://xboxunity.net/Resources/Lib/CoverInfo.php?titleid=' + titleId, { headers: { 'User-Agent': 'EchoForge' } });
  if (!info.ok) return null;
  let covers = []; try { covers = JSON.parse(await info.text()).Covers || []; } catch { return null; }
  if (!covers.length) return null;
  const best = covers.find(c => c.Official === '1') || [...covers].sort((a, b) => (+b.Rating || 0) - (+a.Rating || 0))[0];
  const img = await fetch('https://xboxunity.net/Resources/Lib/Cover.php?size=large&cid=' + encodeURIComponent(best.CoverID), { headers: { 'User-Agent': 'EchoForge' } });
  if (!img.ok) return null;
  let pic = nativeImage.createFromBuffer(Buffer.from(await img.arrayBuffer()));
  if (pic.isEmpty()) return null;
  const { width: w, height: h } = pic.getSize();
  if (w > h * 1.3) { const x = Math.round(w * 0.5244); pic = pic.crop({ x, y: 0, width: w - x, height: h }); } // full wrap (back|spine|front): keep the front
  return pic.toPNG();
}

// PS3: libretro has box art for only a few dozen PS3 games, so GameTDB (a community cover database) is asked first,
// by the disc's title ID. Its covers are JPEGs: they're converted to PNG like every other cover.
const GAMETDB_REGIONS = { U: 'US', E: 'EN', J: 'JA', P: 'JA', A: 'US', K: 'KO' };
async function gameTdbCover(titleId) {
  if (!/^[A-Z]{4}\d{5}$/.test(titleId || '')) return null;
  for (const region of [...new Set([GAMETDB_REGIONS[titleId[3]] || 'US', 'US', 'EN'])]) {
    const res = await fetch(`https://art.gametdb.com/ps3/coverM/${region}/${titleId}.jpg`, { headers: { 'User-Agent': 'EchoForge' } });
    if (!res.ok) continue;
    const pic = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
    if (!pic.isEmpty()) return pic.toPNG();
  }
  return null;
}

// PS1 and PS2: when libretro has no cover under the game's name (a different title, or a PS2 CD filed as PS1), the disc's serial
// from SYSTEM.CNF finds it in xlenore's cover collection on GitHub, the one PCSX2 downloads covers from. Only the serial is sent.
const inbox = require('./inbox');
const SERIAL_COVERS = { ps1: 'https://raw.githubusercontent.com/xlenore/psx-covers/main/covers/default/', ps2: 'https://raw.githubusercontent.com/xlenore/ps2-covers/main/covers/default/' };
async function serialCover(file) {
  const id = await inbox.discSerial(file); if (!id || !/^[A-Z]{4}-\d{5}$/.test(id.serial)) return null;
  const res = await fetch(SERIAL_COVERS[id.console] + id.serial + '.jpg', { headers: { 'User-Agent': 'EchoForge' } });
  if (!res.ok) return null;
  const pic = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
  return pic.isEmpty() ? null : { buf: pic.toPNG(), name: 'Cover for ' + id.serial };
}

ipcMain.handle('art:fetch', async (_e, { id, console: cid, names, file, xboxUnity, gameTdb, titleId, serialArt }) => {
  const sys = ART_SYSTEMS[cid]; if (!sys) return { ok: false, reason: 'unsupported' };
  try {
    let buf = null, name = null;
    if (gameTdb && cid === 'ps3') { buf = await gameTdbCover(titleId); if (buf) name = 'GameTDB ' + titleId; }
    // A list that can't be had doesn't stop the other sources below.
    const hit = !buf && pickArt(await artList(sys).catch(() => []), (names || []).filter(Boolean));
    if (hit) { buf = await artFile(sys, 'Named_Boxarts', hit); if (buf) name = hit; }
    if (!buf && xboxUnity && cid === 'x360' && file) {
      const tid = await x360TitleId(file).catch(() => null);
      if (tid) { buf = await xboxUnityCover(tid); name = 'XboxUnity ' + tid; }
    }
    if (!buf && serialArt && (cid === 'ps1' || cid === 'ps2') && file) {
      const c = await serialCover(file).catch(() => null);
      if (c) ({ buf, name } = c);
    }
    if (!buf) return { ok: false, reason: 'nomatch' };
    if (buf.subarray(1, 4).toString() !== 'PNG') return { ok: false, reason: 'not an image' };
    const dir = path.join(app.getPath('userData'), 'covers'); await fsp.mkdir(dir, { recursive: true });
    const out = path.join(dir, String(id).replace(/[^\w-]/g, '') + '.png'); await fsp.writeFile(out, buf);
    return { ok: true, path: out, name };
  } catch (e) { return { ok: false, reason: e.message }; }
});

synopsis.register(ipcMain); // game page synopsis from Wikipedia

// Gameplay screenshot and title screen for the game page and backdrops, from the same library and matched the same way.
ipcMain.handle('art:shots', async (_e, { id, console: cid, names }) => {
  const sys = ART_SYSTEMS[cid]; if (!sys) return { ok: false, reason: 'unsupported' };
  const dir = path.join(app.getPath('userData'), 'shots'), out = {};
  try {
    await fsp.mkdir(dir, { recursive: true });
    for (const [kind, tag] of [['Named_Snaps', 'snap'], ['Named_Titles', 'title']]) {
      const hit = pickArt(await artList(sys, kind).catch(() => []), (names || []).filter(Boolean)); if (!hit) continue;
      const buf = await artFile(sys, kind, hit); if (!buf || buf.subarray(1, 4).toString() !== 'PNG') continue;
      const file = path.join(dir, `${String(id).replace(/[^\w-]/g, '')}-${tag}.png`); await fsp.writeFile(file, buf); out[tag] = file;
    }
    return { ok: true, ...out };
  } catch (e) { return { ok: false, reason: e.message }; }
});

const SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', 'node_modules', '.git', 'windows', 'program files', 'program files (x86)', 'programdata']);

// Walks a folder and returns files matching any of the console's rules.
// rule: { ext: ['.iso'], names: ['eboot.bin'] }
ipcMain.handle('fs:scan', async (_e, { folder, rule, maxDepth = 6 }) => {
  const exts = new Set((rule.ext || []).map(s => s.toLowerCase()));
  const names = new Set((rule.names || []).map(s => s.toLowerCase()));
  const out = [];
  async function walk(dir, depth) {
    let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name); const low = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(low) && !low.startsWith('.')) await walk(full, depth + 1);
      } else if (names.has(low) || exts.has(path.extname(low))) {
        let size = 0;
        if (names.has(low)) size = await dirSize(gameRoot(full));
        else if (low.endsWith('.cue')) size = await cueSize(full);
        else { try { size = (await fsp.stat(full)).size; } catch {} }
        out.push({ path: full, size, meta: await readMeta(full) });
      }
      if (out.length > 20000) return;
    }
  }
  await walk(folder, 0);
  return out;
});

// PlayStation PARAM.SFO reader: gives the real title, title id and the bundled icon as cover art.
function parseSfo(buf) {
  if (buf.readUInt32LE(0) !== 0x46535000) return null; // "\0PSF"
  const keyTable = buf.readUInt32LE(8), dataTable = buf.readUInt32LE(12), count = buf.readUInt32LE(16);
  const res = {};
  for (let i = 0; i < count; i++) {
    const o = 20 + i * 16;
    const keyOff = buf.readUInt16LE(o), fmt = buf.readUInt16LE(o + 2), len = buf.readUInt32LE(o + 4), dataOff = buf.readUInt32LE(o + 12);
    let k = ''; for (let j = keyTable + keyOff; buf[j]; j++) k += String.fromCharCode(buf[j]);
    const d = dataTable + dataOff;
    res[k] = fmt === 0x0404 ? buf.readUInt32LE(d) : buf.slice(d, d + len).toString('utf8').replace(/\0+$/, '');
  }
  return res;
}
async function tryRead(p) { try { return await fsp.readFile(p); } catch { return null; } }
async function firstExisting(list) { for (const p of list) { try { await fsp.access(p); return p; } catch {} } return null; }

async function readMeta(file) {
  const low = path.basename(file).toLowerCase();
  const dir = path.dirname(file);
  try {
    if (low === 'eboot.bin') {
      // PS4/PS5: <game>/eboot.bin + <game>/sce_sys/param.sfo|param.json.  PS3: <game>/PS3_GAME/USRDIR/EBOOT.BIN
      const ps3Root = path.basename(dir).toLowerCase() === 'usrdir' ? path.dirname(dir) : null;
      if (ps3Root) {
        const sfo = await tryRead(path.join(ps3Root, 'PARAM.SFO'));
        const s = sfo && parseSfo(sfo);
        // PIC1.PNG is the game's 1920x1080 XMB background: the game page and backdrop use it.
        return { title: s && s.TITLE, titleId: s && s.TITLE_ID, category: s && s.CATEGORY, icon: await firstExisting([path.join(ps3Root, 'ICON0.PNG'), path.join(ps3Root, 'PIC1.PNG')]), bg: await firstExisting([path.join(ps3Root, 'PIC1.PNG'), path.join(ps3Root, 'PIC0.PNG')]) };
      }
      const sys = path.join(dir, 'sce_sys');
      const json = await tryRead(path.join(sys, 'param.json'));
      if (json) {
        const j = JSON.parse(json.toString('utf8'));
        const loc = j.localizedParameters || {}; const lang = loc.defaultLanguage || 'en-US';
        return { title: (loc[lang] && loc[lang].titleName) || j.titleName, titleId: j.titleId, icon: await firstExisting([path.join(sys, 'icon0.png'), path.join(sys, 'pic0.png')]), ps5: true };
      }
      const sfo = await tryRead(path.join(sys, 'param.sfo'));
      const s = sfo && parseSfo(sfo);
      return { title: s && s.TITLE, titleId: s && s.TITLE_ID, icon: await firstExisting([path.join(sys, 'icon0.png'), path.join(sys, 'pic0.png')]), bg: await firstExisting([path.join(sys, 'pic1.png'), path.join(sys, 'pic0.png')]) };
    }
    if (low === 'appxmanifest.xml') {
      const x = (await fsp.readFile(file, 'utf8'));
      const m = x.match(/<DisplayName>([^<]+)<\/DisplayName>/);
      return { title: m && !m[1].startsWith('ms-resource') ? m[1] : null };
    }
    if (low.endsWith('.iso')) return await pspIsoMeta(file);
  } catch {}
  return null;
}

// PSP UMD images are plain ISO9660: pull PSP_GAME\ICON0.PNG (the game's own 144x80 icon) and the disc ID out of PARAM.SFO.
// The icon is a stand-in (iconSmall): box art from the cover sources still wins when one exists.
async function pspIsoMeta(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const pvd = Buffer.alloc(2048); await fh.read(pvd, 0, 2048, 0x8000);
    if (pvd.toString('latin1', 1, 6) !== 'CD001' || !pvd.toString('latin1', 8, 40).startsWith('PSP GAME')) return null;
    const find = async (lba, size, want) => { // walk one directory's records
      const buf = Buffer.alloc(Math.min(size, 1 << 20)); await fh.read(buf, 0, buf.length, lba * 2048);
      for (let o = 0; o < buf.length;) {
        const len = buf[o]; if (!len) { o = (Math.floor(o / 2048) + 1) * 2048; continue; }
        const name = buf.toString('latin1', o + 33, o + 33 + buf[o + 32]).replace(/;1$/, '');
        if (name.toUpperCase() === want) return { lba: buf.readUInt32LE(o + 2), size: buf.readUInt32LE(o + 10) };
        o += len;
      }
      return null;
    };
    const game = await find(pvd.readUInt32LE(156 + 2), pvd.readUInt32LE(156 + 10), 'PSP_GAME'); if (!game) return null;
    const meta = {};
    const sfoAt = await find(game.lba, game.size, 'PARAM.SFO');
    if (sfoAt && sfoAt.size < 1 << 16) { const b = Buffer.alloc(sfoAt.size); await fh.read(b, 0, b.length, sfoAt.lba * 2048); const s = parseSfo(b); if (s) meta.titleId = s.DISC_ID; }
    // ICON0 is the game's icon; PIC1 is its 480x272 menu background, used behind the icon and as the full-screen backdrop.
    const base = path.join(app.getPath('userData'), 'icons', crypto.createHash('md5').update(file.toLowerCase()).digest('hex'));
    const pull = async (want, out) => {
      const at = await find(game.lba, game.size, want);
      if (at && at.size < 4 << 20 && !fs.existsSync(out)) {
        const b = Buffer.alloc(at.size); await fh.read(b, 0, b.length, at.lba * 2048);
        if (b.subarray(1, 4).toString() === 'PNG') { await fsp.mkdir(path.dirname(out), { recursive: true }); await fsp.writeFile(out, b); }
      }
      return fs.existsSync(out) ? out : null;
    };
    const icon = await pull('ICON0.PNG', base + '.png'); if (icon) { meta.icon = icon; meta.iconSmall = true; }
    const bg = await pull('PIC1.PNG', base + '-bg.png'); if (bg) meta.bg = bg;
    return meta;
  } finally { await fh.close(); }
}

inbox.register({ ipcMain, shell, getWin: () => win, cacheFile: path.join(app.getPath('userData'), 'inbox-cache.json') });
require('./compat').register({ ipcMain, app, getWin: () => win, x360TitleId });
require('./backup').register({ ipcMain, app, shell });
require('./downloads').register({ ipcMain });
require('./share').register({ ipcMain, getWin: () => win, gameUnit });
require('./emu-updates').register({ ipcMain, getWin: () => win });
require('./app-updates').register({ ipcMain, app, getWin: () => win, isPlaying: () => !!running });
require('./pads').register({ ipcMain });
hue.register({ ipcMain, app });
require('./wheelsoft').register({ ipcMain, shell });
require('./retro-install').register({ ipcMain, getWin: () => win });
pauseMenu.register({ ipcMain });
require('./wheels').register({ ipcMain });
pauseMenu.init({ globalShortcut, getWin: () => win, getRunning: () => running, quitGame: s => quitGame(s) });

// ---------- firmware / BIOS ----------
function md5(file) {
  return new Promise((resolve) => {
    const h = crypto.createHash('md5'); const s = fs.createReadStream(file);
    s.on('data', d => h.update(d)); s.on('end', () => resolve(h.digest('hex'))); s.on('error', () => resolve(null));
  });
}
// item: { file?: 'mcpx_1.0.bin', pattern?: '^scph.*\\.bin$', dir?: true, md5?: '...' }
ipcMain.handle('bios:check', async (_e, { folder, items }) => {
  let listing = [];
  try { listing = await fsp.readdir(folder, { withFileTypes: true }); } catch { return items.map(() => ({ found: false, reason: 'folder' })); }
  return Promise.all(items.map(async it => {
    let match = null;
    if (it.any) return { found: listing.length > 0, path: folder, count: listing.length };
    if (it.file) match = listing.find(e => e.name.toLowerCase() === it.file.toLowerCase());
    else if (it.pattern) { const re = new RegExp(it.pattern, 'i'); match = listing.find(e => re.test(e.name)); }
    if (!match) return { found: false };
    const full = path.join(folder, match.name);
    if (it.dir) {
      let n = 0; try { n = (await fsp.readdir(full)).length; } catch {}
      return { found: n > 0, path: full, count: n, reason: n ? null : 'empty' };
    }
    if (match.isDirectory()) return { found: false, reason: 'isdir' };
    if (it.md5) { const h = await md5(full); return { found: true, path: full, md5ok: h === it.md5.toLowerCase(), md5: h }; }
    return { found: true, path: full };
  }));
});

// ---------- hardware probe ----------
function run(cmd, args, timeout = 8000) {
  return new Promise(res => execFile(cmd, args, { timeout, windowsHide: true }, (err, out) => res(err ? '' : String(out))));
}
// The full probe (nvidia-smi + disk queries) takes several seconds, so startup uses the last saved
// result plus live RAM, and the renderer asks for a fresh probe in the background afterwards.
let hwCache = null;
const HW_FILE = () => path.join(app.getPath('userData'), 'hw-cache.json');
ipcMain.handle('hw:probe', async (_e, opts = {}) => {
  if (opts.fast) {
    const cpus = os.cpus();
    let saved = null; try { saved = JSON.parse(await fsp.readFile(HW_FILE(), 'utf8')); } catch {}
    return { drives: [], gpu: null, vramGB: null, driver: null, ...(saved || {}), cpu: cpus[0] ? cpus[0].model.trim() : 'Unknown CPU', threads: cpus.length,
      ramGB: Math.round(os.totalmem() / 1073741824), freeRamGB: +(os.freemem() / 1073741824).toFixed(1), cached: !!saved };
  }
  if (hwCache) return { ...hwCache, freeRamGB: +(os.freemem() / 1073741824).toFixed(1) };
  const cpus = os.cpus();
  const hw = {
    cpu: cpus[0] ? cpus[0].model.trim() : 'Unknown CPU', threads: cpus.length,
    ramGB: Math.round(os.totalmem() / 1073741824), freeRamGB: +(os.freemem() / 1073741824).toFixed(1),
    gpu: null, vramGB: null, driver: null, drives: [], os: `${os.type()} ${os.release()}`
  };
  const smi = await run('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits']);
  if (smi.trim()) { const [n, m, d] = smi.trim().split('\n')[0].split(',').map(s => s.trim()); hw.gpu = n; hw.vramGB = Math.round(+m / 1024); hw.driver = d; }
  if (process.platform === 'win32') {
    const ps = 'Get-Partition | ? DriveLetter | % { $d = Get-PhysicalDisk | ? DeviceId -eq $_.DiskNumber; $v = Get-Volume -DriveLetter $_.DriveLetter; [pscustomobject]@{L=[string]$_.DriveLetter;M=[string]$d.MediaType;B=[string]$d.BusType;N=$d.FriendlyName;S=$v.Size;F=$v.SizeRemaining} } | ConvertTo-Json -Compress';
    const out = await run('powershell.exe', ['-NoProfile', '-Command', ps], 15000);
    try {
      let arr = JSON.parse(out); if (!Array.isArray(arr)) arr = [arr];
      hw.drives = arr.map(d => ({ letter: d.L, media: d.M, bus: d.B, name: d.N, sizeGB: Math.round(d.S / 1073741824), freeGB: Math.round(d.F / 1073741824), kind: driveKind(d.M, d.B) }));
    } catch {}
    if (!hw.gpu) {
      const g = await run('powershell.exe', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController | Sort-Object AdapterRAM -Descending | Select-Object -First 1).Name']);
      hw.gpu = g.trim() || 'Unknown GPU';
    }
  }
  hwCache = hw;
  fsp.writeFile(HW_FILE(), JSON.stringify(hw)).catch(() => {});
  return hw;
});
function driveKind(media, bus) {
  const usb = /usb/i.test(bus);
  if (/nvme/i.test(bus)) return { label: 'NVMe SSD', speed: 3 };
  if (/ssd/i.test(media)) return usb ? { label: 'USB SSD', speed: 2 } : { label: 'SATA SSD', speed: 2 };
  if (/hdd/i.test(media)) return usb ? { label: 'USB HDD', speed: 0 } : { label: 'Hard drive', speed: 1 };
  return { label: usb ? 'USB drive' : 'Drive', speed: 1 };
}
ipcMain.handle('hw:freeRam', () => +(os.freemem() / 1073741824).toFixed(1));

// ---------- launching ----------
// Turns  -g "{rom}" --fullscreen  into an argv array after token substitution. Quotes group, they are not passed through.
function buildArgs(template, tokens) {
  const filled = template.replace(/\{(\w+)\}/g, (m, k) => (k in tokens ? tokens[k] : m));
  const args = []; let cur = ''; let q = false; let has = false;
  for (const ch of filled) {
    if (ch === '"') { q = !q; has = true; continue; }
    if (!q && /\s/.test(ch)) { if (has || cur) args.push(cur); cur = ''; has = false; continue; }
    cur += ch; has = true;
  }
  if (has || cur) args.push(cur);
  return args;
}

ipcMain.handle('emu:launch', async (_e, req) => {
  if (running) return { ok: false, error: 'A game is already running. Close it first.' };
  try { await fsp.access(req.exe); } catch { return { ok: false, error: 'The emulator program was not found. Check its path in Emulators.' }; }
  if (req.rom) { try { await fsp.access(req.rom); } catch { return { ok: false, error: 'The game file is missing. Is its drive plugged in?' }; } }
  const args = buildArgs(req.args || '', { rom: req.rom || '', romdir: req.rom ? path.dirname(req.rom) : '', core: req.core || '', emudir: path.dirname(req.exe) });
  if (!req.rom) { const i = args.indexOf(''); if (i >= 0) args.splice(i, 1); }
  // AnyPS5 ports the game to a Windows program (the first time), then that program is what runs (app/anyps5.js).
  let exe = req.exe, cwd = path.dirname(req.exe), runArgs = req.rom ? args : [], port = null;
  if (req.emuId === 'anyps5') {
    port = await anyps5.prepare(req.exe, req.rom, path.join(app.getPath('userData'), 'anyps5-ports'), phase => win.webContents.send('launch:phase', { gameId: req.gameId, phase }));
    if (!port.ok) return { ok: false, error: port.error };
    exe = port.exe; cwd = port.dir; runArgs = [];
  }
  // Three screens: the game goes on the middle one, borderless at 1920 × 1080, not fullscreen across all of them
  // (app/screens.js). RetroArch places itself from settings; other emulators' windows are moved there.
  const gs = req.gameScreen === false ? { multi: false } : screens.gameScreen(require('electron').screen.getAllDisplays().map(d => d.bounds));
  if (gs.multi) {
    runArgs = screens.dropFullscreen(req.emuId, runArgs);
    if (req.emuId === 'retroarch') runArgs = ['--appendconfig', screens.writeRetroarchCfg(app.getPath('userData'), gs.rect), ...runArgs];
  }
  let child;
  try {
    child = spawn(exe, runArgs, { cwd, detached: false, windowsHide: false, env: { ...process.env, ...(req.env || {}) } });
  } catch (err) { return { ok: false, error: String(err.message || err) }; }
  if (gs.multi && req.emuId !== 'retroarch' && child.pid) placeOnGameScreen(child.pid, gs.rect);
  const started = Date.now();
  running = { child, gameId: req.gameId, started, title: req.title || '', emuId: req.emuId || '', freeze: req.pauseFreeze !== false };
  let errOut = '';
  child.stderr && child.stderr.on('data', d => { errOut = (errOut + d).slice(-2000); });
  child.on('error', err => { pauseMenu.close({ front: false }); quit.disarm(globalShortcut); win.webContents.send('game:exit', { gameId: req.gameId, seconds: 0, code: -1, error: err.message }); running = null; restoreWindow(); });
  armQuit(req);
  child.on('exit', async code => {
    const seconds = Math.round((Date.now() - started) / 1000);
    const quitting = running && running.quitting;
    pauseMenu.close({ front: false }); running = null; quit.disarm(globalShortcut);
    if (quitting) code = 0; // closed on purpose, not a crash
    // A ported AnyPS5 game is a GUI program: its errors are in anyps5.log beside it.
    const early = code && seconds < 5 ? (errOut.trim().split('\n').pop() || (port && await anyps5.lastLog(port.dir)) || `Emulator closed with code ${code}`) : null;
    win.webContents.send('game:exit', { gameId: req.gameId, seconds, code, error: early });
    restoreWindow(req.restoreFullscreen);
  });
  // Give the game the CPU: raise priority and get the launcher out of the way.
  if (req.priority && req.priority !== 'normal') {
    const map = { above: os.constants.priority.PRIORITY_ABOVE_NORMAL, high: os.constants.priority.PRIORITY_HIGH };
    try { os.setPriority(child.pid, map[req.priority]); } catch {}
  }
  if (req.onLaunch === 'minimize') win.minimize();
  else if (req.onLaunch === 'hide') win.hide();
  return { ok: true, args };
});
// Xbox One through WinDurango: start the registered game app, then watch its process for the exit (see app/appx.js).
ipcMain.handle('appx:launch', async (_e, req) => {
  if (running) return { ok: false, error: 'A game is already running. Close it first.' };
  let m; try { m = await appx.readManifest(req.manifest); } catch { return { ok: false, error: 'The game file is missing. Is its drive plugged in?' }; }
  if (!m.name || !m.appId) return { ok: false, error: 'This game’s AppxManifest.xml doesn’t name the game or its app.' };
  const pkg = await appx.findPackage(m.name);
  if (!pkg) return { ok: false, needsInstall: true, error: appx.notRegistered(m.title) };
  try { await appx.start(pkg, m.appId); } catch (err) { return { ok: false, error: String(err.message || err) }; }
  const started = Date.now(), gameId = req.gameId;
  running = { child: null, gameId, started, pid: null, title: req.title || '', emuId: 'windurango', freeze: req.pauseFreeze !== false };
  armQuit(req);
  const finish = (error) => { if (!running || running.gameId !== gameId) return; clearInterval(running.timer); pauseMenu.close({ front: false }); running = null; quit.disarm(globalShortcut); win.webContents.send('game:exit', { gameId, seconds: Math.round((Date.now() - started) / 1000), code: error ? 1 : 0, error }); restoreWindow(); };
  // Wait up to a minute for the game to appear, then check every few seconds that it's still running.
  running.timer = setInterval(async () => {
    if (!running || running.gameId !== gameId) return;
    const pid = await appx.findProcess(pkg, m.exe);
    if (pid && !running.pid) {
      running.pid = pid;
      if (req.priority && req.priority !== 'normal') { const map = { above: os.constants.priority.PRIORITY_ABOVE_NORMAL, high: os.constants.priority.PRIORITY_HIGH }; try { os.setPriority(pid, map[req.priority]); } catch {} }
    }
    if (!pid && running.pid) finish(null);
    else if (!pid && Date.now() - started > 60000) finish('The game didn’t start. WinDurango supports only a few games so far, and each one needs its patch files in place.');
  }, 3000);
  if (req.onLaunch === 'minimize') win.minimize();
  else if (req.onLaunch === 'hide') win.hide();
  return { ok: true };
});
function restoreWindow() { if (!win) return; if (!win.isVisible()) win.show(); if (win.isMinimized()) win.restore(); win.focus(); }
// Quit to EchoForge (Stop button, keyboard shortcut or controller combo): ask the emulator to close so it can save,
// force it only if it's still open after the grace period (see app/quit.js). The exit handlers bring EchoForge back.
async function quitGame(source) {
  if (!running || running.quitting) return false;
  if (pauseMenu.isOpen()) pauseMenu.close({ front: false }); // lets a paused game run again so it can close
  const r = running; r.quitting = true;
  if (win && !win.isDestroyed()) win.webContents.send('game:quitting', { gameId: r.gameId, source });
  const pid = r.child ? r.child.pid : r.pid;
  if (!pid) { if (r.timer) { clearInterval(r.timer); running = null; quit.disarm(globalShortcut); win.webContents.send('game:exit', { gameId: r.gameId, seconds: Math.round((Date.now() - r.started) / 1000), code: 0, error: null }); restoreWindow(); } return true; }
  const how = await quit.closeSafely(pid);
  if (how === 'forced' && r.child && running === r) { try { r.child.kill(); } catch {} }
  return how;
}
function armQuit(req) {
  quit.arm({ globalShortcut, combo: req.quitCombo !== false, key: req.quitKey || '', menu: req.pauseMenu !== false, menuKey: req.pauseKey || '',
    onQuit: source => quitGame(source), onMenu: () => (pauseMenu.isOpen() ? pauseMenu.close() : pauseMenu.open()), onNav: dir => pauseMenu.nav(dir),
    onPads: n => { if (running) running.pads = n; } });
}
ipcMain.handle('emu:stop', () => quitGame('button'));
app.on('will-quit', () => { quit.disarm(globalShortcut); try { globalShortcut.unregisterAll(); } catch {} });
ipcMain.handle('emu:running', () => (running ? { gameId: running.gameId, started: running.started } : null));

// Looks for known emulator executables in the usual places on every drive.
ipcMain.handle('emu:detect', async (_e, catalog) => {
  const roots = [];
  for (const L of 'CDEFGHIJ') { const r = `${L}:\\`; try { await fsp.access(r); roots.push(r); } catch {} }
  const bases = [];
  for (const r of roots) bases.push(r, path.join(r, 'Emulators'), path.join(r, 'Games'), path.join(r, 'Program Files'), path.join(r, 'Program Files (x86)'));
  bases.push(path.join(os.homedir(), 'Desktop'), path.join(os.homedir(), 'Downloads'), path.join(os.homedir(), 'OneDrive', 'Desktop'), path.join(os.homedir(), 'AppData', 'Local', 'Programs'), path.join(os.homedir(), 'Documents'));
  const found = {};
  for (const emu of catalog) {
    const exes = emu.exe.map(s => s.toLowerCase());
    // emu.exe is in order of preference (e.g. PPSSPPWindows64.exe before the 32-bit PPSSPPWindows.exe).
    const pick = names => exes.map(x => names.find(n => n.toLowerCase() === x)).find(Boolean);
    outer: for (const b of bases) {
      let ents; try { ents = await fsp.readdir(b, { withFileTypes: true }); } catch { continue; }
      const top = pick(ents.filter(e => e.isFile()).map(e => e.name));
      if (top) { found[emu.id] = path.join(b, top); break outer; }
      for (const e of ents) {
        if (!e.isDirectory()) continue;
        const sub = path.join(b, e.name);
        if (!emu.hint.some(h => e.name.toLowerCase().includes(h))) continue;
        let inner; try { inner = await fsp.readdir(sub); } catch { continue; }
        const hit = pick(inner);
        if (hit) { found[emu.id] = path.join(sub, hit); break outer; }
      }
    }
  }
  return found;
});

ipcMain.handle('app:icon', () => nativeImage.createFromPath(ICON).isEmpty() ? null : ICON);
