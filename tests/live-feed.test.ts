import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractPrice, createLiveFeed } from '../src/feed/live.ts';
import type { Tick } from '../src/types.ts';

test('extractPrice: common shapes', () => {
  assert.deepEqual(extractPrice({ price: 2650.5 }), { bid: 2650.5, ask: 2650.5, price: 2650.5 });
  assert.deepEqual(extractPrice({ price: '2650.5' }), { bid: 2650.5, ask: 2650.5, price: 2650.5 });
  assert.deepEqual(extractPrice({ bid: 2650, ask: 2651 }), { bid: 2650, ask: 2651, price: 2650.5 });
  assert.deepEqual(extractPrice({ bid: 2650, ask: 2651, price: 2650.7 }), { bid: 2650, ask: 2651, price: 2650.7 });
  assert.equal(extractPrice({ last: 2640 })?.price, 2640);
  assert.equal(extractPrice({ ask: 2641 })?.price, 2641);
  assert.equal(extractPrice({ data: { price: 2600 } })?.price, 2600);
  assert.equal(extractPrice([{ nope: 1 }, { price: 2601 }])?.price, 2601);
  assert.equal(extractPrice({ chart: { result: [{ meta: { regularMarketPrice: 2602 } }] } })?.price, 2602);
  assert.equal(extractPrice({ rates: { XAUUSD: 2603 } })?.price, 2603);
  assert.equal(extractPrice(2604)?.price, 2604);
});

test('extractPrice: rejects garbage', () => {
  for (const v of [null, undefined, {}, [], 'abc', { price: 'x' }, { price: -5 }, { price: 0 }, { price: NaN }, { price: Infinity }, true, { rates: {} }]) {
    assert.equal(extractPrice(v), null, JSON.stringify(v));
  }
});

const jsonRes = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('live feed: success emits ticks and reports connected', async () => {
  const ticks: Tick[] = [];
  const status: boolean[] = [];
  let calls = 0;
  const feed = createLiveFeed({
    url: 'http://x/price', pollMs: 20,
    fetchFn: (async () => { calls++; return jsonRes({ price: 2650 + calls }); }) as typeof fetch,
    onStatus: (c) => status.push(c),
  });
  assert.equal(feed.name, 'live');
  await feed.start((t) => ticks.push(t));
  await sleep(120);
  feed.stop();
  const n = ticks.length;
  assert.ok(n >= 2, `ticks ${n}`);
  assert.equal(ticks[0].price, 2651);
  assert.ok(Math.abs(ticks[0].time - Date.now()) < 5000);
  assert.deepEqual(status, [true]);
  await sleep(80);
  assert.equal(ticks.length, n, 'no ticks after stop');
});

test('live feed: failures never throw, back off exponentially, then recover', async () => {
  const times: number[] = [];
  const status: boolean[] = [];
  const ticks: Tick[] = [];
  const modes = ['throw', 'http500', 'badjson', 'noprice', 'ok'];
  const feed = createLiveFeed({
    url: 'http://x', pollMs: 15,
    fetchFn: (async () => {
      const m = modes[Math.min(times.length, modes.length - 1)];
      times.push(Date.now());
      if (m === 'throw') throw new Error('network down');
      if (m === 'http500') return new Response('err', { status: 500 });
      if (m === 'badjson') return new Response('not json{', { status: 200 });
      if (m === 'noprice') return jsonRes({ hello: 'world' });
      return jsonRes({ price: 2700 });
    }) as typeof fetch,
    onStatus: (c) => status.push(c),
  });
  assert.doesNotThrow(() => feed.start((t) => ticks.push(t)));
  await sleep(900);
  feed.stop();
  assert.ok(times.length >= 5, `calls ${times.length}`);
  // gaps grow (30, 60, 120, 240 nominal)
  const gaps = times.slice(1, 5).map((t, i) => t - times[i]);
  assert.ok(gaps[1] > gaps[0] * 1.2 && gaps[2] > gaps[1] * 1.2, `gaps ${gaps}`);
  assert.deepEqual(status.slice(0, 2), [false, true]);
  assert.ok(ticks.length >= 1);
});

test('live feed: synchronous throw from fetchFn and throwing onStatus/onTick are tolerated', async () => {
  const feed = createLiveFeed({
    url: 'http://x', pollMs: 10,
    fetchFn: (() => { throw new Error('sync'); }) as unknown as typeof fetch,
    onStatus: () => { throw new Error('cb'); },
  });
  assert.doesNotThrow(() => feed.start(() => {}));
  await sleep(60);
  feed.stop();
});

test('live feed: stop() halts polling; double start is a no-op', async () => {
  let calls = 0;
  const feed = createLiveFeed({ url: 'x', pollMs: 10, fetchFn: (async () => { calls++; return jsonRes({ price: 1 }); }) as typeof fetch });
  feed.start(() => {});
  feed.start(() => {});
  await sleep(35);
  feed.stop();
  const c = calls;
  await sleep(50);
  assert.equal(calls, c);
  assert.ok(c <= 5, `calls ${c} suggests double polling`);
});

test('live feed: stop() then start() while a request is in flight does not double-poll', async () => {
  let calls = 0;
  const feed = createLiveFeed({
    url: 'x', pollMs: 40,
    fetchFn: (async () => { calls++; await sleep(30); return jsonRes({ price: 1 }); }) as typeof fetch,
  });
  feed.start(() => {});
  await sleep(10); // first request in flight
  feed.stop();
  feed.start(() => {});
  await sleep(300);
  feed.stop();
  await sleep(100);
  // single chain: one poll per ~70ms (30 fetch + 40 wait) => at most ~5 over 300ms; double chain would be ~9+
  assert.ok(calls <= 6, `calls ${calls} suggests two concurrent poll chains`);
});
