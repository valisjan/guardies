import { markRaw } from 'vue';
import * as parser from './horariXmlParser.js';
import {
  NEEDS_COVER_STATUSES,
  coverCountLabel,
  coverStateClass,
  currentPublicHourKey,
  renderDayNotice,
  renderOutingsLine,
  renderPublicCoverage,
} from './publicDayRenderer.js';
import { createScheduleIndex } from '../../src/modules/guardies/domain/schedule-index.js';
import { guardHistoryGroups, guardSlotFromAssignment } from '../../src/modules/guardies/domain/guard-history.js';
import { createKeyedRenderer } from '../../src/utils/keyedDom.js';
import { friendlyError } from '../../src/utils/friendlyError.js';
import { decodeUploadedText, hasEncodingDamage } from '../../src/utils/decodeText.js';
import { GUARD_CODES_STORAGE, useGuardiesStore } from './stores/guardies.js';
import {
  classroomPartnerForAbsence,
  completeGuardDutyHours,
  dateForXmlDayInSameWeek,
  hourInOutingWindow,
  groupDaySpan,
  groupTeachingBlocks,
  isTeacherAbsentAtSlot,
  mergeSharedClassroomAbsences,
  minutesFromHour,
  releasedTeachingBlocks,
  studentsReturnToOwnGroup,
  xmlDayForDate,
} from '../../src/modules/guardies/domain/day.js';
import { guardCountForSlot, normalizeGuardCount, teachingDatesBetween } from '../../src/modules/guardies/domain/workflow.js';
import {
  nextTeachingDate,
  nonTeachingReason,
  patioAssignmentsForDate,
} from '../../src/modules/guardies/domain/patio.js';
import { applyPatioZoneOverride } from '../../src/modules/guardies/domain/patio-edit.js';
import { findDirectoryTeacher } from '../../src/modules/guardies/domain/teacherDirectory.js';
import {
  mailDateFields,
  mailHourFields,
  mailId,
  mailPersonNames,
  mailSendAfter,
  newReleasedAssignments,
} from '../../src/modules/guardies/domain/mail.js';
import {
  deleteGuardiesFile,
  getGuardiesContext,
  loadGuardiesData,
  loadGuardiesDay,
  loadGuardiesTeacherDirectory,
  loadUnclosedGuardiesDays,
  mergeGuardiesDayPlan,
  saveGuardiesDay,
  saveGuardiesConvivencia,
  saveGuardiesFile,
  saveGuardiesPatiZoneOverride,
  subscribeGuardiesData,
  subscribeGuardiesStats,
  clearGuardiesContextCache,
  warmGuardiesDay,
  loadGuardiesTeacherSchedule,
  subscribeGuardiesDay,
  subscribeGuardiesPublicView,
  subscribeDirectoryVersion,
  bumpDirectoryVersion,
  transitionGuardiesDay,
  queueGuardiesMails,
} from '../../src/services/guardiesStorage';
import { savePublicGuardiesDay } from '../../src/services/pantallesStorage.js';

(function initGuardiesLab() {
  // Claus de les observacions del pati i de la 7a hora dins de «comments». Firestore
  // rebutja els camps que comencen i acaben amb "__": amb les claus antigues, cap
  // jornada amb aquestes observacions es podia desar. Les antigues només poden
  // quedar en còpies locals que no es van arribar a desar.
  const PATI_COMMENT_KEY = 'pati_observation';
  const PATI_START = '10:45';
  const SEVENTH_COMMENT_KEY = 'seventh_observation';
  // Avís general del dia: el professorat i Pantalles el veuen fix a dalt del full.
  const DAY_NOTICE_KEY = 'day_notice';
  const LEGACY_COMMENT_KEYS = { __pati_observation__: PATI_COMMENT_KEY, __seventh_observation__: SEVENTH_COMMENT_KEY };
  const LEGACY_STORAGE = {
    referenceXml: 'quota_guardies_lab_reference_xml',
    referenceName: 'quota_guardies_lab_reference_name',
    untisText: 'quota_guardies_lab_untis_professorat_text',
    untisName: 'quota_guardies_lab_untis_professorat_name',
    scheduleXml: 'quota_guardies_lab_schedule_xml',
    scheduleName: 'quota_guardies_lab_schedule_name',
    convivencia: 'quota_guardies_lab_convivencia',
  };
  const REMOTE_CACHE_PREFIX = 'quota_guardies_remote_cache:';
  const DAY_CACHE_PREFIX = 'quota_guardies_day_cache:';
  const DRAFT_CACHE_PREFIX = 'guardies_pending_day:';
  const UNCLOSED_CACHE_PREFIX = 'quota_guardies_unclosed_days:';
  const UNCLOSED_CACHE_TTL = 15 * 60 * 1000;
  const VISIBILITY_LISTENER_GRACE = 5 * 60 * 1000;
  const state = useGuardiesStore();
  let daySaveTimer = null;
  let daySaveInFlight = null;
  let navigationInFlight = false;
  // Vista del professorat: dia (curs|data) en què ja s'ha saltat a l'hora en curs.
  let jumpedToCurrentHour = '';
  let lastDaySignature = '';
  let lastRemoteDataSignature = '';
  let lastAppliedConfiguration = null;
  let remoteStatsRevision = 0;
  let remoteConfigurationFromCache = false;
  let unsubscribeGuardiesData = () => {};
  let unsubscribeGuardiesDay = () => {};
  let unsubscribeDirectoryVersion = () => {};
  let directoryReloadPending = false;
  let directoryReloadInFlight = null;
  let watchedDate = '';
  let pendingRemoteDay = null;
  // Signatura de l'estat just després d'una normalització automàtica. Si en el
  // moment d'un conflicte l'estat encara hi coincideix, l'usuari no ha editat res.
  let autoNormalizedSignature = null;
  let autoAdoptTimes = [];
  const AUTO_ADOPT_LIMIT = 3;
  const AUTO_ADOPT_WINDOW = 2 * 60 * 1000;
  let loadedDate = '';
  let dayLoadGeneration = 0;
  let teacherAliasesById = new Map();
  const professorInfoCache = new Map();
  // Mateix ordre que localeCompare('ca', { numeric: true }), sense recrear-lo a cada comparació.
  const catalanCollator = new Intl.Collator('ca', { numeric: true });
  const occupationCache = new Map();
  const occupationByTeacherCache = new Map();
  let parsedScheduleCache = null;
  let scheduleIndex = createScheduleIndex([]);
  let cachedAllProfessorIds = null;
  let coverageDerived = null;
  let lastCoverageView = null;
  let teacherStatsInFlight = null;
  // Escolta del document de recomptes del professorat; null si no és activa.
  let unsubscribeTeacherStats = null;
  let professorResultIndex = -1;
  let bootstrapInFlight = null;
  let bootstrapRetryTimer = null;
  let bootstrapRetryAttempt = 0;
  // Un reintent o una reconnexió amb la pestanya oculta s'aplaça fins que torni a ser visible.
  let bootstrapDeferredUntilVisible = false;
  // Canvi de vista demanat mentre una arrencada encara és en curs.
  let viewNavigationPending = false;
  // Sense data a la URL, la primera càrrega obre el primer dia lectiu.
  let automaticInitialDate = true;
  // Declarades aquí perquè l'arrencada (síncrona al començament) ja les fa servir.
  let pendingUndo = null;
  let undoCounter = 0;
  let recentDaySaves = [];
  // Curs dels fitxers d'horari que hi ha a l'estat, per reutilitzar-los entre vistes.
  let scheduleTextsCourseId = '';
  let visibilityResumeInFlight = null;
  let visibilityStopTimer = null;
  let remoteListenersSuspended = false;
  let lastPublicDaySignature = '';
  let publicDaySavePending = false;
  let publicRepairInFlight = null;

  function handleOnline() {
    if (['error', 'stale'].includes(state.persistenceStatus) || ['error', 'stale'].includes(state.dayPersistenceStatus)) bootstrapWhenVisible();
  }

  function bootstrapWhenVisible() {
    if (document.hidden) {
      bootstrapDeferredUntilVisible = true;
      return;
    }
    bootstrap();
  }

  function stopRemoteListeners() {
    releaseTeacherStats();
    unsubscribeGuardiesData();
    unsubscribeGuardiesDay();
    unsubscribeDirectoryVersion();
    unsubscribeGuardiesData = () => {};
    unsubscribeGuardiesDay = () => {};
    unsubscribeDirectoryVersion = () => {};
    remoteListenersSuspended = true;
  }

  const el = {
    error: document.getElementById('error-box'),
    empty: document.getElementById('empty-state'),
    workspace: document.getElementById('workspace'),
    statSessions: document.getElementById('stat-sessions'),
    statProfessors: document.getElementById('stat-professors'),
    statGrups: document.getElementById('stat-grups'),
    statActivitats: document.getElementById('stat-activitats'),
    statReference: document.getElementById('stat-reference'),
    professorSelect: document.getElementById('professor-select'),
    professorSearch: document.getElementById('professor-search'),
    professorResults: document.getElementById('professor-results'),
    selectedProfessorLabel: document.getElementById('selected-professor-label'),
    scheduleTitle: document.getElementById('schedule-title'),
    addAllHours: document.getElementById('add-all-hours'),
    clearMissing: document.getElementById('clear-missing'),
    printDateLabel: document.getElementById('print-date-label'),
    scheduleGrid: document.getElementById('schedule-grid'),
    coverageList: document.getElementById('coverage-list'),
    outingsLine: document.getElementById('outings-line'),
    groupSearch: document.getElementById('group-search'),
    selectedGroups: document.getElementById('selected-groups'),
    releasedCount: document.getElementById('released-count'),
    releasedList: document.getElementById('released-list'),
    clearGroups: document.getElementById('clear-groups'),
  };
  const patchCoverage = createKeyedRenderer(el.coverageList);
  const boundCoverageControls = new WeakSet();

  window.addEventListener('guardies:upload-file', (event) => {
    onUploadFile(event.detail?.file, event.detail?.kind);
  });
  window.addEventListener('guardies:remove-file', (event) => {
    removeUploadedFile(event.detail?.kind);
  });
  window.addEventListener('guardies:clear-files', clearPersistentFiles);
  window.addEventListener('guardies:auth-changed', () => {
    clearGuardiesContextCache();
    bootstrap();
  });
  window.addEventListener('guardies:navigate-view', navigateView);
  window.addEventListener('popstate', handlePopState);
  window.addEventListener('guardies:retry-connection', bootstrap);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  // Resum de les guàrdies pròpies: cada una porta a la seva hora.
  el.coverageList.addEventListener('click', (event) => {
    const link = event.target.closest('[data-public-jump]');
    if (!link) return;
    event.preventDefault();
    scrollPublicHourIntoView(link.dataset.publicJump);
  });
  // Vista del professorat: l'hora en curs es destaca i canvia sola amb el rellotge.
  window.setInterval(() => {
    if (state.contextReady && !state.canWrite && state.publicDay && !document.hidden) render();
  }, 60_000);
  window.addEventListener('guardies:pati-updated', () => parseStoredData({ resetSelection: false }));
  window.addEventListener('guardies:convivencia-ready', renderConvivenciaAdmin);
  window.addEventListener('guardies:clear-convivencia', async () => {
    if (!state.canWrite) return;
    state.convivencia.clear();
    await saveConvivencia();
    renderConvivenciaAdmin();
    commitCoverageEdit();
  });
  window.addEventListener('guardies:exclusions-updated', async () => {
    parseStoredData({ resetSelection: false });
    await activateGuardiesDay(state.date);
    render();
  });
  window.addEventListener('guardies:day-action', (event) => changeDayStatus(event.detail?.action));
  window.addEventListener('guardies:auto-assign', autoAssignCoverage);
  window.addEventListener('guardies:apply-absence-range', (event) => applyAbsenceRange(event.detail));
  window.addEventListener('guardies:apply-outing-range', (event) => applyOutingRange(event.detail));
  el.professorSelect.addEventListener('change', () => {
    selectProfessor(el.professorSelect.value);
  });
  el.professorSearch.addEventListener('input', () => {
    professorResultIndex = 0;
    renderProfessorResults(el.professorSearch.value);
  });
  el.professorSearch.addEventListener('keydown', (event) => {
    const buttons = Array.from(el.professorResults.querySelectorAll('[data-professor]'));
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!buttons.length) return;
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      professorResultIndex = (professorResultIndex + direction + buttons.length) % buttons.length;
      highlightProfessorResult(buttons);
      return;
    }
    if (event.key === 'Enter') {
      const selected = buttons[professorResultIndex] || buttons[0];
      if (!selected) return;
      event.preventDefault();
      selectProfessor(selected.dataset.professor);
      return;
    }
    if (event.key === 'Escape') {
      professorResultIndex = -1;
      el.professorResults.innerHTML = '';
      el.professorSearch.setAttribute('aria-expanded', 'false');
    }
  });
  el.professorSearch.addEventListener('focus', () => {
    if (el.professorSearch.value === labelProfessor(state.professor)) {
      el.professorSearch.value = '';
    }
    renderProfessorResults(el.professorSearch.value);
  });
  el.addAllHours.addEventListener('click', () => {
    if (state.dayStatus === 'closed') return;
    addAllCurrentProfessorAbsences();
    commitCoverageEdit({ renderAll: true });
  });
  el.clearMissing.addEventListener('click', () => {
    if (state.dayStatus === 'closed') return;
    clearCurrentProfessorAbsences();
    commitCoverageEdit({ renderAll: true });
  });
  el.groupSearch.addEventListener('change', () => {
    const codi = el.groupSearch.value;
    if (codi) addGroupOut(codi);
  });
  el.clearGroups.addEventListener('click', () => {
    if (!state.canWrite || state.dayStatus === 'closed') return;
    state.grupsFora.clear();
    state.grupProfessorsFora.clear();
    state.grupProfessorsAlliberats.clear();
    state.partialGroups.clear();
    state.grupHores.clear();
    state.outingDismissed.clear();
    // Sense acompanyants, les seves absències marxen amb la cobertura i l'observació.
    syncOutingAbsences();
    renderGroupPicker();
    commitCoverageEdit();
    renderReleasedList();
  });

  setupIntakeAccordion();
  window.addEventListener('guardies:legacy-render', async (event) => {
    if (event.detail?.reloadDay) await activateGuardiesDay(state.date);
    render();
  });
  window.addEventListener('guardies:day-edited', () => commitCoverageEdit({ renderAll: true }));
  window.addEventListener('guardies:change-date', (event) => requestDateChange(event.detail?.date));
  window.addEventListener('guardies:load-teacher-stats', ensureTeacherStatistics);
  window.addEventListener('guardies:release-teacher-stats', releaseTeacherStats);
  window.addEventListener('guardies:resolve-conflict', (event) => resolveDayConflict(event.detail?.choice));
  window.addEventListener('guardies:resume-autosave', resumeAutoSave);
  window.addEventListener('guardies:undo', applyUndo);
  window.addEventListener('guardies:close-days', (event) => closeUnclosedDays(event.detail?.dates || []));
  window.addEventListener('guardies:dismiss-undo', clearUndo);
  window.addEventListener('guardies:restore-day-version', (event) => restoreDayVersion(event.detail?.version));

  // Canvis de dia que demana l'usuari (fletxes, calendari, «Avui»). Si la jornada
  // està ocupada (desant, publicant, canviant de dia o tancant jornades), la petició
  // no es perd: es fa quan queda lliure, i si se n'acumulen, només la darrera.
  let requestedDate = '';
  let requestedDateTimer = null;

  function requestDateChange(date) {
    if (!date) return;
    requestedDate = date;
    drainDateRequest();
  }

  function drainDateRequest() {
    window.clearTimeout(requestedDateTimer);
    if (!requestedDate) return;
    if (navigationInFlight || state.closingDays) {
      requestedDateTimer = window.setTimeout(drainDateRequest, 150);
      return;
    }
    const date = requestedDate;
    requestedDate = '';
    navigateToDate(date);
  }

  async function navigateToDate(date) {
    if (!date || date === state.date || navigationInFlight) return;
    navigationInFlight = true;
    try {
      await persistDayNow();
      clearUndo();
      state.changeDate(date);
      await activateGuardiesDay(date);
      render();
    } catch (error) {
      state.dayPersistenceStatus = 'error';
      showError(`No s'ha pogut guardar la jornada. ${friendlyError(error)}`);
    } finally {
      navigationInFlight = false;
    }
  }
  window.addEventListener('guardies:reload-directory', async () => {
    if (!state.canWrite || !state.courseId) return;
    try {
      await bumpDirectoryVersion(state.courseId, state.viewerEmail);
      await reloadTeacherDirectory();
      showError('');
    } catch (error) {
      showError(`No s'ha pogut actualitzar el directori. ${friendlyError(error)}`);
    }
  });

  window.addEventListener('beforeunload', (event) => {
    if (!hasUnsavedDay() && !daySaveInFlight && !publicDaySavePending) return;
    stashDayDraft();
    event.preventDefault();
    event.returnValue = '';
  });
  window.addEventListener('online', handleOnline);
  bootstrap();

  // Guàrdies i Professorat són la mateixa aplicació: canviar de vista torna a
  // arrencar les dades sense recarregar la pàgina. Si ja n'hi ha una en curs,
  // en acabar s'arrenca la vista que indiqui la URL en aquell moment.
  function navigateView() {
    if (bootstrapInFlight) {
      viewNavigationPending = true;
      return;
    }
    bootstrap();
  }

  function syncViewUrl() {
    const url = new URL(window.location.href);
    if (state.teacherView && state.isAdmin) url.searchParams.set('vista', 'professor');
    else url.searchParams.delete('vista');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }

  // Un dissabte o un festiu, el dia d'avui no té guàrdies: el professorat veuria
  // "Jornada encara no publicada". Només s'aplica a la primera càrrega sense
  // data a la URL; el botó Avui continua portant al dia d'avui.
  function applyAutomaticInitialDate() {
    if (!automaticInitialDate) return;
    automaticInitialDate = false;
    const next = nextTeachingDate(localDateString(new Date()), state.patiConfig);
    if (next && next !== state.date) state.changeDate(next);
  }

  function handlePopState() {
    const search = new URLSearchParams(window.location.search);
    const teacherView = search.get('vista') === 'professor' || !state.isAdmin;
    const requestedCourse = search.get('curs');
    if (teacherView !== state.teacherView || (requestedCourse && requestedCourse !== state.courseId)) {
      navigateView();
      return;
    }
    const date = search.get('data');
    if (date && date !== state.date) navigateToDate(date);
  }

  function bootstrap() {
    bootstrapDeferredUntilVisible = false;
    if (bootstrapRetryTimer) {
      window.clearTimeout(bootstrapRetryTimer);
      bootstrapRetryTimer = null;
    }
    if (bootstrapInFlight) return bootstrapInFlight;
    bootstrapInFlight = bootstrapInternal().finally(() => {
      bootstrapInFlight = null;
      window.dispatchEvent(new CustomEvent('guardies:view-settled'));
      if (viewNavigationPending) {
        viewNavigationPending = false;
        bootstrap();
        return;
      }
      if (state.persistenceStatus === 'error' && !state.authRequired) scheduleBootstrapRetry();
    });
    return bootstrapInFlight;
  }

  async function bootstrapInternal() {
    if (state.contextReady && state.dayLoaded && state.canWrite) {
      try {
        await persistDayNow();
      } catch (error) {
        state.dayPersistenceStatus = 'error';
        showError(`No s'ha pogut guardar la jornada. ${friendlyError(error)}`);
        // La vista no canvia per no perdre els canvis: la URL ha de continuar indicant-la.
        syncViewUrl();
        return;
      }
    }
    releaseTeacherStats();
    unsubscribeGuardiesData();
    unsubscribeGuardiesDay();
    unsubscribeDirectoryVersion();
    unsubscribeDirectoryVersion = () => {};
    // L'arrencada torna a obrir totes les escoltes.
    remoteListenersSuspended = false;
    // La jornada comença de zero: l'estat de la vista anterior (p. ex. la
    // jornada pública del professorat) no es pot prendre per canvis locals i
    // desar-se sobre la jornada compartida. Els canvis reals ja s'han desat a dalt.
    clearTimeout(daySaveTimer);
    clearUndo();
    state.dayLoaded = false;
    loadedDate = '';
    lastDaySignature = '';
    autoNormalizedSignature = null;
    pendingRemoteDay = null;
    state.publicDay = null;
    state.clearDayContext();
    directoryReloadPending = false;
    state.contextReady = false;
    state.authRequired = false;
    state.persistenceStatus = 'loading';
    state.teacherDirectory = [];
    professorInfoCache.clear();
    state.unclosedDays = [];
    state.guardCounts = new Map();
    const search = new URLSearchParams(window.location.search);
    state.teacherView = search.get('vista') === 'professor';
    let releaseWarmDay = () => {};
    render();
    try {
      const requestedCourseId = search.get('curs') || '';
      const requestedDate = search.get('data') || '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
        state.changeDate(requestedDate);
        automaticInitialDate = false;
      }
      const context = await getGuardiesContext(requestedCourseId, {
        teacherView: search.get('vista') === 'professor',
      });
      state.courseId = context.course.id;
      state.courseName = context.course.name;
      state.canWrite = context.canWrite;
      state.isAdmin = context.isAdmin;
      state.canRetards = Boolean(context.canRetards);
      state.teacherView = context.teacherView;
      state.viewerName = context.user?.displayName || '';
      state.ownViewerName = state.viewerName;
      state.viewAsName = '';
      state.viewerEmail = context.user?.email || '';
      state.authRequired = false;
      if (!state.canWrite) {
        state.sessions = [];
        state.allSessions = [];
        state.professorOptions = [];
        state.teacherStatsStatus = 'idle';
        state.persistenceStatus = 'ready';
        applyAutomaticInitialDate();
        await activateGuardiesDay(state.date);
        state.contextReady = true;
        bootstrapRetryAttempt = 0;
        render();
        window.dispatchEvent(new CustomEvent('guardies:auth-ready'));
        if (['stats', 'mine'].includes(state.teacherSection)) ensureTeacherStatistics();
        return;
      }
      let remoteData;
      let usingCachedData = false;
      // La jornada es demana ja, en paral·lel amb la configuració. La data
      // provisional només pot canviar per un festiu propi del centre.
      releaseWarmDay = warmGuardiesDay(
        state.courseId,
        automaticInitialDate ? nextTeachingDate(localDateString(new Date()), state.patiConfig) : state.date,
      );
      try {
        remoteData = await subscribeToRemoteData({ initial: true });
      } catch (error) {
        remoteData = loadCachedRemoteData(state.courseId);
        if (!remoteData) throw error;
        usingCachedData = true;
        showError('No s\'ha pogut connectar amb Quota. Es mostren les últimes dades guardades; es reintentarà la connexió automàticament.');
      }
      if (!usingCachedData) remoteData = await migrateLegacyData(remoteData);
      applyRemoteData(remoteData);
      lastRemoteDataSignature = remoteDataSignature(remoteData);
      state.guardCounts = new Map(Object.entries(remoteData.stats?.counts || {}));
      state.guardHistory = remoteData.stats?.guardHistory || {};
      state.guardHistoryVersion = Number(remoteData.stats?.guardHistoryVersion) || 0;
      state.persistenceStatus = usingCachedData || remoteConfigurationFromCache ? 'stale' : 'ready';
      const adminPanel = document.getElementById('admin-panel');
      if (adminPanel) adminPanel.open = false;
      parseStoredData({ resetSelection: true });
      applyAutomaticInitialDate();
      await activateGuardiesDay(state.date);
      releaseWarmDay();
      state.contextReady = true;
      bootstrapRetryAttempt = 0;
      render();
      window.dispatchEvent(new CustomEvent('guardies:auth-ready'));
      loadBootstrapAuxiliaryData(state.courseId, remoteData.stats || { counts: {} }).catch(() => {});
    } catch (error) {
      releaseWarmDay();
      state.persistenceStatus = 'error';
      state.contextReady = true;
      state.authRequired = String(error?.message || error).includes('Inicia sessió');
      showError(state.authRequired ? '' : friendlyError(error));
      render();
      window.dispatchEvent(new CustomEvent('guardies:auth-ready'));
    }
  }

  async function loadBootstrapAuxiliaryData(courseId, stats) {
    const statsRevision = remoteStatsRevision;
    const cachedUnclosedDays = state.canWrite ? loadCachedUnclosedDays(courseId) : null;
    const [teacherDirectory, unclosedDays] = await Promise.all([
      state.canWrite
        ? loadGuardiesTeacherDirectory(courseId).catch(() => [])
        : Promise.resolve([]),
      state.canWrite
        ? cachedUnclosedDays
          ? Promise.resolve(cachedUnclosedDays)
          : loadGuardiesUnclosedDaysAndCache(courseId).catch(() => state.unclosedDays)
        : Promise.resolve([]),
    ]);
    if (courseId !== state.courseId) return;
    state.teacherDirectory = teacherDirectory;
    professorInfoCache.clear();
    state.unclosedDays = unclosedDays;
    if (statsRevision === remoteStatsRevision) {
      state.guardCounts = new Map(Object.entries(stats.counts || {}));
      state.guardHistory = stats.guardHistory || {};
      state.guardHistoryVersion = Number(stats.guardHistoryVersion) || 0;
    }
    render();
  }

  function loadCachedUnclosedDays(courseId) {
    try {
      const cached = JSON.parse(localStorage.getItem(`${UNCLOSED_CACHE_PREFIX}${courseId}`) || 'null');
      if (!cached || !Array.isArray(cached.days) || Date.now() - Number(cached.cachedAt) > UNCLOSED_CACHE_TTL) return null;
      return cached.days;
    } catch {
      return null;
    }
  }

  async function loadGuardiesUnclosedDaysAndCache(courseId) {
    const days = await loadUnclosedGuardiesDays(courseId, localDateString(new Date()));
    saveCachedUnclosedDays(courseId, days);
    return days;
  }

  function saveCachedUnclosedDays(courseId, days) {
    try {
      localStorage.setItem(`${UNCLOSED_CACHE_PREFIX}${courseId}`, JSON.stringify({ days, cachedAt: Date.now() }));
    } catch {
      // Local cache is optional and must never block the bootstrap.
    }
  }

  function scheduleBootstrapRetry() {
    if (bootstrapRetryTimer || bootstrapInFlight || state.authRequired) return;
    const delays = [10000, 30000, 60000, 120000];
    const delay = delays[Math.min(bootstrapRetryAttempt, delays.length - 1)];
    bootstrapRetryAttempt += 1;
    bootstrapRetryTimer = window.setTimeout(() => {
      bootstrapRetryTimer = null;
      bootstrapWhenVisible();
    }, delay);
  }

  function handleVisibilityChange() {
    if (document.hidden) {
      if (visibilityStopTimer) window.clearTimeout(visibilityStopTimer);
      visibilityStopTimer = window.setTimeout(() => {
        visibilityStopTimer = null;
        if (document.hidden) stopRemoteListeners();
      }, VISIBILITY_LISTENER_GRACE);
      return;
    }
    if (visibilityStopTimer) {
      window.clearTimeout(visibilityStopTimer);
      visibilityStopTimer = null;
    }
    if (bootstrapDeferredUntilVisible) {
      bootstrap();
      return;
    }
    if (!state.contextReady || !state.courseId || visibilityResumeInFlight) return;
    if (!remoteListenersSuspended) return;
    visibilityResumeInFlight = (async () => {
      if (directoryReloadPending) {
        directoryReloadPending = false;
        await reloadTeacherDirectory();
      }
      if (state.canWrite) subscribeToRemoteData();
      else if (state.teacherStatsStatus === 'ready') watchTeacherStats().catch(() => {});
      await activateGuardiesDay(state.date, { preserveCurrent: true });
      remoteListenersSuspended = false;
    })().catch(() => {}).finally(() => {
      visibilityResumeInFlight = null;
    });
  }

  function loadJson(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback));
    } catch {
      return fallback;
    }
  }

  function convivenciaFromObject(raw = {}) {
    return new Map(Object.entries(raw)
      .map(([key, values]) => [key, new Set(Array.isArray(values) ? values.filter(Boolean) : [])]));
  }

  function storageGet(key, fallback) {
    try {
      return localStorage.getItem(key) || fallback;
    } catch {
      return fallback;
    }
  }

  function storageSet(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (error) {
      showError(`No s'ha pogut guardar la preferència local. ${friendlyError(error)}`);
      return false;
    }
  }

  function storageRemove(keys) {
    keys.forEach((key) => {
      try {
        localStorage.removeItem(key);
      } catch {
        // Ignorem errors de neteja local: la pantalla es torna a renderitzar igualment.
      }
    });
  }

  function legacyData() {
    return {
      files: {
        reference: {
          text: storageGet(LEGACY_STORAGE.referenceXml, ''),
          name: storageGet(LEGACY_STORAGE.referenceName, ''),
        },
        untis: {
          text: storageGet(LEGACY_STORAGE.untisText, ''),
          name: storageGet(LEGACY_STORAGE.untisName, ''),
        },
      },
      convivencia: loadJson(LEGACY_STORAGE.convivencia, {}),
    };
  }

  async function migrateLegacyData(remoteData) {
    const legacy = legacyData();
    const hasLegacyFiles = Object.values(legacy.files).some((file) => file.text);
    const hasLegacyConvivencia = Object.keys(legacy.convivencia).length > 0;
    if (!state.canWrite || (!hasLegacyFiles && !hasLegacyConvivencia)) return remoteData;

    state.persistenceStatus = 'saving';
    for (const kind of ['reference', 'untis']) {
      const legacyFile = legacy.files[kind];
      if (!remoteData.files[kind] && legacyFile.text) {
        await saveGuardiesFile(state.courseId, kind, legacyFile.text, legacyFile.name);
      }
    }
    if (!Object.keys(remoteData.convivencia || {}).length && hasLegacyConvivencia) {
      await saveGuardiesConvivencia(state.courseId, legacy.convivencia);
    }
    storageRemove(Object.values(LEGACY_STORAGE));
    return { ...(await loadGuardiesData(state.courseId)), stats: remoteData.stats };
  }

  function applyRemoteData(remoteData) {
    const { stats: ignoredStats, ...configuration } = remoteData;
    scheduleTextsCourseId = state.courseId;
    lastAppliedConfiguration = configuration;
    const reference = remoteData.files.reference;
    const untis = remoteData.files.untis;
    state.referenceText = reference?.text || '';
    state.referenceName = reference?.name || '';
    state.untisText = untis?.text || '';
    state.untisName = untis?.name || '';
    state.dutiesText = remoteData.files.duties?.text || '';
    state.dutiesName = remoteData.files.duties?.name || '';
    state.convivencia = convivenciaFromObject(remoteData.convivencia);
    state.patiConfig = remoteData.pati || null;
    state.patiConfigCourseId = state.courseId;
    state.observationPresets = remoteData.observationPresets || [];
    state.excludedTeacherIds = new Set(remoteData.excludedTeacherIds || []);
    const hasFiles = Object.values(remoteData.files || {}).some((file) => file?.text);
    if (hasFiles && state.courseId) storageSet(
      `${REMOTE_CACHE_PREFIX}${state.courseId}`,
      JSON.stringify({ ...configuration, cachedAt: new Date().toISOString() }),
    );
  }

  function loadCachedRemoteData(courseId) {
    if (!courseId) return null;
    try {
      const raw = localStorage.getItem(`${REMOTE_CACHE_PREFIX}${courseId}`);
      if (!raw) return null;
      const cached = JSON.parse(raw);
      return cached?.files ? cached : null;
    } catch {
      return null;
    }
  }

  function remoteDataSignature(remoteData) {
    return JSON.stringify({
      files: remoteData.files || {},
      convivencia: remoteData.convivencia || {},
      pati: remoteData.pati || null,
      observationPresets: remoteData.observationPresets || [],
      excludedTeacherIds: remoteData.excludedTeacherIds || [],
      counts: remoteData.stats?.counts || {},
      guardHistory: remoteData.stats?.guardHistory || {},
      guardHistoryVersion: remoteData.stats?.guardHistoryVersion || 0,
    });
  }

  async function reloadTeacherDirectory() {
    if (!state.courseId) return;
    if (directoryReloadInFlight) return directoryReloadInFlight;
    directoryReloadInFlight = loadGuardiesTeacherDirectory(state.courseId)
      .then((directory) => {
        state.teacherDirectory = directory;
        professorInfoCache.clear();
      })
      .catch(() => {
        // Keep the previous directory if the reload fails.
      })
      .finally(() => {
        directoryReloadInFlight = null;
      });
    return directoryReloadInFlight;
  }

  function subscribeToRemoteData({ initial = false } = {}) {
    const courseId = state.courseId;
    remoteConfigurationFromCache = false;
    let resolveInitial;
    let rejectInitial;
    let initialPending = initial;
    const ready = initial ? new Promise((resolve, reject) => { resolveInitial = resolve; rejectInitial = reject; }) : null;
    unsubscribeGuardiesData();
    unsubscribeDirectoryVersion();
    unsubscribeDirectoryVersion = state.canWrite
      ? subscribeDirectoryVersion(state.courseId, () => {
        if (document.hidden) {
          directoryReloadPending = true;
        } else {
          reloadTeacherDirectory();
        }
      })
      : () => {};
    unsubscribeGuardiesData = subscribeGuardiesData(state.courseId, async (remoteData) => {
      if (courseId !== state.courseId) return;
      if (initialPending) {
        initialPending = false;
        resolveInitial(remoteData);
        return;
      }
      const signature = remoteDataSignature(remoteData);
      if (signature === lastRemoteDataSignature) {
        if (!remoteConfigurationFromCache && ['stale', 'error'].includes(state.persistenceStatus)) {
          state.persistenceStatus = 'ready';
          showError('');
          render();
        }
        return;
      }
      const filesChanged = state.referenceText !== (remoteData.files.reference?.text || '')
        || state.untisText !== (remoteData.files.untis?.text || '')
        || state.dutiesText !== (remoteData.files.duties?.text || '');
      const previousExclusions = JSON.stringify(Array.from(state.excludedTeacherIds).sort());
      const previousPatioRoster = patioRosterSignature();
      const settingsSignature = (data) => JSON.stringify({
        convivencia: data?.convivencia, pati: data?.pati,
        observationPresets: data?.observationPresets,
        excludedTeacherIds: data?.excludedTeacherIds,
        names: ['reference', 'untis', 'duties'].map((kind) => data?.files?.[kind]?.name),
      });
      const configurationChanged = filesChanged
        || settingsSignature(lastAppliedConfiguration) !== settingsSignature(remoteData);
      lastRemoteDataSignature = signature;
      if (configurationChanged) applyRemoteData(remoteData);
      remoteStatsRevision += 1;
      state.guardCounts = new Map(Object.entries(remoteData.stats?.counts || {}));
      state.guardHistory = remoteData.stats?.guardHistory || state.guardHistory || {};
      state.guardHistoryVersion = Number(remoteData.stats?.guardHistoryVersion) || state.guardHistoryVersion || 0;
      if (filesChanged
        || previousExclusions !== JSON.stringify(Array.from(state.excludedTeacherIds).sort())
        || previousPatioRoster !== patioRosterSignature()) {
        parseStoredData({ resetSelection: false, renderAfter: false });
      }
      if (state.canWrite && filesChanged && daySignature() === lastDaySignature) {
        await hydrateGuardiesDay(state.date);
      }
      state.persistenceStatus = remoteConfigurationFromCache ? 'stale' : 'ready';
      if (configurationChanged) commitAutomaticCoverage({ renderAll: true });
      else if (state.canWrite && state.contextReady && state.dayLoaded) renderCoverage();
    }, (error) => {
      if (initialPending) { initialPending = false; rejectInitial(error); }
      state.persistenceStatus = 'error';
      showError(`No s'han pogut sincronitzar les dades. ${friendlyError(error)}`);
    }, { iosPollInterval: 5 * 60 * 1000, onMetadata: (metadata) => {
      if (courseId !== state.courseId) return;
      remoteConfigurationFromCache = metadata.fromCache || metadata.hasPendingWrites;
      if (remoteConfigurationFromCache) return;
      if (state.persistenceStatus === 'stale') state.persistenceStatus = 'ready';
    } });
    return ready;
  }

  // El recompte del professorat llegeix l'horari una vegada per sessió i
  // només escolta el document de recomptes mentre la pestanya és visible.
  async function ensureTeacherStatistics() {
    if (state.canWrite || !state.courseId) return;
    if (teacherStatsInFlight) return teacherStatsInFlight;
    if (state.teacherStatsStatus === 'ready') {
      watchTeacherStats().catch(() => {});
      return;
    }
    const courseId = state.courseId;
    state.teacherStatsStatus = 'loading';
    teacherStatsInFlight = (async () => {
      try {
        // Si la vista de guàrdies ja ha carregat els fitxers d'aquest curs, no
        // cal tornar-los a llegir: el processament també es reutilitza.
        if (scheduleTextsCourseId !== courseId || !state.dutiesText) {
          const schedule = await loadGuardiesTeacherSchedule(courseId);
          if (courseId !== state.courseId || state.canWrite) return;
          state.referenceText = schedule.files.reference?.text || '';
          state.referenceName = schedule.files.reference?.name || '';
          state.untisText = schedule.files.untis?.text || '';
          state.untisName = schedule.files.untis?.name || '';
          state.dutiesText = schedule.files.duties?.text || '';
          state.dutiesName = schedule.files.duties?.name || '';
          state.excludedTeacherIds = new Set(schedule.excludedTeacherIds || []);
          // El torn de pati entra a l'horari (sessions PATI) i a «Les meves guàrdies».
          if (schedule.pati) state.patiConfig = schedule.pati;
          scheduleTextsCourseId = courseId;
        }
        parseStoredData({ resetSelection: false, renderAfter: false });
        await watchTeacherStats();
        if (courseId !== state.courseId) return;
        state.teacherStatsStatus = 'ready';
        state.persistenceStatus = 'ready';
      } catch (error) {
        if (courseId !== state.courseId) return;
        releaseTeacherStats();
        state.teacherStatsStatus = 'error';
        showError(`No s'ha pogut carregar el recompte. ${friendlyError(error)}`);
      }
    })().finally(() => { teacherStatsInFlight = null; });
    return teacherStatsInFlight;
  }

  // Resol amb la primera lectura de recomptes perquè la pantalla no mostri
  // zeros provisionals. Si l'escolta ja és activa, no en crea cap altra.
  function watchTeacherStats() {
    if (state.canWrite || !state.courseId || !['stats', 'mine'].includes(state.teacherSection) || unsubscribeTeacherStats) {
      return Promise.resolve();
    }
    const courseId = state.courseId;
    let settle = null;
    const first = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    const finishFirst = (error) => {
      if (!settle) return;
      const { resolve, reject } = settle;
      settle = null;
      if (error) reject(error); else resolve();
    };
    let stop = () => {};
    const release = () => {
      if (unsubscribeTeacherStats === release) unsubscribeTeacherStats = null;
      stop();
      // Sortir de la pestanya abans de la primera lectura no ha de deixar la
      // càrrega pendent per sempre.
      finishFirst();
    };
    unsubscribeTeacherStats = release;
    stop = subscribeGuardiesStats(courseId, (stats) => {
      if (courseId !== state.courseId || unsubscribeTeacherStats !== release) return;
      state.guardCounts = new Map(Object.entries(stats?.counts || {}));
      state.guardHistory = stats?.guardHistory || {};
      state.guardHistoryVersion = Number(stats?.guardHistoryVersion) || 0;
      finishFirst();
    }, (error) => {
      // Una escolta amb error ja no rep canvis: s'allibera perquè es pugui tornar a obrir.
      if (unsubscribeTeacherStats === release) unsubscribeTeacherStats = null;
      stop();
      if (settle) { finishFirst(error); return; }
      if (courseId === state.courseId) showError(`No s'ha pogut actualitzar el recompte. ${friendlyError(error)}`);
    });
    return first;
  }

  function releaseTeacherStats() {
    if (unsubscribeTeacherStats) unsubscribeTeacherStats();
  }

  function serializableDay() {
    const assignments = {};
    const comments = {};
    const groupTeachers = {};
    const groupReleasedTeachers = {};
    state.assignacions.forEach((teacherId, absenceId) => {
      assignments[absenceId] = {
        teacherId,
        source: state.assignmentSources.get(absenceId) || 'other',
      };
    });
    state.comentaris.forEach((comment, absenceId) => { comments[absenceId] = comment; });
    // Les absències que l'horari carregat no conté es desen tal com van arribar.
    state.unmatchedAbsences.forEach(({ assignment, comment }, absenceId) => {
      if (assignment) assignments[absenceId] = typeof assignment === 'object' ? { ...assignment } : assignment;
      if (comment) comments[absenceId] = comment;
    });
    state.grupProfessorsFora.forEach((teachers, groupId) => {
      groupTeachers[groupId] = Array.from(teachers).filter(Boolean).sort();
    });
    state.grupProfessorsAlliberats.forEach((teachers, groupId) => {
      groupReleasedTeachers[groupId] = Array.from(teachers).filter(Boolean).sort();
    });
    // Claus ordenades: la mateixa jornada dona sempre la mateixa signatura.
    const sortedKeys = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
    const groupHours = {};
    state.grupHores.forEach((window, groupId) => {
      if (state.grupsFora.has(groupId) && window?.from && window?.to) groupHours[groupId] = { from: window.from, to: window.to };
    });
    const outingDismissed = Array.from(state.outingDismissed).sort();
    return {
      status: state.dayStatus,
      absenceIds: Array.from(new Set([...state.absencies.keys(), ...state.unmatchedAbsences.keys()])).sort(),
      assignments: sortedKeys(assignments),
      comments: sortedKeys(comments),
      groupsOut: Array.from(state.grupsFora).filter(Boolean).sort(),
      groupTeachers,
      groupReleasedTeachers,
      partialGroups: Array.from(state.partialGroups).sort(),
      outingAbsenceIds: Array.from(state.outingAbsenceIds).sort(),
      // Només amb contingut: les jornades sense horaris de sortida es desen com sempre.
      ...(Object.keys(groupHours).length ? { groupHours: sortedKeys(groupHours) } : {}),
      ...(outingDismissed.length ? { outingDismissed } : {}),
      cancelledAssignments: Array.from(state.cancelledAssignments).sort(),
      overriddenCoTeacherAssignments: Array.from(state.overriddenCoTeacherAssignments).sort(),
      publishedAt: state.publishedAt,
      closedAt: state.closedAt,
      countedAssignments: state.countedAssignments,
    };
  }

  function publicGuardiesDay() {
    const selected = selectedAbsenceItems();
    // Les classes d'un grup que és fora no es fan: al professorat i a les pantalles no cal mostrar-les.
    const completeOut = completeGroupsOut();
    const coverageItems = mergeSharedClassroomAbsences({ sessions: state.sessions, absences: selected })
      .filter((item) => !classWithGroupsOut(item, completeOut));
    const byHour = new Map(groupBySession(coverageItems).map((group) => [group.hora, group.items]));
    const patioAssignments = state.patiConfig && !nonTeachingReason(state.date, state.patiConfig)
      ? patioAssignmentsForDate(state.date, state.patiConfig)
        .filter((assignment) => !isExcludedTeacher(assignment.teacherId))
      : [];
    const patioObservation = state.comentaris.get(PATI_COMMENT_KEY) || '';
    const day = diaXmlSeleccionat();
    const dayHours = hoursForSelectedDay();
    const seventhHour = dayHours.filter((hour) => hour !== 'PATI')[6];
    const hours = dayHours.map((hour) => {
      if (hour === 'PATI') {
        return {
          key: 'PATI',
          kind: 'patio',
          label: horaLabel(hour),
          rows: [],
          patio: {
            zones: patioAssignments.map((assignment) => ({
              name: String(assignment.zoneName || ''),
              teacher: labelProfessor(assignment.teacherId, true),
              absent: isProfessorAbsentAtHour(day, 'PATI', assignment.teacherId),
            })),
            observation: patioObservation,
          },
        };
      }
      return {
        key: String(hour),
        kind: 'guardies',
        label: horaLabel(hour),
        observation: hour === seventhHour ? state.comentaris.get(SEVENTH_COMMENT_KEY) || '' : '',
        rows: (byHour.get(hour) || []).map((item) => {
          const absentTeacherIds = item.absentTeacherIds?.length ? item.absentTeacherIds : [item.placa];
          const assignedId = state.assignacions.get(item.id) || '';
          const coTeacher = state.assignmentSources.get(item.id) === 'co-teacher';
          return {
            id: String(item.id || ''),
            absent: absentTeacherIds.map((teacherId) => labelProfessor(teacherId, true)).join(' · '),
            group: isGuardiaItem(item) ? 'Guàrdia' : (groupLabel(item) || ''),
            subject: formatMateria(item) || '',
            room: aulaLabel(item) || '',
            assigned: assignedId ? labelProfessor(assignedId, true) : '',
            // D'on surt qui cobreix: guàrdia (G), alliberat, codocència o un altre docent.
            source: assignedId ? (state.assignmentSources.get(item.id) || 'other') : '',
            coTeacher,
            returnsToGroup: !assignedId && returnsToOwnGroup(item),
            cancelled: state.cancelledAssignments.has(item.id),
            comment: state.comentaris.get(item.id) || '',
          };
        }),
      };
    });
    const groupsOut = outingGroups();
    // Sense avís no s'hi posa el camp: la projecció queda igual que fins ara.
    const notice = String(state.comentaris.get(DAY_NOTICE_KEY) || '').trim();
    return {
      schemaVersion: 1,
      date: state.date,
      status: state.dayStatus,
      revision: state.dayRevision,
      publishedAt: state.publishedAt || '',
      clientUpdatedAt: state.updatedAt || new Date().toISOString(),
      hours,
      groupsOut,
      ...(notice ? { notice } : {}),
    };
  }

  async function syncPublicGuardiesDay() {
    if (!state.isAdmin || !state.courseId || !state.date) return;
    const courseId = state.courseId;
    const date = state.date;
    const published = ['published', 'closed'].includes(state.dayStatus);
    const projection = published ? publicGuardiesDay() : null;
    const signature = JSON.stringify(projection);
    if (signature === lastPublicDaySignature) return;
    const synced = await savePublicGuardiesDay(
      courseId,
      date,
      projection,
    );
    if (!synced || courseId !== state.courseId || date !== state.date) return;
    lastPublicDaySignature = signature;
    publicDaySavePending = false;
  }

  // Camps de la jornada visible: els que canvien en passar d'un dia a un altre.
  const DAY_STATE_FIELDS = [
    'date', 'absencies', 'assignacions', 'assignmentSources', 'comentaris', 'grupsFora',
    'grupProfessorsFora', 'grupProfessorsAlliberats', 'partialGroups', 'outingAbsenceIds', 'grupHores', 'outingDismissed',
    'cancelledAssignments', 'overriddenCoTeacherAssignments', 'countedAssignments',
    'unmatchedAbsences', 'dayStatus', 'publishedAt', 'updatedAt', 'closedAt', 'dayRevision',
  ];

  // Vista pública d'una altra jornada a partir del seu document desat, sense
  // tocar la visible. Es calcula amb el mateix codi que la jornada visible:
  // s'hi posa l'altra jornada, es calcula i es restaura tot de seguida. És
  // síncron, de manera que cap render, desament ni watcher no veu l'intercanvi.
  function publicProjectionForSavedDay(saved, date) {
    const visible = Object.fromEntries(DAY_STATE_FIELDS.map((field) => [field, state[field]]));
    const visibleDerived = coverageDerived;
    try {
      state.date = date;
      state.absencies = new Map();
      state.assignacions = new Map();
      state.assignmentSources = new Map();
      state.comentaris = new Map();
      state.grupsFora = new Set();
      state.grupProfessorsFora = new Map();
      state.grupProfessorsAlliberats = new Map();
      state.partialGroups = new Set();
      state.outingAbsenceIds = new Set();
      state.grupHores = new Map();
      state.outingDismissed = new Set();
      state.cancelledAssignments = new Set();
      state.overriddenCoTeacherAssignments = new Set();
      state.unmatchedAbsences = new Map();
      coverageDerived = null;
      fillDayFromSaved(saved, date);
      // Com en obrir la jornada: el company de codocència queda preassignat.
      const selected = selectedAbsenceItems();
      selected.forEach((item) => {
        if (isGuardiaItem(item) || state.assignacions.has(item.id)
          || state.overriddenCoTeacherAssignments.has(item.id)) return;
        const partner = classroomPartnerForAbsence({ sessions: state.sessions, absence: item, absences: state.absencies });
        if (!partner) return;
        state.assignacions.set(item.id, partner);
        state.assignmentSources.set(item.id, 'co-teacher');
      });
      consolidateMergedCoverageState(mergeSharedClassroomAbsences({ sessions: state.sessions, absences: selected }));
      return publicGuardiesDay();
    } finally {
      DAY_STATE_FIELDS.forEach((field) => { state[field] = visible[field]; });
      coverageDerived = visibleDerived;
    }
  }

  // Aplica un canvi a altres jornades, unes quantes alhora, i regenera la vista
  // pública de les que ja eren publicades. Retorna el resultat de cada data
  // perquè un error en un dia no amagui quins s'han desat.
  async function applyPlanToOtherDays(plans, concurrency = 3) {
    const courseId = state.courseId;
    const queue = [...plans];
    const results = [];
    async function worker() {
      while (queue.length) {
        const { date, patch } = queue.shift();
        let saved;
        try {
          saved = await mergeGuardiesDayPlan(courseId, date, patch);
        } catch (error) {
          results.push({ date, ok: false, error });
          continue;
        }
        let publicError = null;
        if (saved?.status === 'published' && courseId === state.courseId) {
          try {
            // Si una altra sessió ha canviat el dia mentrestant, el desament no
            // escriu res: aquella sessió ja publicarà la seva versió.
            await savePublicGuardiesDay(courseId, date, publicProjectionForSavedDay(saved, date));
          } catch (error) {
            publicError = error;
          }
        }
        results.push({ date, ok: true, publicError });
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, plans.length)) }, worker));
    return results.sort((a, b) => a.date.localeCompare(b.date));
  }

  function shortDateLabel(date) {
    return new Intl.DateTimeFormat('ca-ES', { day: '2-digit', month: '2-digit' }).format(new Date(`${date}T12:00:00`));
  }

  // Resum dels dies que no s'han pogut desar o publicar, per afegir al missatge.
  function otherDaysIssues(results) {
    const failed = results.filter((result) => !result.ok);
    const unpublished = results.filter((result) => result.ok && result.publicError);
    const parts = [];
    if (failed.length) {
      parts.push(`No s'ha pogut desar ${failed.map((result) => shortDateLabel(result.date)).join(', ')}: ${friendlyError(failed[0].error)}`);
    }
    if (unpublished.length) {
      parts.push(`La vista del professorat de ${unpublished.map((result) => shortDateLabel(result.date)).join(', ')} s'actualitzarà en obrir aquell dia.`);
    }
    return { failed, text: parts.join(' ') };
  }

  function repairPublicDay() {
    if (publicRepairInFlight || !state.canWrite || !state.dayLoaded || hasUnsavedDay()
      || state.dayConflict || !['published', 'closed'].includes(state.dayStatus)) return;
    const courseId = state.courseId;
    const date = state.date;
    publicRepairInFlight = syncPublicGuardiesDay()
      .catch(() => { publicDaySavePending = true; })
      .finally(() => {
        publicRepairInFlight = null;
        if (courseId !== state.courseId || date !== state.date) repairPublicDay();
      });
  }

  function daySignature(payload = serializableDay()) {
    return JSON.stringify(payload);
  }

  function hasUnsavedDay() {
    return state.canWrite && state.dayLoaded && loadedDate === state.date && daySignature() !== lastDaySignature;
  }

  function draftKey() {
    return `${DRAFT_CACHE_PREFIX}${state.courseId}:${state.viewerEmail}:${state.date}`;
  }

  // Estats que la gestió pot desar. 'unpublished' és només de la vista del professorat.
  const MANAGED_DAY_STATUSES = ['draft', 'published', 'closed'];

  function hasInvalidManagedDay() {
    return state.canWrite && state.dayLoaded && !MANAGED_DAY_STATUSES.includes(state.dayStatus);
  }

  // Una jornada amb un estat que no és de gestió només pot venir d'un estat
  // barrejat (p. ex. una còpia local desada per l'error de canvi de vista). No
  // s'ha de desar ni bloquejar la feina: es descarta i es torna a carregar la
  // jornada compartida.
  function discardInvalidLocalDay() {
    clearTimeout(daySaveTimer);
    storageRemove([draftKey()]);
    loadedDate = '';
    lastDaySignature = '';
    autoNormalizedSignature = null;
    state.dayLoaded = false;
    state.clearDayContext();
    activateGuardiesDay(state.date).catch(() => {});
  }

  function stashDayDraft() {
    if (!hasUnsavedDay() || !MANAGED_DAY_STATUSES.includes(state.dayStatus)) return;
    storageSet(draftKey(), JSON.stringify({
      payload: serializableDay(), revision: state.dayRevision, baseSignature: lastDaySignature,
      auto: autoNormalizedSignature !== null && daySignature() === autoNormalizedSignature,
    }));
  }

  function restoreDayDraft(date) {
    if (!state.canWrite) return;
    const draft = loadJson(draftKey(), null);
    if (draft?.auto) {
      // Només contenia la normalització automàtica: es recalcula en carregar.
      storageRemove([draftKey()]);
      return;
    }
    if (!draft?.payload || !draft.baseSignature || date !== state.date) return;
    if (!MANAGED_DAY_STATUSES.includes(draft.payload.status)) {
      storageRemove([draftKey()]);
      return;
    }
    applyGuardiesDay({ ...draft.payload, revision: draft.revision }, date);
    lastDaySignature = draft.baseSignature;
    state.dayPersistenceStatus = 'refreshing';
  }

  // Un conflicte on l'única diferència local és la normalització automàtica no
  // és una edició de ningú: s'adopta la jornada compartida. El límit evita
  // bucles d'escriptura entre sessions amb configuracions diferents.
  function tryAdoptRemoteDay(saved, date) {
    if (!state.canWrite || !saved || date !== state.date) return false;
    if (autoNormalizedSignature === null || daySignature() !== autoNormalizedSignature) return false;
    const now = Date.now();
    autoAdoptTimes = autoAdoptTimes.filter((time) => now - time < AUTO_ADOPT_WINDOW);
    if (autoAdoptTimes.length >= AUTO_ADOPT_LIMIT) return false;
    autoAdoptTimes.push(now);
    storageRemove([draftKey()]);
    pendingRemoteDay = null;
    applyGuardiesDay(saved, date);
    cacheGuardiesDay(date, saved);
    showError('');
    commitAutomaticCoverage({ renderAll: true });
    return true;
  }

  function markDayConflict(saved, date) {
    if (date !== state.date) return false;
    if (tryAdoptRemoteDay(saved, date)) return true;
    pendingRemoteDay = { saved, date };
    state.dayConflict = true;
    state.conflictRemoteClosed = saved?.status === 'closed';
    state.dayPersistenceStatus = 'error';
    stashDayDraft();
    const modified = saved?.clientUpdatedAt ? new Date(saved.clientUpdatedAt) : null;
    const when = modified && !Number.isNaN(modified.getTime())
      ? ` (última modificació a les ${modified.toLocaleTimeString('ca-ES', { hour: '2-digit', minute: '2-digit' })})`
      : '';
    showError(`Canvis en una altra sessió${when}. Els teus canvis es conserven.`);
    return false;
  }

  async function resolveDayConflict(choice) {
    if (!state.canWrite || !state.dayConflict || !pendingRemoteDay || navigationInFlight) return;
    const { saved, date } = pendingRemoteDay;
    if (date !== state.date) return;
    if (choice === 'remote') {
      if (!window.confirm('Vols descartar els canvis locals i carregar la jornada compartida?')) return;
      storageRemove([draftKey()]);
      pendingRemoteDay = null;
      applyGuardiesDay(saved, date);
      showError('');
      commitCoverageEdit({ renderAll: true });
      return;
    }
    if (choice !== 'local' || saved?.status === 'closed') return;
    if (!window.confirm('Se substituiran les absències i assignacions compartides pels canvis d’aquesta pantalla. Vols continuar?')) return;
    navigationInFlight = true;
    state.dayRevision = Number(saved?.revision) || 0;
    state.dayStatus = saved?.status || 'draft';
    state.publishedAt = saved?.publishedAt || '';
    state.closedAt = saved?.closedAt || '';
    state.countedAssignments = saved?.countedAssignments || [];
    state.dayConflict = false;
    pendingRemoteDay = null;
    try {
      await persistDayNow();
      showError('');
    } catch (error) {
      state.dayPersistenceStatus = 'error';
      showError(friendlyError(error));
    } finally {
      navigationInFlight = false;
    }
  }

  function applyGuardiesDay(saved, date) {
    if (date !== state.date) return;
    loadedDate = date;
    state.dayConflict = false;
    state.conflictRemoteClosed = false;
    fillDayFromSaved(saved, date);
    lastDaySignature = daySignature();
    autoNormalizedSignature = null;
    state.dayPersistenceStatus = 'ready';
    state.dayLoaded = true;
  }

  // Omple només els camps de la jornada a partir del document desat. No toca
  // cap altre estat, i per això serveix també per calcular una altra jornada.
  // Cap absència desada no es perd perquè l'horari carregat no la contingui (p. ex.
  // un GPU001 nou): si el professor hi té una sola sessió a la mateixa hora, hi
  // passa amb la seva cobertura; si no, es conserva tal com era i se n'avisa.
  function fillDayFromSaved(saved, date) {
    state.clearDayContext();
    const day = xmlDayForDate(date);
    const items = parser.agruparSessionsCobertura(
      state.sessions.filter((session) => session.dia === day && isMeaningfulSession(session)),
    );
    const byId = new Map(items.map((item) => [item.id, item]));
    const savedIds = Array.from(new Set(saved?.absenceIds || [])).filter(Boolean);
    savedIds.forEach((id) => {
      const item = byId.get(id);
      if (item && isAbsenceSelectable(item)) state.absencies.set(id, item);
    });
    const missing = savedIds.filter((id) => !state.absencies.has(id));
    const moved = movedAbsenceItems(missing.filter((id) => !byId.has(id)), items, new Set(savedIds));
    // Id desat -> id amb què es mostra ara.
    const shownAs = (id) => moved.get(id)?.id || id;
    // Les absències dels acompanyants d'una sortida es tornen a calcular a partir
    // dels grups: només cal conservar les que tenen cobertura o observació.
    const derivedOutingIds = new Set((saved?.groupsOut || []).length ? saved?.outingAbsenceIds || [] : []);
    const hasCoverage = (id) => Boolean(saved?.assignments?.[id] || saved?.comments?.[id]);
    missing.forEach((id) => {
      const item = moved.get(id);
      if (item) state.absencies.set(item.id, item);
      else if (!derivedOutingIds.has(id) || hasCoverage(id)) state.unmatchedAbsences.set(id, unmatchedAbsenceInfo(id));
    });
    Object.entries(saved?.assignments || {}).forEach(([id, assignment]) => {
      const teacherId = typeof assignment === 'string' ? assignment : assignment?.teacherId;
      if (state.unmatchedAbsences.has(id)) {
        Object.assign(state.unmatchedAbsences.get(id), { assignment, coveredBy: teacherId ? labelProfessor(teacherId) : '' });
        return;
      }
      const source = typeof assignment === 'object' && ['released', 'guard', 'co-teacher'].includes(assignment?.source)
        ? assignment.source
        : 'other';
      if (state.absencies.has(shownAs(id)) && teacherId && !isExcludedTeacher(teacherId)) {
        state.assignacions.set(shownAs(id), teacherId);
        state.assignmentSources.set(shownAs(id), source);
      }
    });
    Object.entries(saved?.comments || {}).forEach(([savedId, comment]) => {
      const id = LEGACY_COMMENT_KEYS[savedId] || savedId;
      if (!comment) return;
      if (state.unmatchedAbsences.has(id)) state.unmatchedAbsences.get(id).comment = comment;
      else if (state.absencies.has(shownAs(id)) || [PATI_COMMENT_KEY, SEVENTH_COMMENT_KEY, DAY_NOTICE_KEY].includes(id)) {
        state.comentaris.set(shownAs(id), comment);
      }
    });
    const groupId = (id) => parser.codiGrup(state.referencia, id);
    const addTeachers = (target, groups) => Object.entries(groups || {}).forEach(([id, teachers]) => {
      const set = target.get(groupId(id)) || new Set();
      (Array.isArray(teachers) ? teachers : []).forEach((teacher) => set.add(teacher));
      target.set(groupId(id), set);
    });
    (saved?.groupsOut || []).forEach((id) => state.grupsFora.add(groupId(id)));
    addTeachers(state.grupProfessorsFora, saved?.groupTeachers);
    addTeachers(state.grupProfessorsAlliberats, saved?.groupReleasedTeachers);
    state.partialGroups = new Set((saved?.partialGroups || []).map(groupId));
    state.grupHores = new Map(Object.entries(saved?.groupHours || {})
      .filter(([, window]) => window?.from && window?.to)
      .map(([id, window]) => [groupId(id), { from: String(window.from), to: String(window.to) }]));
    state.outingDismissed = new Set(saved?.outingDismissed || []);
    state.outingAbsenceIds = new Set((saved?.outingAbsenceIds || [])
      .filter((id) => !state.unmatchedAbsences.has(id)).map(shownAs));
    if (saved && !Object.prototype.hasOwnProperty.call(saved, 'groupReleasedTeachers')) {
      state.grupsFora.forEach((groupId) => {
        state.grupProfessorsAlliberats.set(groupId, defaultReleasedGroupKeys(groupId));
      });
    }
    if (state.grupsFora.size) syncOutingAbsences();
    state.dayStatus = saved?.status || (state.canWrite ? 'draft' : 'unpublished');
    state.publishedAt = saved?.publishedAt || '';
    state.closedAt = saved?.closedAt || '';
    state.updatedAt = saved?.clientUpdatedAt || '';
    state.cancelledAssignments = new Set((saved?.cancelledAssignments || []).map(shownAs));
    state.overriddenCoTeacherAssignments = new Set((saved?.overriddenCoTeacherAssignments || []).map(shownAs));
    state.countedAssignments = Array.isArray(saved?.countedAssignments) ? saved.countedAssignments : [];
    state.dayRevision = Number(saved?.revision) || 0;
  }

  // Absències desades que l'horari carregat no conté -> sessió on han passat: la
  // del mateix professor a la mateixa hora, només si n'hi ha exactament una per
  // banda i no és ja absent. Retorna un Map id desat -> element de cobertura.
  function movedAbsenceItems(ids, items, savedIds) {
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

  function unmatchedAbsenceInfo(id) {
    const [placa = '', , hora = ''] = String(id).split('|');
    return { teacher: placa ? labelProfessor(placa) : '', hour: hora ? horaLabel(hora) : '' };
  }

  // Torna a lligar la jornada oberta amb l'horari que s'acaba de carregar, a
  // partir del que hi ha a la pantalla (desat o no). Canviar els fitxers no ha
  // de buidar mai la jornada: el que no encaixi es conserva i se n'avisa.
  function rebindDayToSchedule() {
    if (!state.canWrite || !state.dayLoaded || loadedDate !== state.date) return;
    runAutomaticNormalization(() => fillDayFromSaved(
      { ...serializableDay(), revision: state.dayRevision, clientUpdatedAt: state.updatedAt },
      state.date,
    ));
  }

  // Torna la jornada oberta a una versió de l'historial. És una edició més: es desa
  // com a revisió nova i el que hi havia passa a l'historial. L'estat (publicada,
  // tancada) i els recomptes de guàrdies no canvien.
  async function restoreDayVersion(version) {
    const report = (ok, message) => window.dispatchEvent(new CustomEvent('guardies:day-version-restored', { detail: { ok, message } }));
    if (!state.canWrite || !version || version.date !== state.date || !state.dayLoaded || loadedDate !== state.date) {
      report(false, 'Aquesta versió no és de la jornada oberta.');
      return;
    }
    if (state.dayStatus === 'closed') {
      report(false, 'Reobre la jornada per restaurar-ne una versió.');
      return;
    }
    if (state.dayConflict || state.autoSavePaused || navigationInFlight) {
      report(false, 'Primer resol els canvis pendents de la jornada.');
      return;
    }
    clearUndo();
    const before = daySignature();
    fillDayFromSaved({
      ...version,
      status: state.dayStatus,
      publishedAt: state.publishedAt,
      closedAt: state.closedAt,
      countedAssignments: state.countedAssignments,
      revision: state.dayRevision,
      clientUpdatedAt: state.updatedAt,
    }, state.date);
    commitCoverageEdit({ renderAll: true });
    if (daySignature() === before) {
      report(true, 'La jornada ja era igual que aquesta versió.');
      return;
    }
    try {
      await persistDayNow();
      report(true, 'Jornada restaurada. El que hi havia abans és ara a l’historial.');
    } catch (error) {
      state.dayPersistenceStatus = 'error';
      report(false, `No s'ha pogut desar la jornada restaurada. ${friendlyError(error)}`);
    }
  }

  async function hydrateGuardiesDay(date, { preserveCurrent = false, read = loadGuardiesDay, isConfirmed = () => true } = {}) {
    if (!state.courseId || !date) return;
    const generation = ++dayLoadGeneration;
    const courseId = state.courseId;
    preserveCurrent ||= hasUnsavedDay();
    const cached = loadCachedGuardiesDay(date);
    if (!preserveCurrent) {
      if (cached) {
        applyGuardiesDay(cached, date);
        state.dayPersistenceStatus = 'refreshing';
      } else {
        state.dayLoaded = false;
        state.dayPersistenceStatus = 'loading';
        state.clearDayContext();
      }
    } else {
      state.dayPersistenceStatus = 'refreshing';
    }
    if (!preserveCurrent) restoreDayDraft(date);
    render();
    let synchronized = false;
    try {
      const saved = await read(courseId, date, {
        publishedOnly: state.teacherView || !state.isAdmin,
      });
      if (date !== state.date || courseId !== state.courseId || generation !== dayLoadGeneration) return;
      synchronized = true;
      if (saved) cacheGuardiesDay(date, saved);
      if (hasUnsavedDay() || daySaveInFlight || state.dayConflict) {
        if ((Number(saved?.revision) || 0) !== state.dayRevision) markDayConflict(saved, date);
        else if (!state.dayConflict) state.dayPersistenceStatus = daySaveInFlight ? 'saving' : 'ready';
        return;
      }
      applyGuardiesDay(saved, date);
    } catch (error) {
      if (date !== state.date || courseId !== state.courseId || generation !== dayLoadGeneration) return;
      if (cached) {
        if (!preserveCurrent && !state.dayLoaded) applyGuardiesDay(cached, date);
        state.dayPersistenceStatus = 'stale';
        showError('No s\'ha pogut connectar per carregar aquesta jornada. Es mostren les últimes dades guardades i es reintentarà la connexió.');
      } else {
        state.dayPersistenceStatus = 'error';
        showError(`No s'ha pogut carregar la jornada. ${friendlyError(error)}`);
      }
    } finally {
      if (date === state.date && courseId === state.courseId && generation === dayLoadGeneration) {
        state.dayLoaded = true;
        // Normalize confirmed data (or a restored local draft), never a stale
        // cache before the server has supplied the current revision.
        if (synchronized && isConfirmed()) {
          runAutomaticNormalization(() => {
            reconcileCoverageState();
            scheduleDaySave();
          });
        }
      }
    }
  }

  async function activateGuardiesDay(date, { preserveCurrent = false } = {}) {
    if (!state.canWrite) return activatePublicDay(date, { preserveCurrent });
    unsubscribeGuardiesDay();
    watchedDate = date;
    if (!hasUnsavedDay() && !state.dayConflict) pendingRemoteDay = null;
    let first = true;
    let latestMetadata = {};
    let normalizationPending = false;
    let resolveFirst;
    let rejectFirst;
    const initialDay = new Promise((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
    unsubscribeGuardiesDay = subscribeGuardiesDay(state.courseId, date, (saved, metadata) => {
      latestMetadata = metadata || {};
      if (first) {
        first = false;
        normalizationPending = Boolean(metadata?.fromCache || metadata?.hasPendingWrites);
        resolveFirst(saved);
        return;
      }
      if (date !== state.date || date !== watchedDate || !state.dayLoaded) return;
      if (!state.dayConflict && ['stale', 'error', 'refreshing'].includes(state.dayPersistenceStatus) && !metadata?.fromCache && !metadata?.hasPendingWrites && daySignature() === lastDaySignature) {
        state.dayPersistenceStatus = 'ready';
        showError('');
      }
      const remoteRevision = Number(saved?.revision) || 0;
      const isDeletion = !saved;
      if ((!isDeletion && remoteRevision <= state.dayRevision) || (isDeletion && state.dayRevision === 0)) {
        if (!metadata?.fromCache && !metadata?.hasPendingWrites) {
          if (normalizationPending) {
            normalizationPending = false;
            commitAutomaticCoverage({ renderAll: true });
          }
          repairPublicDay();
        }
        return;
      }
      if (state.dayPersistenceStatus === 'saving' || daySignature() !== lastDaySignature) {
        pendingRemoteDay = { saved, date };
        if (!daySaveInFlight) markDayConflict(saved, date);
        return;
      }
      applyGuardiesDay(saved, date);
      if (saved) cacheGuardiesDay(date, saved);
      showError('');
      normalizationPending = Boolean(metadata?.fromCache || metadata?.hasPendingWrites);
      if (normalizationPending) render();
      else commitAutomaticCoverage({ renderAll: true });
    }, (error) => {
      if (first) { first = false; rejectFirst(error); }
      state.dayPersistenceStatus = 'error';
      showError(`No s'ha pogut sincronitzar la jornada. ${friendlyError(error)}`);
    }, {
      publishedOnly: state.teacherView || !state.isAdmin,
      iosPollInterval: state.canWrite ? 30 * 1000 : 60 * 1000,
    });
    await hydrateGuardiesDay(date, { preserveCurrent, read: () => initialDay,
      isConfirmed: () => !latestMetadata.fromCache && !latestMetadata.hasPendingWrites });
    if (date !== state.date || date !== watchedDate) return;
    if (latestMetadata.fromCache && state.dayPersistenceStatus === 'ready') state.dayPersistenceStatus = 'refreshing';
    if (!latestMetadata.fromCache && !latestMetadata.hasPendingWrites) {
      normalizationPending = false;
      repairPublicDay();
    }
  }

  function activatePublicDay(date, { preserveCurrent = false } = {}) {
    unsubscribeGuardiesDay();
    const courseId = state.courseId;
    watchedDate = date;
    if (!preserveCurrent || state.publicDay?.date !== date) state.publicDay = null;
    state.dayLoaded = Boolean(state.publicDay);
    state.dayPersistenceStatus = state.dayLoaded ? 'refreshing' : 'loading';
    render();
    return new Promise((resolve, reject) => {
      unsubscribeGuardiesDay = subscribeGuardiesPublicView(courseId, date, (day, metadata = {}) => {
        if (courseId !== state.courseId || date !== state.date || date !== watchedDate) return;
        if (metadata.metadataOnly) {
          state.dayPersistenceStatus = metadata.hasPendingWrites ? 'refreshing' : metadata.fromCache ? 'stale' : 'ready';
          resolve();
          return;
        }
        state.publicDay = ['published', 'closed'].includes(day?.status) ? day : null;
        state.dayStatus = state.publicDay?.status || 'unpublished';
        state.updatedAt = state.publicDay?.clientUpdatedAt || '';
        state.dayPersistenceStatus = metadata.fromCache ? 'stale' : 'ready';
        state.dayLoaded = true;
        render();
        resolve();
      }, (error) => {
        if (courseId !== state.courseId || date !== state.date) return;
        state.dayPersistenceStatus = 'error';
        showError(`No s'ha pogut carregar la jornada. ${friendlyError(error)}`);
        reject(error);
      });
    });
  }

  function cacheGuardiesDay(date, saved) {
    if (!state.courseId || !saved) return;
    storageSet(`${DAY_CACHE_PREFIX}${state.courseId}:${date}`, JSON.stringify(saved));
  }

  function loadCachedGuardiesDay(date) {
    if (!state.courseId || !date) return null;
    try {
      const raw = localStorage.getItem(`${DAY_CACHE_PREFIX}${state.courseId}:${date}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function flushPendingRemoteDay() {
    if (!pendingRemoteDay || pendingRemoteDay.date !== state.date) return false;
    const { saved, date } = pendingRemoteDay;
    if (hasUnsavedDay()) {
      markDayConflict(saved, date);
      return false;
    }
    pendingRemoteDay = null;
    const remoteRevision = Number(saved?.revision) || 0;
    if ((saved && remoteRevision <= state.dayRevision) || (!saved && state.dayRevision === 0)) return false;
    applyGuardiesDay(saved, date);
    commitCoverageEdit({ renderAll: true });
    return true;
  }

  // Les edicions puntuals es desen de seguida; el text d'una observació espera
  // una pausa real (o sortir del camp) perquè cada paraula no sigui una escriptura.
  const DAY_SAVE_DELAY = 250;
  const TEXT_SAVE_DELAY = 1500;

  // Fre contra bucles d'escriptura (p. ex. dues sessions que es corregeixen
  // mútuament): cap persona desa la jornada 40 vegades en un minut.
  const SAVE_RATE_WINDOW = 60 * 1000;
  const SAVE_RATE_LIMIT = 40;
  const AUTO_SAVE_PAUSED_MESSAGE = "S'ha aturat el guardat automàtic: aquesta pestanya ha desat la jornada massa vegades en un minut, cosa que indica un bucle amb una altra sessió. Els canvis es conserven en aquest dispositiu. Revisa la jornada i prem «Reprèn el guardat».";
  function saveRateExceeded() {
    const now = Date.now();
    recentDaySaves = recentDaySaves.filter((time) => now - time < SAVE_RATE_WINDOW);
    return recentDaySaves.length >= SAVE_RATE_LIMIT;
  }

  function pauseAutoSave() {
    clearTimeout(daySaveTimer);
    state.autoSavePaused = true;
    state.dayPersistenceStatus = 'error';
    stashDayDraft();
    showError(AUTO_SAVE_PAUSED_MESSAGE);
  }

  function resumeAutoSave() {
    if (!state.autoSavePaused) return;
    state.autoSavePaused = false;
    recentDaySaves = [];
    showError('');
    state.dayPersistenceStatus = 'ready';
    scheduleDaySave();
  }

  function scheduleDaySave({ delay = DAY_SAVE_DELAY } = {}) {
    if (!state.canWrite || !state.courseId || !state.date || !state.dayLoaded || state.dayStatus === 'closed') return;
    if (hasInvalidManagedDay()) {
      discardInvalidLocalDay();
      return;
    }
    const payload = serializableDay();
    const signature = daySignature(payload);
    if (signature === lastDaySignature) return;
    stashDayDraft();
    if (state.dayConflict || state.autoSavePaused) return;
    clearTimeout(daySaveTimer);
    daySaveTimer = setTimeout(async () => {
      try {
        await persistDayNow();
      } catch (error) {
        state.dayPersistenceStatus = 'error';
        stashDayDraft();
        if (pendingRemoteDay) markDayConflict(pendingRemoteDay.saved, pendingRemoteDay.date);
        else showError(`No s'ha pogut guardar la jornada. ${friendlyError(error)}`);
      }
    }, delay);
  }

  // Correus al professorat: assignacions noves com a alliberat/da respecte de l'última
  // jornada desada. Es preparen abans de desar (amb l'horari d'aquesta jornada) i es
  // posen a la cua quan el desament ha anat bé; el servei de correu fa la resta.
  function releasedAssignmentMails(previousSignature, payload, date) {
    if (!previousSignature) return [];
    let previous;
    try {
      previous = JSON.parse(previousSignature);
    } catch {
      return [];
    }
    const dayHours = hoursForSelectedDay();
    return newReleasedAssignments(previous, payload).map(({ absenceId, teacherId }) => {
      const item = state.absencies.get(absenceId);
      const teacher = professorInfo(teacherId);
      return {
        id: mailId([date, 'alliberat', teacherId, absenceId]),
        kind: 'alliberat',
        date,
        teacherId,
        email: teacher.email,
        fields: {
          ...mailPersonNames(teacher.name),
          ...mailDateFields(date),
          ...mailHourFields(item?.hora, dayHours),
          // Com al full de guàrdies.
          grup: item ? groupLabel(item) : '',
          materia: item ? item.materiaNom || formatMateria(item) : '',
          aula: item ? aulaLabel(item) : '',
        },
        check: { absenceId },
      };
    });
  }

  function patioZoneMail({ day, date, teacherId, zoneId, baseZoneId }) {
    const zoneName = (id) => state.patiConfig?.zones?.find((zone) => zone.id === id)?.name || '';
    const teacher = professorInfo(teacherId);
    return {
      id: mailId([date, 'pati', teacherId]),
      kind: 'pati',
      date,
      teacherId,
      email: teacher.email,
      fields: { ...mailPersonNames(teacher.name), ...mailDateFields(date), zona: zoneName(zoneId), zona_habitual: zoneName(baseZoneId) },
      check: { day, zoneId },
    };
  }

  function queueTeacherMails(courseId, mails) {
    if (!mails.length) return;
    const now = new Date();
    queueGuardiesMails(courseId, mails.map((mail) => ({ ...mail, sendAfter: mailSendAfter(now, mail.date) })))
      .catch((error) => showError(`No s'ha pogut programar el correu al professorat. ${friendlyError(error)}`));
    const withoutEmail = mails.filter((mail) => !mail.email).map((mail) => mail.fields.nom_complet || labelProfessor(mail.teacherId));
    if (withoutEmail.length) showError(`No es pot avisar per correu ${withoutEmail.join(', ')}: no hi ha cap correu a Professorat.`);
  }

  async function persistDayNow() {
    clearTimeout(daySaveTimer);
    if (daySaveInFlight) await daySaveInFlight;
    if (state.dayConflict) throw new Error('Hi ha canvis en una altra sessió. Tria quina versió vols conservar.');
    if (hasInvalidManagedDay()) {
      discardInvalidLocalDay();
      return;
    }
    // En pausa, els canvis queden a la còpia local i es pot continuar navegant.
    if (state.autoSavePaused) {
      stashDayDraft();
      return;
    }
    if (!state.canWrite || !state.courseId || !state.dayLoaded || state.dayStatus === 'closed') return;
    const courseId = state.courseId;
    const date = state.date;
    if (daySignature() === lastDaySignature) {
      if (publicDaySavePending) await syncPublicGuardiesDay();
      return;
    }
    daySaveInFlight = (async () => {
      while (courseId === state.courseId && date === state.date) {
        const payload = serializableDay();
        const signature = daySignature(payload);
        if (signature === lastDaySignature) break;
        state.dayPersistenceStatus = 'saving';
        // Xarxa de seguretat: un estat que no és de gestió no es desa mai.
        if (!MANAGED_DAY_STATUSES.includes(payload.status)) {
          discardInvalidLocalDay();
          return;
        }
        if (saveRateExceeded()) {
          pauseAutoSave();
          return;
        }
        recentDaySaves.push(Date.now());
        const projection = ['published', 'closed'].includes(payload.status) ? publicGuardiesDay() : null;
        const mails = releasedAssignmentMails(lastDaySignature, payload, date);
        const saved = await saveGuardiesDay(courseId, date, payload, state.dayRevision, { publicProjection: projection });
        queueTeacherMails(courseId, mails);
        if (courseId !== state.courseId || date !== state.date) return;
        state.dayRevision = saved.revision;
        state.updatedAt = saved.clientUpdatedAt || new Date().toISOString();
        lastDaySignature = signature;
        if (daySignature() === signature) storageRemove([draftKey()]);
        else stashDayDraft();
        lastPublicDaySignature = JSON.stringify(projection ? { ...projection, revision: saved.revision, clientUpdatedAt: saved.clientUpdatedAt } : null);
        publicDaySavePending = false;
      }
      state.dayPersistenceStatus = 'ready';
      flushPendingRemoteDay();
    })();
    try {
      await daySaveInFlight;
    } catch (error) {
      stashDayDraft();
      if (error.code === 'guardies/conflict' && courseId === state.courseId && date === state.date) {
        const saved = await loadGuardiesDay(courseId, date);
        if (markDayConflict(saved, date)) return;
      }
      throw error;
    } finally {
      daySaveInFlight = null;
    }
  }

  // Retorna true si el canvi s'ha fet. En tancar diverses jornades, la confirmació
  // de guàrdies sense cobrir i la relectura de pendents es fan una sola vegada.
  async function changeDayStatus(action, { confirmPending = true, refreshUnclosed = true } = {}) {
    if (navigationInFlight || !state.canWrite || !['publish', 'unpublish', 'close', 'reopen'].includes(action)) return false;
    if (state.autoSavePaused) {
      showError(AUTO_SAVE_PAUSED_MESSAGE);
      return false;
    }
    if (action === 'close' && confirmPending) {
      const day = xmlDayForDate(state.date);
      const pending = Array.from(state.absencies.values())
        .filter((item) => item.dia === day && !state.assignacions.has(item.id)).length;
      if (pending && !window.confirm(`Queden ${pending} guàrdies sense cobrir. Vols tancar igualment?`)) return false;
    }
    navigationInFlight = true;
    try {
      state.dayPersistenceStatus = 'saving';
      await persistDayNow();
      const guardHistoryEntries = [];
      if (action === 'close') {
        state.assignacions.forEach((teacherId, absenceId) => {
          if (state.assignmentSources.get(absenceId) !== 'guard' || state.cancelledAssignments.has(absenceId)) return;
          const item = state.absencies.get(absenceId);
          if (!item || item.dia !== xmlDayForDate(state.date)) return;
          guardHistoryEntries.push({ teacherId, slot: guardSlotFromAssignment(absenceId), groups: guardHistoryGroups(item) });
        });
      }
      const projection = publicGuardiesDay();
      const result = await transitionGuardiesDay(state.courseId, state.date, action, {
        guardHistoryEntries, publicProjection: projection, expectedRevision: state.dayRevision,
      });
      state.dayStatus = result.day.status;
      state.publishedAt = result.day.publishedAt || '';
      state.closedAt = result.day.closedAt || '';
      state.updatedAt = result.day.clientUpdatedAt || new Date().toISOString();
      state.dayRevision = Number(result.day.revision) || state.dayRevision + 1;
      state.countedAssignments = Array.isArray(result.day.countedAssignments)
        ? result.day.countedAssignments
        : state.countedAssignments;
      state.guardCounts = new Map(Object.entries(result.stats?.counts || Object.fromEntries(state.guardCounts)));
      if (['close', 'reopen', 'unpublish'].includes(action)) {
        state.guardHistory = result.stats?.guardHistory || state.guardHistory;
        state.guardHistoryVersion = Number(result.stats?.guardHistoryVersion) || state.guardHistoryVersion;
      }
      lastPublicDaySignature = JSON.stringify(['published', 'closed'].includes(result.day.status)
        ? { ...projection, status: result.day.status, revision: result.day.revision, publishedAt: result.day.publishedAt || '', clientUpdatedAt: result.day.clientUpdatedAt }
        : null);
      publicDaySavePending = false;
      if (refreshUnclosed) await refreshUnclosedDays();
      lastDaySignature = daySignature();
      state.dayPersistenceStatus = 'ready';
      flushPendingRemoteDay();
      showError('');
      render();
      return true;
    } catch (error) {
      state.dayPersistenceStatus = 'error';
      showError(`No s'ha pogut canviar l'estat de la jornada. ${friendlyError(error)}`);
      return false;
    } finally {
      navigationInFlight = false;
    }
  }

  async function refreshUnclosedDays() {
    state.unclosedDays = await loadUnclosedGuardiesDays(
      state.courseId,
      localDateString(new Date()),
    ).catch(() => state.unclosedDays);
    saveCachedUnclosedDays(state.courseId, state.unclosedDays);
  }

  // Tanca les jornades pendents des de l'avís amb el mateix procediment que el
  // botó "Tanca jornada" (recomptes, historial i projecció pública), jornada a
  // jornada, i després torna al dia on era.
  async function closeUnclosedDays(dates) {
    const list = Array.from(new Set(dates.filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date || '')))).sort();
    if (!state.canWrite || state.closingDays || !list.length) return;
    const labels = list.map(formatShortDate).join(', ');
    const question = list.length === 1
      ? `Vols tancar la jornada del ${labels}? Les guàrdies que no s'hagin cobert quedaran sense cobrir.`
      : `Vols tancar ${list.length} jornades (${labels})? Les guàrdies que no s'hagin cobert quedaran sense cobrir.`;
    if (!window.confirm(question)) return;
    state.closingDays = true;
    const originalDate = state.date;
    const failed = [];
    try {
      for (const date of list) {
        await navigateToDate(date);
        if (state.date !== date || !state.dayLoaded) {
          failed.push(date);
          continue;
        }
        if (state.dayStatus === 'closed') continue;
        const closed = await changeDayStatus('close', { confirmPending: false, refreshUnclosed: false });
        if (!closed) failed.push(date);
      }
    } finally {
      await refreshUnclosedDays();
      if (state.date !== originalDate) await navigateToDate(originalDate);
      state.closingDays = false;
    }
    if (failed.length) showError(`No s'han pogut tancar: ${failed.map(formatShortDate).join(', ')}.`);
  }

  function formatShortDate(value) {
    const parsed = new Date(`${value}T12:00:00`);
    return Number.isNaN(parsed.getTime())
      ? value
      : new Intl.DateTimeFormat('ca-ES', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(parsed);
  }

  function datesBetween(from, to) {
    return teachingDatesBetween(from, to);
  }

  async function applyAbsenceRange({ from, to } = {}) {
    const reportResult = (ok, message, count = 0) => {
      window.dispatchEvent(new CustomEvent('guardies:absence-range-result', {
        detail: { ok, message, count },
      }));
    };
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

  async function applyOutingRange({ from, to } = {}) {
    const reportResult = (ok, message, count = 0) => {
      window.dispatchEvent(new CustomEvent('guardies:outing-range-result', {
        detail: { ok, message, count },
      }));
    };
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

  function setupIntakeAccordion() {
    const adminPanel = document.getElementById('admin-panel');
    const todayInfo = document.getElementById('today-info');
    const modeButtons = Array.from(document.querySelectorAll('[data-intake-mode]'));
    const modePanels = Array.from(document.querySelectorAll('[data-mode-panel]'));

    if (adminPanel) adminPanel.open = false;
    if (todayInfo) {
      const label = todayInfo.querySelector('strong');
      if (label) label.textContent = formatData(localDateString(new Date()));
    }

    modeButtons.forEach((button) => {
      button.addEventListener('click', () => {
        const mode = button.dataset.intakeMode;
        modeButtons.forEach((item) => {
          const active = item.dataset.intakeMode === mode;
          item.classList.toggle('active', active);
          item.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        modePanels.forEach((panel) => {
          panel.classList.toggle('hidden', panel.dataset.modePanel !== mode);
        });
      });
    });

    el.convivenciaAdminList = document.getElementById('convivencia-admin-list');
  }

  function saveGuardCodes() {
    occupationCache.clear();
    occupationByTeacherCache.clear();
    storageSet(GUARD_CODES_STORAGE, JSON.stringify(Array.from(state.guardiaCodes)));
  }

  async function saveConvivencia() {
    if (!state.canWrite || !state.courseId) return;
    const serializable = {};
    state.convivencia.forEach((professors, key) => {
      const values = Array.from(professors).filter(Boolean);
      serializable[key] = values;
    });
    try {
      state.persistenceStatus = 'saving';
      await saveGuardiesConvivencia(state.courseId, serializable);
      state.persistenceStatus = 'ready';
      showError('');
    } catch (error) {
      state.persistenceStatus = 'error';
      showError(`No s'ha pogut guardar la setmana. ${friendlyError(error)}`);
    }
    render();
  }

  function showError(message) {
    el.error.textContent = message || '';
    el.error.classList.toggle('hidden', !message);
  }

  async function readUploadedFileText(file) {
    return decodeUploadedText(await file.arrayBuffer());
  }

  async function onUploadFile(file, intendedKind) {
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

  function detectUploadKind(text, fallback) {
    const root = xmlRootName(text);
    if (root === 'HORARI' || root === 'DOCUMENT') return 'schedule';
    if (root === 'CENTRE') return 'reference';
    if (!root) return fallback;
    return fallback;
  }

  function xmlRootName(text) {
    let net = String(text || '').replace(/^\uFEFF/, '').trim();
    net = net.replace(/^<\?xml[^>]*>\s*/i, '');
    net = net.replace(/^(?:<!--[\s\S]*?-->\s*)+/g, '');
    const match = net.match(/^<([A-Za-z_][\w:.-]*)\b/);
    return (match?.[1] || '').split(':').pop().toUpperCase();
  }

  async function saveUploadedFile(kind, text, name) {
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
    if (state.referenceText && state.untisText && state.dutiesText) {
      const adminPanel = document.getElementById('admin-panel');
      if (adminPanel) adminPanel.open = false;
    }
    showError('');
  }

  async function clearUploadedFile(kind) {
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

  async function removeUploadedFile(kind) {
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

  function parseStoredData({ resetSelection, renderAfter = true }) {
    professorInfoCache.clear();
    occupationCache.clear();
    occupationByTeacherCache.clear();
    cachedAllProfessorIds = null;
    const sameFiles = parsedScheduleCache
      && parsedScheduleCache.referenceText === state.referenceText
      && parsedScheduleCache.untisText === state.untisText
      && parsedScheduleCache.dutiesText === state.dutiesText;
    let referenceError = '';
    let untisError = '';
    state.referencia = sameFiles ? parsedScheduleCache.referencia : null;
    state.professoratUntis = sameFiles ? parsedScheduleCache.professoratUntis : null;
    if (sameFiles) {
      referenceError = parsedScheduleCache.referenceError;
      untisError = parsedScheduleCache.untisError;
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
        const result = sameFiles ? parsedScheduleCache.result : parser.parseUntisHorari(state.dutiesText, {
          referencia: state.referencia,
          professoratUntis: state.professoratUntis,
        });
        if (!sameFiles) {
          // Les files GP d'Untis són compensació horària, no el torn real de pati.
          const baseSessions = result.sessions.filter((session) => !isPatiGuardiaSession(session));
          parsedScheduleCache = {
            referenceText: state.referenceText, untisText: state.untisText, dutiesText: state.dutiesText,
            referencia: state.referencia, professoratUntis: state.professoratUntis,
            referenceError, untisError, result, baseSessions,
          };
          teacherAliasesById = new Map();
          baseSessions.forEach((session) => {
            if (!session.placa) return;
            const aliases = teacherAliasesById.get(session.placa) || new Set([session.placa]);
            if (session.professorCurta) aliases.add(session.professorCurta);
            teacherAliasesById.set(session.placa, aliases);
          });
          state.referencia?.places?.forEach((place) => {
            if (!place.codi) return;
            const aliases = teacherAliasesById.get(place.codi) || new Set([place.codi]);
            if (place.curta) aliases.add(place.curta);
            teacherAliasesById.set(place.codi, aliases);
          });
        }
        // Les estructures de l'horari es reemplacen senceres i mai es modifiquen:
        // no necessiten proxies reactius, que encareixen cada accés.
        const patioRoster = patioRosterSignature();
        if (parsedScheduleCache.patioRoster !== patioRoster) {
          const { baseSessions } = parsedScheduleCache;
          parsedScheduleCache.patioRoster = patioRoster;
          parsedScheduleCache.allSessions = markRaw(mergeSessions(baseSessions, patioRosterSessions(baseSessions)));
        }
        state.allSessions = parsedScheduleCache.allSessions;
        state.sessions = markRaw(state.allSessions.filter((session) => !isExcludedTeacher(session.placa)));
        scheduleIndex = createScheduleIndex(state.sessions);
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
            .filter((hora) => scheduleIndex.slots.has(`${dia}|${hora}`))
            .map((hora) => ({ key: parser.franjaKey(dia, hora), dia, hora, diaLabel: parser.diaLabel(dia), total: 0 }))
        ));
        applyDefaultGuardiaCodes(result.defaultGuardiaCodes);
        // Només es reinicia el professor triat: la jornada és feina desada.
        if (resetSelection) state.professor = '';
        rebindDayToSchedule();
        renderInitialData();
      } else {
        parsedScheduleCache = null;
        state.sessions = [];
        state.allSessions = [];
        state.allProfessorOptions = [];
        teacherAliasesById = new Map();
        state.resum = null;
        scheduleIndex = createScheduleIndex([]);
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
      parsedScheduleCache = null;
      state.sessions = [];
      state.allSessions = [];
      state.allProfessorOptions = [];
      teacherAliasesById = new Map();
      state.resum = null;
      scheduleIndex = createScheduleIndex([]);
      state.professor = '';
      // Sense horari, la jornada oberta queda sencera com a absències sense encaixar.
      rebindDayToSchedule();
      showError(friendlyError(error));
    }

    if (renderAfter) render();
  }

  function applyDefaultGuardiaCodes(defaultCodes) {
    const candidates = (defaultCodes || []).filter(Boolean);
    if (!candidates.length) return;

    const activityValues = new Set((state.resum?.activitats || []).map((activitat) => activitat.valor));
    const hasValidSelection = Array.from(state.guardiaCodes).some((code) => activityValues.has(code));
    if (hasValidSelection) return;

    state.guardiaCodes = new Set(candidates);
    saveGuardCodes();
  }

  async function clearPersistentFiles() {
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
      parsedScheduleCache = null;
      scheduleIndex = createScheduleIndex([]);
      cachedAllProfessorIds = null;
      occupationCache.clear();
      occupationByTeacherCache.clear();
      state.sessions = [];
      state.allSessions = [];
      state.allProfessorOptions = [];
      teacherAliasesById = new Map();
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

  function renderInitialData() {
    if (!state.resum) return;
    el.statSessions.textContent = state.resum.sessions;
    el.statProfessors.textContent = state.resum.professors;
    el.statGrups.textContent = state.resum.grups;
    el.statActivitats.textContent = state.resum.activitats.length;
    el.statReference.textContent = state.referencia ? 'Sí' : state.referenceText ? 'Error' : 'No';
    renderProfessorSelect();
  }

  function renderProfessorSelect() {
    if (!state.sessions.length) {
      state.professorOptions = [];
      el.professorSelect.innerHTML = '';
      el.professorResults.innerHTML = '';
      el.selectedProfessorLabel.textContent = 'Cap professor';
      return;
    }

    const professors = professorsOrdenatsAmbLabel();
    state.professorOptions = professors;
    if (!state.professor || !professors.some((prof) => prof.placa === state.professor)) {
      state.professor = '';
    }

    el.professorSelect.innerHTML = `
      <option value="">Selecciona professor...</option>
      ${professors.map((professor) => `
        <option value="${escapeHtml(professor.placa)}" ${professor.placa === state.professor ? 'selected' : ''}>
        ${escapeHtml(professor.label)}
        </option>
      `).join('')}
    `;

    if (!state.professor) {
      el.selectedProfessorLabel.textContent = 'Cap professor';
      el.professorSearch.value = '';
      el.professorResults.innerHTML = '';
      el.professorSearch.setAttribute('aria-expanded', 'false');
      return;
    }

    const selectedLabel = labelProfessor(state.professor);
    el.selectedProfessorLabel.textContent = selectedLabel;
    if (!el.professorSearch.value) el.professorSearch.value = selectedLabel;
    renderProfessorResults(el.professorSearch.value);
  }

  function renderProfessorResults(query = '') {
    if (!state.sessions.length) {
      el.professorResults.innerHTML = '';
      el.professorSearch.setAttribute('aria-expanded', 'false');
      return;
    }

    const normalizedQuery = normalizeSearch(query);
    const selectedLabel = labelProfessor(state.professor);
    if (!normalizedQuery || normalizedQuery === normalizeSearch(selectedLabel)) {
      el.professorResults.innerHTML = '';
      professorResultIndex = -1;
      el.professorSearch.setAttribute('aria-expanded', 'false');
      return;
    }

    const professors = professorsOrdenatsAmbLabel()
      .filter((professor) => {
        const haystack = normalizeSearch(`${professor.label} ${professor.short} ${professor.name} ${professor.placa}`);
        return haystack.includes(normalizedQuery);
      })
      .slice(0, 12);

    if (!professors.length) {
      el.professorResults.innerHTML = '<div class="search-empty">Sense resultats</div>';
      professorResultIndex = -1;
      el.professorSearch.setAttribute('aria-expanded', 'true');
      return;
    }

    el.professorResults.innerHTML = professors.map((professor) => `
      <button
        type="button"
        class="search-result ${professor.placa === state.professor ? 'active' : ''}"
        data-professor="${escapeHtml(professor.placa)}"
        role="option"
        aria-selected="false"
      >
        <strong>${escapeHtml(professor.name || professor.short || 'Professor/a sense nom')}</strong>
        ${professor.name && professor.short ? `<span>${escapeHtml(professor.short)}</span>` : ''}
      </button>
    `).join('');

    const buttons = Array.from(el.professorResults.querySelectorAll('[data-professor]'));
    professorResultIndex = Math.min(Math.max(professorResultIndex, 0), buttons.length - 1);
    highlightProfessorResult(buttons);
    el.professorSearch.setAttribute('aria-expanded', 'true');

    buttons.forEach((button) => {
      button.addEventListener('click', () => {
        selectProfessor(button.dataset.professor);
      });
    });
  }

  function highlightProfessorResult(buttons = Array.from(el.professorResults.querySelectorAll('[data-professor]'))) {
    buttons.forEach((button, index) => {
      const selected = index === professorResultIndex;
      button.classList.toggle('suggested', selected);
      button.setAttribute('aria-selected', String(selected));
    });
    buttons[professorResultIndex]?.scrollIntoView({ block: 'nearest' });
  }

  function selectProfessor(placa) {
    if (!placa || placa === state.professor) {
      if (placa) {
        const label = labelProfessor(placa);
        el.professorSearch.value = label;
        el.selectedProfessorLabel.textContent = label;
        el.professorResults.innerHTML = '';
        el.professorSearch.setAttribute('aria-expanded', 'false');
      }
      return;
    }

    state.professor = placa;
    const label = labelProfessor(placa);
    el.professorSearch.value = label;
    el.selectedProfessorLabel.textContent = label;
    el.professorResults.innerHTML = '';
    professorResultIndex = -1;
    el.professorSearch.setAttribute('aria-expanded', 'false');
    render();
  }

  function professorsOrdenatsAmbLabel(sessions = state.sessions) {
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

  function grupsOrdenatsAmbLabel() {
    const grups = new Map();
    state.referencia?.grups?.forEach((grup) => {
      if (!grup.codi) return;
      grups.set(grup.codi, {
        codi: grup.codi,
        label: grup.visible || grup.nom || grup.codi,
        curs: grup.cursVisible || grup.curs || '',
      });
    });

    state.sessions.forEach((sessio) => {
      if (!sessio.teClasse || !sessio.grup) return;
      const existing = grups.get(sessio.grup);
      const label = sessio.grupVisible || sessio.cursVisible || 'Grup sense nom';
      grups.set(sessio.grup, {
        codi: sessio.grup,
        label: existing?.label || label,
        curs: existing?.curs || sessio.cursVisible || sessio.curs || '',
      });
    });

    return Array.from(grups.values())
      .sort((a, b) => a.label.localeCompare(b.label, 'ca', { numeric: true }));
  }

  function renderGroupPicker() {
    const grups = grupsOrdenatsAmbLabel();
    const validGroups = new Set(grups.map((grup) => grup.codi));
    if (state.canWrite) {
      Array.from(state.grupsFora).forEach((codi) => {
        if (!validGroups.has(codi)) {
          state.grupsFora.delete(codi);
          state.grupProfessorsFora.delete(codi);
          state.grupProfessorsAlliberats.delete(codi);
          state.grupHores.delete(codi);
        }
      });
    }

    renderSelectedGroupsByHour(grups);
    const available = grups.filter((grup) => !state.grupsFora.has(grup.codi));
    el.groupSearch.innerHTML = `
      <option value="">Selecciona un grup per afegir-lo...</option>
      ${available.map((grup) => `
        <option value="${escapeHtml(grup.codi)}">${escapeHtml(grup.label)}</option>
      `).join('')}
    `;
    el.groupSearch.value = '';
    el.groupSearch.disabled = !state.canWrite || state.dayStatus === 'closed' || !available.length;
    el.clearGroups.disabled = !state.canWrite || state.dayStatus === 'closed' || !state.grupsFora.size;
  }

  function renderSelectedGroupsByHour(grups = grupsOrdenatsAmbLabel()) {
    const byCode = new Map(grups.map((grup) => [grup.codi, grup]));
    const selected = Array.from(state.grupsFora)
      .map((codi) => byCode.get(codi))
      .filter(Boolean)
      .sort((a, b) => a.label.localeCompare(b.label, 'ca', { numeric: true }));

    if (!selected.length) {
      el.selectedGroups.innerHTML = '<div class="empty-small">Cap grup seleccionat.</div>';
      return;
    }

    el.selectedGroups.innerHTML = selected.map((grup) => {
      const completeGroups = new Set(Array.from(state.grupsFora).filter((groupId) => !state.partialGroups.has(groupId)));
      const groupIsComplete = completeGroups.has(grup.codi);
      const teachingBlocks = groupTeachingBlocksForGroup(grup.codi);
      const companions = groupCompanionTeacherIds(grup.codi);
      const allCompanions = allCompanionTeacherIds();
      const outAt = (groupId, hora) => completeGroups.has(groupId) && hourInOutingWindow(hora, outingWindow(groupId));
      const defaultReleased = new Set(teachingBlocks
        .filter((block) => !allCompanions.has(block.placa) && block.grups.every((groupId) => outAt(groupId, block.hora)))
        .map((block) => groupProfessorKey(block.hora, block.placa)));
      const disabledInput = !state.canWrite || state.dayStatus === 'closed' ? 'disabled' : '';
      const hoursControl = outingHoursControl(grup.codi, disabledInput);
      const selectedReleased = state.grupProfessorsAlliberats.get(grup.codi)
        || defaultReleased;
      const availableCompanions = professorsOrdenatsAmbLabel()
        .filter((professor) => !companions.includes(professor.placa));
      return `
        <article class="selected-group-card">
          <div class="selected-group-head">
            <strong>${escapeHtml(grup.label)}</strong>
            <button
              type="button"
              class="remove-group"
              aria-label="Treu ${escapeHtml(grup.label)}"
              title="Treu aquest grup"
              data-remove-group="${escapeHtml(grup.codi)}"
              ${!state.canWrite || state.dayStatus === 'closed' ? 'disabled' : ''}
            >
              <span aria-hidden="true">X</span> Treu
            </button>
          </div>
          <label class="group-completeness ${groupIsComplete ? '' : 'is-partial'}">
            <input
              type="checkbox"
              data-group-complete="${escapeHtml(grup.codi)}"
              ${groupIsComplete ? 'checked' : ''}
              ${!state.canWrite || state.dayStatus === 'closed' ? 'disabled' : ''}
            />
            <span>
              <strong>Surt tot el grup</strong>
            </span>
          </label>
          ${hoursControl}
          <div class="companion-picker">
            <label>
              <span>Afegeix professorat acompanyant</span>
              <select data-add-group-companion="${escapeHtml(grup.codi)}" ${!state.canWrite || state.dayStatus === 'closed' || !availableCompanions.length ? 'disabled' : ''}>
                <option value="">Selecciona un professor...</option>
                ${availableCompanions.map((professor) => `<option value="${escapeHtml(professor.placa)}">${escapeHtml(professor.label)}</option>`).join('')}
              </select>
            </label>
            <div class="companion-chips">
              ${companions.length ? companions.map((teacherId) => `
                <span class="companion-chip" data-group-companion="${escapeHtml(grup.codi)}" data-teacher="${escapeHtml(teacherId)}">
                  ${escapeHtml(labelProfessor(teacherId))}
                  <button type="button" aria-label="Treu ${escapeHtml(labelProfessor(teacherId))} dels acompanyants" data-remove-group-companion="${escapeHtml(grup.codi)}" data-teacher="${escapeHtml(teacherId)}" ${!state.canWrite || state.dayStatus === 'closed' ? 'disabled' : ''}>×</button>
                </span>
              `).join('') : ''}
            </div>
          </div>
          <p class="group-teacher-title">Professorat disponible en quedar lliure el grup</p>
          <div class="group-teacher-list companion-list">
            ${teachingBlocks.map((block) => {
                const key = groupProfessorKey(block.hora, block.placa);
                const remainingGroups = block.grups
                  .filter((groupId) => groupId !== grup.codi && !outAt(groupId, block.hora))
                  .map((groupId) => byCode.get(groupId)?.label || groupId);
                const inWindow = hourInOutingWindow(block.hora, outingWindow(grup.codi));
                const eligible = groupIsComplete && inWindow && !remainingGroups.length && !allCompanions.has(block.placa);
                return `
                  <label class="group-teacher">
                    <input type="checkbox" data-group-released="${escapeHtml(grup.codi)}" value="${escapeHtml(key)}" ${selectedReleased.has(key) && eligible ? 'checked' : ''} ${!state.canWrite || state.dayStatus === 'closed' || !eligible ? 'disabled' : ''} />
                    <span>
                      <b>${escapeHtml(labelProfessor(block.placa))}</b>
                      <small>${escapeHtml(horaLabel(block.hora))}</small>
                      ${!groupIsComplete
                        ? '<small class="shared-group-warning">Sortida parcial</small>'
                        : !inWindow
                          ? '<small class="shared-group-warning">Fora de l’horari de la sortida</small>'
                          : remainingGroups.length
                          ? `<small class="shared-group-warning">També: ${escapeHtml(remainingGroups.join(' + '))}</small>`
                          : ''}
                      ${allCompanions.has(block.placa) ? '<small class="shared-group-warning">Acompanyant</small>' : ''}
                    </span>
                  </label>
                `;
              }).join('')}
          </div>
        </article>
      `;
    }).join('');

    el.selectedGroups.querySelectorAll('[data-remove-group]').forEach((button) => {
      button.addEventListener('click', () => {
        toggleGroupOut(button.dataset.removeGroup);
      });
    });

    el.selectedGroups.querySelectorAll('[data-group-complete]').forEach((input) => {
      input.addEventListener('change', () => {
        setGroupCompleteness(input.dataset.groupComplete, input.checked);
      });
    });

    el.selectedGroups.querySelectorAll('[data-outing-hours]').forEach((control) => {
      control.querySelectorAll('select').forEach((select) => select.addEventListener('change', () => {
        const [from, to] = Array.from(control.querySelectorAll('select'), (item) => item.value);
        setGroupHours(control.dataset.outingHours, from, to);
      }));
    });

    el.selectedGroups.querySelectorAll('[data-group-released]').forEach((input) => {
      input.addEventListener('change', () => {
        setGroupReleased(input.dataset.groupReleased, input.value, input.checked);
      });
    });

    el.selectedGroups.querySelectorAll('[data-add-group-companion]').forEach((select) => {
      select.addEventListener('change', () => {
        if (select.value) addGroupCompanion(select.dataset.addGroupCompanion, select.value);
      });
    });

    el.selectedGroups.querySelectorAll('[data-remove-group-companion]').forEach((button) => {
      button.addEventListener('click', () => {
        removeGroupCompanion(button.dataset.removeGroupCompanion, button.dataset.teacher);
      });
    });
  }

  function toggleGroupOut(codi) {
    if (!state.canWrite || state.dayStatus === 'closed') return;
    if (!codi) return;
    const exclusions = releasedSelectionExclusions();
    if (state.grupsFora.has(codi)) {
      state.grupsFora.delete(codi);
      state.grupProfessorsFora.delete(codi);
      state.grupProfessorsAlliberats.delete(codi);
      state.partialGroups.delete(codi);
      state.grupHores.delete(codi);
      syncOutingAbsences();
    } else {
      state.grupsFora.add(codi);
      ensureGroupProfessorSelection(codi);
      state.partialGroups.delete(codi);
      syncOutingAbsences();
    }
    refreshAutomaticReleasedSelections(exclusions);
    renderGroupPicker();
    commitCoverageEdit();
    renderReleasedList();
  }

  function addGroupOut(codi) {
    if (!state.canWrite || state.dayStatus === 'closed') return;
    if (!codi) return;
    const exclusions = releasedSelectionExclusions();
    state.grupsFora.add(codi);
    ensureGroupProfessorSelection(codi);
    state.partialGroups.delete(codi);
    syncOutingAbsences();
    refreshAutomaticReleasedSelections(exclusions);
    el.groupSearch.value = '';
    renderGroupPicker();
    commitCoverageEdit();
    renderReleasedList();
  }

  // Inici i final de cada sessió del dia (el pati no és una opció: la sortida l'inclou o no).
  function outingHourOptions() {
    const text = (minutes) => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
    return hoursForSelectedDay()
      .filter((hora) => hora !== 'PATI' && minutesFromHour(hora) !== null)
      .map((hora) => ({ start: hora, end: text(minutesFromHour(hora) + 55) }));
  }

  function outingHoursControl(codi, disabled) {
    const options = outingHourOptions();
    if (!options.length) return '';
    const window = outingWindow(codi);
    const option = (value, selected, label = value) => `<option value="${escapeHtml(value)}" ${selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    return `
      <div class="outing-hours" data-outing-hours="${escapeHtml(codi)}">
        <span>Horari de la sortida</span>
        <label>Des de
          <select aria-label="Hora d'inici de la sortida" ${disabled}>
            ${option('', !window, 'Inici del dia')}
            ${options.map((item) => option(item.start, window?.from === item.start)).join('')}
          </select>
        </label>
        <label>Fins a
          <select aria-label="Hora de tornada de la sortida" ${disabled}>
            ${option('', !window, 'Final del dia')}
            ${options.map((item) => option(item.end, window?.to === item.end)).join('')}
          </select>
        </label>
      </div>
    `;
  }

  // Una sortida d'unes hores: fora d'aquest horari el grup i l'acompanyant hi són.
  function setGroupHours(codi, from, to) {
    if (!state.canWrite || state.dayStatus === 'closed' || !state.grupsFora.has(codi)) return;
    const options = outingHourOptions();
    const first = options[0]?.start;
    const last = options[options.length - 1]?.end;
    let start = from || first;
    let end = to || last;
    if (minutesFromHour(end) <= minutesFromHour(start)) {
      end = options.find((item) => item.start === start)?.end || last;
    }
    const exclusions = releasedSelectionExclusions();
    if (!start || !end || (start === first && end === last)) state.grupHores.delete(codi);
    else state.grupHores.set(codi, { from: start, to: end });
    refreshAutomaticReleasedSelections(exclusions);
    syncOutingAbsences();
    renderGroupPicker();
    commitCoverageEdit();
    renderReleasedList();
  }

  function setGroupCompleteness(codi, complete) {
    if (!state.canWrite || state.dayStatus === 'closed' || !state.grupsFora.has(codi)) return;
    const exclusions = releasedSelectionExclusions();
    if (complete) state.partialGroups.delete(codi);
    else state.partialGroups.add(codi);
    syncOutingAbsences();
    refreshAutomaticReleasedSelections(exclusions);
    renderGroupPicker();
    commitCoverageEdit();
    renderReleasedList();
  }

  function groupTeachingBlocksForGroup(codi, dia = diaXmlSeleccionat()) {
    if (!dia) return [];
    return groupTeachingBlocks(
      state.sessions.filter((sessio) => sessio.dia === dia && sessio.teClasse),
    )
      .filter((item) => item.grups.includes(codi))
      .sort(sortCoverageItems);
  }

  function groupProfessorKey(hora, placa) {
    return `${hora}|${placa}`;
  }

  function ensureGroupProfessorSelection(codi) {
    if (state.grupProfessorsFora.has(codi)) return;
    state.grupProfessorsFora.set(codi, new Set());
  }

  function groupCompanionTeacherIds(codi) {
    return Array.from(new Set(
      Array.from(state.grupProfessorsFora.get(codi) || [])
        .map((key) => key.split('|').slice(1).join('|'))
        .filter(Boolean),
    )).sort((a, b) => labelProfessor(a).localeCompare(labelProfessor(b), 'ca', { numeric: true }));
  }

  function allCompanionTeacherIds() {
    const teachers = new Set();
    state.grupProfessorsFora.forEach((keys) => {
      keys.forEach((key) => {
        const teacherId = key.split('|').slice(1).join('|');
        if (teacherId) teachers.add(teacherId);
      });
    });
    return teachers;
  }

  function addGroupCompanion(codi, placa) {
    if (!state.canWrite || state.dayStatus === 'closed' || !codi || !placa) return;
    const exclusions = releasedSelectionExclusions();
    ensureGroupProfessorSelection(codi);
    const professors = state.grupProfessorsFora.get(codi);
    const blocks = groupTeachingBlocksForGroup(codi).filter((item) => item.placa === placa);
    if (blocks.length) blocks.forEach((item) => professors.add(groupProfessorKey(item.hora, placa)));
    else professors.add(groupProfessorKey('*', placa));
    // Si ja cobria alguna guàrdia aquell dia, la deixa: aquelles files tornen a
    // quedar sense cobrir perquè s'hi assigni algú altre.
    state.assignacions.forEach((assigned, absenceId) => {
      if (assigned !== placa) return;
      state.assignacions.delete(absenceId);
      state.assignmentSources.delete(absenceId);
      state.cancelledAssignments.delete(absenceId);
    });
    refreshAutomaticReleasedSelections(exclusions);
    syncOutingAbsences();
    renderGroupPicker();
    commitCoverageEdit();
    renderReleasedList();
  }

  function removeGroupCompanion(codi, placa) {
    if (!state.canWrite || state.dayStatus === 'closed' || !codi || !placa) return;
    const exclusions = releasedSelectionExclusions();
    const professors = state.grupProfessorsFora.get(codi);
    if (!professors) return;
    Array.from(professors)
      .filter((key) => key.endsWith(`|${placa}`))
      .forEach((key) => professors.delete(key));
    refreshAutomaticReleasedSelections(exclusions);
    syncOutingAbsences();
    renderGroupPicker();
    commitCoverageEdit();
    renderReleasedList();
  }

  function defaultReleasedGroupKeys(codi, dia = diaXmlSeleccionat()) {
    const completeGroups = new Set(Array.from(state.grupsFora).filter((groupId) => !state.partialGroups.has(groupId)));
    const companions = allCompanionTeacherIds();
    return new Set(groupTeachingBlocksForGroup(codi, dia)
      .filter((block) => !companions.has(block.placa) && block.grups.every((groupId) => (
        completeGroups.has(groupId) && hourInOutingWindow(block.hora, outingWindow(groupId))
      )))
      .map((block) => groupProfessorKey(block.hora, block.placa)));
  }

  function setGroupReleased(codi, key, enabled) {
    if (!state.canWrite || state.dayStatus === 'closed' || !codi || !key) return;
    if (!state.grupProfessorsAlliberats.has(codi)) {
      state.grupProfessorsAlliberats.set(codi, defaultReleasedGroupKeys(codi));
    }
    const selected = state.grupProfessorsAlliberats.get(codi);
    if (enabled) selected.add(key);
    else selected.delete(key);
    commitCoverageEdit();
    renderReleasedList();
  }

  function releasedSelectionExclusions() {
    const exclusions = new Map();
    state.grupsFora.forEach((groupId) => {
      const selected = state.grupProfessorsAlliberats.get(groupId);
      if (!selected) return;
      exclusions.set(groupId, new Set(
        Array.from(defaultReleasedGroupKeys(groupId)).filter((key) => !selected.has(key)),
      ));
    });
    return exclusions;
  }

  function refreshAutomaticReleasedSelections(exclusions = new Map()) {
    state.grupsFora.forEach((groupId) => {
      const excluded = exclusions.get(groupId) || new Set();
      state.grupProfessorsAlliberats.set(groupId, new Set(
        Array.from(defaultReleasedGroupKeys(groupId)).filter((key) => !excluded.has(key)),
      ));
    });
  }

  function renderConvivenciaAdmin() {
    el.convivenciaAdminList = document.getElementById('convivencia-admin-list');
    if (!el.convivenciaAdminList) return;
    const hores = (state.resum?.hores || []).slice()
      .sort((a, b) => a.localeCompare(b, 'ca', { numeric: true }));
    if (!state.sessions.length || !hores.length) {
      el.convivenciaAdminList.innerHTML = '<div class="empty-small">Completa els tres fitxers per configurar la setmana.</div>';
      return;
    }

    const dies = ['1', '2', '3', '4', '5'];

    el.convivenciaAdminList.innerHTML = `
      <div class="convivencia-week">
        ${dies.map((dia) => `
          <section class="convivencia-day">
            <h3>${escapeHtml(parser.diaLabel(dia))}</h3>
            <div class="convivencia-day-slots">
              ${hores.map((hora, index) => {
                const key = convivenciaKey(dia, hora);
                const selected = convivenciaProfessors(dia, hora)[0] || '';
                const candidates = guardiaProfessorsForSlot(dia, hora);
                const selectedIsCandidate = candidates.some((candidate) => candidate.placa === selected);
                const emptyLabel = candidates.length ? 'Sense cobertura' : 'Cap professor de guàrdia';
                const options = candidates.map((candidate) => `
                  <option value="${escapeHtml(candidate.placa)}">
                    ${escapeHtml(`${candidate.convivencia ? 'GC · ' : ''}${candidate.label}`)}
                  </option>
                `).join('');
                const previousOption = selected && !selectedIsCandidate
                  ? `<option value="${escapeHtml(selected)}">${escapeHtml(`Assignació anterior · ${labelProfessor(selected)}`)}</option>`
                  : '';
                return `
                  <label class="convivencia-slot ${selected ? 'covered' : ''} ${candidates.length ? '' : 'without-guards'}">
                    <span class="convivencia-slot-time">
                      <strong>${index + 1}a</strong>
                      <small>${escapeHtml(hora)}</small>
                    </span>
                    <select data-convivencia-slot="${escapeHtml(key)}" aria-label="Convivència ${escapeHtml(parser.diaLabel(dia))} ${escapeHtml(hora)}">
                      <option value="">${emptyLabel}</option>
                      ${previousOption}
                      ${options}
                    </select>
                  </label>
                `;
              }).join('')}
            </div>
          </section>
        `).join('')}
      </div>
    `;

    el.convivenciaAdminList.querySelectorAll('[data-convivencia-slot]').forEach((select) => {
      const selected = convivenciaProfessors(...select.dataset.convivenciaSlot.split('|'))[0] || '';
      select.value = selected;
      select.disabled = !state.canWrite || state.persistenceStatus === 'saving';
      select.addEventListener('change', async () => {
        const key = select.dataset.convivenciaSlot;
        if (select.value) state.convivencia.set(key, new Set([select.value]));
        else state.convivencia.set(key, new Set());
        renderConvivenciaAdmin();
        commitCoverageEdit();
        await saveConvivencia();
      });
    });
  }

  function render() {
    if (state.contextReady && !state.canWrite) {
      lastCoverageView = null;
      const visibleDay = state.dayLoaded && Boolean(state.publicDay) && state.dayPersistenceStatus !== 'loading';
      el.workspace.classList.toggle('hidden', !visibleDay);
      el.empty.classList.toggle('hidden', visibleDay);
      const now = new Date();
      const today = state.date === localDateString(now);
      patchCoverage(
        renderPublicCoverage(state.publicDay, { now: today ? now : null, viewer: state.viewerName }),
        `public:${state.courseId}:${state.date}`,
      );
      if (visibleDay && today) jumpToCurrentHourOnce(now);
      el.printDateLabel.textContent = formatData(state.date);
      setOutingsLine(renderDayNotice(state.publicDay?.notice) + renderOutingsLine(state.publicDay?.groupsOut));
      return;
    }
    const ready = state.contextReady
      && state.persistenceStatus !== 'loading'
      && state.dayPersistenceStatus !== 'loading'
      && state.dayLoaded;
    const hasSchedule = Boolean(state.sessions.length);
    const hasVisibleDay = (state.isAdmin && !state.teacherView)
      || ['published', 'closed'].includes(state.dayStatus);
    const teDades = ready && hasSchedule && hasVisibleDay;
    el.workspace.classList.toggle('hidden', !teDades);
    el.empty.classList.toggle('hidden', teDades);
    if (!ready) return;

    renderConvivenciaAdmin();
    if (!teDades) return;

    renderInitialData();
    renderGroupPicker();
    renderSchedule();
    renderCoverage();
    renderReleasedList();
  }

  // Vista del professorat: porta una hora a dalt, sota la barra superior i, en mòbil,
  // sota el resum de les guàrdies pròpies, que hi queden fixos.
  function scrollPublicHourIntoView(key, behavior = 'smooth') {
    const section = Array.from(el.coverageList.querySelectorAll('[data-public-hour]'))
      .find((node) => node.dataset.publicHour === String(key));
    if (!section) return;
    const nav = document.querySelector('.app-nav')?.getBoundingClientRect().height || 0;
    const summary = el.coverageList.querySelector('.my-guards');
    const pinned = summary && getComputedStyle(summary).position === 'sticky' ? summary.getBoundingClientRect().height + 6 : 0;
    window.scrollTo({ top: section.getBoundingClientRect().top + window.scrollY - nav - pinned - 12, behavior });
  }

  // En obrir el dia d'avui al mòbil, la vista comença a l'hora en curs (una sola
  // vegada per dia: després no es mou mentre algú la llegeix).
  function jumpToCurrentHourOnce(now) {
    const key = `${state.courseId}|${state.date}`;
    if (jumpedToCurrentHour === key) return;
    const hours = state.publicDay?.hours || [];
    const current = currentPublicHourKey(hours, now);
    if (!current) return;
    jumpedToCurrentHour = key;
    if (current === String(hours[0]?.key) || !window.matchMedia('(max-width: 820px)').matches) return;
    window.requestAnimationFrame(() => scrollPublicHourIntoView(current, 'auto'));
  }

  // La línia queda fixa sota la barra; el resum de guàrdies pròpies (mòbil) es col·loca a sota.
  function setOutingsLine(html) {
    if (!el.outingsLine) return;
    if (el.outingsLine.innerHTML !== html) el.outingsLine.innerHTML = html;
    document.documentElement.style.setProperty('--outings-line-height', `${el.outingsLine.offsetHeight}px`);
  }

  // A la gestió, la línia fixa mostra l'avís tal com el veurà el professorat i les sortides.
  function refreshAdminTopLine() {
    setOutingsLine(renderDayNotice(state.comentaris.get(DAY_NOTICE_KEY)) + renderOutingsLine(outingGroups()));
  }

  function outingGroups() {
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



  function renderSchedule() {
    const dia = diaXmlSeleccionat();
    if (!state.professor) {
      el.scheduleTitle.textContent = 'Sessions del professor';
      el.addAllHours.disabled = true;
      el.clearMissing.disabled = true;
      el.scheduleGrid.innerHTML = '<div class="empty-small">Cerca i selecciona el professor que falta.</div>';
      return;
    }
    const professorLabel = labelProfessor(state.professor);
    const items = currentProfessorDayItems();
    const selectableItems = items.filter(isAbsenceSelectable);

    el.scheduleTitle.textContent = `${professorLabel} · ${parser.diaLabel(dia)}`;
    el.addAllHours.disabled = state.dayStatus === 'closed' || !selectableItems.length;
    el.clearMissing.disabled = state.dayStatus === 'closed' || !selectableItems.some((item) => state.absencies.has(item.id));

    if (!items.length) {
      renderEmptySchedule(dia);
      return;
    }

    el.scheduleGrid.innerHTML = items.map((item) => {
      const selectable = isAbsenceSelectable(item);
      const checked = state.absencies.has(item.id) ? 'checked' : '';
      const disabled = selectable && state.dayStatus !== 'closed' ? '' : 'disabled';
      const tipus = tipusItem(item);
      const pati = item.hora === 'PATI';
      return `
        <label class="schedule-item ${selectable ? '' : 'schedule-item-muted'}">
          <input type="checkbox" data-absence="${escapeHtml(item.id)}" ${checked} ${disabled} />
          <span class="schedule-time">${escapeHtml(scheduleHourText(item.hora))}</span>
          <span class="schedule-main">
            <strong>${escapeHtml(pati ? 'Guàrdia de pati' : formatMateria(item))}</strong>
            ${pati ? '' : `<small>${escapeHtml(formatBlocCurt(item))}</small>`}
          </span>
          <span class="schedule-type">${escapeHtml(tipus)}</span>
        </label>
      `;
    }).join('');

    el.scheduleGrid.querySelectorAll('[data-absence]').forEach((input) => {
      input.addEventListener('change', () => {
        const item = items.find((candidate) => candidate.id === input.dataset.absence);
        if (input.checked && item) {
          state.absencies.set(item.id, item);
          state.outingAbsenceIds.delete(item.id);
          state.outingDismissed.delete(item.id);
        } else {
          dismissOutingAbsence(input.dataset.absence);
          state.absencies.delete(input.dataset.absence);
          state.assignacions.delete(input.dataset.absence);
          state.assignmentSources.delete(input.dataset.absence);
          state.comentaris.delete(input.dataset.absence);
        }
        commitCoverageEdit();
      });
    });
  }

  function renderEmptySchedule(dia) {
    const weekItems = allProfessorWeekItems();
    if (!weekItems.length) {
      el.scheduleGrid.innerHTML = '<div class="empty-small">Aquest professor no té sessions al GPU001 carregat.</div>';
      return;
    }

    const byDay = new Map();
    weekItems.forEach((item) => {
      if (!byDay.has(item.dia)) byDay.set(item.dia, []);
      byDay.get(item.dia).push(item);
    });

    const dayButtons = Array.from(byDay.entries())
      .sort(([diaA], [diaB]) => Number(diaA) - Number(diaB))
      .map(([itemDia, dayItems]) => {
        const hores = Array.from(new Set(dayItems.map((item) => item.hora).filter(Boolean)))
          .sort(compareScheduleHours)
          .map(scheduleHourText);
        return `
          <button type="button" class="ghost" data-jump-day="${escapeHtml(itemDia)}">
            ${escapeHtml(parser.diaLabel(itemDia))} · ${escapeHtml(hores.join(', ') || 'sense hora')}
          </button>
        `;
      })
      .join('');

    el.scheduleGrid.innerHTML = `
      <div class="empty-small schedule-empty">
        <p>Aquest professor no té sessions a ${escapeHtml(parser.diaLabel(dia))}.</p>
        <div class="day-jumps">${dayButtons}</div>
      </div>
    `;

    el.scheduleGrid.querySelectorAll('[data-jump-day]').forEach((button) => {
      button.addEventListener('click', () => setDateToXmlDay(button.dataset.jumpDay));
    });
  }

  // Domain normalization runs at edit/load boundaries, never while drawing.
  function reconcileCoverageState() {
    if (!state.canWrite || !state.dayLoaded || state.dayStatus === 'closed') return;
    if (state.professor) trimCurrentProfessorAbsences(currentProfessorDayItems());
    // Share immutable inputs within this pass; availability always reads
    // the current absences/assignments, including changes made in this pass.
    coverageDerived = { releasedBySlot: new Map(), convivenciaBySlot: new Map() };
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
    coverageDerived = null;
  }

  // Desfer: instantània de la jornada abans d'una acció destructiva o massiva.
  // Restaurar-la és una edició més (es desa amb la comprovació de conflictes).
  const UNDO_TIMEOUT = 8000;

  // Una absència d'acompanyant que es treu a mà queda treta: no la torna a posar la sortida.
  function dismissOutingAbsence(absenceId) {
    if (!state.outingAbsenceIds.has(absenceId)) return;
    state.outingAbsenceIds.delete(absenceId);
    state.outingDismissed.add(absenceId);
  }

  function captureDayEdits() {
    return {
      date: state.date,
      absencies: new Map(state.absencies),
      assignacions: new Map(state.assignacions),
      assignmentSources: new Map(state.assignmentSources),
      comentaris: new Map(state.comentaris),
      cancelledAssignments: new Set(state.cancelledAssignments),
      overriddenCoTeacherAssignments: new Set(state.overriddenCoTeacherAssignments),
      outingAbsenceIds: new Set(state.outingAbsenceIds),
      outingDismissed: new Set(state.outingDismissed),
    };
  }

  function offerUndo(message, snapshot) {
    undoCounter += 1;
    const id = undoCounter;
    pendingUndo = { id, snapshot, timer: setTimeout(() => { if (pendingUndo?.id === id) clearUndo(); }, UNDO_TIMEOUT) };
    state.undoToast = { id, message };
  }

  function clearUndo() {
    if (pendingUndo) clearTimeout(pendingUndo.timer);
    pendingUndo = null;
    state.undoToast = null;
  }

  function applyUndo() {
    const undo = pendingUndo;
    clearUndo();
    if (!undo || !state.canWrite || undo.snapshot.date !== state.date || state.dayStatus === 'closed') return;
    const { snapshot } = undo;
    ['absencies', 'assignacions', 'assignmentSources', 'comentaris'].forEach((key) => {
      state[key].clear();
      snapshot[key].forEach((value, entry) => state[key].set(entry, value));
    });
    ['cancelledAssignments', 'overriddenCoTeacherAssignments', 'outingAbsenceIds', 'outingDismissed'].forEach((key) => {
      if (!snapshot[key]) return;
      state[key].clear();
      snapshot[key].forEach((value) => state[key].add(value));
    });
    renderSchedule();
    commitCoverageEdit({ renderAll: true });
  }

  function commitCoverageEdit({ renderAll = false } = {}) {
    if (state.contextReady && state.dayLoaded) reconcileCoverageState();
    if (renderAll) render();
    else renderCoverage();
    if (state.contextReady) scheduleDaySave();
  }

  // Igual que commitCoverageEdit, però per a recàlculs sense cap edició de l'usuari.
  function commitAutomaticCoverage(options) {
    runAutomaticNormalization(() => commitCoverageEdit(options));
  }

  // Només es marca com a automàtic si abans l'estat estava net o ja era
  // automàtic: una edició real prèvia no es pot amagar darrere d'un recàlcul.
  function runAutomaticNormalization(work) {
    const clean = !hasUnsavedDay() || daySignature() === autoNormalizedSignature;
    work();
    autoNormalizedSignature = clean ? daySignature() : null;
  }

  function renderCoverage() {
    if (state.canWrite) refreshAdminTopLine();
    // A metadata refresh or an unrelated UI action must not recalculate every
    // candidate list. Small mutable inputs are compared by value; parsed
    // schedule inputs are replaced/reindexed together at configuration loads.
    const view = {
      index: scheduleIndex, reference: state.referencia, teachers: state.professoratUntis, summary: state.resum,
      signature: JSON.stringify({
        course: state.courseId, date: state.date, day: serializableDay(),
        canWrite: state.canWrite, teacherView: state.teacherView,
        codes: Array.from(state.guardiaCodes), exclusions: Array.from(state.excludedTeacherIds),
        counts: Array.from(state.guardCounts),
        convivencia: Array.from(state.convivencia, ([slot, teachers]) => [slot, Array.from(teachers)]),
        patio: state.patiConfig, presets: state.observationPresets,
        directory: state.teacherDirectory.map(({ id, codiUntis, name }) => [id, codiUntis, name]),
      }),
    };
    if (lastCoverageView && Object.keys(view).every((key) => view[key] === lastCoverageView[key])) return;
    coverageDerived = { releasedBySlot: new Map(), convivenciaBySlot: new Map() };
    const coverageItems = mergeSharedClassroomAbsences({ sessions: state.sessions, absences: selectedAbsenceItems() });
    el.printDateLabel.textContent = formatData(state.date);

    const warning = hasGuardiaCandidates()
      ? ''
      : `<div class="empty-small no-print">Marca l'activitat de guàrdia per trobar professorat disponible.</div>`;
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
    const html = warning + renderDayNoticeEditor() + dayHours.map((hora) => {
      const items = selectedByHour.get(hora) || [];
      const visibleItems = hora === 'PATI' ? [] : items;
      const statuses = visibleItems.map(coverageStatus);
      const openItems = statuses.filter((status) => status === 'open').length;
      const substitutions = statuses.filter((status) => NEEDS_COVER_STATUSES.includes(status)).length;
      const progress = !visibleItems.length ? (hora === 'PATI' ? '' : 'is-empty') : openItems ? 'has-open' : 'is-covered';
      const coverState = hora === 'PATI' ? '' : coverStateClass(substitutions);
      const countLabel = hora === 'PATI'
        ? (items.length ? `${items.length} ${items.length === 1 ? 'absència' : 'absències'}` : 'Sense absències')
        : coverCountLabel(items.length, substitutions);
      return `
      <section data-coverage-session="${escapeHtml(hora)}" class="coverage-session ${hora === 'PATI' ? 'pati-session' : ''} ${hora === seventhHour ? 'seventh-session' : ''} ${progress} ${coverState}">
        <div class="coverage-session-head">
          <h3>${escapeHtml(horaLabel(hora))}</h3>
          ${openItems ? `<em class="session-pending no-print">${openItems} sense cobrir</em>` : ''}
          <span>${countLabel}</span>
        </div>
        ${hora === 'PATI' ? renderPatiForDate() : ''}
        ${visibleItems.length ? `
          <div class="coverage-session-list">
            <div class="coverage-table">
              <div class="coverage-row coverage-row-head">
                <span>Professor/a</span>
                <span>Grup, matèria i aula</span>
                <span>Professor/a preassignat/ada</span>
                <span>Observacions</span>
              </div>
              ${visibleItems.map(renderCoverageRow).join('')}
            </div>
          </div>
        ` : ''}
        ${hora === seventhHour ? renderSeventhObservation() : ''}
      </section>
    `;
    }).join('');
    patchCoverage(html, `admin:${state.courseId}:${state.date}`);
    bindCoverageControls();
    coverageDerived = null;
    lastCoverageView = view;
  }

  function bindCoverageControls() {
    const bindOnce = (node) => {
      if (boundCoverageControls.has(node)) return false;
      boundCoverageControls.add(node);
      return true;
    };

    el.coverageList.querySelectorAll('[data-assignacio]').forEach((select) => {
      if (!bindOnce(select)) return;
      select.addEventListener('change', () => {
        if (state.dayStatus === 'closed') return;
        state.cancelledAssignments.delete(select.dataset.assignacio);
        const classroomPartner = select.dataset.coTeacher || '';
        if (select.value === classroomPartner && classroomPartner) {
          state.overriddenCoTeacherAssignments.delete(select.dataset.assignacio);
        } else {
          state.overriddenCoTeacherAssignments.add(select.dataset.assignacio);
        }
        if (select.value) {
          const absence = state.absencies.get(select.dataset.assignacio);
          const candidate = absence
            ? guardiesPerFranja(absence.dia, absence.hora, absence.placa, absence.id)
              .find((item) => item.placa === select.value)
            : null;
          state.assignacions.set(select.dataset.assignacio, select.value);
          state.assignmentSources.set(
            select.dataset.assignacio,
            select.value === classroomPartner
              ? 'co-teacher'
              : candidate?.alliberaments?.length ? 'released' : candidate?.outsideDuty ? 'other' : 'guard',
          );
        } else {
          state.assignacions.delete(select.dataset.assignacio);
          state.assignmentSources.delete(select.dataset.assignacio);
        }
        commitCoverageEdit();
      });
    });

    el.coverageList.querySelectorAll('[data-clear-assignacio]').forEach((button) => {
      if (!bindOnce(button)) return;
      button.addEventListener('click', () => {
        if (!state.canWrite || state.dayStatus === 'closed') return;
        state.assignacions.delete(button.dataset.clearAssignacio);
        state.assignmentSources.delete(button.dataset.clearAssignacio);
        commitCoverageEdit();
      });
    });

    el.coverageList.querySelectorAll('[data-comment]').forEach((input) => {
      if (!bindOnce(input)) return;
      fitCommentEditor(input);
      input.addEventListener('input', () => {
        fitCommentEditor(input);
        if (state.dayStatus === 'closed') return;
        updateComment(input.dataset.comment, input.value, { typing: true });
        const preset = Array.from(el.coverageList.querySelectorAll('[data-comment-preset]'))
          .find((node) => node.dataset.commentPreset === input.dataset.comment);
        if (preset) preset.value = '';
      });
      // En sortir del camp, el text ja és definitiu: es desa sense esperar.
      input.addEventListener('change', () => {
        if (state.dayStatus !== 'closed') scheduleDaySave();
      });
    });

    el.coverageList.querySelectorAll('[data-comment-preset]').forEach((select) => {
      if (!bindOnce(select)) return;
      select.addEventListener('change', () => {
        if (state.dayStatus === 'closed' || !select.value) return;
        const input = Array.from(el.coverageList.querySelectorAll('[data-comment]'))
          .find((node) => node.dataset.comment === select.dataset.commentPreset);
        const phrase = select.value.trim();
        const current = input?.value.trim() || '';
        const alreadyIncluded = current.split(/\s+·\s+/)
          .some((part) => normalizeSearch(part) === normalizeSearch(phrase));
        const next = alreadyIncluded ? current : [current, phrase].filter(Boolean).join(' · ');
        if (input) {
          input.value = next;
          fitCommentEditor(input);
        }
        select.value = '';
        updateComment(select.dataset.commentPreset, next);
      });
    });

    el.coverageList.querySelectorAll('[data-remove-absence]').forEach((button) => {
      if (!bindOnce(button)) return;
      button.addEventListener('click', () => {
        if (state.dayStatus === 'closed') return;
        const snapshot = captureDayEdits();
        const absenceIds = (button.dataset.removeAbsences || button.dataset.removeAbsence).split(',').filter(Boolean);
        absenceIds.forEach((absenceId) => {
          dismissOutingAbsence(absenceId);
          state.absencies.delete(absenceId);
          state.assignacions.delete(absenceId);
          state.assignmentSources.delete(absenceId);
          state.comentaris.delete(absenceId);
          state.cancelledAssignments.delete(absenceId);
          state.overriddenCoTeacherAssignments.delete(absenceId);
        });
        renderSchedule();
        commitCoverageEdit();
        offerUndo(absenceIds.length === 1 ? "S'ha eliminat l'absència." : `S'han eliminat ${absenceIds.length} absències.`, snapshot);
      });
    });

    el.coverageList.querySelectorAll('[data-pati-zone-override]').forEach((select) => {
      if (!bindOnce(select)) return;
      select.addEventListener('change', () => updatePatiZoneOverride(select));
    });
    el.coverageList.querySelectorAll('[data-cancel-assignment]').forEach((input) => {
      if (!bindOnce(input)) return;
      input.addEventListener('change', () => {
        if (state.dayStatus === 'closed') return;
        if (input.checked) state.cancelledAssignments.add(input.dataset.cancelAssignment);
        else state.cancelledAssignments.delete(input.dataset.cancelAssignment);
        commitCoverageEdit();
      });
    });
  }

  const supportsFieldSizing = typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content');

  function fitCommentEditor(textarea) {
    if (supportsFieldSizing || !textarea.closest('.comment-editor')) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${textarea.scrollHeight + 2}px`;
  }

  function updateComment(id, rawValue, { typing = false } = {}) {
    const value = String(rawValue || '').trim();
    if (value) state.comentaris.set(id, value);
    else state.comentaris.delete(id);
    const printComment = Array.from(el.coverageList.querySelectorAll('[data-comment-print]'))
      .find((node) => node.dataset.commentPrint === id);
    if (printComment) {
      const prefix = id === PATI_COMMENT_KEY
        ? 'Observacions del pati'
        : id === SEVENTH_COMMENT_KEY
          ? 'Observacions de la 7a hora'
          : 'Comentari';
      printComment.textContent = value ? `${prefix}: ${value}` : '';
    }
    if (id === DAY_NOTICE_KEY) refreshAdminTopLine();
    scheduleDaySave({ delay: typing ? TEXT_SAVE_DELAY : DAY_SAVE_DELAY });
  }

  function autoAssignCoverage() {
    const reportResult = (ok, message) => {
      window.dispatchEvent(new CustomEvent('guardies:auto-assign-result', { detail: { ok, message } }));
    };
    if (!state.canWrite || state.dayStatus === 'closed') {
      reportResult(false, 'La jornada no es pot modificar.');
      return;
    }

    const pending = mergeSharedClassroomAbsences({ sessions: state.sessions, absences: selectedAbsenceItems() }).filter((item) => (
      !item.sessions?.some(isPatiGuardiaSession) && !isGuardiaItem(item) && !state.assignacions.has(item.id)
      && !returnsToOwnGroup(item) && !classWithGroupsOut(item)
    ));
    if (!pending.length) {
      reportResult(false, 'No hi ha guàrdies pendents.');
      return;
    }
    const snapshot = captureDayEdits();

    const projectedCounts = new Map();
    state.assignacions.forEach((teacherId, absenceId) => {
      const source = state.assignmentSources.get(absenceId);
      const absence = state.absencies.get(absenceId);
      const key = projectedGuardCountKey(teacherId, source, absence?.dia, absence?.hora);
      if (!key) return;
      projectedCounts.set(key, (projectedCounts.get(key) || 0) + 1);
    });

    let assigned = 0;
    pending.forEach((item) => {
      // Inclou les assignades en aquesta mateixa passada (ja són a state.assignacions).
      const releasedToday = releasedCountsToday(item.id);
      const candidates = guardiesPerFranja(item.dia, item.hora, item.placa, item.id)
        .map((candidate) => ({
          ...candidate,
          source: candidate.alliberaments?.length ? 'released' : candidate.guardies?.length ? 'guard' : '',
        }))
        .filter((candidate) => candidate.source && !candidate.unavailable && !candidate.convivencia && !candidate.outsideDuty)
        .sort((a, b) => {
          const sourceRank = (a.source === 'released' ? 0 : 1) - (b.source === 'released' ? 0 : 1);
          if (sourceRank) return sourceRank;
          // Alliberats: primer qui menys en fa aquest dia (només aquest dia).
          if (a.source === 'released') {
            const todayRank = (releasedToday.get(a.placa) || 0) - (releasedToday.get(b.placa) || 0);
            return todayRank || catalanCollator.compare(labelProfessor(a.placa), labelProfessor(b.placa));
          }
          const keyA = projectedGuardCountKey(a.placa, a.source, item.dia, item.hora);
          const keyB = projectedGuardCountKey(b.placa, b.source, item.dia, item.hora);
          const countRank = (guardCount(a.placa, a.source, item.dia, item.hora) + (projectedCounts.get(keyA) || 0))
            - (guardCount(b.placa, b.source, item.dia, item.hora) + (projectedCounts.get(keyB) || 0));
          if (countRank) return countRank;
          return catalanCollator.compare(labelProfessor(a.placa), labelProfessor(b.placa));
        });
      const selected = candidates[0];
      if (!selected) return;
      state.assignacions.set(item.id, selected.placa);
      state.assignmentSources.set(item.id, selected.source);
      state.cancelledAssignments.delete(item.id);
      const projectedKey = projectedGuardCountKey(selected.placa, selected.source, item.dia, item.hora);
      projectedCounts.set(projectedKey, (projectedCounts.get(projectedKey) || 0) + 1);
      assigned += 1;
    });

    commitCoverageEdit();
    const uncovered = pending.length - assigned;
    const message = `${assigned} ${assigned === 1 ? 'assignada' : 'assignades'}${uncovered ? ` · ${uncovered} sense cobrir` : ''}`;
    reportResult(assigned > 0, message);
    if (assigned) offerUndo(`S'han assignat ${assigned} ${assigned === 1 ? 'guàrdia' : 'guàrdies'} automàticament.`, snapshot);
  }


  // Avís general del dia: un sol camp a dalt del full. Surt fix a dalt de la vista del
  // professorat i a Pantalles mentre la jornada està publicada.
  function renderDayNoticeEditor() {
    const notice = state.comentaris.get(DAY_NOTICE_KEY) || '';
    return `
      <label class="day-notice-editor no-print">
        <span>Avís general del dia <small>El veuen el professorat i Pantalles, sempre a dalt, quan la jornada està publicada.</small></span>
        <textarea
          data-comment="${DAY_NOTICE_KEY}"
          rows="1"
          maxlength="2000"
          placeholder="Per exemple: Claustre a les 14:00 a la biblioteca"
          ${state.dayStatus === 'closed' ? 'disabled' : ''}
        >${escapeHtml(notice)}</textarea>
      </label>
    `;
  }

  function renderSeventhObservation() {
    const observation = state.comentaris.get(SEVENTH_COMMENT_KEY) || '';
    const control = state.canWrite ? `
      <label class="seventh-observation no-print">
        <span>Observacions de la 7a hora</span>
        <textarea
          data-comment="${SEVENTH_COMMENT_KEY}"
          rows="2"
          placeholder="Indicacions de la cap d’estudis…"
          ${state.dayStatus === 'closed' ? 'disabled' : ''}
        >${escapeHtml(observation)}</textarea>
      </label>
    ` : observation ? `<p class="seventh-observation-readonly">${escapeHtml(observation)}</p>` : '';
    return `
      ${control}
      <p class="seventh-observation-print print-only" data-comment-print="${SEVENTH_COMMENT_KEY}">${observation ? `Observacions de la 7a hora: ${escapeHtml(observation)}` : ''}</p>
    `;
  }

  function renderPatiForDate() {
    if (!state.patiConfig) {
      return '<div class="pati-info-strip empty"><span>Zones de pati</span><p>Encara no hi ha una rotació configurada.</p></div>';
    }
    const reason = nonTeachingReason(state.date, state.patiConfig);
    if (reason) {
      return `
        <div class="pati-info-strip holiday">
          <span>Pati no lectiu</span>
          <p>${escapeHtml(reason.label)}</p>
        </div>
      `;
    }
    const assignments = patioAssignmentsForDate(state.date, state.patiConfig)
      .filter((assignment) => !isExcludedTeacher(assignment.teacherId));
    if (!assignments.length) {
      return '<div class="pati-info-strip empty"><span>Zones de pati</span><p>Sense professorat de GP configurat per a aquest dia.</p></div>';
    }
    const observation = state.comentaris.get(PATI_COMMENT_KEY) || '';
    const observationControl = state.canWrite ? `
      <label class="pati-observation no-print">
        <span>Observacions del pati</span>
        <textarea
          data-comment="${PATI_COMMENT_KEY}"
          rows="2"
          placeholder="Canvis, incidències o indicacions per al pati…"
          ${state.dayStatus === 'closed' ? 'disabled' : ''}
        >${escapeHtml(observation)}</textarea>
      </label>
    ` : observation ? `<p class="pati-observation-readonly">${escapeHtml(observation)}</p>` : '';
    return `
      <div class="pati-info-strip">
        <span>Zones de pati</span>
        <div class="pati-content">
          <div class="pati-zone-grid">
            ${assignments.map((assignment) => {
            const absent = isProfessorAbsentAtHour(diaXmlSeleccionat(), 'PATI', assignment.teacherId);
            const zoneControl = state.canWrite ? `
              <select
                class="pati-zone-select no-print"
                data-pati-zone-override="${escapeHtml(assignment.teacherId)}"
                data-pati-base-zone="${escapeHtml(assignment.baseZoneId)}"
                aria-label="Zona de ${escapeHtml(labelProfessor(assignment.teacherId))} per al ${escapeHtml(state.date)}"
              >
                <option value="">${escapeHtml(assignment.baseZoneName)} · rotació</option>
                ${state.patiConfig.zones.map((zone) => `
                  <option value="${escapeHtml(zone.id)}" ${assignment.overridden && zone.id === assignment.zoneId ? 'selected' : ''}>
                    ${escapeHtml(zone.name)}
                  </option>
                `).join('')}
              </select>
              <strong class="pati-zone-name print-only">${escapeHtml(assignment.zoneName)}</strong>
            ` : `<strong class="pati-zone-name">${escapeHtml(assignment.zoneName)}</strong>`;
            return `
              <article
                class="pati-zone-card ${absent ? 'absent' : ''} ${assignment.overridden ? 'overridden' : ''}"
                aria-label="${escapeHtml(`${assignment.zoneName}: ${labelProfessor(assignment.teacherId)}${absent ? ', absent' : ''}`)}"
              >
                ${zoneControl}
                <span class="pati-teacher-name no-print">${escapeHtml(labelProfessor(assignment.teacherId))}</span>
                <span class="pati-teacher-name print-only">${escapeHtml(labelProfessor(assignment.teacherId, true))}</span>
                ${absent
                  ? '<small class="pati-absence-badge">Absent</small>'
                  : assignment.overridden
                    ? '<small class="pati-override-badge">Canvi d\'avui</small>'
                    : '<small class="pati-card-spacer" aria-hidden="true">&nbsp;</small>'}
              </article>
            `;
            }).join('')}
          </div>
          ${observationControl}
          <p class="pati-observation-print print-only" data-comment-print="${PATI_COMMENT_KEY}">${observation ? `Observacions del pati: ${escapeHtml(observation)}` : ''}</p>
        </div>
      </div>
    `;
  }

  async function updatePatiZoneOverride(select) {
    if (!state.canWrite || !state.patiConfig) return;
    const teacherId = select.dataset.patiZoneOverride;
    const day = diaXmlSeleccionat();
    const previous = state.patiConfig;
    const change = { day, date: state.date, teacherId, zoneId: select.value,
      baseZoneId: select.dataset.patiBaseZone };
    try {
      // Pot fallar si una altra sessió ha tret aquest professor o aquesta zona.
      state.patiConfig = applyPatioZoneOverride(previous, change);
      renderCoverage();
      state.persistenceStatus = 'saving';
      state.patiConfig = await saveGuardiesPatiZoneOverride(state.courseId, change);
      // Només la zona canviada a mà avisa el professor; tornar a la rotació no.
      if (change.zoneId && change.zoneId !== change.baseZoneId) queueTeacherMails(state.courseId, [patioZoneMail(change)]);
      if (['published', 'closed'].includes(state.dayStatus)) await syncPublicGuardiesDay();
      state.persistenceStatus = 'ready';
      showError('');
      window.dispatchEvent(new CustomEvent('guardies:pati-updated'));
    } catch (error) {
      state.patiConfig = previous;
      state.persistenceStatus = 'error';
      showError(`No s'ha pogut canviar la zona del pati. ${friendlyError(error)}`);
      renderCoverage();
      // Si la configuració no ha canviat, el full no es torna a pintar: el
      // desplegable ha de tornar igualment a l'opció desada.
      if (select.isConnected) select.value = select.querySelector('option[selected]')?.value ?? '';
    }
  }

  function mergeSessions(scheduleSessions, guardSessions) {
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

  function patioRosterSignature() {
    return JSON.stringify(Object.entries(state.patiConfig?.weekdayTeachers || {})
      .map(([dia, teachers]) => [dia, (teachers || []).map(({ teacherId }) => teacherId)]));
  }

  // El torn de pati el decideix la configuració de l'app. L'id resultant
  // (placa|dia|PATI|||GP) coincideix amb el de les absències ja desades.
  function patioRosterSessions(baseSessions) {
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

  function catalanCompare(left, right) {
    return catalanCollator.compare(left, right);
  }


  function sessionsProfessorDia(placa, dia) {
    return (scheduleIndex.byTeacherDay.get(`${placa}|${dia}`) || []).filter(isMeaningfulSession);
  }

  function allProfessorWeekItems() {
    return parser.agruparSessionsCobertura(state.sessions.filter((sessio) => sessio.placa === state.professor && isMeaningfulSession(sessio)))
      .sort((a, b) => {
        const dia = Number(a.dia) - Number(b.dia);
        if (dia) return dia;
        return compareScheduleHours(a.hora, b.hora);
      });
  }

  function currentProfessorDayItems() {
    const dia = diaXmlSeleccionat();
    return dedupeScheduleItems(parser.agruparSessionsCobertura(sessionsProfessorDia(state.professor, dia)))
      .sort((a, b) => compareScheduleHours(a.hora, b.hora));
  }

  // El pati sempre és de 10:45 a 11:15, encara que no tingui hora pròpia a Untis.
  function scheduleHourText(hora) {
    return hora === 'PATI' ? PATI_START : hora;
  }

  function compareScheduleHours(a, b) {
    const minutesA = minutesFromHour(scheduleHourText(a));
    const minutesB = minutesFromHour(scheduleHourText(b));
    return minutesA !== null && minutesB !== null ? minutesA - minutesB : sortHours(a, b);
  }

  function dedupeScheduleItems(items) {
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

  function selectedAbsenceItems() {
    const dia = diaXmlSeleccionat();
    return Array.from(state.absencies.values())
      .filter((item) => item.dia === dia)
      .sort(sortCoverageItems);
  }

  function consolidateMergedCoverageState(items) {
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

  function convivenciaKey(dia, hora) {
    return `${dia || ''}|${hora || ''}`;
  }

  function guardiaSessionText(sessio) {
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

  function isConvivenciaGuardiaSession(sessio) {
    const text = guardiaSessionText(sessio);
    return (
      /(^|\s)(gc|gconv)(\s|$)/.test(text) ||
      text.includes('convivencia')
    );
  }

  function isPatiGuardiaSession(sessio) {
    const text = guardiaSessionText(sessio);
    return sessio?.activitat === 'GP' || text.includes('guardia pati');
  }

  function guardiaProfessorsForSlot(dia, hora) {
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

  function detectedConvivenciaProfessors(dia, hora) {
    return guardiaProfessorsForSlot(dia, hora)
      .filter((professor) => professor.convivencia)
      .map((professor) => professor.placa);
  }

  function convivenciaProfessors(dia, hora) {
    const key = convivenciaKey(dia, hora);
    if (coverageDerived?.convivenciaBySlot.has(key)) return coverageDerived.convivenciaBySlot.get(key);
    const professors = state.convivencia.get(key);
    const effective = state.convivencia.has(key)
      ? Array.from(professors || [])
      : detectedConvivenciaProfessors(dia, hora);
    const result = effective
      .filter((teacherId) => teacherId && !isExcludedTeacher(teacherId))
      .sort((a, b) => labelProfessor(a).localeCompare(labelProfessor(b), 'ca', { numeric: true }));
    coverageDerived?.convivenciaBySlot.set(key, result);
    return result;
  }

  function isConvivenciaProfessor(dia, hora, placa) {
    return convivenciaProfessors(dia, hora).includes(placa);
  }

  function isMeaningfulSession(sessio) {
    return Boolean(sessio?.teClasse || sessio?.teActivitat);
  }

  function guardiesPerFranja(dia, hora, professorAbsent, currentAbsenceId = '') {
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
  function releasedCountsToday(exceptAbsenceId = '') {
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
  function slotUnavailableTeachers(dia, hora, currentAbsenceId = '') {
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

  function allProfessorIds() {
    if (cachedAllProfessorIds) return cachedAllProfessorIds;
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
    cachedAllProfessorIds = Array.from(ids).filter((teacherId) => !isExcludedTeacher(teacherId));
    return cachedAllProfessorIds;
  }

  function isProfessorAbsentAtHour(dia, hora, placa) {
    return isTeacherAbsentAtSlot(state.absencies, dia, hora, placa);
  }

  function guardCount(placa, source = 'other', dia = '', hora = '') {
    const count = normalizeGuardCount(state.guardCounts.get(placa));
    if (source === 'released') return count.released;
    if (source === 'guard') return guardCountForSlot(count, dia, hora);
    return count.other;
  }

  function projectedGuardCountKey(placa, source, dia, hora) {
    if (!placa || !['released', 'guard'].includes(source)) return '';
    return source === 'released' ? `released|${placa}` : `guard|${dia}|${hora}|${placa}`;
  }

  function guardCountLabel(placa, source, dia, hora) {
    const count = normalizeGuardCount(state.guardCounts.get(placa));
    if (source === 'released') return `${count.released} allib.`;
    if (source === 'guard') {
      const slotCount = guardCountForSlot(count, dia, hora);
      return slotCount ? `${slotCount} G en aquesta franja` : '0 G';
    }
    return 'No té G';
  }

  function releasedItemsForDay() {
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
  function completeGroupsOut() {
    return new Set(Array.from(state.grupsFora).filter((groupId) => !state.partialGroups.has(groupId)));
  }

  // Horari de la sortida d'un grup ({ from, to }); sense horari, tot el dia.
  function outingWindow(groupId) {
    return state.grupHores.get(groupId) || null;
  }

  // Hores en què un acompanyant és fora: les de les sortides dels grups que acompanya.
  function companionOutAt(teacherId, hora) {
    for (const [groupId, keys] of state.grupProfessorsFora) {
      if (!Array.from(keys).some((key) => key.split('|').slice(1).join('|') === teacherId)) continue;
      if (hourInOutingWindow(hora, outingWindow(groupId))) return true;
    }
    return false;
  }

  // Una classe amb tots els grups fora del centre no es fa: no cal cobrir-la, falti qui falti.
  // Fora de l'horari de la sortida, el grup hi és i la classe es fa.
  function classWithGroupsOut(item, groupsOut = completeGroupsOut()) {
    if (!groupsOut.size || !item || isGuardiaItem(item)) return false;
    const groups = item.grups?.length
      ? item.grups
      : Array.from(new Set((item.sessions || []).map((session) => session.grup).filter(Boolean)));
    return groups.length > 0 && groups.every((groupId) => (
      groupsOut.has(groupId) && hourInOutingWindow(item.hora, outingWindow(groupId))
    ));
  }

  // Si el grup ja no hi és, qui cobria aquella classe queda lliure.
  function dropCoverageOfClassesOut() {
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
  function syncOutingAbsences() {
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

  function releasedItemsForSlot(dia, hora) {
    const key = `${dia}|${hora}`;
    if (coverageDerived?.releasedBySlot.has(key)) return coverageDerived.releasedBySlot.get(key);
    const items = releasedItemsForDay().filter((item) => item.dia === dia && item.hora === hora);
    coverageDerived?.releasedBySlot.set(key, items);
    return items;
  }

  function trimCurrentProfessorAbsences(items) {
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

  function clearCurrentProfessorAbsences() {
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

  function addAllCurrentProfessorAbsences() {
    currentProfessorDayItems()
      .filter(isAbsenceSelectable)
      .forEach((item) => {
        state.absencies.set(item.id, item);
        // Marcada a mà: ja no depèn de la sortida i es manté si es treu l'acompanyant.
        state.outingAbsenceIds.delete(item.id);
      });
  }

  function sortCoverageItems(a, b) {
    const ordered = hoursForSelectedDay();
    const hora = ordered.indexOf(a.hora) - ordered.indexOf(b.hora);
    if (hora) return hora;
    const group = (groupLabel(a) || tipusItem(a)).localeCompare(groupLabel(b) || tipusItem(b), 'ca', { numeric: true });
    if (group) return group;
    const professor = labelProfessor(a.placa).localeCompare(labelProfessor(b.placa), 'ca', { numeric: true });
    if (professor) return professor;
    return formatMateria(a).localeCompare(formatMateria(b), 'ca', { numeric: true });
  }

  function groupBySession(items) {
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

  function renderReleasedList() {
    const released = releasedItemsForDay();
    const available = (items) => items.filter((item) => !isProfessorAbsentAtHour(item.dia, item.hora, item.placa));
    const professors = new Set(available(released).map((item) => item.placa));
    el.releasedCount.textContent = plural(professors.size, 'professor', 'professors');
    el.clearGroups.disabled = !state.canWrite || state.dayStatus === 'closed' || !state.grupsFora.size;

    if (!state.grupsFora.size) {
      el.releasedList.innerHTML = '<div class="empty-small">Selecciona un grup de sortida.</div>';
      return;
    }

    const releasedByHour = new Map(groupBySession(released).map((group) => [group.hora, group.items]));
    const dayHours = hoursForSelectedDay();
    el.releasedList.innerHTML = dayHours.map((hora) => {
      const items = releasedByHour.get(hora) || [];
      return `
        <section class="released-session">
          <div class="coverage-session-head">
            <h3>${escapeHtml(horaLabel(hora))}</h3>
            <span>${items.length ? plural(new Set(available(items).map((item) => item.placa)).size, 'professor', 'professors') : 'Sense alliberats'}</span>
          </div>
          <div class="released-session-list">
            ${items.length ? items.map(renderReleasedItem).join('') : '<div class="coverage-empty">Cap classe dels grups seleccionats.</div>'}
          </div>
        </section>
      `;
    }).join('');
  }

  function renderReleasedItem(item) {
    const absent = isProfessorAbsentAtHour(item.dia, item.hora, item.placa);
    return `
      <article class="released-item ${absent ? 'absent' : ''}">
        <div>
          <strong>${escapeHtml(labelProfessor(item.placa))}</strong>
          <span>${escapeHtml(formatMateria(item))} · ${escapeHtml(formatBlocCurt(item))}</span>
        </div>
        ${absent ? '<small class="pati-absence-badge">Absent</small>' : ''}
      </article>
    `;
  }

  function hoursForSelectedDay() {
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

  function orderedHours(values) {
    return completeGuardDutyHours(values);
  }

  function sortHours(a, b) {
    if (a === b) return 0;
    const ordered = hoursForSelectedDay();
    const indexA = ordered.indexOf(a);
    const indexB = ordered.indexOf(b);
    if (indexA >= 0 && indexB >= 0) return indexA - indexB;
    if (indexA >= 0) return -1;
    if (indexB >= 0) return 1;
    return catalanCompare(String(a || ''), String(b || ''));
  }

  // Estat d'una fila de cobertura. Les guàrdies de pati i les absències en una
  // guàrdia no necessiten substitució; "No realitzada" no compta com a coberta.
  function returnsToOwnGroup(item) {
    return !isGuardiaItem(item) && studentsReturnToOwnGroup({
      sessions: state.sessions,
      absence: item,
      absences: state.absencies,
    });
  }

  function coverageStatus(item) {
    if (item.sessions?.some(isPatiGuardiaSession) || isGuardiaItem(item)) return 'info';
    if (classWithGroupsOut(item)) return 'outing';
    const assignat = state.assignacions.get(item.id) || '';
    if (!assignat) return returnsToOwnGroup(item) ? 'returns' : 'open';
    if (state.cancelledAssignments.has(item.id)) return 'not-done';
    return state.assignmentSources.get(item.id) === 'co-teacher' ? 'coteacher' : 'covered';
  }

  const COVERAGE_STATUS_LABELS = {
    open: 'Sense cobrir',
    covered: 'Coberta',
    coteacher: 'Queden amb el seu grup',
    returns: 'Torna al seu grup',
    outing: 'Grup de sortida',
    'not-done': 'No realitzada',
  };

  function renderCoverageRow(item) {
    const isPati = item.sessions?.some(isPatiGuardiaSession);
    const status = coverageStatus(item);
    const statusLabel = COVERAGE_STATUS_LABELS[status] || '';
    const candidates = isPati ? [] : guardiesPerFranja(item.dia, item.hora, item.placa, item.id);
    const assignat = state.assignacions.get(item.id) || '';
    const coTeacher = state.assignmentSources.get(item.id) === 'co-teacher' ? assignat : '';
    const classroomPartner = isGuardiaItem(item)
      ? ''
      : classroomPartnerForAbsence({
          sessions: state.sessions,
          absence: item,
          absences: state.absencies,
        });
    const hasCandidates = candidates.length > 0;
    const hasAvailableCandidates = candidates.some((candidate) => !candidate.unavailable);
    const hasReleasedCandidates = candidates.some((candidate) => (
      !candidate.unavailable && candidate.alliberaments.length
    ));
    const comentari = state.comentaris.get(item.id) || '';
    const group = groupLabel(item) || 'Sense grup';
    const subject = formatMateria(item) || 'Sense matèria';
    const room = aulaLabel(item);
    const absentTeacherIds = item.absentTeacherIds?.length ? item.absentTeacherIds : [item.placa];
    const assignatIsConvivencia = assignat && isConvivenciaProfessor(item.dia, item.hora, assignat);
    const cancelled = state.cancelledAssignments.has(item.id);
    const taskLabel = isPati ? 'Pati · GP' : isGuardiaItem(item) ? formatMateria(item) : group;
    // Grup a dalt i, en una sola línia, matèria i aula (l'aula ben visible: és on s'ha d'anar).
    const detailLine = [
      isGuardiaItem(item) ? '' : escapeHtml(subject),
      room ? `<strong class="coverage-room-label">${escapeHtml(room)}</strong>` : '',
    ].filter(Boolean).join(' · ');
    const printSessionDetail = isGuardiaItem(item)
      ? escapeHtml(taskLabel)
      : [
          `<strong class="print-detail-highlight">${escapeHtml(group)}</strong>`,
          escapeHtml(subject),
          room ? `<strong class="print-detail-highlight">${escapeHtml(room)}</strong>` : '',
        ].filter(Boolean).join(' · ');
    const locked = state.dayStatus === 'closed' || !state.canWrite;
    const returnsToGroup = status === 'returns';
    const assignmentControl = isPati || isGuardiaItem(item)
      ? '<span class="info-only-label">Sense substitució</span>'
      : status === 'outing'
        ? '<span class="info-only-label">Sense substitució · el grup és fora</span>'
      : !state.canWrite && coTeacher
        ? `<strong class="readonly-assignment assigned no-print">${escapeHtml(labelProfessor(coTeacher))}</strong><span class="co-teacher-badge no-print">Queden amb el seu grup</span>`
      : !state.canWrite && returnsToGroup
        ? '<strong class="readonly-assignment no-print">Sense substitució</strong><span class="co-teacher-badge no-print">Torna al seu grup</span>'
      : state.canWrite
        ? `<select data-assignacio="${escapeHtml(item.id)}" data-co-teacher="${escapeHtml(classroomPartner)}" ${(hasCandidates || classroomPartner) && !locked ? '' : 'disabled'}>
            <option value="">${returnsToGroup ? 'Sense substitució · torna al seu grup' : 'Sense preassignar'}</option>
            ${classroomPartner ? `<option value="${escapeHtml(classroomPartner)}" ${classroomPartner === assignat ? 'selected' : ''}>${escapeHtml(labelProfessor(classroomPartner, true))} · Queden amb el seu grup</option>` : ''}
            ${candidates.filter((candidate) => candidate.placa !== classroomPartner).map((candidate) => `
              <option
                class="candidate-option ${candidateOptionClass(candidate)}"
                value="${escapeHtml(candidate.placa)}"
                ${candidate.placa === assignat ? 'selected' : ''}
                ${candidate.unavailable ? 'disabled' : ''}
              >
                ${escapeHtml(candidateSelectLabel(candidate))}
              </option>
            `).join('')}
          </select>`
        : `<strong class="readonly-assignment no-print ${assignat ? 'assigned' : 'pending'}">${escapeHtml(assignat ? labelProfessor(assignat) : 'Sense cobrir')}</strong>`;
    const commentControl = state.canWrite
      ? `<div class="comment-editor">
          <textarea data-comment="${escapeHtml(item.id)}" rows="1" placeholder="Observació…" aria-label="Observació" ${locked ? 'disabled' : ''}>${escapeHtml(comentari)}</textarea>
          ${state.observationPresets.length ? `<select data-comment-preset="${escapeHtml(item.id)}" aria-label="Afegeix una frase preestablerta" ${locked ? 'disabled' : ''}>
            <option value="">+ Frase</option>
            ${state.observationPresets.map((phrase) => `<option value="${escapeHtml(phrase)}">${escapeHtml(phrase)}</option>`).join('')}
          </select>` : ''}
        </div>`
      : `<span class="readonly-comment">${escapeHtml(comentari || 'Sense observacions')}</span>`;

    return `
      <article data-coverage-row="${escapeHtml(item.id)}" class="coverage-item coverage-row status-${status} ${assignat ? 'covered' : ''} ${cancelled ? 'not-completed' : ''} ${isPati || status === 'outing' ? 'informational' : ''}">
        <div class="coverage-professor-cell">
          <span class="cell-kicker">Absència</span>
          <strong class="no-print">${absentTeacherIds.map(professorNameHtml).join(' · ')}</strong>
          <strong class="print-only">${escapeHtml(absentTeacherIds.map((teacherId) => labelProfessor(teacherId, true)).join(' · '))}</strong>
          ${statusLabel ? `<span class="coverage-status no-print">${escapeHtml(statusLabel)}</span>` : ''}
          ${state.canWrite ? `<button type="button" class="icon-remove no-print" aria-label="Elimina aquesta absència" data-remove-absence="${escapeHtml(item.id)}" data-remove-absences="${escapeHtml((item.absenceIds || [item.id]).join(','))}" ${locked ? 'disabled' : ''}>×</button>` : ''}
        </div>
        <div class="coverage-detail-cell">
          <span class="cell-kicker">Sessió</span>
          <strong class="no-print coverage-group-label">${escapeHtml(taskLabel)}</strong>
          ${detailLine ? `<span class="no-print coverage-detail-line">${detailLine}</span>` : ''}
          <span class="print-only print-session-detail">${printSessionDetail}</span>
        </div>
        <div class="coverage-assignment-cell ${hasReleasedCandidates ? 'has-released-candidates' : ''} ${hasCandidates && !hasAvailableCandidates ? 'only-unavailable' : ''}">
          ${assignmentControl}
          ${assignatIsConvivencia ? '<span class="convivencia-badge">Convivència · ús excepcional</span>' : ''}
          <span class="print-only print-assignment">${escapeHtml(assignat ? `${labelProfessor(assignat, true)}${coTeacher ? ' · Queden amb el seu grup' : ''}` : returnsToGroup ? 'Torna al seu grup' : '')}</span>
          ${state.canWrite && assignat && !isPati && !coTeacher ? `<label class="completion-toggle no-print"><input type="checkbox" data-cancel-assignment="${escapeHtml(item.id)}" ${cancelled ? 'checked' : ''} ${locked ? 'disabled' : ''} /> No realitzada</label>` : ''}
        </div>
        <div class="coverage-comment-cell">
          ${commentControl}
          <span class="print-only" data-comment-print="${escapeHtml(item.id)}">${escapeHtml(comentari)}</span>
        </div>
      </article>
    `;
  }



  function groupLabel(item) {
    if (item.grupsVisibles?.length) return item.grupsVisibles.join(' + ');
    if (item.cursosVisibles?.length) return item.cursosVisibles.join(' + ');
    return '';
  }

  function aulaLabel(item) {
    if (item.aulaNom) return item.aulaNom;
    return '';
  }



  function horaLabel(hora) {
    if (hora === 'PATI') return 'Pati · 10:45–11:15';
    const normalHours = hoursForSelectedDay().filter((value) => value !== 'PATI');
    const index = normalHours.indexOf(hora);
    return index >= 0 ? `${index + 1}a hora · ${hora}` : hora;
  }

  function professorInfo(placa) {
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

  function professorShort(placa) {
    return professorInfo(placa).short || '';
  }

  function labelProfessor(placa, forcePublic = false) {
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
  function professorNameHtml(placa) {
    const info = professorInfo(placa);
    if (!info.name || !info.short || info.name === info.short) return escapeHtml(labelProfessor(placa));
    return `${escapeHtml(info.name)} <small class="teacher-code">${escapeHtml(info.short)}</small>`;
  }

  function isExcludedTeacher(teacherId) {
    const id = String(teacherId || '');
    if (!id) return false;
    const aliases = teacherAliasesById.get(id) || new Set([id]);
    return Array.from(aliases).some((alias) => state.excludedTeacherIds.has(alias));
  }


  function tipusItem(item) {
    if (isGuardiaItem(item)) return 'Guàrdia';
    if (item.activitat) return 'Activitat';
    if (!item.sessions?.some((sessio) => sessio.teClasse)) return 'Sense sessio';
    return 'Classe';
  }

  // Activitats amb alumnat que es marquen com una guàrdia (G, GP) però sense que el
  // professor compti com a disponible per cobrir: hores de docència al PALIC.
  const MARKABLE_ACTIVITY_CODES = new Set(['PALIC']);

  function isAbsenceSelectable(item) {
    const hasTeachingSession = item.sessions.some((sessio) => sessio.teClasse);
    const hasMarkableActivity = item.sessions.some((sessio) => (
      MARKABLE_ACTIVITY_CODES.has(String(sessio.activitat || '').trim().toUpperCase())
    ));
    return hasTeachingSession || hasMarkableActivity || isGuardiaItem(item);
  }

  function isGuardiaItem(item) {
    return item.sessions?.some(isGuardiaSession);
  }

  function isGuardiaSession(sessio) {
    return Boolean(
      sessio.activitatEsGuardia ||
      sessio.activitatEsGuardiaGeneral ||
      (sessio.activitat && state.guardiaCodes.has(sessio.activitat))
    );
  }

  function hasGuardiaCandidates() {
    return state.sessions.some((sessio) => (
      sessio.activitatEsGuardiaGeneral ||
      (sessio.activitat && state.guardiaCodes.has(sessio.activitat))
    ));
  }



  function candidateSelectLabel(candidate) {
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

  function candidateOptionClass(candidate) {
    if (candidate.unavailable) return 'candidate-unavailable';
    if (candidate.alliberaments?.length) return 'candidate-released';
    if (candidate.outsideDuty) return 'candidate-outside-duty';
    return 'candidate-guard';
  }


  function formatMateria(item) {
    if (isGuardiaItem(item) && !item.materia) return 'Guàrdia';
    if (item.materia) return item.materiaCurta || item.materiaNom || 'Matèria sense nom';
    if (item.activitat) return item.activitatCurta || item.activitatNom || 'Activitat sense nom';
    return 'Sessió';
  }

  function formatBlocCurt(item) {
    const parts = [];
    if (item.grupsVisibles?.length) parts.push(item.grupsVisibles.join(' + '));
    else if (item.grups.length) parts.push('Grup sense nom');
    else if (item.cursosVisibles?.length) parts.push(item.cursosVisibles.join(' + '));
    else if (item.cursos.length) parts.push('Curs sense nom');
    if (item.aulaNom) parts.push(item.aulaNom);
    else if (item.aula) parts.push('Aula sense nom');
    return parts.join(' · ') || 'Sense grup';
  }

  function normalizeSearch(value) {
    return String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  function plural(count, singular, pluralText) {
    return `${count} ${count === 1 ? singular : pluralText}`;
  }

  function diaXmlSeleccionat() {
    return xmlDayForDate(state.date);
  }

  function setDateToXmlDay(xmlDay) {
    const date = dateForXmlDayInSameWeek(state.date, xmlDay);
    if (!date) return;
    navigateToDate(date);
  }

  function localDateString(date) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function formatData(value) {
    if (!value) return 'Sense data';
    const date = new Date(`${value}T12:00:00`);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat('ca-ES', {
      weekday: 'long',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(date);
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
})();
