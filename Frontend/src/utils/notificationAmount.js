// Reads the real figures out of a notification. Anything it cannot find comes
// back as null: the card must then leave it out, never show a stand-in value.

const NUM = '(\\d[\\d,]*(?:\\.\\d+)?)';
const CODE = '([A-Za-z]?\\d{3,8})\\b';

const find = (text, pattern) => String(text || '').match(new RegExp(pattern, 'i'))?.[1] || null;

/** A positive amount as text, or null. */
const positive = (value) => {
  const n = Number(String(value ?? '').replace(/,/g, ''));
  return n > 0 ? String(value) : null;
};

export const readNotificationFigures = (notif) => {
  const { title, message, data } = notif || {};

  const amount = positive(data?.amount) || positive(find(title, `₹\\s*${NUM}`)) || positive(find(message, `₹\\s*${NUM}`));

  // Cashback is written either in rupees or as points / coins (1 point = ₹1).
  const cashback =
    positive(data?.cashbackAmount) ||
    positive(find(title, `Cashback.*?₹\\s*${NUM}`)) ||
    positive(find(message, `₹\\s*${NUM}\\s*cashback`)) ||
    positive(find(message, `Cashback:\\s*₹\\s*${NUM}`)) ||
    positive(find(message, `${NUM}\\s*(?:zeebac\\s+)?(?:points|pts|coins)\\b`));

  const code =
    data?.verificationCode ||
    find(title, `OTP:\\s*${CODE}`) ||
    find(message, `code:\\s*${CODE}`) ||
    find(message, `OTP\\s*(?:code)?:?\\s*${CODE}`);

  return { amount, cashback, code: code ? String(code).trim() : null };
};
