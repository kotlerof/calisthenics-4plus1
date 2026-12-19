import { DAYS, MAX_ITEMS, POSITIONS, getDayById, getTotalRounds } from './program.js';
import {
  clearAllStorage,
  downloadBackup,
  loadState,
  parseImportPayload,
  saveState,
} from './storage.js';
import {
  createCountdown,
  createWorkoutTimer,
  extendCountdown,
  formatElapsed,
  formatMMSS,
  getCountdownRemainingMs,
  getWorkoutElapsedSec,
  getWorkoutRemainingSec,
  pauseWorkoutTimer,
  playBeep,
  releaseWakeLock,
  requestWakeLock,
  startWorkoutTimer,
  unlockAudio,
} from './timers.js';

const APP_VER = 'v1.0';

const appEl = document.getElementById('app');
const modalRoot = document.getElementById('modal-root');
const toastRoot = document.getElementById('toast-root');

let state = loadState();
let route = 'home'; // 'home' | 'progress' | 'workout'
let activeDraft = null; // working copy when route === 'workout'
let warmupOpen = true;
let cooldownOpen = false;
let dockMenuOpen = false;
let openCues = {}; // { [exId]: true }
let openHistoryIds = {}; // { [sessionId]: true }
let tickTimerId = null;

// --- Helpers ---
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(text, tone = 'lime') {
  const el = document.createElement('div');
  el.className = `toast ${tone === 'lime' ? '' : tone}`;
  el.textContent = text;
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 2800);
}

function openModal({ title, text, buttons }) {
  modalRoot.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop>
      <div class="modal-sheet" role="dialog" aria-modal="true">
        <h2 class="modal-title">${esc(title)}</h2>
        ${text ? `<p class="modal-text">${esc(text)}</p>` : ''}
        ${buttons
          .map(
            (b, i) => `
          <button type="button" class="btn btn-full ${b.className || 'btn-secondary'}" data-modal-btn="${i}">
            ${esc(b.label)}
          </button>
        `
          )
          .join('')}
      </div>
    </div>
  `;
  const close = () => {
    modalRoot.innerHTML = '';
  };
  modalRoot.querySelector('[data-modal-backdrop]').addEventListener('click', (e) => {
    if (e.target.hasAttribute('data-modal-backdrop')) close();
  });
  modalRoot.querySelectorAll('[data-modal-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-modal-btn'));
      const def = buttons[idx];
      close();
      if (def && typeof def.onClick === 'function') def.onClick();
    });
  });
}

function getIsoWeekKey(dateInput) {
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  const tmp = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((tmp - yearStart) / 86400000 + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function formatDateRu(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}

function formatDateTimeRu(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getWeekStats() {
  const curWeek = getIsoWeekKey(Date.now());
  const doneMain = new Set();
  let bonusDone = false;
  for (const s of state.history) {
    if (getIsoWeekKey(s.finishedAt || s.startedAt) === curWeek) {
      const day = getDayById(s.dayId);
      if (!day) continue;
      if (day.bonus) bonusDone = true;
      else doneMain.add(day.id);
    }
  }
  return { doneMain, bonusDone, mainCount: doneMain.size };
}

function getLastSessionForDay(dayId) {
  let latest = null;
  for (const s of state.history) {
    if (s.dayId !== dayId) continue;
    if (!latest || new Date(s.finishedAt || s.startedAt) > new Date(latest.finishedAt || latest.startedAt)) {
      latest = s;
    }
  }
  return latest;
}

function getExercisePrevValues(lastSession, blockIdx, exId) {
  if (!lastSession || !lastSession.sets || !lastSession.sets[blockIdx]) return [];
  const blockSets = lastSession.sets[blockIdx];
  const rounds = Object.keys(blockSets)
    .map(Number)
    .sort((a, b) => a - b);
  const vals = [];
  for (const r of rounds) {
    const entry = blockSets[r]?.[exId];
    if (entry && blockSets[r].done) {
      vals.push(Number(entry.value));
    }
  }
  return vals;
}

function shouldShowProgressionTip(ex, prevVals) {
  if (!prevVals.length || !ex.targetMax) return false;
  return prevVals.every((v) => v >= ex.targetMax);
}

function getEffectiveRestSec(blockRestSec) {
  return state.settings.restSec ?? blockRestSec;
}

function persistState() {
  saveState(state);
}

function saveDraft() {
  if (!activeDraft) return;
  state.draft = activeDraft;
  persistState();
}

function createDraftForDay(day) {
  const last = getLastSessionForDay(day.id);
  const sets = {};
  const weights = {};

  day.blocks.forEach((block, bIdx) => {
    sets[bIdx] = {};
    block.exercises.forEach((ex) => {
      if (ex.weight) {
        // prefer last used weight for this exercise
        let lastWeight = null;
        if (last?.sets?.[bIdx]) {
          for (const rKey of Object.keys(last.sets[bIdx])) {
            const w = last.sets[bIdx][rKey]?.[ex.id]?.weight;
            if (w && ex.weight.options.includes(w)) lastWeight = w;
          }
        }
        weights[ex.id] = lastWeight || ex.weight.default;
      }
    });

    for (let r = 1; r <= block.rounds; r++) {
      const roundObj = { done: false };
      block.exercises.forEach((ex) => {
        const prev = last?.sets?.[bIdx]?.[r]?.[ex.id]?.value;
        const val = Number.isFinite(Number(prev)) ? Number(prev) : ex.default;
        roundObj[ex.id] = {
          value: val,
          weight: ex.weight ? weights[ex.id] : null,
        };
      });
      sets[bIdx][r] = roundObj;
    }
  });

  return {
    id: `s-${Date.now()}`,
    dayId: day.id,
    startedAt: new Date().toISOString(),
    warmupDone: {},
    cooldownDone: {},
    weights,
    sets,
    workoutTimer: createWorkoutTimer(day.durationMin),
    restTimer: null,
    stepTimer: null,
  };
}

function countCompletedRounds(day, draft) {
  let done = 0;
  day.blocks.forEach((b, bIdx) => {
    for (let r = 1; r <= b.rounds; r++) {
      if (draft.sets[bIdx]?.[r]?.done) done++;
    }
  });
  return done;
}

function startDay(dayId) {
  unlockAudio();
  const day = getDayById(dayId);
  if (!day) return;
  activeDraft = createDraftForDay(day);
  warmupOpen = true;
  cooldownOpen = false;
  dockMenuOpen = false;
  route = 'workout';
  saveDraft();
  if (state.settings.keepAwake) requestWakeLock();
  render();
  window.scrollTo(0, 0);
}

function resumeDraft() {
  unlockAudio();
  if (!state.draft || !getDayById(state.draft.dayId)) {
    state.draft = null;
    persistState();
    render();
    return;
  }
  activeDraft = state.draft;
  warmupOpen = true;
  cooldownOpen = false;
  dockMenuOpen = false;
  route = 'workout';
  if (state.settings.keepAwake) requestWakeLock();
  render();
  window.scrollTo(0, 0);
}

function ensureWorkoutTimerStarted() {
  if (!activeDraft) return;
  if (!activeDraft.workoutTimer.running) {
    activeDraft.workoutTimer = startWorkoutTimer(activeDraft.workoutTimer);
  }
}

function startRestTimer(seconds) {
  if (!activeDraft) return;
  activeDraft.restTimer = createCountdown(seconds, { kind: 'rest' });
  saveDraft();
  updateTimerDom();
}

function stopRestTimer() {
  if (!activeDraft) return;
  activeDraft.restTimer = null;
  saveDraft();
  updateTimerDom();
}

function startStepTimer(key, seconds, label, markInfo) {
  if (!activeDraft) return;
  unlockAudio();
  ensureWorkoutTimerStarted();
  // Toggle off if already running same key
  if (activeDraft.stepTimer && activeDraft.stepTimer.key === key && activeDraft.stepTimer.running) {
    activeDraft.stepTimer = null;
    saveDraft();
    render();
    return;
  }
  activeDraft.stepTimer = createCountdown(seconds, {
    key,
    label,
    markInfo: markInfo || null,
  });
  saveDraft();
  render();
}

function finishWorkout() {
  if (!activeDraft) return;
  const day = getDayById(activeDraft.dayId);
  if (!day) return;

  const totalRounds = getTotalRounds(day);
  const completedRounds = countCompletedRounds(day, activeDraft);
  const durationSec = Math.max(getWorkoutElapsedSec(activeDraft.workoutTimer), 60);

  // Sync current weights into each exercise entry for history clarity
  const setsCopy = JSON.parse(JSON.stringify(activeDraft.sets));
  const newRecords = [];

  day.blocks.forEach((block, bIdx) => {
    for (let r = 1; r <= block.rounds; r++) {
      const roundObj = setsCopy[bIdx]?.[r];
      if (!roundObj) continue;
      block.exercises.forEach((ex) => {
        if (roundObj[ex.id]) {
          if (ex.weight) roundObj[ex.id].weight = activeDraft.weights[ex.id] || ex.weight.default;
          if (roundObj.done && ex.maxKey) {
            const val = Number(roundObj[ex.id].value);
            if (val > state.maxes[ex.maxKey]) {
              state.maxes[ex.maxKey] = val;
              const maxDef = MAX_ITEMS.find((m) => m.key === ex.maxKey);
              if (maxDef && !newRecords.includes(`${maxDef.label} ${val}`)) {
                newRecords.push(`${maxDef.label} ${val}`);
              }
            }
          }
        }
      });
    }
  });

  const session = {
    id: activeDraft.id,
    dayId: day.id,
    startedAt: activeDraft.startedAt,
    finishedAt: new Date().toISOString(),
    durationSec,
    completedRounds,
    totalRounds,
    sets: setsCopy,
  };

  state.history.unshift(session);
  state.draft = null;
  activeDraft = null;
  persistState();
  releaseWakeLock();
  playBeep(state.settings.sound, 'done');

  route = 'home';
  render();
  window.scrollTo(0, 0);

  if (newRecords.length) {
    showToast(`Новый рекорд: ${newRecords.join(', ')}`);
  } else {
    showToast(`Тренировка сохранена (${completedRounds}/${totalRounds} кр.)`);
  }
}

function handleExitWorkout() {
  openModal({
    title: 'Выйти из тренировки?',
    text: 'Можно свернуть и продолжить позже — все отметки и таймеры сохранятся.',
    buttons: [
      {
        label: 'Свернуть и сохранить черновик',
        className: 'btn-lime',
        onClick: () => {
          saveDraft();
          activeDraft = null;
          releaseWakeLock();
          route = 'home';
          render();
          window.scrollTo(0, 0);
          showToast('Черновик сохранён', 'orange');
        },
      },
      {
        label: 'Отменить без сохранения',
        className: 'btn-danger',
        onClick: () => {
          openModal({
            title: 'Удалить текущую тренировку?',
            text: 'Все отмеченные подходы этого занятия будут потеряны.',
            buttons: [
              {
                label: 'Да, удалить',
                className: 'btn-danger',
                onClick: () => {
                  state.draft = null;
                  activeDraft = null;
                  persistState();
                  releaseWakeLock();
                  route = 'home';
                  render();
                  window.scrollTo(0, 0);
                  showToast('Незавершённая тренировка удалена.', 'red');
                },
              },
              { label: 'Остаться', className: 'btn-secondary' },
            ],
          });
        },
      },
      { label: 'Остаться в тренировке', className: 'btn-secondary' },
    ],
  });
}

// --- Icons (inline SVG) ---
const ICONS = {
  dumbbell: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 6.5v11"/><path d="M17.5 6.5v11"/><path d="M3 9v6"/><path d="M21 9v6"/><path d="M6.5 12h11"/></svg>`,
  chart: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/></svg>`,
  chevDown: `<svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`,
  gear: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  back: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>`,
};

// --- Renderers ---
function renderTopHeader() {
  const { mainCount, bonusDone } = getWeekStats();
  return `
    <header class="top-header">
      <div class="brand">
        <span class="brand-mark">4+1</span>
        <span class="brand-name">Calisthenics</span>
      </div>
      <div class="week-pill">
        <span>Неделя: ${mainCount}/4</span>
        ${bonusDone ? `<span class="bonus-chip">+1</span>` : ''}
      </div>
    </header>
  `;
}

function renderBottomNav() {
  return `
    <nav class="bottom-nav" aria-label="Навигация">
      <button type="button" class="nav-btn ${route === 'home' ? 'active' : ''}" data-nav="home">
        ${ICONS.dumbbell}
        <span>Тренировки</span>
      </button>
      <button type="button" class="nav-btn ${route === 'progress' ? 'active' : ''}" data-nav="progress">
        ${ICONS.chart}
        <span>Прогресс</span>
      </button>
    </nav>
  `;
}

function renderHome() {
  const { doneMain, bonusDone, mainCount } = getWeekStats();
  const mainDays = DAYS.filter((d) => !d.bonus);
  const recommendedDay = mainDays.find((d) => !doneMain.has(d.id)) || null;
  const draftDay = state.draft ? getDayById(state.draft.dayId) : null;

  return `
    ${renderTopHeader()}
    <main class="main-content">
      <section class="card">
        <div class="week-card-head">
          <div class="week-card-title">Прогресс недели</div>
          <div class="week-card-sub">${mainCount}/4${bonusDone ? ' + 1 бонус' : ''}</div>
        </div>
        <div class="week-track">
          ${mainDays
            .map((d) => {
              const isDone = doneMain.has(d.id);
              const isNext = !isDone && recommendedDay && recommendedDay.id === d.id;
              return `
                <div class="week-seg ${isDone ? 'done' : isNext ? 'next' : ''}">
                  <div class="week-bar"></div>
                  <div class="week-seg-label">День ${d.number}</div>
                </div>
              `;
            })
            .join('')}
          <div class="week-bonus-wrap ${bonusDone ? 'done' : ''}">
            <div class="week-bonus-dot">${bonusDone ? '✓' : '+1'}</div>
            <div class="week-seg-label">Бонус</div>
          </div>
        </div>
      </section>

      ${
        draftDay
          ? `
        <section class="draft-banner">
          <div>
            <div class="draft-banner-title">Незавершённая тренировка</div>
            <div class="draft-banner-sub">${esc(draftDay.title)} · ${countCompletedRounds(draftDay, state.draft)}/${getTotalRounds(draftDay)} кругов</div>
          </div>
          <div class="draft-actions">
            <button type="button" class="btn btn-orange" data-action="resume-draft">Продолжить</button>
            <button type="button" class="btn btn-danger" data-action="discard-draft">Удалить</button>
          </div>
        </section>
      `
          : ''
      }

      <h2 class="section-title">Программа · 4 основных + бонус</h2>
      <div class="day-list">
        ${DAYS.map((day) => {
          const pos = POSITIONS[day.position];
          const isDone = day.bonus ? bonusDone : doneMain.has(day.id);
          const isRec = recommendedDay && recommendedDay.id === day.id && !draftDay;
          const last = getLastSessionForDay(day.id);
          const totalR = getTotalRounds(day);
          const btnClass = isRec
            ? 'btn-lime'
            : day.bonus
            ? 'btn-blue'
            : 'btn-secondary';

          return `
            <article class="card day-card pos-${day.position} ${isRec ? 'recommended' : ''} ${isDone ? 'completed' : ''}">
              <div class="day-card-top">
                <div class="day-badges">
                  <span class="badge badge-${day.position}">${pos.label}</span>
                  ${isDone ? `<span class="badge badge-done ${day.bonus ? 'floor' : ''}">✓ На неделе</span>` : ''}
                  ${isRec ? `<span class="badge badge-next">Следующая</span>` : ''}
                </div>
                <span class="day-duration">${day.durationMin} мин · ${totalR} кр.</span>
              </div>
              <div>
                <h3 class="day-title">${esc(day.title)}</h3>
                <p class="day-subtitle">${esc(day.subtitle)}</p>
              </div>
              <div class="day-meta-row">
                <span>Последняя: ${last ? formatDateRu(last.finishedAt || last.startedAt) : 'Ещё не выполнялась'}</span>
              </div>
              <button type="button" class="btn btn-full ${btnClass}" data-start-day="${day.id}">
                ${isRec ? 'Начать' : 'Открыть'}
              </button>
            </article>
          `;
        }).join('')}
      </div>
    </main>
    ${renderBottomNav()}
  `;
}

function renderWarmupSection(list, sectionKey, title, isOpen) {
  const doneMap = sectionKey === 'warmup' ? activeDraft.warmupDone : activeDraft.cooldownDone;
  const doneCount = list.filter((s) => doneMap[s.id]).length;
  const totalSec = list.reduce((sum, s) => sum + s.seconds, 0);
  const mins = Math.max(1, Math.round(totalSec / 60));

  return `
    <section class="card">
      <button type="button" class="collapsible-head" data-toggle-section="${sectionKey}">
        <span class="collapsible-title">
          ${esc(title)}
          <span class="collapsible-meta">${doneCount}/${list.length} · ~${mins} мин</span>
        </span>
        <svg class="chev ${isOpen ? 'open' : ''}" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
      </button>
      ${
        isOpen
          ? `
        <div class="step-list">
          ${list
            .map((step) => {
              const isDone = Boolean(doneMap[step.id]);
              const timerKey = `${sectionKey}:${step.id}`;
              const isRunning = activeDraft.stepTimer && activeDraft.stepTimer.key === timerKey && activeDraft.stepTimer.running;
              const remSec = isRunning ? Math.ceil(getCountdownRemainingMs(activeDraft.stepTimer) / 1000) : step.seconds;
              return `
                <div class="step-row ${isDone ? 'done' : ''} ${isRunning ? 'running' : ''}">
                  <button type="button" class="step-check" data-toggle-step="${sectionKey}:${step.id}" aria-label="Отметить шаг">
                    ${isDone ? '✓' : ''}
                  </button>
                  <div class="step-info">
                    <div class="step-name">${esc(step.name)}</div>
                    <div class="step-time">${esc(step.label)}</div>
                  </div>
                  <button
                    type="button"
                    class="play-btn ${isRunning ? 'active' : ''}"
                    data-step-timer="${esc(timerKey)}"
                    data-step-sec="${step.seconds}"
                    data-step-label="${esc(step.name)}"
                    data-step-section="${sectionKey}"
                    data-step-id="${step.id}"
                  >
                    <span data-timer-key="${esc(timerKey)}">${isRunning ? formatMMSS(remSec) : `▶ ${step.seconds}с`}</span>
                  </button>
                </div>
              `;
            })
            .join('')}
        </div>
      `
          : ''
      }
    </section>
  `;
}

function renderWorkout() {
  const day = getDayById(activeDraft.dayId);
  if (!day) {
    route = 'home';
    return renderHome();
  }
  const pos = POSITIONS[day.position];
  const last = getLastSessionForDay(day.id);
  const completedRounds = countCompletedRounds(day, activeDraft);
  const totalRounds = getTotalRounds(day);

  const activeStepRunning = activeDraft.stepTimer && activeDraft.stepTimer.running;
  const activeStepRem = activeStepRunning ? Math.ceil(getCountdownRemainingMs(activeDraft.stepTimer) / 1000) : 0;

  return `
    <header class="workout-header">
      <button type="button" class="back-btn" data-action="exit-workout">
        ${ICONS.back}
        <span>Выйти</span>
      </button>
      <div class="workout-header-title">${esc(day.title)}</div>
      <div class="round-counter" id="header-rounds">${completedRounds}/${totalRounds} кр.</div>
    </header>

    <main class="main-content workout-mode">
      <div class="pos-banner pos-${day.position}">
        <div>
          <div class="pos-banner-label">${pos.badge}</div>
          <div class="pos-banner-sub">${day.durationMin} мин · перевешивать снаряд не нужно</div>
        </div>
      </div>

      ${
        activeStepRunning
          ? `
        <div class="step-countdown-banner" id="step-banner">
          <div class="step-countdown-label">${esc(activeDraft.stepTimer.label || 'Таймер')}</div>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="step-countdown-time" id="step-banner-time">${formatMMSS(activeStepRem)}</span>
            <button type="button" class="rest-mini-btn stop" data-action="stop-step-timer">Стоп</button>
          </div>
        </div>
      `
          : ''
      }

      ${renderWarmupSection(day.warmup, 'warmup', 'Разминка', warmupOpen)}

      ${day.blocks
        .map((block, bIdx) => {
          const restSec = getEffectiveRestSec(block.restSec);
          return `
            <section class="card block-card">
              <div class="block-head">
                <h2 class="block-title">${esc(block.name)}</h2>
                <span class="block-meta">${block.rounds} кр. · отдых ${restSec} с</span>
              </div>
              ${block.note ? `<p class="block-note">${esc(block.note)}</p>` : ''}

              ${block.exercises
                .map((ex) => {
                  const prevVals = getExercisePrevValues(last, bIdx, ex.id);
                  const progTip = shouldShowProgressionTip(ex, prevVals);
                  const cueOpen = Boolean(openCues[ex.id]);
                  const curWeight = ex.weight ? activeDraft.weights[ex.id] || ex.weight.default : null;

                  return `
                    <div class="ex-overview">
                      <div class="ex-overview-top">
                        <div class="ex-name">${esc(ex.name)}</div>
                        <div class="ex-target">Цель: ${esc(ex.target)} ${esc(ex.unit)}</div>
                      </div>
                      ${
                        prevVals.length
                          ? `<div class="ex-prev">Прошлый раз: ${prevVals.join(' · ')}</div>`
                          : ''
                      }
                      ${
                        progTip
                          ? `<div class="ex-progress-tip">↑ Пора прибавить: +1 повтор или тяжелее</div>`
                          : ''
                      }
                      ${
                        ex.weight
                          ? `
                        <div class="chip-row">
                          <span class="chip-label">Вес:</span>
                          ${ex.weight.options
                            .map(
                              (opt) => `
                            <button
                              type="button"
                              class="chip ${curWeight === opt ? 'active' : ''}"
                              data-weight-ex="${ex.id}"
                              data-weight-val="${esc(opt)}"
                            >${esc(opt === 'Свой' ? 'Свой' : `${opt} кг`)}</button>
                          `
                            )
                            .join('')}
                        </div>
                      `
                          : ''
                      }
                      ${
                        ex.cue
                          ? `
                        <button type="button" class="ex-cue-toggle" data-toggle-cue="${ex.id}">
                          <span>${cueOpen ? '▾' : '▸'} Техника и безопасность</span>
                        </button>
                        ${cueOpen ? `<div class="ex-cue-text">${esc(ex.cue)}</div>` : ''}
                      `
                          : ''
                      }
                    </div>
                  `;
                })
                .join('')}

              ${Array.from({ length: block.rounds }, (_, idx) => idx + 1)
                .map((r) => {
                  const roundObj = activeDraft.sets[bIdx]?.[r] || { done: false };
                  const isDone = Boolean(roundObj.done);
                  return `
                    <div class="round-card ${isDone ? 'done' : ''}" data-round-card="${bIdx}-${r}">
                      <div class="round-head">
                        <span class="round-title">Круг ${r}</span>
                        <button
                          type="button"
                          class="round-done-btn"
                          data-toggle-round="${bIdx}:${r}"
                          data-block-rest="${restSec}"
                        >
                          ${isDone ? '✓ Выполнено' : `Круг ${r} ✓`}
                        </button>
                      </div>
                      ${block.exercises
                        .map((ex) => {
                          const val = roundObj[ex.id]?.value ?? ex.default;
                          const timerKey = `ex:${bIdx}:${r}:${ex.id}`;
                          const isRunning =
                            activeDraft.stepTimer && activeDraft.stepTimer.key === timerKey && activeDraft.stepTimer.running;
                          const remSec = isRunning
                            ? Math.ceil(getCountdownRemainingMs(activeDraft.stepTimer) / 1000)
                            : val;
                          return `
                            <div class="round-ex-row">
                              <div class="round-ex-label">
                                <span class="round-ex-name">${esc(ex.name)}</span>
                                <span class="round-ex-unit">${esc(ex.unit)}</span>
                              </div>
                              <div class="round-ex-controls">
                                <div class="stepper">
                                  <button type="button" class="stepper-btn" data-step-val="-1" data-b="${bIdx}" data-r="${r}" data-ex="${ex.id}" aria-label="Уменьшить">−</button>
                                  <input
                                    type="number"
                                    inputmode="numeric"
                                    class="stepper-input"
                                    value="${val}"
                                    data-input-val="1"
                                    data-b="${bIdx}"
                                    data-r="${r}"
                                    data-ex="${ex.id}"
                                  />
                                  <button type="button" class="stepper-btn" data-step-val="1" data-b="${bIdx}" data-r="${r}" data-ex="${ex.id}" aria-label="Увеличить">+</button>
                                </div>
                                ${
                                  ex.timed
                                    ? `
                                  <button
                                    type="button"
                                    class="play-btn ${isRunning ? 'active' : ''}"
                                    data-step-timer="${esc(timerKey)}"
                                    data-step-sec="${Math.max(1, val)}"
                                    data-step-label="${esc(ex.name)} · круг ${r}"
                                  >
                                    <span data-timer-key="${esc(timerKey)}">${isRunning ? formatMMSS(remSec) : `▶ ${val}с`}</span>
                                  </button>
                                `
                                    : ''
                                }
                              </div>
                            </div>
                          `;
                        })
                        .join('')}
                    </div>
                  `;
                })
                .join('')}
            </section>
          `;
        })
        .join('')}

      ${renderWarmupSection(day.cooldown, 'cooldown', 'Заминка', cooldownOpen)}

      <button type="button" class="btn btn-lime btn-full" data-action="finish-workout">
        Завершить тренировку
      </button>
    </main>

    ${renderTimerDock()}
  `;
}

function renderTimerDock() {
  const wt = activeDraft.workoutTimer;
  const rem = getWorkoutRemainingSec(wt);
  const elapsed = getWorkoutElapsedSec(wt);
  const rest = activeDraft.restTimer;
  const restActive = Boolean(rest && rest.running);
  const restRemMs = restActive ? getCountdownRemainingMs(rest) : 0;
  const restPct = restActive && rest.totalSec > 0 ? Math.min(100, (restRemMs / (rest.totalSec * 1000)) * 100) : 0;

  return `
    <div class="timer-dock" id="timer-dock">
      ${
        dockMenuOpen
          ? `
        <div class="dock-popover">
          <button type="button" class="mini-toggle ${state.settings.autoRest ? 'on' : ''}" data-action="toggle-autorest">
            ${state.settings.autoRest ? '●' : '○'} Автоотдых
          </button>
          <button type="button" class="mini-toggle ${state.settings.sound ? 'on' : ''}" data-action="toggle-sound">
            ${state.settings.sound ? '●' : '○'} Звук
          </button>
          <button type="button" class="mini-toggle ${state.settings.keepAwake ? 'on' : ''}" data-action="toggle-awake">
            ${state.settings.keepAwake ? '●' : '○'} Экран
          </button>
        </div>
      `
          : ''
      }
      <div class="rest-progress-track" id="rest-track" style="${restActive ? '' : 'display:none;'}">
        <div class="rest-progress-fill" id="rest-fill" style="width:${restPct.toFixed(1)}%;"></div>
      </div>
      <div class="timer-dock-row">
        <div class="total-timer-box">
          <button
            type="button"
            class="total-timer-toggle ${wt.running ? 'running' : ''}"
            id="wt-toggle"
            data-action="toggle-workout-timer"
            aria-label="Старт или пауза общего таймера"
          >${wt.running ? '❚❚' : '▶'}</button>
          <div class="total-timer-text">
            <span class="total-timer-main" id="wt-remaining">${formatMMSS(rem)}</span>
            <span class="total-timer-sub" id="wt-elapsed">Прошло ${formatElapsed(elapsed)}</span>
          </div>
        </div>

        <div class="rest-box" id="rest-box">
          ${
            restActive
              ? `
            <div class="rest-active">
              <span class="rest-countdown" id="rest-countdown">${formatMMSS(restRemMs / 1000)}</span>
              <button type="button" class="rest-mini-btn" data-action="extend-rest">+15</button>
              <button type="button" class="rest-mini-btn stop" data-action="stop-rest">Стоп</button>
            </div>
          `
              : `
            <div class="rest-chips">
              <button type="button" class="rest-chip" data-start-rest="60">60</button>
              <button type="button" class="rest-chip" data-start-rest="75">75</button>
              <button type="button" class="rest-chip" data-start-rest="90">90</button>
            </div>
          `
          }
        </div>

        <button
          type="button"
          class="gear-btn ${dockMenuOpen ? 'open' : ''}"
          data-action="toggle-dock-menu"
          aria-label="Быстрые настройки таймеров"
        >${ICONS.gear}</button>
      </div>
    </div>
  `;
}

function renderProgress() {
  const totalSessions = state.history.length;
  const totalMin = Math.round(state.history.reduce((sum, s) => sum + (s.durationSec || 0), 0) / 60);

  return `
    ${renderTopHeader()}
    <main class="main-content">
      <section class="card">
        <h2 class="section-title" style="margin-top:0;margin-bottom:10px;">Текущие максимумы</h2>
        <div class="max-list">
          ${MAX_ITEMS.map((item) => {
            const val = state.maxes[item.key] ?? item.start;
            return `
              <div class="max-item">
                <div class="max-item-head">
                  <span class="max-item-name">${esc(item.label)}</span>
                  <span class="max-item-start">Старт: ${item.start}</span>
                </div>
                <div class="max-item-controls">
                  <span class="round-ex-unit">За один подход (${esc(item.unit)})</span>
                  <div class="stepper">
                    <button type="button" class="stepper-btn" data-max-step="-1" data-max-key="${item.key}" aria-label="Уменьшить">−</button>
                    <input type="number" inputmode="numeric" class="stepper-input" value="${val}" data-max-input="${item.key}" />
                    <button type="button" class="stepper-btn" data-max-step="1" data-max-key="${item.key}" aria-label="Увеличить">+</button>
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </section>

      <section class="card">
        <h2 class="section-title" style="margin-top:0;">Журнал тренировок</h2>
        <div class="history-summary">Всего: ${totalSessions} · Время: ${totalMin} мин</div>
        ${
          totalSessions === 0
            ? `
          <div class="empty-state">
            <div>Пока нет завершённых тренировок.</div>
            <button type="button" class="btn btn-lime" data-nav="home">Выбрать тренировку</button>
          </div>
        `
            : `
          <div class="history-list">
            ${state.history
              .map((s) => {
                const day = getDayById(s.dayId);
                const isOpen = Boolean(openHistoryIds[s.id]);
                const durMin = Math.max(1, Math.round((s.durationSec || 0) / 60));
                return `
                  <article class="history-item">
                    <button type="button" class="history-item-head" data-toggle-history="${esc(s.id)}">
                      <div>
                        <div class="history-title">${esc(day ? day.title : s.dayId)}</div>
                        <div class="history-sub">${formatDateTimeRu(s.finishedAt || s.startedAt)} · ${durMin} мин</div>
                      </div>
                      <span class="history-rounds">${s.completedRounds}/${s.totalRounds} кр.</span>
                    </button>
                    ${
                      isOpen && day
                        ? `
                      <div class="history-details">
                        ${day.blocks
                          .map((block, bIdx) => {
                            const bSets = s.sets?.[bIdx] || {};
                            return `
                              <div>
                                <div class="history-block-title">${esc(block.name)}</div>
                                ${block.exercises
                                  .map((ex) => {
                                    const parts = [];
                                    for (let r = 1; r <= block.rounds; r++) {
                                      const rd = bSets[r];
                                      const e = rd?.[ex.id];
                                      if (rd?.done && e) {
                                        const w = e.weight && e.weight !== 'Свой' ? ` (${e.weight}кг)` : '';
                                        parts.push(`${e.value}${w}`);
                                      }
                                    }
                                    return `
                                      <div class="history-ex-line">
                                        <span>${esc(ex.name)}</span>
                                        <span class="history-ex-vals">${parts.length ? esc(parts.join(' · ')) : '—'}</span>
                                      </div>
                                    `;
                                  })
                                  .join('')}
                              </div>
                            `;
                          })
                          .join('')}
                        <button type="button" class="btn btn-danger btn-sm" data-delete-history="${esc(s.id)}">
                          Удалить запись
                        </button>
                      </div>
                    `
                        : ''
                    }
                  </article>
                `;
              })
              .join('')}
          </div>
        `
        }
      </section>

      <section class="card">
        <h2 class="section-title" style="margin-top:0;margin-bottom:4px;">Настройки и бэкап</h2>
        <div class="setting-row">
          <div>
            <div class="setting-label">Автозапуск отдыха</div>
            <div class="setting-sub">Включать таймер после «Круг ✓»</div>
          </div>
          <button type="button" class="switch ${state.settings.autoRest ? 'on' : ''}" data-action="toggle-autorest" aria-label="Автозапуск отдыха"></button>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Звуковой сигнал</div>
            <div class="setting-sub">Короткий бип в конце отдыха и таймера</div>
          </div>
          <button type="button" class="switch ${state.settings.sound ? 'on' : ''}" data-action="toggle-sound" aria-label="Звуковой сигнал"></button>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">Не гасить экран</div>
            <div class="setting-sub">Во время тренировки (если поддерживает браузер)</div>
          </div>
          <button type="button" class="switch ${state.settings.keepAwake ? 'on' : ''}" data-action="toggle-awake" aria-label="Не гасить экран"></button>
        </div>
        <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:8px;">
          <div>
            <div class="setting-label">Отдых по умолчанию</div>
            <div class="setting-sub">Авто: 75 с (Дни 1–4) и 60 с (День 5)</div>
          </div>
          <div class="chip-row">
            ${[
              { val: null, label: 'Авто' },
              { val: 60, label: '60 с' },
              { val: 75, label: '75 с' },
              { val: 90, label: '90 с' },
            ]
              .map(
                (o) => `
              <button
                type="button"
                class="chip ${state.settings.restSec === o.val ? 'active' : ''}"
                data-default-rest="${o.val === null ? 'auto' : o.val}"
              >${o.label}</button>
            `
              )
              .join('')}
          </div>
        </div>

        <div class="backup-actions">
          <button type="button" class="btn btn-lime" data-action="export-json">Экспорт JSON</button>
          <button type="button" class="btn btn-secondary" data-action="import-json-trigger">Импорт JSON</button>
          <input type="file" id="import-file-input" class="sr-only" accept="application/json,.json" />
        </div>

        <button type="button" class="btn btn-danger btn-full" style="margin-top:10px;" data-action="wipe-all">
          Стереть все данные
        </button>

        <div class="version-note">Calisthenics 4+1 · ${APP_VER}</div>
      </section>
    </main>
    ${renderBottomNav()}
  `;
}

function render() {
  if (route === 'workout' && activeDraft) {
    appEl.innerHTML = renderWorkout();
  } else if (route === 'progress') {
    appEl.innerHTML = renderProgress();
  } else {
    route = 'home';
    appEl.innerHTML = renderHome();
  }
}

// --- Timer DOM Updater (runs every 250ms, no full re-render) ---
function updateTimerDom() {
  if (route !== 'workout' || !activeDraft) return;
  const now = Date.now();

  const wtRemEl = document.getElementById('wt-remaining');
  const wtElapEl = document.getElementById('wt-elapsed');
  const wtBtn = document.getElementById('wt-toggle');
  if (wtRemEl && wtElapEl) {
    wtRemEl.textContent = formatMMSS(getWorkoutRemainingSec(activeDraft.workoutTimer, now));
    wtElapEl.textContent = `Прошло ${formatElapsed(getWorkoutElapsedSec(activeDraft.workoutTimer, now))}`;
  }
  if (wtBtn) {
    wtBtn.classList.toggle('running', activeDraft.workoutTimer.running);
    wtBtn.textContent = activeDraft.workoutTimer.running ? '❚❚' : '▶';
  }

  // Rest countdown
  if (activeDraft.restTimer && activeDraft.restTimer.running) {
    const remMs = getCountdownRemainingMs(activeDraft.restTimer, now);
    if (remMs <= 0) {
      activeDraft.restTimer = null;
      saveDraft();
      playBeep(state.settings.sound, 'rest');
      showToast('Отдых завершён — следующий круг!', 'orange');
      const dock = document.getElementById('timer-dock');
      if (dock) {
        dock.outerHTML = renderTimerDock();
      }
      return;
    }
    const cdEl = document.getElementById('rest-countdown');
    const trackEl = document.getElementById('rest-track');
    const fillEl = document.getElementById('rest-fill');
    if (!cdEl) {
      const dock = document.getElementById('timer-dock');
      if (dock) dock.outerHTML = renderTimerDock();
      return;
    }
    cdEl.textContent = formatMMSS(remMs / 1000);
    if (trackEl) trackEl.style.display = '';
    if (fillEl && activeDraft.restTimer.totalSec > 0) {
      const pct = Math.min(100, (remMs / (activeDraft.restTimer.totalSec * 1000)) * 100);
      fillEl.style.width = `${pct.toFixed(1)}%`;
    }
  } else {
    const cdEl = document.getElementById('rest-countdown');
    if (cdEl) {
      const dock = document.getElementById('timer-dock');
      if (dock) dock.outerHTML = renderTimerDock();
    }
  }

  // Step / timed exercise countdown
  if (activeDraft.stepTimer && activeDraft.stepTimer.running) {
    const remMs = getCountdownRemainingMs(activeDraft.stepTimer, now);
    if (remMs <= 0) {
      const finished = activeDraft.stepTimer;
      activeDraft.stepTimer = null;
      if (finished.markInfo) {
        const { section, id } = finished.markInfo;
        if (section === 'warmup') activeDraft.warmupDone[id] = true;
        if (section === 'cooldown') activeDraft.cooldownDone[id] = true;
      }
      saveDraft();
      playBeep(state.settings.sound, 'rest');
      showToast(`Готово: ${finished.label}`, 'orange');
      render();
      return;
    }
    const labelStr = formatMMSS(remMs / 1000);
    const bannerTime = document.getElementById('step-banner-time');
    if (bannerTime) bannerTime.textContent = labelStr;
    const inlineSpan = appEl.querySelector(`[data-timer-key="${CSS.escape(activeDraft.stepTimer.key)}"]`);
    if (inlineSpan) inlineSpan.textContent = labelStr;
  }
}

function startTickLoop() {
  if (tickTimerId) clearInterval(tickTimerId);
  tickTimerId = setInterval(updateTimerDom, 250);
}

// --- Delegated Event Handling ---
appEl.addEventListener('click', (e) => {
  const target = e.target.closest('button');
  if (!target) return;
  unlockAudio();

  // Navigation
  const nav = target.getAttribute('data-nav');
  if (nav) {
    route = nav;
    render();
    window.scrollTo(0, 0);
    return;
  }

  // Start workout day
  const startDayId = target.getAttribute('data-start-day');
  if (startDayId) {
    startDay(startDayId);
    return;
  }

  // Toggle warmup/cooldown collapse
  const toggleSec = target.getAttribute('data-toggle-section');
  if (toggleSec) {
    if (toggleSec === 'warmup') warmupOpen = !warmupOpen;
    if (toggleSec === 'cooldown') cooldownOpen = !cooldownOpen;
    render();
    return;
  }

  // Toggle warmup/cooldown checkmark
  const toggleStep = target.getAttribute('data-toggle-step');
  if (toggleStep && activeDraft) {
    const [sec, id] = toggleStep.split(':');
    const map = sec === 'warmup' ? activeDraft.warmupDone : activeDraft.cooldownDone;
    map[id] = !map[id];
    saveDraft();
    render();
    return;
  }

  // Step / timed exercise timer button
  const stepTimerKey = target.getAttribute('data-step-timer');
  if (stepTimerKey && activeDraft) {
    const sec = Number(target.getAttribute('data-step-sec')) || 30;
    const label = target.getAttribute('data-step-label') || 'Таймер';
    const section = target.getAttribute('data-step-section');
    const id = target.getAttribute('data-step-id');
    const markInfo = section && id ? { section, id } : null;
    startStepTimer(stepTimerKey, sec, label, markInfo);
    return;
  }

  // Exercise cue toggle
  const cueId = target.getAttribute('data-toggle-cue');
  if (cueId) {
    openCues[cueId] = !openCues[cueId];
    render();
    return;
  }

  // Weight chip
  const weightEx = target.getAttribute('data-weight-ex');
  if (weightEx && activeDraft) {
    const val = target.getAttribute('data-weight-val');
    activeDraft.weights[weightEx] = val;
    saveDraft();
    render();
    return;
  }

  // Stepper inside workout round
  const stepVal = target.getAttribute('data-step-val');
  if (stepVal && activeDraft) {
    const bIdx = Number(target.getAttribute('data-b'));
    const r = Number(target.getAttribute('data-r'));
    const exId = target.getAttribute('data-ex');
    const delta = Number(stepVal);
    const entry = activeDraft.sets[bIdx]?.[r]?.[exId];
    if (entry) {
      entry.value = Math.max(0, (Number(entry.value) || 0) + delta);
      saveDraft();
      const input = appEl.querySelector(`input[data-b="${bIdx}"][data-r="${r}"][data-ex="${CSS.escape(exId)}"]`);
      if (input) input.value = String(entry.value);
      const playSpan = appEl.querySelector(`[data-timer-key="ex:${bIdx}:${r}:${CSS.escape(exId)}"]`);
      const playBtn = playSpan?.closest('button');
      if (playBtn && !(activeDraft.stepTimer && activeDraft.stepTimer.key === `ex:${bIdx}:${r}:${exId}` && activeDraft.stepTimer.running)) {
        playBtn.setAttribute('data-step-sec', String(Math.max(1, entry.value)));
        playSpan.textContent = `▶ ${entry.value}с`;
      }
    }
    return;
  }

  // Toggle round done
  const toggleRound = target.getAttribute('data-toggle-round');
  if (toggleRound && activeDraft) {
    const [bStr, rStr] = toggleRound.split(':');
    const bIdx = Number(bStr);
    const r = Number(rStr);
    const restSec = Number(target.getAttribute('data-block-rest')) || 75;
    const roundObj = activeDraft.sets[bIdx]?.[r];
    if (!roundObj) return;
    roundObj.done = !roundObj.done;
    if (roundObj.done) {
      ensureWorkoutTimerStarted();
      if (state.settings.autoRest) {
        startRestTimer(restSec);
      }
    }
    saveDraft();
    render();
    return;
  }

  // Start manual rest chip
  const startRestAttr = target.getAttribute('data-start-rest');
  if (startRestAttr && activeDraft) {
    ensureWorkoutTimerStarted();
    startRestTimer(Number(startRestAttr));
    return;
  }

  // Max stepper on progress page
  const maxStep = target.getAttribute('data-max-step');
  if (maxStep) {
    const key = target.getAttribute('data-max-key');
    if (key in state.maxes) {
      state.maxes[key] = Math.max(0, (Number(state.maxes[key]) || 0) + Number(maxStep));
      persistState();
      const input = appEl.querySelector(`input[data-max-input="${CSS.escape(key)}"]`);
      if (input) input.value = String(state.maxes[key]);
    }
    return;
  }

  // History expand/collapse
  const histId = target.getAttribute('data-toggle-history');
  if (histId) {
    openHistoryIds[histId] = !openHistoryIds[histId];
    render();
    return;
  }

  // Delete single history item
  const delHistId = target.getAttribute('data-delete-history');
  if (delHistId) {
    openModal({
      title: 'Удалить запись?',
      text: 'Эта тренировка исчезнет из журнала и статистики недели.',
      buttons: [
        {
          label: 'Удалить',
          className: 'btn-danger',
          onClick: () => {
            state.history = state.history.filter((h) => h.id !== delHistId);
            persistState();
            render();
            showToast('Запись удалена', 'orange');
          },
        },
        { label: 'Отмена', className: 'btn-secondary' },
      ],
    });
    return;
  }

  // Default rest setting
  const defRest = target.getAttribute('data-default-rest');
  if (defRest) {
    state.settings.restSec = defRest === 'auto' ? null : Number(defRest);
    persistState();
    render();
    return;
  }

  // Named actions
  const action = target.getAttribute('data-action');
  switch (action) {
    case 'resume-draft':
      resumeDraft();
      break;
    case 'discard-draft':
      openModal({
        title: 'Удалить черновик?',
        text: 'Незавершённая тренировка будет удалена без сохранения.',
        buttons: [
          {
            label: 'Удалить',
            className: 'btn-danger',
            onClick: () => {
              state.draft = null;
              persistState();
              render();
              showToast('Черновик удалён', 'red');
            },
          },
          { label: 'Отмена', className: 'btn-secondary' },
        ],
      });
      break;
    case 'exit-workout':
      handleExitWorkout();
      break;
    case 'finish-workout':
      finishWorkout();
      break;
    case 'toggle-workout-timer':
      if (!activeDraft) break;
      activeDraft.workoutTimer = activeDraft.workoutTimer.running
        ? pauseWorkoutTimer(activeDraft.workoutTimer)
        : startWorkoutTimer(activeDraft.workoutTimer);
      saveDraft();
      updateTimerDom();
      break;
    case 'stop-rest':
      stopRestTimer();
      break;
    case 'extend-rest':
      if (!activeDraft || !activeDraft.restTimer) break;
      activeDraft.restTimer = extendCountdown(activeDraft.restTimer, 15);
      saveDraft();
      updateTimerDom();
      break;
    case 'stop-step-timer':
      if (!activeDraft) break;
      activeDraft.stepTimer = null;
      saveDraft();
      render();
      break;
    case 'toggle-dock-menu':
      dockMenuOpen = !dockMenuOpen;
      render();
      break;
    case 'toggle-autorest':
      state.settings.autoRest = !state.settings.autoRest;
      persistState();
      render();
      break;
    case 'toggle-sound':
      state.settings.sound = !state.settings.sound;
      persistState();
      render();
      break;
    case 'toggle-awake':
      state.settings.keepAwake = !state.settings.keepAwake;
      persistState();
      if (route === 'workout') {
        if (state.settings.keepAwake) requestWakeLock();
        else releaseWakeLock();
      }
      render();
      break;
    case 'export-json': {
      const fileName = downloadBackup(state);
      showToast(`Бэкап скачан: ${fileName}`);
      break;
    }
    case 'import-json-trigger': {
      const fileInput = document.getElementById('import-file-input');
      if (fileInput) fileInput.click();
      break;
    }
    case 'wipe-all':
      openModal({
        title: 'Стереть все данные?',
        text: 'Журнал, максимумы и настройки будут сброшены. Рекомендуем сначала сделать Экспорт JSON.',
        buttons: [
          {
            label: 'Продолжить',
            className: 'btn-danger',
            onClick: () => {
              openModal({
                title: 'Точно удалить всё?',
                text: 'Это действие нельзя отменить без JSON-бэкапа.',
                buttons: [
                  {
                    label: 'Да, стереть всё',
                    className: 'btn-danger',
                    onClick: () => {
                      state = clearAllStorage();
                      activeDraft = null;
                      openHistoryIds = {};
                      render();
                      showToast('Все данные удалены', 'red');
                    },
                  },
                  { label: 'Отмена', className: 'btn-secondary' },
                ],
              });
            },
          },
          { label: 'Отмена', className: 'btn-secondary' },
        ],
      });
      break;
  }
});

appEl.addEventListener('change', (e) => {
  const t = e.target;

  // JSON import
  if (t.id === 'import-file-input' && t.files && t.files[0]) {
    const file = t.files[0];
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const nextState = parseImportPayload(String(reader.result || ''));
        openModal({
          title: 'Заменить текущие данные?',
          text: `В файле найдено тренировок: ${nextState.history.length}. Текущие данные будут заменены.`,
          buttons: [
            {
              label: 'Заменить',
              className: 'btn-lime',
              onClick: () => {
                state = nextState;
                persistState();
                render();
                showToast('Бэкап успешно импортирован');
              },
            },
            { label: 'Отмена', className: 'btn-secondary' },
          ],
        });
      } catch (err) {
        showToast(err.message || 'Ошибка чтения файла', 'red');
      } finally {
        t.value = '';
      }
    };
    reader.readAsText(file, 'utf-8');
    return;
  }

  // Direct numeric input in workout round
  if (t.hasAttribute('data-input-val') && activeDraft) {
    const bIdx = Number(t.getAttribute('data-b'));
    const r = Number(t.getAttribute('data-r'));
    const exId = t.getAttribute('data-ex');
    const val = Math.max(0, Math.round(Number(t.value) || 0));
    t.value = String(val);
    if (activeDraft.sets[bIdx]?.[r]?.[exId]) {
      activeDraft.sets[bIdx][r][exId].value = val;
      saveDraft();
      const playSpan = appEl.querySelector(`[data-timer-key="ex:${bIdx}:${r}:${CSS.escape(exId)}"]`);
      const playBtn = playSpan?.closest('button');
      if (playBtn && !(activeDraft.stepTimer && activeDraft.stepTimer.key === `ex:${bIdx}:${r}:${exId}` && activeDraft.stepTimer.running)) {
        playBtn.setAttribute('data-step-sec', String(Math.max(1, val)));
        playSpan.textContent = `▶ ${val}с`;
      }
    }
    return;
  }

  // Direct numeric input in maxes
  const maxKey = t.getAttribute('data-max-input');
  if (maxKey && maxKey in state.maxes) {
    const val = Math.max(0, Math.round(Number(t.value) || 0));
    t.value = String(val);
    state.maxes[maxKey] = val;
    persistState();
  }
});

// Init Service Worker
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

// Initial render
render();
startTickLoop();
