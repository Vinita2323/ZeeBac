import { useState, useEffect, useCallback } from 'react';
import { AdminAPI } from '../../../services/api';
import { toast } from 'react-hot-toast';

// A small, deliberately short set: these are the icons that read well in the
// customer category strip. Free text is allowed too, for any Material Symbol.
const ICON_CHOICES = [
  'category', 'local_grocery_store', 'restaurant', 'apparel', 'devices',
  'local_pharmacy', 'spa', 'chair', 'sports_esports', 'pets', 'book',
  'fitness_center', 'child_care', 'hardware', 'local_florist', 'more_horiz',
];

const blankDraft = { name: '', icon: 'category', isActive: true };

export default function CategoriesPage() {
  const [categories, setCategories] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  const [draft, setDraft] = useState(blankDraft);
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

          <div className="min-w-[180px]">
            <label className="block text-[11px] font-bold text-on-surface-variant uppercase tracking-wider mb-1.5">
              Icon
            </label>
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[22px] text-primary w-7 text-center">{draft.icon}</span>
              <select
                value={ICON_CHOICES.includes(draft.icon) ? draft.icon : ''}
                onChange={(e) => setDraft((d) => ({ ...d, icon: e.target.value || d.icon }))}
                className="h-11 px-2 rounded-xl bg-slate-50 border border-slate-200 text-[13px] font-semibold text-slate-900 outline-none focus:border-primary cursor-pointer"
              >
                {!ICON_CHOICES.includes(draft.icon) && <option value="">{draft.icon} (custom)</option>}
                {ICON_CHOICES.map((i) => <option key={i} value={i}>{i}</option>)}
              </select>
            </div>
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
                <th className="px-4 py-3 font-bold">Status</th>
                <th className="px-4 py-3 font-bold text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-[13px]">
              {categories.map((cat, index) => (
                <tr key={cat._id} className={cat.isActive ? '' : 'bg-slate-50/60'}>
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
