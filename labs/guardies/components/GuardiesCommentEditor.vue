<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useGuardiesStore } from '../stores/guardies.js';

// Camp d'observació del full de gestió (fila, pati, 7a hora o avís del dia). El text que
// s'escriu es desa poc després; mentre s'escriu, un canvi que arriba de fora no el
// trepitja si diu el mateix, i durant la composició d'un caràcter (accents morts,
// teclats asiàtics) no es toca mai.
const props = defineProps({
  commentKey: { type: String, required: true },
  rows: { type: Number, default: 1 },
  placeholder: { type: String, default: '' },
  ariaLabel: { type: String, default: undefined },
  maxlength: { type: Number, default: undefined },
  presets: { type: Array, default: () => [] },
  // Les observacions de fila creixen amb el text (on no hi ha field-sizing).
  autosize: { type: Boolean, default: false },
});

const store = useGuardiesStore();
const { comentaris, dayStatus } = storeToRefs(store);
const saved = computed(() => comentaris.value.get(props.commentKey) || '');
const locked = computed(() => dayStatus.value === 'closed');
const text = ref(saved.value);
const editor = ref(null);
const composing = ref(false);

// El model desa el text retallat: no es toca el camp si ja diu el mateix.
watch(saved, (value) => {
  if (composing.value || text.value.trim() === value) return;
  text.value = value;
});

function onInput() {
  fit();
  if (composing.value || locked.value) return;
  store.sheetActions?.updateComment(props.commentKey, text.value, { typing: true });
}

// En acabar la composició es desa el text final. v-model l'aplica en el seu propi
// listener; al tick següent ja hi és, sigui quin sigui l'ordre dels dos listeners.
function onCompositionEnd() {
  composing.value = false;
  nextTick(onInput);
}

// En sortir del camp, el text ja és definitiu: es desa sense esperar.
function onChange() {
  store.sheetActions?.commitComment();
}

function normalize(value) {
  return String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

// Frase preestablerta: s'afegeix al final si encara no hi és.
function addPreset(event) {
  const phrase = event.target.value.trim();
  event.target.value = '';
  if (locked.value || !phrase) return;
  const current = text.value.trim();
  const included = current.split(/\s+·\s+/).some((part) => normalize(part) === normalize(phrase));
  const next = included ? current : [current, phrase].filter(Boolean).join(' · ');
  text.value = next;
  store.sheetActions?.updateComment(props.commentKey, next);
  nextTick(fit);
}

const fieldSizing = typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content');
function fit() {
  const node = editor.value;
  if (!props.autosize || fieldSizing || !node) return;
  node.style.height = 'auto';
  node.style.height = `${node.scrollHeight + 2}px`;
}
onMounted(fit);
watch(text, () => nextTick(fit));
</script>

<template>
  <textarea
    ref="editor"
    v-model="text"
    :data-comment="commentKey"
    :rows="rows"
    :maxlength="maxlength"
    :placeholder="placeholder"
    :aria-label="ariaLabel"
    :disabled="locked"
    @compositionstart="composing = true"
    @compositionend="onCompositionEnd"
    @input="onInput"
    @change="onChange"
  ></textarea>
  <select
    v-if="presets.length"
    :data-comment-preset="commentKey"
    aria-label="Afegeix una frase preestablerta"
    :disabled="locked"
    @change="addPreset"
  >
    <option value="">+ Frase</option>
    <option v-for="phrase in presets" :key="phrase" :value="phrase">{{ phrase }}</option>
  </select>
</template>
