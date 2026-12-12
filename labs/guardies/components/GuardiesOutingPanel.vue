<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useGuardiesStore } from '../stores/guardies.js';

// Panell esquerre, mode «Grup de sortida»: grups que surten, l'horari de cada sortida, el
// professorat acompanyant, qui queda alliberat i la còpia de la sortida a altres dies.
// El model el calcula main.js (refreshOutingPanel) i les accions les aplica main.js.
const store = useGuardiesStore();
const { outingPanel, date, dayStatus, canWrite, grupsFora } = storeToRefs(store);
const actions = computed(() => store.panelActions || {});
const panel = computed(() => outingPanel.value);
const locked = computed(() => panel.value?.locked ?? false);

function addGroup(event) {
  const codi = event.target.value;
  event.target.value = '';
  if (codi) actions.value.addGroupOut?.(codi);
}

function setHours(codi, event) {
  const control = event.target.closest('[data-outing-hours]');
  const [from, to] = Array.from(control.querySelectorAll('select'), (select) => select.value);
  actions.value.setGroupHours?.(codi, from, to);
}

function addCompanion(codi, event) {
  const placa = event.target.value;
  event.target.value = '';
  if (placa) actions.value.addGroupCompanion?.(codi, placa);
}

// Copia de la sortida a un interval de dies.
const outingFrom = ref(date.value);
const outingTo = ref(date.value);
const outingFeedback = ref('');
const outingFeedbackKind = ref('');
const canCopyOuting = computed(() => (
  Boolean(outingFrom.value && outingTo.value)
  && outingFrom.value <= outingTo.value
  && (outingFrom.value !== date.value || outingTo.value !== date.value)
  && grupsFora.value.size > 0
));

watch(date, (value) => {
  outingFrom.value = value;
  outingTo.value = value;
  outingFeedback.value = '';
  outingFeedbackKind.value = '';
});

function applyOutingRange() {
  outingFeedback.value = 'Copiant la sortida...';
  outingFeedbackKind.value = '';
  window.dispatchEvent(new CustomEvent('guardies:apply-outing-range', {
    detail: { from: outingFrom.value, to: outingTo.value },
  }));
}

function handleOutingRangeResult(event) {
  outingFeedback.value = event.detail?.message || '';
  outingFeedbackKind.value = event.detail?.ok ? 'success' : 'error';
}

onMounted(() => window.addEventListener('guardies:outing-range-result', handleOutingRangeResult));
onBeforeUnmount(() => window.removeEventListener('guardies:outing-range-result', handleOutingRangeResult));
</script>

<template>
  <div class="group-picker">
    <label for="group-search">Grup de sortida</label>
    <div class="group-search-row">
      <select id="group-search" :disabled="panel?.picker.disabled ?? false" @change="addGroup">
        <option value="">Selecciona un grup per afegir-lo...</option>
        <option v-for="option in panel?.picker.options || []" :key="option.value" :value="option.value">{{ option.label }}</option>
      </select>
    </div>
    <div class="outing-range">
      <div class="range-copy">
        <strong>Copia aquesta sortida a altres dies</strong>
      </div>
      <label for="outing-from">Des de <input id="outing-from" v-model="outingFrom" type="date" /></label>
      <label for="outing-to">Fins a <input id="outing-to" v-model="outingTo" type="date" /></label>
      <button type="button" class="ghost" :disabled="!canWrite || dayStatus === 'closed' || !canCopyOuting" @click="applyOutingRange">Copia als dies de l’interval</button>
      <p v-if="outingFeedback" class="range-feedback" :class="`is-${outingFeedbackKind}`" role="status" aria-live="polite">{{ outingFeedback }}</p>
    </div>
    <div class="group-selection-head">
      <span id="released-count" class="pill">{{ panel?.released.count ?? '0 professors' }}</span>
      <button id="clear-groups" type="button" class="ghost" :disabled="panel?.clearDisabled ?? false" @click="actions.clearGroups?.()">Treu tots</button>
    </div>
    <div id="selected-groups" class="selected-groups" aria-label="Grups seleccionats">
      <div v-if="panel && !panel.groups.length" class="empty-small">Cap grup seleccionat.</div>
      <article v-for="group in panel?.groups || []" :key="group.codi" class="selected-group-card">
        <div class="selected-group-head">
          <strong>{{ group.label }}</strong>
          <button
            type="button"
            class="remove-group"
            :aria-label="`Treu ${group.label}`"
            title="Treu aquest grup"
            :data-remove-group="group.codi"
            :disabled="locked"
            @click="actions.removeGroupOut?.(group.codi)"
          >
            <span aria-hidden="true">X</span> Treu
          </button>
        </div>
        <label class="group-completeness" :class="{ 'is-partial': !group.complete }">
          <input
            type="checkbox"
            :data-group-complete="group.codi"
            :checked="group.complete"
            :disabled="locked"
            @change="actions.setGroupCompleteness?.(group.codi, $event.target.checked)"
          />
          <span>
            <strong>Surt tot el grup</strong>
          </span>
        </label>
        <div v-if="group.hours" class="outing-hours" :data-outing-hours="group.codi">
          <span>Horari de la sortida</span>
          <label>Des de
            <select aria-label="Hora d'inici de la sortida" :disabled="locked" @change="setHours(group.codi, $event)">
              <option v-for="option in group.hours.from" :key="option.value" :value="option.value" :selected="option.selected">{{ option.label }}</option>
            </select>
          </label>
          <label>Fins a
            <select aria-label="Hora de tornada de la sortida" :disabled="locked" @change="setHours(group.codi, $event)">
              <option v-for="option in group.hours.to" :key="option.value" :value="option.value" :selected="option.selected">{{ option.label }}</option>
            </select>
          </label>
        </div>
        <div class="companion-picker">
          <label>
            <span>Afegeix professorat acompanyant</span>
            <select :data-add-group-companion="group.codi" :disabled="group.companionsDisabled" @change="addCompanion(group.codi, $event)">
              <option value="">Selecciona un professor...</option>
              <option v-for="option in group.companionOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select>
          </label>
          <div class="companion-chips">
            <span
              v-for="companion in group.companions"
              :key="companion.id"
              class="companion-chip"
              :data-group-companion="group.codi"
              :data-teacher="companion.id"
            >
              {{ companion.label }}
              <button
                type="button"
                :aria-label="`Treu ${companion.label} dels acompanyants`"
                :data-remove-group-companion="group.codi"
                :data-teacher="companion.id"
                :disabled="locked"
                @click="actions.removeGroupCompanion?.(group.codi, companion.id)"
              >×</button>
            </span>
          </div>
        </div>
        <p class="group-teacher-title">Professorat disponible en quedar lliure el grup</p>
        <div class="group-teacher-list companion-list">
          <label v-for="teacher in group.teachers" :key="teacher.key" class="group-teacher">
            <input
              type="checkbox"
              :data-group-released="group.codi"
              :value="teacher.key"
              :checked="teacher.checked"
              :disabled="teacher.disabled"
              @change="actions.setGroupReleased?.(group.codi, teacher.key, $event.target.checked)"
            />
            <span>
              <b>{{ teacher.label }}</b>
              <small>{{ teacher.hour }}</small>
              <small v-if="teacher.warning" class="shared-group-warning">{{ teacher.warning }}</small>
              <small v-if="teacher.companion" class="shared-group-warning">Acompanyant</small>
            </span>
          </label>
        </div>
      </article>
    </div>
  </div>

  <details class="released-disclosure">
    <summary>Professorat alliberat</summary>
    <div id="released-list" class="released-list">
      <div v-if="panel && !panel.released.hours" class="empty-small">Selecciona un grup de sortida.</div>
      <section v-for="hour in panel?.released.hours || []" :key="hour.key" class="released-session">
        <div class="coverage-session-head">
          <h3>{{ hour.label }}</h3>
          <span>{{ hour.summary }}</span>
        </div>
        <div class="released-session-list">
          <article v-for="(item, position) in hour.items" :key="position" class="released-item" :class="{ absent: item.absent }">
            <div>
              <strong>{{ item.label }}</strong>
              <span>{{ item.detail }}</span>
            </div>
            <small v-if="item.absent" class="pati-absence-badge">Absent</small>
          </article>
          <div v-if="!hour.items.length" class="coverage-empty">Cap classe dels grups seleccionats.</div>
        </div>
      </section>
    </div>
  </details>
</template>
