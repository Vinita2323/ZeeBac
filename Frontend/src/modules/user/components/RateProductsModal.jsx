import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'react-hot-toast';
import { OrderAPI, API_BASE_URL } from '../../../services/api';

const mediaUrl = (src) => (/^(https?:|data:)/.test(src) ? src : `${API_BASE_URL}${src}`);

function ProductRow({ orderId, item }) {
  const [saved, setSaved] = useState(item.review);
  const [rating, setRating] = useState(item.review?.rating || 0);
  const [text, setText] = useState(item.review?.text || '');
  const [isSaving, setIsSaving] = useState(false);

  const isChanged = rating > 0 && (rating !== saved?.rating || text.trim() !== (saved?.text || ''));

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const res = await OrderAPI.submitProductReview(orderId, { productId: item.productId, rating, text });
      setSaved({ rating: res.data.rating, text: res.data.text });
      setText(res.data.text);
      toast.success(res.message);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not save your rating. Please try again.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="border border-slate-200 rounded-2xl p-3 space-y-2.5">
      <div className="flex items-center gap-2.5">
        {item.image ? (
          <img src={mediaUrl(item.image)} alt="" className="w-11 h-11 rounded-xl object-cover border border-slate-200 shrink-0" />
        ) : (
          <div className="w-11 h-11 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center shrink-0">
            <span className="material-symbols-outlined text-[18px]">inventory_2</span>
          </div>
        )}
        <div className="min-w-0 flex-1">
          <p className="font-bold text-[12.5px] text-slate-900 line-clamp-2">{item.name}</p>
          {saved && !isChanged && <p className="text-[10.5px] font-bold text-emerald-700">Your rating is saved</p>}
        </div>
      </div>

      <div className="flex items-center gap-1">
        {[1, 2, 3, 4, 5].map((star) => (
          <button
            key={star}
            type="button"
            onClick={() => setRating(star)}
            aria-label={`${star} star${star > 1 ? 's' : ''}`}
            aria-pressed={rating === star}
            className="p-1 cursor-pointer active:scale-95 transition-transform"
          >
            <span
              className={`material-symbols-outlined text-[28px] ${star <= rating ? 'text-amber-400' : 'text-slate-300'}`}
              style={{ fontVariationSettings: star <= rating ? "'FILL' 1" : "'FILL' 0" }}
            >
              star
            </span>
          </button>
        ))}
      </div>

      {rating > 0 && (
        <>
          <textarea
            rows={2}
            maxLength={1000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label={`Review for ${item.name}`}
            placeholder="How was the product? (optional)"
            className="w-full text-xs p-2.5 rounded-xl border border-slate-200 focus:outline-hidden focus:ring-2 focus:ring-purple-400 text-slate-800 placeholder-slate-400 resize-none bg-slate-50/50"
          />
          {isChanged && (
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving}
              className="w-full py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs cursor-pointer disabled:opacity-50"
            >
              {isSaving ? 'Saving…' : saved ? 'Update Rating' : 'Submit Rating'}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** Lets the customer rate each product of a delivered order. */
export default function RateProductsModal({ orderId, onClose }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    OrderAPI.getOrderProductReviews(orderId)
      .then((res) => alive && setItems(res.data))
      .catch((err) => alive && setError(err.response?.data?.message || 'Could not load the products.'));
    return () => {
      alive = false;
    };
  }, [orderId]);

  return createPortal(
    <div className="fixed inset-0 z-[100] bg-black/60 flex items-end sm:items-center justify-center" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Rate products"
        onClick={(e) => e.stopPropagation()}
        className="bg-white w-full sm:max-w-md max-h-[85vh] flex flex-col rounded-t-3xl sm:rounded-3xl shadow-2xl"
      >
        <div className="flex items-center justify-between p-4 border-b border-slate-100">
          <div>
            <h3 className="font-display font-black text-sm text-slate-900">Rate Products</h3>
            <p className="text-[11px] text-slate-500 font-medium">Order #{orderId}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-500 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>
        <div className="overflow-y-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))] space-y-3">
          {error ? (
            <p className="py-8 text-center text-xs font-bold text-rose-600">{error}</p>
          ) : !items ? (
            <p className="py-8 text-center text-xs font-bold text-slate-500">Loading…</p>
          ) : items.length === 0 ? (
            <p className="py-8 text-center text-xs font-bold text-slate-500">
              The products in this order are no longer available to rate.
            </p>
          ) : (
            items.map((item) => <ProductRow key={item.productId} orderId={orderId} item={item} />)
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
