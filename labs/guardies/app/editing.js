// Edició de la jornada des del full i el panell: absències, assignacions, observacions,
// assignació automàtica, pati, convivència i desfer.
import { mergeSharedClassroomAbsences } from '../../../src/modules/guardies/domain/day.js';
import { applyPatioZoneOverride } from '../../../src/modules/guardies/domain/patio-edit.js';
import { saveGuardiesConvivencia, saveGuardiesPatiZoneOverride } from '../../../src/services/guardiesStorage';
import { friendlyError } from '../../../src/utils/friendlyError.js';
import {
  classWithGroupsOut,
  dismissOutingAbsence,
  reconcileCoverageState,
  returnsToOwnGroup,
  selectedAbsenceItems,
} from './coverage.js';
import {
  DAY_SAVE_DELAY,
  daySignature,
  hasUnsavedDay,
  scheduleDaySave,
  syncPublicGuardiesDay,
  TEXT_SAVE_DELAY,
} from './day.js';
import { parseStoredData } from './files.js';
import { catalanCollator, diaXmlSeleccionat, labelProfessor } from './labels.js';
import { patioZoneMail, queueTeacherMails } from './mails.js';
import { runtime, state } from './runtime.js';
import {
  currentProfessorDayItems,
  guardCount,
  guardiesPerFranja,
  isGuardiaItem,
  isPatiGuardiaSession,
  projectedGuardCountKey,
  releasedCountsToday,
} from './schedule.js';
import { render, renderConvivenciaAdmin, renderCoverage, renderSchedule, showError } from './views.js';

export async function saveConvivencia() {
  if (!state.canWrite || !state.courseId) return;
  const serializable = {};
  state.convivencia.forEach((professors, key) => {
    const values = Array.from(professors).filter(Boolean);
    serializable[key] = values;
  });
  try {
    state.persistenceStatus = 'saving';
    await saveGuardiesConvivencia(state.courseId, serializable);
    state.persistenceStatus = 'ready';
    showError('');
  } catch (error) {
    state.persistenceStatus = 'error';
    showError(`No s'ha pogut guardar la setmana. ${friendlyError(error)}`);
  }
  render();
}

export function selectProfessor(placa) {
  if (!placa || placa === state.professor) return;
  state.professor = placa;
  render();
}

export async function setConvivenciaSlot(key, value) {
  if (value) state.convivencia.set(key, new Set([value]));
  else state.convivencia.set(key, new Set());
  renderConvivenciaAdmin();
  commitCoverageEdit();
  await saveConvivencia();
}

// Marcar o desmarcar una hora del professor triat.
export function toggleAbsence(absenceId, checked) {
  if (state.dayStatus === 'closed') return;
  const item = currentProfessorDayItems().find((candidate) => candidate.id === absenceId);
  if (checked && item) {
    state.absencies.set(item.id, item);
    state.outingAbsenceIds.delete(item.id);
    state.outingDismissed.delete(item.id);
  } else {
    dismissOutingAbsence(absenceId);
    state.absencies.delete(absenceId);
    state.assignacions.delete(absenceId);
    state.assignmentSources.delete(absenceId);
    state.comentaris.delete(absenceId);
  }
  commitCoverageEdit();
  renderSchedule();
}

// Desfer: instantània de la jornada abans d'una acció destructiva o massiva.
// Restaurar-la és una edició més (es desa amb la comprovació de conflictes).
export const UNDO_TIMEOUT = 8000;

export function captureDayEdits() {
  return {
    date: state.date,
    absencies: new Map(state.absencies),
    assignacions: new Map(state.assignacions),
    assignmentSources: new Map(state.assignmentSources),
    comentaris: new Map(state.comentaris),
    cancelledAssignments: new Set(state.cancelledAssignments),
    overriddenCoTeacherAssignments: new Set(state.overriddenCoTeacherAssignments),
    outingAbsenceIds: new Set(state.outingAbsenceIds),
    outingDismissed: new Set(state.outingDismissed),
  };
}

export function offerUndo(message, snapshot) {
  runtime.undoCounter += 1;
  const id = runtime.undoCounter;
  runtime.pendingUndo = { id, snapshot, timer: setTimeout(() => { if (runtime.pendingUndo?.id === id) clearUndo(); }, UNDO_TIMEOUT) };
  state.undoToast = { id, message };
}

export function clearUndo() {
  if (runtime.pendingUndo) clearTimeout(runtime.pendingUndo.timer);
  runtime.pendingUndo = null;
  state.undoToast = null;
}

export function applyUndo() {
  const undo = runtime.pendingUndo;
  clearUndo();
  if (!undo || !state.canWrite || undo.snapshot.date !== state.date || state.dayStatus === 'closed') return;
  const { snapshot } = undo;
  ['absencies', 'assignacions', 'assignmentSources', 'comentaris'].forEach((key) => {
    state[key].clear();
    snapshot[key].forEach((value, entry) => state[key].set(entry, value));
  });
  ['cancelledAssignments', 'overriddenCoTeacherAssignments', 'outingAbsenceIds', 'outingDismissed'].forEach((key) => {
    if (!snapshot[key]) return;
    state[key].clear();
    snapshot[key].forEach((value) => state[key].add(value));
  });
  renderSchedule();
  commitCoverageEdit({ renderAll: true });
}

export function commitCoverageEdit({ renderAll = false } = {}) {
  if (state.contextReady && state.dayLoaded) reconcileCoverageState();
  if (renderAll) render();
  else renderCoverage();
  if (state.contextReady) scheduleDaySave();
}

// Igual que commitCoverageEdit, però per a recàlculs sense cap edició de l'usuari.
export function commitAutomaticCoverage(options) {
  runAutomaticNormalization(() => commitCoverageEdit(options));
}

// Només es marca com a automàtic si abans l'estat estava net o ja era
// automàtic: una edició real prèvia no es pot amagar darrere d'un recàlcul.
export function runAutomaticNormalization(work) {
  const clean = !hasUnsavedDay() || daySignature() === runtime.autoNormalizedSignature;
  work();
  runtime.autoNormalizedSignature = clean ? daySignature() : null;
}

export function assignFromSheet(absenceId, value, classroomPartner = '') {
  if (state.dayStatus === 'closed') return;
  state.cancelledAssignments.delete(absenceId);
  if (value === classroomPartner && classroomPartner) {
    state.overriddenCoTeacherAssignments.delete(absenceId);
  } else {
    state.overriddenCoTeacherAssignments.add(absenceId);
  }
  if (value) {
    const absence = state.absencies.get(absenceId);
    const candidate = absence
      ? guardiesPerFranja(absence.dia, absence.hora, absence.placa, absence.id)
        .find((item) => item.placa === value)
      : null;
    state.assignacions.set(absenceId, value);
    state.assignmentSources.set(
      absenceId,
      value === classroomPartner
        ? 'co-teacher'
        : candidate?.alliberaments?.length ? 'released' : candidate?.outsideDuty ? 'other' : 'guard',
    );
  } else {
    state.assignacions.delete(absenceId);
    state.assignmentSources.delete(absenceId);
  }
  commitCoverageEdit();
}

export function setNotDone(absenceId, checked) {
  if (state.dayStatus === 'closed') return;
  if (checked) state.cancelledAssignments.add(absenceId);
  else state.cancelledAssignments.delete(absenceId);
  commitCoverageEdit();
}

export function removeAbsences(absenceIds) {
  if (state.dayStatus === 'closed' || !absenceIds?.length) return;
  const snapshot = captureDayEdits();
  absenceIds.forEach((absenceId) => {
    dismissOutingAbsence(absenceId);
    state.absencies.delete(absenceId);
    state.assignacions.delete(absenceId);
    state.assignmentSources.delete(absenceId);
    state.comentaris.delete(absenceId);
    state.cancelledAssignments.delete(absenceId);
    state.overriddenCoTeacherAssignments.delete(absenceId);
  });
  renderSchedule();
  commitCoverageEdit();
  offerUndo(absenceIds.length === 1 ? "S'ha eliminat l'absència." : `S'han eliminat ${absenceIds.length} absències.`, snapshot);
}

// L'observació es desa poc després d'escriure; la línia de dalt i la versió impresa
// la llegeixen de l'estat i s'actualitzen soles.
export function updateComment(id, rawValue, { typing = false } = {}) {
  if (state.dayStatus === 'closed') return;
  const value = String(rawValue || '').trim();
  if (value) state.comentaris.set(id, value);
  else state.comentaris.delete(id);
  scheduleDaySave({ delay: typing ? TEXT_SAVE_DELAY : DAY_SAVE_DELAY });
}

export function autoAssignCoverage(onResult = () => {}) {
  const reportResult = (ok, message) => onResult({ ok, message });
  if (!state.canWrite || state.dayStatus === 'closed') {
    reportResult(false, 'La jornada no es pot modificar.');
    return;
  }

  const pending = mergeSharedClassroomAbsences({ sessions: state.sessions, absences: selectedAbsenceItems() }).filter((item) => (
    !item.sessions?.some(isPatiGuardiaSession) && !isGuardiaItem(item) && !state.assignacions.has(item.id)
    && !returnsToOwnGroup(item) && !classWithGroupsOut(item)
  ));
  if (!pending.length) {
    reportResult(false, 'No hi ha guàrdies pendents.');
    return;
  }
  const snapshot = captureDayEdits();

  const projectedCounts = new Map();
  state.assignacions.forEach((teacherId, absenceId) => {
    const source = state.assignmentSources.get(absenceId);
    const absence = state.absencies.get(absenceId);
    const key = projectedGuardCountKey(teacherId, source, absence?.dia, absence?.hora);
    if (!key) return;
    projectedCounts.set(key, (projectedCounts.get(key) || 0) + 1);
  });

  let assigned = 0;
  pending.forEach((item) => {
    // Inclou les assignades en aquesta mateixa passada (ja són a state.assignacions).
    const releasedToday = releasedCountsToday(item.id);
    const candidates = guardiesPerFranja(item.dia, item.hora, item.placa, item.id)
      .map((candidate) => ({
        ...candidate,
        source: candidate.alliberaments?.length ? 'released' : candidate.guardies?.length ? 'guard' : '',
      }))
      .filter((candidate) => candidate.source && !candidate.unavailable && !candidate.convivencia && !candidate.outsideDuty)
      .sort((a, b) => {
        const sourceRank = (a.source === 'released' ? 0 : 1) - (b.source === 'released' ? 0 : 1);
        if (sourceRank) return sourceRank;
        // Alliberats: primer qui menys en fa aquest dia (només aquest dia).
        if (a.source === 'released') {
          const todayRank = (releasedToday.get(a.placa) || 0) - (releasedToday.get(b.placa) || 0);
          return todayRank || catalanCollator.compare(labelProfessor(a.placa), labelProfessor(b.placa));
        }
        const keyA = projectedGuardCountKey(a.placa, a.source, item.dia, item.hora);
        const keyB = projectedGuardCountKey(b.placa, b.source, item.dia, item.hora);
        const countRank = (guardCount(a.placa, a.source, item.dia, item.hora) + (projectedCounts.get(keyA) || 0))
          - (guardCount(b.placa, b.source, item.dia, item.hora) + (projectedCounts.get(keyB) || 0));
        if (countRank) return countRank;
        return catalanCollator.compare(labelProfessor(a.placa), labelProfessor(b.placa));
      });
    const selected = candidates[0];
    if (!selected) return;
    state.assignacions.set(item.id, selected.placa);
    state.assignmentSources.set(item.id, selected.source);
    state.cancelledAssignments.delete(item.id);
    const projectedKey = projectedGuardCountKey(selected.placa, selected.source, item.dia, item.hora);
    projectedCounts.set(projectedKey, (projectedCounts.get(projectedKey) || 0) + 1);
    assigned += 1;
  });

  commitCoverageEdit();
  const uncovered = pending.length - assigned;
  const message = `${assigned} ${assigned === 1 ? 'assignada' : 'assignades'}${uncovered ? ` · ${uncovered} sense cobrir` : ''}`;
  reportResult(assigned > 0, message);
  if (assigned) offerUndo(`S'han assignat ${assigned} ${assigned === 1 ? 'guàrdia' : 'guàrdies'} automàticament.`, snapshot);
}

// Canvi de zona d'un professor per al dia. Retorna false si no s'ha pogut desar: el
// component torna el desplegable a la zona desada.
export async function updatePatiZoneOverride({ teacherId, zoneId, baseZoneId }) {
  if (!state.canWrite || !state.patiConfig) return false;
  const day = diaXmlSeleccionat();
  const previous = state.patiConfig;
  const change = { day, date: state.date, teacherId, zoneId, baseZoneId };
  try {
    // Pot fallar si una altra sessió ha tret aquest professor o aquesta zona.
    state.patiConfig = applyPatioZoneOverride(previous, change);
    renderCoverage();
    state.persistenceStatus = 'saving';
    state.patiConfig = await saveGuardiesPatiZoneOverride(state.courseId, change);
    // Només la zona canviada a mà avisa el professor; tornar a la rotació no.
    if (change.zoneId && change.zoneId !== change.baseZoneId) queueTeacherMails(state.courseId, [patioZoneMail(change)]);
    if (['published', 'closed'].includes(state.dayStatus)) await syncPublicGuardiesDay();
    state.persistenceStatus = 'ready';
    showError('');
    parseStoredData({ resetSelection: false });
    return true;
  } catch (error) {
    state.patiConfig = previous;
    state.persistenceStatus = 'error';
    showError(`No s'ha pogut canviar la zona del pati. ${friendlyError(error)}`);
    renderCoverage();
    return false;
  }
}
