import { useState, useEffect, useCallback, useMemo, Fragment } from 'react';
import { AdminAPI } from '../../../services/api';
import { toast } from 'react-hot-toast';

// The icon library offered to the admin. Every entry is a Material Symbol,
// the same font the customer app renders, so what is picked here is exactly
// what a shopper sees. `keywords` only drives the search box -- an admin
// looking for "grocery" should find the basket without knowing it is called
// `local_grocery_store`. Free text is still accepted for any symbol not here.
const ICON_LIBRARY = [
  { name: 'category', keywords: 'default general misc' },
  { name: 'storefront', keywords: 'shop store retail' },
  { name: 'local_grocery_store', keywords: 'grocery supermarket kirana basket' },
  { name: 'shopping_basket', keywords: 'grocery basket daily needs' },
  { name: 'shopping_cart', keywords: 'cart retail' },
  { name: 'restaurant', keywords: 'food dining restaurant cutlery' },
  { name: 'local_cafe', keywords: 'cafe coffee tea' },
  { name: 'bakery_dining', keywords: 'bakery bread croissant' },
  { name: 'lunch_dining', keywords: 'burger fast food' },
  { name: 'local_pizza', keywords: 'pizza fast food' },
  { name: 'icecream', keywords: 'dessert icecream sweets' },
  { name: 'cake', keywords: 'cake bakery sweets dessert' },
  { name: 'local_bar', keywords: 'bar drinks beverages' },
  { name: 'local_drink', keywords: 'beverages fmcg drinks juice' },
  { name: 'apparel', keywords: 'fashion clothing clothes garments' },
  { name: 'checkroom', keywords: 'fashion clothing wardrobe boutique' },
  { name: 'diamond', keywords: 'jewellery jewelry gold ornaments' },
  { name: 'watch', keywords: 'watches accessories' },
  { name: 'footprint', keywords: 'footwear shoes' },
  { name: 'devices', keywords: 'electronics gadgets mobile laptop' },
  { name: 'smartphone', keywords: 'mobile phone electronics' },
  { name: 'computer', keywords: 'laptop computer electronics' },
  { name: 'headphones', keywords: 'audio accessories electronics' },
  { name: 'local_pharmacy', keywords: 'pharmacy medicine chemist health' },
  { name: 'medical_services', keywords: 'clinic health medical doctor' },
  { name: 'health_and_safety', keywords: 'health wellness safety' },
  { name: 'fitness_center', keywords: 'gym fitness sports nutrition' },
  { name: 'self_improvement', keywords: 'yoga wellness meditation' },
  { name: 'spa', keywords: 'beauty salon spa wellness personal care' },
  { name: 'content_cut', keywords: 'salon barber haircut' },
  { name: 'face_retouching_natural', keywords: 'beauty cosmetics makeup' },
  { name: 'sanitizer', keywords: 'personal care hygiene household' },
  { name: 'cleaning_services', keywords: 'household cleaning services' },
  { name: 'home', keywords: 'household home' },
  { name: 'chair', keywords: 'furniture home interior' },
  { name: 'bed', keywords: 'furniture mattress home' },
  { name: 'kitchen', keywords: 'appliances kitchen home' },
  { name: 'hardware', keywords: 'hardware tools construction' },
  { name: 'handyman', keywords: 'repair services tools' },
  { name: 'local_florist', keywords: 'flowers florist gifts' },
  { name: 'redeem', keywords: 'gifts hampers' },
  { name: 'toys', keywords: 'toys kids games' },
  { name: 'child_care', keywords: 'baby kids childcare' },
  { name: 'pets', keywords: 'pets animals aquarium' },
  { name: 'book', keywords: 'books stationery education' },
  { name: 'edit_note', keywords: 'stationery office supplies' },
  { name: 'school', keywords: 'education coaching school' },
  { name: 'sports_esports', keywords: 'gaming games esports' },
  { name: 'sports_cricket', keywords: 'sports cricket goods' },
  { name: 'directions_car', keywords: 'automobile car vehicle' },
  { name: 'two_wheeler', keywords: 'bike scooter automobile' },
  { name: 'local_gas_station', keywords: 'fuel petrol pump' },
  { name: 'agriculture', keywords: 'farming agriculture seeds' },
  { name: 'celebration', keywords: 'events party decor' },
  { name: 'photo_camera', keywords: 'photography studio camera' },
  { name: 'print', keywords: 'printing xerox stationery services' },
  { name: 'local_laundry_service', keywords: 'laundry dry cleaning services' },
  { name: 'currency_rupee', keywords: 'finance money services' },
  { name: 'more_horiz', keywords: 'other miscellaneous' },
];


const blankDraft = { name: '', icon: 'category', isActive: true };

/**
 * The product sub-categories sellers in one business category pick from when
 * adding a product.
 *
 * These used to be nine hardcoded keyword groups in the backend, chosen by
 * matching the store's category text -- so a "Health & Fitness" shop was
 * served the pharmacy list, and "Home & Furniture" and "Jewellery & Watches"
 * matched nothing and fell through to a generic one. Admin owns them now, and
 * every seller in the category sees the same list.
 */
function SubcategoryPanel({ category, onChanged }) {
  const subs = useMemo(
    () => [...(category.subcategories || [])].sort(
      (a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.name.localeCompare(b.name)
    ),
    [category.subcategories]
  );

  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (fn, successMessage) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fn();
      if (res?.success) {
        if (successMessage) toast.success(successMessage);
        await onChanged();
      } else {
        toast.error(res?.message || 'Something went wrong.');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = (e) => {
    e.preventDefault();
    const name = newName.trim();
    if (!name) return;
    run(async () => {
      const res = await AdminAPI.addSubcategory(category._id, name);
      if (res?.success) setNewName('');
      return res;
    }, `“${name}” added to ${category.name}.`);
  };

  const handleMoveSub = (index, delta) => {
    const next = [...subs];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    run(() => AdminAPI.reorderSubcategories(category._id, next.map((x) => x._id)));
  };

  const handleRename = (sub) => {
    const name = window.prompt(`Rename “${sub.name}” to:`, sub.name);
    if (name === null || !name.trim() || name.trim() === sub.name) return;
    run(
      () => AdminAPI.updateSubcategory(category._id, sub._id, { name: name.trim() }),
      'Renamed. Products already filed under the old name were moved across.'
    );
  };

  const handleDelete = (sub) => {
    run(async () => {
      const res = await AdminAPI.deleteSubcategory(category._id, sub._id).catch((err) => err.response?.data);
      if (res?.code === 'SUBCATEGORY_IN_USE') {
        const ok = window.confirm(
          `${res.productCount} product(s) are filed under “${sub.name}”.\n\n`
          + 'Deleting removes it from the picker. Those products keep the name but it can no longer be chosen. '
          + 'Hiding it instead has the same effect and is reversible.\n\nDelete anyway?'
        );
        if (!ok) return { success: true };
        return AdminAPI.deleteSubcategory(category._id, sub._id, { force: true });
      }
      return res;
    }, `“${sub.name}” removed.`);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="material-symbols-outlined text-[18px] text-slate-400">lists</span>
        <p className="text-[12px] font-bold uppercase tracking-wider text-on-surface-variant">
          Product sub-categories in {category.name}
        </p>
      </div>
      <p className="text-[12px] text-on-surface-variant">
        Every seller filed under <strong>{category.name}</strong> picks from this list when adding a product.
        Shared by all of them, so the same item is not called three different things across shops.
      </p>

      {subs.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-300 px-3 py-4 text-center text-[12.5px] font-semibold text-slate-400">
          None yet. Sellers here file products under the category itself.
        </p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {subs.map((sub, i) => (
            <li
              key={sub._id}
              className={`flex items-center gap-1 rounded-xl border px-2 py-1.5 ${
                sub.isActive === false
                  ? 'border-slate-200 bg-slate-100 text-slate-400'
                  : 'border-slate-200 bg-white text-slate-700'
              }`}
            >
              <button
                onClick={() => handleMoveSub(i, -1)}
                disabled={busy || i === 0}
                className="h-6 w-5 rounded hover:bg-slate-100 disabled:opacity-20 cursor-pointer disabled:cursor-not-allowed"
                title="Move earlier"
              >
                <span className="material-symbols-outlined text-[15px]">chevron_left</span>
              </button>
              <span className="px-1 text-[12.5px] font-bold">{sub.name}</span>
              <button
                onClick={() => handleMoveSub(i, 1)}
                disabled={busy || i === subs.length - 1}
                className="h-6 w-5 rounded hover:bg-slate-100 disabled:opacity-20 cursor-pointer disabled:cursor-not-allowed"
                title="Move later"
              >
                <span className="material-symbols-outlined text-[15px]">chevron_right</span>
              </button>
              <button
                onClick={() => handleRename(sub)}
                disabled={busy}
                className="h-6 w-6 rounded text-slate-500 hover:bg-slate-100 cursor-pointer"
                title="Rename"
              >
                <span className="material-symbols-outlined text-[15px]">edit</span>
              </button>
              <button
                onClick={() => run(
                  () => AdminAPI.updateSubcategory(category._id, sub._id, { isActive: sub.isActive === false }),
                  sub.isActive === false ? 'Shown again.' : 'Hidden from the picker.'
                )}
                disabled={busy}
                className="h-6 w-6 rounded text-slate-500 hover:bg-slate-100 cursor-pointer"
                title={sub.isActive === false ? 'Show in the picker' : 'Hide from the picker'}
              >
                <span className="material-symbols-outlined text-[15px]">
                  {sub.isActive === false ? 'visibility_off' : 'visibility'}
                </span>
              </button>
              <button
                onClick={() => handleDelete(sub)}
                disabled={busy}
                className="h-6 w-6 rounded text-rose-500 hover:bg-rose-50 cursor-pointer"
                title="Delete"
              >
                <span className="material-symbols-outlined text-[15px]">close</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={handleAdd} className="flex items-center gap-2">
        <input
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder={`Add a sub-category to ${category.name}…`}
          maxLength={60}
          className="h-10 flex-1 rounded-xl border border-slate-200 bg-white px-3 text-[13px] font-semibold outline-none focus:border-primary"
        />
        <button
          type="submit"
          disabled={busy || !newName.trim()}
          className="h-10 rounded-xl btn-primary-gradient px-4 text-[12.5px] font-bold text-white disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
        >
          Add
        </button>
      </form>
    </div>
  );
}

export default function CategoriesPage() {
  const [categories, setCategories] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  const [draft, setDraft] = useState(blankDraft);
  const [expandedId, setExpandedId] = useState(null);
  const [isIconPickerOpen, setIsIconPickerOpen] = useState(false);
  const [iconQuery, setIconQuery] = useState('');

  const visibleIcons = useMemo(() => {
    const q = iconQuery.trim().toLowerCase();
    if (!q) return ICON_LIBRARY;
    return ICON_LIBRARY.filter((i) => i.name.includes(q) || i.keywords.includes(q));
  }, [iconQuery]);
  const [editingId, setEditingId] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [reassignTo, setReassignTo] = useState('');

  const load = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await AdminAPI.getCategories();
      if (res.success) setCategories(res.data || []);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not load categories');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const resetForm = () => {
    setDraft(blankDraft);
    setEditingId(null);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    const name = draft.name.trim();
    if (!name) {
      toast.error('Enter a category name');
      return;
    }

    setIsSaving(true);
    try {
      if (editingId) {
        const res = await AdminAPI.updateCategory(editingId, { name, icon: draft.icon, isActive: draft.isActive });
        // A rename rewrites the vendors on the old name; say so, because it is
        // a bigger change than the form suggests.
        toast.success(
          res.renamedVendors
            ? `Saved — ${res.renamedVendors} vendor(s) moved to "${name}"`
            : 'Category saved'
        );
      } else {
        await AdminAPI.createCategory({ name, icon: draft.icon, isActive: draft.isActive });
        toast.success(`"${name}" added`);
      }
      resetForm();
      load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not save the category');
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleActive = async (cat) => {
    try {
      await AdminAPI.updateCategory(cat._id, { isActive: !cat.isActive });
      toast.success(cat.isActive ? `"${cat.name}" hidden from new sign-ups` : `"${cat.name}" is live again`);
      load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not update the category');
    }
  };

  // Placement in the customer's top strip, as opposed to visibility. A
  // category that is off the strip is still live -- it just sits behind
  // "All Categories" instead of taking one of the few visible slots.
  const handleToggleStrip = async (cat) => {
    const next = cat.showInStrip === false;
    try {
      await AdminAPI.updateCategory(cat._id, { showInStrip: next });
      toast.success(next ? `"${cat.name}" now shows on top` : `"${cat.name}" moved into All Categories`);
      load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not update the category');
    }
  };

  const handleMove = async (index, direction) => {
    const next = [...categories];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setCategories(next); // optimistic: the list reorders under the cursor
    try {
      await AdminAPI.reorderCategories(next.map((c) => c._id));
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not save the new order');
      load();
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setIsSaving(true);
    try {
      const res = await AdminAPI.deleteCategory(deleteTarget._id, { reassignTo: reassignTo || undefined });
      toast.success(res.movedVendors ? `Deleted — ${res.movedVendors} vendor(s) moved` : 'Category deleted');
      setDeleteTarget(null);
      setReassignTo('');
      load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not delete the category');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSeed = async () => {
    try {
      const res = await AdminAPI.seedCategoriesFromVendors();
      toast.success(res.message);
      load();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not import categories');
    }
  };

  const startEdit = (cat) => {
    setEditingId(cat._id);
    setDraft({ name: cat.name, icon: cat.icon || 'category', isActive: cat.isActive });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-3 items-center justify-between">
        <div>
          <h1 className="text-2xl font-black text-on-surface tracking-tight font-display">Business Categories</h1>
          <p className="text-sm text-on-surface-variant mt-1">
            The list every vendor sign-up and customer category strip reads from.
          </p>
        </div>
        <button
          onClick={handleSeed}
          className="px-4 py-2 bg-surface-container border border-outline-variant/40 text-on-surface font-bold text-[13px] rounded-lg flex items-center gap-1.5 cursor-pointer hover:bg-surface-container-high"
          title="Add any category existing vendors use that is missing from this list"
        >
          <span className="material-symbols-outlined text-[18px]">sync</span>
          Import from vendors
        </button>
      </div>

      {/* Add / edit */}
      <form onSubmit={handleSave} className="bg-white rounded-2xl border border-outline-variant/20 p-4 space-y-4 shadow-sm">
        <h2 className="font-bold text-[15px] text-on-surface">
          {editingId ? 'Edit category' : 'Add a category'}
        </h2>

        <div className="flex flex-wrap gap-3 items-end">
          <div className="flex-1 min-w-[220px]">
            <label className="block text-[11px] font-bold text-on-surface-variant uppercase tracking-wider mb-1.5">
              Name
            </label>
            <input
              value={draft.name}
              onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
              placeholder="e.g. Pets & Aquarium"
              maxLength={60}
              className="w-full h-11 px-3 rounded-xl bg-slate-50 border border-slate-200 text-[14px] font-semibold text-slate-900 outline-none focus:border-primary"
            />
          </div>

          <div className="relative min-w-[180px]">
            <label className="block text-[11px] font-bold text-on-surface-variant uppercase tracking-wider mb-1.5">
              Icon
            </label>
            <button
              type="button"
              onClick={() => setIsIconPickerOpen((v) => !v)}
              className="flex h-11 w-full items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 text-left outline-none focus:border-primary"
            >
              <span className="material-symbols-outlined text-[22px] text-primary">{draft.icon || 'category'}</span>
              <span className="flex-1 truncate text-[13px] font-semibold text-slate-900">{draft.icon}</span>
              <span className="material-symbols-outlined text-[18px] text-slate-400">expand_more</span>
            </button>

            {isIconPickerOpen && (
              <div className="absolute left-0 top-full z-30 mt-2 w-[330px] rounded-2xl border border-slate-200 bg-white p-3 shadow-xl">
                <input
                  autoFocus
                  value={iconQuery}
                  onChange={(e) => setIconQuery(e.target.value)}
                  placeholder="Search icons — grocery, salon, pets…"
                  className="mb-2 h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-[13px] font-medium outline-none focus:border-primary"
                />
                <div className="grid max-h-[240px] grid-cols-6 gap-1 overflow-y-auto">
                  {visibleIcons.map((i) => (
                    <button
                      key={i.name}
                      type="button"
                      title={i.name}
                      onClick={() => {
                        setDraft((d) => ({ ...d, icon: i.name }));
                        setIsIconPickerOpen(false);
                        setIconQuery('');
                      }}
                      className={`flex h-10 items-center justify-center rounded-lg border transition-colors ${
                        draft.icon === i.name
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-transparent text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[21px]">{i.name}</span>
                    </button>
                  ))}
                  {visibleIcons.length === 0 && (
                    <p className="col-span-6 px-1 py-4 text-center text-[12px] font-semibold text-slate-400">
                      No icon matches “{iconQuery}”.
                    </p>
                  )}
                </div>
                <div className="mt-2 border-t border-slate-100 pt-2">
                  <label className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Or type any Material Symbol name
                  </label>
                  <input
                    value={draft.icon}
                    onChange={(e) => setDraft((d) => ({ ...d, icon: e.target.value.trim() }))}
                    className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-[12.5px] font-mono outline-none focus:border-primary"
                  />
                </div>
              </div>
            )}
          </div>

          <label className="flex items-center gap-2 h-11 px-3 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.isActive}
              onChange={(e) => setDraft((d) => ({ ...d, isActive: e.target.checked }))}
              className="w-4 h-4 cursor-pointer"
            />
            <span className="text-[13px] font-semibold text-slate-700">Live</span>
          </label>

          <button
            type="submit"
            disabled={isSaving || !draft.name.trim()}
            className="h-11 px-5 rounded-xl bg-primary text-white font-bold text-[13px] cursor-pointer disabled:opacity-50"
          >
            {editingId ? 'Save changes' : 'Add category'}
          </button>

          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="h-11 px-4 rounded-xl bg-slate-100 text-slate-700 font-bold text-[13px] cursor-pointer"
            >
              Cancel
            </button>
          )}
        </div>

        {editingId && (
          <p className="text-[12px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            Renaming also moves every vendor currently listed under the old name.
          </p>
        )}
      </form>

      {/* List */}
      <div className="bg-white rounded-2xl border border-outline-variant/20 overflow-hidden shadow-sm">
        {isLoading ? (
          <p className="p-6 text-center text-[13px] text-on-surface-variant">Loading categories…</p>
        ) : categories.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            <span className="material-symbols-outlined text-[32px] text-slate-300">category</span>
            <p className="text-[13px] font-semibold text-on-surface">No categories yet</p>
            <p className="text-[12px] text-on-surface-variant">
              Add one above, or use “Import from vendors” to pull in the ones your stores already use.
            </p>
          </div>
        ) : (
          <table className="w-full text-left">
            <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-on-surface-variant">
              <tr>
                <th className="px-4 py-3 font-bold">Order</th>
                <th className="px-4 py-3 font-bold">Category</th>
                <th className="px-4 py-3 font-bold">Vendors</th>
                <th className="px-4 py-3 font-bold">Sub-categories</th>
                <th className="px-4 py-3 font-bold">On top</th>
                <th className="px-4 py-3 font-bold">Status</th>
                <th className="px-4 py-3 font-bold text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-[13px]">
              {categories.map((cat, index) => (
                <Fragment key={cat._id}>
                <tr className={cat.isActive ? '' : 'bg-slate-50/60'}>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => handleMove(index, -1)}
                        disabled={index === 0}
                        className="w-7 h-7 rounded-lg hover:bg-slate-100 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
                        title="Move up"
                      >
                        <span className="material-symbols-outlined text-[18px]">keyboard_arrow_up</span>
                      </button>
                      <button
                        onClick={() => handleMove(index, 1)}
                        disabled={index === categories.length - 1}
                        className="w-7 h-7 rounded-lg hover:bg-slate-100 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
                        title="Move down"
                      >
                        <span className="material-symbols-outlined text-[18px]">keyboard_arrow_down</span>
                      </button>
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2.5">
                      <span className="material-symbols-outlined text-[20px] text-primary">{cat.icon || 'category'}</span>
                      <span className="font-bold text-on-surface">{cat.name}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-on-surface-variant font-semibold">{cat.vendorCount}</td>
                  <td className="px-4 py-3">
                    <button
                      onClick={() => setExpandedId((id) => (id === cat._id ? null : cat._id))}
                      className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12.5px] font-bold text-slate-600 hover:bg-slate-100 cursor-pointer"
                      title="Manage the product sub-categories sellers in this category pick from"
                    >
                      <span className="material-symbols-outlined text-[18px]">
                        {expandedId === cat._id ? 'expand_less' : 'expand_more'}
                      </span>
                      {(cat.subcategories || []).length}
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <button
                      onClick={() => handleToggleStrip(cat)}
                      className={`flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-black cursor-pointer ${
                        cat.showInStrip === false
                          ? 'border-slate-200 bg-slate-100 text-slate-500'
                          : 'border-primary/30 bg-primary/10 text-primary'
                      }`}
                      title={
                        cat.showInStrip === false
                          ? 'Behind “All Categories”. Click to put it in the top strip.'
                          : 'In the customer’s top strip. Click to move it behind “All Categories”.'
                      }
                    >
                      <span className="material-symbols-outlined text-[14px]">
                        {cat.showInStrip === false ? 'apps' : 'push_pin'}
                      </span>
                      {cat.showInStrip === false ? 'In All' : 'Top'}
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <button
                      onClick={() => handleToggleActive(cat)}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-black cursor-pointer ${
                        cat.isActive
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : 'bg-slate-100 text-slate-500 border border-slate-200'
                      }`}
                      title={cat.isActive ? 'Hide from new sign-ups' : 'Show again'}
                    >
                      {cat.isActive ? 'Live' : 'Hidden'}
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1">
                      <button
                        onClick={() => startEdit(cat)}
                        className="w-8 h-8 rounded-lg hover:bg-slate-100 text-slate-600 cursor-pointer"
                        title="Edit"
                      >
                        <span className="material-symbols-outlined text-[18px]">edit</span>
                      </button>
                      <button
                        onClick={() => { setDeleteTarget(cat); setReassignTo(''); }}
                        className="w-8 h-8 rounded-lg hover:bg-rose-50 text-rose-600 cursor-pointer"
                        title="Delete"
                      >
                        <span className="material-symbols-outlined text-[18px]">delete</span>
                      </button>
                    </div>
                  </td>
                </tr>
                {expandedId === cat._id && (
                  <tr key={`${cat._id}-subs`} className="bg-slate-50/80">
                    <td colSpan={7} className="px-4 py-4">
                      <SubcategoryPanel
                        category={cat}
                        onChanged={load}
                      />
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Delete, with somewhere for the vendors to go */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl p-5 max-w-[420px] w-full space-y-4 shadow-xl">
            <h3 className="font-black text-[16px] text-on-surface">Delete “{deleteTarget.name}”?</h3>

            {deleteTarget.vendorCount > 0 ? (
              <>
                <p className="text-[13px] text-on-surface-variant">
                  <strong>{deleteTarget.vendorCount} vendor(s)</strong> are listed under this category. Choose where
                  they should go — or cancel and set it to Hidden instead, which keeps them where they are.
                </p>
                <select
                  value={reassignTo}
                  onChange={(e) => setReassignTo(e.target.value)}
                  className="w-full h-11 px-3 rounded-xl bg-slate-50 border border-slate-200 text-[13px] font-semibold outline-none focus:border-primary cursor-pointer"
                >
                  <option value="">Select a category…</option>
                  {categories.filter((c) => c._id !== deleteTarget._id).map((c) => (
                    <option key={c._id} value={c._id}>{c.name}</option>
                  ))}
                </select>
              </>
            ) : (
              <p className="text-[13px] text-on-surface-variant">
                No vendors are using it, so nothing else changes.
              </p>
            )}

            <div className="flex gap-2">
              <button
                onClick={() => { setDeleteTarget(null); setReassignTo(''); }}
                className="flex-1 h-11 rounded-xl bg-slate-100 text-slate-700 font-bold text-[13px] cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={handleDelete}
                disabled={isSaving || (deleteTarget.vendorCount > 0 && !reassignTo)}
                className="flex-1 h-11 rounded-xl bg-rose-600 text-white font-bold text-[13px] cursor-pointer disabled:opacity-50"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
