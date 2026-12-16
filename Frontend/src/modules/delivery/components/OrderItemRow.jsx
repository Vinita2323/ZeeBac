import { useState } from 'react';
import { getMediaUrl } from '../../../services/api';

/**
 * One product line as the rider sees it at the pickup counter.
 *
 * The rider is matching physical goods against a screen, so the photo, the full
 * name, the variant/pack size and the count all have to be legible at a glance —
 * a bulleted name and "x1" is not enough to tell two similar packs apart.
 *
 * `checkbox` mode is the packing checklist on step 2; the default is read-only.
 */
export default function OrderItemRow({
  item,
  checked = false,
  onToggle = null,
  dim = false,
}) {
  const [imgFailed, setImgFailed] = useState(false);

  if (!item) return null;

  const name = item.name || item.title || item.productName || 'Product';
  const quantity = Number(item.quantity ?? item.qty ?? 1) || 1;
  const imageSrc = getMediaUrl(item.image || item.productId?.image || '');
  const showImage = Boolean(imageSrc) && !imgFailed;

  // Pack size / weight / colour — whatever distinguishes this line from a
  // near-identical one. `unit` is the fallback the enricher already uses.
  const variant = item.variant || item.unit || '';
  const brand = item.brandName || item.brand || '';

  const isInteractive = typeof onToggle === 'function';
  const Wrapper = isInteractive ? 'label' : 'div';

  return (
    <Wrapper
      className={`flex items-center gap-3 p-2.5 rounded-xl border transition-colors ${
        checked
          ? 'bg-emerald-50 border-emerald-300'
          : 'bg-white border-slate-200'
      } ${isInteractive ? 'cursor-pointer active:scale-[0.99]' : ''} ${dim ? 'opacity-60' : ''}`}
    >
      {isInteractive && (
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          className="w-5 h-5 rounded accent-emerald-600 shrink-0"
        />
      )}

      {/* Product photo, with a neutral placeholder when there is none or it
          fails to load — never a broken-image icon. */}
      {showImage ? (
        <img
          src={imageSrc}
          alt={name}
          loading="lazy"
          onError={() => setImgFailed(true)}
          className="w-14 h-14 rounded-xl object-cover border border-slate-200 bg-slate-50 shrink-0"
        />
      ) : (
        <div className="w-14 h-14 rounded-xl bg-purple-50 text-purple-500 border border-purple-100 flex items-center justify-center shrink-0">
          <span className="material-symbols-outlined text-[24px]">inventory_2</span>
        </div>
      )}

      <div className="min-w-0 flex-1">
        {/* Full name, wrapped rather than truncated: the rider needs all of it. */}
        <p
          className={`text-[13.5px] font-bold leading-snug break-words ${
            checked ? 'text-emerald-900 line-through' : 'text-slate-900'
          }`}
        >
          {name}
        </p>

        {(variant || brand) && (
          <div className="flex items-center gap-1.5 flex-wrap mt-1">
            {variant && (
              <span className="text-[10.5px] font-black bg-purple-100 text-purple-900 border border-purple-200 px-1.5 py-0.5 rounded">
                {variant}
              </span>
            )}
            {brand && (
              <span className="text-[10.5px] font-semibold text-slate-500">{brand}</span>
            )}
          </div>
        )}

        {item.sku && (
          <p className="text-[10px] font-mono text-slate-400 mt-0.5">SKU: {item.sku}</p>
        )}
      </div>

      {/* Quantity is the single most important number here, so it is a badge
          rather than small trailing text. */}
      <div
        className={`shrink-0 min-w-[2.75rem] h-11 px-2 rounded-xl flex flex-col items-center justify-center border ${
          quantity > 1
            ? 'bg-amber-100 border-amber-300 text-amber-900'
            : 'bg-slate-100 border-slate-200 text-slate-700'
        }`}
      >
        <span className="font-display font-black text-[16px] leading-none">×{quantity}</span>
        <span className="text-[8.5px] font-bold uppercase tracking-wide opacity-70">qty</span>
      </div>
    </Wrapper>
  );
}
