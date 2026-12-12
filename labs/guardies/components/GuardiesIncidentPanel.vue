<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useGuardiesStore } from '../stores/guardies.js';
import GuardiesOutingPanel from './GuardiesOutingPanel.vue';
import GuardiesProfessorPanel from './GuardiesProfessorPanel.vue';

// Panell esquerre de la gestió diària: absències d'un professor o grups de sortida.
const store = useGuardiesStore();
const { date, dayStatus, canWrite } = storeToRefs(store);
const mode = ref('professor');
const absenceFrom = ref(date.value);
const absenceTo = ref(date.value);
const absenceFeedback = ref('');
const absenceFeedbackKind = ref('');

watch(date, (value) => {
  absenceFrom.value = value;
  absenceTo.value = value;
  absenceFeedback.value = '';
  absenceFeedbackKind.value = '';
});

function applyAbsenceRange() {
  absenceFeedback.value = 'Aplicant l’interval...';
  absenceFeedbackKind.value = '';
  window.dispatchEvent(new CustomEvent('guardies:apply-absence-range', {
    detail: { from: absenceFrom.value, to: absenceTo.value },
  }));
}

function handleAbsenceRangeResult(event) {
  absenceFeedback.value = event.detail?.message || '';
  absenceFeedbackKind.value = event.detail?.ok ? 'success' : 'error';
}

onMounted(() => window.addEventListener('guardies:absence-range-result', handleAbsenceRangeResult));
onBeforeUnmount(() => window.removeEventListener('guardies:absence-range-result', handleAbsenceRangeResult));
</script>

<template>
  <aside class="entry-panel no-print">
    <div class="entry-head">
      <div>
        <p class="kicker">Entrada</p>
        <h2>Incidències</h2>
      </div>
      <div class="mode-tabs" role="tablist" aria-label="Tipus d'incidència">
        <button
          type="button"
          class="mode-tab"
          :class="{ active: mode === 'professor' }"
          role="tab"
          :aria-selected="mode === 'professor' ? 'true' : 'false'"
          aria-controls="professor-mode"
          data-intake-mode="professor"
          @click="mode = 'professor'"
        >
          Professor/a
        </button>
        <button
          type="button"
          class="mode-tab"
          :class="{ active: mode === 'group' }"
          role="tab"
          :aria-selected="mode === 'group' ? 'true' : 'false'"
          aria-controls="group-mode"
          data-intake-mode="group"
          @click="mode = 'group'"
        >
          Grup de sortida
        </button>
      </div>
    </div>

    <section id="professor-mode" class="mode-panel" :class="{ hidden: mode !== 'professor' }" role="tabpanel" data-mode-panel="professor">
      <GuardiesProfessorPanel />
      <div class="range-builder">
        <div class="range-copy">
          <strong>Aplica a un interval</strong>
        </div>
        <label>Des de <input v-model="absenceFrom" type="date" /></label>
        <label>Fins a <input v-model="absenceTo" type="date" /></label>
        <button type="button" class="ghost" :disabled="!canWrite || dayStatus === 'closed'" @click="applyAbsenceRange">Aplica interval</button>
        <p v-if="absenceFeedback" class="range-feedback" :class="`is-${absenceFeedbackKind}`" role="status" aria-live="polite">{{ absenceFeedback }}</p>
      </div>
    </section>

    <section id="group-mode" class="mode-panel" :class="{ hidden: mode !== 'group' }" role="tabpanel" data-mode-panel="group">
      <GuardiesOutingPanel />
    </section>
  </aside>
</template>
