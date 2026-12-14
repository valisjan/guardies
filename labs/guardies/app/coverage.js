// Cobertura de la jornada: absències, sortides, alliberats i l'estat de cada classe.
import * as parser from '../horariXmlParser.js';
import {
  classroomPartnerForAbsence,
  hourInOutingWindow,
  mergeSharedClassroomAbsences,
  releasedTeachingBlocks,
  studentsReturnToOwnGroup,
} from '../../../src/modules/guardies/domain/day.js';
import {
  aulaLabel,
  candidateOptionClass,
  candidateSelectLabel,
  diaXmlSeleccionat,
  formatMateria,
  groupLabel,
  horaLabel,
  labelProfessor,
  professorNameParts,
  tipusItem,
} from './labels.js';
import { allCompanionTeacherIds } from './outings.js';
import { runtime, state } from './runtime.js';
import {
  currentProfessorDayItems,
  guardiesPerFranja,
  hoursForSelectedDay,
  isAbsenceSelectable,
  isConvivenciaProfessor,
  isGuardiaItem,
  isMeaningfulSession,
  isPatiGuardiaSession,
} from './schedule.js';

// Absències desades que l'horari carregat no conté -> sessió on han passat: la
// del mateix professor a la mateixa hora, només si n'hi ha exactament una per
// banda i no és ja absent. Retorna un Map id desat -> element de cobertura.
export function movedAbsenceItems(ids, items, savedIds) {
  const slotOf = (placa, dia, hora) => `${placa}|${dia}|${hora}`;
  const missingBySlot = new Map();
  ids.forEach((id) => {
    const [placa, dia, hora] = String(id).split('|');
    const slot = slotOf(placa, dia, hora);
    missingBySlot.set(slot, [...(missingBySlot.get(slot) || []), id]);
  });
  const moved = new Map();
  missingBySlot.forEach((slotIds, slot) => {
    if (slotIds.length !== 1) return;
    const candidates = items.filter((item) => slotOf(item.placa, item.dia, item.hora) === slot
      && !savedIds.has(item.id) && isAbsenceSelectable(item));
    if (candidates.length === 1) moved.set(slotIds[0], candidates[0]);
  });
  return moved;
}

export function unmatchedAbsenceInfo(id) {
  const [placa = '', , hora = ''] = String(id).split('|');
  return { teacher: placa ? labelProfessor(placa) : '', hour: hora ? horaLabel(hora) : '' };
}

// Domain normalization runs at edit/load boundaries, never while drawing.
export function reconcileCoverageState() {
  if (!state.canWrite || !state.dayLoaded || state.dayStatus === 'closed') return;
  if (state.professor) trimCurrentProfessorAbsences(currentProfessorDayItems());
  // Share immutable inputs within this pass; availability always reads
  // the current absences/assignments, including changes made in this pass.
  runtime.coverageDerived = { releasedBySlot: new Map(), convivenciaBySlot: new Map() };
  const selected = selectedAbsenceItems();
  selected.forEach((item) => {
    const classroomPartner = isGuardiaItem(item)
      ? ''
      : classroomPartnerForAbsence({
          sessions: state.sessions,
          absence: item,
          absences: state.absencies,
        });
    const coTeacherOverridden = state.overriddenCoTeacherAssignments.has(item.id);
    const currentSource = state.assignmentSources.get(item.id);
    if (classroomPartner && !coTeacherOverridden && (!currentSource || currentSource === 'co-teacher')) {
      state.assignacions.set(item.id, classroomPartner);
      state.assignmentSources.set(item.id, 'co-teacher');
      state.cancelledAssignments.delete(item.id);
      return;
    }
    if (!classroomPartner && currentSource === 'co-teacher') {
      state.assignacions.delete(item.id);
      state.assignmentSources.delete(item.id);
    }
    const assignat = state.assignacions.get(item.id);
    if (!assignat) return;
    const candidate = guardiesPerFranja(item.dia, item.hora, item.placa, item.id)
      .find((option) => option.placa === assignat && !option.unavailable);
    if (!candidate) {
      state.assignacions.delete(item.id);
      state.assignmentSources.delete(item.id);
    } else {
      state.assignmentSources.set(
        item.id,
        candidate.alliberaments?.length ? 'released' : candidate.outsideDuty ? 'other' : 'guard',
      );
    }
  });
  const coverageItems = mergeSharedClassroomAbsences({ sessions: state.sessions, absences: selected });
  consolidateMergedCoverageState(coverageItems);
  runtime.coverageDerived = null;
}

// Una absència d'acompanyant que es treu a mà queda treta: no la torna a posar la sortida.
export function dismissOutingAbsence(absenceId) {
  if (!state.outingAbsenceIds.has(absenceId)) return;
  state.outingAbsenceIds.delete(absenceId);
  state.outingDismissed.add(absenceId);
}

export function selectedAbsenceItems() {
  const dia = diaXmlSeleccionat();
  return Array.from(state.absencies.values())
    .filter((item) => item.dia === dia)
    .sort(sortCoverageItems);
}

export function consolidateMergedCoverageState(items) {
  items.filter((item) => item.absenceIds?.length > 1).forEach((item) => {
    const primaryId = item.id;
    const assignmentId = item.absenceIds.find((absenceId) => state.assignacions.has(absenceId));
    const commentId = item.absenceIds.find((absenceId) => state.comentaris.has(absenceId));
    if (!state.assignacions.has(primaryId) && assignmentId) {
      state.assignacions.set(primaryId, state.assignacions.get(assignmentId));
      state.assignmentSources.set(primaryId, state.assignmentSources.get(assignmentId) || 'guard');
    }
    if (!state.comentaris.has(primaryId) && commentId) {
      state.comentaris.set(primaryId, state.comentaris.get(commentId));
    }
    item.absenceIds.filter((absenceId) => absenceId !== primaryId).forEach((absenceId) => {
      state.assignacions.delete(absenceId);
      state.assignmentSources.delete(absenceId);
      state.comentaris.delete(absenceId);
      state.cancelledAssignments.delete(absenceId);
    });
  });
}

export function releasedItemsForDay() {
  const completeGroups = new Set(Array.from(state.grupsFora).filter((groupId) => !state.partialGroups.has(groupId)));
  const accompanyingTeachers = allCompanionTeacherIds();
  const releasedTeachers = new Map();
  completeGroups.forEach((groupId) => {
    const confirmed = state.grupProfessorsAlliberats.get(groupId) || new Set();
    releasedTeachers.set(groupId, new Set(Array.from(confirmed).filter((key) => (
      !accompanyingTeachers.has(key.split('|').slice(1).join('|'))
    ))));
  });
  return releasedTeachingBlocks({
    sessions: state.sessions,
    date: state.date,
    groupsOut: completeGroups,
    enabledTeachersByGroup: releasedTeachers,
    windows: state.grupHores,
  })
    .sort(sortCoverageItems);
}

// Grups que han sortit sencers (no els de sortida parcial, que continuen fent classe).
export function completeGroupsOut() {
  return new Set(Array.from(state.grupsFora).filter((groupId) => !state.partialGroups.has(groupId)));
}

// Horari de la sortida d'un grup ({ from, to }); sense horari, tot el dia.
export function outingWindow(groupId) {
  return state.grupHores.get(groupId) || null;
}

// Hores en què un acompanyant és fora: les de les sortides dels grups que acompanya.
export function companionOutAt(teacherId, hora) {
  for (const [groupId, keys] of state.grupProfessorsFora) {
    if (!Array.from(keys).some((key) => key.split('|').slice(1).join('|') === teacherId)) continue;
    if (hourInOutingWindow(hora, outingWindow(groupId))) return true;
  }
  return false;
}

// Una classe amb tots els grups fora del centre no es fa: no cal cobrir-la, falti qui falti.
// Fora de l'horari de la sortida, el grup hi és i la classe es fa.
export function classWithGroupsOut(item, groupsOut = completeGroupsOut()) {
  if (!groupsOut.size || !item || isGuardiaItem(item)) return false;
  const groups = item.grups?.length
    ? item.grups
    : Array.from(new Set((item.sessions || []).map((session) => session.grup).filter(Boolean)));
  return groups.length > 0 && groups.every((groupId) => (
    groupsOut.has(groupId) && hourInOutingWindow(item.hora, outingWindow(groupId))
  ));
}

// Si el grup ja no hi és, qui cobria aquella classe queda lliure.
export function dropCoverageOfClassesOut() {
  const groupsOut = completeGroupsOut();
  if (!groupsOut.size) return;
  state.absencies.forEach((item, id) => {
    if (!classWithGroupsOut(item, groupsOut)) return;
    state.assignacions.delete(id);
    state.assignmentSources.delete(id);
    state.cancelledAssignments.delete(id);
  });
}

// Qui acompanya una sortida falta mentre dura: s'han de cobrir les seves classes amb grups
// que es queden al centre (o que surten només en part), però no les dels grups que ha tret.
// Les que s'han tret a mà no es tornen a afegir.
export function syncOutingAbsences() {
  const accompanyingTeachers = new Set();
  state.grupProfessorsFora.forEach((keys) => keys.forEach((key) => accompanyingTeachers.add(key.split('|').slice(1).join('|'))));
  const day = diaXmlSeleccionat();
  const groupsOut = completeGroupsOut();
  const items = Array.from(accompanyingTeachers).flatMap((teacherId) => parser.agruparSessionsCobertura(
    state.sessions.filter((session) => session.placa === teacherId && session.dia === day && isMeaningfulSession(session)),
  ).filter((item) => (
    isAbsenceSelectable(item)
    && companionOutAt(teacherId, item.hora)
    && !classWithGroupsOut(item, groupsOut)
    && !state.outingDismissed.has(item.id)
  )));
  const current = new Set(items.map((item) => item.id));
  const previous = new Set(state.outingAbsenceIds);
  // Les classes que continuen sent d'un acompanyant conserven qui les cobreix i
  // l'observació; les que ja no ho són es treuen amb la seva cobertura.
  state.outingAbsenceIds.forEach((id) => {
    if (current.has(id)) return;
    state.absencies.delete(id);
    state.assignacions.delete(id);
    state.assignmentSources.delete(id);
    state.comentaris.delete(id);
  });
  state.outingAbsenceIds.clear();
  items.forEach((item) => {
    // Una absència marcada a mà no és de la sortida: ha de sobreviure si es treu l'acompanyant.
    if (state.absencies.has(item.id) && !previous.has(item.id)) return;
    state.absencies.set(item.id, item);
    state.outingAbsenceIds.add(item.id);
  });
  dropCoverageOfClassesOut();
}

export function releasedItemsForSlot(dia, hora) {
  const key = `${dia}|${hora}`;
  if (runtime.coverageDerived?.releasedBySlot.has(key)) return runtime.coverageDerived.releasedBySlot.get(key);
  const items = releasedItemsForDay().filter((item) => item.dia === dia && item.hora === hora);
  runtime.coverageDerived?.releasedBySlot.set(key, items);
  return items;
}

export function trimCurrentProfessorAbsences(items) {
  const valid = new Set(items.filter(isAbsenceSelectable).map((item) => item.id));
  Array.from(state.absencies.entries()).forEach(([id, item]) => {
    if (item.placa === state.professor && item.dia === diaXmlSeleccionat() && !valid.has(id)) {
      state.absencies.delete(id);
      state.assignacions.delete(id);
      state.assignmentSources.delete(id);
      state.comentaris.delete(id);
    }
  });
}

export function clearCurrentProfessorAbsences() {
  const dia = diaXmlSeleccionat();
  Array.from(state.absencies.entries()).forEach(([id, item]) => {
    if (item.placa === state.professor && item.dia === dia) {
      dismissOutingAbsence(id);
      state.absencies.delete(id);
      state.assignacions.delete(id);
      state.assignmentSources.delete(id);
      state.comentaris.delete(id);
    }
  });
}

export function addAllCurrentProfessorAbsences() {
  currentProfessorDayItems()
    .filter(isAbsenceSelectable)
    .forEach((item) => {
      state.absencies.set(item.id, item);
      // Marcada a mà: ja no depèn de la sortida i es manté si es treu l'acompanyant.
      state.outingAbsenceIds.delete(item.id);
    });
}

export function sortCoverageItems(a, b) {
  const ordered = hoursForSelectedDay();
  const hora = ordered.indexOf(a.hora) - ordered.indexOf(b.hora);
  if (hora) return hora;
  const group = (groupLabel(a) || tipusItem(a)).localeCompare(groupLabel(b) || tipusItem(b), 'ca', { numeric: true });
  if (group) return group;
  const professor = labelProfessor(a.placa).localeCompare(labelProfessor(b.placa), 'ca', { numeric: true });
  if (professor) return professor;
  return formatMateria(a).localeCompare(formatMateria(b), 'ca', { numeric: true });
}

export function groupBySession(items) {
  const groups = new Map();
  items.forEach((item) => {
    if (!groups.has(item.hora)) groups.set(item.hora, []);
    groups.get(item.hora).push(item);
  });
  return Array.from(groups.entries()).map(([hora, groupItems]) => ({
    hora,
    items: groupItems.sort(sortCoverageItems),
  }));
}

// Estat d'una fila de cobertura. Les guàrdies de pati i les absències en una
// guàrdia no necessiten substitució; "No realitzada" no compta com a coberta.
export function returnsToOwnGroup(item) {
  return !isGuardiaItem(item) && studentsReturnToOwnGroup({
    sessions: state.sessions,
    absence: item,
    absences: state.absencies,
  });
}

export function coverageStatus(item) {
  if (item.sessions?.some(isPatiGuardiaSession) || isGuardiaItem(item)) return 'info';
  if (classWithGroupsOut(item)) return 'outing';
  const assignat = state.assignacions.get(item.id) || '';
  if (!assignat) return returnsToOwnGroup(item) ? 'returns' : 'open';
  if (state.cancelledAssignments.has(item.id)) return 'not-done';
  return state.assignmentSources.get(item.id) === 'co-teacher' ? 'coteacher' : 'covered';
}

export const COVERAGE_STATUS_LABELS = {
  open: 'Sense cobrir',
  covered: 'Coberta',
  coteacher: 'Queden amb el seu grup',
  returns: 'Torna al seu grup',
  outing: 'Grup de sortida',
  'not-done': 'No realitzada',
};

export function coverageRowModel(item) {
  const isPati = item.sessions?.some(isPatiGuardiaSession);
  const guardia = isGuardiaItem(item);
  const status = coverageStatus(item);
  const candidates = isPati ? [] : guardiesPerFranja(item.dia, item.hora, item.placa, item.id);
  const assignat = state.assignacions.get(item.id) || '';
  const coTeacher = state.assignmentSources.get(item.id) === 'co-teacher' ? assignat : '';
  const classroomPartner = guardia
    ? ''
    : classroomPartnerForAbsence({
        sessions: state.sessions,
        absence: item,
        absences: state.absencies,
      });
  const hasCandidates = candidates.length > 0;
  const group = groupLabel(item) || 'Sense grup';
  const subject = formatMateria(item) || 'Sense matèria';
  const room = aulaLabel(item);
  const absentTeacherIds = item.absentTeacherIds?.length ? item.absentTeacherIds : [item.placa];
  const cancelled = state.cancelledAssignments.has(item.id);
  const taskLabel = isPati ? 'Pati · GP' : guardia ? formatMateria(item) : group;
  const locked = state.dayStatus === 'closed' || !state.canWrite;
  const returnsToGroup = status === 'returns';
  const assignment = isPati || guardia
    ? { kind: 'info', label: 'Sense substitució' }
    : status === 'outing'
      ? { kind: 'info', label: 'Sense substitució · el grup és fora' }
      : {
          kind: 'select',
          disabled: !(hasCandidates || classroomPartner) || locked,
          classroomPartner,
          emptyLabel: returnsToGroup ? 'Sense substitució · torna al seu grup' : 'Sense preassignar',
          options: [
            ...(classroomPartner ? [{
              value: classroomPartner,
              label: `${labelProfessor(classroomPartner, true)} · Queden amb el seu grup`,
              className: '',
              disabled: false,
              selected: classroomPartner === assignat,
            }] : []),
            ...candidates.filter((candidate) => candidate.placa !== classroomPartner).map((candidate) => ({
              value: candidate.placa,
              label: candidateSelectLabel(candidate),
              className: `candidate-option ${candidateOptionClass(candidate)}`,
              disabled: Boolean(candidate.unavailable),
              selected: candidate.placa === assignat,
            })),
          ],
        };
  return {
    id: item.id,
    classes: [`status-${status}`, assignat && 'covered', cancelled && 'not-completed', (isPati || status === 'outing') && 'informational'].filter(Boolean),
    statusLabel: COVERAGE_STATUS_LABELS[status] || '',
    absentTeachers: absentTeacherIds.map(professorNameParts),
    absentPrint: absentTeacherIds.map((teacherId) => labelProfessor(teacherId, true)).join(' · '),
    removeIds: item.absenceIds || [item.id],
    locked,
    taskLabel,
    // Grup a dalt i, en una sola línia, matèria i aula (l'aula ben visible: és on s'ha d'anar).
    subject: guardia ? '' : subject,
    room,
    print: guardia ? { plain: taskLabel } : { group, subject, room },
    assignment,
    hasReleasedCandidates: candidates.some((candidate) => !candidate.unavailable && candidate.alliberaments.length),
    onlyUnavailable: hasCandidates && !candidates.some((candidate) => !candidate.unavailable),
    convivencia: Boolean(assignat && isConvivenciaProfessor(item.dia, item.hora, assignat)),
    printAssignment: assignat
      ? `${labelProfessor(assignat, true)}${coTeacher ? ' · Queden amb el seu grup' : ''}`
      : returnsToGroup ? 'Torna al seu grup' : '',
    notDone: assignat && !isPati && !coTeacher ? { checked: cancelled } : null,
  };
}
