import { defineStore } from 'pinia';

export const GUARD_CODES_STORAGE = 'quota_guardies_lab_codes';

function localDateString(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function loadGuardCodes() {
  try {
    const stored = JSON.parse(localStorage.getItem(GUARD_CODES_STORAGE) || '[]');
    return new Set(Array.isArray(stored) ? stored.filter(Boolean) : []);
  } catch {
    return new Set();
  }
}

export const useGuardiesStore = defineStore('guardies', {
  state: () => ({
    referenceText: '',
    referenceName: '',
    untisText: '',
    untisName: '',
    dutiesText: '',
    dutiesName: '',
    referencia: null,
    professoratUntis: null,
    sessions: [],
    allSessions: [],
    professorOptions: [],
    allProfessorOptions: [],
    teacherDirectory: [],
    excludedTeacherIds: new Set(),
    resum: null,
    patiConfig: null,
    // Curs de la configuració del pati rebuda del servidor ('' fins que arriba).
    patiConfigCourseId: '',
    professor: '',
    date: localDateString(new Date()),
    dayConflict: false,
    conflictRemoteClosed: false,
    guardiaCodes: loadGuardCodes(),
    convivencia: new Map(),
    observationPresets: [],
    absencies: new Map(),
    assignacions: new Map(),
    assignmentSources: new Map(),
    comentaris: new Map(),
    grupsFora: new Set(),
    grupProfessorsFora: new Map(),
    grupProfessorsAlliberats: new Map(),
    partialGroups: new Set(),
    outingAbsenceIds: new Set(),
    // Horari de cada grup de sortida ({ from, to }); sense entrada, tot el dia.
    grupHores: new Map(),
    // Absències d'acompanyant que s'han tret a mà: no es tornen a afegir.
    outingDismissed: new Set(),
    // Absències desades que l'horari carregat no conté (p. ex. després de pujar
    // un GPU001 nou). Es conserven amb la seva assignació i observació perquè cap
    // desament les esborri: id -> { assignment, comment }.
    unmatchedAbsences: new Map(),
    courseId: '',
    courseName: '',
    canWrite: false,
    isAdmin: false,
    canRetards: false,
    teacherView: false,
    adminSection: 'daily',
    teacherSection: 'daily',
    publicDay: null,
    teacherStatsStatus: 'idle',
    contextReady: false,
    authRequired: false,
    viewerName: '',
    // Nom del compte que ha entrat. A la vista Professorat, l'administració pot posar a
    // viewerName el d'un altre docent per veure què li surt («Veure com a»).
    ownViewerName: '',
    // Docent triat a «Veure com a» ('' si l'administració mira la seva pròpia vista).
    viewAsName: '',
    viewerEmail: '',
    persistenceStatus: 'loading',
    dayRevision: 0,
    dayLoaded: false,
    dayPersistenceStatus: 'idle',
    dayStatus: 'draft',
    publishedAt: '',
    updatedAt: '',
    closedAt: '',
    cancelledAssignments: new Set(),
    overriddenCoTeacherAssignments: new Set(),
    guardCounts: new Map(),
    guardHistory: {},
    guardHistoryVersion: 0,
    countedAssignments: [],
    unclosedDays: [],
    // Resum de la jornada per a la capçalera: files que necessiten cobertura.
    coverageSummary: { open: 0, covered: 0, outings: 0 },
    // Full de gestió: el model (hores, files, pati) que calcula main.js i pinta
    // GuardiesCoverageSheet, i les accions que aquest component crida.
    coverageSheet: null,
    sheetActions: null,
    // Accions de l'aplicació (main.js) que criden els components.
    app: null,
    // Senyals: s'incrementen quan acaba de carregar una vista o d'iniciar la sessió.
    viewSettled: 0,
    authSettled: 0,
    // Avís d'error (connexió, permisos, desament…), el mostra GuardiesChrome.
    errorMessage: '',
    // Sortides del dia per a la línia fixa de dalt de la gestió.
    adminOutings: [],
    // Panell esquerre i convivència: models que calcula main.js (horari del professor
    // triat, grups de sortida amb l'alliberat, setmana de convivència) i les accions
    // que criden GuardiesProfessorPanel, GuardiesOutingPanel i GuardiesConvivenciaPanel.
    professorSchedule: null,
    outingPanel: null,
    convivenciaGrid: null,
    panelActions: null,
    // Guardat automàtic aturat per un ritme d'escriptures impropi d'una persona.
    autoSavePaused: false,
    // Avís amb "Desfés" després d'una acció que esborra o canvia molt: { id, message }.
    undoToast: null,
    // Tancament de jornades pendents en curs des de l'avís.
    closingDays: false,
  }),
  actions: {
    clearAbsencePlan() {
      this.absencies.clear();
      this.assignacions.clear();
      this.assignmentSources.clear();
      this.comentaris.clear();
      this.cancelledAssignments.clear();
      this.overriddenCoTeacherAssignments.clear();
      this.outingAbsenceIds.clear();
      this.unmatchedAbsences.clear();
    },
    // Descarta les absències desades que no encaixen amb l'horari carregat.
    discardUnmatchedAbsences() {
      Array.from(this.unmatchedAbsences.keys()).forEach((id) => {
        this.cancelledAssignments.delete(id);
        this.overriddenCoTeacherAssignments.delete(id);
      });
      this.unmatchedAbsences.clear();
    },
    clearGroupsOut() {
      this.grupsFora.clear();
      this.grupProfessorsFora.clear();
      this.grupProfessorsAlliberats.clear();
      this.partialGroups.clear();
      this.outingAbsenceIds.clear();
      this.grupHores.clear();
      this.outingDismissed.clear();
    },
    clearDayContext() {
      this.clearAbsencePlan();
      this.clearGroupsOut();
      this.dayStatus = 'draft';
      this.publishedAt = '';
      this.updatedAt = '';
      this.closedAt = '';
      this.countedAssignments = [];
    },
    changeDate(date) {
      if (!date || date === this.date) return;
      this.date = date;
      this.clearDayContext();
      const url = new URL(window.location.href);
      url.searchParams.set('data', date);
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    },
  },
});
