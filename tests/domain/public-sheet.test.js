import test from 'node:test';
import assert from 'node:assert/strict';
import {
  coverStateClass,
  currentPublicHourKey,
  outingDetail,
  publicSheetModel,
} from '../../src/modules/guardies/domain/public-sheet.js';

const rowsOf = (model, index = 0) => model.hours[index].rows;

test('the public sheet keeps coverage and observations as plain text', () => {
  const model = publicSheetModel({ hours: [{ key: '14:00', label: '7a hora', observation: '<script>alert(1)</script>', rows: [{
    absent: 'Anna & Pere', group: '1ESO-A', subject: 'MAT', room: 'A14',
    assigned: 'Joan', coTeacher: true, comment: '<img src=x onerror=alert(1)>',
  }, {
    absent: 'Marta', group: '1ESO-B', subject: 'MAT', room: 'A15', assigned: 'Pere', source: 'guard', cancelled: true,
  }] }] });
  const [shared, notDone] = rowsOf(model);
  // Sense HTML: el component Vue escapa el text en pintar-lo.
  assert.equal(shared.absent, 'Anna & Pere');
  assert.equal(shared.comment, '<img src=x onerror=alert(1)>');
  assert.equal(model.hours[0].observation, '<script>alert(1)</script>');
  assert.equal(shared.statusLabel, 'Queden amb el seu grup');
  assert.equal(notDone.statusLabel, 'No realitzada');
  assert.equal(notDone.cancelled, true);
});

test('a flexible split returns to its group without a substitute', () => {
  const [row] = rowsOf(publicSheetModel({ hours: [{ key: '11:15', label: '4a hora', rows: [{
    absent: 'MILL', group: '1ESO-E + 1ESO-F', subject: 'MAT-EF-1E', room: 'Sala B', assigned: '', returnsToGroup: true,
  }] }] }));
  assert.equal(row.status, 'returns');
  assert.equal(row.statusLabel, 'Torna al seu grup');
  assert.equal(row.cover, 'Sense substitució');
  assert.equal(row.assigned, false);
});

test('every row status has its label, cover text and detail', () => {
  const row = (fields) => ({ absent: 'A', group: '1ESO-A', subject: 'MAT', room: 'A14', assigned: '', ...fields });
  const rows = rowsOf(publicSheetModel({ hours: [{ key: '8:00', label: '1a hora', rows: [
    row({}),
    row({ assigned: 'Pere', source: 'guard' }),
    row({ group: 'Guàrdia', subject: 'Guàrdia', room: '' }),
    row({ returnsToGroup: true }),
  ] }] }));
  assert.deepEqual(rows.map((item) => item.status), ['open', 'covered', 'info', 'returns']);
  assert.deepEqual(rows.map((item) => [item.statusLabel, item.cover]), [
    ['Sense cobrir', 'Pendent'],
    ['Guàrdia', 'Pere'],
    ['No cal cobrir-la', 'Sense substitució'],
    ['Torna al seu grup', 'Sense substitució'],
  ]);
  assert.equal(rows[0].detail, 'MAT · A14');
  // «Guàrdia» com a grup no es repeteix com a matèria.
  assert.equal(rows[2].detail, '');
  assert.equal(rows.some((item) => item.comment), false);
});

test('the role is named like Pantalles: guard, released or co-teaching', () => {
  const rows = rowsOf(publicSheetModel({ hours: [{ key: '8:55', label: '2a hora', rows: [
    { absent: 'A', group: '1ESO-A', assigned: 'Pere Blanes', source: 'guard' },
    { absent: 'B', group: '1ESO-B', assigned: 'Joana Mas', source: 'released' },
    { absent: 'C', group: '1ESO-C', assigned: 'Llucia Pons', source: 'co-teacher', coTeacher: true },
  ] }] }));
  assert.deepEqual(rows.map((item) => [item.statusLabel, item.cover]), [
    ['Guàrdia', 'Pere Blanes'],
    ['Alliberat/ada', 'Joana Mas'],
    ['Queden amb el seu grup', 'Llucia Pons'],
  ]);
});

test('finds the current hour from the published keys, including the patio', () => {
  const hours = ['8:00', '8:55', '9:50', 'PATI', '11:15', '12:10', '13:05', '14:15'].map((key) => ({ key, kind: key === 'PATI' ? 'patio' : 'guardies' }));
  const at = (time, date = '2026-10-22') => new Date(`${date}T${time}:00`);
  assert.equal(currentPublicHourKey(hours, at('08:30')), '8:00');
  assert.equal(currentPublicHourKey(hours, at('10:44')), '9:50');
  assert.equal(currentPublicHourKey(hours, at('10:50')), 'PATI');
  assert.equal(currentPublicHourKey(hours, at('11:15')), '11:15');
  assert.equal(currentPublicHourKey(hours, at('15:00')), '14:15');
  assert.equal(currentPublicHourKey(hours, at('15:10')), '');
  assert.equal(currentPublicHourKey(hours, at('07:59')), '');
  assert.equal(currentPublicHourKey(hours, at('09:00', '2026-10-24')), '');
  assert.equal(currentPublicHourKey(hours, null), '');
});

test('the current hour stands out, pending guards are counted and empty hours stay discreet', () => {
  const day = { hours: [
    { key: '8:00', label: '1a hora · 8:00', rows: [{ absent: 'A', group: '1ESO-A', assigned: '' }, { absent: 'B', group: '1ESO-B', assigned: 'Pere' }] },
    { key: '8:55', label: '2a hora · 8:55', rows: [] },
    { key: 'PATI', kind: 'patio', label: 'Pati · 10:45–11:15', patio: { zones: [] } },
  ] };
  const model = publicSheetModel(day, { now: new Date('2026-10-22T08:30:00') });
  const [first, second] = model.hours;
  assert.equal(model.current, '8:00');
  assert.deepEqual(first.classes, ['has-open', 'needs-cover', 'is-current']);
  assert.equal(first.anchor, 'hora-800');
  assert.equal(first.open, 1);
  assert.deepEqual([first.absences, first.substitutions], ['2 absències', '2 substitucions']);
  assert.deepEqual(second.classes, ['is-empty', 'no-cover']);
  assert.deepEqual([second.absences, second.substitutions], ['Sense absències', '']);
  // Un pati sense zones ni observacions no deixa cap capsa buida.
  assert.equal(model.hours.some((hour) => hour.patio), false);
  // Si no es mira avui, no hi ha hora en curs.
  assert.equal(publicSheetModel(day).hours.some((hour) => hour.isCurrent), false);
});

test('an hour is red when someone has to substitute and green when nobody does, even with absences', () => {
  const row = (fields) => ({ absent: 'A', group: '1ESO-A', assigned: '', ...fields });
  const model = publicSheetModel({ hours: [
    // Codocència, torna al seu grup, absència en una guàrdia i guàrdia no realitzada: res a substituir.
    { key: '8:00', label: '1a hora', rows: [
      row({ assigned: 'Llucia', source: 'co-teacher', coTeacher: true }),
      row({ returnsToGroup: true }),
      row({ group: 'Guàrdia', subject: 'Guàrdia' }),
      row({ assigned: 'Pere', source: 'guard', cancelled: true }),
    ] },
    // Ja coberta: algú hi va a substituir.
    { key: '8:55', label: '2a hora', rows: [row({ assigned: 'Pere', source: 'guard' })] },
    { key: 'PATI', kind: 'patio', label: 'Pati', patio: { zones: [{ name: 'Banys', teacher: 'Anna' }] } },
  ] });
  const [noCover, needsCover, patio] = model.hours;
  assert.deepEqual(noCover.classes, ['is-covered', 'no-cover']);
  assert.deepEqual([noCover.absences, noCover.substitutions], ['4 absències', 'cap substitució']);
  assert.deepEqual(needsCover.classes, ['is-covered', 'needs-cover']);
  assert.deepEqual([needsCover.absences, needsCover.substitutions], ['1 absència', '1 substitució']);
  // El pati no té color de substitució.
  assert.deepEqual(patio.classes, ['pati-session']);
  assert.equal(coverStateClass(0), 'no-cover');
  assert.equal(coverStateClass(2), 'needs-cover');
});

test('the viewer’s own guards are marked and summed up at the top', () => {
  const day = { hours: [
    { key: '8:00', label: '1a hora · 8:00', rows: [
      { absent: 'A', group: '1ESO-A', room: 'Aula 14', assigned: 'Fuentes Serra, Gabriel', source: 'guard' },
      { absent: 'B', group: '1ESO-B', room: 'Aula 15', assigned: 'Sanz Vidal, Clara', source: 'guard' },
    ] },
    { key: 'PATI', kind: 'patio', label: 'Pati · 10:45–11:15', patio: { zones: [{ name: 'Banys', teacher: 'Fuentes Serra, Gabriel' }] } },
    { key: '11:15', label: '4a hora · 11:15', rows: [
      { absent: 'C', group: '2ESO-A', assigned: 'Fuentes Serra, Gabriel', source: 'released' },
      { absent: 'D', group: '2ESO-B', assigned: 'Fuentes Serra, Gabriel', source: 'guard', cancelled: true },
    ] },
  ] };
  const model = publicSheetModel(day, { now: new Date('2026-10-22T08:30:00'), viewer: 'Gabriel Fuentes' });
  assert.equal(model.myGuards.title, 'Assignat avui');
  assert.deepEqual(model.myGuards.items, [
    { key: '8:00', anchor: 'hora-800', hour: '1a hora · 8:00', detail: '1ESO-A · Aula 14', role: '' },
    { key: 'PATI', anchor: 'hora-PATI', hour: 'Pati · 10:45–11:15', detail: 'Banys', role: '' },
    // Una guàrdia no realitzada no surt al resum.
    { key: '11:15', anchor: 'hora-1115', hour: '4a hora · 11:15', detail: '2ESO-A', role: 'Alliberat/ada' },
  ]);
  // A les files i a la zona, «Tu» només on toca (la no realitzada també és seva).
  const mine = model.hours.flatMap((hour) => [...hour.rows, ...hour.zones]).filter((item) => item.mine);
  assert.equal(mine.length, 4);
  assert.equal(model.hours[0].rows[1].mine, false);
  // Sense nom reconegut, ni resum ni marques.
  const anonymous = publicSheetModel(day, { now: new Date('2026-10-22T08:30:00'), viewer: 'Pere Mas' });
  assert.equal(anonymous.myGuards.items.length, 0);
  assert.equal(anonymous.hours.flatMap((hour) => [...hour.rows, ...hour.zones]).some((item) => item.mine), false);
  assert.equal(publicSheetModel(day, { viewer: 'Gabriel Fuentes' }).myGuards.title, 'Assignat aquest dia');
});

test('empty days, patio absences and outing details', () => {
  assert.deepEqual(publicSheetModel(null).hours, []);
  const model = publicSheetModel({ hours: [{ key: '8:00', label: '1a hora', rows: [] }, {
    key: 'PATI', kind: 'patio', label: 'Pati', patio: { zones: [{ name: 'Zona A', teacher: 'Anna', absent: true }], observation: 'Avís' },
  }] });
  assert.equal(model.hours[0].absences, 'Sense absències');
  assert.deepEqual(model.hours[1].zones, [{ name: 'Zona A', teacher: 'Anna', absent: true, mine: false }]);
  assert.equal(model.hours[1].patioObservation, 'Avís');
  assert.equal(outingDetail({ from: '8:00', to: '14:00' }), ' de 8:00 a 14:00');
  assert.equal(outingDetail({ partial: true }), ' (part del grup)');
  assert.equal(outingDetail({}), '');
});
