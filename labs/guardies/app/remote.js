// Sincronització amb Firestore: dades del curs, directori del professorat i recomptes.
import {
  loadGuardiesTeacherDirectory,
  loadGuardiesTeacherSchedule,
  subscribeDirectoryVersion,
  subscribeGuardiesData,
  subscribeGuardiesStats,
} from '../../../src/services/guardiesStorage';
import { friendlyError } from '../../../src/utils/friendlyError.js';
import { daySignature, hydrateGuardiesDay } from './day.js';
import { commitAutomaticCoverage } from './editing.js';
import { parseStoredData } from './files.js';
import { professorInfoCache } from './labels.js';
import { runtime, state } from './runtime.js';
import { patioRosterSignature } from './schedule.js';
import { convivenciaFromObject, REMOTE_CACHE_PREFIX, storageSet } from './storage.js';
import { render, renderCoverage, showError } from './views.js';

export function stopRemoteListeners() {
  releaseTeacherStats();
  runtime.unsubscribeGuardiesData();
  runtime.unsubscribeGuardiesDay();
  runtime.unsubscribeDirectoryVersion();
  runtime.unsubscribeGuardiesData = () => {};
  runtime.unsubscribeGuardiesDay = () => {};
  runtime.unsubscribeDirectoryVersion = () => {};
  runtime.remoteListenersSuspended = true;
}

export function applyRemoteData(remoteData) {
  const { stats: ignoredStats, ...configuration } = remoteData;
  runtime.scheduleTextsCourseId = state.courseId;
  runtime.lastAppliedConfiguration = configuration;
  const reference = remoteData.files.reference;
  const untis = remoteData.files.untis;
  state.referenceText = reference?.text || '';
  state.referenceName = reference?.name || '';
  state.untisText = untis?.text || '';
  state.untisName = untis?.name || '';
  state.dutiesText = remoteData.files.duties?.text || '';
  state.dutiesName = remoteData.files.duties?.name || '';
  state.convivencia = convivenciaFromObject(remoteData.convivencia);
  state.patiConfig = remoteData.pati || null;
  state.patiConfigCourseId = state.courseId;
  state.observationPresets = remoteData.observationPresets || [];
  state.excludedTeacherIds = new Set(remoteData.excludedTeacherIds || []);
  const hasFiles = Object.values(remoteData.files || {}).some((file) => file?.text);
  if (hasFiles && state.courseId) storageSet(
    `${REMOTE_CACHE_PREFIX}${state.courseId}`,
    JSON.stringify({ ...configuration, cachedAt: new Date().toISOString() }),
  );
}

export function remoteDataSignature(remoteData) {
  return JSON.stringify({
    files: remoteData.files || {},
    convivencia: remoteData.convivencia || {},
    pati: remoteData.pati || null,
    observationPresets: remoteData.observationPresets || [],
    excludedTeacherIds: remoteData.excludedTeacherIds || [],
    counts: remoteData.stats?.counts || {},
    guardHistory: remoteData.stats?.guardHistory || {},
    guardHistoryVersion: remoteData.stats?.guardHistoryVersion || 0,
  });
}

export async function reloadTeacherDirectory() {
  if (!state.courseId) return;
  if (runtime.directoryReloadInFlight) return runtime.directoryReloadInFlight;
  runtime.directoryReloadInFlight = loadGuardiesTeacherDirectory(state.courseId)
    .then((directory) => {
      state.teacherDirectory = directory;
      professorInfoCache.clear();
    })
    .catch(() => {
      // Keep the previous directory if the reload fails.
    })
    .finally(() => {
      runtime.directoryReloadInFlight = null;
    });
  return runtime.directoryReloadInFlight;
}

export function subscribeToRemoteData({ initial = false } = {}) {
  const courseId = state.courseId;
  runtime.remoteConfigurationFromCache = false;
  let resolveInitial;
  let rejectInitial;
  let initialPending = initial;
  const ready = initial ? new Promise((resolve, reject) => { resolveInitial = resolve; rejectInitial = reject; }) : null;
  runtime.unsubscribeGuardiesData();
  runtime.unsubscribeDirectoryVersion();
  runtime.unsubscribeDirectoryVersion = state.canWrite
    ? subscribeDirectoryVersion(state.courseId, () => {
      if (document.hidden) {
        runtime.directoryReloadPending = true;
      } else {
        reloadTeacherDirectory();
      }
    })
    : () => {};
  runtime.unsubscribeGuardiesData = subscribeGuardiesData(state.courseId, async (remoteData) => {
    if (courseId !== state.courseId) return;
    if (initialPending) {
      initialPending = false;
      resolveInitial(remoteData);
      return;
    }
    const signature = remoteDataSignature(remoteData);
    if (signature === runtime.lastRemoteDataSignature) {
      if (!runtime.remoteConfigurationFromCache && ['stale', 'error'].includes(state.persistenceStatus)) {
        state.persistenceStatus = 'ready';
        showError('');
        render();
      }
      return;
    }
    const filesChanged = state.referenceText !== (remoteData.files.reference?.text || '')
      || state.untisText !== (remoteData.files.untis?.text || '')
      || state.dutiesText !== (remoteData.files.duties?.text || '');
    const previousExclusions = JSON.stringify(Array.from(state.excludedTeacherIds).sort());
    const previousPatioRoster = patioRosterSignature();
    const settingsSignature = (data) => JSON.stringify({
      convivencia: data?.convivencia, pati: data?.pati,
      observationPresets: data?.observationPresets,
      excludedTeacherIds: data?.excludedTeacherIds,
      names: ['reference', 'untis', 'duties'].map((kind) => data?.files?.[kind]?.name),
    });
    const configurationChanged = filesChanged
      || settingsSignature(runtime.lastAppliedConfiguration) !== settingsSignature(remoteData);
    runtime.lastRemoteDataSignature = signature;
    if (configurationChanged) applyRemoteData(remoteData);
    runtime.remoteStatsRevision += 1;
    state.guardCounts = new Map(Object.entries(remoteData.stats?.counts || {}));
    state.guardHistory = remoteData.stats?.guardHistory || state.guardHistory || {};
    state.guardHistoryVersion = Number(remoteData.stats?.guardHistoryVersion) || state.guardHistoryVersion || 0;
    if (filesChanged
      || previousExclusions !== JSON.stringify(Array.from(state.excludedTeacherIds).sort())
      || previousPatioRoster !== patioRosterSignature()) {
      parseStoredData({ resetSelection: false, renderAfter: false });
    }
    if (state.canWrite && filesChanged && daySignature() === runtime.lastDaySignature) {
      await hydrateGuardiesDay(state.date);
    }
    state.persistenceStatus = runtime.remoteConfigurationFromCache ? 'stale' : 'ready';
    if (configurationChanged) commitAutomaticCoverage({ renderAll: true });
    else if (state.canWrite && state.contextReady && state.dayLoaded) renderCoverage();
  }, (error) => {
    if (initialPending) { initialPending = false; rejectInitial(error); }
    state.persistenceStatus = 'error';
    showError(`No s'han pogut sincronitzar les dades. ${friendlyError(error)}`);
  }, { iosPollInterval: 5 * 60 * 1000, onMetadata: (metadata) => {
    if (courseId !== state.courseId) return;
    runtime.remoteConfigurationFromCache = metadata.fromCache || metadata.hasPendingWrites;
    if (runtime.remoteConfigurationFromCache) return;
    if (state.persistenceStatus === 'stale') state.persistenceStatus = 'ready';
  } });
  return ready;
}

// El recompte del professorat llegeix l'horari una vegada per sessió i
// només escolta el document de recomptes mentre la pestanya és visible.
export async function ensureTeacherStatistics() {
  if (state.canWrite || !state.courseId) return;
  if (runtime.teacherStatsInFlight) return runtime.teacherStatsInFlight;
  if (state.teacherStatsStatus === 'ready') {
    watchTeacherStats().catch(() => {});
    return;
  }
  const courseId = state.courseId;
  state.teacherStatsStatus = 'loading';
  runtime.teacherStatsInFlight = (async () => {
    try {
      // Si la vista de guàrdies ja ha carregat els fitxers d'aquest curs, no
      // cal tornar-los a llegir: el processament també es reutilitza.
      if (runtime.scheduleTextsCourseId !== courseId || !state.dutiesText) {
        const schedule = await loadGuardiesTeacherSchedule(courseId);
        if (courseId !== state.courseId || state.canWrite) return;
        state.referenceText = schedule.files.reference?.text || '';
        state.referenceName = schedule.files.reference?.name || '';
        state.untisText = schedule.files.untis?.text || '';
        state.untisName = schedule.files.untis?.name || '';
        state.dutiesText = schedule.files.duties?.text || '';
        state.dutiesName = schedule.files.duties?.name || '';
        state.excludedTeacherIds = new Set(schedule.excludedTeacherIds || []);
        // El torn de pati entra a l'horari (sessions PATI) i a «Les meves guàrdies».
        if (schedule.pati) state.patiConfig = schedule.pati;
        runtime.scheduleTextsCourseId = courseId;
      }
      parseStoredData({ resetSelection: false, renderAfter: false });
      await watchTeacherStats();
      if (courseId !== state.courseId) return;
      state.teacherStatsStatus = 'ready';
      state.persistenceStatus = 'ready';
    } catch (error) {
      if (courseId !== state.courseId) return;
      releaseTeacherStats();
      state.teacherStatsStatus = 'error';
      showError(`No s'ha pogut carregar el recompte. ${friendlyError(error)}`);
    }
  })().finally(() => { runtime.teacherStatsInFlight = null; });
  return runtime.teacherStatsInFlight;
}

// Resol amb la primera lectura de recomptes perquè la pantalla no mostri
// zeros provisionals. Si l'escolta ja és activa, no en crea cap altra.
export function watchTeacherStats() {
  if (state.canWrite || !state.courseId || !['stats', 'mine'].includes(state.teacherSection) || runtime.unsubscribeTeacherStats) {
    return Promise.resolve();
  }
  const courseId = state.courseId;
  let settle = null;
  const first = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const finishFirst = (error) => {
    if (!settle) return;
    const { resolve, reject } = settle;
    settle = null;
    if (error) reject(error); else resolve();
  };
  let stop = () => {};
  const release = () => {
    if (runtime.unsubscribeTeacherStats === release) runtime.unsubscribeTeacherStats = null;
    stop();
    // Sortir de la pestanya abans de la primera lectura no ha de deixar la
    // càrrega pendent per sempre.
    finishFirst();
  };
  runtime.unsubscribeTeacherStats = release;
  stop = subscribeGuardiesStats(courseId, (stats) => {
    if (courseId !== state.courseId || runtime.unsubscribeTeacherStats !== release) return;
    state.guardCounts = new Map(Object.entries(stats?.counts || {}));
    state.guardHistory = stats?.guardHistory || {};
    state.guardHistoryVersion = Number(stats?.guardHistoryVersion) || 0;
    finishFirst();
  }, (error) => {
    // Una escolta amb error ja no rep canvis: s'allibera perquè es pugui tornar a obrir.
    if (runtime.unsubscribeTeacherStats === release) runtime.unsubscribeTeacherStats = null;
    stop();
    if (settle) { finishFirst(error); return; }
    if (courseId === state.courseId) showError(`No s'ha pogut actualitzar el recompte. ${friendlyError(error)}`);
  });
  return first;
}

export function releaseTeacherStats() {
  if (runtime.unsubscribeTeacherStats) runtime.unsubscribeTeacherStats();
}
