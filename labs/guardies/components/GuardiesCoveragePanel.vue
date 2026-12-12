<script setup>
import { computed, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { useGuardiesStore } from '../stores/guardies.js';
import { mergeSharedClassroomAbsences } from '../../../src/modules/guardies/domain/day.js';
import { DAY_NOTICE_KEY } from '../../../src/modules/guardies/domain/comment-keys.js';
import { formatDayDate } from '../../../src/modules/guardies/domain/format.js';
import GuardiesCoverageSheet from './GuardiesCoverageSheet.vue';
import GuardiesPublicSheet from './GuardiesPublicSheet.vue';
import GuardiesTopLine from './GuardiesTopLine.vue';

const store = useGuardiesStore();
const { absencies, assignacions, sessions, canWrite, dayStatus, comentaris, adminOutings, publicDay, date } = storeToRefs(store);
// Data del full imprès.
const printDate = computed(() => formatDayDate(date.value));
// Línia fixa de dalt: a la gestió, l'avís que s'està escrivint i les sortides del dia;
// al professorat, els de la jornada publicada.
const adminNotice = computed(() => comentaris.value.get(DAY_NOTICE_KEY) || '');
const publicNotice = computed(() => String(publicDay.value?.notice || ''));
const publicOutings = computed(() => (Array.isArray(publicDay.value?.groupsOut) ? publicDay.value.groupsOut : []));
const autoAssignmentFeedback = ref('');
const autoAssignmentFeedbackKind = ref('');
const canAutoAssign = computed(() => canWrite.value && dayStatus.value !== 'closed' && mergeSharedClassroomAbsences({
  sessions: sessions.value,
  absences: absencies.value,
}).some((item) => (
  !item.sessions?.some((session) => session.activitat === 'GP') && !assignacions.value.has(item.id)
)));

async function autoAssign() {
  autoAssignmentFeedback.value = 'Assignant...';
  autoAssignmentFeedbackKind.value = '';
  const result = await store.app?.autoAssign();
  if (!result) return;
  autoAssignmentFeedback.value = result.message || '';
  autoAssignmentFeedbackKind.value = result.ok ? 'success' : 'error';
}
</script>

<template>
  <section class="day-panel">
    <div class="print-header">
      <img src="/logo_IESJSB_nav.png" alt="" />
      <div class="print-title-copy">
        <span>IES Josep Sureda i Blanes</span>
        <h1>Guàrdies del dia</h1>
      </div>
      <p id="print-date-label">{{ printDate }}</p>
    </div>
    <GuardiesTopLine v-if="canWrite" id="outings-line" :notice="adminNotice" :outings="adminOutings" />
    <GuardiesTopLine v-else class="public-top-line" :notice="publicNotice" :outings="publicOutings" />
    <div class="day-panel-head no-print">
      <div>
        <p class="kicker">Full de guàrdies</p>
        <h2>Absències per hora</h2>
      </div>
      <div v-if="canWrite" class="day-panel-actions">
        <button id="auto-assign-guards" type="button" class="ghost" :disabled="!canAutoAssign" @click="autoAssign">Assigna automàticament</button>
        <span v-if="autoAssignmentFeedback" class="auto-assignment-feedback" :class="`is-${autoAssignmentFeedbackKind}`" role="status" aria-live="polite">{{ autoAssignmentFeedback }}</span>
      </div>
    </div>
    <GuardiesCoverageSheet v-if="canWrite" />
    <GuardiesPublicSheet v-else />
  </section>
</template>
