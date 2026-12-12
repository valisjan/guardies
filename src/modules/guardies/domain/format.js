// Data d'una jornada en lletres, com surt al full imprès: «dilluns, 07/09/2026».
export function formatDayDate(value) {
  if (!value) return 'Sense data';
  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('ca-ES', {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}
