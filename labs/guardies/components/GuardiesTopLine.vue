<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { outingDetail } from '../../../src/modules/guardies/domain/public-sheet.js';

// Línia fixa sota la barra superior amb l'avís del dia i les sortides complementàries.
// A la gestió mostra l'avís tal com el veurà el professorat; a la vista del professorat,
// el de la jornada publicada. La seva alçada (--outings-line-height) col·loca a sota el
// resum de les guàrdies pròpies, que en mòbil també queda fix.
const props = defineProps({
  notice: { type: String, default: '' },
  outings: { type: Array, default: () => [] },
});

const line = ref(null);
let observer = null;
function publishHeight() {
  document.documentElement.style.setProperty('--outings-line-height', `${line.value?.offsetHeight || 0}px`);
}
onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && line.value) {
    observer = new ResizeObserver(publishHeight);
    observer.observe(line.value);
  }
  publishHeight();
});
onBeforeUnmount(() => {
  observer?.disconnect();
  document.documentElement.style.setProperty('--outings-line-height', '0px');
});
</script>

<template>
  <div ref="line" class="outings-line-slot">
    <p v-if="props.notice.trim()" class="day-notice no-print" role="note">
      <strong class="day-notice-title">Avís del dia</strong>
      <span class="day-notice-text">{{ props.notice.trim() }}</span>
    </p>
    <p v-if="props.outings.length" class="outings-line">
      <!-- Vue treu l'espai entre etiquetes: es posa explícitament. -->
      <span class="outings-line-title">Sortides complementàries:</span>{{ ' ' }}
      <template v-for="(group, index) in props.outings" :key="group.id">
        <span v-if="index" class="outing-separator" aria-hidden="true"> · </span>
        <span class="outing-item" :data-outing-group="group.id"><strong>{{ group.label }}</strong>{{ outingDetail(group) }}</span>
      </template>
    </p>
  </div>
</template>
