<script>
// Darrer dia (curs|data) en què ja s'ha saltat a l'hora en curs: un sol cop per dia,
// encara que el component es torni a muntar en canviar de vista.
let jumpedDay = '';
</script>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { localDateString } from '../../../src/modules/guardies/domain/day.js';
import { publicSheetModel } from '../../../src/modules/guardies/domain/public-sheet.js';
import { useGuardiesStore } from '../stores/guardies.js';

// Vista del professorat: la jornada publicada. Amb el dia d'avui es destaca l'hora en
// curs (canvia sola amb el rellotge) i, si el nom del compte es reconeix, es marquen
// les guàrdies pròpies i se'n fa un resum a dalt amb enllaços a cada hora.
const store = useGuardiesStore();
const { publicDay, date, viewerName, courseId, dayLoaded, dayPersistenceStatus } = storeToRefs(store);

const now = ref(new Date());
let clock = null;
function tick() {
  if (!document.hidden) now.value = new Date();
}
onMounted(() => {
  clock = window.setInterval(tick, 60_000);
  document.addEventListener('visibilitychange', tick);
});
onBeforeUnmount(() => {
  window.clearInterval(clock);
  document.removeEventListener('visibilitychange', tick);
});

const today = computed(() => date.value === localDateString(now.value));
const model = computed(() => publicSheetModel(publicDay.value, {
  now: today.value ? now.value : null,
  viewer: viewerName.value,
}));
const visible = computed(() => dayLoaded.value && Boolean(publicDay.value) && dayPersistenceStatus.value !== 'loading');

// Porta una hora a dalt, sota la barra superior i, en mòbil, sota el resum de les
// guàrdies pròpies, que hi queden fixos.
const root = ref(null);
function scrollToHour(key, behavior = 'smooth') {
  const section = Array.from(root.value?.querySelectorAll('[data-public-hour]') || [])
    .find((node) => node.dataset.publicHour === String(key));
  if (!section) return;
  const nav = document.querySelector('.app-nav')?.getBoundingClientRect().height || 0;
  const summary = root.value.querySelector('.my-guards');
  const pinned = summary && getComputedStyle(summary).position === 'sticky' ? summary.getBoundingClientRect().height + 6 : 0;
  window.scrollTo({ top: section.getBoundingClientRect().top + window.scrollY - nav - pinned - 12, behavior });
}

// En obrir el dia d'avui al mòbil, la vista comença a l'hora en curs (una sola vegada
// per dia: després no es mou mentre algú la llegeix).
watch([visible, () => model.value.current, courseId, date], async () => {
  const key = `${courseId.value}|${date.value}`;
  const current = model.value.current;
  if (!visible.value || !today.value || !current || jumpedDay === key) return;
  jumpedDay = key;
  const first = String(publicDay.value?.hours?.[0]?.key ?? '');
  if (current === first || !window.matchMedia('(max-width: 820px)').matches) return;
  await nextTick();
  window.requestAnimationFrame(() => {
    scrollToHour(current, 'auto');
    // Si la lletra o la línia de dalt acaben de carregar i mouen el full, es torna a
    // col·locar, sempre que ningú no s'hagi desplaçat mentrestant.
    const placed = window.scrollY;
    document.fonts?.ready?.then(() => window.requestAnimationFrame(() => {
      if (Math.abs(window.scrollY - placed) < 2) scrollToHour(current, 'auto');
    }));
  });
}, { immediate: true });
</script>

<template>
  <div id="public-sheet" ref="root" class="coverage-list public-sheet">
    <section v-if="model.myGuards.items.length" class="my-guards" aria-label="Les teves guàrdies">
      <strong class="my-guards-title">{{ model.myGuards.title }}</strong>
      <div class="my-guards-list">
        <a
          v-for="(item, index) in model.myGuards.items"
          :key="`${item.key}-${index}`"
          class="my-guard"
          :href="`#${item.anchor}`"
          :data-public-jump="item.key"
          @click.prevent="scrollToHour(item.key)"
        ><strong>{{ item.hour }}</strong><span v-if="item.detail">{{ item.detail }}</span><em v-if="item.role">{{ item.role }}</em></a>
      </div>
    </section>

    <section
      v-for="hour in model.hours"
      :id="hour.anchor"
      :key="hour.key"
      class="coverage-session"
      :class="hour.classes"
      :data-public-hour="hour.key"
    >
      <header class="coverage-session-head">
        <h3>{{ hour.label }}</h3>
        <strong v-if="hour.isCurrent" class="now-badge">Ara</strong>
        <em v-if="hour.open" class="session-pending">{{ hour.open }} sense cobrir</em>
        <span v-if="!hour.patio">{{ hour.absences }}<small v-if="hour.substitutions" class="cover-count no-print"> · {{ hour.substitutions }}</small></span>
      </header>

      <template v-if="hour.patio">
        <div v-if="hour.zones.length" class="pati-zone-grid">
          <article
            v-for="(zone, index) in hour.zones"
            :key="`${zone.name}-${index}`"
            class="pati-zone-card"
            :class="{ absent: zone.absent, 'is-mine': zone.mine }"
          >
            <strong class="pati-zone-name">{{ zone.name }}</strong>
            <span class="pati-teacher-name">{{ zone.teacher }}<template v-if="zone.mine">{{ ' ' }}<span class="mine-chip">Tu</span></template></span>
            <small v-if="zone.absent" class="pati-absence-badge">Absent</small>
          </article>
        </div>
        <p v-if="hour.patioObservation">{{ hour.patioObservation }}</p>
      </template>

      <template v-else>
        <article
          v-for="(row, index) in hour.rows"
          :key="row.id || index"
          class="coverage-item coverage-row public-row"
          :class="[`status-${row.status}`, { 'not-completed': row.cancelled, 'is-mine': row.mine }]"
        >
          <div class="coverage-professor-cell">
            <span class="cell-kicker">Absència</span>
            <strong class="no-print">{{ row.absent }}</strong>
            <strong class="print-only">{{ row.absentPrint }}</strong>
          </div>
          <div class="coverage-detail-cell">
            <strong class="coverage-group-label">{{ row.group }}</strong>
            <span v-if="row.detail" class="coverage-detail-line">{{ row.detail }}</span>
          </div>
          <div class="coverage-assignment-cell">
            <span class="cell-kicker status-label">{{ row.statusLabel }}</span>
            <strong class="readonly-assignment" :class="{ assigned: row.assigned, pending: !row.assigned && row.status === 'open' }">{{ row.cover }}<template v-if="row.mine">{{ ' ' }}<span class="mine-chip">Tu</span></template></strong>
          </div>
          <div v-if="row.comment" class="coverage-comment-cell">{{ row.comment }}</div>
        </article>
      </template>

      <p v-if="hour.observation" class="seventh-observation-readonly">{{ hour.observation }}</p>
    </section>
  </div>
</template>
