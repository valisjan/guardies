// Còpia d'absències i de sortides a un interval de dies.
import * as parser from '../horariXmlParser.js';
import { xmlDayForDate } from '../../../src/modules/guardies/domain/day.js';
import { friendlyError } from '../../../src/utils/friendlyError.js';
import { applyPlanToOtherDays, hydrateGuardiesDay, otherDaysIssues, persistDayNow } from './day.js';
import { datesBetween, diaXmlSeleccionat } from './labels.js';
import { defaultReleasedGroupKeys } from './outings.js';
import { state } from './runtime.js';
import { currentProfessorDayItems, isAbsenceSelectable, isMeaningfulSession } from './schedule.js';
import { render, showError } from './views.js';

export async function applyAbsenceRange({ from, to } = {}, onResult = () => {}) {
  const reportResult = (ok, message, count = 0) => onResult({ ok, message, count });
  if (!state.canWrite || !state.professor || state.dayStatus === 'closed') {
    reportResult(false, 'Selecciona primer el professor absent.');
    return;
  }
  const currentItems = currentProfessorDayItems().filter(isAbsenceSelectable);
  const selectedItems = currentItems.filter((item) => state.absencies.has(item.id));
  const selectedHours = new Set(selectedItems.map((item) => item.hora));
  if (!selectedItems.length) {
    const message = 'Marca primer les sessions de l’absència que vols replicar.';
    showError(message);
    reportResult(false, message);
    return;
  }
  const dates = datesBetween(from, to);
  if (!dates.length) {
    const message = 'L’interval no conté cap dia lectiu vàlid.';
    showError(message);
    reportResult(false, message);
    return;
  }
  const wholeDay = currentItems.length > 0 && selectedItems.length === currentItems.length;
  const plans = dates.map((date) => {
    const day = xmlDayForDate(date);
    const dayItems = parser.agruparSessionsCobertura(
      state.sessions.filter((session) => session.placa === state.professor && session.dia === day && isMeaningfulSession(session)),
    ).filter(isAbsenceSelectable);
    const ids = (wholeDay ? dayItems : dayItems.filter((item) => selectedHours.has(item.hora))).map((item) => item.id);
    return { date, ids };
  });
  try {
    state.dayPersistenceStatus = 'saving';
    await persistDayNow();
    const results = await applyPlanToOtherDays(plans
      .filter(({ date }) => date !== state.date)
      .map(({ date, ids }) => ({ date, patch: { absenceIds: ids } })));
    await hydrateGuardiesDay(state.date);
    const issues = otherDaysIssues(results);
    const failedDates = new Set(issues.failed.map((result) => result.date));
    const applied = plans.filter((plan) => !failedDates.has(plan.date));
    state.dayPersistenceStatus = issues.failed.length ? 'error' : 'ready';
    const sessions = applied.reduce((total, plan) => total + plan.ids.length, 0);
    const days = `${applied.length} ${applied.length === 1 ? 'dia lectiu' : 'dies lectius'}`;
    const message = [
      wholeDay
        ? `Totes les hores aplicades a ${days} · ${sessions} ${sessions === 1 ? 'sessió' : 'sessions'}.`
        : `Sessions marcades aplicades a ${days} · ${sessions} ${sessions === 1 ? 'sessió' : 'sessions'}.`,
      issues.text,
    ].filter(Boolean).join(' ');
    showError(issues.failed.length ? message : '');
    reportResult(!issues.failed.length, message, sessions);
    render();
  } catch (error) {
    state.dayPersistenceStatus = 'error';
    const message = `No s'ha pogut aplicar l'interval. ${friendlyError(error)}`;
    showError(message);
    reportResult(false, message);
  }
}

export async function applyOutingRange({ from, to } = {}, onResult = () => {}) {
  const reportResult = (ok, message, count = 0) => onResult({ ok, message, count });
  if (!state.canWrite || !state.grupsFora.size || state.dayStatus === 'closed') {
    reportResult(false, 'Selecciona almenys un grup abans de copiar la sortida.');
    return;
  }
  const dates = datesBetween(from, to).filter((date) => date !== state.date);
  if (!dates.length) {
    const message = 'Tria un interval que inclogui almenys un altre dia lectiu.';
    showError(message);
    reportResult(false, message);
    return;
  }
  const groupTeachers = {};
  state.grupProfessorsFora.forEach((teachers, groupId) => {
    groupTeachers[groupId] = Array.from(teachers);
  });
  // El professorat que queda lliure depèn de l'horari de cada dia: el mateix dia de la
  // setmana conserva el que s'ha triat aquí; els altres dies, el que toca segons el seu horari.
  const releasedFor = (date) => {
    const sameWeekday = xmlDayForDate(date) === diaXmlSeleccionat();
    return Object.fromEntries(Array.from(state.grupsFora).map((groupId) => [
      groupId,
      Array.from(sameWeekday
        ? state.grupProfessorsAlliberats.get(groupId) || defaultReleasedGroupKeys(groupId)
        : defaultReleasedGroupKeys(groupId, xmlDayForDate(date))),
    ]));
  };
  const patchFor = (date) => ({
    groupsOut: Array.from(state.grupsFora),
    groupTeachers,
    groupReleasedTeachers: releasedFor(date),
    partialGroups: Array.from(state.partialGroups),
    completeGroups: Array.from(state.grupsFora).filter((groupId) => !state.partialGroups.has(groupId)),
    groupHours: Object.fromEntries(Array.from(state.grupHores).filter(([groupId]) => state.grupsFora.has(groupId))),
  });
  try {
    state.dayPersistenceStatus = 'saving';
    const results = await applyPlanToOtherDays(dates.map((date) => ({ date, patch: patchFor(date) })));
    await hydrateGuardiesDay(state.date);
    const issues = otherDaysIssues(results);
    const copied = results.length - issues.failed.length;
    state.dayPersistenceStatus = issues.failed.length ? 'error' : 'ready';
    const message = [
      `Sortida copiada a ${copied} ${copied === 1 ? 'dia lectiu' : 'dies lectius'}.`,
      issues.text,
    ].filter(Boolean).join(' ');
    showError(issues.failed.length ? message : '');
    reportResult(!issues.failed.length, message, copied);
    render();
  } catch (error) {
    state.dayPersistenceStatus = 'error';
    const message = `No s'ha pogut copiar la sortida. ${friendlyError(error)}`;
    showError(message);
    reportResult(false, message);
  }
}
