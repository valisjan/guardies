<script setup>
import { computed, onBeforeUpdate, onUpdated, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { DAY_NOTICE_KEY, PATI_COMMENT_KEY, SEVENTH_COMMENT_KEY } from '../../../src/modules/guardies/domain/comment-keys.js';
import { useGuardiesStore } from '../stores/guardies.js';
import GuardiesCommentEditor from './GuardiesCommentEditor.vue';

// Full de gestió de la jornada: avís del dia, hores amb les absències, zones de pati i
// observacions de la 7a hora. El model el calcula main.js (renderCoverage) i les accions
// (assignar, «No realitzada», treure una absència, observacions, zona de pati) les
// aplica main.js, que desa la jornada.
const store = useGuardiesStore();
const { coverageSheet, comentaris, observationPresets } = storeToRefs(store);
const sheet = computed(() => coverageSheet.value || { warning: false, hours: [] });
const presets = computed(() => observationPresets.value || []);
const comment = (key) => comentaris.value.get(key) || '';

function assign(row, event) {
  store.sheetActions?.assign(row.id, event.target.value, row.assignment.classroomPartner || '');
}

function setNotDone(row, event) {
  store.sheetActions?.setNotDone(row.id, event.target.checked);
}

function removeAbsences(row) {
  store.sheetActions?.removeAbsences(row.removeIds);
}

// Si el canvi de zona no es desa, el desplegable torna a la zona desada.
async function overridePati(zone, event) {
  const select = event.target;
  const saved = await store.sheetActions?.overridePatiZone({
    teacherId: zone.teacherId, zoneId: select.value, baseZoneId: zone.baseZoneId,
  });
  if (saved !== false || !select.isConnected) return;
  const current = sheet.value.hours.find((hour) => hour.pati)?.pati?.zones?.find((item) => item.teacherId === zone.teacherId);
  select.value = current?.selected ?? '';
}

// Si un canvi (també d'una altra sessió) mou les files mentre algú escriu, el camp no
// perd el focus ni el cursor.
const root = ref(null);
let focus = null;
onBeforeUpdate(() => {
  const active = document.activeElement;
  focus = root.value?.contains(active)
    ? { node: active, range: typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null }
    : null;
});
onUpdated(() => {
  const saved = focus;
  focus = null;
  if (!saved || document.activeElement === saved.node || !saved.node.isConnected || saved.node.disabled) return;
  saved.node.focus({ preventScroll: true });
  if (saved.range) saved.node.setSelectionRange(Math.min(saved.range[0], saved.node.value.length), Math.min(saved.range[1], saved.node.value.length), saved.range[2]);
});
</script>

<template>
  <div id="coverage-list" ref="root" class="coverage-list">
    <div v-if="sheet.warning" class="empty-small no-print">Marca l'activitat de guàrdia per trobar professorat disponible.</div>

    <!-- Avís general del dia: el professorat i Pantalles el veuen fix a dalt mentre la jornada està publicada. -->
    <label class="day-notice-editor no-print">
      <span>Avís general del dia <small>El veuen el professorat i Pantalles, sempre a dalt, quan la jornada està publicada.</small></span>
      <GuardiesCommentEditor :comment-key="DAY_NOTICE_KEY" :rows="1" :maxlength="2000" placeholder="Per exemple: Claustre a les 14:00 a la biblioteca" />
    </label>

    <section
      v-for="hour in sheet.hours"
      :key="hour.key"
      :data-coverage-session="hour.key"
      class="coverage-session"
      :class="hour.classes"
    >
      <div class="coverage-session-head">
        <h3>{{ hour.label }}</h3>
        <em v-if="hour.open" class="session-pending no-print">{{ hour.open }} sense cobrir</em>
        <span>{{ hour.absences }}<small v-if="hour.substitutions" class="cover-count no-print"> · {{ hour.substitutions }}</small></span>
      </div>

      <template v-if="hour.pati">
        <div v-if="hour.pati.kind === 'empty'" class="pati-info-strip empty"><span>Zones de pati</span><p>{{ hour.pati.message }}</p></div>
        <div v-else-if="hour.pati.kind === 'holiday'" class="pati-info-strip holiday"><span>Pati no lectiu</span><p>{{ hour.pati.message }}</p></div>
        <div v-else class="pati-info-strip">
          <span>Zones de pati</span>
          <div class="pati-content">
            <div class="pati-zone-grid">
              <article
                v-for="zone in hour.pati.zones"
                :key="zone.teacherId"
                class="pati-zone-card"
                :class="{ absent: zone.absent, overridden: zone.overridden }"
                :aria-label="zone.ariaLabel"
              >
                <select
                  class="pati-zone-select no-print"
                  :data-pati-zone-override="zone.teacherId"
                  :data-pati-base-zone="zone.baseZoneId"
                  :aria-label="zone.selectLabel"
                  @change="overridePati(zone, $event)"
                >
                  <option value="" :selected="!zone.selected">{{ zone.baseZoneName }} · rotació</option>
                  <option v-for="option in hour.pati.zoneOptions" :key="option.id" :value="option.id" :selected="zone.selected === option.id">{{ option.name }}</option>
                </select>
                <strong class="pati-zone-name print-only">{{ zone.zoneName }}</strong>
                <span class="pati-teacher-name no-print">{{ zone.label }}</span>
                <span class="pati-teacher-name print-only">{{ zone.printLabel }}</span>
                <small v-if="zone.absent" class="pati-absence-badge">Absent</small>
                <small v-else-if="zone.overridden" class="pati-override-badge">Canvi d'avui</small>
                <small v-else class="pati-card-spacer" aria-hidden="true">&nbsp;</small>
              </article>
            </div>
            <label class="pati-observation no-print">
              <span>Observacions del pati</span>
              <GuardiesCommentEditor :comment-key="PATI_COMMENT_KEY" :rows="2" placeholder="Canvis, incidències o indicacions per al pati…" />
            </label>
            <p class="pati-observation-print print-only" :data-comment-print="PATI_COMMENT_KEY">{{ comment(PATI_COMMENT_KEY) ? `Observacions del pati: ${comment(PATI_COMMENT_KEY)}` : '' }}</p>
          </div>
        </div>
      </template>

      <div v-if="hour.rows.length" class="coverage-session-list">
        <div class="coverage-table">
          <div class="coverage-row coverage-row-head">
            <span>Professor/a</span>
            <span>Grup, matèria i aula</span>
            <span>Professor/a preassignat/ada</span>
            <span>Observacions</span>
          </div>
          <article
            v-for="row in hour.rows"
            :key="row.id"
            :data-coverage-row="row.id"
            class="coverage-item coverage-row"
            :class="row.classes"
          >
            <div class="coverage-professor-cell">
              <span class="cell-kicker">Absència</span>
              <strong class="no-print"><template v-for="(teacher, index) in row.absentTeachers" :key="index"><template v-if="index"> · </template>{{ teacher.name }}<template v-if="teacher.code">{{ ' ' }}<small class="teacher-code">{{ teacher.code }}</small></template></template></strong>
              <strong class="print-only">{{ row.absentPrint }}</strong>
              <span v-if="row.statusLabel" class="coverage-status no-print">{{ row.statusLabel }}</span>
              <button
                type="button"
                class="icon-remove no-print"
                aria-label="Elimina aquesta absència"
                :data-remove-absence="row.id"
                :data-remove-absences="row.removeIds.join(',')"
                :disabled="row.locked"
                @click="removeAbsences(row)"
              >×</button>
            </div>
            <div class="coverage-detail-cell">
              <span class="cell-kicker">Sessió</span>
              <strong class="no-print coverage-group-label">{{ row.taskLabel }}</strong>
              <span v-if="row.subject || row.room" class="no-print coverage-detail-line"><template v-if="row.subject">{{ row.subject }}</template><template v-if="row.subject && row.room"> · </template><strong v-if="row.room" class="coverage-room-label">{{ row.room }}</strong></span>
              <span class="print-only print-session-detail"><template v-if="row.print.plain">{{ row.print.plain }}</template><template v-else><strong class="print-detail-highlight">{{ row.print.group }}</strong> · {{ row.print.subject }}<template v-if="row.print.room"> · <strong class="print-detail-highlight">{{ row.print.room }}</strong></template></template></span>
            </div>
            <div class="coverage-assignment-cell" :class="{ 'has-released-candidates': row.hasReleasedCandidates, 'only-unavailable': row.onlyUnavailable }">
              <span v-if="row.assignment.kind === 'info'" class="info-only-label">{{ row.assignment.label }}</span>
              <select
                v-else
                :data-assignacio="row.id"
                :data-co-teacher="row.assignment.classroomPartner"
                :disabled="row.assignment.disabled"
                @change="assign(row, $event)"
              >
                <option value="">{{ row.assignment.emptyLabel }}</option>
                <option
                  v-for="option in row.assignment.options"
                  :key="option.value"
                  :class="option.className || undefined"
                  :value="option.value"
                  :selected="option.selected"
                  :disabled="option.disabled"
                >{{ option.label }}</option>
              </select>
              <span v-if="row.convivencia" class="convivencia-badge">Convivència · ús excepcional</span>
              <span class="print-only print-assignment">{{ row.printAssignment }}</span>
              <label v-if="row.notDone" class="completion-toggle no-print"><input
                type="checkbox"
                :data-cancel-assignment="row.id"
                :checked="row.notDone.checked"
                :disabled="row.locked"
                @change="setNotDone(row, $event)"
              /> No realitzada</label>
            </div>
            <div class="coverage-comment-cell">
              <div class="comment-editor">
                <GuardiesCommentEditor :comment-key="row.id" placeholder="Observació…" aria-label="Observació" :presets="presets" autosize />
              </div>
              <span class="print-only" :data-comment-print="row.id">{{ comment(row.id) }}</span>
            </div>
          </article>
        </div>
      </div>

      <template v-if="hour.seventh">
        <label class="seventh-observation no-print">
          <span>Observacions de la 7a hora</span>
          <GuardiesCommentEditor :comment-key="SEVENTH_COMMENT_KEY" :rows="2" placeholder="Indicacions de la cap d’estudis…" />
        </label>
        <p class="seventh-observation-print print-only" :data-comment-print="SEVENTH_COMMENT_KEY">{{ comment(SEVENTH_COMMENT_KEY) ? `Observacions de la 7a hora: ${comment(SEVENTH_COMMENT_KEY)}` : '' }}</p>
      </template>
    </section>
  </div>
</template>
