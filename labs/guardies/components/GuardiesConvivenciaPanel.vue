<script setup>
import { computed, onMounted } from 'vue';
import { storeToRefs } from 'pinia';
import { useGuardiesStore } from '../stores/guardies.js';

// Guàrdies de convivència: un professor de guàrdia per dia i sessió. La setmana la
// calcula main.js (renderConvivenciaAdmin) i el canvi el desa main.js.
const store = useGuardiesStore();
const { convivenciaGrid, canWrite, persistenceStatus } = storeToRefs(store);
const disabled = computed(() => !canWrite.value || persistenceStatus.value === 'saving');

onMounted(() => window.dispatchEvent(new CustomEvent('guardies:convivencia-ready')));
function clearWeek() {
  window.dispatchEvent(new CustomEvent('guardies:clear-convivencia'));
}
function setSlot(key, event) {
  store.panelActions?.setConvivencia(key, event.target.value);
}
</script>

<template>
  <details id="convivencia-panel" class="admin-panel convivencia-panel no-print">
    <summary>
      <span class="admin-summary-title">
        <span class="admin-icon" aria-hidden="true">◷</span>
        <strong>Configuració de guàrdies de convivència</strong>
      </span>
      <span class="cache-info">Planificació setmanal</span>
    </summary>
    <div class="admin-body admin-body-single">
      <section class="admin-block convivencia-admin">
        <div class="admin-block-head">
          <div>
            <p class="kicker">Convivència</p>
            <h2>Assignació per dia i sessió</h2>
          </div>
          <button id="clear-convivencia" type="button" class="ghost" @click="clearWeek">Neteja setmana</button>
        </div>
        <div id="convivencia-admin-list" class="convivencia-admin-list">
          <div v-if="convivenciaGrid?.message" class="empty-small">{{ convivenciaGrid.message }}</div>
          <div v-else-if="convivenciaGrid" class="convivencia-week">
            <section v-for="day in convivenciaGrid.days" :key="day.dia" class="convivencia-day">
              <h3>{{ day.label }}</h3>
              <div class="convivencia-day-slots">
                <label
                  v-for="slot in day.slots"
                  :key="slot.key"
                  class="convivencia-slot"
                  :class="{ covered: slot.covered, 'without-guards': slot.withoutGuards }"
                >
                  <span class="convivencia-slot-time">
                    <strong>{{ slot.index }}a</strong>
                    <small>{{ slot.hora }}</small>
                  </span>
                  <select :data-convivencia-slot="slot.key" :aria-label="slot.ariaLabel" :disabled="disabled" @change="setSlot(slot.key, $event)">
                    <option v-for="option in slot.options" :key="option.value" :value="option.value" :selected="option.selected">{{ option.label }}</option>
                  </select>
                </label>
              </div>
            </section>
          </div>
        </div>
      </section>
    </div>
  </details>
</template>
