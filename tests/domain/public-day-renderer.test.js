import test from 'node:test';
import assert from 'node:assert/strict';
import {
  coverCountLabel,
  renderDayNotice,
  renderOutingsLine,
} from '../../labs/guardies/publicDayRenderer.js';

// Peces en HTML que encara fa servir el full de gestió. La vista del professorat es
// prova a public-sheet.test.js (dades) i a les proves visuals (pintat).

test('the management sheet counts absences and keeps the substitutions off the print', () => {
  assert.equal(coverCountLabel(0, 0), 'Sense absències');
  assert.equal(coverCountLabel(1, 1), '1 absència<small class="cover-count no-print"> · 1 substitució</small>');
  assert.equal(coverCountLabel(3, 0), '3 absències<small class="cover-count no-print"> · cap substitució</small>');
});

test('the outings line lists each group with its hours and is not drawn without outings', () => {
  const outings = renderOutingsLine([
    { id: '10', label: '1ESO-A', from: '8:00', to: '14:00' },
    { id: '11', label: '1ESO-B', partial: true },
    { id: '12', label: '<b>2ESO</b>' },
  ]);
  assert.ok(outings.includes('Sortides complementàries:'));
  assert.ok(outings.includes('data-outing-group="10"'));
  assert.match(outings, /1ESO-A<\/strong> de 8:00 a 14:00/);
  assert.match(outings, /1ESO-B<\/strong> \(part del grup\)/);
  assert.ok(outings.includes('&lt;b&gt;2ESO&lt;/b&gt;'));
  assert.equal(renderOutingsLine([]), '');
  assert.equal(renderOutingsLine(undefined), '');
});

test('the day notice is escaped, keeps its line breaks and is not drawn when empty', () => {
  const html = renderDayNotice('Claustre <b>a les 14:00</b>\nBiblioteca');
  assert.match(html, /class="day-notice no-print" role="note"><strong class="day-notice-title">Avís del dia<\/strong>/);
  assert.ok(html.includes('Claustre &lt;b&gt;a les 14:00&lt;/b&gt;\nBiblioteca'));
  assert.equal(renderDayNotice('   '), '');
  assert.equal(renderDayNotice(undefined), '');
});
