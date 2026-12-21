import { toast } from 'react-hot-toast';
import useProductWishlistStore from '../../../store/useProductWishlistStore';
import useLanguageStore from '../../../store/useLanguageStore';

/**
 * Heart that saves a product to (or removes it from) the product wishlist.
 * variant 'overlay': small round button on a product photo.
 * variant 'plain': icon button for a header bar.
 */
export default function ProductWishlistButton({ product, variant = 'overlay', className = '' }) {
  const { t } = useLanguageStore();
  const id = String(product?._id || product?.id || '');
  const saved = useProductWishlistStore((s) => s.ids.has(id));
  const busy = useProductWishlistStore((s) => s.pending.has(id));
  const toggle = useProductWishlistStore((s) => s.toggle);

  if (!id) return null;

  const onClick = async (e) => {
    e.stopPropagation();
    e.preventDefault();
    const res = await toggle(product);
    if (res.skipped) return;
    if (res.ok) toast.success(res.isFavorite ? t('Added to your wishlist') : t('Removed from wishlist'));
    else toast.error(res.message || t('Could not update wishlist'));
  };

  const label = saved ? t('Remove from Wishlist') : t('Add to Wishlist');
  const base =
    variant === 'overlay'
      ? 'w-8 h-8 rounded-full bg-white/90 backdrop-blur-xs shadow-sm border border-slate-200/70'
      : 'w-9 h-9 rounded-full hover:bg-slate-100';

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={label}
      aria-label={label}
      aria-pressed={saved}
      className={`${base} flex items-center justify-center active:scale-90 transition-transform cursor-pointer disabled:opacity-60 ${className}`}
    >
      <span
        className={`material-symbols-outlined ${variant === 'overlay' ? 'text-[18px]' : 'text-[22px]'} ${saved ? 'text-red-500' : 'text-slate-700'}`}
        style={{ fontVariationSettings: saved ? "'FILL' 1" : "'FILL' 0" }}
      >
        favorite
      </span>
    </button>
  );
}
