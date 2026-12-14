// Correus al professorat que surten de les assignacions i dels canvis de zona del pati.
import {
  mailDateFields,
  mailHourFields,
  mailId,
  mailPersonNames,
  mailSendAfter,
  newReleasedAssignments,
} from '../../../src/modules/guardies/domain/mail.js';
import { queueGuardiesMails } from '../../../src/services/guardiesStorage';
import { friendlyError } from '../../../src/utils/friendlyError.js';
import { aulaLabel, formatMateria, groupLabel, labelProfessor, professorInfo } from './labels.js';
import { state } from './runtime.js';
import { hoursForSelectedDay } from './schedule.js';
import { showError } from './views.js';

// Correus al professorat: assignacions noves com a alliberat/da respecte de l'última
// jornada desada. Es preparen abans de desar (amb l'horari d'aquesta jornada) i es
// posen a la cua quan el desament ha anat bé; el servei de correu fa la resta.
export function releasedAssignmentMails(previousSignature, payload, date) {
  if (!previousSignature) return [];
  let previous;
  try {
    previous = JSON.parse(previousSignature);
  } catch {
    return [];
  }
  const dayHours = hoursForSelectedDay();
  return newReleasedAssignments(previous, payload).map(({ absenceId, teacherId }) => {
    const item = state.absencies.get(absenceId);
    const teacher = professorInfo(teacherId);
    return {
      id: mailId([date, 'alliberat', teacherId, absenceId]),
      kind: 'alliberat',
      date,
      teacherId,
      email: teacher.email,
      fields: {
        ...mailPersonNames(teacher.name),
        ...mailDateFields(date),
        ...mailHourFields(item?.hora, dayHours),
        // Com al full de guàrdies.
        grup: item ? groupLabel(item) : '',
        materia: item ? item.materiaNom || formatMateria(item) : '',
        aula: item ? aulaLabel(item) : '',
      },
      check: { absenceId },
    };
  });
}

export function patioZoneMail({ day, date, teacherId, zoneId, baseZoneId }) {
  const zoneName = (id) => state.patiConfig?.zones?.find((zone) => zone.id === id)?.name || '';
  const teacher = professorInfo(teacherId);
  return {
    id: mailId([date, 'pati', teacherId]),
    kind: 'pati',
    date,
    teacherId,
    email: teacher.email,
    fields: { ...mailPersonNames(teacher.name), ...mailDateFields(date), zona: zoneName(zoneId), zona_habitual: zoneName(baseZoneId) },
    check: { day, zoneId },
  };
}

export function queueTeacherMails(courseId, mails) {
  if (!mails.length) return;
  const now = new Date();
  queueGuardiesMails(courseId, mails.map((mail) => ({ ...mail, sendAfter: mailSendAfter(now, mail.date) })))
    .catch((error) => showError(`No s'ha pogut programar el correu al professorat. ${friendlyError(error)}`));
  const withoutEmail = mails.filter((mail) => !mail.email).map((mail) => mail.fields.nom_complet || labelProfessor(mail.teacherId));
  if (withoutEmail.length) showError(`No es pot avisar per correu ${withoutEmail.join(', ')}: no hi ha cap correu a Professorat.`);
}
