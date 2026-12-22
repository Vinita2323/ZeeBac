import { useState } from 'react';

/**
 * A short explainer for sellers opening the wallet for the first time.
 *
 * It exists because the single most common misunderstanding is that coins are
 * money. They are not: most coins can never be withdrawn, and cashback is paid
 * out of the seller's own coin balance rather than by Zeebac. Saying that once,
 * plainly, prevents most "where is my money?" questions.
 *
 * Open by default, and the dismissal is remembered so it does not nag.
 */

const STORAGE_KEY = 'zeebac.wallet.howItWorks.dismissed';

const Step = ({ n, title, children }) => (
  <li className="flex gap-2.5">
    <span className="shrink-0 w-5 h-5 rounded-full bg-primary/10 text-primary grid place-items-center text-[10px] font-black">
      {n}
    </span>
    <div className="min-w-0">
      <p className="text-[11.5px] font-bold text-slate-800 leading-snug">{title}</p>
      <p className="text-[10.5px] text-slate-500 leading-snug mt-0.5">{children}</p>
    </div>
  </li>
);

const WalletHowItWorks = () => {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const hide = () => {
    setDismissed(true);
    try {
      localStorage.setItem(STORAGE_KEY, '1');
    } catch {
      /* a full or blocked storage must not break the page */
    }
  };

  if (dismissed) {
    return (
      <button
        onClick={() => setDismissed(false)}
        className="flex items-center gap-1.5 text-[11px] font-bold text-primary hover:underline cursor-pointer"
      >
        <span className="material-symbols-outlined text-[15px]">help</span>
        How does my wallet work?
      </button>
    );
  }

  return (
    <div className="rounded-3xl border border-outline-variant/15 bg-white p-4 shadow-xs">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[13px] font-black text-slate-900">New here? Your wallet in 30 seconds</h3>
          <p className="text-[10.5px] text-slate-500 mt-0.5">Two different things live here: coins, and money.</p>
        </div>
        <button
          onClick={hide}
          className="shrink-0 w-7 h-7 rounded-full hover:bg-slate-100 grid place-items-center text-slate-400 cursor-pointer"
          aria-label="Hide explanation"
        >
          <span className="material-symbols-outlined text-[18px]">close</span>
        </button>
      </div>

      <ol className="mt-3 space-y-2.5">
        <Step n="1" title="Coins pay for your customers' cashback">
          When a customer earns cashback at your store, those coins leave your wallet. Run out, and customers
          stop earning — so your store becomes less attractive.
        </Step>
        <Step n="2" title="Most coins cannot be turned into money">
          Free welcome coins and coins customers spent with you can only be reused for cashback. Only coins you
          bought yourself can be withdrawn.
        </Step>
        <Step n="3" title="Your sales money is kept separately">
          Rupees from your orders never mix with coins. An order&apos;s money stays on hold until its return
          window closes (cash-on-delivery also waits for Zeebac to confirm the cash), then becomes withdrawable.
          If an item is returned, its refund comes out of that held money.
        </Step>
      </ol>

      <div className="mt-3 rounded-2xl bg-amber-50 border border-amber-200 px-3 py-2">
        <p className="text-[10.5px] text-amber-900 leading-snug">
          <span className="font-black">Keep an eye on your coin balance.</span> It is the one number that decides
          whether your customers keep earning cashback.
        </p>
      </div>
    </div>
  );
};

export default WalletHowItWorks;
