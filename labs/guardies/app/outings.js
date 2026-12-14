// Grups de sortida: panell, horari de la sortida, acompanyants i professorat alliberat.
import { markRaw } from 'vue';
import {
  groupTeachingBlocks,
  hourInOutingWindow,
  minutesFromHour,
} from '../../../src/modules/guardies/domain/day.js';
import { outingWindow, sortCoverageItems, syncOutingAbsences } from './coverage.js';
import { commitCoverageEdit } from './editing.js';
import { diaXmlSeleccionat, horaLabel, labelProfessor } from './labels.js';
import { state } from './runtime.js';
import { hoursForSelectedDay } from './schedule.js';
import { professorsOrdenatsAmbLabel, releasedListModel, renderReleasedList } from './views.js';

export function grupsOrdenatsAmbLabel() {
  const grups = new Map();
  state.referencia?.grups?.forEach((grup) => {
    if (!grup.codi) return;
    grups.set(grup.codi, {
      codi: grup.codi,
      label: grup.visible || grup.nom || grup.codi,
      curs: grup.cursVisible || grup.curs || '',
    });
  });

  state.sessions.forEach((sessio) => {
    if (!sessio.teClasse || !sessio.grup) return;
    const existing = grups.get(sessio.grup);
    const label = sessio.grupVisible || sessio.cursVisible || 'Grup sense nom';
    grups.set(sessio.grup, {
      codi: sessio.grup,
      label: existing?.label || label,
      curs: existing?.curs || sessio.cursVisible || sessio.curs || '',
    });
  });

  return Array.from(grups.values())
    .sort((a, b) => a.label.localeCompare(b.label, 'ca', { numeric: true }));
}

export function renderGroupPicker() {
  const grups = grupsOrdenatsAmbLabel();
  const validGroups = new Set(grups.map((grup) => grup.codi));
  if (state.canWrite) {
    Array.from(state.grupsFora).forEach((codi) => {
      if (!validGroups.has(codi)) {
        state.grupsFora.delete(codi);
        state.grupProfessorsFora.delete(codi);
        state.grupProfessorsAlliberats.delete(codi);
        state.grupHores.delete(codi);
      }
    });
  }
  refreshOutingPanel(grups);
}

// Panell «Grup de sortida» (GuardiesOutingPanel): grups que es poden afegir, una
// targeta per grup que surt i el professorat que queda alliberat per hores.
export function refreshOutingPanel(grups = grupsOrdenatsAmbLabel()) {
  const locked = !state.canWrite || state.dayStatus === 'closed';
  const available = grups.filter((grup) => !state.grupsFora.has(grup.codi));
  state.outingPanel = markRaw({
    picker: {
      options: available.map((grup) => ({ value: grup.codi, label: grup.label })),
      disabled: locked || !available.length,
    },
    clearDisabled: locked || !state.grupsFora.size,
    locked,
    groups: selectedGroupCards(grups, locked),
    released: releasedListModel(),
  });
}

export function selectedGroupCards(grups, locked) {
  const byCode = new Map(grups.map((grup) => [grup.codi, grup]));
  const selected = Array.from(state.grupsFora)
    .map((codi) => byCode.get(codi))
    .filter(Boolean)
    .sort((a, b) => a.label.localeCompare(b.label, 'ca', { numeric: true }));
  return selected.map((grup) => {
    const completeGroups = new Set(Array.from(state.grupsFora).filter((groupId) => !state.partialGroups.has(groupId)));
    const groupIsComplete = completeGroups.has(grup.codi);
    const teachingBlocks = groupTeachingBlocksForGroup(grup.codi);
    const companions = groupCompanionTeacherIds(grup.codi);
    const allCompanions = allCompanionTeacherIds();
    const outAt = (groupId, hora) => completeGroups.has(groupId) && hourInOutingWindow(hora, outingWindow(groupId));
    const defaultReleased = new Set(teachingBlocks
      .filter((block) => !allCompanions.has(block.placa) && block.grups.every((groupId) => outAt(groupId, block.hora)))
      .map((block) => groupProfessorKey(block.hora, block.placa)));
    const selectedReleased = state.grupProfessorsAlliberats.get(grup.codi) || defaultReleased;
    const availableCompanions = professorsOrdenatsAmbLabel()
      .filter((professor) => !companions.includes(professor.placa));
    return {
      codi: grup.codi,
      label: grup.label,
      complete: groupIsComplete,
      hours: outingHoursModel(grup.codi),
      companionOptions: availableCompanions.map((professor) => ({ value: professor.placa, label: professor.label })),
      companionsDisabled: locked || !availableCompanions.length,
      companions: companions.map((teacherId) => ({ id: teacherId, label: labelProfessor(teacherId) })),
      teachers: teachingBlocks.map((block) => {
        const key = groupProfessorKey(block.hora, block.placa);
        const remainingGroups = block.grups
          .filter((groupId) => groupId !== grup.codi && !outAt(groupId, block.hora))
          .map((groupId) => byCode.get(groupId)?.label || groupId);
        const inWindow = hourInOutingWindow(block.hora, outingWindow(grup.codi));
        const eligible = groupIsComplete && inWindow && !remainingGroups.length && !allCompanions.has(block.placa);
        return {
          key,
          label: labelProfessor(block.placa),
          hour: horaLabel(block.hora),
          checked: selectedReleased.has(key) && eligible,
          disabled: locked || !eligible,
          warning: !groupIsComplete
            ? 'Sortida parcial'
            : !inWindow
              ? 'Fora de l’horari de la sortida'
              : remainingGroups.length ? `També: ${remainingGroups.join(' + ')}` : '',
          companion: allCompanions.has(block.placa),
        };
      }),
    };
  });
}

export function toggleGroupOut(codi) {
  if (!state.canWrite || state.dayStatus === 'closed') return;
  if (!codi) return;
  const exclusions = releasedSelectionExclusions();
  if (state.grupsFora.has(codi)) {
    state.grupsFora.delete(codi);
    state.grupProfessorsFora.delete(codi);
    state.grupProfessorsAlliberats.delete(codi);
    state.partialGroups.delete(codi);
    state.grupHores.delete(codi);
    syncOutingAbsences();
  } else {
    state.grupsFora.add(codi);
    ensureGroupProfessorSelection(codi);
    state.partialGroups.delete(codi);
    syncOutingAbsences();
  }
  refreshAutomaticReleasedSelections(exclusions);
  renderGroupPicker();
  commitCoverageEdit();
  renderReleasedList();
}

export function addGroupOut(codi) {
  if (!state.canWrite || state.dayStatus === 'closed') return;
  if (!codi) return;
  const exclusions = releasedSelectionExclusions();
  state.grupsFora.add(codi);
  ensureGroupProfessorSelection(codi);
  state.partialGroups.delete(codi);
  syncOutingAbsences();
  refreshAutomaticReleasedSelections(exclusions);
  renderGroupPicker();
  commitCoverageEdit();
  renderReleasedList();
}

// Inici i final de cada sessió del dia (el pati no és una opció: la sortida l'inclou o no).
export function outingHourOptions() {
  const text = (minutes) => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
  return hoursForSelectedDay()
    .filter((hora) => hora !== 'PATI' && minutesFromHour(hora) !== null)
    .map((hora) => ({ start: hora, end: text(minutesFromHour(hora) + 55) }));
}

// Horari d'una sortida: des de (inici de cada sessió) i fins a (final de cada sessió).
export function outingHoursModel(codi) {
  const options = outingHourOptions();
  if (!options.length) return null;
  const window = outingWindow(codi);
  return {
    from: [
      { value: '', label: 'Inici del dia', selected: !window },
      ...options.map((item) => ({ value: item.start, label: item.start, selected: window?.from === item.start })),
    ],
    to: [
      { value: '', label: 'Final del dia', selected: !window },
      ...options.map((item) => ({ value: item.end, label: item.end, selected: window?.to === item.end })),
    ],
  };
}

export function clearGroups() {
  if (!state.canWrite || state.dayStatus === 'closed') return;
  state.grupsFora.clear();
  state.grupProfessorsFora.clear();
  state.grupProfessorsAlliberats.clear();
  state.partialGroups.clear();
  state.grupHores.clear();
  state.outingDismissed.clear();
  // Sense acompanyants, les seves absències marxen amb la cobertura i l'observació.
  syncOutingAbsences();
  renderGroupPicker();
  commitCoverageEdit();
  renderReleasedList();
}

// Una sortida d'unes hores: fora d'aquest horari el grup i l'acompanyant hi són.
export function setGroupHours(codi, from, to) {
  if (!state.canWrite || state.dayStatus === 'closed' || !state.grupsFora.has(codi)) return;
  const options = outingHourOptions();
  const first = options[0]?.start;
  const last = options[options.length - 1]?.end;
  let start = from || first;
  let end = to || last;
  if (minutesFromHour(end) <= minutesFromHour(start)) {
    end = options.find((item) => item.start === start)?.end || last;
  }
  const exclusions = releasedSelectionExclusions();
  if (!start || !end || (start === first && end === last)) state.grupHores.delete(codi);
  else state.grupHores.set(codi, { from: start, to: end });
  refreshAutomaticReleasedSelections(exclusions);
  syncOutingAbsences();
  renderGroupPicker();
  commitCoverageEdit();
  renderReleasedList();
}

export function setGroupCompleteness(codi, complete) {
  if (!state.canWrite || state.dayStatus === 'closed' || !state.grupsFora.has(codi)) return;
  const exclusions = releasedSelectionExclusions();
  if (complete) state.partialGroups.delete(codi);
  else state.partialGroups.add(codi);
  syncOutingAbsences();
  refreshAutomaticReleasedSelections(exclusions);
  renderGroupPicker();
  commitCoverageEdit();
  renderReleasedList();
}

export function groupTeachingBlocksForGroup(codi, dia = diaXmlSeleccionat()) {
  if (!dia) return [];
  return groupTeachingBlocks(
    state.sessions.filter((sessio) => sessio.dia === dia && sessio.teClasse),
  )
    .filter((item) => item.grups.includes(codi))
    .sort(sortCoverageItems);
}

export function groupProfessorKey(hora, placa) {
  return `${hora}|${placa}`;
}

export function ensureGroupProfessorSelection(codi) {
  if (state.grupProfessorsFora.has(codi)) return;
  state.grupProfessorsFora.set(codi, new Set());
}

export function groupCompanionTeacherIds(codi) {
  return Array.from(new Set(
    Array.from(state.grupProfessorsFora.get(codi) || [])
      .map((key) => key.split('|').slice(1).join('|'))
      .filter(Boolean),
  )).sort((a, b) => labelProfessor(a).localeCompare(labelProfessor(b), 'ca', { numeric: true }));
}

export function allCompanionTeacherIds() {
  const teachers = new Set();
  state.grupProfessorsFora.forEach((keys) => {
    keys.forEach((key) => {
      const teacherId = key.split('|').slice(1).join('|');
      if (teacherId) teachers.add(teacherId);
    });
  });
  return teachers;
}

export function addGroupCompanion(codi, placa) {
  if (!state.canWrite || state.dayStatus === 'closed' || !codi || !placa) return;
  const exclusions = releasedSelectionExclusions();
  ensureGroupProfessorSelection(codi);
  const professors = state.grupProfessorsFora.get(codi);
  const blocks = groupTeachingBlocksForGroup(codi).filter((item) => item.placa === placa);
  if (blocks.length) blocks.forEach((item) => professors.add(groupProfessorKey(item.hora, placa)));
  else professors.add(groupProfessorKey('*', placa));
  // Si ja cobria alguna guàrdia aquell dia, la deixa: aquelles files tornen a
  // quedar sense cobrir perquè s'hi assigni algú altre.
  state.assignacions.forEach((assigned, absenceId) => {
    if (assigned !== placa) return;
    state.assignacions.delete(absenceId);
    state.assignmentSources.delete(absenceId);
    state.cancelledAssignments.delete(absenceId);
  });
  refreshAutomaticReleasedSelections(exclusions);
  syncOutingAbsences();
  renderGroupPicker();
  commitCoverageEdit();
  renderReleasedList();
}

export function removeGroupCompanion(codi, placa) {
  if (!state.canWrite || state.dayStatus === 'closed' || !codi || !placa) return;
  const exclusions = releasedSelectionExclusions();
  const professors = state.grupProfessorsFora.get(codi);
  if (!professors) return;
  Array.from(professors)
    .filter((key) => key.endsWith(`|${placa}`))
    .forEach((key) => professors.delete(key));
  refreshAutomaticReleasedSelections(exclusions);
  syncOutingAbsences();
  renderGroupPicker();
  commitCoverageEdit();
  renderReleasedList();
}

export function defaultReleasedGroupKeys(codi, dia = diaXmlSeleccionat()) {
  const completeGroups = new Set(Array.from(state.grupsFora).filter((groupId) => !state.partialGroups.has(groupId)));
  const companions = allCompanionTeacherIds();
  return new Set(groupTeachingBlocksForGroup(codi, dia)
    .filter((block) => !companions.has(block.placa) && block.grups.every((groupId) => (
      completeGroups.has(groupId) && hourInOutingWindow(block.hora, outingWindow(groupId))
    )))
    .map((block) => groupProfessorKey(block.hora, block.placa)));
}

export function setGroupReleased(codi, key, enabled) {
  if (!state.canWrite || state.dayStatus === 'closed' || !codi || !key) return;
  if (!state.grupProfessorsAlliberats.has(codi)) {
    state.grupProfessorsAlliberats.set(codi, defaultReleasedGroupKeys(codi));
  }
  const selected = state.grupProfessorsAlliberats.get(codi);
  if (enabled) selected.add(key);
  else selected.delete(key);
  commitCoverageEdit();
  renderReleasedList();
}

export function releasedSelectionExclusions() {
  const exclusions = new Map();
  state.grupsFora.forEach((groupId) => {
    const selected = state.grupProfessorsAlliberats.get(groupId);
    if (!selected) return;
    exclusions.set(groupId, new Set(
      Array.from(defaultReleasedGroupKeys(groupId)).filter((key) => !selected.has(key)),
    ));
  });
  return exclusions;
}

export function refreshAutomaticReleasedSelections(exclusions = new Map()) {
  state.grupsFora.forEach((groupId) => {
    const excluded = exclusions.get(groupId) || new Set();
    state.grupProfessorsAlliberats.set(groupId, new Set(
      Array.from(defaultReleasedGroupKeys(groupId)).filter((key) => !excluded.has(key)),
    ));
  });
}
