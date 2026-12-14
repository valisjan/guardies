// Jornada: càrrega, guardat, conflictes entre sessions, versió pública i estat (esborrany,
// publicada, tancada).
import * as parser from '../horariXmlParser.js';
import {
  DAY_NOTICE_KEY,
  PATI_COMMENT_KEY,
  SEVENTH_COMMENT_KEY,
} from '../../../src/modules/guardies/domain/comment-keys.js';
import {
  classroomPartnerForAbsence,
  mergeSharedClassroomAbsences,
  xmlDayForDate,
} from '../../../src/modules/guardies/domain/day.js';
import {
  guardHistoryGroups,
  guardSlotFromAssignment,
} from '../../../src/modules/guardies/domain/guard-history.js';
import { nonTeachingReason, patioAssignmentsForDate } from '../../../src/modules/guardies/domain/patio.js';
import {
  loadGuardiesDay,
  loadUnclosedGuardiesDays,
  mergeGuardiesDayPlan,
  saveGuardiesDay,
  subscribeGuardiesDay,
  subscribeGuardiesPublicView,
  transitionGuardiesDay,
} from '../../../src/services/guardiesStorage';
import { savePublicGuardiesDay } from '../../../src/services/pantallesStorage.js';
import { friendlyError } from '../../../src/utils/friendlyError.js';
import {
  classWithGroupsOut,
  completeGroupsOut,
  consolidateMergedCoverageState,
  groupBySession,
  movedAbsenceItems,
  reconcileCoverageState,
  returnsToOwnGroup,
  selectedAbsenceItems,
  syncOutingAbsences,
  unmatchedAbsenceInfo,
} from './coverage.js';
import {
  clearUndo,
  commitAutomaticCoverage,
  commitCoverageEdit,
  runAutomaticNormalization,
} from './editing.js';
import {
  aulaLabel,
  diaXmlSeleccionat,
  formatMateria,
  formatShortDate,
  groupLabel,
  horaLabel,
  isExcludedTeacher,
  labelProfessor,
  LEGACY_COMMENT_KEYS,
  localDateString,
  shortDateLabel,
} from './labels.js';
import { queueTeacherMails, releasedAssignmentMails } from './mails.js';
import { navigateToDate } from './navigation.js';
import { defaultReleasedGroupKeys } from './outings.js';
import { runtime, state } from './runtime.js';
import {
  hoursForSelectedDay,
  isAbsenceSelectable,
  isGuardiaItem,
  isMeaningfulSession,
  isProfessorAbsentAtHour,
} from './schedule.js';
import {
  cacheGuardiesDay,
  draftKey,
  loadCachedGuardiesDay,
  loadJson,
  saveCachedUnclosedDays,
  storageRemove,
  storageSet,
} from './storage.js';
import { outingGroups, render, showError } from './views.js';

export const AUTO_ADOPT_LIMIT = 3;
export const AUTO_ADOPT_WINDOW = 2 * 60 * 1000;

export function serializableDay() {
  const assignments = {};
  const comments = {};
  const groupTeachers = {};
  const groupReleasedTeachers = {};
  state.assignacions.forEach((teacherId, absenceId) => {
    assignments[absenceId] = {
      teacherId,
      source: state.assignmentSources.get(absenceId) || 'other',
    };
  });
  state.comentaris.forEach((comment, absenceId) => { comments[absenceId] = comment; });
  // Les absències que l'horari carregat no conté es desen tal com van arribar.
  state.unmatchedAbsences.forEach(({ assignment, comment }, absenceId) => {
    if (assignment) assignments[absenceId] = typeof assignment === 'object' ? { ...assignment } : assignment;
    if (comment) comments[absenceId] = comment;
  });
  state.grupProfessorsFora.forEach((teachers, groupId) => {
    groupTeachers[groupId] = Array.from(teachers).filter(Boolean).sort();
  });
  state.grupProfessorsAlliberats.forEach((teachers, groupId) => {
    groupReleasedTeachers[groupId] = Array.from(teachers).filter(Boolean).sort();
  });
  // Claus ordenades: la mateixa jornada dona sempre la mateixa signatura.
  const sortedKeys = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
  const groupHours = {};
  state.grupHores.forEach((window, groupId) => {
    if (state.grupsFora.has(groupId) && window?.from && window?.to) groupHours[groupId] = { from: window.from, to: window.to };
  });
  const outingDismissed = Array.from(state.outingDismissed).sort();
  return {
    status: state.dayStatus,
    absenceIds: Array.from(new Set([...state.absencies.keys(), ...state.unmatchedAbsences.keys()])).sort(),
    assignments: sortedKeys(assignments),
    comments: sortedKeys(comments),
    groupsOut: Array.from(state.grupsFora).filter(Boolean).sort(),
    groupTeachers,
    groupReleasedTeachers,
    partialGroups: Array.from(state.partialGroups).sort(),
    outingAbsenceIds: Array.from(state.outingAbsenceIds).sort(),
    // Només amb contingut: les jornades sense horaris de sortida es desen com sempre.
    ...(Object.keys(groupHours).length ? { groupHours: sortedKeys(groupHours) } : {}),
    ...(outingDismissed.length ? { outingDismissed } : {}),
    cancelledAssignments: Array.from(state.cancelledAssignments).sort(),
    overriddenCoTeacherAssignments: Array.from(state.overriddenCoTeacherAssignments).sort(),
    publishedAt: state.publishedAt,
    closedAt: state.closedAt,
    countedAssignments: state.countedAssignments,
  };
}

export function publicGuardiesDay() {
  const selected = selectedAbsenceItems();
  // Les classes d'un grup que és fora no es fan: al professorat i a les pantalles no cal mostrar-les.
  const completeOut = completeGroupsOut();
  const coverageItems = mergeSharedClassroomAbsences({ sessions: state.sessions, absences: selected })
    .filter((item) => !classWithGroupsOut(item, completeOut));
  const byHour = new Map(groupBySession(coverageItems).map((group) => [group.hora, group.items]));
  const patioAssignments = state.patiConfig && !nonTeachingReason(state.date, state.patiConfig)
    ? patioAssignmentsForDate(state.date, state.patiConfig)
      .filter((assignment) => !isExcludedTeacher(assignment.teacherId))
    : [];
  const patioObservation = state.comentaris.get(PATI_COMMENT_KEY) || '';
  const day = diaXmlSeleccionat();
  const dayHours = hoursForSelectedDay();
  const seventhHour = dayHours.filter((hour) => hour !== 'PATI')[6];
  const hours = dayHours.map((hour) => {
    if (hour === 'PATI') {
      return {
        key: 'PATI',
        kind: 'patio',
        label: horaLabel(hour),
        rows: [],
        patio: {
          zones: patioAssignments.map((assignment) => ({
            name: String(assignment.zoneName || ''),
            teacher: labelProfessor(assignment.teacherId, true),
            absent: isProfessorAbsentAtHour(day, 'PATI', assignment.teacherId),
          })),
          observation: patioObservation,
        },
      };
    }
    return {
      key: String(hour),
      kind: 'guardies',
      label: horaLabel(hour),
      observation: hour === seventhHour ? state.comentaris.get(SEVENTH_COMMENT_KEY) || '' : '',
      rows: (byHour.get(hour) || []).map((item) => {
        const absentTeacherIds = item.absentTeacherIds?.length ? item.absentTeacherIds : [item.placa];
        const assignedId = state.assignacions.get(item.id) || '';
        const coTeacher = state.assignmentSources.get(item.id) === 'co-teacher';
        return {
          id: String(item.id || ''),
          absent: absentTeacherIds.map((teacherId) => labelProfessor(teacherId, true)).join(' · '),
          group: isGuardiaItem(item) ? 'Guàrdia' : (groupLabel(item) || ''),
          subject: formatMateria(item) || '',
          room: aulaLabel(item) || '',
          assigned: assignedId ? labelProfessor(assignedId, true) : '',
          // D'on surt qui cobreix: guàrdia (G), alliberat, codocència o un altre docent.
          source: assignedId ? (state.assignmentSources.get(item.id) || 'other') : '',
          coTeacher,
          returnsToGroup: !assignedId && returnsToOwnGroup(item),
          cancelled: state.cancelledAssignments.has(item.id),
          comment: state.comentaris.get(item.id) || '',
        };
      }),
    };
  });
  const groupsOut = outingGroups();
  // Sense avís no s'hi posa el camp: la projecció queda igual que fins ara.
  const notice = String(state.comentaris.get(DAY_NOTICE_KEY) || '').trim();
  return {
    schemaVersion: 1,
    date: state.date,
    status: state.dayStatus,
    revision: state.dayRevision,
    publishedAt: state.publishedAt || '',
    clientUpdatedAt: state.updatedAt || new Date().toISOString(),
    hours,
    groupsOut,
    ...(notice ? { notice } : {}),
  };
}

export async function syncPublicGuardiesDay() {
  if (!state.isAdmin || !state.courseId || !state.date) return;
  const courseId = state.courseId;
  const date = state.date;
  const published = ['published', 'closed'].includes(state.dayStatus);
  const projection = published ? publicGuardiesDay() : null;
  const signature = JSON.stringify(projection);
  if (signature === runtime.lastPublicDaySignature) return;
  const synced = await savePublicGuardiesDay(
    courseId,
    date,
    projection,
  );
  if (!synced || courseId !== state.courseId || date !== state.date) return;
  runtime.lastPublicDaySignature = signature;
  runtime.publicDaySavePending = false;
}

// Camps de la jornada visible: els que canvien en passar d'un dia a un altre.
export const DAY_STATE_FIELDS = [
  'date', 'absencies', 'assignacions', 'assignmentSources', 'comentaris', 'grupsFora',
  'grupProfessorsFora', 'grupProfessorsAlliberats', 'partialGroups', 'outingAbsenceIds', 'grupHores', 'outingDismissed',
  'cancelledAssignments', 'overriddenCoTeacherAssignments', 'countedAssignments',
  'unmatchedAbsences', 'dayStatus', 'publishedAt', 'updatedAt', 'closedAt', 'dayRevision',
];

// Vista pública d'una altra jornada a partir del seu document desat, sense
// tocar la visible. Es calcula amb el mateix codi que la jornada visible:
// s'hi posa l'altra jornada, es calcula i es restaura tot de seguida. És
// síncron, de manera que cap render, desament ni watcher no veu l'intercanvi.
export function publicProjectionForSavedDay(saved, date) {
  const visible = Object.fromEntries(DAY_STATE_FIELDS.map((field) => [field, state[field]]));
  const visibleDerived = runtime.coverageDerived;
  try {
    state.date = date;
    state.absencies = new Map();
    state.assignacions = new Map();
    state.assignmentSources = new Map();
    state.comentaris = new Map();
    state.grupsFora = new Set();
    state.grupProfessorsFora = new Map();
    state.grupProfessorsAlliberats = new Map();
    state.partialGroups = new Set();
    state.outingAbsenceIds = new Set();
    state.grupHores = new Map();
    state.outingDismissed = new Set();
    state.cancelledAssignments = new Set();
    state.overriddenCoTeacherAssignments = new Set();
    state.unmatchedAbsences = new Map();
    runtime.coverageDerived = null;
    fillDayFromSaved(saved, date);
    // Com en obrir la jornada: el company de codocència queda preassignat.
    const selected = selectedAbsenceItems();
    selected.forEach((item) => {
      if (isGuardiaItem(item) || state.assignacions.has(item.id)
        || state.overriddenCoTeacherAssignments.has(item.id)) return;
      const partner = classroomPartnerForAbsence({ sessions: state.sessions, absence: item, absences: state.absencies });
      if (!partner) return;
      state.assignacions.set(item.id, partner);
      state.assignmentSources.set(item.id, 'co-teacher');
    });
    consolidateMergedCoverageState(mergeSharedClassroomAbsences({ sessions: state.sessions, absences: selected }));
    return publicGuardiesDay();
  } finally {
    DAY_STATE_FIELDS.forEach((field) => { state[field] = visible[field]; });
    runtime.coverageDerived = visibleDerived;
  }
}

// Aplica un canvi a altres jornades, unes quantes alhora, i regenera la vista
// pública de les que ja eren publicades. Retorna el resultat de cada data
// perquè un error en un dia no amagui quins s'han desat.
export async function applyPlanToOtherDays(plans, concurrency = 3) {
  const courseId = state.courseId;
  const queue = [...plans];
  const results = [];
  async function worker() {
    while (queue.length) {
      const { date, patch } = queue.shift();
      let saved;
      try {
        saved = await mergeGuardiesDayPlan(courseId, date, patch);
      } catch (error) {
        results.push({ date, ok: false, error });
        continue;
      }
      let publicError = null;
      if (saved?.status === 'published' && courseId === state.courseId) {
        try {
          // Si una altra sessió ha canviat el dia mentrestant, el desament no
          // escriu res: aquella sessió ja publicarà la seva versió.
          await savePublicGuardiesDay(courseId, date, publicProjectionForSavedDay(saved, date));
        } catch (error) {
          publicError = error;
        }
      }
      results.push({ date, ok: true, publicError });
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, plans.length)) }, worker));
  return results.sort((a, b) => a.date.localeCompare(b.date));
}

// Resum dels dies que no s'han pogut desar o publicar, per afegir al missatge.
export function otherDaysIssues(results) {
  const failed = results.filter((result) => !result.ok);
  const unpublished = results.filter((result) => result.ok && result.publicError);
  const parts = [];
  if (failed.length) {
    parts.push(`No s'ha pogut desar ${failed.map((result) => shortDateLabel(result.date)).join(', ')}: ${friendlyError(failed[0].error)}`);
  }
  if (unpublished.length) {
    parts.push(`La vista del professorat de ${unpublished.map((result) => shortDateLabel(result.date)).join(', ')} s'actualitzarà en obrir aquell dia.`);
  }
  return { failed, text: parts.join(' ') };
}

export function repairPublicDay() {
  if (runtime.publicRepairInFlight || !state.canWrite || !state.dayLoaded || hasUnsavedDay()
    || state.dayConflict || !['published', 'closed'].includes(state.dayStatus)) return;
  const courseId = state.courseId;
  const date = state.date;
  runtime.publicRepairInFlight = syncPublicGuardiesDay()
    .catch(() => { runtime.publicDaySavePending = true; })
    .finally(() => {
      runtime.publicRepairInFlight = null;
      if (courseId !== state.courseId || date !== state.date) repairPublicDay();
    });
}

export function daySignature(payload = serializableDay()) {
  return JSON.stringify(payload);
}

export function hasUnsavedDay() {
  return state.canWrite && state.dayLoaded && runtime.loadedDate === state.date && daySignature() !== runtime.lastDaySignature;
}

// Estats que la gestió pot desar. 'unpublished' és només de la vista del professorat.
export const MANAGED_DAY_STATUSES = ['draft', 'published', 'closed'];

export function hasInvalidManagedDay() {
  return state.canWrite && state.dayLoaded && !MANAGED_DAY_STATUSES.includes(state.dayStatus);
}

// Una jornada amb un estat que no és de gestió només pot venir d'un estat
// barrejat (p. ex. una còpia local desada per l'error de canvi de vista). No
// s'ha de desar ni bloquejar la feina: es descarta i es torna a carregar la
// jornada compartida.
export function discardInvalidLocalDay() {
  clearTimeout(runtime.daySaveTimer);
  storageRemove([draftKey()]);
  runtime.loadedDate = '';
  runtime.lastDaySignature = '';
  runtime.autoNormalizedSignature = null;
  state.dayLoaded = false;
  state.clearDayContext();
  activateGuardiesDay(state.date).catch(() => {});
}

export function stashDayDraft() {
  if (!hasUnsavedDay() || !MANAGED_DAY_STATUSES.includes(state.dayStatus)) return;
  storageSet(draftKey(), JSON.stringify({
    payload: serializableDay(), revision: state.dayRevision, baseSignature: runtime.lastDaySignature,
    auto: runtime.autoNormalizedSignature !== null && daySignature() === runtime.autoNormalizedSignature,
  }));
}

export function restoreDayDraft(date) {
  if (!state.canWrite) return;
  const draft = loadJson(draftKey(), null);
  if (draft?.auto) {
    // Només contenia la normalització automàtica: es recalcula en carregar.
    storageRemove([draftKey()]);
    return;
  }
  if (!draft?.payload || !draft.baseSignature || date !== state.date) return;
  if (!MANAGED_DAY_STATUSES.includes(draft.payload.status)) {
    storageRemove([draftKey()]);
    return;
  }
  applyGuardiesDay({ ...draft.payload, revision: draft.revision }, date);
  runtime.lastDaySignature = draft.baseSignature;
  state.dayPersistenceStatus = 'refreshing';
}

// Un conflicte on l'única diferència local és la normalització automàtica no
// és una edició de ningú: s'adopta la jornada compartida. El límit evita
// bucles d'escriptura entre sessions amb configuracions diferents.
export function tryAdoptRemoteDay(saved, date) {
  if (!state.canWrite || !saved || date !== state.date) return false;
  if (runtime.autoNormalizedSignature === null || daySignature() !== runtime.autoNormalizedSignature) return false;
  const now = Date.now();
  runtime.autoAdoptTimes = runtime.autoAdoptTimes.filter((time) => now - time < AUTO_ADOPT_WINDOW);
  if (runtime.autoAdoptTimes.length >= AUTO_ADOPT_LIMIT) return false;
  runtime.autoAdoptTimes.push(now);
  storageRemove([draftKey()]);
  runtime.pendingRemoteDay = null;
  applyGuardiesDay(saved, date);
  cacheGuardiesDay(date, saved);
  showError('');
  commitAutomaticCoverage({ renderAll: true });
  return true;
}

export function markDayConflict(saved, date) {
  if (date !== state.date) return false;
  if (tryAdoptRemoteDay(saved, date)) return true;
  runtime.pendingRemoteDay = { saved, date };
  state.dayConflict = true;
  state.conflictRemoteClosed = saved?.status === 'closed';
  state.dayPersistenceStatus = 'error';
  stashDayDraft();
  const modified = saved?.clientUpdatedAt ? new Date(saved.clientUpdatedAt) : null;
  const when = modified && !Number.isNaN(modified.getTime())
    ? ` (última modificació a les ${modified.toLocaleTimeString('ca-ES', { hour: '2-digit', minute: '2-digit' })})`
    : '';
  showError(`Canvis en una altra sessió${when}. Els teus canvis es conserven.`);
  return false;
}

export async function resolveDayConflict(choice) {
  if (!state.canWrite || !state.dayConflict || !runtime.pendingRemoteDay || runtime.navigationInFlight) return;
  const { saved, date } = runtime.pendingRemoteDay;
  if (date !== state.date) return;
  if (choice === 'remote') {
    if (!window.confirm('Vols descartar els canvis locals i carregar la jornada compartida?')) return;
    storageRemove([draftKey()]);
    runtime.pendingRemoteDay = null;
    applyGuardiesDay(saved, date);
    showError('');
    commitCoverageEdit({ renderAll: true });
    return;
  }
  if (choice !== 'local' || saved?.status === 'closed') return;
  if (!window.confirm('Se substituiran les absències i assignacions compartides pels canvis d’aquesta pantalla. Vols continuar?')) return;
  runtime.navigationInFlight = true;
  state.dayRevision = Number(saved?.revision) || 0;
  state.dayStatus = saved?.status || 'draft';
  state.publishedAt = saved?.publishedAt || '';
  state.closedAt = saved?.closedAt || '';
  state.countedAssignments = saved?.countedAssignments || [];
  state.dayConflict = false;
  runtime.pendingRemoteDay = null;
  try {
    await persistDayNow();
    showError('');
  } catch (error) {
    state.dayPersistenceStatus = 'error';
    showError(friendlyError(error));
  } finally {
    runtime.navigationInFlight = false;
  }
}

export function applyGuardiesDay(saved, date) {
  if (date !== state.date) return;
  runtime.loadedDate = date;
  state.dayConflict = false;
  state.conflictRemoteClosed = false;
  fillDayFromSaved(saved, date);
  runtime.lastDaySignature = daySignature();
  runtime.autoNormalizedSignature = null;
  state.dayPersistenceStatus = 'ready';
  state.dayLoaded = true;
}

// Omple només els camps de la jornada a partir del document desat. No toca
// cap altre estat, i per això serveix també per calcular una altra jornada.
// Cap absència desada no es perd perquè l'horari carregat no la contingui (p. ex.
// un GPU001 nou): si el professor hi té una sola sessió a la mateixa hora, hi
// passa amb la seva cobertura; si no, es conserva tal com era i se n'avisa.
export function fillDayFromSaved(saved, date) {
  state.clearDayContext();
  const day = xmlDayForDate(date);
  const items = parser.agruparSessionsCobertura(
    state.sessions.filter((session) => session.dia === day && isMeaningfulSession(session)),
  );
  const byId = new Map(items.map((item) => [item.id, item]));
  const savedIds = Array.from(new Set(saved?.absenceIds || [])).filter(Boolean);
  savedIds.forEach((id) => {
    const item = byId.get(id);
    if (item && isAbsenceSelectable(item)) state.absencies.set(id, item);
  });
  const missing = savedIds.filter((id) => !state.absencies.has(id));
  const moved = movedAbsenceItems(missing.filter((id) => !byId.has(id)), items, new Set(savedIds));
  // Id desat -> id amb què es mostra ara.
  const shownAs = (id) => moved.get(id)?.id || id;
  // Les absències dels acompanyants d'una sortida es tornen a calcular a partir
  // dels grups: només cal conservar les que tenen cobertura o observació.
  const derivedOutingIds = new Set((saved?.groupsOut || []).length ? saved?.outingAbsenceIds || [] : []);
  const hasCoverage = (id) => Boolean(saved?.assignments?.[id] || saved?.comments?.[id]);
  missing.forEach((id) => {
    const item = moved.get(id);
    if (item) state.absencies.set(item.id, item);
    else if (!derivedOutingIds.has(id) || hasCoverage(id)) state.unmatchedAbsences.set(id, unmatchedAbsenceInfo(id));
  });
  Object.entries(saved?.assignments || {}).forEach(([id, assignment]) => {
    const teacherId = typeof assignment === 'string' ? assignment : assignment?.teacherId;
    if (state.unmatchedAbsences.has(id)) {
      Object.assign(state.unmatchedAbsences.get(id), { assignment, coveredBy: teacherId ? labelProfessor(teacherId) : '' });
      return;
    }
    const source = typeof assignment === 'object' && ['released', 'guard', 'co-teacher'].includes(assignment?.source)
      ? assignment.source
      : 'other';
    if (state.absencies.has(shownAs(id)) && teacherId && !isExcludedTeacher(teacherId)) {
      state.assignacions.set(shownAs(id), teacherId);
      state.assignmentSources.set(shownAs(id), source);
    }
  });
  Object.entries(saved?.comments || {}).forEach(([savedId, comment]) => {
    const id = LEGACY_COMMENT_KEYS[savedId] || savedId;
    if (!comment) return;
    if (state.unmatchedAbsences.has(id)) state.unmatchedAbsences.get(id).comment = comment;
    else if (state.absencies.has(shownAs(id)) || [PATI_COMMENT_KEY, SEVENTH_COMMENT_KEY, DAY_NOTICE_KEY].includes(id)) {
      state.comentaris.set(shownAs(id), comment);
    }
  });
  const groupId = (id) => parser.codiGrup(state.referencia, id);
  const addTeachers = (target, groups) => Object.entries(groups || {}).forEach(([id, teachers]) => {
    const set = target.get(groupId(id)) || new Set();
    (Array.isArray(teachers) ? teachers : []).forEach((teacher) => set.add(teacher));
    target.set(groupId(id), set);
  });
  (saved?.groupsOut || []).forEach((id) => state.grupsFora.add(groupId(id)));
  addTeachers(state.grupProfessorsFora, saved?.groupTeachers);
  addTeachers(state.grupProfessorsAlliberats, saved?.groupReleasedTeachers);
  state.partialGroups = new Set((saved?.partialGroups || []).map(groupId));
  state.grupHores = new Map(Object.entries(saved?.groupHours || {})
    .filter(([, window]) => window?.from && window?.to)
    .map(([id, window]) => [groupId(id), { from: String(window.from), to: String(window.to) }]));
  state.outingDismissed = new Set(saved?.outingDismissed || []);
  state.outingAbsenceIds = new Set((saved?.outingAbsenceIds || [])
    .filter((id) => !state.unmatchedAbsences.has(id)).map(shownAs));
  if (saved && !Object.prototype.hasOwnProperty.call(saved, 'groupReleasedTeachers')) {
    state.grupsFora.forEach((groupId) => {
      state.grupProfessorsAlliberats.set(groupId, defaultReleasedGroupKeys(groupId));
    });
  }
  if (state.grupsFora.size) syncOutingAbsences();
  state.dayStatus = saved?.status || (state.canWrite ? 'draft' : 'unpublished');
  state.publishedAt = saved?.publishedAt || '';
  state.closedAt = saved?.closedAt || '';
  state.updatedAt = saved?.clientUpdatedAt || '';
  state.cancelledAssignments = new Set((saved?.cancelledAssignments || []).map(shownAs));
  state.overriddenCoTeacherAssignments = new Set((saved?.overriddenCoTeacherAssignments || []).map(shownAs));
  state.countedAssignments = Array.isArray(saved?.countedAssignments) ? saved.countedAssignments : [];
  state.dayRevision = Number(saved?.revision) || 0;
}

// Torna a lligar la jornada oberta amb l'horari que s'acaba de carregar, a
// partir del que hi ha a la pantalla (desat o no). Canviar els fitxers no ha
// de buidar mai la jornada: el que no encaixi es conserva i se n'avisa.
export function rebindDayToSchedule() {
  if (!state.canWrite || !state.dayLoaded || runtime.loadedDate !== state.date) return;
  runAutomaticNormalization(() => fillDayFromSaved(
    { ...serializableDay(), revision: state.dayRevision, clientUpdatedAt: state.updatedAt },
    state.date,
  ));
}

// Torna la jornada oberta a una versió de l'historial. És una edició més: es desa
// com a revisió nova i el que hi havia passa a l'historial. L'estat (publicada,
// tancada) i els recomptes de guàrdies no canvien.
export async function restoreDayVersion(version, onResult = () => {}) {
  const report = (ok, message) => onResult({ ok, message });
  if (!state.canWrite || !version || version.date !== state.date || !state.dayLoaded || runtime.loadedDate !== state.date) {
    report(false, 'Aquesta versió no és de la jornada oberta.');
    return;
  }
  if (state.dayStatus === 'closed') {
    report(false, 'Reobre la jornada per restaurar-ne una versió.');
    return;
  }
  if (state.dayConflict || state.autoSavePaused || runtime.navigationInFlight) {
    report(false, 'Primer resol els canvis pendents de la jornada.');
    return;
  }
  clearUndo();
  const before = daySignature();
  fillDayFromSaved({
    ...version,
    status: state.dayStatus,
    publishedAt: state.publishedAt,
    closedAt: state.closedAt,
    countedAssignments: state.countedAssignments,
    revision: state.dayRevision,
    clientUpdatedAt: state.updatedAt,
  }, state.date);
  commitCoverageEdit({ renderAll: true });
  if (daySignature() === before) {
    report(true, 'La jornada ja era igual que aquesta versió.');
    return;
  }
  try {
    await persistDayNow();
    report(true, 'Jornada restaurada. El que hi havia abans és ara a l’historial.');
  } catch (error) {
    state.dayPersistenceStatus = 'error';
    report(false, `No s'ha pogut desar la jornada restaurada. ${friendlyError(error)}`);
  }
}

export async function hydrateGuardiesDay(date, { preserveCurrent = false, read = loadGuardiesDay, isConfirmed = () => true } = {}) {
  if (!state.courseId || !date) return;
  const generation = ++runtime.dayLoadGeneration;
  const courseId = state.courseId;
  preserveCurrent ||= hasUnsavedDay();
  const cached = loadCachedGuardiesDay(date);
  if (!preserveCurrent) {
    if (cached) {
      applyGuardiesDay(cached, date);
      state.dayPersistenceStatus = 'refreshing';
    } else {
      state.dayLoaded = false;
      state.dayPersistenceStatus = 'loading';
      state.clearDayContext();
    }
  } else {
    state.dayPersistenceStatus = 'refreshing';
  }
  if (!preserveCurrent) restoreDayDraft(date);
  render();
  let synchronized = false;
  try {
    const saved = await read(courseId, date, {
      publishedOnly: state.teacherView || !state.isAdmin,
    });
    if (date !== state.date || courseId !== state.courseId || generation !== runtime.dayLoadGeneration) return;
    synchronized = true;
    if (saved) cacheGuardiesDay(date, saved);
    if (hasUnsavedDay() || runtime.daySaveInFlight || state.dayConflict) {
      if ((Number(saved?.revision) || 0) !== state.dayRevision) markDayConflict(saved, date);
      else if (!state.dayConflict) state.dayPersistenceStatus = runtime.daySaveInFlight ? 'saving' : 'ready';
      return;
    }
    applyGuardiesDay(saved, date);
  } catch (error) {
    if (date !== state.date || courseId !== state.courseId || generation !== runtime.dayLoadGeneration) return;
    if (cached) {
      if (!preserveCurrent && !state.dayLoaded) applyGuardiesDay(cached, date);
      state.dayPersistenceStatus = 'stale';
      showError('No s\'ha pogut connectar per carregar aquesta jornada. Es mostren les últimes dades guardades i es reintentarà la connexió.');
    } else {
      state.dayPersistenceStatus = 'error';
      showError(`No s'ha pogut carregar la jornada. ${friendlyError(error)}`);
    }
  } finally {
    if (date === state.date && courseId === state.courseId && generation === runtime.dayLoadGeneration) {
      state.dayLoaded = true;
      // Normalize confirmed data (or a restored local draft), never a stale
      // cache before the server has supplied the current revision.
      if (synchronized && isConfirmed()) {
        runAutomaticNormalization(() => {
          reconcileCoverageState();
          scheduleDaySave();
        });
      }
    }
  }
}

export async function activateGuardiesDay(date, { preserveCurrent = false } = {}) {
  if (!state.canWrite) return activatePublicDay(date, { preserveCurrent });
  runtime.unsubscribeGuardiesDay();
  runtime.watchedDate = date;
  if (!hasUnsavedDay() && !state.dayConflict) runtime.pendingRemoteDay = null;
  let first = true;
  let latestMetadata = {};
  let normalizationPending = false;
  let resolveFirst;
  let rejectFirst;
  const initialDay = new Promise((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
  runtime.unsubscribeGuardiesDay = subscribeGuardiesDay(state.courseId, date, (saved, metadata) => {
    latestMetadata = metadata || {};
    if (first) {
      first = false;
      normalizationPending = Boolean(metadata?.fromCache || metadata?.hasPendingWrites);
      resolveFirst(saved);
      return;
    }
    if (date !== state.date || date !== runtime.watchedDate || !state.dayLoaded) return;
    if (!state.dayConflict && ['stale', 'error', 'refreshing'].includes(state.dayPersistenceStatus) && !metadata?.fromCache && !metadata?.hasPendingWrites && daySignature() === runtime.lastDaySignature) {
      state.dayPersistenceStatus = 'ready';
      showError('');
    }
    const remoteRevision = Number(saved?.revision) || 0;
    const isDeletion = !saved;
    if ((!isDeletion && remoteRevision <= state.dayRevision) || (isDeletion && state.dayRevision === 0)) {
      if (!metadata?.fromCache && !metadata?.hasPendingWrites) {
        if (normalizationPending) {
          normalizationPending = false;
          commitAutomaticCoverage({ renderAll: true });
        }
        repairPublicDay();
      }
      return;
    }
    if (state.dayPersistenceStatus === 'saving' || daySignature() !== runtime.lastDaySignature) {
      runtime.pendingRemoteDay = { saved, date };
      if (!runtime.daySaveInFlight) markDayConflict(saved, date);
      return;
    }
    applyGuardiesDay(saved, date);
    if (saved) cacheGuardiesDay(date, saved);
    showError('');
    normalizationPending = Boolean(metadata?.fromCache || metadata?.hasPendingWrites);
    if (normalizationPending) render();
    else commitAutomaticCoverage({ renderAll: true });
  }, (error) => {
    if (first) { first = false; rejectFirst(error); }
    state.dayPersistenceStatus = 'error';
    showError(`No s'ha pogut sincronitzar la jornada. ${friendlyError(error)}`);
  }, {
    publishedOnly: state.teacherView || !state.isAdmin,
    iosPollInterval: state.canWrite ? 30 * 1000 : 60 * 1000,
  });
  await hydrateGuardiesDay(date, { preserveCurrent, read: () => initialDay,
    isConfirmed: () => !latestMetadata.fromCache && !latestMetadata.hasPendingWrites });
  if (date !== state.date || date !== runtime.watchedDate) return;
  if (latestMetadata.fromCache && state.dayPersistenceStatus === 'ready') state.dayPersistenceStatus = 'refreshing';
  if (!latestMetadata.fromCache && !latestMetadata.hasPendingWrites) {
    normalizationPending = false;
    repairPublicDay();
  }
}

export function activatePublicDay(date, { preserveCurrent = false } = {}) {
  runtime.unsubscribeGuardiesDay();
  const courseId = state.courseId;
  runtime.watchedDate = date;
  if (!preserveCurrent || state.publicDay?.date !== date) state.publicDay = null;
  state.dayLoaded = Boolean(state.publicDay);
  state.dayPersistenceStatus = state.dayLoaded ? 'refreshing' : 'loading';
  render();
  return new Promise((resolve, reject) => {
    runtime.unsubscribeGuardiesDay = subscribeGuardiesPublicView(courseId, date, (day, metadata = {}) => {
      if (courseId !== state.courseId || date !== state.date || date !== runtime.watchedDate) return;
      if (metadata.metadataOnly) {
        state.dayPersistenceStatus = metadata.hasPendingWrites ? 'refreshing' : metadata.fromCache ? 'stale' : 'ready';
        resolve();
        return;
      }
      state.publicDay = ['published', 'closed'].includes(day?.status) ? day : null;
      state.dayStatus = state.publicDay?.status || 'unpublished';
      state.updatedAt = state.publicDay?.clientUpdatedAt || '';
      state.dayPersistenceStatus = metadata.fromCache ? 'stale' : 'ready';
      state.dayLoaded = true;
      render();
      resolve();
    }, (error) => {
      if (courseId !== state.courseId || date !== state.date) return;
      state.dayPersistenceStatus = 'error';
      showError(`No s'ha pogut carregar la jornada. ${friendlyError(error)}`);
      reject(error);
    });
  });
}

export function flushPendingRemoteDay() {
  if (!runtime.pendingRemoteDay || runtime.pendingRemoteDay.date !== state.date) return false;
  const { saved, date } = runtime.pendingRemoteDay;
  if (hasUnsavedDay()) {
    markDayConflict(saved, date);
    return false;
  }
  runtime.pendingRemoteDay = null;
  const remoteRevision = Number(saved?.revision) || 0;
  if ((saved && remoteRevision <= state.dayRevision) || (!saved && state.dayRevision === 0)) return false;
  applyGuardiesDay(saved, date);
  commitCoverageEdit({ renderAll: true });
  return true;
}

// Les edicions puntuals es desen de seguida; el text d'una observació espera
// una pausa real (o sortir del camp) perquè cada paraula no sigui una escriptura.
export const DAY_SAVE_DELAY = 250;
export const TEXT_SAVE_DELAY = 1500;

// Fre contra bucles d'escriptura (p. ex. dues sessions que es corregeixen
// mútuament): cap persona desa la jornada 40 vegades en un minut.
export const SAVE_RATE_WINDOW = 60 * 1000;
export const SAVE_RATE_LIMIT = 40;
export const AUTO_SAVE_PAUSED_MESSAGE = "S'ha aturat el guardat automàtic: aquesta pestanya ha desat la jornada massa vegades en un minut, cosa que indica un bucle amb una altra sessió. Els canvis es conserven en aquest dispositiu. Revisa la jornada i prem «Reprèn el guardat».";
export function saveRateExceeded() {
  const now = Date.now();
  runtime.recentDaySaves = runtime.recentDaySaves.filter((time) => now - time < SAVE_RATE_WINDOW);
  return runtime.recentDaySaves.length >= SAVE_RATE_LIMIT;
}

export function pauseAutoSave() {
  clearTimeout(runtime.daySaveTimer);
  state.autoSavePaused = true;
  state.dayPersistenceStatus = 'error';
  stashDayDraft();
  showError(AUTO_SAVE_PAUSED_MESSAGE);
}

export function resumeAutoSave() {
  if (!state.autoSavePaused) return;
  state.autoSavePaused = false;
  runtime.recentDaySaves = [];
  showError('');
  state.dayPersistenceStatus = 'ready';
  scheduleDaySave();
}

export function scheduleDaySave({ delay = DAY_SAVE_DELAY } = {}) {
  if (!state.canWrite || !state.courseId || !state.date || !state.dayLoaded || state.dayStatus === 'closed') return;
  if (hasInvalidManagedDay()) {
    discardInvalidLocalDay();
    return;
  }
  const payload = serializableDay();
  const signature = daySignature(payload);
  if (signature === runtime.lastDaySignature) return;
  stashDayDraft();
  if (state.dayConflict || state.autoSavePaused) return;
  clearTimeout(runtime.daySaveTimer);
  runtime.daySaveTimer = setTimeout(async () => {
    try {
      await persistDayNow();
    } catch (error) {
      state.dayPersistenceStatus = 'error';
      stashDayDraft();
      if (runtime.pendingRemoteDay) markDayConflict(runtime.pendingRemoteDay.saved, runtime.pendingRemoteDay.date);
      else showError(`No s'ha pogut guardar la jornada. ${friendlyError(error)}`);
    }
  }, delay);
}

export async function persistDayNow() {
  clearTimeout(runtime.daySaveTimer);
  if (runtime.daySaveInFlight) await runtime.daySaveInFlight;
  if (state.dayConflict) throw new Error('Hi ha canvis en una altra sessió. Tria quina versió vols conservar.');
  if (hasInvalidManagedDay()) {
    discardInvalidLocalDay();
    return;
  }
  // En pausa, els canvis queden a la còpia local i es pot continuar navegant.
  if (state.autoSavePaused) {
    stashDayDraft();
    return;
  }
  if (!state.canWrite || !state.courseId || !state.dayLoaded || state.dayStatus === 'closed') return;
  const courseId = state.courseId;
  const date = state.date;
  if (daySignature() === runtime.lastDaySignature) {
    if (runtime.publicDaySavePending) await syncPublicGuardiesDay();
    return;
  }
  runtime.daySaveInFlight = (async () => {
    while (courseId === state.courseId && date === state.date) {
      const payload = serializableDay();
      const signature = daySignature(payload);
      if (signature === runtime.lastDaySignature) break;
      state.dayPersistenceStatus = 'saving';
      // Xarxa de seguretat: un estat que no és de gestió no es desa mai.
      if (!MANAGED_DAY_STATUSES.includes(payload.status)) {
        discardInvalidLocalDay();
        return;
      }
      if (saveRateExceeded()) {
        pauseAutoSave();
        return;
      }
      runtime.recentDaySaves.push(Date.now());
      const projection = ['published', 'closed'].includes(payload.status) ? publicGuardiesDay() : null;
      const mails = releasedAssignmentMails(runtime.lastDaySignature, payload, date);
      const saved = await saveGuardiesDay(courseId, date, payload, state.dayRevision, { publicProjection: projection });
      queueTeacherMails(courseId, mails);
      if (courseId !== state.courseId || date !== state.date) return;
      state.dayRevision = saved.revision;
      state.updatedAt = saved.clientUpdatedAt || new Date().toISOString();
      runtime.lastDaySignature = signature;
      if (daySignature() === signature) storageRemove([draftKey()]);
      else stashDayDraft();
      runtime.lastPublicDaySignature = JSON.stringify(projection ? { ...projection, revision: saved.revision, clientUpdatedAt: saved.clientUpdatedAt } : null);
      runtime.publicDaySavePending = false;
    }
    state.dayPersistenceStatus = 'ready';
    flushPendingRemoteDay();
  })();
  try {
    await runtime.daySaveInFlight;
  } catch (error) {
    stashDayDraft();
    if (error.code === 'guardies/conflict' && courseId === state.courseId && date === state.date) {
      const saved = await loadGuardiesDay(courseId, date);
      if (markDayConflict(saved, date)) return;
    }
    throw error;
  } finally {
    runtime.daySaveInFlight = null;
  }
}

// Retorna true si el canvi s'ha fet. En tancar diverses jornades, la confirmació
// de guàrdies sense cobrir i la relectura de pendents es fan una sola vegada.
export async function changeDayStatus(action, { confirmPending = true, refreshUnclosed = true } = {}) {
  if (runtime.navigationInFlight || !state.canWrite || !['publish', 'unpublish', 'close', 'reopen'].includes(action)) return false;
  if (state.autoSavePaused) {
    showError(AUTO_SAVE_PAUSED_MESSAGE);
    return false;
  }
  if (action === 'close' && confirmPending) {
    const day = xmlDayForDate(state.date);
    const pending = Array.from(state.absencies.values())
      .filter((item) => item.dia === day && !state.assignacions.has(item.id)).length;
    if (pending && !window.confirm(`Queden ${pending} guàrdies sense cobrir. Vols tancar igualment?`)) return false;
  }
  runtime.navigationInFlight = true;
  try {
    state.dayPersistenceStatus = 'saving';
    await persistDayNow();
    const guardHistoryEntries = [];
    if (action === 'close') {
      state.assignacions.forEach((teacherId, absenceId) => {
        if (state.assignmentSources.get(absenceId) !== 'guard' || state.cancelledAssignments.has(absenceId)) return;
        const item = state.absencies.get(absenceId);
        if (!item || item.dia !== xmlDayForDate(state.date)) return;
        guardHistoryEntries.push({ teacherId, slot: guardSlotFromAssignment(absenceId), groups: guardHistoryGroups(item) });
      });
    }
    const projection = publicGuardiesDay();
    const result = await transitionGuardiesDay(state.courseId, state.date, action, {
      guardHistoryEntries, publicProjection: projection, expectedRevision: state.dayRevision,
    });
    state.dayStatus = result.day.status;
    state.publishedAt = result.day.publishedAt || '';
    state.closedAt = result.day.closedAt || '';
    state.updatedAt = result.day.clientUpdatedAt || new Date().toISOString();
    state.dayRevision = Number(result.day.revision) || state.dayRevision + 1;
    state.countedAssignments = Array.isArray(result.day.countedAssignments)
      ? result.day.countedAssignments
      : state.countedAssignments;
    state.guardCounts = new Map(Object.entries(result.stats?.counts || Object.fromEntries(state.guardCounts)));
    if (['close', 'reopen', 'unpublish'].includes(action)) {
      state.guardHistory = result.stats?.guardHistory || state.guardHistory;
      state.guardHistoryVersion = Number(result.stats?.guardHistoryVersion) || state.guardHistoryVersion;
    }
    runtime.lastPublicDaySignature = JSON.stringify(['published', 'closed'].includes(result.day.status)
      ? { ...projection, status: result.day.status, revision: result.day.revision, publishedAt: result.day.publishedAt || '', clientUpdatedAt: result.day.clientUpdatedAt }
      : null);
    runtime.publicDaySavePending = false;
    if (refreshUnclosed) await refreshUnclosedDays();
    runtime.lastDaySignature = daySignature();
    state.dayPersistenceStatus = 'ready';
    flushPendingRemoteDay();
    showError('');
    render();
    return true;
  } catch (error) {
    state.dayPersistenceStatus = 'error';
    showError(`No s'ha pogut canviar l'estat de la jornada. ${friendlyError(error)}`);
    return false;
  } finally {
    runtime.navigationInFlight = false;
  }
}

export async function refreshUnclosedDays() {
  state.unclosedDays = await loadUnclosedGuardiesDays(
    state.courseId,
    localDateString(new Date()),
  ).catch(() => state.unclosedDays);
  saveCachedUnclosedDays(state.courseId, state.unclosedDays);
}

// Tanca les jornades pendents des de l'avís amb el mateix procediment que el
// botó "Tanca jornada" (recomptes, historial i projecció pública), jornada a
// jornada, i després torna al dia on era.
export async function closeUnclosedDays(dates) {
  const list = Array.from(new Set(dates.filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date || '')))).sort();
  if (!state.canWrite || state.closingDays || !list.length) return;
  const labels = list.map(formatShortDate).join(', ');
  const question = list.length === 1
    ? `Vols tancar la jornada del ${labels}? Les guàrdies que no s'hagin cobert quedaran sense cobrir.`
    : `Vols tancar ${list.length} jornades (${labels})? Les guàrdies que no s'hagin cobert quedaran sense cobrir.`;
  if (!window.confirm(question)) return;
  state.closingDays = true;
  const originalDate = state.date;
  const failed = [];
  try {
    for (const date of list) {
      await navigateToDate(date);
      if (state.date !== date || !state.dayLoaded) {
        failed.push(date);
        continue;
      }
      if (state.dayStatus === 'closed') continue;
      const closed = await changeDayStatus('close', { confirmPending: false, refreshUnclosed: false });
      if (!closed) failed.push(date);
    }
  } finally {
    await refreshUnclosedDays();
    if (state.date !== originalDate) await navigateToDate(originalDate);
    state.closingDays = false;
  }
  if (failed.length) showError(`No s'han pogut tancar: ${failed.map(formatShortDate).join(', ')}.`);
}
