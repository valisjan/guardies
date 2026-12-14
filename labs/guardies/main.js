import { markRaw } from 'vue';
import { bumpDirectoryVersion, clearGuardiesContextCache } from '../../src/services/guardiesStorage';
import { friendlyError } from '../../src/utils/friendlyError.js';
import { addAllCurrentProfessorAbsences, clearCurrentProfessorAbsences } from './app/coverage.js';
import {
  activateGuardiesDay,
  changeDayStatus,
  closeUnclosedDays,
  hasUnsavedDay,
  resolveDayConflict,
  restoreDayVersion,
  resumeAutoSave,
  scheduleDaySave,
  stashDayDraft,
} from './app/day.js';
import {
  applyUndo,
  assignFromSheet,
  autoAssignCoverage,
  clearUndo,
  commitCoverageEdit,
  removeAbsences,
  saveConvivencia,
  selectProfessor,
  setConvivenciaSlot,
  setNotDone,
  toggleAbsence,
  updateComment,
  updatePatiZoneOverride,
} from './app/editing.js';
import { clearPersistentFiles, onUploadFile, parseStoredData, removeUploadedFile } from './app/files.js';
import {
  bootstrap,
  handleOnline,
  handlePopState,
  handleVisibilityChange,
  navigateView,
  requestDateChange,
  setDateToXmlDay,
} from './app/navigation.js';
import {
  addGroupCompanion,
  addGroupOut,
  clearGroups,
  removeGroupCompanion,
  setGroupCompleteness,
  setGroupHours,
  setGroupReleased,
  toggleGroupOut,
} from './app/outings.js';
import { applyAbsenceRange, applyOutingRange } from './app/ranges.js';
import { ensureTeacherStatistics, releaseTeacherStats, reloadTeacherDirectory } from './app/remote.js';
import { runtime, state } from './app/runtime.js';
import { render, renderConvivenciaAdmin, showError } from './app/views.js';

// Connecta les accions que criden els components amb la lògica de app/ i arrenca.

// Accions del full de gestió: GuardiesCoverageSheet les crida i aquí s'aplica el canvi
// a l'estat i es desa, com abans feien els listeners del DOM.
state.sheetActions = markRaw({
  assign: assignFromSheet,
  setNotDone,
  removeAbsences,
  updateComment,
  commitComment: () => { if (state.dayStatus !== 'closed') scheduleDaySave(); },
  overridePatiZone: updatePatiZoneOverride,
});
// Accions del panell esquerre (GuardiesProfessorPanel, GuardiesOutingPanel) i de la
// convivència (GuardiesConvivenciaPanel), com abans feien els listeners del DOM.
state.panelActions = markRaw({
  selectProfessor,
  toggleAbsence,
  addAllHours: () => {
    if (state.dayStatus === 'closed') return;
    addAllCurrentProfessorAbsences();
    commitCoverageEdit({ renderAll: true });
  },
  clearHours: () => {
    if (state.dayStatus === 'closed') return;
    clearCurrentProfessorAbsences();
    commitCoverageEdit({ renderAll: true });
  },
  jumpToDay: setDateToXmlDay,
  addGroupOut,
  removeGroupOut: toggleGroupOut,
  clearGroups,
  setGroupCompleteness,
  setGroupHours,
  setGroupReleased,
  addGroupCompanion,
  removeGroupCompanion,
  setConvivencia: setConvivenciaSlot,
});

window.addEventListener('popstate', handlePopState);
document.addEventListener('visibilitychange', handleVisibilityChange);

// Accions de l'aplicació que criden els components. Com abans amb els esdeveniments,
// un error dins d'una acció es notifica però no arriba al component que l'ha cridada.
const reportActionError = (error) => (typeof window.reportError === 'function' ? window.reportError(error) : console.error(error));
const isolate = (run) => (...args) => {
  try {
    const result = run(...args);
    return result && typeof result.catch === 'function' ? result.catch((error) => { reportActionError(error); return null; }) : result;
  } catch (error) {
    reportActionError(error);
    return null;
  }
};
// Les accions amb resposta (intervals, assignació automàtica, restaurar una versió)
// la retornen: { ok, message }.
const withResult = (run) => isolate(async (...args) => {
  let result = null;
  await run(...args, (value) => { result = value; });
  return result;
});
state.app = markRaw({
  uploadFile: isolate((file, kind) => onUploadFile(file, kind)),
  removeFile: isolate((kind) => removeUploadedFile(kind)),
  clearFiles: isolate(() => clearPersistentFiles()),
  signedIn: isolate(() => {
    clearGuardiesContextCache();
    return bootstrap();
  }),
  navigateView: isolate(() => navigateView()),
  retryConnection: isolate(() => bootstrap()),
  patiUpdated: isolate(() => parseStoredData({ resetSelection: false })),
  convivenciaReady: isolate(() => renderConvivenciaAdmin()),
  clearConvivencia: isolate(async () => {
    if (!state.canWrite) return;
    state.convivencia.clear();
    await saveConvivencia();
    renderConvivenciaAdmin();
    commitCoverageEdit();
  }),
  exclusionsUpdated: isolate(async () => {
    parseStoredData({ resetSelection: false });
    await activateGuardiesDay(state.date);
    render();
  }),
  dayAction: isolate((action) => changeDayStatus(action)),
  autoAssign: withResult(autoAssignCoverage),
  applyAbsenceRange: withResult(applyAbsenceRange),
  applyOutingRange: withResult(applyOutingRange),
  // Torna a pintar amb l'estat actual; amb reloadDay, abans torna a llegir la jornada.
  rerender: isolate(async ({ reloadDay = false } = {}) => {
    if (reloadDay) await activateGuardiesDay(state.date);
    render();
  }),
  dayEdited: isolate(() => commitCoverageEdit({ renderAll: true })),
  changeDate: isolate((date) => requestDateChange(date)),
  loadTeacherStats: isolate(() => ensureTeacherStatistics()),
  releaseTeacherStats: isolate(() => releaseTeacherStats()),
  resolveConflict: isolate((choice) => resolveDayConflict(choice)),
  resumeAutoSave: isolate(() => resumeAutoSave()),
  undo: isolate(() => applyUndo()),
  dismissUndo: isolate(() => clearUndo()),
  closeDays: isolate((dates) => closeUnclosedDays(dates || [])),
  restoreDayVersion: withResult(restoreDayVersion),
  reloadDirectory: isolate(async () => {
    if (!state.canWrite || !state.courseId) return;
    try {
      await bumpDirectoryVersion(state.courseId, state.viewerEmail);
      await reloadTeacherDirectory();
      showError('');
    } catch (error) {
      showError(`No s'ha pogut actualitzar el directori. ${friendlyError(error)}`);
    }
  }),
});

window.addEventListener('beforeunload', (event) => {
  if (!hasUnsavedDay() && !runtime.daySaveInFlight && !runtime.publicDaySavePending) return;
  stashDayDraft();
  event.preventDefault();
  event.returnValue = '';
});
window.addEventListener('online', handleOnline);
bootstrap();
