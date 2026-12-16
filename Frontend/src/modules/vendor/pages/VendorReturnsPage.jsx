import { useNavigate } from 'react-router-dom';
import ReturnManagementBoard from '../../../components/common/ReturnManagementBoard';

export default function VendorReturnsPage() {
  const navigate = useNavigate();

  return (
    <div className="animate-reveal text-left w-full pb-20 lg:pb-10 space-y-4">
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-md px-4 py-3.5 border-b border-slate-100 shadow-xs flex items-center justify-between gap-3">
        <div>
          <h1 className="font-display font-black text-[20px] text-slate-900 tracking-tight flex items-center gap-2">
            <span className="material-symbols-outlined text-[24px] text-purple-700">assignment_return</span>
            <span>Customer Returns</span>
          </h1>
          <p className="text-[11.5px] text-slate-500 font-medium">
            Approve requests, assign riders, receive store drop-offs, and settle refunds. A return the rider has accepted is already final.
          </p>
        </div>
        <button
          type="button"
          onClick={() => navigate('/vendor/orders')}
          className="px-3 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 font-bold text-[11.5px] cursor-pointer shrink-0"
        >
          All Orders
        </button>
      </header>

      <div className="px-3 sm:px-4">
        <ReturnManagementBoard
          role="vendor"
          onNavigateOrder={(orderCode) => navigate(`/vendor/orders/${orderCode}`)}
        />
      </div>
    </div>
  );
}
