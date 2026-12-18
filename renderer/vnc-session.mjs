const profiles = {
  smooth: { quality: 4, compression: 1 },
  balanced: { quality: 6, compression: 2 },
  hd: { quality: 9, compression: 1 },
  lossless: { quality: 9, compression: 1 }
};

export function desktopEncodingProfile(quality, safeMode = false) {
  const profile = profiles[quality] || profiles.balanced;
  return { ...profile, encoding: quality === 'lossless' ? 'lossless' : safeMode ? 'safe' : 'tight' };
}

export function prioritizeDesktopEncodings(values, encoding, encodings) {
  if (!encoding) return values;
  const preferred = encoding === 'lossless'
    ? [encodings.encodingCopyRect, encodings.encodingZRLE, encodings.encodingHextile, encodings.encodingZlib, encodings.encodingRaw]
    : [encodings.encodingCopyRect, encodings.encodingTight, encodings.encodingTightPNG];
  const remaining = values.filter(value => {
    if (preferred.includes(value) || (encoding !== 'tight' && value === encodings.encodingH264)) return false;
    if (encoding !== 'lossless') return true;
    // Only advertise lossless pixel encodings in this mode. Tight can embed
    // JPEG, so even a server retaining its earlier JPEG settings won't use it.
    return ![encodings.encodingJPEG, encodings.encodingTight, encodings.encodingTightPNG].includes(value)
      && !(value >= encodings.pseudoEncodingQualityLevel0 && value <= encodings.pseudoEncodingQualityLevel9);
  });
  return [...preferred.filter(value => values.includes(value)), ...remaining];
}

// A quiet desktop isn't an error. Only time out a request that we actually
// sent, and count a completed pixel update rather than a TCP/WebSocket pong.
export function createDesktopWatchdog({ probe, fail, now = () => performance.now(), idleMs = 30_000, timeoutMs = 15_000, startupMs = 30_000 }) {
  let lastPoll = now();
  let startupDeadline = lastPoll + startupMs;
  let lastFrame = null;
  let probeAt = null;
  let stopped = false;
  return {
    connected() { startupDeadline = now() + startupMs; },
    frame() { lastFrame = now(); probeAt = null; },
    stop() { stopped = true; },
    poll() {
      if (stopped) return;
      const time = now();
      if (time - lastPoll > timeoutMs) {
        // Timers may stop during sleep or while the window is hidden. Allow
        // fresh evidence instead of treating time asleep as a failed probe.
        if (lastFrame === null) startupDeadline = time + startupMs;
        probeAt = null;
      }
      lastPoll = time;
      if (lastFrame === null) {
        if (time < startupDeadline) return;
        stopped = true;
        fail('等待远程桌面首帧超时');
      } else if (probeAt !== null) {
        if (time - probeAt < timeoutMs) return;
        stopped = true;
        fail('远程桌面未响应');
      } else if (time - lastFrame >= idleMs) {
        // Mark first so an immediate reply during the probe can clear it.
        probeAt = time;
        probe();
      }
    }
  };
}
