// Etiquetes i formats: noms del professorat, grups, aules, hores, dates i textos.
import { PATI_COMMENT_KEY, SEVENTH_COMMENT_KEY } from '../../../src/modules/guardies/domain/comment-keys.js';
import { minutesFromHour, xmlDayForDate } from '../../../src/modules/guardies/domain/day.js';
import { formatDayDate } from '../../../src/modules/guardies/domain/format.js';
import { findDirectoryTeacher } from '../../../src/modules/guardies/domain/teacherDirectory.js';
import { teachingDatesBetween } from '../../../src/modules/guardies/domain/workflow.js';
import { runtime, state } from './runtime.js';
import { guardCountLabel, hoursForSelectedDay, isGuardiaItem, PATI_START, sortHours } from './schedule.js';

export const LEGACY_COMMENT_KEYS = { __pati_observation__: PATI_COMMENT_KEY, __seventh_observation__: SEVENTH_COMMENT_KEY };
export const professorInfoCache = new Map();
// Mateix ordre que localeCompare('ca', { numeric: true }), sense recrear-lo a cada comparació.
export const catalanCollator = new Intl.Collator('ca', { numeric: true });

export function shortDateLabel(date) {
  return new Intl.DateTimeFormat('ca-ES', { day: '2-digit', month: '2-digit' }).format(new Date(`${date}T12:00:00`));
}

export function formatShortDate(value) {
  const parsed = new Date(`${value}T12:00:00`);
  return Number.isNaN(parsed.getTime())
    ? value
    : new Intl.DateTimeFormat('ca-ES', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(parsed);
}

export function datesBetween(from, to) {
  return teachingDatesBetween(from, to);
}

export function catalanCompare(left, right) {
  return catalanCollator.compare(left, right);
}

// El pati sempre és de 10:45 a 11:15, encara que no tingui hora pròpia a Untis.
export function scheduleHourText(hora) {
  return hora === 'PATI' ? PATI_START : hora;
}

export function compareScheduleHours(a, b) {
  const minutesA = minutesFromHour(scheduleHourText(a));
  const minutesB = minutesFromHour(scheduleHourText(b));
  return minutesA !== null && minutesB !== null ? minutesA - minutesB : sortHours(a, b);
}

export function groupLabel(item) {
  if (item.grupsVisibles?.length) return item.grupsVisibles.join(' + ');
  if (item.cursosVisibles?.length) return item.cursosVisibles.join(' + ');
  return '';
}

export function aulaLabel(item) {
  if (item.aulaNom) return item.aulaNom;
  return '';
}



export function horaLabel(hora) {
  if (hora === 'PATI') return 'Pati · 10:45–11:15';
  const normalHours = hoursForSelectedDay().filter((value) => value !== 'PATI');
  const index = normalHours.indexOf(hora);
  return index >= 0 ? `${index + 1}a hora · ${hora}` : hora;
}

export function professorInfo(placa) {
  if (professorInfoCache.has(placa)) return professorInfoCache.get(placa);
  const sessio = (state.allSessions.length ? state.allSessions : state.sessions)
    .find((item) => item.placa === placa && (item.professorCurta || item.professorNom));
  const place = state.referencia?.places?.get(placa);
  const short = sessio?.professorCurta || place?.curta || placa;
  const aliases = new Set([placa, short, place?.curta]
    .map(normalizeSearch)
    .filter(Boolean));
  // Primer la fitxa amb aquest identificador i després la del codi Untis: amb un
  // substitut, la fitxa de qui és de baixa pot tenir el mateix codi.
  const directory = findDirectoryTeacher(state.teacherDirectory, aliases);
  const untis = state.professoratUntis?.professors?.get(short)
    || Array.from(state.professoratUntis?.professors?.values?.() || [])
      .find((professor) => normalizeSearch(professor.codi) === normalizeSearch(short));
  const directoryName = String(directory?.name || '').trim();
  const parsedName = [sessio?.professorNom, untis?.label]
    .map((name) => String(name || '').trim())
    .find((name) => name && !aliases.has(normalizeSearch(name))) || '';
  const referenceName = String(place?.descripcio || '').trim();
  const info = {
    short,
    name: parsedName
      || (directoryName && !aliases.has(normalizeSearch(directoryName)) ? directoryName : '')
      || referenceName,
    email: String(directory?.email || '').trim().toLowerCase(),
  };
  professorInfoCache.set(placa, info);
  return info;
}

export function professorShort(placa) {
  return professorInfo(placa).short || '';
}

export function labelProfessor(placa, forcePublic = false) {
  const info = professorInfo(placa);
  const publicView = forcePublic || state.teacherView;
  if (publicView) {
    if (info.name && normalizeSearch(info.name) !== normalizeSearch(info.short || placa)) return info.name;
    return `(${info.short || info.name || placa || 'Professor/a sense nom'})`;
  }
  if (info.name && info.short && info.name !== info.short) return `${info.name} · ${info.short}`;
  if (info.name) return info.name;
  return info.short || 'Professor/a sense nom';
}

// Nom i codi d'Untis: el codi va en una etiqueta discreta i no fa saltar el nom de línia.
export function professorNameParts(placa) {
  const info = professorInfo(placa);
  if (!info.name || !info.short || info.name === info.short) return { name: labelProfessor(placa), code: '' };
  return { name: info.name, code: info.short };
}

export function isExcludedTeacher(teacherId) {
  const id = String(teacherId || '');
  if (!id) return false;
  const aliases = runtime.teacherAliasesById.get(id) || new Set([id]);
  return Array.from(aliases).some((alias) => state.excludedTeacherIds.has(alias));
}


export function tipusItem(item) {
  if (isGuardiaItem(item)) return 'Guàrdia';
  if (item.activitat) return 'Activitat';
  if (!item.sessions?.some((sessio) => sessio.teClasse)) return 'Sense sessio';
  return 'Classe';
}



export function candidateSelectLabel(candidate) {
  const source = candidate.alliberaments?.length ? 'released' : candidate.outsideDuty ? 'other' : 'guard';
  const count = guardCountLabel(candidate.placa, source, candidate.dia, candidate.hora);
  if (candidate.unavailable) {
    const reason = candidate.outing ? ' · de sortida' : candidate.outsideDuty ? ' · ni G ni alliberat' : '';
    return `No disponible${reason} - ${labelProfessor(candidate.placa)}`;
  }
  if (candidate.alliberaments?.length) return `Alliberat · ${candidate.releasedToday || 0} avui - ${labelProfessor(candidate.placa)}`;
  if (candidate.outsideDuty) return `Ni G ni alliberat · ${count} - ${labelProfessor(candidate.placa)}`;
  const prefix = candidate.convivencia ? 'Convivència - ' : 'Guàrdia - ';
  return `${prefix}${count} - ${labelProfessor(candidate.placa)}`;
}

export function candidateOptionClass(candidate) {
  if (candidate.unavailable) return 'candidate-unavailable';
  if (candidate.alliberaments?.length) return 'candidate-released';
  if (candidate.outsideDuty) return 'candidate-outside-duty';
  return 'candidate-guard';
}


export function formatMateria(item) {
  if (isGuardiaItem(item) && !item.materia) return 'Guàrdia';
  if (item.materia) return item.materiaCurta || item.materiaNom || 'Matèria sense nom';
  if (item.activitat) return item.activitatCurta || item.activitatNom || 'Activitat sense nom';
  return 'Sessió';
}

export function formatBlocCurt(item) {
  const parts = [];
  if (item.grupsVisibles?.length) parts.push(item.grupsVisibles.join(' + '));
  else if (item.grups.length) parts.push('Grup sense nom');
  else if (item.cursosVisibles?.length) parts.push(item.cursosVisibles.join(' + '));
  else if (item.cursos.length) parts.push('Curs sense nom');
  if (item.aulaNom) parts.push(item.aulaNom);
  else if (item.aula) parts.push('Aula sense nom');
  return parts.join(' · ') || 'Sense grup';
}

export function normalizeSearch(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function plural(count, singular, pluralText) {
  return `${count} ${count === 1 ? singular : pluralText}`;
}

export function diaXmlSeleccionat() {
  return xmlDayForDate(state.date);
}

export function localDateString(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function formatData(value) {
  return formatDayDate(value);
}
