// "23:59" -> "11:59 PM" (24h "HH:mm" input). Returns '' for empty/invalid values.
export const formatTime12h = (value) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(value || '');
  if (!m) return '';
  const h24 = Math.min(23, Number(m[1]));
  const hour12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${hour12}:${m[2]} ${h24 >= 12 ? 'PM' : 'AM'}`;
};
