// Peces en HTML que encara fa servir el full de gestió (main.js). La vista del
// professorat ja és un component Vue (GuardiesPublicSheet) sobre public-sheet.js.
import {
  NEEDS_COVER_STATUSES,
  absencesLabel,
  coverStateClass,
  outingDetail,
  substitutionsLabel,
} from '../../src/modules/guardies/domain/public-sheet.js';

export { NEEDS_COVER_STATUSES, coverStateClass };

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

// «2 absències · 1 substitució», «3 absències · cap substitució» o «Sense absències»,
// en HTML. El detall de les substitucions no s'imprimeix: el full A3 no canvia.
export function coverCountLabel(absences, substitutions) {
  if (!absences) return absencesLabel(0);
  return `${absencesLabel(absences)}<small class="cover-count no-print"> · ${substitutionsLabel(substitutions)}</small>`;
}

// Avís general del dia que posa la cap d'estudis: va fix a dalt del full, abans de les
// sortides, i també surt a Pantalles. Sense avís, res.
export function renderDayNotice(text) {
  const notice = String(text || '').trim();
  if (!notice) return '';
  return `<p class="day-notice no-print" role="note"><strong class="day-notice-title">Avís del dia</strong> <span class="day-notice-text">${escape(notice)}</span></p>`;
}

// Línia de capçal: «Sortides complementàries: 3ESO-A de 8:00 a 14:00 · …». Sense sortides, res.
export function renderOutingsLine(groups = []) {
  if (!groups?.length) return '';
  const items = groups.map((group) => (
    `<span class="outing-item" data-outing-group="${escape(group.id)}"><strong>${escape(group.label)}</strong>${escape(outingDetail(group))}</span>`
  )).join('<span class="outing-separator" aria-hidden="true"> · </span>');
  return `<p class="outings-line"><span class="outings-line-title">Sortides complementàries:</span> ${items}</p>`;
}
