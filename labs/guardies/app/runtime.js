// Estat compartit de l'aplicació de guàrdies: la store de Pinia (el que es pinta) i l'estat
// intern que no es pinta (temporitzadors, signatures de l'últim guardat, escoltes de
// Firestore, memòries cau derivades de l'horari...). Abans eren variables d'una sola
// clausura de main.js; ara els mòduls de app/ el comparteixen a través d'aquest objecte.
import { createScheduleIndex } from '../../../src/modules/guardies/domain/schedule-index.js';
import { useGuardiesStore } from '../stores/guardies.js';

export const state = useGuardiesStore();

export const runtime = {
  // Arrencada i reconnexió.
  bootstrapInFlight: null,
  bootstrapRetryTimer: null,
  bootstrapRetryAttempt: 0,
  // Un reintent o una reconnexió amb la pestanya oculta s'aplaça fins que torni a ser visible.
  bootstrapDeferredUntilVisible: false,
  // Canvi de vista demanat mentre una arrencada encara és en curs.
  viewNavigationPending: false,
  // Sense data a la URL, la primera càrrega obre el primer dia lectiu.
  automaticInitialDate: true,
  visibilityResumeInFlight: null,
  visibilityStopTimer: null,

  // Navegació entre dies. Canvis de dia que demana l'usuari (fletxes, calendari, «Avui»):
  // si la jornada està ocupada (desant, publicant, canviant de dia o tancant jornades), la
  // petició no es perd: es fa quan queda lliure, i si se n'acumulen, només la darrera.
  navigationInFlight: false,
  requestedDate: '',
  requestedDateTimer: null,

  // Escoltes de Firestore i dades del curs.
  unsubscribeGuardiesData: () => {},
  unsubscribeGuardiesDay: () => {},
  unsubscribeDirectoryVersion: () => {},
  // Escolta del document de recomptes del professorat; null si no és activa.
  unsubscribeTeacherStats: null,
  remoteListenersSuspended: false,
  lastRemoteDataSignature: '',
  lastAppliedConfiguration: null,
  remoteStatsRevision: 0,
  remoteConfigurationFromCache: false,
  directoryReloadPending: false,
  directoryReloadInFlight: null,
  teacherStatsInFlight: null,
  // Curs dels fitxers d'horari que hi ha a l'estat, per reutilitzar-los entre vistes.
  scheduleTextsCourseId: '',

  // Jornada carregada, guardat i conflictes amb altres sessions.
  loadedDate: '',
  watchedDate: '',
  dayLoadGeneration: 0,
  daySaveTimer: null,
  daySaveInFlight: null,
  lastDaySignature: '',
  recentDaySaves: [],
  pendingRemoteDay: null,
  // Signatura de l'estat just després d'una normalització automàtica. Si en el
  // moment d'un conflicte l'estat encara hi coincideix, l'usuari no ha editat res.
  autoNormalizedSignature: null,
  autoAdoptTimes: [],
  lastPublicDaySignature: '',
  publicDaySavePending: false,
  publicRepairInFlight: null,
  pendingUndo: null,
  undoCounter: 0,

  // Memòries cau derivades de l'horari i de la cobertura.
  teacherAliasesById: new Map(),
  parsedScheduleCache: null,
  scheduleIndex: createScheduleIndex([]),
  cachedAllProfessorIds: null,
  coverageDerived: null,
  lastCoverageView: null,
};
