// Models que pinten els components de Vue (full de gestió, panell esquerre, convivència).
import * as parser from '../horariXmlParser.js';
import { markRaw } from 'vue';
import { groupDaySpan, mergeSharedClassroomAbsences } from '../../../src/modules/guardies/domain/day.js';
import { nonTeachingReason, patioAssignmentsForDate } from '../../../src/modules/guardies/domain/patio.js';
import {
  absencesLabel,
  coverStateClass,
  NEEDS_COVER_STATUSES,
  substitutionsLabel,
} from '../../../src/modules/guardies/domain/public-sheet.js';
import {
  coverageRowModel,
  coverageStatus,
  groupBySession,
  outingWindow,
  releasedItemsForDay,
  selectedAbsenceItems,
} from './coverage.js';
import { serializableDay } from './day.js';
import {
  compareScheduleHours,
  diaXmlSeleccionat,
  formatBlocCurt,
  formatMateria,
  horaLabel,
  isExcludedTeacher,
  labelProfessor,
  plural,
  professorInfo,
  professorShort,
  scheduleHourText,
  tipusItem,
} from './labels.js';
import { grupsOrdenatsAmbLabel, refreshOutingPanel, renderGroupPicker } from './outings.js';
import { runtime, state } from './runtime.js';
import {
  allProfessorWeekItems,
  convivenciaKey,
  convivenciaProfessors,
  currentProfessorDayItems,
  guardiaProfessorsForSlot,
  hasGuardiaCandidates,
  hoursForSelectedDay,
  isAbsenceSelectable,
  isProfessorAbsentAtHour,
} from './schedule.js';

export function showError(message) {
  state.errorMessage = message || '';
}

// Els comptadors de la configuració els llegeix GuardiesWorkspace de l'estat.
export function renderInitialData() {
  if (!state.resum) return;
  renderProfessorSelect();
}

// Professorat del cercador (GuardiesProfessorPanel) i professor triat.
export function renderProfessorSelect() {
  if (!state.sessions.length) {
    state.professorOptions = [];
    return;
  }
  const professors = professorsOrdenatsAmbLabel();
  state.professorOptions = professors;
  if (!state.professor || !professors.some((prof) => prof.placa === state.professor)) {
    state.professor = '';
  }
}

export function professorsOrdenatsAmbLabel(sessions = state.sessions) {
  return parser.professorsOrdenats(sessions)
    .map((professor) => ({
      ...professor,
      short: professorShort(professor.placa),
      name: professorInfo(professor.placa).name,
      hasShort: Boolean(professorInfo(professor.placa).short),
      label: labelProfessor(professor.placa),
    }))
    .sort((a, b) => {
      if (a.hasShort !== b.hasShort) return a.hasShort ? -1 : 1;
      return (a.short || a.placa).localeCompare(b.short || b.placa, 'ca', { numeric: true });
    });
}

export function renderConvivenciaAdmin() {
  const hores = (state.resum?.hores || []).slice()
    .sort((a, b) => a.localeCompare(b, 'ca', { numeric: true }));
  if (!state.sessions.length || !hores.length) {
    state.convivenciaGrid = markRaw({ message: 'Completa els tres fitxers per configurar la setmana.', days: [] });
    return;
  }
  const dies = ['1', '2', '3', '4', '5'];
  state.convivenciaGrid = markRaw({
    message: '',
    days: dies.map((dia) => ({
      dia,
      label: parser.diaLabel(dia),
      slots: hores.map((hora, index) => {
        const key = convivenciaKey(dia, hora);
        const selected = convivenciaProfessors(dia, hora)[0] || '';
        const candidates = guardiaProfessorsForSlot(dia, hora);
        const selectedIsCandidate = candidates.some((candidate) => candidate.placa === selected);
        return {
          key,
          index: index + 1,
          hora,
          covered: Boolean(selected),
          withoutGuards: !candidates.length,
          ariaLabel: `Convivència ${parser.diaLabel(dia)} ${hora}`,
          options: [
            { value: '', label: candidates.length ? 'Sense cobertura' : 'Cap professor de guàrdia', selected: !selected },
            ...(selected && !selectedIsCandidate
              ? [{ value: selected, label: `Assignació anterior · ${labelProfessor(selected)}`, selected: true }]
              : []),
            ...candidates.map((candidate) => ({
              value: candidate.placa,
              label: `${candidate.convivencia ? 'GC · ' : ''}${candidate.label}`,
              selected: candidate.placa === selected,
            })),
          ],
        };
      }),
    })),
  });
}

export function render() {
  if (state.contextReady && !state.canWrite) {
    runtime.lastCoverageView = null;
    // La vista del professorat la pinten GuardiesPublicSheet i GuardiesTopLine.
    return;
  }
  const ready = state.contextReady
    && state.persistenceStatus !== 'loading'
    && state.dayPersistenceStatus !== 'loading'
    && state.dayLoaded;
  const hasSchedule = Boolean(state.sessions.length);
  const hasVisibleDay = (state.isAdmin && !state.teacherView)
    || ['published', 'closed'].includes(state.dayStatus);
  // Què es veu (full o estat buit) ho decideix GuardiesWorkspace amb les mateixes dades.
  const teDades = ready && hasSchedule && hasVisibleDay;
  if (!ready) return;

  renderConvivenciaAdmin();
  if (!teDades) return;

  renderInitialData();
  renderGroupPicker();
  renderSchedule();
  renderCoverage();
  renderReleasedList();
}

// A la gestió, la línia fixa (GuardiesTopLine) mostra l'avís tal com el veurà el
// professorat i les sortides del dia.
export function refreshAdminTopLine() {
  const outings = outingGroups();
  if (JSON.stringify(outings) !== JSON.stringify(state.adminOutings)) state.adminOutings = outings;
}

export function outingGroups() {
  const labels = new Map(grupsOrdenatsAmbLabel().map((group) => [String(group.codi), group.label]));
  const day = diaXmlSeleccionat();
  return Array.from(state.grupsFora)
    .map((groupId) => ({
      id: String(groupId),
      label: labels.get(String(groupId)) || String(groupId),
      partial: state.partialGroups.has(groupId),
      // L'horari triat per a la sortida o, si no n'hi ha, el del grup aquell dia.
      ...(outingWindow(groupId) || groupDaySpan(state.sessions, groupId, day) || {}),
    }))
    .sort((a, b) => a.label.localeCompare(b.label, 'ca', { numeric: true }));
}



export function renderSchedule() {
  const dia = diaXmlSeleccionat();
  const locked = state.dayStatus === 'closed';
  if (!state.professor) {
    state.professorSchedule = markRaw({
      title: 'Sessions del professor', addAllDisabled: true, clearDisabled: true,
      empty: 'Cerca i selecciona el professor que falta.', dayJumps: null, items: [],
    });
    return;
  }
  const items = currentProfessorDayItems();
  const selectableItems = items.filter(isAbsenceSelectable);
  const model = {
    title: `${labelProfessor(state.professor)} · ${parser.diaLabel(dia)}`,
    addAllDisabled: locked || !selectableItems.length,
    clearDisabled: locked || !selectableItems.some((item) => state.absencies.has(item.id)),
    empty: '',
    dayJumps: null,
    items: [],
  };
  if (!items.length) {
    Object.assign(model, emptyScheduleModel(dia));
  } else {
    model.items = items.map((item) => {
      const selectable = isAbsenceSelectable(item);
      const pati = item.hora === 'PATI';
      return {
        id: item.id,
        checked: state.absencies.has(item.id),
        disabled: !selectable || locked,
        muted: !selectable,
        time: scheduleHourText(item.hora),
        title: pati ? 'Guàrdia de pati' : formatMateria(item),
        block: pati ? '' : formatBlocCurt(item),
        type: tipusItem(item),
      };
    });
  }
  state.professorSchedule = markRaw(model);
}

// Sense sessions aquell dia: quins dies en té, per saltar-hi.
export function emptyScheduleModel(dia) {
  const weekItems = allProfessorWeekItems();
  if (!weekItems.length) return { empty: 'Aquest professor no té sessions al GPU001 carregat.' };
  const byDay = new Map();
  weekItems.forEach((item) => {
    if (!byDay.has(item.dia)) byDay.set(item.dia, []);
    byDay.get(item.dia).push(item);
  });
  return {
    empty: `Aquest professor no té sessions a ${parser.diaLabel(dia)}.`,
    dayJumps: Array.from(byDay.entries())
      .sort(([diaA], [diaB]) => Number(diaA) - Number(diaB))
      .map(([itemDia, dayItems]) => {
        const hores = Array.from(new Set(dayItems.map((item) => item.hora).filter(Boolean)))
          .sort(compareScheduleHours)
          .map(scheduleHourText);
        return { dia: itemDia, label: `${parser.diaLabel(itemDia)} · ${hores.join(', ') || 'sense hora'}` };
      }),
  };
}

// Full de gestió: el model que pinta GuardiesCoverageSheet. Es recalcula amb els
// mateixos criteris que abans el HTML, i només quan canvien les dades.
export function renderCoverage() {
  if (state.canWrite) refreshAdminTopLine();
  // A metadata refresh or an unrelated UI action must not recalculate every
  // candidate list. Small mutable inputs are compared by value; parsed
  // schedule inputs are replaced/reindexed together at configuration loads.
  const view = {
    index: runtime.scheduleIndex, reference: state.referencia, teachers: state.professoratUntis, summary: state.resum,
    signature: JSON.stringify({
      course: state.courseId, date: state.date, day: serializableDay(), status: state.dayStatus,
      canWrite: state.canWrite, teacherView: state.teacherView,
      codes: Array.from(state.guardiaCodes), exclusions: Array.from(state.excludedTeacherIds),
      counts: Array.from(state.guardCounts),
      convivencia: Array.from(state.convivencia, ([slot, teachers]) => [slot, Array.from(teachers)]),
      patio: state.patiConfig, presets: state.observationPresets,
      directory: state.teacherDirectory.map(({ id, codiUntis, name }) => [id, codiUntis, name]),
    }),
  };
  if (runtime.lastCoverageView && Object.keys(view).every((key) => view[key] === runtime.lastCoverageView[key])) return;
  runtime.coverageDerived = { releasedBySlot: new Map(), convivenciaBySlot: new Map() };
  const coverageItems = mergeSharedClassroomAbsences({ sessions: state.sessions, absences: selectedAbsenceItems() });

  const selectedByHour = new Map(groupBySession(coverageItems).map((group) => [group.hora, group.items]));
  const summary = { open: 0, covered: 0, outings: state.grupsFora.size };
  coverageItems.forEach((item) => {
    if (item.hora === 'PATI') return;
    const status = coverageStatus(item);
    if (status === 'open') summary.open += 1;
    else if (status === 'covered' || status === 'coteacher' || status === 'returns') summary.covered += 1;
  });
  if (summary.open !== state.coverageSummary.open || summary.covered !== state.coverageSummary.covered
    || summary.outings !== state.coverageSummary.outings) {
    state.coverageSummary = summary;
  }

  const dayHours = hoursForSelectedDay();
  const teachingHours = dayHours.filter((hora) => hora !== 'PATI');
  const seventhHour = teachingHours.length >= 7 ? teachingHours[6] : '';
  state.coverageSheet = markRaw({
    scope: `admin:${state.courseId}:${state.date}`,
    // Sense activitat de guàrdia marcada no hi ha candidats per a cap absència.
    warning: !hasGuardiaCandidates(),
    hours: dayHours.map((hora) => {
      const patio = hora === 'PATI';
      const items = selectedByHour.get(hora) || [];
      const visibleItems = patio ? [] : items;
      const statuses = visibleItems.map(coverageStatus);
      const open = statuses.filter((status) => status === 'open').length;
      const substitutions = statuses.filter((status) => NEEDS_COVER_STATUSES.includes(status)).length;
      const progress = !visibleItems.length ? (patio ? '' : 'is-empty') : open ? 'has-open' : 'is-covered';
      return {
        key: hora,
        label: horaLabel(hora),
        patio,
        seventh: hora === seventhHour,
        classes: [patio && 'pati-session', hora === seventhHour && 'seventh-session', progress, !patio && coverStateClass(substitutions)].filter(Boolean),
        open,
        absences: absencesLabel(items.length),
        substitutions: !patio && items.length ? substitutionsLabel(substitutions) : '',
        rows: visibleItems.map(coverageRowModel),
        pati: patio ? patiModel() : null,
      };
    }),
  });
  runtime.coverageDerived = null;
  runtime.lastCoverageView = view;
}


// Zones de pati del dia per al full de gestió.
export function patiModel() {
  if (!state.patiConfig) return { kind: 'empty', message: 'Encara no hi ha una rotació configurada.' };
  const reason = nonTeachingReason(state.date, state.patiConfig);
  if (reason) return { kind: 'holiday', message: reason.label };
  const assignments = patioAssignmentsForDate(state.date, state.patiConfig)
    .filter((assignment) => !isExcludedTeacher(assignment.teacherId));
  if (!assignments.length) return { kind: 'empty', message: 'Sense professorat de GP configurat per a aquest dia.' };
  const day = diaXmlSeleccionat();
  return {
    kind: 'zones',
    zoneOptions: state.patiConfig.zones.map((zone) => ({ id: zone.id, name: zone.name })),
    zones: assignments.map((assignment) => {
      const absent = isProfessorAbsentAtHour(day, 'PATI', assignment.teacherId);
      const label = labelProfessor(assignment.teacherId);
      return {
        teacherId: assignment.teacherId,
        baseZoneId: assignment.baseZoneId,
        baseZoneName: assignment.baseZoneName,
        zoneName: assignment.zoneName,
        overridden: Boolean(assignment.overridden),
        // La zona triada a mà; '' vol dir la de la rotació (la primera opció).
        selected: assignment.overridden ? assignment.zoneId : '',
        absent,
        label,
        printLabel: labelProfessor(assignment.teacherId, true),
        ariaLabel: `${assignment.zoneName}: ${label}${absent ? ', absent' : ''}`,
        selectLabel: `Zona de ${label} per al ${state.date}`,
      };
    }),
  };
}

export function renderReleasedList() {
  refreshOutingPanel();
}

export function releasedListModel() {
  const released = releasedItemsForDay();
  const available = (items) => items.filter((item) => !isProfessorAbsentAtHour(item.dia, item.hora, item.placa));
  const professors = new Set(available(released).map((item) => item.placa));
  const model = { count: plural(professors.size, 'professor', 'professors'), hours: null };
  if (!state.grupsFora.size) return model;
  const releasedByHour = new Map(groupBySession(released).map((group) => [group.hora, group.items]));
  model.hours = hoursForSelectedDay().map((hora) => {
    const items = releasedByHour.get(hora) || [];
    return {
      key: hora,
      label: horaLabel(hora),
      summary: items.length ? plural(new Set(available(items).map((item) => item.placa)).size, 'professor', 'professors') : 'Sense alliberats',
      items: items.map((item) => ({
        label: labelProfessor(item.placa),
        detail: `${formatMateria(item)} · ${formatBlocCurt(item)}`,
        absent: isProfessorAbsentAtHour(item.dia, item.hora, item.placa),
      })),
    };
  });
  return model;
}
