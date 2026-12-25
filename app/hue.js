'use strict';
// Philips Hue lights. EchoForge talks to the Hue Bridge on the home network (nothing goes to the internet except the
// one bridge lookup at meethue.com, which only says where the bridge is). When a game starts it remembers how the
// lights are, then either opens Hue Sync (which matches the lights to the screen) or dims the room, and when the game
// ends it puts the lights back. The saved state is kept on disk, so after a crash mid-game the next start can do it.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const https = require('https');
const { execFile, spawn } = require('child_process');

// The bridge uses its own certificate, which Windows doesn't know, so it isn't checked. Only addresses on the home
// network are ever used.
const agent = new https.Agent({ rejectUnauthorized: false, keepAlive: false });
const localIp = ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)\d{1,3}\.\d{1,3}(\.\d{1,3})?$/.test(String(ip || ''));

function call(ip, method, p, body, timeout = 5000) {
  if (!localIp(ip)) return Promise.reject(new Error('The Hue Bridge address isn’t on your home network.'));
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = https.request({ host: ip, port: 443, path: p, method, agent, timeout,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} }, res => {
      let out = ''; res.setEncoding('utf8'); res.on('data', d => { out += d; });
      res.on('end', () => { try { resolve(JSON.parse(out)); } catch { reject(new Error('The Hue Bridge sent an answer EchoForge couldn’t read.')); } });
    });
    const limit = setTimeout(() => req.destroy(new Error('The Hue Bridge took too long to answer.')), timeout);
    req.on('close', () => clearTimeout(limit));
    req.on('timeout', () => req.destroy(new Error('The Hue Bridge didn’t answer. Is it plugged in and on the same network?')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const firstError = r => Array.isArray(r) && r[0] && r[0].error ? r[0].error : null;
// A change is answered with one line per value, and any of them can be the one that failed.
const anyError = r => { const x = Array.isArray(r) ? r.find(l => l && l.error) : null; return x ? x.error : null; };

// Finds bridges: Philips' lookup service lists the bridges on this network.
function find() {
  return new Promise(resolve => {
    https.get('https://discovery.meethue.com/', { timeout: 8000 }, res => {
      let out = ''; res.on('data', d => { out += d; });
      res.on('end', () => { try { resolve(JSON.parse(out).filter(b => localIp(b.internalipaddress)).map(b => ({ id: b.id, ip: b.internalipaddress }))); } catch { resolve([]); } });
    }).on('error', () => resolve([])).on('timeout', function () { this.destroy(); resolve([]); });
  });
}

// Asks the bridge for a key. Works only within 30 seconds of pressing the round button on the bridge.
async function pair(ip) {
  const r = await call(ip, 'POST', '/api', { devicetype: 'EchoForge#PC' });
  const e = firstError(r);
  if (e && e.type === 101) return { ok: false, needButton: true, error: 'Press the round button on top of the Hue Bridge, then try again within 30 seconds.' };
  if (e) return { ok: false, error: e.description || 'The Hue Bridge said no.' };
  const key = r && r[0] && r[0].success && r[0].success.username;
  return key ? { ok: true, key } : { ok: false, error: 'The Hue Bridge didn’t give EchoForge a key.' };
}

// Rooms, zones and entertainment areas, to choose from in Settings.
async function info({ ip, key }, timeout) {
  const groups = await io.call(ip, 'GET', `/api/${key}/groups`, undefined, timeout);
  const e = firstError(groups);
  if (e) return { ok: false, unpaired: e.type === 1, error: e.type === 1 ? 'EchoForge isn’t paired with this Hue Bridge any more. Pair it again.' : e.description };
  const list = Object.entries(groups).map(([id, g]) => ({ id, name: g.name, type: g.type, lights: g.lights || [], streaming: !!(g.stream && g.stream.active) }));
  return { ok: true, rooms: list.filter(g => g.type === 'Room' || g.type === 'Zone'), areas: list.filter(g => g.type === 'Entertainment') };
}

// ---- Remembering and restoring the lights ----
let stateFile = null;              // set by register(): userData\hue-before-game.json
const SYNC_EXE = 'C:\\Program Files\\Hue Sync\\HueSync.exe';
const START_MS = 3000;             // lights never hold a game up for longer than this
const STALE_MS = 6 * 3600 * 1000;  // a record left by a crash is only put back while it's still recent
const SESSION = `${process.pid}-${Date.now()}`;

const tasklist = filter => new Promise((res, rej) => execFile('tasklist', ['/FI', filter, '/NH'], { windowsHide: true, timeout: 2500 }, (e, out) => e ? rej(e) : res(/huesync\.exe/i.test(String(out)))));
// Everything that touches the bridge, Hue Sync or the clock, so the tests can stand in for it.
const io = {
  call,
  syncInstalled: () => fs.existsSync(SYNC_EXE),
  // When Windows doesn't answer, assume it's open: then EchoForge leaves it alone.
  syncOpen: () => tasklist('IMAGENAME eq HueSync.exe').catch(() => true),
  syncPidAlive: pid => tasklist(`PID eq ${pid}`).catch(() => false),
  openSync: () => new Promise((res, rej) => { const p = spawn(SYNC_EXE, [], { detached: true, stdio: 'ignore', windowsHide: false }); p.once('error', rej); p.once('spawn', () => { p.unref(); res(p.pid); }); }),
  closeSync: () => new Promise(res => execFile('taskkill', ['/IM', 'HueSync.exe', '/F'], { windowsHide: true, timeout: 5000 }, () => res())),
  wait: ms => new Promise(r => setTimeout(r, ms)),
  now: () => Date.now()
};

// What to send a light to put it back: its color the way it was set (xy, color temperature or hue), then on or off.
function restoreBody(st) {
  if (!st || !st.reachable) return null;
  if (!st.on) return { on: false };
  const b = { on: true, bri: st.bri };
  if (st.colormode === 'xy' && st.xy) b.xy = st.xy;
  else if (st.colormode === 'ct' && st.ct) b.ct = st.ct;
  else if (st.colormode === 'hs' && st.hue !== undefined) { b.hue = st.hue; b.sat = st.sat; }
  return b;
}

// The record: { ip, session, token, active, at, lights, areas, syncOpened, syncPid }. It counts while its game runs in
// this EchoForge, however long that takes. Any other record counts for a few hours only, so lights from last night
// never come back the next day.
const readRecord = async () => { try { return JSON.parse(await fsp.readFile(stateFile, 'utf8')); } catch { return null; } };
const writeRecord = r => fsp.writeFile(stateFile, JSON.stringify(r));
const dropRecord = () => fsp.rm(stateFile, { force: true });
const usable = r => !!r && ((r.session === SESSION && r.active === true) || Math.abs(io.now() - (r.at || 0)) < STALE_MS);

// Starting and ending run one at a time. A new game cancels an ending that's still waiting, and takes over its record.
let queue = Promise.resolve(), starts = 0, lastCfg = null;
const enqueue = fn => { const p = queue.then(fn); queue = p.catch(() => {}); return p; };

// Before a game: remember the lights, then sync them to the screen, dim them or color them.
async function gameStart(cfg) {
  if (!cfg || !cfg.key || cfg.mode === 'off') return { ok: true, skipped: true };
  const mine = ++starts; lastCfg = cfg;
  const until = Date.now() + START_MS; let late = false, timer;
  const slow = { ok: false, error: 'The Hue Bridge took too long, so the lights were left alone for this game.' };
  const work = enqueue(() => late ? slow : startNow(cfg, `${SESSION}-${mine}`, () => late, () => Math.max(1, until - Date.now())));
  const cap = new Promise(res => { timer = setTimeout(() => { late = true; res(slow); }, START_MS); });
  work.catch(() => {});
  try { return await Promise.race([work, cap]); } finally { clearTimeout(timer); }
}
async function startNow(cfg, token, late, left) {
  const slow = { ok: false, error: 'The Hue Bridge took too long, so the lights were left alone for this game.' };
  const api = (method, p, body) => io.call(cfg.ip, method, `/api/${cfg.key}${p}`, body, left());
  const old = await readRecord(), saved = usable(old) && old.ip === cfg.ip ? old : null;
  const i = await info(cfg, left()); if (!i.ok) return i;
  const mode = cfg.mode === 'sync' && !io.syncInstalled() ? 'dim' : cfg.mode;
  const ours = !!(saved && saved.syncOpened && saved.session === SESSION);
  const open = mode === 'sync' || ours ? await io.syncOpen() : false;
  // Hue Sync that was already open keeps the lights: the bridge ignores everyone else, so there's nothing to put back.
  if (!ours && (i.areas.some(a => a.streaming) || (mode === 'sync' && open))) {
    if (!saved) await dropRecord();
    return { ok: true, leftAlone: true };
  }
  const ids = new Set(i.areas.flatMap(a => a.lights));
  const room = i.rooms.find(r => r.id === String(cfg.room)); if (room) room.lights.forEach(l => ids.add(l));
  if (!ids.size) return { ok: false, error: 'Choose a room for your lights in Settings → Lights.' };
  const lights = await api('GET', '/lights'), e = firstError(lights); if (e) return { ok: false, error: e.description };
  const before = {}; for (const id of ids) if (lights[id]) before[id] = lights[id].state;
  if (late()) return slow;
  // Saved lights win: they're from before the last game, whose ending was cut short.
  const record = { ip: cfg.ip, session: SESSION, token, active: true, at: io.now(), lights: { ...before, ...(saved ? saved.lights : {}) },
    areas: i.areas.map(a => a.id), syncOpened: ours, syncPid: ours ? saved.syncPid : 0 };
  if (mode === 'sync' && !open) record.syncOpened = true;
  await writeRecord(record); // before anything changes, so a crash from here on can still be undone
  if (mode === 'sync' && !open) {
    try { record.syncPid = await io.openSync(); } catch { record.syncOpened = false; await writeRecord(record); return { ok: false, error: 'Hue Sync didn’t open.' }; }
    await writeRecord(record);
  }
  if (cfg.room && (mode === 'dim' || (mode === 'color' && cfg.hex))) {
    const bri = Math.max(1, Math.round(254 * (cfg.dim || 20) / 100));
    const r = await api('PUT', `/groups/${cfg.room}/action`, { on: true, bri, transitiontime: 10, ...(mode === 'color' ? { xy: hexToXy(cfg.hex) } : {}) });
    const bad = anyError(r); if (bad) return { ok: false, error: bad.description, token };
  }
  return { ok: true, mode, token, lights: Object.keys(before).length };
}

// After a game: close Hue Sync if EchoForge opened it, wait for the bridge to let go of the lights, put them back.
// With a token, only the start that returned it is ended (the 10-second try-out never ends a real game's lights).
function gameEnd(cfg, token) {
  const at = starts; if (cfg && cfg.key) lastCfg = cfg;
  return enqueue(() => endNow(cfg, token, () => starts !== at));
}
async function endNow(cfg, token, cancelled) {
  const saved = await readRecord();
  if (!saved) return { ok: true, nothing: true };
  if (cancelled() || (token && saved.token !== token)) return { ok: true, cancelled: true };
  if (!usable(saved)) { await dropRecord(); return { ok: true, stale: true }; }
  if (!cfg || !cfg.key || cfg.ip !== saved.ip) return { ok: false, error: 'EchoForge isn’t paired with that Hue Bridge any more.' };
  const api = (method, p, body) => io.call(cfg.ip, method, `/api/${cfg.key}${p}`, body, 3000);
  const streaming = async () => {
    for (const a of saved.areas || []) { try { const g = await api('GET', `/groups/${a}`); if (g && g.stream && g.stream.active) return true; } catch {} }
    return false;
  };
  if (saved.active && saved.session === SESSION) { saved.active = false; saved.at = io.now(); await writeRecord(saved); }
  const same = saved.session === SESSION || (saved.syncPid && await io.syncPidAlive(saved.syncPid));
  if (saved.syncOpened && (same || !(await io.syncOpen()))) {
    // After a restart the Hue Sync that's open may be the user's own, so then only the very one EchoForge opened closes.
    if (same) await io.closeSync();
    // The bridge lets go a few seconds after Hue Sync closes. Until then it ignores other changes.
    let busy = true;
    for (let n = 0; n < 20 && (busy = await streaming()); n++) { if (cancelled()) return { ok: true, cancelled: true }; await io.wait(1000); }
    if (busy) return { ok: false, error: 'The lights are still syncing with the screen, so they couldn’t be put back.' };
  } else if (await streaming()) { await dropRecord(); return { ok: true, leftAlone: true }; } // the user's own Hue Sync has the lights
  let todo = Object.entries(saved.lights || {}).map(([id, st]) => [id, restoreBody(st)]).filter(([, b]) => b), back = 0;
  const total = todo.length;
  for (let round = 0; round < 2 && todo.length; round++) {
    if (round) await io.wait(1000);
    const failed = [];
    for (const [id, body] of todo) {
      if (cancelled()) return { ok: true, cancelled: true };
      let ok = false; try { ok = !anyError(await api('PUT', `/lights/${id}/state`, { ...body, transitiontime: 10 })); } catch {}
      if (ok) back++; else failed.push([id, body]);
      await io.wait(60); // the bridge handles about ten light changes a second
    }
    todo = failed;
  }
  if (cancelled()) return { ok: true, cancelled: true };
  // None went back (the bridge is probably away): keep the record, so the next start can try again.
  if (total && !back) return { ok: false, error: 'The Hue Bridge didn’t put the lights back.' };
  await dropRecord();
  return todo.length ? { ok: false, restored: back, error: `${todo.length} of ${total} lights didn’t go back.` } : { ok: true, restored: back };
}

// EchoForge is closing: finish an ending that's still running, or end the lights of a game that's still open, because
// nothing would close Hue Sync afterwards. Only this EchoForge's own records.
const mustFinish = () => { try { return !!lastCfg && JSON.parse(fs.readFileSync(stateFile, 'utf8')).session === SESSION; } catch { return false; } };
async function finish(max = 25000) {
  let timer;
  const cap = new Promise(res => { timer = setTimeout(res, max); });
  const done = (async () => { await queue; if (mustFinish()) await gameEnd(lastCfg); })().catch(() => {});
  await Promise.race([done, cap]); clearTimeout(timer);
}

// A console's color on the room while you browse it in EchoForge (not during a game).
async function color(cfg, xy) {
  if (!cfg || !cfg.key || !cfg.room || !xy) return { ok: true, skipped: true };
  if (fs.existsSync(stateFile)) return { ok: true, skipped: true }; // a game is running
  const r = await io.call(cfg.ip, 'PUT', `/api/${cfg.key}/groups/${cfg.room}/action`, { on: true, xy, bri: Math.round(254 * (cfg.dim || 40) / 100), transitiontime: 8 });
  const e = anyError(r); return e ? { ok: false, error: e.description } : { ok: true };
}

// sRGB hex color to the Hue xy color space (Wide gamut conversion from Philips' developer notes).
function hexToXy(hex) {
  const n = parseInt(String(hex).replace('#', ''), 16);
  const lin = c => { c /= 255; return c > 0.04045 ? Math.pow((c + 0.055) / 1.055, 2.4) : c / 12.92; };
  const r = lin((n >> 16) & 255), g = lin((n >> 8) & 255), b = lin(n & 255);
  const X = r * 0.664511 + g * 0.154324 + b * 0.162028, Y = r * 0.283881 + g * 0.668433 + b * 0.047685, Z = r * 0.000088 + g * 0.072310 + b * 0.986039;
  const s = X + Y + Z; return s ? [+(X / s).toFixed(4), +(Y / s).toFixed(4)] : [0.3227, 0.329];
}

function register({ ipcMain, app }) {
  stateFile = path.join(app.getPath('userData'), 'hue-before-game.json');
  const safe = fn => async (_e, a) => { try { return await fn(a); } catch (e) { return { ok: false, error: e.message }; } };
  ipcMain.handle('hue:find', safe(() => find()));
  ipcMain.handle('hue:pair', safe(({ ip }) => pair(ip)));
  ipcMain.handle('hue:info', safe(cfg => info(cfg)));
  ipcMain.handle('hue:gameStart', safe(cfg => gameStart(cfg)));
  ipcMain.handle('hue:gameEnd', safe(({ token, ...cfg }) => gameEnd(cfg, token)));
  ipcMain.handle('hue:color', safe(({ cfg, hex }) => color(cfg, hexToXy(hex))));
  ipcMain.handle('hue:syncInstalled', () => io.syncInstalled());
  ipcMain.handle('hue:pending', () => fs.existsSync(stateFile));
}

module.exports = { register, find, pair, info, gameStart, gameEnd, mustFinish, finish, color, hexToXy, restoreBody, localIp, _io: io, _setStateFile: f => { stateFile = f; } };
