// Còpies locals (localStorage) de les dades, de la jornada i dels dies sense tancar,
// i migració de les dades antigues del laboratori.
import {
  loadGuardiesData,
  loadUnclosedGuardiesDays,
  saveGuardiesConvivencia,
  saveGuardiesFile,
} from '../../../src/services/guardiesStorage';
import { friendlyError } from '../../../src/utils/friendlyError.js';
import { GUARD_CODES_STORAGE } from '../stores/guardies.js';
import { localDateString } from './labels.js';
import { state } from './runtime.js';
import { occupationByTeacherCache, occupationCache } from './schedule.js';
import { showError } from './views.js';

export const LEGACY_STORAGE = {
  referenceXml: 'quota_guardies_lab_reference_xml',
  referenceName: 'quota_guardies_lab_reference_name',
  untisText: 'quota_guardies_lab_untis_professorat_text',
  untisName: 'quota_guardies_lab_untis_professorat_name',
  scheduleXml: 'quota_guardies_lab_schedule_xml',
  scheduleName: 'quota_guardies_lab_schedule_name',
  convivencia: 'quota_guardies_lab_convivencia',
};
export const REMOTE_CACHE_PREFIX = 'quota_guardies_remote_cache:';
export const DAY_CACHE_PREFIX = 'quota_guardies_day_cache:';
export const DRAFT_CACHE_PREFIX = 'guardies_pending_day:';
export const UNCLOSED_CACHE_PREFIX = 'quota_guardies_unclosed_days:';
export const UNCLOSED_CACHE_TTL = 15 * 60 * 1000;

export function loadCachedUnclosedDays(courseId) {
  try {
    const cached = JSON.parse(localStorage.getItem(`${UNCLOSED_CACHE_PREFIX}${courseId}`) || 'null');
    if (!cached || !Array.isArray(cached.days) || Date.now() - Number(cached.cachedAt) > UNCLOSED_CACHE_TTL) return null;
    return cached.days;
  } catch {
    return null;
  }
}

export async function loadGuardiesUnclosedDaysAndCache(courseId) {
  const days = await loadUnclosedGuardiesDays(courseId, localDateString(new Date()));
  saveCachedUnclosedDays(courseId, days);
  return days;
}

export function saveCachedUnclosedDays(courseId, days) {
  try {
    localStorage.setItem(`${UNCLOSED_CACHE_PREFIX}${courseId}`, JSON.stringify({ days, cachedAt: Date.now() }));
  } catch {
    // Local cache is optional and must never block the bootstrap.
  }
}

export function loadJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback));
  } catch {
    return fallback;
  }
}

export function convivenciaFromObject(raw = {}) {
  return new Map(Object.entries(raw)
    .map(([key, values]) => [key, new Set(Array.isArray(values) ? values.filter(Boolean) : [])]));
}

export function storageGet(key, fallback) {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

export function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (error) {
    showError(`No s'ha pogut guardar la preferència local. ${friendlyError(error)}`);
    return false;
  }
}

export function storageRemove(keys) {
  keys.forEach((key) => {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignorem errors de neteja local: la pantalla es torna a renderitzar igualment.
    }
  });
}

export function legacyData() {
  return {
    files: {
      reference: {
        text: storageGet(LEGACY_STORAGE.referenceXml, ''),
        name: storageGet(LEGACY_STORAGE.referenceName, ''),
      },
      untis: {
        text: storageGet(LEGACY_STORAGE.untisText, ''),
        name: storageGet(LEGACY_STORAGE.untisName, ''),
      },
    },
    convivencia: loadJson(LEGACY_STORAGE.convivencia, {}),
  };
}

export async function migrateLegacyData(remoteData) {
  const legacy = legacyData();
  const hasLegacyFiles = Object.values(legacy.files).some((file) => file.text);
  const hasLegacyConvivencia = Object.keys(legacy.convivencia).length > 0;
  if (!state.canWrite || (!hasLegacyFiles && !hasLegacyConvivencia)) return remoteData;

  state.persistenceStatus = 'saving';
  for (const kind of ['reference', 'untis']) {
    const legacyFile = legacy.files[kind];
    if (!remoteData.files[kind] && legacyFile.text) {
      await saveGuardiesFile(state.courseId, kind, legacyFile.text, legacyFile.name);
    }
  }
  if (!Object.keys(remoteData.convivencia || {}).length && hasLegacyConvivencia) {
    await saveGuardiesConvivencia(state.courseId, legacy.convivencia);
  }
  storageRemove(Object.values(LEGACY_STORAGE));
  return { ...(await loadGuardiesData(state.courseId)), stats: remoteData.stats };
}

export function loadCachedRemoteData(courseId) {
  if (!courseId) return null;
  try {
    const raw = localStorage.getItem(`${REMOTE_CACHE_PREFIX}${courseId}`);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    return cached?.files ? cached : null;
  } catch {
    return null;
  }
}

export function draftKey() {
  return `${DRAFT_CACHE_PREFIX}${state.courseId}:${state.viewerEmail}:${state.date}`;
}

export function cacheGuardiesDay(date, saved) {
  if (!state.courseId || !saved) return;
  storageSet(`${DAY_CACHE_PREFIX}${state.courseId}:${date}`, JSON.stringify(saved));
}

export function loadCachedGuardiesDay(date) {
  if (!state.courseId || !date) return null;
  try {
    const raw = localStorage.getItem(`${DAY_CACHE_PREFIX}${state.courseId}:${date}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveGuardCodes() {
  occupationCache.clear();
  occupationByTeacherCache.clear();
  storageSet(GUARD_CODES_STORAGE, JSON.stringify(Array.from(state.guardiaCodes)));
}
