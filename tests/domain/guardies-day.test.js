import test from 'node:test';
import assert from 'node:assert/strict';
import {
  groupDaySpan,
  classroomPartnerForAbsence,
  completeGuardDutyHours,
  dateForXmlDayInSameWeek,
  groupTeachingBlocks,
  isTeacherAbsentAtSlot,
  mergeSharedClassroomAbsences,
  releasedTeachingBlocks,
  selectedAbsencesForDate,
  studentsReturnToOwnGroup,
  xmlDayForDate,
} from '../../src/modules/guardies/domain/day.js';

test('completa les set sessions i insereix el pati després de tercera', () => {
  assert.deepEqual(
    completeGuardDutyHours(['8:00', '8:55', '9:50', '11:15', '12:10', '13:05']),
    ['8:00', '8:55', '9:50', 'PATI', '11:15', '12:10', '13:05', '14:00'],
  );
  assert.deepEqual(completeGuardDutyHours(['08:00', '09:00']), ['08:00', '09:00', 'PATI']);
});

test('converteix dates locals a dies XML sense desplaçaments UTC', () => {
  assert.equal(xmlDayForDate('2026-09-07'), '1');
  assert.equal(xmlDayForDate('2026-09-13'), '7');
  assert.equal(dateForXmlDayInSameWeek('2026-09-09', '1'), '2026-09-07');
});
test('selecciona absències exclusivament del dia actiu', () => {
  const absences = new Map([
    ['a', { dia: '1', hora: '08:00', placa: 'P1' }],
    ['b', { dia: '2', hora: '08:00', placa: 'P2' }],
  ]);
  assert.deepEqual(selectedAbsencesForDate(absences, '2026-09-07'), [absences.get('a')]);
  assert.equal(isTeacherAbsentAtSlot(absences, '1', '08:00', 'P1'), true);
  assert.equal(isTeacherAbsentAtSlot(absences, '1', '09:00', 'P1'), false);
});

test('agrupa un bloc compartit i exigeix que tots els grups siguin fora', () => {
  const base = { placa: 'P1', dia: '1', hora: '08:00', teClasse: true, materia: 'M', aula: 'A' };
  const sessions = [
    { ...base, grup: '1A', grupVisible: '1ESO-A' },
    { ...base, grup: '1B', grupVisible: '1ESO-B' },
  ];
  assert.equal(groupTeachingBlocks(sessions).length, 1);
  const selected = new Map([
    ['1A', new Set(['08:00|P1'])],
    ['1B', new Set(['08:00|P1'])],
  ]);
  assert.equal(releasedTeachingBlocks({ sessions, date: '2026-09-07', groupsOut: new Set(['1A']), enabledTeachersByGroup: selected }).length, 0);
  assert.equal(releasedTeachingBlocks({ sessions, date: '2026-09-07', groupsOut: new Set(['1A', '1B']), enabledTeachersByGroup: selected }).length, 1);
});

test('un professor de grup flexible només queda lliure quan surten els dos grups', () => {
  const lesson = (placa, grup) => ({
    placa,
    grup,
    grupVisible: grup === '1A' ? '1ESO-A' : '1ESO-B',
    dia: '1',
    hora: '08:00',
    teClasse: true,
    materia: 'MAT',
    aula: 'A',
  });
  const sessions = [
    lesson('PEP', '1A'),
    lesson('JUAN', '1A'),
    lesson('ANITA', '1B'),
    lesson('JUANITA', '1B'),
    lesson('SUTANITA', '1A'),
    lesson('SUTANITA', '1B'),
  ];
  const selections = new Map([
    ['1A', new Set(['08:00|PEP', '08:00|JUAN', '08:00|SUTANITA'])],
    ['1B', new Set(['08:00|ANITA', '08:00|JUANITA', '08:00|SUTANITA'])],
  ]);

  const onlyA = releasedTeachingBlocks({
    sessions,
    date: '2026-09-07',
    groupsOut: new Set(['1A']),
    enabledTeachersByGroup: selections,
  }).map((block) => block.placa).sort();
  assert.deepEqual(onlyA, ['JUAN', 'PEP']);

  const bothGroups = releasedTeachingBlocks({
    sessions,
    date: '2026-09-07',
    groupsOut: new Set(['1A', '1B']),
    enabledTeachersByGroup: selections,
  }).map((block) => block.placa).sort();
  assert.deepEqual(bothGroups, ['ANITA', 'JUAN', 'JUANITA', 'PEP', 'SUTANITA']);
});

test('detecta el professor que queda dins la mateixa aula amb el mateix grup', () => {
  const sessions = [
    { placa: 'P1', dia: '1', hora: '8:00', grup: '1A', aula: 'A12', teClasse: true },
    { placa: 'P2', dia: '1', hora: '8:00', grup: '1A', aula: 'A12', teClasse: true },
  ];
  const absence = { id: 'P1|1|8:00', placa: 'P1', dia: '1', hora: '8:00' };
  const absences = new Map([[absence.id, absence]]);

  assert.equal(classroomPartnerForAbsence({ sessions, absence, absences }), 'P2');
});

test('detecta la codocència encara que el company tingui una altra sessió o una aula diferent a la franja', () => {
  const sessions = [
    { placa: 'P1', dia: '1', hora: '8:00', grup: '4ESO-B', aula: 'AULA 16', teClasse: true },
    { placa: 'P2', dia: '1', hora: '8:00', grup: '4ESO-B', aula: 'AULA 12', teClasse: true },
    { placa: 'P2', dia: '1', hora: '8:00', grup: '4ESO-A', aula: 'AULA 15', teClasse: true },
  ];
  const absence = { id: 'P1|1|8:00', placa: 'P1', dia: '1', hora: '8:00' };

  assert.equal(classroomPartnerForAbsence({
    sessions,
    absence,
    absences: new Map([[absence.id, absence]]),
  }), 'P2');
});

test('no preassigna optatives del mateix grup en aules i matèries diferents', () => {
  const sessions = [
    { placa: 'LLOR', dia: '1', hora: '8:00', grup: '2BATA', materia: 'QUI-A', aula: 'LAB1', teClasse: true },
    { placa: 'VALLS', dia: '1', hora: '8:00', grup: '2BATA', materia: 'TE2-A', aula: 'AULA 12', teClasse: true },
  ];
  const absence = { id: 'LLOR|1|8:00', placa: 'LLOR', dia: '1', hora: '8:00', grups: ['2BATA'] };

  assert.equal(classroomPartnerForAbsence({
    sessions,
    absence,
    absences: new Map([[absence.id, absence]]),
  }), '');
});

test('manté separades les absències de tres optatives del mateix grup', () => {
  const sessions = [
    { placa: 'LLOR', dia: '1', hora: '8:00', grup: '2BATA', materia: 'QUI-A', aula: 'LAB1', teClasse: true },
    { placa: 'VALLS', dia: '1', hora: '8:00', grup: '2BATA', materia: 'TE2-A', aula: 'AULA 12', teClasse: true },
    { placa: 'SERRA', dia: '1', hora: '8:00', grup: '2BATA', materia: 'BIO-A', aula: 'AULA 14', teClasse: true },
  ];
  const absences = sessions.map((session) => ({
    id: `${session.placa}|1|8:00`, placa: session.placa, dia: '1', hora: '8:00',
    grups: ['2BATA'], grupsVisibles: ['2BAT-A'], sessions: [session],
  }));

  assert.equal(mergeSharedClassroomAbsences({ sessions, absences }).length, 3);
});

// Estructura real de 1r d'ESO: dos docents per grup i un desdoblament flexible
// de la mateixa àrea que agafa alumnat de dos grups en una altra aula.
const flexibleMathSessions = [
  { placa: 'MARV', dia: '1', hora: '11:15', grup: '1ESO-E', materia: 'MAT-E-1E', aula: 'AUL05', teClasse: true },
  { placa: 'MAT4', dia: '1', hora: '11:15', grup: '1ESO-E', materia: 'MAT-E-1E', aula: 'AUL05', teClasse: true },
  { placa: 'MAT1', dia: '1', hora: '11:15', grup: '1ESO-F', materia: 'MAT-F-1E', aula: 'AUL06', teClasse: true },
  { placa: 'CAPO', dia: '1', hora: '11:15', grup: '1ESO-F', materia: 'MAT-F-1E', aula: 'AUL06', teClasse: true },
  { placa: 'MILL', dia: '1', hora: '11:15', grup: '1ESO-E', materia: 'MAT-EF-1E', aula: 'SALA-B', teClasse: true },
  { placa: 'MILL', dia: '1', hora: '11:15', grup: '1ESO-F', materia: 'MAT-EF-1E', aula: 'SALA-B', teClasse: true },
];

test('preassigna el company de la mateixa matèria encara que el grup tingui un desdoblament', () => {
  const partnerOf = (placa, absentIds = [placa]) => {
    const absences = new Map(absentIds.map((id) => [`${id}|1|11:15`, { id: `${id}|1|11:15`, placa: id, dia: '1', hora: '11:15' }]));
    return classroomPartnerForAbsence({ sessions: flexibleMathSessions, absence: absences.get(`${placa}|1|11:15`), absences });
  };

  assert.equal(partnerOf('MAT1'), 'CAPO');
  assert.equal(partnerOf('CAPO'), 'MAT1');
  assert.equal(partnerOf('MARV'), 'MAT4');
  // Qui fa el desdoblament no és company d'aula de ningú.
  assert.equal(partnerOf('MILL'), '');
  assert.equal(partnerOf('MAT1', ['MAT1', 'CAPO']), '');
});

test('agrupa els dos docents absents del grup desdoblat sense incloure-hi el desdoblament', () => {
  const absences = ['MAT1', 'CAPO'].map((placa) => ({
    id: `${placa}|1|11:15`, placa, dia: '1', hora: '11:15', grups: ['1ESO-F'], grupsVisibles: ['1ESO-F'],
  }));

  const result = mergeSharedClassroomAbsences({ sessions: flexibleMathSessions, absences });
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].absentTeacherIds, ['CAPO', 'MAT1']);
});

test('l\'alumnat del desdoblament torna al seu grup si hi queda professorat de la mateixa àrea', () => {
  const returns = (placa, absentIds = [placa], sessions = flexibleMathSessions) => {
    const absences = new Map(absentIds.map((id) => [`${id}|1|11:15`, { id: `${id}|1|11:15`, placa: id, dia: '1', hora: '11:15' }]));
    return studentsReturnToOwnGroup({ sessions, absence: absences.get(`${placa}|1|11:15`), absences });
  };

  assert.equal(returns('MILL'), true);
  assert.equal(returns('MILL', ['MILL', 'MAT1']), true);
  // Si a 1ESO-F no hi queda ningú de matemàtiques, cal guàrdia.
  assert.equal(returns('MILL', ['MILL', 'MAT1', 'CAPO']), false);
  // Una classe d'un sol grup no és cap desdoblament.
  assert.equal(returns('MAT1'), false);

  // Dos subgrups paral·lels d'una optativa no tenen cap grup on tornar.
  const parallelOptative = [
    { placa: 'BARB', dia: '1', hora: '11:15', grup: '1ESO-A', materia: 'EDM-AC1-1E', aula: 'TALLER', teClasse: true },
    { placa: 'BARB', dia: '1', hora: '11:15', grup: '1ESO-C', materia: 'EDM-AC1-1E', aula: 'TALLER', teClasse: true },
    { placa: 'VIDA', dia: '1', hora: '11:15', grup: '1ESO-A', materia: 'EDM-AC2-1E', aula: 'PLASTICA', teClasse: true },
    { placa: 'VIDA', dia: '1', hora: '11:15', grup: '1ESO-C', materia: 'EDM-AC2-1E', aula: 'PLASTICA', teClasse: true },
  ];
  assert.equal(returns('BARB', ['BARB'], parallelOptative), false);

  const batSessions = flexibleMathSessions.map((session) => ({ ...session, grup: session.grup.replace('1ESO-', '1BAT') }));
  assert.equal(returns('MILL', ['MILL'], batSessions), false);
});

test('no preassigna cap grup BAT encara que comparteixi aula', () => {
  const sessions = [
    { placa: 'P1', dia: '1', hora: '8:00', grup: '1BAT', materia: 'MAT', aula: 'AULA 1', teClasse: true },
    { placa: 'P2', dia: '1', hora: '8:00', grup: '1BAT', materia: 'MAT', aula: 'AULA 1', teClasse: true },
  ];
  const absence = { id: 'P1|1|8:00', placa: 'P1', dia: '1', hora: '8:00', grups: ['1BAT'] };

  assert.equal(classroomPartnerForAbsence({
    sessions,
    absence,
    absences: new Map([[absence.id, absence]]),
  }), '');
});

test('no considera docència compartida els blocs flexibles ni dues absències', () => {
  const flexibleSessions = [
    { placa: 'P1', dia: '1', hora: '8:00', grup: '1A', aula: 'A12', teClasse: true },
    { placa: 'P1', dia: '1', hora: '8:00', grup: '1B', aula: 'A12', teClasse: true },
    { placa: 'P2', dia: '1', hora: '8:00', grup: '1A', aula: 'A12', teClasse: true },
  ];
  const absence = { id: 'P1|1|8:00', placa: 'P1', dia: '1', hora: '8:00' };
  assert.equal(classroomPartnerForAbsence({
    sessions: flexibleSessions,
    absence,
    absences: new Map([[absence.id, absence]]),
  }), '');

  const sharedSessions = flexibleSessions.filter((session) => session.grup === '1A');
  const secondAbsence = { id: 'P2|1|8:00', placa: 'P2', dia: '1', hora: '8:00' };
  assert.equal(classroomPartnerForAbsence({
    sessions: sharedSessions,
    absence,
    absences: new Map([[absence.id, absence], [secondAbsence.id, secondAbsence]]),
  }), '');
});

test('agrupa en una sola cobertura els dos professors absents del mateix grup i aula', () => {
  const sessions = [
    { placa: 'P1', dia: '1', hora: '8:55', grup: '1A', aula: 'A12', teClasse: true },
    { placa: 'P2', dia: '1', hora: '8:55', grup: '1A', aula: 'A12', teClasse: true },
  ];
  const absences = [
    { id: 'P1|1|8:55', placa: 'P1', dia: '1', hora: '8:55', grups: ['1A'], grupsVisibles: ['1ESO-A'] },
    { id: 'P2|1|8:55', placa: 'P2', dia: '1', hora: '8:55', grups: ['1A'], grupsVisibles: ['1ESO-A'] },
  ];

  const result = mergeSharedClassroomAbsences({ sessions, absences });
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].absenceIds, ['P1|1|8:55', 'P2|1|8:55']);
  assert.deepEqual(result[0].absentTeacherIds, ['P1', 'P2']);
  assert.deepEqual(result[0].grupsVisibles, ['1ESO-A']);
});

test('groupDaySpan va de la primera classe del grup al final de l\'última', () => {
  const sessions = [
    { dia: '1', hora: '9:50', grup: '10', teClasse: true },
    { dia: '1', hora: '8:00', grup: '10', teClasse: true },
    { dia: '1', hora: '13:05', grup: '10', teClasse: true },
    { dia: '1', hora: '14:00', grup: '11', teClasse: true },
    { dia: '1', hora: '14:00', grup: '10', teClasse: false },
    { dia: '2', hora: '14:00', grup: '10', teClasse: true },
  ];
  assert.deepEqual(groupDaySpan(sessions, '10', '1'), { from: '8:00', to: '14:00' });
  assert.equal(groupDaySpan(sessions, '10', '3'), null);
});

test('hourInOutingWindow: una sortida de 9:50 a 14:00 inclou el pati i acaba abans de les 14:00', async () => {
  const { hourInOutingWindow } = await import('../../src/modules/guardies/domain/day.js');
  const window = { from: '9:50', to: '14:00' };
  assert.equal(hourInOutingWindow('8:55', window), false);
  assert.equal(hourInOutingWindow('9:50', window), true);
  assert.equal(hourInOutingWindow('PATI', window), true);
  assert.equal(hourInOutingWindow('13:05', window), true);
  assert.equal(hourInOutingWindow('14:00', window), false);
  assert.equal(hourInOutingWindow('8:00', null), true, 'sense horari, tot el dia');
});

test('releasedTeachingBlocks només allibera dins l\'horari de la sortida', async () => {
  const { releasedTeachingBlocks } = await import('../../src/modules/guardies/domain/day.js');
  const sessions = ['8:00', '9:50'].map((hora) => ({ placa: 'P1', dia: '1', hora, grup: '10', teClasse: true }));
  const enabled = new Map([['10', new Set(['8:00|P1', '9:50|P1'])]]);
  const released = (windows) => releasedTeachingBlocks({
    sessions, date: '2026-09-07', groupsOut: new Set(['10']), enabledTeachersByGroup: enabled, windows,
  }).map((block) => block.hora);
  assert.deepEqual(released(new Map()), ['8:00', '9:50']);
  assert.deepEqual(released(new Map([['10', { from: '9:50', to: '14:00' }]])), ['9:50']);
});
