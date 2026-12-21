import { create } from 'zustand';
import { UserAPI } from '../services/api';

/**
 * Which products the customer has wishlisted. Shared so the heart on a store's
 * product card, on the product page and in the wishlist all agree without each
 * screen asking the server separately.
 */
const useProductWishlistStore = create((set, get) => ({
  ids: new Set(),
  items: [],
  loaded: false,
  pending: new Set(),

  /** Fetch the full list (with product and store details) from the server. */
  load: async () => {
    try {
      const res = await UserAPI.getFavoriteProducts();
      const items = res?.success && Array.isArray(res.data) ? res.data : [];
      set({ items, ids: new Set(items.map((p) => String(p._id))), loaded: true });
      return items;
    } catch {
      set({ loaded: true });
      return get().items;
    }
  },

  isSaved: (productId) => get().ids.has(String(productId)),

  /**
   * Add or remove a product. The heart flips at once and flips back if the
   * server refuses. Resolves to { ok, isFavorite, message }.
   */
  toggle: async (product) => {
    const id = String(product?._id || product?.id || '');
    if (!id || get().pending.has(id)) return { ok: false, skipped: true };
    const wasSaved = get().ids.has(id);

    const flip = (saved) => {
      const ids = new Set(get().ids);
      if (saved) ids.add(id); else ids.delete(id);
      const items = saved
        ? get().items.some((p) => String(p._id) === id) ? get().items : [{ ...product, _id: id, isAvailable: true }, ...get().items]
        : get().items.filter((p) => String(p._id) !== id);
      set({ ids, items });
    };

    set({ pending: new Set(get().pending).add(id) });
    flip(!wasSaved);
    try {
      const res = await UserAPI.toggleFavoriteProduct(id);
      if (Boolean(res?.isFavorite) !== !wasSaved) flip(Boolean(res?.isFavorite));
      return { ok: true, isFavorite: Boolean(res?.isFavorite) };
    } catch (err) {
      flip(wasSaved);
      return { ok: false, isFavorite: wasSaved, message: err?.response?.data?.message };
    } finally {
      const pending = new Set(get().pending);
      pending.delete(id);
      set({ pending });
    }
  },
}));

export default useProductWishlistStore;
