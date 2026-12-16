import { useNavigate } from 'react-router-dom';
import ReturnManagementBoard from '../../../components/common/ReturnManagementBoard';

export default function AdminReturnsPage() {
  const navigate = useNavigate();

  return (
    <div className="space-y-5 text-left">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2">
            <span className="material-symbols-outlined text-[28px] text-[#7c3aed]">assignment_return</span>
            <span>Customer Returns &amp; Refunds</span>
          </h1>
          <p className="text-sm text-slate-500 font-medium mt-0.5">
            Monitor store returns, assign riders, review rider verification outcomes, and process online Razorpay refunds.
          </p>
        </div>
        <button
          type="button"
          onClick={() => navigate('/admin/orders')}
          className="px-4 py-2 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 font-bold text-xs cursor-pointer self-start sm:self-auto"
        >
          View All Orders
        </button>
      </div>

      <ReturnManagementBoard
        role="admin"
        onNavigateOrder={() => navigate('/admin/orders')}
      />
    </div>
  );
}
