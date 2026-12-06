// Full públic de guàrdies (vista del professorat): la jornada publicada convertida en
// dades per pintar. Sense HTML: el component Vue el pinta i escapa el text. Els estats
// coincideixen amb els del full de gestió i Pantalles.
import { isSamePerson } from './names.js';

// Estat de cada fila.
export function publicRowStatus(row) {
  if (row?.group === 'Guàrdia') return 'info';
  if (row?.assigned) {
    if (row.cancelled) return 'not-done';
    return row.coTeacher ? 'coteacher' : 'covered';
  }
  return row?.returnsToGroup ? 'returns' : 'open';
}

// Estats on algú ha de substituir: encara sense ningú o ja assignada. La resta
// (codocència, torna al seu grup, absència en una guàrdia, grup de sortida o
// guàrdia no realitzada) no demana cap substitució.
export const NEEDS_COVER_STATUSES = Object.freeze(['open', 'covered']);

// Color de l'hora, igual que a Pantalles: vermell si hi ha alguna substitució,
// verd si no n'hi ha cap, encara que hi hagi absències.
export function coverStateClass(substitutions) {
  return substitutions ? 'needs-cover' : 'no-cover';
}

// «2 absències» i «1 substitució» / «cap substitució», per separat: la segona part no
// s'imprimeix.
export function absencesLabel(absences) {
  if (!absences) return 'Sense absències';
  return `${absences} ${absences === 1 ? 'absència' : 'absències'}`;
}

export function substitutionsLabel(substitutions) {
  if (!substitutions) return 'cap substitució';
  return `${substitutions} ${substitutions === 1 ? 'substitució' : 'substitucions'}`;
}

const STATUS_LABELS = {
  open: 'Sense cobrir',
  covered: 'Cobreix',
  coteacher: 'Queden amb el seu grup',
  returns: 'Torna al seu grup',
  'not-done': 'No realitzada',
  info: 'No cal cobrir-la',
};

// Qui es fa càrrec, com a Pantalles: l'etiqueta ja diu si és de guàrdia o alliberat.
export function publicStatusLabel(row, status = publicRowStatus(row)) {
  if (status === 'covered' && row?.source === 'guard') return 'Guàrdia';
  if (status === 'covered' && row?.source === 'released') return 'Alliberat/ada';
  return STATUS_LABELS[status];
}

const PATI_START = 10 * 60 + 45;
const PATI_END = 11 * 60 + 15;
const LAST_HOUR_MINUTES = 55;

export function isPatioHour(hour) {
  return hour?.kind === 'patio' || hour?.key === 'PATI';
}

function keyMinutes(key) {
  const match = String(key || '').match(/^(\d{1,2}):(\d{2})$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

// Hora en curs de la jornada publicada (clau) o '': cada hora va de la seva clau fins
// que comença la següent, el pati de 10:45 a 11:15 i la darrera dura 55 minuts.
export function currentPublicHourKey(hours, now) {
  if (!now || now.getDay() === 0 || now.getDay() === 6) return '';
  const list = Array.isArray(hours) ? hours : [];
  const minutes = now.getHours() * 60 + now.getMinutes();
  const starts = list.map((hour) => (isPatioHour(hour) ? PATI_START : keyMinutes(hour.key)));
  const index = list.findIndex((hour, position) => {
    const start = starts[position];
    if (start === null) return false;
    const next = starts.slice(position + 1).find((value) => value !== null && value > start);
    const end = isPatioHour(hour) ? PATI_END : (next ?? start + LAST_HOUR_MINUTES);
    return minutes >= start && minutes < end;
  });
  return index >= 0 ? String(list[index].key) : '';
}

// Àncora de cada hora, per saltar-hi des del resum.
export function publicHourAnchor(key) {
  return `hora-${String(key || '').replace(/[^a-zA-Z0-9]/g, '')}`;
}

// Detall d'una sortida: « (part del grup) de 8:00 a 14:00».
export function outingDetail(group) {
  return `${group?.partial ? ' (part del grup)' : ''}${group?.from && group?.to ? ` de ${group.from} a ${group.to}` : ''}`;
}

function rowModel(row, isMine) {
  const status = publicRowStatus(row);
  return {
    id: String(row.id || ''),
    status,
    statusLabel: publicStatusLabel(row, status),
    cancelled: Boolean(row.cancelled),
    mine: isMine(row.assigned),
    absent: row.absentDisplay || row.absent || '',
    absentPrint: row.absent || '',
    group: row.group || '',
    detail: [row.subject !== row.group ? row.subject : '', row.room].filter(Boolean).join(' · '),
    assigned: Boolean(row.assigned),
    cover: row.assignedDisplay || row.assigned || (status === 'open' ? 'Pendent' : 'Sense substitució'),
    comment: row.comment || '',
  };
}

// El que li toca fer a qui mira la jornada: les files que cobreix (excepte les no
// realitzades) i la seva zona de pati. Només surt si el nom coincideix, perquè no
// digui mai que no hi ha res quan el nom del compte no s'ha pogut reconèixer.
function myGuardItems(hours, isMine) {
  return hours.flatMap((hour) => {
    if (isPatioHour(hour)) {
      return (hour.patio?.zones || []).filter((zone) => isMine(zone.teacher)).map((zone) => ({
        key: String(hour.key), anchor: publicHourAnchor(hour.key), hour: hour.label, detail: zone.name, role: '',
      }));
    }
    return (hour.rows || []).filter((row) => !row.cancelled && isMine(row.assigned)).map((row) => {
      const status = publicRowStatus(row);
      return {
        key: String(hour.key),
        anchor: publicHourAnchor(hour.key),
        hour: hour.label,
        detail: [row.group, row.room].filter(Boolean).join(' · '),
        role: status === 'coteacher' || row.source === 'released' ? publicStatusLabel(row, status) : '',
      };
    });
  });
}

// Jornada publicada per al professorat. Amb `now` (només si es mira avui) es destaca
// l'hora en curs; les hores sense absències són discretes i el pati buit no surt.
// Amb `viewer` (el nom del compte) es marquen les guàrdies pròpies i se'n fa un resum.
export function publicSheetModel(day, { now = null, viewer = '' } = {}) {
  const allHours = Array.isArray(day?.hours) ? day.hours : [];
  const current = currentPublicHourKey(allHours, now);
  const isMine = (label) => Boolean(viewer && label) && isSamePerson(viewer, label);
  const hours = allHours.map((hour) => {
    const patio = isPatioHour(hour);
    const zones = patio ? (hour.patio?.zones || []) : [];
    const patioObservation = patio ? (hour.patio?.observation || '') : '';
    if (patio && !zones.length && !patioObservation && !hour.observation) return null;
    const rows = patio ? [] : (hour.rows || []).map((row) => rowModel(row, isMine));
    const open = rows.filter((row) => row.status === 'open').length;
    const substitutions = rows.filter((row) => NEEDS_COVER_STATUSES.includes(row.status)).length;
    const isCurrent = Boolean(current) && String(hour.key) === current;
    const progress = patio ? '' : !rows.length ? (hour.observation ? '' : 'is-empty') : open ? 'has-open' : 'is-covered';
    return {
      key: String(hour.key),
      anchor: publicHourAnchor(hour.key),
      label: hour.label || '',
      patio,
      classes: [patio && 'pati-session', progress, !patio && coverStateClass(substitutions), isCurrent && 'is-current'].filter(Boolean),
      isCurrent,
      open,
      absences: absencesLabel(rows.length),
      substitutions: rows.length ? substitutionsLabel(substitutions) : '',
      rows,
      zones: zones.map((zone) => ({ name: zone.name || '', teacher: zone.teacher || '', absent: Boolean(zone.absent), mine: isMine(zone.teacher) })),
      patioObservation,
      observation: hour.observation || '',
    };
  }).filter(Boolean);
  return {
    current,
    myGuards: { title: now ? 'Assignat avui' : 'Assignat aquest dia', items: myGuardItems(allHours, isMine) },
    hours,
  };
}
