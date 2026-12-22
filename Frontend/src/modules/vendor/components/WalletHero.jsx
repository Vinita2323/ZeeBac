import { formatCoins, formatRupees } from '../../../utils/formatCoins';

/**
 * The top of the wallet, built around the only two questions a seller actually
 * has: "can I still give cashback?" and "how much money can I take out?"
 *
 * Deliberately two separate cards, not one total. Coins and rupees are different
 * things, and the old single "Total Zeebac Points" figure invited sellers to read
 * promotional coins as money they could withdraw.
 */

// Same formatter as the balance cards and the passbook, so every screen shows
// the same exact figure (938.51 everywhere, never 939 in one place).
const rupee = formatRupees;
const coin = formatCoins;

const WalletHero = ({ summary, loading, storeName, onBuyCoins, onWithdraw }) => {
  const fund = Number(summary?.cashbackFund?.amount || 0);
  const withdrawable = Number(summary?.cashEarnings?.totalWithdrawable || 0);
  const onHold = Number(summary?.cashEarnings?.owedByZeebac?.onHold || 0);
  const fundEmpty = !loading && fund <= 0;

  return (
    <div className="grid sm:grid-cols-2 gap-3">
      {/* ── Coins: what keeps cashback running ── */}
      <div
        className={`relative overflow-hidden rounded-3xl p-4 text-white shadow-md flex flex-col justify-between min-h-[164px] ${
          fundEmpty
            ? 'bg-gradient-to-br from-rose-700 via-rose-600 to-rose-500'
            : 'bg-gradient-to-br from-[#2a007a] via-[#3700a1] to-[#5113d7]'
        }`}
      >
        <div className="absolute top-0 right-0 w-40 h-40 bg-white/10 rounded-full blur-2xl -mt-10 -mr-10 pointer-events-none" />

        <div className="relative z-10">
          <div className="flex items-center gap-1.5 opacity-90">
            <span className="material-symbols-outlined text-[16px]">stars</span>
            <span className="text-[10.5px] font-bold tracking-wider uppercase">Coins for customer cashback</span>
          </div>

          <div className="mt-2">
            <h2 className="text-[32px] font-display font-black leading-none tracking-tight">
              {loading ? '…' : coin(fund)}
            </h2>
            <p className="text-[10.5px] text-white/80 mt-1 leading-snug">
              {fundEmpty
                ? 'Empty — customers are not earning cashback right now.'
                : 'Every cashback you give comes out of this. Coins are not money.'}
            </p>
          </div>
        </div>

        <button
          onClick={onBuyCoins}
          className="relative z-10 mt-3 w-full py-2 rounded-xl bg-white/95 text-[12px] font-black text-primary active:scale-[0.98] transition-all cursor-pointer"
        >
          {fundEmpty ? 'Add coins now' : 'Add more coins'}
        </button>
      </div>

      {/* ── Money: what the seller can actually take out ── */}
      <div className="relative overflow-hidden rounded-3xl p-4 bg-white border border-outline-variant/15 shadow-xs flex flex-col justify-between min-h-[164px]">
        <div>
          <div className="flex items-center gap-1.5 text-slate-500">
            <span className="material-symbols-outlined text-[16px]">account_balance</span>
            <span className="text-[10.5px] font-bold tracking-wider uppercase">Money you can withdraw</span>
          </div>

          <div className="mt-2">
            <h2 className="text-[32px] font-display font-black leading-none tracking-tight text-slate-900">
              {loading ? '…' : rupee(withdrawable)}
            </h2>
            {onHold > 0 ? (
              <p className="text-[10.5px] text-slate-500 mt-1 leading-snug">
                <span className="font-bold text-slate-700">{rupee(onHold)}</span> more is on hold until those
                orders&apos; return windows close (and Zeebac confirms any cash-on-delivery collections).
              </p>
            ) : (
              <p className="text-[10.5px] text-slate-500 mt-1 leading-snug">
                Real rupees from your sales. Separate from your coins.
              </p>
            )}
          </div>
        </div>

        <button
          onClick={onWithdraw}
          disabled={withdrawable <= 0}
          className="mt-3 w-full py-2 rounded-xl bg-primary text-white text-[12px] font-black active:scale-[0.98] transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
        >
          {withdrawable > 0 ? 'Withdraw to UPI' : 'Nothing to withdraw yet'}
        </button>

        <p className="mt-2 text-[9.5px] text-slate-400 text-center truncate">{storeName || 'Your store'}</p>
      </div>
    </div>
  );
};

export default WalletHero;
