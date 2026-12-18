const test = require('node:test');
const assert = require('node:assert/strict');

test('negotiates the final balanced profile before the first frame and prefers Tight without losing safe fallback', async () => {
  const { desktopEncodingProfile, prioritizeDesktopEncodings } = await import('../renderer/vnc-session.mjs');
  const { encodings } = await import('../node_modules/@novnc/novnc/core/encodings.js');
  const e = encodings;
  const values = [e.encodingCopyRect, e.encodingH264, e.encodingTight, e.encodingTightPNG, e.encodingZRLE, e.encodingRaw, e.pseudoEncodingDesktopSize];
  const balanced = desktopEncodingProfile();
  assert.deepEqual(balanced, { quality: 6, compression: 2, encoding: 'tight' });
  assert.deepEqual(prioritizeDesktopEncodings(values, balanced.encoding, e), [e.encodingCopyRect, e.encodingTight, e.encodingTightPNG, e.encodingH264, e.encodingZRLE, e.encodingRaw, e.pseudoEncodingDesktopSize]);
  const safe = desktopEncodingProfile('hd', true);
  assert.deepEqual(safe, { quality: 9, compression: 1, encoding: 'safe' });
  assert.equal(prioritizeDesktopEncodings(values, safe.encoding, e).includes(e.encodingH264), false);
});

test('explicit HD uses low compression and explicit lossless advertises no lossy encodings or quality hints', async () => {
  const { desktopEncodingProfile, prioritizeDesktopEncodings } = await import('../renderer/vnc-session.mjs');
  const { encodings: e } = await import('../node_modules/@novnc/novnc/core/encodings.js');
  assert.deepEqual(desktopEncodingProfile('hd'), { quality: 9, compression: 1, encoding: 'tight' });
  const lossless = desktopEncodingProfile('lossless');
  assert.deepEqual(lossless, { quality: 9, compression: 1, encoding: 'lossless' });
  const qualityHints = Array.from({ length: 10 }, (_, i) => e.pseudoEncodingQualityLevel0 + i);
  const values = [e.encodingCopyRect, e.encodingH264, e.encodingTight, e.encodingTightPNG, e.encodingZRLE, e.encodingJPEG,
    e.encodingRaw, e.pseudoEncodingDesktopSize, ...qualityHints, e.pseudoEncodingCompressLevel0 + 1, e.pseudoEncodingCursor];
  assert.deepEqual(prioritizeDesktopEncodings(values, lossless.encoding, e),
    [e.encodingCopyRect, e.encodingZRLE, e.encodingRaw, e.pseudoEncodingDesktopSize, e.pseudoEncodingCompressLevel0 + 1, e.pseudoEncodingCursor]);
});

async function watchdogFixture() {
  const { createDesktopWatchdog } = await import('../renderer/vnc-session.mjs');
  let now = 0;
  const probes = [];
  const failures = [];
  const watchdog = createDesktopWatchdog({ now: () => now, probe: () => probes.push(now), fail: message => failures.push(message) });
  return {
    watchdog, probes, failures,
    advance(ms, sleeping = false) {
      const after = now + ms;
      while (now < after) {
        now = sleeping ? after : Math.min(now + 1000, after);
        watchdog.poll();
      }
    }
  };
}

test('a static desktop stays connected while its low-cost refresh requests are answered', async () => {
  const { watchdog, probes, failures, advance } = await watchdogFixture();
  watchdog.frame();
  advance(29_000);
  assert.deepEqual(probes, []);
  advance(1000);
  assert.deepEqual(probes, [30_000]);
  advance(14_000);
  watchdog.frame();
  advance(30_000);
  assert.deepEqual(probes, [30_000, 74_000]);
  watchdog.frame();
  assert.deepEqual(failures, []);
});

test('a silent peer times out only with an outstanding probe and ignores elapsed sleep time', async () => {
  const { watchdog, probes, failures, advance } = await watchdogFixture();
  watchdog.frame();
  advance(30_000);
  advance(3_600_000, true);
  assert.equal(probes.length, 2);
  assert.deepEqual(failures, []);
  advance(14_000);
  assert.deepEqual(failures, []);
  advance(31_000);
  assert.deepEqual(failures, ['远程桌面未响应']);
  assert.equal(probes.length, 2);
});

test('a stuck startup has a separate deadline and a retired connection cannot time out', async () => {
  const { watchdog, failures, advance } = await watchdogFixture();
  advance(25_000);
  watchdog.connected();
  advance(29_000);
  assert.deepEqual(failures, []);
  advance(1000);
  assert.deepEqual(failures, ['等待远程桌面首帧超时']);
  const retired = await watchdogFixture();
  retired.watchdog.stop();
  retired.advance(60_000);
  assert.deepEqual(retired.failures, []);
});
