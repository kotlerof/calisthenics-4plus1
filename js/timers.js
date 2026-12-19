// Таймеры на основе timestamps (Date.now()), чтобы не отставать при блокировке экрана iPhone.
// Плюс Web Audio сигнал и Screen Wake Lock.

let audioCtx = null;

export function unlockAudio() {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    if (!audioCtx) {
      audioCtx = new AudioContextClass();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
  } catch {
    // ignore
  }
}

export function playBeep(enabled = true, kind = 'rest') {
  if (!enabled) return;
  try {
    unlockAudio();
    if (!audioCtx || audioCtx.state !== 'running') return;
    const now = audioCtx.currentTime;
    const notes = kind === 'done' ? [660, 880, 990] : [740, 980];

    notes.forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.16);
      gain.gain.setValueAtTime(0.001, now + i * 0.16);
      gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.16 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.16 + 0.14);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + i * 0.16);
      osc.stop(now + i * 0.16 + 0.15);
    });
  } catch {
    // ignore
  }
}

export function formatMMSS(totalSeconds) {
  const s = Math.max(0, Math.ceil(totalSeconds));
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

export function formatElapsed(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

// Состояние общего таймера:
// { durationSec, running, startedAt, elapsedBeforeMs }
export function createWorkoutTimer(durationMin) {
  return {
    durationSec: durationMin * 60,
    running: false,
    startedAt: null,
    elapsedBeforeMs: 0,
  };
}

export function getWorkoutElapsedSec(timer, now = Date.now()) {
  if (!timer) return 0;
  const activeMs = timer.running && timer.startedAt ? Math.max(0, now - timer.startedAt) : 0;
  return Math.floor((timer.elapsedBeforeMs + activeMs) / 1000);
}

export function getWorkoutRemainingSec(timer, now = Date.now()) {
  if (!timer) return 0;
  const elapsed = getWorkoutElapsedSec(timer, now);
  return Math.max(0, timer.durationSec - elapsed);
}

export function startWorkoutTimer(timer, now = Date.now()) {
  if (timer.running) return timer;
  return { ...timer, running: true, startedAt: now };
}

export function pauseWorkoutTimer(timer, now = Date.now()) {
  if (!timer.running) return timer;
  const delta = timer.startedAt ? Math.max(0, now - timer.startedAt) : 0;
  return {
    ...timer,
    running: false,
    startedAt: null,
    elapsedBeforeMs: timer.elapsedBeforeMs + delta,
  };
}

// Состояние обратного отсчёта (отдых, разминка, заминка, статика):
// { totalSec, running, endsAt, pausedRemainingMs, key?, label? }
export function createCountdown(seconds, extra = {}, now = Date.now()) {
  return {
    totalSec: seconds,
    running: true,
    endsAt: now + seconds * 1000,
    pausedRemainingMs: 0,
    ...extra,
  };
}

export function getCountdownRemainingMs(cd, now = Date.now()) {
  if (!cd) return 0;
  if (cd.running && cd.endsAt) {
    return Math.max(0, cd.endsAt - now);
  }
  return Math.max(0, cd.pausedRemainingMs || 0);
}

export function extendCountdown(cd, addSeconds, now = Date.now()) {
  if (!cd) return null;
  const rem = getCountdownRemainingMs(cd, now) + addSeconds * 1000;
  const newTotal = Math.max(cd.totalSec, Math.ceil(rem / 1000));
  if (cd.running) {
    return { ...cd, totalSec: newTotal, endsAt: now + rem };
  }
  return { ...cd, totalSec: newTotal, pausedRemainingMs: rem };
}

// Wake Lock helper
let wakeLockSentinel = null;
let wakeLockWanted = false;

export async function requestWakeLock() {
  wakeLockWanted = true;
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  if (wakeLockSentinel && !wakeLockSentinel.released) return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel.addEventListener('release', () => {
      wakeLockSentinel = null;
    });
  } catch {
    wakeLockSentinel = null;
  }
}

export async function releaseWakeLock() {
  wakeLockWanted = false;
  if (wakeLockSentinel) {
    try {
      await wakeLockSentinel.release();
    } catch {
      // ignore
    }
    wakeLockSentinel = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wakeLockWanted) {
    requestWakeLock();
  }
});
