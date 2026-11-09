export function xmlDayForDate(value) {
  if (!value) return '';
  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) return '';
  const day = date.getDay();
  return day === 0 ? '7' : String(day);
}
export function localDateString(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function dateForXmlDayInSameWeek(baseValue, xmlDay) {
  const base = new Date(`${baseValue || localDateString(new Date())}T12:00:00`);
  const target = xmlDay === '7' ? 0 : Number(xmlDay);
  if (Number.isNaN(base.getTime()) || !Number.isInteger(target) || target < 0 || target > 6) return '';
  base.setDate(base.getDate() + target - base.getDay());
  return localDateString(base);
}

export function selectedAbsencesForDate(absences, date) {
  const day = xmlDayForDate(date);
  return Array.from(absences?.values?.() || []).filter((item) => item.dia === day);
}

export function isTeacherAbsentAtSlot(absences, day, hour, teacherId) {
  return Array.from(absences?.values?.() || [])
    .some((item) => item.dia === day && item.hora === hour && item.placa === teacherId);
}

function singleValue(values) {
  const unique = Array.from(new Set(values.filter(Boolean)));
  return unique.length === 1 ? unique[0] : '';
}

function normalisedValue(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase();
}

function sameGroup(left, right) {
  const leftValues = [left.grup, left.grupVisible].map(normalisedValue).filter(Boolean);
  const rightValues = [right.grup, right.grupVisible].map(normalisedValue).filter(Boolean);
  return leftValues.some((value) => rightValues.includes(value));
}

function sessionLabel(session, fields) {
  return fields
    .map((field) => normalisedValue(session?.[field]))
    .find(Boolean) || '';
}

function isBatGroup(value) {
  const normalised = normalisedValue(value);
  return /^(?:[12])?BAT(?:[A-Z0-9]*)$/.test(normalised);
}

function isBatAbsence(absence) {
  return [
    absence?.grup,
    absence?.grupVisible,
    ...(Array.isArray(absence?.grups) ? absence.grups : []),
    ...(Array.isArray(absence?.grupsVisibles) ? absence.grupsVisibles : []),
  ].some(isBatGroup);
}

function isSplitOptativeContext(sessions, groupId) {
  const groupSessions = sessions.filter((session) => (
    session.teClasse
    && sameGroup(session, { grup: groupId })
  ));
  if (groupSessions.length < 2) return false;

  const subjects = new Set(groupSessions
    .map((session) => sessionLabel(session, ['materia', 'materiaCurta', 'materiaNom']))
    .filter(Boolean));
  const classrooms = new Set(groupSessions
    .map((session) => sessionLabel(session, ['aula', 'aulaNom']))
    .filter(Boolean));
  return subjects.size >= 2 && classrooms.size >= 2;
}

function sharedClassroomContext(sessions, absence) {
  if (!absence?.placa || !absence?.dia || !absence?.hora) return null;
  if (isBatAbsence(absence)) return null;
  const targetSessions = sessions.filter((session) => (
    session.teClasse
    && session.placa === absence.placa
    && session.dia === absence.dia
    && session.hora === absence.hora
  ));
  const groupId = singleValue(targetSessions.map((session) => session.grup));
  if (!groupId) return null;
  const slotSessions = sessions.filter((session) => (
    session.teClasse && session.dia === absence.dia && session.hora === absence.hora
  ));
  // En un grup desdoblat (matèries i aules diferents a la franja) només
  // comparteixen classe els qui hi fan la mateixa matèria: un desdoblament
  // flexible o una optativa del mateix grup no és el company d'aula.
  const splitGroup = isSplitOptativeContext(slotSessions, groupId);
  const subject = splitGroup
    ? singleValue(targetSessions.map((session) => sessionLabel(session, ['materia', 'materiaCurta', 'materiaNom'])))
    : '';
  if (splitGroup && !subject) return null;

  const teachersAtSlot = new Map();
  slotSessions.forEach((session) => {
    if (!teachersAtSlot.has(session.placa)) teachersAtSlot.set(session.placa, []);
    teachersAtSlot.get(session.placa).push(session);
  });

  const targetClassroom = { grup: groupId };
  const teacherIds = Array.from(teachersAtSlot.entries())
    .filter(([, teacherSessions]) => teacherSessions.some((session) => (
      sameGroup(session, targetClassroom)
      && (!subject || sessionLabel(session, ['materia', 'materiaCurta', 'materiaNom']) === subject)
    )))
    .map(([teacherId]) => teacherId)
    .sort((a, b) => String(a).localeCompare(String(b), 'ca', { numeric: true }));
  if (teacherIds.length < 2 || !teacherIds.includes(absence.placa)) return null;
  return {
    key: [absence.dia, absence.hora, groupId, subject].filter(Boolean).join('|'),
    teacherIds,
  };
}

export function classroomPartnerForAbsence({ sessions = [], absence, absences } = {}) {
  const context = sharedClassroomContext(sessions, absence);
  if (!context) return '';
  const presentTeachers = context.teacherIds.filter((teacherId) => (
    !isTeacherAbsentAtSlot(absences, absence.dia, absence.hora, teacherId)
  ));
  return presentTeachers.find((teacherId) => teacherId !== absence.placa) || '';
}

function subjectArea(session) {
  return normalisedValue(String(session?.materiaCurta || session?.materia || '').split('-')[0]);
}

// Un desdoblament flexible (p. ex. MAT-EF-1E) agafa alumnat de diversos grups
// mentre cada grup fa la mateixa àrea a la seva aula. Si falta qui el fa,
// l'alumnat torna al seu grup i no cal guàrdia.
export function studentsReturnToOwnGroup({ sessions = [], absence, absences } = {}) {
  if (!absence?.placa || !absence?.dia || !absence?.hora || isBatAbsence(absence)) return false;
  const slotSessions = sessions.filter((session) => (
    session.teClasse && session.dia === absence.dia && session.hora === absence.hora
  ));
  const targetSessions = slotSessions.filter((session) => session.placa === absence.placa);
  const area = singleValue(targetSessions.map(subjectArea));
  const groupIds = Array.from(new Set(targetSessions.map((session) => session.grup).filter(Boolean)));
  if (!area || groupIds.length < 2) return false;
  if (targetSessions.some((session) => isBatGroup(session.grup) || isBatGroup(session.grupVisible))) return false;

  const subjectOf = (session) => sessionLabel(session, ['materia', 'materiaCurta', 'materiaNom']);
  // La classe que acull l'alumnat és només d'aquell grup: un altre
  // desdoblament de la mateixa àrea (EDM-ACE1/ACE2...) no és el seu grup.
  const ownGroupClass = (session, group) => slotSessions.every((other) => (
    other.placa !== session.placa || subjectOf(other) !== subjectOf(session) || sameGroup(other, group)
  ));
  return groupIds.every((groupId) => slotSessions.some((session) => (
    session.placa !== absence.placa
    && sameGroup(session, { grup: groupId })
    && subjectArea(session) === area
    && ownGroupClass(session, { grup: groupId })
    && !isTeacherAbsentAtSlot(absences, absence.dia, absence.hora, session.placa)
  )));
}

function mergedValues(items, field) {
  return Array.from(new Set(items.flatMap((item) => (
    Array.isArray(item[field]) ? item[field] : [item[field]]
  )).filter(Boolean)));
}

export function mergeSharedClassroomAbsences({ sessions = [], absences = [] } = {}) {
  const items = Array.from(absences?.values?.() || absences || []);
  const contexts = new Map(items.map((item) => [item.id, sharedClassroomContext(sessions, item)]));
  const emitted = new Set();
  const result = [];

  items.forEach((item) => {
    const context = contexts.get(item.id);
    if (!context || emitted.has(context.key)) {
      if (!context) result.push(item);
      return;
    }
    const members = items.filter((candidate) => contexts.get(candidate.id)?.key === context.key);
    const absentTeacherIds = Array.from(new Set(members.map((member) => member.placa))).sort((a, b) => (
      String(a).localeCompare(String(b), 'ca', { numeric: true })
    ));
    if (
      absentTeacherIds.length < 2
      || !absentTeacherIds.every((teacherId) => context.teacherIds.includes(teacherId))
      || context.teacherIds.some((teacherId) => !absentTeacherIds.includes(teacherId))
    ) {
      result.push(item);
      return;
    }

    emitted.add(context.key);
    const orderedMembers = [...members].sort((a, b) => String(a.id).localeCompare(String(b.id), 'ca', { numeric: true }));
    const primary = orderedMembers[0];
    result.push({
      ...primary,
      absenceIds: orderedMembers.map((member) => member.id),
      absentTeacherIds,
      sessions: orderedMembers.flatMap((member) => member.sessions || []),
      cursos: mergedValues(orderedMembers, 'cursos'),
      cursosVisibles: mergedValues(orderedMembers, 'cursosVisibles'),
      grups: mergedValues(orderedMembers, 'grups'),
      grupsVisibles: mergedValues(orderedMembers, 'grupsVisibles'),
      materiaCurta: mergedValues(orderedMembers, 'materiaCurta').join(' + '),
      materiaNom: mergedValues(orderedMembers, 'materiaNom').join(' + '),
      aulaNom: mergedValues(orderedMembers, 'aulaNom').join(' + '),
    });
  });

  return result;
}

const STANDARD_TEACHING_STARTS = [480, 535, 590, 675, 730, 785, 840];

export function minutesFromHour(value) {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function hourFromMinutes(value, padded) {
  const hours = String(Math.floor(value / 60));
  const minutes = String(value % 60).padStart(2, '0');
  return `${padded ? hours.padStart(2, '0') : hours}:${minutes}`;
}

const SESSION_MINUTES = 55;

// Horari d'un grup en un dia: de l'inici de la primera classe al final de l'última.
export function groupDaySpan(sessions, groupId, day) {
  const starts = (sessions || [])
    .filter((session) => session.dia === day && session.teClasse && session.grup === groupId)
    .map((session) => minutesFromHour(session.hora))
    .filter((minutes) => minutes !== null);
  if (!starts.length) return null;
  const text = (minutes) => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
  return { from: text(Math.min(...starts)), to: text(Math.max(...starts) + SESSION_MINUTES) };
}

export function completeGuardDutyHours(values = []) {
  const source = Array.from(new Set(values.filter((value) => value && value !== 'PATI')));
  const byMinutes = new Map();
  source.forEach((value) => {
    const minutes = minutesFromHour(value);
    if (minutes !== null && !byMinutes.has(minutes)) byMinutes.set(minutes, value);
  });
  const standardMatches = STANDARD_TEACHING_STARTS.filter((minutes) => byMinutes.has(minutes)).length;
  const padded = source.some((value) => /^0\d:\d{2}$/.test(String(value)));
  const teachingHours = standardMatches >= 4
    ? STANDARD_TEACHING_STARTS.map((minutes) => byMinutes.get(minutes) || hourFromMinutes(minutes, padded))
    : source.sort((a, b) => {
      const minutesA = minutesFromHour(a);
      const minutesB = minutesFromHour(b);
      if (minutesA !== null && minutesB !== null) return minutesA - minutesB;
      if (minutesA !== null) return -1;
      if (minutesB !== null) return 1;
      return String(a).localeCompare(String(b), 'ca', { numeric: true });
    });

  teachingHours.splice(Math.min(3, teachingHours.length), 0, 'PATI');
  return teachingHours;
}

function sorted(values) {
  return Array.from(values).sort((a, b) => a.localeCompare(b, 'ca', { numeric: true }));
}

export function groupTeachingBlocks(sessions) {
  const blocks = new Map();
  sessions.forEach((session) => {
    const key = [session.placa, session.dia, session.hora].join('|');
    if (!blocks.has(key)) {
      blocks.set(key, {
        id: `released|${key}`,
        placa: session.placa,
        dia: session.dia,
        diaLabel: session.diaLabel,
        hora: session.hora,
        materias: new Set(),
        materiasLabels: new Set(),
        aules: new Set(),
        aulesLabels: new Set(),
        cursos: new Set(),
        cursosVisibles: new Set(),
        grups: new Set(),
        grupsVisibles: new Set(),
        sessions: [],
      });
    }
    const block = blocks.get(key);
    if (session.materia) block.materias.add(session.materia);
    if (session.materiaCurta || session.materiaNom) block.materiasLabels.add(session.materiaCurta || session.materiaNom);
    if (session.aula) block.aules.add(session.aula);
    if (session.aulaNom) block.aulesLabels.add(session.aulaNom);
    if (session.curs) block.cursos.add(session.curs);
    if (session.cursVisible) block.cursosVisibles.add(session.cursVisible);
    if (session.grup) block.grups.add(session.grup);
    if (session.grupVisible) block.grupsVisibles.add(session.grupVisible);
    block.sessions.push(session);
  });

  return Array.from(blocks.values()).map((block) => ({
    ...block,
    materia: sorted(block.materias).join('|'),
    materiaCurta: sorted(block.materiasLabels).join(' + '),
    materiaNom: '',
    aula: sorted(block.aules).join('|'),
    aulaNom: sorted(block.aulesLabels).join(' + '),
    cursos: sorted(block.cursos),
    cursosVisibles: sorted(block.cursosVisibles),
    grups: sorted(block.grups),
    grupsVisibles: sorted(block.grupsVisibles),
  }));
}

// Horari d'una sortida ({ from, to }, «9:50»–«14:00»): hi entra cada sessió que hi comença.
// Sense horari, el grup és fora tot el dia. El pati compta com a les 10:45.
export function hourInOutingWindow(hour, window) {
  if (!window?.from || !window?.to) return true;
  const minutes = minutesFromHour(hour === 'PATI' ? '10:45' : hour);
  const from = minutesFromHour(window.from);
  const to = minutesFromHour(window.to);
  if (minutes === null || from === null || to === null) return true;
  return minutes >= from && minutes < to;
}

export function releasedTeachingBlocks({ sessions, date, groupsOut, enabledTeachersByGroup, windows = new Map() }) {
  const day = xmlDayForDate(date);
  if (!groupsOut?.size || !day) return [];
  return groupTeachingBlocks(sessions.filter((session) => session.dia === day && session.teClasse))
    .filter((block) => block.grups.length && block.grups.every((groupId) => (
      groupsOut.has(groupId)
      && hourInOutingWindow(block.hora, windows.get(groupId))
      && enabledTeachersByGroup.get(groupId)?.has(`${block.hora}|${block.placa}`)
    )));
}
