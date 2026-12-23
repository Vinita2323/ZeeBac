import { useEffect, useState } from 'react';
import { UserAPI } from '../../../services/api';
import StarRow from '../../../components/common/StarRow';

/** Ratings and reviews of one product, from customers who received it. */
export default function ProductReviews({ productId }) {
  const [summary, setSummary] = useState(null);
  const [reviews, setReviews] = useState([]);
  const [page, setPage] = useState(1);
  const [isLoading, setIsLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    UserAPI.getProductReviews(productId, page)
      .then((res) => {
        if (!alive) return;
        setSummary(res.data);
        setReviews((prev) => {
          if (page === 1) return res.data.reviews;
          const seen = new Set(prev.map((r) => r._id));
          return [...prev, ...res.data.reviews.filter((r) => !seen.has(r._id))];
        });
      })
      .catch(() => alive && setFailed(true))
      .finally(() => alive && setIsLoading(false));
    return () => {
      alive = false;
    };
  }, [productId, page]);

  const loadMore = () => {
    setIsLoading(true);
    setPage((p) => p + 1);
  };

  return (
    <div id="product-reviews" className="bg-white rounded-2xl p-4 lg:p-6 border border-slate-100 shadow-2xs space-y-3">
      <h3 className="font-display font-black text-[13.5px] lg:text-[15.5px] text-slate-900">Ratings &amp; Reviews</h3>

      {!summary ? (
        <p className="text-[12.5px] text-slate-500">{failed ? 'Reviews could not be loaded.' : 'Loading…'}</p>
      ) : summary.ratingCount === 0 ? (
        <p className="text-[12.5px] text-slate-500">
          No ratings yet. You can rate this product after your order is delivered.
        </p>
      ) : (
        <>
          <div className="flex items-center gap-5">
            <div className="text-center shrink-0">
              <p className="font-black text-[32px] leading-none text-slate-900">{summary.ratingAvg.toFixed(1)}</p>
              <StarRow value={summary.ratingAvg} />
              <p className="text-[11px] text-slate-500">
                {summary.ratingCount} rating{summary.ratingCount === 1 ? '' : 's'}
              </p>
            </div>
            <div className="flex-1 space-y-1">
              {[5, 4, 3, 2, 1].map((star) => (
                <div key={star} className="flex items-center gap-2 text-[11px] font-bold text-slate-500">
                  <span className="w-2">{star}</span>
                  <div className="flex-1 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-amber-400 rounded-full"
                      style={{ width: `${(summary.breakdown[star] / summary.ratingCount) * 100}%` }}
                    />
                  </div>
                  <span className="w-6 text-right">{summary.breakdown[star]}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="divide-y divide-slate-100">
            {reviews.map((r) => (
              <div key={r._id} className="py-3 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-bold text-[12.5px] text-slate-900 truncate">{r.customerName}</p>
                  <span className="text-[11px] text-slate-400 shrink-0">
                    {new Date(r.updatedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
                  </span>
                </div>
                <StarRow value={r.rating} size={13} />
                {r.text && <p className="text-[12.5px] text-slate-600 whitespace-pre-line break-words">{r.text}</p>}
                {r.reply?.text && (
                  <div className="bg-slate-50 rounded-xl p-2.5 mt-1.5">
                    <p className="text-[11px] font-bold text-primary">Store reply</p>
                    <p className="text-[12px] text-slate-600 break-words">{r.reply.text}</p>
                  </div>
                )}
              </div>
            ))}
          </div>

          {summary.hasMore && !failed && (
            <button
              type="button"
              onClick={loadMore}
              disabled={isLoading}
              className="w-full py-2 rounded-xl border border-slate-200 text-slate-700 font-bold text-xs cursor-pointer hover:bg-slate-50 disabled:opacity-50"
            >
              {isLoading ? 'Loading…' : 'Show more reviews'}
            </button>
          )}
        </>
      )}
    </div>
  );
}
