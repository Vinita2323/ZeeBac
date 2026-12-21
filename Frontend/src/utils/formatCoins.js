/**
 * One way to print a coin / rupee balance everywhere in the vendor app.
 *
 * Balances can carry paise (cashback at 2.5% of ₹77 is 1.925 → 1.93). Pages
 * used to round them differently — the wallet used Math.round, the passbook
 * Math.floor — so a balance of 968.51 read 969 on one screen and 968 on the
 * other. This prints the real figure, with up to two decimals.
 */
export const formatCoins = (n) =>
  (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });

export const formatRupees = (n) => `₹${formatCoins(n)}`;

export default formatCoins;
