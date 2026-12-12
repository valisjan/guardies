<script setup>
import { computed, nextTick, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useGuardiesStore } from '../stores/guardies.js';

// Panell esquerre, mode «Professor/a»: cercador del professor absent (fletxes, Enter i
// Escape) i les seves sessions del dia per marcar les hores que falta. L'horari el
// calcula main.js (renderSchedule) i les accions les aplica main.js.
const store = useGuardiesStore();
const { professorOptions, professor, sessions, professorSchedule } = storeToRefs(store);
const actions = computed(() => store.panelActions || {});

const DEFAULT_SCHEDULE = {
  title: 'Sessions del professor', addAllDisabled: false, clearDisabled: false, empty: '', dayJumps: null, items: [],
};
const schedule = computed(() => professorSchedule.value || DEFAULT_SCHEDULE);

const normalize = (value) => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const labelFor = (placa) => (professorOptions.value || []).find((option) => option.placa === placa)?.label || '';
const selectedLabel = computed(() => labelFor(professor.value));

const query = ref('');
const open = ref(false);
const index = ref(-1);
const resultsBox = ref(null);

// Resultats: com a molt 12. Sense text, o amb el nom del professor ja triat, cap.
const results = computed(() => {
  if (!sessions.value.length) return null;
  const needle = normalize(query.value);
  if (!needle || needle === normalize(selectedLabel.value)) return null;
  return (professorOptions.value || [])
    .filter((option) => normalize(`${option.label} ${option.short} ${option.name} ${option.placa}`).includes(needle))
    .slice(0, 12);
});
const shown = computed(() => (open.value ? results.value : null));
const activeIndex = computed(() => (shown.value?.length ? Math.min(Math.max(index.value, 0), shown.value.length - 1) : -1));

watch(activeIndex, async (value) => {
  if (value < 0) return;
  await nextTick();
  resultsBox.value?.querySelectorAll('[data-professor]')[value]?.scrollIntoView({ block: 'nearest' });
});

// El camp mostra el professor triat; si es treu (canvi de curs o d'horari), queda buit.
watch([professor, selectedLabel], ([placa, label], [previous]) => {
  if (!placa) {
    query.value = '';
    open.value = false;
    return;
  }
  if (placa !== previous || !query.value) query.value = label;
});

function onInput() {
  index.value = 0;
  open.value = true;
}

function onFocus() {
  if (query.value && query.value === selectedLabel.value) query.value = '';
  open.value = true;
}

function choose(placa) {
  if (!placa) return;
  if (placa !== professor.value) actions.value.selectProfessor?.(placa);
  query.value = labelFor(placa);
  open.value = false;
  index.value = -1;
}

function onKeydown(event) {
  const list = shown.value || [];
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!list.length) return;
    event.preventDefault();
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    index.value = (activeIndex.value + direction + list.length) % list.length;
    return;
  }
  if (event.key === 'Enter') {
    const selected = list[activeIndex.value] || list[0];
    if (!selected) return;
    event.preventDefault();
    choose(selected.placa);
    return;
  }
  if (event.key === 'Escape') {
    index.value = -1;
    open.value = false;
  }
}

function toggleAbsence(item, event) {
  actions.value.toggleAbsence?.(item.id, event.target.checked);
}
</script>

<template>
  <div class="teacher-search">
    <label for="professor-search">Professor/a absent</label>
    <input
      id="professor-search"
      v-model="query"
      type="search"
      autocomplete="off"
      placeholder="Escriu i prem Enter..."
      role="combobox"
      aria-autocomplete="list"
      aria-controls="professor-results"
      :aria-expanded="shown ? 'true' : 'false'"
      @input="onInput"
      @focus="onFocus"
      @keydown="onKeydown"
    />
    <div id="professor-results" ref="resultsBox" class="search-results" role="listbox" aria-label="Resultats de professorat">
      <div v-if="shown && !shown.length" class="search-empty">Sense resultats</div>
      <button
        v-for="(option, position) in shown || []"
        :key="option.placa"
        type="button"
        class="search-result"
        :class="{ active: option.placa === professor, suggested: position === activeIndex }"
        :data-professor="option.placa"
        role="option"
        :aria-selected="position === activeIndex ? 'true' : 'false'"
        @click="choose(option.placa)"
      >
        <strong>{{ option.name || option.short || 'Professor/a sense nom' }}</strong>
        <span v-if="option.name && option.short">{{ option.short }}</span>
      </button>
    </div>
  </div>

  <div class="mode-panel-head">
    <h3 id="schedule-title">{{ schedule.title }}</h3>
    <div class="schedule-actions">
      <button id="add-all-hours" type="button" class="ghost" :disabled="schedule.addAllDisabled" @click="actions.addAllHours?.()">Tot el dia</button>
      <button id="clear-missing" type="button" class="ghost" :disabled="schedule.clearDisabled" @click="actions.clearHours?.()">Neteja</button>
    </div>
  </div>
  <div id="schedule-grid" class="schedule-grid">
    <label
      v-for="item in schedule.items"
      :key="item.id"
      class="schedule-item"
      :class="{ 'schedule-item-muted': item.muted }"
    >
      <input type="checkbox" :data-absence="item.id" :checked="item.checked" :disabled="item.disabled" @change="toggleAbsence(item, $event)" />
      <span class="schedule-time">{{ item.time }}</span>
      <span class="schedule-main">
        <strong>{{ item.title }}</strong>
        <small v-if="item.block">{{ item.block }}</small>
      </span>
      <span class="schedule-type">{{ item.type }}</span>
    </label>
    <div v-if="!schedule.items.length && schedule.dayJumps" class="empty-small schedule-empty">
      <p>{{ schedule.empty }}</p>
      <div class="day-jumps">
        <button v-for="jump in schedule.dayJumps" :key="jump.dia" type="button" class="ghost" :data-jump-day="jump.dia" @click="actions.jumpToDay?.(jump.dia)">{{ jump.label }}</button>
      </div>
    </div>
    <div v-else-if="!schedule.items.length && schedule.empty" class="empty-small">{{ schedule.empty }}</div>
  </div>
</template>
