import './temp-db'; // first: items.search opens the database as it loads
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { windowHours } from '../src/registry/ops/search';

// The board's time-window sliders: the vendored <time-window-slider> speaks tokens, items.search
// speaks `since`/`window`. Every stop the slider can rest on must reach the server as the same
// number of hours (a month is 730 h and a year 8,760 on both sides), and come back to the same stop.
// Both modules load without a DOM (the element class falls back to a plain class in Node).
const admin = (name: string): Promise<any> => import(pathToFileURL(resolve(import.meta.dirname, '..', 'src', 'admin', name)).href);
const tw = await admin('time-window-slider.js');
const { toSince, toSlider, sinceHours } = await admin('window.js');

test('the vendored slider carries its version and commit, and nothing the admin CSP or parity forbids', () => {
  const src = readFileSync(resolve(import.meta.dirname, '..', 'src', 'admin', 'time-window-slider.js'), 'utf8');
  assert.match(src.split('\n')[0], /^\/\* Vendored from time-window-slider \d+\.\d+\.\d+ \(commit [0-9a-f]{7,}\)\. Do not edit/);
  assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|outerHTML|fetch\(|\/api\/|eval\(|new Function/);
  // The notch-gap fix is in the vendored copy: a passed notch defaults to the fill colour.
  assert.match(src, /--_notch-passed: var\(--tws-notch-passed-color, var\(--_fill\)\)/);
});

test('every slider stop round-trips: slider → since → server hours, and since → the same stop', () => {
  for (const max of [undefined, '1y']) {
    const scale = tw.createScale(max ? { max: tw.parseWindow(max) } : {});
    assert.ok(scale.stops.length > 40);
    for (const stop of scale.stops) {
      const token = tw.toToken(stop);
      const since = toSince({ token });
      const hours = tw.hoursOf(stop);
      assert.equal(windowHours(since), hours, `${token} → ${since}`);
      assert.equal(sinceHours(since), hours, `the client's reading of ${since}`);
      assert.ok(/^[\w.]{1,40}$/.test(since), `${since} fits the board's address check`);
      const back = scale.normalize(tw.parseWindow(toSlider(since)));
      assert.ok(tw.sameWindow(back, stop), `${token} → ${since} → ${tw.toToken(back)}`);
    }
  }
  assert.equal(toSince({ token: 'all' }), 'any');
  assert.equal(toSince({ token: '5mo' }), 'P5M');
  assert.equal(toSince({ token: '1y' }), 'P1Y');
  assert.equal(windowHours('P1Y'), 12 * (windowHours('P1M') ?? 0));
});

test('what the address may hold maps onto the slider; old values and junk stay readable', () => {
  const cases: [string | null, string][] = [
    [null, 'all'], ['', 'all'], ['any', 'all'], ['ANY', 'all'],
    ['36', '36'], ['36h', '36h'], ['7D', '7d'], ['2w', '2w'], ['PT3H', 'PT3H'], ['p11d', 'P11D'],
    ['1.5', '2'], ['90d', '90d'], ['P5M', 'P5M'], ['junk', 'all'],
  ];
  for (const [inp, want] of cases) assert.equal(toSlider(inp), want, String(inp));
  // Values the slider can't rest on are still applied exactly by the server (the note shows them).
  assert.equal(sinceHours('1.5'), 1.5);
  assert.equal(sinceHours('90d'), windowHours('90d'));
  assert.ok(Number.isNaN(sinceHours('junk')));
});
