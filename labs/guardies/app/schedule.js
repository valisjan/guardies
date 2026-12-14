// Horari: sessions de cada docent, guàrdies de cada franja, pati i convivència.
import * as parser from '../horariXmlParser.js';
import { completeGuardDutyHours, isTeacherAbsentAtSlot } from '../../../src/modules/guardies/domain/day.js';
import { guardCountForSlot, normalizeGuardCount } from '../../../src/modules/guardies/domain/workflow.js';
import { companionOutAt, releasedItemsForSlot } from './coverage.js';
import {
  catalanCollator,
  catalanCompare,
  compareScheduleHours,
  diaXmlSeleccionat,
  formatBlocCurt,
  formatMateria,
  isExcludedTeacher,
  labelProfessor,
  normalizeSearch,
  professorShort,
  tipusItem,
} from './labels.js';
import { runtime, state } from './runtime.js';

// Claus de les observacions del pati i de la 7a hora dins de «comments» (comment-keys.js).
// Les antigues, amb "__", només poden quedar en còpies locals que no es van arribar a desar.
export const PATI_START = '10:45';
export const occupationCache = new Map();
export const occupationByTeacherCache = new Map();

export function mergeSessions(scheduleSessions, guardSessions) {
  const sessions = new Map();
  [...scheduleSessions, ...guardSessions].forEach((session) => {
    const semanticKey = [
      session.placa,
      session.dia,
      session.hora,
      session.teClasse ? 'classe' : 'activitat',
      session.activitat,
      session.materia,
      session.grup,
      session.aula,
    ].join('|');
    if (!sessions.has(semanticKey)) {
      sessions.set(semanticKey, session);
    } else if (session.origenGuardia === 'GPU001') {
      sessions.set(semanticKey, {
        ...sessions.get(semanticKey),
        ...session,
      });
    }
  });
  // El nom de cada professor es calcula una sola vegada, no a cada comparació.
  const labels = new Map();
  const labelFor = (placa) => {
    if (!labels.has(placa)) labels.set(placa, labelProfessor(placa));
    return labels.get(placa);
  };
  return Array.from(sessions.values()).sort((a, b) => {
    const dayDifference = Number(a.dia) - Number(b.dia);
    if (dayDifference) return dayDifference;
    const hourDifference = sortHours(a.hora, b.hora);
    if (hourDifference) return hourDifference;
    return catalanCompare(labelFor(a.placa), labelFor(b.placa));
  });
}

export function patioRosterSignature() {
  return JSON.stringify(Object.entries(state.patiConfig?.weekdayTeachers || {})
    .map(([dia, teachers]) => [dia, (teachers || []).map(({ teacherId }) => teacherId)]));
}

// El torn de pati el decideix la configuració de l'app. L'id resultant
// (placa|dia|PATI|||GP) coincideix amb el de les absències ja desades.
export function patioRosterSessions(baseSessions) {
  const profiles = new Map();
  baseSessions.forEach((session) => {
    if (session.placa && !profiles.has(session.placa)) profiles.set(session.placa, session);
  });
  return Object.entries(state.patiConfig?.weekdayTeachers || {}).flatMap(([dia, teachers]) => (
    (teachers || [])
      .filter(({ teacherId }) => profiles.has(teacherId))
      .map(({ teacherId }) => ({
        index: `pati-${dia}-${teacherId}`,
        origenGuardia: 'PATI',
        placa: teacherId,
        curs: '',
        grup: '',
        dia,
        hora: 'PATI',
        durada: 0,
        aula: '',
        materia: '',
        activitat: 'GP',
        key: '',
        franja: parser.franjaKey(dia, 'PATI'),
        diaLabel: parser.diaLabel(dia),
        teClasse: false,
        teActivitat: true,
        tipus: 'activitat',
        professorCurta: profiles.get(teacherId).professorCurta || '',
        professorNom: profiles.get(teacherId).professorNom || '',
        grupVisible: '',
        cursVisible: '',
        materiaCurta: '',
        materiaNom: '',
        activitatCurta: 'Guàrdia pati',
        activitatNom: 'GP',
        activitatEsGuardia: true,
        activitatEsGuardiaGeneral: false,
        aulaNom: '',
      }))
  ));
}


export function sessionsProfessorDia(placa, dia) {
  return (runtime.scheduleIndex.byTeacherDay.get(`${placa}|${dia}`) || []).filter(isMeaningfulSession);
}

export function allProfessorWeekItems() {
  return parser.agruparSessionsCobertura(state.sessions.filter((sessio) => sessio.placa === state.professor && isMeaningfulSession(sessio)))
    .sort((a, b) => {
      const dia = Number(a.dia) - Number(b.dia);
      if (dia) return dia;
      return compareScheduleHours(a.hora, b.hora);
    });
}

export function currentProfessorDayItems() {
  const dia = diaXmlSeleccionat();
  return dedupeScheduleItems(parser.agruparSessionsCobertura(sessionsProfessorDia(state.professor, dia)))
    .sort((a, b) => compareScheduleHours(a.hora, b.hora));
}

export function dedupeScheduleItems(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = [
      item.hora,
      isAbsenceSelectable(item) ? 'classe' : tipusItem(item),
      formatMateria(item),
      formatBlocCurt(item),
    ].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function convivenciaKey(dia, hora) {
  return `${dia || ''}|${hora || ''}`;
}

export function guardiaSessionText(sessio) {
  return [
    sessio?.activitat,
    sessio?.activitatCurta,
    sessio?.activitatNom,
  ]
    .filter(Boolean)
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function isConvivenciaGuardiaSession(sessio) {
  const text = guardiaSessionText(sessio);
  return (
    /(^|\s)(gc|gconv)(\s|$)/.test(text) ||
    text.includes('convivencia')
  );
}

export function isPatiGuardiaSession(sessio) {
  const text = guardiaSessionText(sessio);
  return sessio?.activitat === 'GP' || text.includes('guardia pati');
}

export function guardiaProfessorsForSlot(dia, hora) {
  const professors = new Map();
  const hasGpu001Guardies = state.sessions.some((sessio) => sessio.origenGuardia === 'GPU001');
  state.sessions
    .filter((sessio) => (
      sessio.dia === dia &&
      sessio.hora === hora &&
      sessio.placa &&
      (!hasGpu001Guardies || sessio.origenGuardia === 'GPU001') &&
      isGuardiaSession(sessio) &&
      !isPatiGuardiaSession(sessio)
    ))
    .forEach((sessio) => {
      const current = professors.get(sessio.placa) || {
        placa: sessio.placa,
        label: labelProfessor(sessio.placa),
        convivencia: false,
      };
      current.convivencia ||= isConvivenciaGuardiaSession(sessio);
      professors.set(sessio.placa, current);
    });
  return Array.from(professors.values())
    .sort((a, b) => {
      if (a.convivencia !== b.convivencia) return a.convivencia ? -1 : 1;
      return a.label.localeCompare(b.label, 'ca', { numeric: true });
    });
}

export function detectedConvivenciaProfessors(dia, hora) {
  return guardiaProfessorsForSlot(dia, hora)
    .filter((professor) => professor.convivencia)
    .map((professor) => professor.placa);
}

export function convivenciaProfessors(dia, hora) {
  const key = convivenciaKey(dia, hora);
  if (runtime.coverageDerived?.convivenciaBySlot.has(key)) return runtime.coverageDerived.convivenciaBySlot.get(key);
  const professors = state.convivencia.get(key);
  const effective = state.convivencia.has(key)
    ? Array.from(professors || [])
    : detectedConvivenciaProfessors(dia, hora);
  const result = effective
    .filter((teacherId) => teacherId && !isExcludedTeacher(teacherId))
    .sort((a, b) => labelProfessor(a).localeCompare(labelProfessor(b), 'ca', { numeric: true }));
  runtime.coverageDerived?.convivenciaBySlot.set(key, result);
  return result;
}

export function isConvivenciaProfessor(dia, hora, placa) {
  return convivenciaProfessors(dia, hora).includes(placa);
}

export function isMeaningfulSession(sessio) {
  return Boolean(sessio?.teClasse || sessio?.teActivitat);
}

export function guardiesPerFranja(dia, hora, professorAbsent, currentAbsenceId = '') {
  const key = `${dia}|${hora}`;
  if (!occupationCache.has(key)) occupationCache.set(key, parser.ocupacioFranja(state.sessions, dia, hora, state.guardiaCodes));
  const ocupacio = occupationCache.get(key);
  if (!occupationByTeacherCache.has(key)) occupationByTeacherCache.set(key, new Map(ocupacio.map((professor) => [professor.placa, professor])));
  const ocupacioByPlaca = occupationByTeacherCache.get(key);
  const unavailableAtSlot = slotUnavailableTeachers(dia, hora, currentAbsenceId);
  const convivenciaAtSlot = new Set(convivenciaProfessors(dia, hora));
  const candidates = new Map();

  ocupacio
    .filter((professor) => (
      professor.placa !== professorAbsent &&
      professor.guardies.length
    ))
    .forEach((professor) => {
      candidates.set(professor.placa, {
        ...professor,
        alliberaments: [],
        convivencia: convivenciaAtSlot.has(professor.placa),
        unavailable: unavailableAtSlot.has(professor.placa),
      });
    });

  convivenciaAtSlot.forEach((placa) => {
    if (placa === professorAbsent) return;
    if (candidates.has(placa)) {
      candidates.get(placa).convivencia = true;
      return;
    }
    const base = ocupacioByPlaca.get(placa) || {
      placa,
      label: labelProfessor(placa),
      sessions: [],
      classes: [],
      guardies: [],
      activitats: [],
      lliure: false,
    };
    candidates.set(placa, {
      ...base,
      alliberaments: [],
      convivencia: true,
      unavailable: unavailableAtSlot.has(placa),
    });
  });

  releasedItemsForSlot(dia, hora).forEach((item) => {
    if (item.placa === professorAbsent) return;

    if (!candidates.has(item.placa)) {
      const base = ocupacioByPlaca.get(item.placa) || {
        placa: item.placa,
        label: labelProfessor(item.placa),
        sessions: [],
        classes: [],
        guardies: [],
        activitats: [],
        lliure: false,
      };
      candidates.set(item.placa, {
        ...base,
        alliberaments: [],
        convivencia: convivenciaAtSlot.has(item.placa),
        unavailable: unavailableAtSlot.has(item.placa),
      });
    }

    candidates.get(item.placa).alliberaments.push(item);
    if (convivenciaAtSlot.has(item.placa)) candidates.get(item.placa).convivencia = true;
  });

  allProfessorIds().forEach((placa) => {
    if (placa === professorAbsent || candidates.has(placa)) return;
    const base = ocupacioByPlaca.get(placa) || {
      placa,
      label: labelProfessor(placa),
      sessions: [],
      classes: [],
      guardies: [],
      activitats: [],
      lliure: false,
    };
    candidates.set(placa, {
      ...base,
      alliberaments: [],
      convivencia: false,
      outsideDuty: true,
      unavailable: unavailableAtSlot.has(placa),
    });
  });

  // Qui acompanya una sortida no pot cobrir cap hora mentre dura, tampoc les que tenia
  // lliures (on sortiria com a «ni G ni alliberat»). Fora de l'horari de la sortida, sí.
  candidates.forEach((candidate) => {
    if (!companionOutAt(candidate.placa, hora)) return;
    candidate.unavailable = true;
    candidate.outing = true;
  });

  // Les claus d'ordenació es calculen una vegada per candidat, no a cada comparació.
  // Entre els alliberats, primer qui menys guàrdies com a alliberat/da fa aquest dia
  // (només aquest dia); entre la resta, el recompte de guàrdies.
  const releasedToday = releasedCountsToday(currentAbsenceId);
  return Array.from(candidates.values())
    .map((candidate) => {
      const source = candidate.alliberaments.length ? 'released' : candidate.outsideDuty ? 'other' : 'guard';
      const today = releasedToday.get(candidate.placa) || 0;
      return {
        candidate: { ...candidate, dia, hora, releasedToday: today },
        rank: candidate.unavailable ? 4 : candidate.convivencia ? 2 : candidate.alliberaments.length ? 0 : candidate.outsideDuty ? 3 : 1,
        count: source === 'released' ? today : guardCount(candidate.placa, source, dia, hora),
        name: professorShort(candidate.placa) || candidate.placa,
      };
    })
    .sort((a, b) => (a.rank - b.rank) || (a.count - b.count) || catalanCollator.compare(a.name, b.name))
    .map(({ candidate }) => candidate);
}

// Guàrdies com a alliberat/da que cada professor ja fa aquest dia, sense comptar
// l'absència que s'està cobrint ni les marcades com a no realitzades.
export function releasedCountsToday(exceptAbsenceId = '') {
  const counts = new Map();
  state.assignacions.forEach((teacherId, absenceId) => {
    if (absenceId === exceptAbsenceId || state.cancelledAssignments.has(absenceId)) return;
    if (state.assignmentSources.get(absenceId) !== 'released') return;
    counts.set(teacherId, (counts.get(teacherId) || 0) + 1);
  });
  return counts;
}

// Professorat que no pot cobrir la franja: absent a aquesta hora o ja assignat a
// una altra absència de la mateixa hora. Una sola passada per absències i assignacions.
export function slotUnavailableTeachers(dia, hora, currentAbsenceId = '') {
  const unavailable = new Set();
  state.absencies.forEach((absence) => {
    if (absence.dia === dia && absence.hora === hora && absence.placa) unavailable.add(absence.placa);
  });
  state.assignacions.forEach((assigned, absenceId) => {
    if (absenceId === currentAbsenceId) return;
    const absence = state.absencies.get(absenceId);
    if (absence?.dia === dia && absence?.hora === hora) unavailable.add(assigned);
  });
  return unavailable;
}

export function allProfessorIds() {
  if (runtime.cachedAllProfessorIds) return runtime.cachedAllProfessorIds;
  const ids = new Set(state.sessions.map((session) => session.placa).filter(Boolean));
  const sessionsByShort = new Map();
  state.sessions.forEach((session) => {
    if (session.placa && session.professorCurta) {
      sessionsByShort.set(normalizeSearch(session.professorCurta), session.placa);
    }
  });
  const placesByShort = new Map();
  state.referencia?.places?.forEach((place) => {
    if (place.codi && place.curta) placesByShort.set(normalizeSearch(place.curta), place.codi);
  });
  state.professoratUntis?.professors?.forEach((professor) => {
    const normalized = normalizeSearch(professor.codi);
    const placa = sessionsByShort.get(normalized) || placesByShort.get(normalized) || professor.codi;
    if (placa && !isExcludedTeacher(placa)) ids.add(placa);
  });
  runtime.cachedAllProfessorIds = Array.from(ids).filter((teacherId) => !isExcludedTeacher(teacherId));
  return runtime.cachedAllProfessorIds;
}

export function isProfessorAbsentAtHour(dia, hora, placa) {
  return isTeacherAbsentAtSlot(state.absencies, dia, hora, placa);
}

export function guardCount(placa, source = 'other', dia = '', hora = '') {
  const count = normalizeGuardCount(state.guardCounts.get(placa));
  if (source === 'released') return count.released;
  if (source === 'guard') return guardCountForSlot(count, dia, hora);
  return count.other;
}

export function projectedGuardCountKey(placa, source, dia, hora) {
  if (!placa || !['released', 'guard'].includes(source)) return '';
  return source === 'released' ? `released|${placa}` : `guard|${dia}|${hora}|${placa}`;
}

export function guardCountLabel(placa, source, dia, hora) {
  const count = normalizeGuardCount(state.guardCounts.get(placa));
  if (source === 'released') return `${count.released} allib.`;
  if (source === 'guard') {
    const slotCount = guardCountForSlot(count, dia, hora);
    return slotCount ? `${slotCount} G en aquesta franja` : '0 G';
  }
  return 'No té G';
}

export function hoursForSelectedDay() {
  const dia = diaXmlSeleccionat();
  const hores = (state.resum?.franges || [])
    .filter((franja) => franja.dia === dia)
    .map((franja) => franja.hora);
  const unique = Array.from(new Set(hores));
  if (unique.length) {
    return orderedHours(unique);
  }
  return orderedHours(state.resum?.hores || []);
}

export function orderedHours(values) {
  return completeGuardDutyHours(values);
}

export function sortHours(a, b) {
  if (a === b) return 0;
  const ordered = hoursForSelectedDay();
  const indexA = ordered.indexOf(a);
  const indexB = ordered.indexOf(b);
  if (indexA >= 0 && indexB >= 0) return indexA - indexB;
  if (indexA >= 0) return -1;
  if (indexB >= 0) return 1;
  return catalanCompare(String(a || ''), String(b || ''));
}

// Activitats amb alumnat que es marquen com una guàrdia (G, GP) però sense que el
// professor compti com a disponible per cobrir: hores de docència al PALIC.
export const MARKABLE_ACTIVITY_CODES = new Set(['PALIC']);

export function isAbsenceSelectable(item) {
  const hasTeachingSession = item.sessions.some((sessio) => sessio.teClasse);
  const hasMarkableActivity = item.sessions.some((sessio) => (
    MARKABLE_ACTIVITY_CODES.has(String(sessio.activitat || '').trim().toUpperCase())
  ));
  return hasTeachingSession || hasMarkableActivity || isGuardiaItem(item);
}

export function isGuardiaItem(item) {
  return item.sessions?.some(isGuardiaSession);
}

export function isGuardiaSession(sessio) {
  return Boolean(
    sessio.activitatEsGuardia ||
    sessio.activitatEsGuardiaGeneral ||
    (sessio.activitat && state.guardiaCodes.has(sessio.activitat))
  );
}

export function hasGuardiaCandidates() {
  return state.sessions.some((sessio) => (
    sessio.activitatEsGuardiaGeneral ||
    (sessio.activitat && state.guardiaCodes.has(sessio.activitat))
  ));
}
