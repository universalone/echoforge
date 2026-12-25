// Tests app/hue.js (Philips Hue lights) without a bridge: colors, restoring a light, and the home-network check.
// Run: node test/hue_test.js
const fs = require('fs'), path = require('path'), os = require('os');
const hue = require('../app/hue');

let fails = 0;
const check = (name, ok, extra = '') => { console.log((ok ? 'ok   ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); if (!ok) fails++; };
const near = (a, b) => Math.abs(a[0] - b[0]) < 0.02 && Math.abs(a[1] - b[1]) < 0.02;

(async () => {
  check('white is near the white point', near(hue.hexToXy('#ffffff'), [0.3227, 0.329]), JSON.stringify(hue.hexToXy('#ffffff')));
  check('red is red', hue.hexToXy('#ff0000')[0] > 0.6, JSON.stringify(hue.hexToXy('#ff0000')));
  check('blue is blue', hue.hexToXy('#0000ff')[1] < 0.1, JSON.stringify(hue.hexToXy('#0000ff')));
  check('green is green', hue.hexToXy('#00ff00')[1] > 0.6, JSON.stringify(hue.hexToXy('#00ff00')));
  check('black does not divide by zero', near(hue.hexToXy('#000000'), [0.3227, 0.329]));

  check('a light that was off goes back off', JSON.stringify(hue.restoreBody({ on: false, bri: 100, reachable: true })) === '{"on":false}');
  check('a color light gets its color back', JSON.stringify(hue.restoreBody({ on: true, bri: 120, xy: [0.4, 0.5], ct: 300, colormode: 'xy', reachable: true })) === '{"on":true,"bri":120,"xy":[0.4,0.5]}');
  check('a white light gets its warmth back', JSON.stringify(hue.restoreBody({ on: true, bri: 200, ct: 366, colormode: 'ct', reachable: true })) === '{"on":true,"bri":200,"ct":366}');
  check('a hue and saturation light gets both back', JSON.stringify(hue.restoreBody({ on: true, bri: 50, hue: 1000, sat: 200, colormode: 'hs', reachable: true })) === '{"on":true,"bri":50,"hue":1000,"sat":200}');
  check('a dimmable-only light gets its brightness', JSON.stringify(hue.restoreBody({ on: true, bri: 77, reachable: true })) === '{"on":true,"bri":77}');
  check('an unreachable light is skipped', hue.restoreBody({ on: true, bri: 1, reachable: false }) === null);

  check('home addresses are allowed', ['192.168.0.10', '10.0.0.5', '172.16.4.2', '172.31.255.1'].every(hue.localIp));
  check('internet addresses are refused', !['8.8.8.8', '172.32.0.1', 'meethue.com', '', '192.168.0.10.evil.com'].some(hue.localIp));

  const T = path.join(os.tmpdir(), 'ef-hue-test'); fs.rmSync(T, { recursive: true, force: true }); fs.mkdirSync(T, { recursive: true });
  hue._setStateFile(path.join(T, 'hue-before-game.json'));
  let r = await hue.gameEnd({ ip: '192.168.0.10', key: 'x' });
  check('ending a game with nothing saved does nothing', r.ok && r.nothing);
  r = await hue.gameStart({ ip: '192.168.0.10', key: '', mode: 'sync' });
  check('not paired means lights are left alone', r.ok && r.skipped && !fs.existsSync(path.join(T, 'hue-before-game.json')));
  r = await hue.gameStart({ ip: '192.168.0.10', key: 'k', mode: 'off' });
  check('"leave the lights alone" leaves them alone', r.ok && r.skipped);
  r = await hue.color({ ip: '8.8.8.8', key: 'k', room: '1' }, [0.3, 0.3]).catch(e => ({ ok: false, error: e.message }));
  check('never sends anything off the home network', !r.ok && /home network/.test(r.error));

  // ---- Whole games, with a stand-in bridge and Hue Sync ----
  const F = path.join(T, 'hue-before-game.json'), real = { ...hue._io };
  const cfg = { ip: '192.168.0.10', key: 'k', room: '1', mode: 'sync', dim: 20 };
  const WARM = { on: true, bri: 79, ct: 367, colormode: 'ct', reachable: true };
  const sleep = ms => new Promise(x => setTimeout(x, ms));
  let W; // the pretend world: lights, whether Hue Sync is open, how many more checks the bridge says it's streaming
  const world = (o = {}) => {
    W = { lights: { 3: { ...WARM }, 4: { on: false, bri: 10, reachable: true } }, open: false, tail: 0, opened: 0, closed: 0, puts: [], delay: 0, fail: null, now: Date.now(), waits: 0, ...o };
    fs.rmSync(F, { force: true });
  };
  const streaming = () => W.open || (W.tail > 0 && W.tail-- > 0);
  Object.assign(hue._io, {
    call: async (ip, method, p, body) => {
      if (W.delay) await sleep(W.delay);
      if (W.down) throw new Error('no bridge');
      const g = { 1: { name: 'Computer', type: 'Room', lights: ['3', '4'] }, 200: { name: 'Desk', type: 'Entertainment', lights: ['3', '4'], stream: { active: false } } };
      if (p.endsWith('/groups')) { g[200].stream.active = streaming(); return g; }
      if (p.endsWith('/groups/200')) { g[200].stream.active = streaming(); return g[200]; }
      if (p.endsWith('/lights')) return JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(W.lights).map(([k, v]) => [k, { state: v }]))));
      if (method === 'PUT') {
        const id = (/lights\/(\d+)/.exec(p) || [])[1];
        if (W.fail && W.fail(id)) return [{ success: {} }, { error: { type: 201, description: 'not modifiable' } }];
        W.puts.push(p); for (const l of id ? [id] : ['3', '4']) Object.assign(W.lights[l], body);
        return [{ success: {} }];
      }
      throw new Error('unexpected ' + method + ' ' + p);
    },
    syncInstalled: () => true, syncOpen: async () => W.open, syncPidAlive: async pid => W.open && pid === W.pid,
    openSync: async () => { W.open = true; W.opened++; return (W.pid = 77); },
    closeSync: async () => { W.closed++; W.open = false; W.tail = 3; },
    wait: async () => { W.waits++; if (W.onWait) W.onWait(); await sleep(1); }, now: () => W.now
  });
  const rec = () => { try { return JSON.parse(fs.readFileSync(F, 'utf8')); } catch { return null; } };

  world(); r = await hue.gameStart(cfg);
  check('a game opens Hue Sync and remembers the lights', r.ok && W.opened === 1 && rec().syncOpened && rec().lights[3].bri === 79);
  r = await hue.gameEnd(cfg);
  check('ending it closes Hue Sync, then puts the lights back', r.ok && r.restored === 2 && W.closed === 1 && !W.open && W.tail === 0 && !rec());

  world({ open: true }); r = await hue.gameStart(cfg);
  check('Hue Sync that was already open is left alone, nothing saved', r.ok && r.leftAlone && !W.opened && !rec());
  r = await hue.gameEnd(cfg);
  check('and nothing happens after that game', r.nothing && !W.closed && !W.waits && !W.puts.length && W.open);
  r = await hue.gameStart({ ...cfg, mode: 'dim' });
  check('dimming leaves running light sync alone too', r.leftAlone && !W.puts.length);

  world(); r = await hue.gameStart({ ...cfg, mode: 'dim' });
  check('dim mode dims the room', r.ok && W.lights[3].bri === 51 && W.lights[4].on && !W.opened);
  W.now += 9 * 3600e3; r = await hue.gameEnd(cfg);
  check('a nine-hour game still gets its lights back', r.ok && W.lights[3].bri === 79 && !W.lights[4].on && !W.closed);

  world(); await hue.gameStart({ ...cfg, mode: 'dim' }); W.open = true; r = await hue.gameEnd(cfg);
  check('Hue Sync opened by the user during a game is not closed', r.leftAlone && !W.closed && !rec());

  const foreign = o => fs.writeFileSync(F, JSON.stringify({ ip: cfg.ip, session: 'old', active: true, at: W.now - 60e3, areas: ['200'], lights: { 3: { ...WARM, bri: 200 } }, syncOpened: true, syncPid: 77, ...o }));
  world({ open: true, pid: 77 }); foreign({}); r = await hue.gameEnd(cfg);
  check('after a crash, the next start closes that Hue Sync and restores', r.ok && W.closed === 1 && W.lights[3].bri === 200 && !rec());
  world({ open: true, pid: 99 }); foreign({}); r = await hue.gameEnd(cfg);
  check('after a crash, a Hue Sync the user opened stays open', r.leftAlone && !W.waits && !W.closed && W.open && !rec());
  world(); foreign({ at: W.now - 9 * 3600e3 }); r = await hue.gameEnd(cfg);
  check('lights from last night are not put back', r.stale && !W.puts.length && !rec());
  world(); fs.writeFileSync(F, JSON.stringify({ ip: cfg.ip, lights: { 3: { ...WARM, bri: 200 } }, areas: ['200'], at: W.now - 9 * 3600e3, syncWasOpen: true }));
  await hue.gameStart(cfg);
  check('a new game replaces an old record, 0.2.18 ones too', rec().lights[3].bri === 79); await hue.gameEnd(cfg);

  world(); await hue.gameStart(cfg); let again = null;
  W.onWait = () => { if (!again) again = hue.gameStart(cfg); };
  r = await hue.gameEnd(cfg); const r2 = await again; W.onWait = null;
  check('a new game cancels the ending before it', r.cancelled && r2.ok && W.opened === 2 && W.open && rec().active && rec().lights[3].bri === 79);
  r = await hue.gameEnd(cfg);
  check('and its own ending still works', r.ok && r.restored === 2 && !W.open && !rec());

  world(); const t = await hue.gameStart({ ...cfg, mode: 'dim' }); await hue.gameStart({ ...cfg, mode: 'dim' });
  r = await hue.gameEnd(cfg, t.token);
  check('the try-out never ends a real game', r.cancelled && rec() && W.lights[3].bri === 51); await hue.gameEnd(cfg);
  check('the lights from before both come back', W.lights[3].bri === 79);

  world({ delay: 2000 }); const t0 = Date.now(); r = await hue.gameStart(cfg); const took = Date.now() - t0;
  check('a slow bridge holds a game up for 3 seconds at most', !r.ok && took < 3300, took + ' ms');
  await sleep(1500); W.delay = 0; await hue.gameEnd(cfg);
  check('and Hue Sync does not pop up late over the game', !W.opened && !rec());

  world(); await hue.gameStart({ ...cfg, mode: 'dim' }); W.fail = () => true; r = await hue.gameEnd(cfg);
  check('refused changes are not counted, and the record is kept', !r.ok && !r.restored && !!rec());
  W.fail = id => id === '4'; r = await hue.gameEnd(cfg);
  check('one stubborn light is reported', !r.ok && r.restored === 1 && /1 of 2/.test(r.error) && !rec());

  world(); await hue.gameStart(cfg);
  check('quitting during a game has lights to finish', hue.mustFinish()); await hue.finish();
  check('finishing closes Hue Sync and restores', !W.open && !rec() && !hue.mustFinish());
  world(); await hue.gameStart(cfg); hue.gameEnd(cfg); await hue.finish();
  check('quitting right after a game waits for the lights', !W.open && !rec() && W.puts.length === 2 && W.closed === 1);
  world(); foreign({});
  check('another EchoForge’s record never delays quitting', !hue.mustFinish());
  Object.assign(hue._io, real);

  fs.rmSync(T, { recursive: true, force: true });

  console.log(fails ? `${fails} FAILED` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
