// Arrencada, navegació entre dies i vistes, reconnexió i pestanya oculta.
import { dateForXmlDayInSameWeek } from '../../../src/modules/guardies/domain/day.js';
import { nextTeachingDate } from '../../../src/modules/guardies/domain/patio.js';
import {
  getGuardiesContext,
  loadGuardiesTeacherDirectory,
  warmGuardiesDay,
} from '../../../src/services/guardiesStorage';
import { friendlyError } from '../../../src/utils/friendlyError.js';
import { activateGuardiesDay, persistDayNow } from './day.js';
import { clearUndo } from './editing.js';
import { parseStoredData } from './files.js';
import { localDateString, professorInfoCache } from './labels.js';
import {
  applyRemoteData,
  ensureTeacherStatistics,
  releaseTeacherStats,
  reloadTeacherDirectory,
  remoteDataSignature,
  stopRemoteListeners,
  subscribeToRemoteData,
  watchTeacherStats,
} from './remote.js';
import { runtime, state } from './runtime.js';
import {
  loadCachedRemoteData,
  loadCachedUnclosedDays,
  loadGuardiesUnclosedDaysAndCache,
  migrateLegacyData,
} from './storage.js';
import { render, showError } from './views.js';

export const VISIBILITY_LISTENER_GRACE = 5 * 60 * 1000;

export function handleOnline() {
  if (['error', 'stale'].includes(state.persistenceStatus) || ['error', 'stale'].includes(state.dayPersistenceStatus)) bootstrapWhenVisible();
}

export function bootstrapWhenVisible() {
  if (document.hidden) {
    runtime.bootstrapDeferredUntilVisible = true;
    return;
  }
  bootstrap();
}

export function requestDateChange(date) {
  if (!date) return;
  runtime.requestedDate = date;
  drainDateRequest();
}

export function drainDateRequest() {
  window.clearTimeout(runtime.requestedDateTimer);
  if (!runtime.requestedDate) return;
  if (runtime.navigationInFlight || state.closingDays) {
    runtime.requestedDateTimer = window.setTimeout(drainDateRequest, 150);
    return;
  }
  const date = runtime.requestedDate;
  runtime.requestedDate = '';
  navigateToDate(date);
}

export async function navigateToDate(date) {
  if (!date || date === state.date || runtime.navigationInFlight) return;
  runtime.navigationInFlight = true;
  try {
    await persistDayNow();
    clearUndo();
    state.changeDate(date);
    await activateGuardiesDay(date);
    render();
  } catch (error) {
    state.dayPersistenceStatus = 'error';
    showError(`No s'ha pogut guardar la jornada. ${friendlyError(error)}`);
  } finally {
    runtime.navigationInFlight = false;
  }
}

// Guàrdies i Professorat són la mateixa aplicació: canviar de vista torna a
// arrencar les dades sense recarregar la pàgina. Si ja n'hi ha una en curs,
// en acabar s'arrenca la vista que indiqui la URL en aquell moment.
export function navigateView() {
  if (runtime.bootstrapInFlight) {
    runtime.viewNavigationPending = true;
    return;
  }
  bootstrap();
}

export function syncViewUrl() {
  const url = new URL(window.location.href);
  if (state.teacherView && state.isAdmin) url.searchParams.set('vista', 'professor');
  else url.searchParams.delete('vista');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

// Un dissabte o un festiu, el dia d'avui no té guàrdies: el professorat veuria
// "Jornada encara no publicada". Només s'aplica a la primera càrrega sense
// data a la URL; el botó Avui continua portant al dia d'avui.
export function applyAutomaticInitialDate() {
  if (!runtime.automaticInitialDate) return;
  runtime.automaticInitialDate = false;
  const next = nextTeachingDate(localDateString(new Date()), state.patiConfig);
  if (next && next !== state.date) state.changeDate(next);
}

export function handlePopState() {
  const search = new URLSearchParams(window.location.search);
  const teacherView = search.get('vista') === 'professor' || !state.isAdmin;
  const requestedCourse = search.get('curs');
  if (teacherView !== state.teacherView || (requestedCourse && requestedCourse !== state.courseId)) {
    navigateView();
    return;
  }
  const date = search.get('data');
  if (date && date !== state.date) navigateToDate(date);
}

export function bootstrap() {
  runtime.bootstrapDeferredUntilVisible = false;
  if (runtime.bootstrapRetryTimer) {
    window.clearTimeout(runtime.bootstrapRetryTimer);
    runtime.bootstrapRetryTimer = null;
  }
  if (runtime.bootstrapInFlight) return runtime.bootstrapInFlight;
  runtime.bootstrapInFlight = bootstrapInternal().finally(() => {
    runtime.bootstrapInFlight = null;
    // La barra superior deixa de marcar la vista que s'està carregant.
    state.viewSettled += 1;
    if (runtime.viewNavigationPending) {
      runtime.viewNavigationPending = false;
      bootstrap();
      return;
    }
    if (state.persistenceStatus === 'error' && !state.authRequired) scheduleBootstrapRetry();
  });
  return runtime.bootstrapInFlight;
}

export async function bootstrapInternal() {
  if (state.contextReady && state.dayLoaded && state.canWrite) {
    try {
      await persistDayNow();
    } catch (error) {
      state.dayPersistenceStatus = 'error';
      showError(`No s'ha pogut guardar la jornada. ${friendlyError(error)}`);
      // La vista no canvia per no perdre els canvis: la URL ha de continuar indicant-la.
      syncViewUrl();
      return;
    }
  }
  releaseTeacherStats();
  runtime.unsubscribeGuardiesData();
  runtime.unsubscribeGuardiesDay();
  runtime.unsubscribeDirectoryVersion();
  runtime.unsubscribeDirectoryVersion = () => {};
  // L'arrencada torna a obrir totes les escoltes.
  runtime.remoteListenersSuspended = false;
  // La jornada comença de zero: l'estat de la vista anterior (p. ex. la
  // jornada pública del professorat) no es pot prendre per canvis locals i
  // desar-se sobre la jornada compartida. Els canvis reals ja s'han desat a dalt.
  clearTimeout(runtime.daySaveTimer);
  clearUndo();
  state.dayLoaded = false;
  runtime.loadedDate = '';
  runtime.lastDaySignature = '';
  runtime.autoNormalizedSignature = null;
  runtime.pendingRemoteDay = null;
  state.publicDay = null;
  state.clearDayContext();
  runtime.directoryReloadPending = false;
  state.contextReady = false;
  state.authRequired = false;
  state.persistenceStatus = 'loading';
  state.teacherDirectory = [];
  professorInfoCache.clear();
  state.unclosedDays = [];
  state.guardCounts = new Map();
  const search = new URLSearchParams(window.location.search);
  state.teacherView = search.get('vista') === 'professor';
  let releaseWarmDay = () => {};
  render();
  try {
    const requestedCourseId = search.get('curs') || '';
    const urlDate = search.get('data') || '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(urlDate)) {
      state.changeDate(urlDate);
      runtime.automaticInitialDate = false;
    }
    const context = await getGuardiesContext(requestedCourseId, {
      teacherView: search.get('vista') === 'professor',
    });
    state.courseId = context.course.id;
    state.courseName = context.course.name;
    state.canWrite = context.canWrite;
    state.isAdmin = context.isAdmin;
    state.canRetards = Boolean(context.canRetards);
    state.teacherView = context.teacherView;
    state.viewerName = context.user?.displayName || '';
    state.ownViewerName = state.viewerName;
    state.viewAsName = '';
    state.viewerEmail = context.user?.email || '';
    state.authRequired = false;
    if (!state.canWrite) {
      state.sessions = [];
      state.allSessions = [];
      state.professorOptions = [];
      state.teacherStatsStatus = 'idle';
      state.persistenceStatus = 'ready';
      applyAutomaticInitialDate();
      await activateGuardiesDay(state.date);
      state.contextReady = true;
      runtime.bootstrapRetryAttempt = 0;
      render();
      state.authSettled += 1;
      if (['stats', 'mine'].includes(state.teacherSection)) ensureTeacherStatistics();
      return;
    }
    let remoteData;
    let usingCachedData = false;
    // La jornada es demana ja, en paral·lel amb la configuració. La data
    // provisional només pot canviar per un festiu propi del centre.
    releaseWarmDay = warmGuardiesDay(
      state.courseId,
      runtime.automaticInitialDate ? nextTeachingDate(localDateString(new Date()), state.patiConfig) : state.date,
    );
    try {
      remoteData = await subscribeToRemoteData({ initial: true });
    } catch (error) {
      remoteData = loadCachedRemoteData(state.courseId);
      if (!remoteData) throw error;
      usingCachedData = true;
      showError('No s\'ha pogut connectar amb Quota. Es mostren les últimes dades guardades; es reintentarà la connexió automàticament.');
    }
    if (!usingCachedData) remoteData = await migrateLegacyData(remoteData);
    applyRemoteData(remoteData);
    runtime.lastRemoteDataSignature = remoteDataSignature(remoteData);
    state.guardCounts = new Map(Object.entries(remoteData.stats?.counts || {}));
    state.guardHistory = remoteData.stats?.guardHistory || {};
    state.guardHistoryVersion = Number(remoteData.stats?.guardHistoryVersion) || 0;
    state.persistenceStatus = usingCachedData || runtime.remoteConfigurationFromCache ? 'stale' : 'ready';
    parseStoredData({ resetSelection: true });
    applyAutomaticInitialDate();
    await activateGuardiesDay(state.date);
    releaseWarmDay();
    state.contextReady = true;
    runtime.bootstrapRetryAttempt = 0;
    render();
    state.authSettled += 1;
    loadBootstrapAuxiliaryData(state.courseId, remoteData.stats || { counts: {} }).catch(() => {});
  } catch (error) {
    releaseWarmDay();
    state.persistenceStatus = 'error';
    state.contextReady = true;
    state.authRequired = String(error?.message || error).includes('Inicia sessió');
    showError(state.authRequired ? '' : friendlyError(error));
    render();
    state.authSettled += 1;
  }
}

export async function loadBootstrapAuxiliaryData(courseId, stats) {
  const statsRevision = runtime.remoteStatsRevision;
  const cachedUnclosedDays = state.canWrite ? loadCachedUnclosedDays(courseId) : null;
  const [teacherDirectory, unclosedDays] = await Promise.all([
    state.canWrite
      ? loadGuardiesTeacherDirectory(courseId).catch(() => [])
      : Promise.resolve([]),
    state.canWrite
      ? cachedUnclosedDays
        ? Promise.resolve(cachedUnclosedDays)
        : loadGuardiesUnclosedDaysAndCache(courseId).catch(() => state.unclosedDays)
      : Promise.resolve([]),
  ]);
  if (courseId !== state.courseId) return;
  state.teacherDirectory = teacherDirectory;
  professorInfoCache.clear();
  state.unclosedDays = unclosedDays;
  if (statsRevision === runtime.remoteStatsRevision) {
    state.guardCounts = new Map(Object.entries(stats.counts || {}));
    state.guardHistory = stats.guardHistory || {};
    state.guardHistoryVersion = Number(stats.guardHistoryVersion) || 0;
  }
  render();
}

export function scheduleBootstrapRetry() {
  if (runtime.bootstrapRetryTimer || runtime.bootstrapInFlight || state.authRequired) return;
  const delays = [10000, 30000, 60000, 120000];
  const delay = delays[Math.min(runtime.bootstrapRetryAttempt, delays.length - 1)];
  runtime.bootstrapRetryAttempt += 1;
  runtime.bootstrapRetryTimer = window.setTimeout(() => {
    runtime.bootstrapRetryTimer = null;
    bootstrapWhenVisible();
  }, delay);
}

export function handleVisibilityChange() {
  if (document.hidden) {
    if (runtime.visibilityStopTimer) window.clearTimeout(runtime.visibilityStopTimer);
    runtime.visibilityStopTimer = window.setTimeout(() => {
      runtime.visibilityStopTimer = null;
      if (document.hidden) stopRemoteListeners();
    }, VISIBILITY_LISTENER_GRACE);
    return;
  }
  if (runtime.visibilityStopTimer) {
    window.clearTimeout(runtime.visibilityStopTimer);
    runtime.visibilityStopTimer = null;
  }
  if (runtime.bootstrapDeferredUntilVisible) {
    bootstrap();
    return;
  }
  if (!state.contextReady || !state.courseId || runtime.visibilityResumeInFlight) return;
  if (!runtime.remoteListenersSuspended) return;
  runtime.visibilityResumeInFlight = (async () => {
    if (runtime.directoryReloadPending) {
      runtime.directoryReloadPending = false;
      await reloadTeacherDirectory();
    }
    if (state.canWrite) subscribeToRemoteData();
    else if (state.teacherStatsStatus === 'ready') watchTeacherStats().catch(() => {});
    await activateGuardiesDay(state.date, { preserveCurrent: true });
    runtime.remoteListenersSuspended = false;
  })().catch(() => {}).finally(() => {
    runtime.visibilityResumeInFlight = null;
  });
}

export function setDateToXmlDay(xmlDay) {
  const date = dateForXmlDayInSameWeek(state.date, xmlDay);
  if (!date) return;
  navigateToDate(date);
}
