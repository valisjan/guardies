// Fitxers de l'horari (XML, Untis, GPU): pujada, lectura, interpretació i esborrat.
import * as parser from '../horariXmlParser.js';
import { markRaw } from 'vue';
import { createScheduleIndex } from '../../../src/modules/guardies/domain/schedule-index.js';
import { deleteGuardiesFile, saveGuardiesFile } from '../../../src/services/guardiesStorage';
import { decodeUploadedText, hasEncodingDamage } from '../../../src/utils/decodeText.js';
import { friendlyError } from '../../../src/utils/friendlyError.js';
import { rebindDayToSchedule } from './day.js';
import { commitAutomaticCoverage } from './editing.js';
import { isExcludedTeacher, professorInfoCache } from './labels.js';
import { runtime, state } from './runtime.js';
import {
  isPatiGuardiaSession,
  mergeSessions,
  occupationByTeacherCache,
  occupationCache,
  orderedHours,
  patioRosterSessions,
  patioRosterSignature,
} from './schedule.js';
import { saveGuardCodes } from './storage.js';
import { professorsOrdenatsAmbLabel, render, renderInitialData, showError } from './views.js';

export async function readUploadedFileText(file) {
  return decodeUploadedText(await file.arrayBuffer());
}

export async function onUploadFile(file, intendedKind) {
  if (!file) return;

  try {
    if (!state.canWrite) throw new Error('Només un usuari administrador pot substituir els fitxers.');
    showError('');
    const text = await readUploadedFileText(file);
    const detectedKind = detectUploadKind(text, intendedKind);
    if (xmlRootName(text) === 'DOCUMENT') {
      throw new Error('Aquest XML complet d\'Untis no és necessari. Exporta i carrega GPU001.TXT.');
    }
    if (detectedKind !== intendedKind) {
      const labels = {
        reference: 'XML de GestIB',
        untis: 'GPU004 de professorat',
        duties: 'GPU001 d\'horari i guàrdies',
      };
      throw new Error(`Aquest fitxer no correspon al pas actual. S'espera: ${labels[intendedKind]}.`);
    }
    await saveUploadedFile(detectedKind, text, file.name);
    // La jornada oberta es conserva i es torna a lligar amb l'horari nou.
    parseStoredData({ resetSelection: detectedKind === 'duties', renderAfter: false });
    commitAutomaticCoverage({ renderAll: true });
  } catch (error) {
    state.persistenceStatus = 'error';
    showError(friendlyError(error));
    render();
  }
}

export function detectUploadKind(text, fallback) {
  const root = xmlRootName(text);
  if (root === 'HORARI' || root === 'DOCUMENT') return 'schedule';
  if (root === 'CENTRE') return 'reference';
  if (!root) return fallback;
  return fallback;
}

export function xmlRootName(text) {
  let net = String(text || '').replace(/^\uFEFF/, '').trim();
  net = net.replace(/^<\?xml[^>]*>\s*/i, '');
  net = net.replace(/^(?:<!--[\s\S]*?-->\s*)+/g, '');
  const match = net.match(/^<([A-Za-z_][\w:.-]*)\b/);
  return (match?.[1] || '').split(':').pop().toUpperCase();
}

export async function saveUploadedFile(kind, text, name) {
  state.persistenceStatus = 'saving';
  const file = await saveGuardiesFile(state.courseId, kind, text, name);
  if (kind === 'reference') {
    state.referenceText = file.text;
    state.referenceName = file.name;
  } else if (kind === 'untis') {
    state.untisText = file.text;
    state.untisName = file.name;
  } else if (kind === 'duties') {
    state.dutiesText = file.text;
    state.dutiesName = file.name;
  }
  state.persistenceStatus = 'ready';
  showError('');
}

export async function clearUploadedFile(kind) {
  state.persistenceStatus = 'saving';
  await deleteGuardiesFile(state.courseId, kind);
  if (kind === 'reference') {
    state.referenceText = '';
    state.referenceName = '';
  } else if (kind === 'untis') {
    state.untisText = '';
    state.untisName = '';
  } else if (kind === 'duties') {
    state.dutiesText = '';
    state.dutiesName = '';
  }
  state.persistenceStatus = 'ready';
  showError('');
}

export async function removeUploadedFile(kind) {
  if (!state.canWrite || !['reference', 'untis', 'duties'].includes(kind)) return;
  try {
    await clearUploadedFile(kind);
    // La jornada oberta no es toca: el que no encaixi es conserva fins que torni l'horari.
    parseStoredData({ resetSelection: true });
  } catch (error) {
    state.persistenceStatus = 'error';
    showError(`No s'ha pogut eliminar el fitxer. ${friendlyError(error)}`);
    render();
  }
}

export function parseStoredData({ resetSelection, renderAfter = true }) {
  professorInfoCache.clear();
  occupationCache.clear();
  occupationByTeacherCache.clear();
  runtime.cachedAllProfessorIds = null;
  const sameFiles = runtime.parsedScheduleCache
    && runtime.parsedScheduleCache.referenceText === state.referenceText
    && runtime.parsedScheduleCache.untisText === state.untisText
    && runtime.parsedScheduleCache.dutiesText === state.dutiesText;
  let referenceError = '';
  let untisError = '';
  state.referencia = sameFiles ? runtime.parsedScheduleCache.referencia : null;
  state.professoratUntis = sameFiles ? runtime.parsedScheduleCache.professoratUntis : null;
  if (sameFiles) {
    referenceError = runtime.parsedScheduleCache.referenceError;
    untisError = runtime.parsedScheduleCache.untisError;
  }

  if (!sameFiles && state.referenceText) {
    try {
      state.referencia = markRaw(parser.parseGestibReference(state.referenceText));
    } catch (error) {
      referenceError = friendlyError(error);
    }
  }

  if (!sameFiles && state.untisText) {
    try {
      state.professoratUntis = markRaw(parser.parseUntisProfessorat(state.untisText));
      if (!state.professoratUntis.professors.size) {
        untisError = 'No s\'ha trobat professorat reconeixible al fitxer d\'Untis.';
      }
    } catch (error) {
      untisError = friendlyError(error);
    }
  }

  try {
    if (state.dutiesText) {
      const result = sameFiles ? runtime.parsedScheduleCache.result : parser.parseUntisHorari(state.dutiesText, {
        referencia: state.referencia,
        professoratUntis: state.professoratUntis,
      });
      if (!sameFiles) {
        // Les files GP d'Untis són compensació horària, no el torn real de pati.
        const baseSessions = result.sessions.filter((session) => !isPatiGuardiaSession(session));
        runtime.parsedScheduleCache = {
          referenceText: state.referenceText, untisText: state.untisText, dutiesText: state.dutiesText,
          referencia: state.referencia, professoratUntis: state.professoratUntis,
          referenceError, untisError, result, baseSessions,
        };
        runtime.teacherAliasesById = new Map();
        baseSessions.forEach((session) => {
          if (!session.placa) return;
          const aliases = runtime.teacherAliasesById.get(session.placa) || new Set([session.placa]);
          if (session.professorCurta) aliases.add(session.professorCurta);
          runtime.teacherAliasesById.set(session.placa, aliases);
        });
        state.referencia?.places?.forEach((place) => {
          if (!place.codi) return;
          const aliases = runtime.teacherAliasesById.get(place.codi) || new Set([place.codi]);
          if (place.curta) aliases.add(place.curta);
          runtime.teacherAliasesById.set(place.codi, aliases);
        });
      }
      // Les estructures de l'horari es reemplacen senceres i mai es modifiquen:
      // no necessiten proxies reactius, que encareixen cada accés.
      const patioRoster = patioRosterSignature();
      if (runtime.parsedScheduleCache.patioRoster !== patioRoster) {
        const { baseSessions } = runtime.parsedScheduleCache;
        runtime.parsedScheduleCache.patioRoster = patioRoster;
        runtime.parsedScheduleCache.allSessions = markRaw(mergeSessions(baseSessions, patioRosterSessions(baseSessions)));
      }
      state.allSessions = runtime.parsedScheduleCache.allSessions;
      state.sessions = markRaw(state.allSessions.filter((session) => !isExcludedTeacher(session.placa)));
      runtime.scheduleIndex = createScheduleIndex(state.sessions);
      state.allProfessorOptions = markRaw(professorsOrdenatsAmbLabel(state.allSessions));
      state.resum = {
        ...result.resum,
        sessions: state.sessions.length,
        professors: new Set(state.sessions.map((sessio) => sessio.placa).filter(Boolean)).size,
        dies: Array.from(new Set(state.sessions.map((sessio) => sessio.dia).filter(Boolean))).sort((a, b) => Number(a) - Number(b)),
        hores: orderedHours(state.sessions.map((sessio) => sessio.hora).filter(Boolean)),
      };
      state.resum.franges = state.resum.dies.flatMap((dia) => (
        state.resum.hores
          .filter((hora) => runtime.scheduleIndex.slots.has(`${dia}|${hora}`))
          .map((hora) => ({ key: parser.franjaKey(dia, hora), dia, hora, diaLabel: parser.diaLabel(dia), total: 0 }))
      ));
      applyDefaultGuardiaCodes(result.defaultGuardiaCodes);
      // Només es reinicia el professor triat: la jornada és feina desada.
      if (resetSelection) state.professor = '';
      rebindDayToSchedule();
      renderInitialData();
    } else {
      runtime.parsedScheduleCache = null;
      state.sessions = [];
      state.allSessions = [];
      state.allProfessorOptions = [];
      runtime.teacherAliasesById = new Map();
      state.resum = null;
      runtime.scheduleIndex = createScheduleIndex([]);
      rebindDayToSchedule();
    }

    const warnings = [];
    if (referenceError) warnings.push(`El XML de GestIB no s'ha pogut llegir: ${referenceError}`);
    if (untisError) warnings.push(`El professorat d'Untis no s'ha pogut llegir: ${untisError}`);
    // Fitxers pujats abans que es detectés la codificació: els caràcters perduts
    // no es poden recuperar i cal tornar-los a pujar.
    const damaged = [
      [state.dutiesText, 'GPU001'],
      [state.untisText, 'GPU004'],
      [state.referenceText, 'XML de GestIB'],
    ].filter(([text]) => hasEncodingDamage(text)).map(([, label]) => label);
    if (damaged.length) {
      warnings.push(`${damaged.join(' i ')}: alguns caràcters (Ñ, À, Í...) es van perdre en pujar el fitxer i surten com a «�». Torna'l a pujar des de Configuració.`);
    }
    showError(warnings.join(' '));
  } catch (error) {
    runtime.parsedScheduleCache = null;
    state.sessions = [];
    state.allSessions = [];
    state.allProfessorOptions = [];
    runtime.teacherAliasesById = new Map();
    state.resum = null;
    runtime.scheduleIndex = createScheduleIndex([]);
    state.professor = '';
    // Sense horari, la jornada oberta queda sencera com a absències sense encaixar.
    rebindDayToSchedule();
    showError(friendlyError(error));
  }

  if (renderAfter) render();
}

export function applyDefaultGuardiaCodes(defaultCodes) {
  const candidates = (defaultCodes || []).filter(Boolean);
  if (!candidates.length) return;

  const activityValues = new Set((state.resum?.activitats || []).map((activitat) => activitat.valor));
  const hasValidSelection = Array.from(state.guardiaCodes).some((code) => activityValues.has(code));
  if (hasValidSelection) return;

  state.guardiaCodes = new Set(candidates);
  saveGuardCodes();
}

export async function clearPersistentFiles() {
  if (!state.canWrite || !state.courseId) return;
  const confirmed = window.confirm('Vols eliminar els tres fitxers compartits de guàrdies?');
  if (!confirmed) return;
  try {
    state.persistenceStatus = 'saving';
    await Promise.all(
      ['reference', 'untis', 'duties', 'schedule']
        .map((kind) => deleteGuardiesFile(state.courseId, kind)),
    );
    state.referenceText = '';
    state.referenceName = '';
    state.untisText = '';
    state.untisName = '';
    state.dutiesText = '';
    state.dutiesName = '';
    state.referencia = null;
    state.professoratUntis = null;
    runtime.parsedScheduleCache = null;
    runtime.scheduleIndex = createScheduleIndex([]);
    runtime.cachedAllProfessorIds = null;
    occupationCache.clear();
    occupationByTeacherCache.clear();
    state.sessions = [];
    state.allSessions = [];
    state.allProfessorOptions = [];
    runtime.teacherAliasesById = new Map();
    state.resum = null;
    state.professor = '';
    // La jornada oberta no es toca: es conserva fins que es tornin a pujar els fitxers.
    rebindDayToSchedule();
    state.persistenceStatus = 'ready';
    showError('');
    render();
  } catch (error) {
    state.persistenceStatus = 'error';
    showError(`No s'han pogut eliminar els fitxers. ${friendlyError(error)}`);
    render();
  }
}
