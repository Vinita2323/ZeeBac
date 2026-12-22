import { formatCoins, formatRupees } from '../../../utils/formatCoins';
/**
 * The vendor wallet's five balance categories, each stated plainly.
 *
 * The point of this component is that a seller should never have to infer what
 * a number means. Every figure says what it can be used for and whether it can
 * be withdrawn, because the two things that actually confuse people are:
 *   • coins are not money (most of them can never be withdrawn), and
 *   • "earnings" lives in two unrelated places — money already received, and
 *     money Zeebac still owes for platform orders.
 *
 * Expects `summary` = data.walletSummary from GET /vendor/wallet.
 */

const rupee = formatRupees;
const coin = formatCoins;

const Tag = ({ ok, children }) => (
  <span
    className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider ${
      ok ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'
    }`}
  >
    <span className="material-symbols-outlined text-[11px]">{ok ? 'check' : 'block'}</span>
    {children}
  </span>
);

const Card = ({ accent, label, value, note, tags }) => (
  <div className="rounded-2xl border border-slate-200 bg-white p-3 min-w-0">
    <div className="flex items-center gap-1.5">
      <span className={`w-2 h-2 rounded-full ${accent}`} />
      <p className="text-[10px] font-black uppercase tracking-wider text-slate-500 truncate">{label}</p>
    </div>
    <p className="mt-1 font-mono text-[20px] font-black leading-none text-slate-900">{value}</p>
    {tags ? <div className="mt-1.5 flex flex-wrap gap-1">{tags}</div> : null}
    <p className="mt-1.5 text-[10px] leading-snug text-slate-500">{note}</p>
  </div>
);

const Section = ({ title, caption, children }) => (
  <div className="min-w-0">
    <div className="mb-2">
      <h3 className="text-[12px] font-black uppercase tracking-wider text-slate-700">{title}</h3>
      <p className="text-[10px] text-slate-500">{caption}</p>
    </div>
    {children}
  </div>
);

const WalletBalanceBreakdown = ({ summary }) => {
  if (!summary) return null;

  const { coins = {}, cashbackFund = {}, cashEarnings = {}, needsMigration, bucketed } = summary;
  const owed = cashEarnings.owedByZeebac || {};
  const received = cashEarnings.received || {};

  // A legacy wallet has one undifferentiated balance; showing a fabricated
  // split would be worse than showing none.
  if (!bucketed) {
    return (
      <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3">
        <p className="text-[11px] font-bold text-amber-900">This wallet has not been split into categories yet.</p>
        <p className="mt-0.5 text-[10px] text-amber-800">
          Total balance {coin(summary.totalBalance)}. The breakdown appears once your wallet is migrated.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* The balance does not agree with its buckets: say so rather than show a
          confidently wrong split. */}
      {needsMigration ? (
        <div className="flex items-start gap-2 rounded-2xl border border-rose-200 bg-rose-50 p-3">
          <span className="material-symbols-outlined text-[18px] text-rose-600">error</span>
          <div className="min-w-0">
            <p className="text-[11px] font-black text-rose-900">This wallet needs attention</p>
            <p className="mt-0.5 text-[10px] leading-snug text-rose-800">
              The total balance does not match the sum of its categories, so cashback cannot be funded from it.
              Zeebac support has been notified — your balance is safe and nothing has been lost.
            </p>
          </div>
        </div>
      ) : null}

      {/* ── Coins: can fund cashback, mostly cannot be withdrawn ── */}
      <Section title="Zeebac Coins" caption="Used to give customers cashback. Coins are not money.">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <Card
            accent="bg-violet-500"
            label="Welcome coins"
            value={coin(coins.welcome?.amount)}
            tags={
              <>
                <Tag ok>Cashback</Tag>
                <Tag>Withdraw</Tag>
              </>
            }
            note={
              coins.welcome?.grantedTotal
                ? `Free one-time gift of ${coin(coins.welcome.grantedTotal)} from Zeebac. Spent first.`
                : 'One-time promotional coins from Zeebac. Spent first.'
            }
          />
          <Card
            accent="bg-emerald-500"
            label="Purchased coins"
            value={coin(coins.purchased?.amount)}
            tags={
              <>
                <Tag ok>Cashback</Tag>
                <Tag ok>Withdraw</Tag>
              </>
            }
            note="Coins you bought. The only coins you can take back out as money."
          />
          <Card
            accent="bg-amber-500"
            label="Earned coins"
            value={coin(coins.earned?.amount)}
            tags={
              <>
                <Tag ok>Cashback</Tag>
                <Tag>Withdraw</Tag>
              </>
            }
            note="Coins customers spent at your store. Reusable for cashback only."
          />
        </div>

        {/* The one number that decides whether cashback can be issued at all. */}
        <div className="mt-2 rounded-2xl border border-violet-200 bg-violet-50 p-3">
          <div className="flex items-baseline justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[10px] font-black uppercase tracking-wider text-violet-700">Cashback fund</p>
              <p className="text-[10px] text-violet-600">Welcome + purchased + earned. This is what funds customer cashback.</p>
            </div>
            <p className="font-mono text-[22px] font-black leading-none text-violet-900 shrink-0">
              {coin(cashbackFund.amount)}
            </p>
          </div>
          {cashbackFund.amount <= 0 ? (
            <p className="mt-1.5 text-[10px] font-bold text-rose-700">
              Empty — customers are not earning cashback at your store right now. Top up to resume.
            </p>
          ) : null}
        </div>
      </Section>

      {/* ── Money: real rupees, in two separate places ── */}
      <Section title="Cash Earnings" caption="Real money. Shown separately from coins on purpose.">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <Card
            accent="bg-sky-500"
            label="Received directly"
            value={rupee(received.amount)}
            tags={<Tag ok>Withdraw</Tag>}
            note="Paid straight to you by customers (QR) and other merchants."
          />
          <Card
            accent="bg-indigo-500"
            label="Owed by Zeebac"
            value={rupee(owed.available)}
            tags={<Tag ok>Withdraw</Tag>}
            note="Your share of delivered platform orders, ready to request."
          />
        </div>

        {/* Money that exists but cannot be taken out yet — the usual "where is
            my money?" question, answered before it is asked. */}
        {(owed.onHold > 0 || owed.reservedForRequests > 0) && (
          <div className="mt-2 rounded-2xl border border-slate-200 bg-slate-50 p-3 space-y-1.5">
            {owed.onHold > 0 ? (
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[10px] font-black uppercase tracking-wider text-slate-600">On hold</p>
                  <p className="text-[10px] text-slate-500">
                    Released once the order&apos;s return window closes (and, for COD, Zeebac confirms the cash).
                  </p>
                </div>
                <p className="font-mono text-[15px] font-black text-slate-700 shrink-0">{rupee(owed.onHold)}</p>
              </div>
            ) : null}
            {owed.reservedForRequests > 0 ? (
              <div className="flex items-start justify-between gap-2 border-t border-slate-200 pt-1.5">
                <div className="min-w-0">
                  <p className="text-[10px] font-black uppercase tracking-wider text-slate-600">Being paid out</p>
                  <p className="text-[10px] text-slate-500">Locked against a payout request you already made.</p>
                </div>
                <p className="font-mono text-[15px] font-black text-slate-700 shrink-0">
                  {rupee(owed.reservedForRequests)}
                </p>
              </div>
            ) : null}
          </div>
        )}

        <div className="mt-2 flex items-baseline justify-between gap-2 rounded-2xl bg-slate-900 p-3 text-white">
          <div className="min-w-0">
            <p className="text-[10px] font-black uppercase tracking-wider text-emerald-300">You can withdraw now</p>
            <p className="text-[10px] text-slate-300">Money received plus what Zeebac owes you today.</p>
          </div>
          <p className="font-mono text-[22px] font-black leading-none shrink-0">
            {rupee(cashEarnings.totalWithdrawable)}
          </p>
        </div>
      </Section>
    </div>
  );
};

export default WalletBalanceBreakdown;
