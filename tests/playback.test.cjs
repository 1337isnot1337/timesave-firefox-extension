const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const background = readFileSync(require.resolve('../background.js'), 'utf8');
const content = readFileSync(require.resolve('../content.js'), 'utf8');
const now = Date.UTC(2026, 6, 1, 12);
class Clock extends Date { static now() { return now; } }

function delta(i = 0, sourceId = 'page:lecture') {
  return {
    type: 'TRACK_DELTA', origin: 'example.org', sourceId, sourceLabel: 'Lecture',
    url: 'https://example.org/lecture', title: 'Lecture', timestamp: now + i * 1000,
    mediaSeconds: 2, wallSeconds: 1, savedSeconds: 1, avgRate: 2
  };
}

function start(stored, write = () => {}) {
  let handle;
  const browser = {
    storage: { local: {
      get: async () => structuredClone(stored),
      set: async patch => { write(patch); Object.assign(stored, structuredClone(patch)); }
    } },
    runtime: {
      onMessage: { addListener(fn) { handle = fn; } },
      onInstalled: { addListener() {} }
    }
  };
  vm.runInNewContext(background, { browser, URL, Date: Clock, console: { error() {} } });
  return async msg => structuredClone(await handle(msg));
}

const exportState = { type: 'GET_EXPORT_STATE' };

test('a full timeline survives cap eviction, same-minute edits and event page restarts', async () => {
  const stored = { version: 4, speedTimeline: Array.from({ length: 20000 }, (_, i) => ({
    t: now - (20000 - i) * 60000, sourceId: 'old', mediaSeconds: 2, avgRate: 2
  })) };
  let bytes = 0;
  const send = start(stored, patch => { bytes += Buffer.byteLength(JSON.stringify(patch)); });
  for (let i = 0; i < 180; i++) await send(delta(i));
  assert.ok(bytes < 1_000_000, 'playback rewrote too much history');
  const data = await send(exportState);
  assert.equal(data.speedTimeline.length, 20000);
  assert.equal(data.speedTimeline[0].t, now - 19997 * 60000);
  assert.deepEqual(data.speedTimeline.slice(-3).map(p => p.savedSeconds), [60, 60, 60]);
  assert.deepEqual(await start(stored)(exportState), data);
  const popup = await send({ type: 'GET_POPUP_STATE' });
  assert.equal(popup.totalSavedSeconds, 180);
  assert.equal(popup.speedTimeline, undefined);
  assert.equal(data.playback, undefined);
});

test('interleaved sources checkpoint and resume without double-counting', async () => {
  const stored = {};
  let send = start(stored);
  for (let i = 0; i < 145; i++) {
    await send(delta(i, 'page:' + (i % 2)));
    if (i % 16 === 0) send = start(stored);
  }
  await send({ type: 'SESSION_SUMMARY', session: { ...delta(), id: 'first', endedAt: now } });
  assert.equal(stored.playback, null);
  const result = await start(stored)(exportState);
  assert.equal(result.speedTimeline.length, 145);
  assert.equal(result.bySource['page:0'].savedSeconds, 73);
  assert.equal(result.totalSavedSeconds, 145);
  assert.equal(result.totalSessions, 1);
});

test('a rejected write rolls back, reads wait, and a failed small write can retry in full', async () => {
  const stored = {};
  let failures = 2;
  const send = start(stored, () => { if (failures-- > 0) throw Error('quota'); });
  await assert.rejects(send(delta()), /quota/);
  assert.equal((await send(exportState)).totalSavedSeconds, 0);
  failures = 1;
  const [, result] = await Promise.all([send(delta()), send(exportState)]);
  assert.equal(result.totalSavedSeconds, 1);
  assert.equal(stored.playback, null);
  assert.deepEqual(await start(stored)(exportState), result);
});

test('privacy changes, resets and imports replace pending playback', async () => {
  const stored = {};
  const send = start(stored);
  await send(delta());
  await send({ type: 'SET_SETTINGS', settings: { storePageDetails: false } });
  await send(delta(1));
  await send({ type: 'SESSION_SUMMARY', session: { ...delta(), id: 'first', endedAt: now } });
  assert.doesNotMatch(JSON.stringify(stored), /lecture/i);
  await send(delta(2));
  await send({ type: 'RESET_ALL' });
  assert.equal((await start(stored)(exportState)).totalSavedSeconds, 0);
  await send(delta(3));
  await send({ type: 'IMPORT_STATE', state: { version: 4, totalSavedSeconds: 55 } });
  assert.equal((await start(stored)(exportState)).totalSavedSeconds, 55);
});

test('idle, hidden, detached and normal-speed videos need no polling', async () => {
  const handlers = {}, messages = [], videos = [];
  const location = new URL('https://example.org/lecture');
  let tick, scans = 0, elapsed = 0;
  class Video {
    paused = false; isConnected = true; readyState = 4; playbackRate = 1; currentTime = 0;
  }
  const events = { addEventListener(name, fn) { handlers[name] = fn; } };
  const document = { ...events, visibilityState: 'visible', getElementsByTagName() { scans++; return videos; } };
  const browser = {
    storage: { local: { get: async () => ({}) }, onChanged: { addListener(fn) { handlers.settings = fn; } } },
    runtime: { onMessage: { addListener() {} }, sendMessage: async msg => messages.push(msg) }
  };
  vm.runInNewContext(content, {
    browser, document, window: events, location, URL, HTMLVideoElement: Video,
    performance: { now: () => elapsed },
    setInterval(fn) { assert.equal(tick, undefined); tick = fn; return 1; },
    clearInterval() { tick = undefined; }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scans, 1);
  assert.equal(tick, undefined);
  const target = new Video();
  videos.push(target);
  handlers.play({ type: 'play', target });
  assert.equal(tick, undefined);
  target.playbackRate = 2;
  handlers.ratechange({ type: 'ratechange', target });
  for (let i = 0; i < 3; i++) { elapsed += 1000; target.currentTime += 2; tick(); }
  assert.equal(scans, 1);
  assert.equal(messages.length, 3);
  document.visibilityState = 'hidden';
  handlers.visibilitychange();
  assert.equal(tick, undefined);
  assert.equal(messages[3].type, 'SESSION_SUMMARY');
  assert.equal(messages[3].session.savedSeconds, 3);
  document.visibilityState = 'visible';
  handlers.visibilitychange();
  target.isConnected = false;
  tick();
  assert.equal(tick, undefined);
  target.isConnected = true;
  handlers.playing({ type: 'playing', target });
  assert.equal(typeof tick, 'function');
  handlers.settings({ settings: { newValue: { excludedHosts: ['example.org'] } } }, 'local');
  assert.equal(tick, undefined);
});

test('rolling over the daily history drops the old best day on restart', async () => {
  const stored = { version: 4, settings: { keepDays: 14 }, byDay: {} };
  for (let i = 1; i <= 14; i++) stored.byDay['2025-12-' + String(i).padStart(2, '0')] = { savedSeconds: 15 - i };
  const send = start(stored);
  await send(delta());
  assert.ok(stored.playback);
  const data = await start(stored)(exportState);
  assert.equal(Object.keys(data.byDay).length, 14);
  assert.equal(data.bestDay.dateKey, '2025-12-02');
  assert.deepEqual(data, await send(exportState));
});
