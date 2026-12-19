// Локальное хранение состояния, черновика и бэкап в JSON.

const STORAGE_KEY = 'c41.v1';
export const APP_ID = 'calisthenics-4plus1';
export const APP_VERSION = 1;

export function createDefaultState() {
  return {
    history: [],
    maxes: {
      pullups: 7,
      dips: 15,
      pushups: 20,
    },
    settings: {
      autoRest: true,
      restSec: null, // null = использовать restSec блока (75 с для Дней 1–4, 60 с для Дня 5)
      sound: true,
      keepAwake: true,
    },
    draft: null,
  };
}

function normalizeState(raw) {
  const def = createDefaultState();
  if (!raw || typeof raw !== 'object') return def;

  const history = Array.isArray(raw.history) ? raw.history : [];
  const maxes = {
    pullups: Number.isFinite(Number(raw.maxes?.pullups)) ? Math.max(0, Math.round(Number(raw.maxes.pullups))) : def.maxes.pullups,
    dips: Number.isFinite(Number(raw.maxes?.dips)) ? Math.max(0, Math.round(Number(raw.maxes.dips))) : def.maxes.dips,
    pushups: Number.isFinite(Number(raw.maxes?.pushups)) ? Math.max(0, Math.round(Number(raw.maxes.pushups))) : def.maxes.pushups,
  };

  const allowedRest = [60, 75, 90];
  const restSec = allowedRest.includes(raw.settings?.restSec) ? raw.settings.restSec : null;

  const settings = {
    autoRest: typeof raw.settings?.autoRest === 'boolean' ? raw.settings.autoRest : def.settings.autoRest,
    restSec,
    sound: typeof raw.settings?.sound === 'boolean' ? raw.settings.sound : def.settings.sound,
    keepAwake: typeof raw.settings?.keepAwake === 'boolean' ? raw.settings.keepAwake : def.settings.keepAwake,
  };

  const draft = raw.draft && typeof raw.draft === 'object' && raw.draft.dayId ? raw.draft : null;

  return { history, maxes, settings, draft };
}

export function loadState() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultState();
    return normalizeState(JSON.parse(raw));
  } catch {
    return createDefaultState();
  }
}

export function saveState(state) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function clearAllStorage() {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
  return createDefaultState();
}

export function buildExportPayload(state) {
  return {
    app: APP_ID,
    version: APP_VERSION,
    exportedAt: new Date().toISOString(),
    history: state.history,
    maxes: state.maxes,
    settings: state.settings,
  };
}

export function downloadBackup(state) {
  const payload = buildExportPayload(state);
  const dateStr = new Date().toISOString().slice(0, 10);
  const fileName = `calisthenics-4plus1-${dateStr}.json`;
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 100);
  return fileName;
}

export function parseImportPayload(text) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Файл не содержит JSON-объект.');
  }
  if (parsed.app !== APP_ID) {
    throw new Error('Этот файл не относится к Calisthenics 4+1.');
  }
  if (!Array.isArray(parsed.history)) {
    throw new Error('В файле отсутствует корректный журнал тренировок.');
  }
  return normalizeState({
    history: parsed.history,
    maxes: parsed.maxes,
    settings: parsed.settings,
    draft: null,
  });
}
