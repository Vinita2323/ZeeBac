import { useState, useEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useLocation } from 'react-router-dom';
import { toast } from 'react-hot-toast';
import { AdminAPI, getMediaUrl } from '../../../services/api';

const BUSINESS_TABS = [
  { key: 'ALL', label: 'All Types' },
  { key: 'Retailer', label: 'Retailer' },
  { key: 'Manufacturer', label: 'Manufacturer' },
  { key: 'Wholesaler', label: 'Wholesaler' },
  { key: 'Distributor', label: 'Distributor' },
];

const BUSINESS_BADGE = {
  Retailer: 'bg-purple-50 text-purple-700 border-purple-200',
  Manufacturer: 'bg-blue-50 text-blue-700 border-blue-200',
  Wholesaler: 'bg-amber-50 text-amber-700 border-amber-200',
  Distributor: 'bg-emerald-50 text-emerald-700 border-emerald-200',
};

const getLocalTodayStr = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

const toDateInput = (val) => {
  if (!val) return '';
  const str = String(val).trim();
  const m = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
};

const formatCurrency = (val) => {
  const num = Number(val);
  if (!Number.isFinite(num)) return '—';
  return `₹${num.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
};

const buildFormFromProduct = (p) => ({
  name: p.name || '',
  category: p.category || '',
  brand: p.brand || '',
  unit: p.unit || 'Pcs',
  productId: p.productId || '',
  sku: p.sku || '',
  barcode: p.barcode || '',
  batchNumber: p.batchNumber || '',
  expiryDate: toDateInput(p.expiryDate),
  description: p.description || '',
  price: p.price ?? '',
  mrp: p.mrp ?? '',
  wholesalePrice: p.wholesalePrice ?? '',
  discountPrice: p.discountPrice ?? '',
  stock: p.stock ?? 0,
  cashbackPercentage: p.cashbackPercentage ?? p.branding?.cashbackPercentage ?? 0,
  isActive: p.isActive !== false,
  isHighlight: Boolean(p.isHighlight),
  variants: Array.isArray(p.variants)
    ? p.variants.map((v) => ({
        _id: v._id,
        label: v.label || '',
        sku: v.sku || '',
        barcode: v.barcode || '',
        unit: v.unit || '',
        price: v.price ?? '',
        mrp: v.mrp ?? '',
        stock: v.stock ?? 0,
        image: v.image || '',
        isActive: v.isActive !== false,
      }))
    : [],
  gst: p.gst ?? 0,
  taxation: {
    gstApplicable: p.taxation?.gstApplicable !== false,
    hsnCode: p.taxation?.hsnCode || '',
    gstMode: p.taxation?.gstMode === 'FLAT' ? 'FLAT' : 'PERCENTAGE',
    flatTaxAmount: p.taxation?.flatTaxAmount ?? 0,
    priceIncludesGst: Boolean(p.taxation?.priceIncludesGst),
    taxType: p.taxation?.taxType === 'IGST' ? 'IGST' : 'CGST_SGST',
    cessPercentage: p.taxation?.cessPercentage ?? 0,
  },
  returnPolicy: {
    isReturnable: p.returnPolicy?.isReturnable !== false,
    returnWindowDays: p.returnPolicy?.returnWindowDays ?? 7,
    policyNote: p.returnPolicy?.policyNote || '',
  },
  warehouseLocation: {
    zone: p.warehouseLocation?.zone || '',
    rack: p.warehouseLocation?.rack || '',
    shelf: p.warehouseLocation?.shelf || '',
    bin: p.warehouseLocation?.bin || '',
    binCode: p.warehouseLocation?.binCode || '',
  },
});

const inputCls =
  'w-full h-10 px-3 rounded-xl bg-white border border-slate-200 text-[13px] font-medium text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-all disabled:bg-slate-50 disabled:text-slate-400';

const labelCls = 'block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1.5';

export default function AdminProductsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const initialParams = useMemo(() => new URLSearchParams(location.search), [location.search]);

  const [products, setProducts] = useState([]);
  const [meta, setMeta] = useState({ total: 0, page: 1, limit: 20, totalPages: 1 });
  const [stats, setStats] = useState({
    total: 0,
    active: 0,
    inactive: 0,
    outOfStock: 0,
    lowStock: 0,
    byBusinessType: { Retailer: 0, Manufacturer: 0, Wholesaler: 0, Distributor: 0 },
  });
  const [filterOptions, setFilterOptions] = useState({ categories: [], vendors: [] });

  const [businessType, setBusinessType] = useState(initialParams.get('businessType') || 'ALL');
  const [vendorId, setVendorId] = useState(initialParams.get('vendorId') || 'ALL');
  const [category, setCategory] = useState(initialParams.get('category') || 'ALL');
  const [status, setStatus] = useState(initialParams.get('status') || 'ALL');
  const [search, setSearch] = useState(initialParams.get('search') || '');
  const [debouncedSearch, setDebouncedSearch] = useState(initialParams.get('search') || '');
  const [page, setPage] = useState(1);

  const [isLoading, setIsLoading] = useState(true);
  const [togglingId, setTogglingId] = useState(null);

  // Detail / Edit drawer state
  const [selectedProduct, setSelectedProduct] = useState(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [form, setForm] = useState(null);
  const [originalExpiry, setOriginalExpiry] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const fetchProducts = useCallback(async () => {
    setIsLoading(true);
    try {
      const params = { page, limit: 20 };
      if (businessType && businessType !== 'ALL') params.businessType = businessType;
      if (vendorId && vendorId !== 'ALL') params.vendorId = vendorId;
      if (category && category !== 'ALL') params.category = category;
      if (status && status !== 'ALL') params.status = status;
      if (debouncedSearch.trim()) params.search = debouncedSearch.trim();

      const res = await AdminAPI.getProducts(params);
      setProducts(res.data || []);
      setMeta(res.meta || { total: 0, page: 1, limit: 20, totalPages: 1 });
      if (res.stats) setStats(res.stats);
      if (res.filters) setFilterOptions(res.filters);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load products');
    } finally {
      setIsLoading(false);
    }
  }, [page, businessType, vendorId, category, status, debouncedSearch]);

  useEffect(() => {
    fetchProducts();
  }, [fetchProducts]);

  const filteredVendorOptions = useMemo(() => {
    const list = filterOptions.vendors || [];
    if (businessType === 'ALL') return list;
    return list.filter((v) => v.businessType === businessType);
  }, [filterOptions.vendors, businessType]);

  const handleBusinessTypeChange = (type) => {
    setBusinessType(type);
    setVendorId('ALL');
    setPage(1);
  };

  const clearFilters = () => {
    setBusinessType('ALL');
    setVendorId('ALL');
    setCategory('ALL');
    setStatus('ALL');
    setSearch('');
    setDebouncedSearch('');
    setPage(1);
  };

  const handleToggleStatus = async (product) => {
    setTogglingId(product._id);
    try {
      const res = await AdminAPI.toggleProductStatus(product._id);
      const nextActive = res.data?.isActive ?? !product.isActive;
      setProducts((prev) =>
        prev.map((p) => (p._id === product._id ? { ...p, isActive: nextActive } : p))
      );
      if (selectedProduct?._id === product._id) {
        setSelectedProduct((prev) => (prev ? { ...prev, isActive: nextActive } : prev));
        setForm((prev) => (prev ? { ...prev, isActive: nextActive } : prev));
      }
      toast.success(`Product ${nextActive ? 'activated' : 'deactivated'}`);
      fetchProducts();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to update product status');
    } finally {
      setTogglingId(null);
    }
  };

  const openDetail = async (product) => {
    setSelectedProduct(product);
    setForm(buildFormFromProduct(product));
    setOriginalExpiry(toDateInput(product.expiryDate));
    setFormError('');
    setDrawerLoading(true);
    try {
      const res = await AdminAPI.getProductById(product._id);
      if (res.data) {
        setSelectedProduct(res.data);
        setForm(buildFormFromProduct(res.data));
        setOriginalExpiry(toDateInput(res.data.expiryDate));
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not load full product details');
    } finally {
      setDrawerLoading(false);
    }
  };

  const closeDetail = () => {
    if (saving) return;
    setSelectedProduct(null);
    setForm(null);
    setFormError('');
  };

  const updateField = (key, value) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const updateNested = (section, key, value) => {
    setForm((prev) => ({
      ...prev,
      [section]: { ...prev[section], [key]: value },
    }));
  };

  const updateVariant = (idx, key, value) => {
    setForm((prev) => ({
      ...prev,
      variants: prev.variants.map((v, i) => (i === idx ? { ...v, [key]: value } : v)),
    }));
  };

  const addVariant = () => {
    setForm((prev) => ({
      ...prev,
      variants: [
        ...prev.variants,
        { label: '', sku: '', barcode: '', unit: '', price: '', mrp: '', stock: 0, isActive: true },
      ],
    }));
  };

  const removeVariant = (idx) => {
    setForm((prev) => ({
      ...prev,
      variants: prev.variants.filter((_, i) => i !== idx),
    }));
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!selectedProduct || !form) return;
    setFormError('');

    if (!String(form.name).trim()) {
      setFormError('Product name is required.');
      return;
    }

    const todayStr = getLocalTodayStr();
    if (form.expiryDate && form.expiryDate !== originalExpiry && form.expiryDate < todayStr) {
      setFormError('Expiry date cannot be in the past.');
      return;
    }

    const hasVariants = form.variants.length > 0;
    if (!hasVariants) {
      const p = Number(form.price);
      const m = form.mrp === '' || form.mrp === null ? null : Number(form.mrp);
      if (!Number.isFinite(p) || p < 0) {
        setFormError('Enter a valid selling price.');
        return;
      }
      if (m !== null && Number.isFinite(m) && m > 0 && Math.round(m * 100) < Math.round(p * 100)) {
        setFormError(`MRP ₹${m} cannot be less than selling price ₹${p}.`);
        return;
      }
    }

    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        category: form.category.trim() || 'General',
        brand: form.brand.trim(),
        unit: form.unit.trim() || 'Pcs',
        productId: form.productId.trim(),
        sku: form.sku.trim(),
        barcode: form.barcode.trim(),
        batchNumber: form.batchNumber.trim(),
        expiryDate: form.expiryDate || '',
        description: form.description,
        wholesalePrice: form.wholesalePrice === '' ? null : Number(form.wholesalePrice),
        discountPrice: form.discountPrice === '' ? null : Number(form.discountPrice),
        cashbackPercentage: Number(form.cashbackPercentage) || 0,
        isActive: form.isActive,
        isHighlight: form.isHighlight,
        variants: form.variants.map((v) => ({
          ...(v._id ? { _id: v._id } : {}),
          label: String(v.label || '').trim(),
          sku: String(v.sku || '').trim(),
          barcode: String(v.barcode || '').trim(),
          unit: String(v.unit || '').trim(),
          price: v.price === '' ? '' : Number(v.price),
          mrp: v.mrp === '' || v.mrp === null ? '' : Number(v.mrp),
          stock: Number(v.stock) || 0,
          image: v.image || undefined,
          isActive: v.isActive !== false,
        })),
        gst: Number(form.gst) || 0,
        taxation: {
          gstApplicable: form.taxation.gstApplicable,
          hsnCode: String(form.taxation.hsnCode || '').trim().toUpperCase(),
          gstMode: form.taxation.gstMode,
          flatTaxAmount: Number(form.taxation.flatTaxAmount) || 0,
          priceIncludesGst: form.taxation.priceIncludesGst,
          taxType: form.taxation.taxType,
          cessPercentage: Number(form.taxation.cessPercentage) || 0,
        },
        returnPolicy: {
          isReturnable: form.returnPolicy.isReturnable,
          returnWindowDays: form.returnPolicy.isReturnable
            ? Number(form.returnPolicy.returnWindowDays) || 0
            : null,
          policyNote: String(form.returnPolicy.policyNote || '').trim(),
        },
        warehouseLocation: {
          zone: String(form.warehouseLocation.zone || '').trim(),
          rack: String(form.warehouseLocation.rack || '').trim(),
          shelf: String(form.warehouseLocation.shelf || '').trim(),
          bin: String(form.warehouseLocation.bin || '').trim(),
          binCode: String(form.warehouseLocation.binCode || '').trim().toUpperCase(),
        },
      };

      if (!hasVariants) {
        payload.price = Number(form.price);
        payload.mrp = form.mrp === '' || form.mrp === null ? null : Number(form.mrp);
        payload.stock = Number(form.stock) || 0;
      }

      const res = await AdminAPI.updateProduct(selectedProduct._id, payload);
      toast.success(res.message || 'Product updated');
      if (res.data) {
        setSelectedProduct(res.data);
        setForm(buildFormFromProduct(res.data));
        setOriginalExpiry(toDateInput(res.data.expiryDate));
        setProducts((prev) => prev.map((p) => (p._id === res.data._id ? res.data : p)));
      }
      fetchProducts();
    } catch (err) {
      const msg = err.response?.data?.message || 'Failed to update product';
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const hasActiveFilters =
    businessType !== 'ALL' ||
    vendorId !== 'ALL' ||
    category !== 'ALL' ||
    status !== 'ALL' ||
    Boolean(debouncedSearch.trim());

  const galleryImages = useMemo(() => {
    if (!selectedProduct) return [];
    const urls = [];
    if (selectedProduct.image) urls.push(selectedProduct.image);
    if (Array.isArray(selectedProduct.images)) {
      for (const u of selectedProduct.images) {
        if (u && !urls.includes(u)) urls.push(u);
      }
    }
    return urls;
  }, [selectedProduct]);

  const expiryMinDate = useMemo(() => {
    const today = getLocalTodayStr();
    if (originalExpiry && originalExpiry < today && form?.expiryDate === originalExpiry) {
      return originalExpiry;
    }
    return today;
  }, [originalExpiry, form?.expiryDate]);

  return (
    <div className="space-y-6 animate-reveal text-left">
      {/* Page Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-[24px] font-black tracking-tight text-on-surface">
            Products Catalog
          </h1>
          <p className="text-body-md text-on-surface-variant">
            View and edit products across all vendors — Retailers, Manufacturers, Wholesalers & Distributors
          </p>
        </div>
        <button
          type="button"
          onClick={fetchProducts}
          disabled={isLoading}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white border border-slate-200 text-[13px] font-bold text-slate-700 hover:bg-slate-50 transition-colors shadow-xs cursor-pointer disabled:opacity-60"
        >
          <span className={`material-symbols-outlined text-[18px] ${isLoading ? 'animate-spin' : ''}`}>
            refresh
          </span>
          Refresh
        </button>
      </div>

      {/* Stats Cards */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {[
          { label: 'Total Products', value: stats.total, icon: 'inventory_2', color: 'text-primary bg-primary/10' },
          { label: 'Active', value: stats.active, icon: 'check_circle', color: 'text-emerald-600 bg-emerald-50' },
          { label: 'Inactive', value: stats.inactive, icon: 'visibility_off', color: 'text-slate-600 bg-slate-100' },
          { label: 'Out of Stock', value: stats.outOfStock, icon: 'production_quantity_limits', color: 'text-rose-600 bg-rose-50' },
          { label: 'Low Stock (≤10)', value: stats.lowStock, icon: 'warning', color: 'text-amber-600 bg-amber-50' },
        ].map((card) => (
          <div
            key={card.label}
            className="bg-white rounded-2xl border border-slate-200/80 p-4 flex items-center gap-3 shadow-xs"
          >
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${card.color}`}>
              <span className="material-symbols-outlined text-[20px]">{card.icon}</span>
            </div>
            <div className="min-w-0">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400 truncate">
                {card.label}
              </p>
              <p className="text-[20px] font-black text-slate-800 leading-tight">{card.value}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Business Type Tabs */}
      <div className="flex flex-wrap items-center gap-2">
        {BUSINESS_TABS.map((tab) => {
          const count =
            tab.key === 'ALL'
              ? stats.total
              : stats.byBusinessType?.[tab.key] ?? 0;
          const active = businessType === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => handleBusinessTypeChange(tab.key)}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-[13px] font-bold transition-all border cursor-pointer ${
                active
                  ? 'bg-primary text-white border-primary shadow-sm'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`px-1.5 py-0.5 rounded-full text-[11px] font-black leading-none ${
                  active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Filters */}
      <div className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-xs">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-4 relative">
            <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-[18px]">
              search
            </span>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search product, SKU, barcode, brand, vendor, phone..."
              className={`${inputCls} pl-9`}
            />
          </div>
          <div className="md:col-span-3">
            <select
              value={vendorId}
              onChange={(e) => {
                setVendorId(e.target.value);
                setPage(1);
              }}
              className={inputCls}
            >
              <option value="ALL">All Vendors ({filteredVendorOptions.length})</option>
              {filteredVendorOptions.map((v) => (
                <option key={v._id} value={v._id}>
                  {v.storeName} ({v.businessType}){v.zeebacId ? ` • ${v.zeebacId}` : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="md:col-span-2">
            <select
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                setPage(1);
              }}
              className={inputCls}
            >
              <option value="ALL">All Categories</option>
              {(filterOptions.categories || []).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
          <div className="md:col-span-2">
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPage(1);
              }}
              className={inputCls}
            >
              <option value="ALL">All Statuses</option>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
              <option value="out_of_stock">Out of Stock</option>
              <option value="low_stock">Low Stock (≤10)</option>
            </select>
          </div>
          <div className="md:col-span-1 flex items-center justify-end">
            <button
              type="button"
              onClick={clearFilters}
              disabled={!hasActiveFilters}
              className="h-10 px-3 rounded-xl border border-slate-200 text-[12px] font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-40 cursor-pointer w-full"
              title="Clear filters"
            >
              Reset
            </button>
          </div>
        </div>
      </div>

      {/* Table */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50/80 border-b border-slate-200 text-[11px] font-black uppercase tracking-wider text-slate-500">
                <th className="py-3.5 px-4">Product</th>
                <th className="py-3.5 px-4">Vendor</th>
                <th className="py-3.5 px-4">Category</th>
                <th className="py-3.5 px-4">Pricing</th>
                <th className="py-3.5 px-4">Stock</th>
                <th className="py-3.5 px-4">Status</th>
                <th className="py-3.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {isLoading ? (
                <tr>
                  <td colSpan={7} className="py-16 text-center text-slate-400">
                    <span className="material-symbols-outlined animate-spin text-[28px] text-primary">
                      progress_activity
                    </span>
                    <p className="text-[13px] font-semibold mt-2">Loading products...</p>
                  </td>
                </tr>
              ) : products.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-16 text-center text-slate-400">
                    <span className="material-symbols-outlined text-[40px] text-slate-300">
                      inventory_2
                    </span>
                    <p className="text-[14px] font-bold text-slate-600 mt-2">No products found</p>
                    <p className="text-[12px] text-slate-400 mt-0.5">
                      {hasActiveFilters
                        ? 'Try adjusting or clearing your filters.'
                        : 'No vendor has added any products yet.'}
                    </p>
                  </td>
                </tr>
              ) : (
                products.map((p) => {
                  const vendor = p.vendor || (typeof p.vendorId === 'object' ? p.vendorId : null);
                  const bType = vendor?.normalizedBusinessType || vendor?.businessType || 'Retailer';
                  const thumb = p.image || (Array.isArray(p.images) ? p.images[0] : '');
                  const variantCount = Array.isArray(p.variants) ? p.variants.length : 0;
                  const stockNum = Number(p.stock) || 0;
                  const cashback = Number(p.cashbackPercentage ?? p.branding?.cashbackPercentage ?? 0);
                  const isSuspendedVendor = vendor?.status === 'Suspended';

                  return (
                    <tr key={p._id} className="hover:bg-slate-50/70 transition-colors">
                      <td className="py-3.5 px-4">
                        <div className="flex items-center gap-3 min-w-[220px]">
                          <div className="w-12 h-12 rounded-xl bg-slate-100 border border-slate-200 overflow-hidden shrink-0 flex items-center justify-center">
                            {thumb ? (
                              <img
                                src={getMediaUrl(thumb)}
                                alt={p.name}
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <span className="material-symbols-outlined text-slate-300 text-[22px]">
                                image
                              </span>
                            )}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <p className="text-[13px] font-bold text-slate-800 truncate max-w-[220px]">
                                {p.name}
                              </p>
                              {p.isHighlight && (
                                <span
                                  className="material-symbols-outlined text-amber-500 text-[15px] shrink-0"
                                  title="Highlighted"
                                  style={{ fontVariationSettings: "'FILL' 1" }}
                                >
                                  star
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] text-slate-400 truncate max-w-[240px]">
                              {[
                                p.sku ? `SKU: ${p.sku}` : null,
                                p.productId ? `ID: ${p.productId}` : null,
                                p.barcode ? `BC: ${p.barcode}` : null,
                              ]
                                .filter(Boolean)
                                .join(' · ') || 'No SKU / ID'}
                            </p>
                          </div>
                        </div>
                      </td>

                      <td className="py-3.5 px-4">
                        {vendor ? (
                          <div className="space-y-1 min-w-[160px]">
                            <button
                              type="button"
                              onClick={() => navigate(`/admin/vendors/${vendor._id}`)}
                              className="text-[13px] font-bold text-primary hover:underline text-left cursor-pointer block truncate max-w-[200px]"
                            >
                              {vendor.storeName || vendor.ownerName || 'Unnamed Vendor'}
                            </button>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                                  BUSINESS_BADGE[bType] || BUSINESS_BADGE.Retailer
                                }`}
                              >
                                {bType}
                              </span>
                              {vendor.zeebacId && (
                                <span className="text-[10px] font-semibold text-slate-400">
                                  {vendor.zeebacId}
                                </span>
                              )}
                              {isSuspendedVendor && (
                                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200">
                                  Suspended
                                </span>
                              )}
                            </div>
                          </div>
                        ) : (
                          <span className="text-[12px] text-slate-400 italic">Unknown Vendor</span>
                        )}
                      </td>

                      <td className="py-3.5 px-4">
                        <p className="text-[13px] font-semibold text-slate-700">{p.category || 'General'}</p>
                        {p.brand && <p className="text-[11px] text-slate-400">{p.brand}</p>}
                      </td>

                      <td className="py-3.5 px-4">
                        <div className="space-y-0.5 whitespace-nowrap">
                          <div className="flex items-baseline gap-1.5">
                            <span className="text-[13px] font-black text-slate-800">
                              {formatCurrency(p.price)}
                            </span>
                            {Number(p.mrp) > Number(p.price) && (
                              <span className="text-[11px] text-slate-400 line-through">
                                {formatCurrency(p.mrp)}
                              </span>
                            )}
                          </div>
                          {p.wholesalePrice > 0 && (
                            <p className="text-[11px] text-blue-600 font-semibold">
                              B2B: {formatCurrency(p.wholesalePrice)}
                            </p>
                          )}
                          {cashback > 0 && (
                            <p className="text-[11px] text-purple-600 font-semibold">
                              Cashback: {cashback}%
                            </p>
                          )}
                        </div>
                      </td>

                      <td className="py-3.5 px-4">
                        <div className="space-y-1 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold ${
                              stockNum <= 0
                                ? 'bg-rose-50 text-rose-700'
                                : stockNum <= 10
                                ? 'bg-amber-50 text-amber-700'
                                : 'bg-emerald-50 text-emerald-700'
                            }`}
                          >
                            {stockNum <= 0 ? 'Out of stock' : `${stockNum} ${p.unit || 'pcs'}`}
                          </span>
                          {variantCount > 0 && (
                            <p className="text-[11px] text-slate-500 font-medium">
                              {variantCount} variant{variantCount === 1 ? '' : 's'}
                            </p>
                          )}
                        </div>
                      </td>

                      <td className="py-3.5 px-4">
                        <button
                          type="button"
                          disabled={togglingId === p._id}
                          onClick={() => handleToggleStatus(p)}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold border transition-colors cursor-pointer disabled:opacity-50 ${
                            p.isActive !== false
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                              : 'bg-slate-100 text-slate-600 border-slate-200 hover:bg-slate-200'
                          }`}
                          title="Click to toggle active status"
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              p.isActive !== false ? 'bg-emerald-500' : 'bg-slate-400'
                            }`}
                          />
                          {p.isActive !== false ? 'Active' : 'Inactive'}
                        </button>
                      </td>

                      <td className="py-3.5 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => openDetail(p)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-primary/10 text-primary hover:bg-primary hover:text-white text-[12px] font-bold transition-colors cursor-pointer"
                        >
                          <span className="material-symbols-outlined text-[16px]">edit</span>
                          View / Edit
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="px-4 py-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50/40">
          <p className="text-[12px] text-slate-500 font-medium">
            Showing <span className="font-bold text-slate-700">{products.length}</span> of{' '}
            <span className="font-bold text-slate-700">{meta.total}</span> products
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1 || isLoading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-[12px] font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              Prev
            </button>
            <span className="text-[12px] font-bold text-slate-600 px-2">
              Page {meta.page} of {meta.totalPages}
            </span>
            <button
              type="button"
              disabled={page >= meta.totalPages || isLoading}
              onClick={() => setPage((p) => Math.min(meta.totalPages, p + 1))}
              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-[12px] font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              Next
            </button>
          </div>
        </div>
      </div>

      {/* Full Detail & Edit Drawer */}
      {selectedProduct &&
        form &&
        createPortal(
          <div
            className="fixed inset-0 z-[9990] flex justify-end bg-black/40 backdrop-blur-[2px]"
            onClick={closeDetail}
          >
            <div
              className="w-full max-w-3xl h-full bg-white shadow-2xl flex flex-col overflow-hidden text-left"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Drawer Header */}
              <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 bg-white shrink-0">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-[18px] font-black text-slate-800 truncate">
                      {selectedProduct.name}
                    </h2>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                        form.isActive
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}
                    >
                      {form.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                  <p className="text-[12px] text-slate-400 truncate">
                    Product Mongo ID: {selectedProduct._id}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeDetail}
                  className="w-9 h-9 rounded-xl border border-slate-200 flex items-center justify-center text-slate-500 hover:bg-slate-100 cursor-pointer shrink-0"
                >
                  <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
              </div>

              {/* Drawer Body */}
              <form id="admin-product-edit-form" onSubmit={handleSave} className="flex-1 overflow-y-auto p-6 space-y-6">
                {drawerLoading && (
                  <div className="flex items-center gap-2 text-[12px] font-semibold text-primary bg-primary/5 px-3 py-2 rounded-xl">
                    <span className="material-symbols-outlined text-[16px] animate-spin">progress_activity</span>
                    Refreshing latest product details...
                  </div>
                )}

                {formError && (
                  <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-[13px] font-semibold flex items-start gap-2">
                    <span className="material-symbols-outlined text-[18px] shrink-0">error</span>
                    <span>{formError}</span>
                  </div>
                )}

                {/* Vendor Info Card */}
                {(() => {
                  const vendor =
                    selectedProduct.vendor ||
                    (typeof selectedProduct.vendorId === 'object' ? selectedProduct.vendorId : null);
                  if (!vendor) return null;
                  const bType = vendor.normalizedBusinessType || vendor.businessType || 'Retailer';
                  return (
                    <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[14px] font-black text-slate-800">
                            {vendor.storeName || vendor.ownerName || 'Unnamed Vendor'}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                              BUSINESS_BADGE[bType] || BUSINESS_BADGE.Retailer
                            }`}
                          >
                            {bType}
                          </span>
                          {vendor.status && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-white border border-slate-200 text-slate-600">
                              {vendor.status}
                            </span>
                          )}
                        </div>
                        <p className="text-[12px] text-slate-500">
                          {[vendor.ownerName, vendor.zeebacId, vendor.phone, vendor.email]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          closeDetail();
                          navigate(`/admin/vendors/${vendor._id}`);
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-slate-200 text-[12px] font-bold text-primary hover:bg-primary/5 cursor-pointer shrink-0"
                      >
                        <span className="material-symbols-outlined text-[16px]">storefront</span>
                        Open Vendor
                      </button>
                    </div>
                  );
                })()}

                {/* Images Gallery */}
                {galleryImages.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-[12px] font-black uppercase tracking-wider text-slate-500">
                      Product Images ({galleryImages.length})
                    </h3>
                    <div className="flex flex-wrap gap-3">
                      {galleryImages.map((img, i) => (
                        <a
                          key={`${img}-${i}`}
                          href={getMediaUrl(img)}
                          target="_blank"
                          rel="noreferrer"
                          className="w-24 h-24 rounded-xl border border-slate-200 overflow-hidden bg-slate-50 block hover:border-primary transition-colors"
                        >
                          <img
                            src={getMediaUrl(img)}
                            alt={`Product ${i + 1}`}
                            className="w-full h-full object-cover"
                          />
                        </a>
                      ))}
                    </div>
                  </div>
                )}

                {/* Visibility Toggles */}
                <section className="rounded-2xl border border-slate-200 p-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-50 cursor-pointer">
                    <div>
                      <p className="text-[13px] font-bold text-slate-800">Active Listing</p>
                      <p className="text-[11px] text-slate-500">Visible in catalog when vendor is active</p>
                    </div>
                    <input
                      type="checkbox"
                      checked={form.isActive}
                      onChange={(e) => updateField('isActive', e.target.checked)}
                      className="w-4 h-4 accent-primary"
                    />
                  </label>
                  <label className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-50 cursor-pointer">
                    <div>
                      <p className="text-[13px] font-bold text-slate-800">Highlighted Product</p>
                      <p className="text-[11px] text-slate-500">Feature on vendor storefront</p>
                    </div>
                    <input
                      type="checkbox"
                      checked={form.isHighlight}
                      onChange={(e) => updateField('isHighlight', e.target.checked)}
                      className="w-4 h-4 accent-amber-500"
                    />
                  </label>
                </section>

                {/* Basic Details */}
                <section className="rounded-2xl border border-slate-200 p-4 space-y-4">
                  <h3 className="text-[13px] font-black uppercase tracking-wider text-slate-700">
                    Basic Information
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="sm:col-span-2">
                      <label className={labelCls}>Product Name *</label>
                      <input
                        type="text"
                        value={form.name}
                        onChange={(e) => updateField('name', e.target.value)}
                        className={inputCls}
                        required
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Category</label>
                      <input
                        type="text"
                        list="admin-product-categories"
                        value={form.category}
                        onChange={(e) => updateField('category', e.target.value)}
                        className={inputCls}
                      />
                      <datalist id="admin-product-categories">
                        {(filterOptions.categories || []).map((c) => (
                          <option key={c} value={c} />
                        ))}
                      </datalist>
                    </div>
                    <div>
                      <label className={labelCls}>Brand</label>
                      <input
                        type="text"
                        value={form.brand}
                        onChange={(e) => updateField('brand', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Unit</label>
                      <input
                        type="text"
                        value={form.unit}
                        onChange={(e) => updateField('unit', e.target.value)}
                        placeholder="Pcs, kg, box..."
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Product ID</label>
                      <input
                        type="text"
                        value={form.productId}
                        onChange={(e) => updateField('productId', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>SKU</label>
                      <input
                        type="text"
                        value={form.sku}
                        onChange={(e) => updateField('sku', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Barcode</label>
                      <input
                        type="text"
                        value={form.barcode}
                        onChange={(e) => updateField('barcode', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Batch Number</label>
                      <input
                        type="text"
                        value={form.batchNumber}
                        onChange={(e) => updateField('batchNumber', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Expiry Date</label>
                      <input
                        type="date"
                        min={expiryMinDate}
                        value={form.expiryDate}
                        onChange={(e) => updateField('expiryDate', e.target.value)}
                        className={inputCls}
                      />
                      {originalExpiry && originalExpiry < getLocalTodayStr() && form.expiryDate === originalExpiry && (
                        <p className="text-[11px] text-amber-600 mt-1 font-medium">
                          Existing expiry is in the past. If you change it, pick today or a future date.
                        </p>
                      )}
                    </div>
                    <div className="sm:col-span-2">
                      <label className={labelCls}>Description</label>
                      <textarea
                        rows={3}
                        value={form.description}
                        onChange={(e) => updateField('description', e.target.value)}
                        className="w-full p-3 rounded-xl bg-white border border-slate-200 text-[13px] font-medium text-slate-800 focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
                      />
                    </div>
                  </div>
                </section>

                {/* Pricing & Cashback */}
                <section className="rounded-2xl border border-slate-200 p-4 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[13px] font-black uppercase tracking-wider text-slate-700">
                      Pricing, Stock & Cashback
                    </h3>
                    {form.variants.length > 0 && (
                      <span className="text-[11px] font-semibold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-full">
                        Price, MRP & Stock synced from variants
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                    <div>
                      <label className={labelCls}>Selling Price (₹)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        disabled={form.variants.length > 0}
                        value={form.price}
                        onChange={(e) => updateField('price', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>MRP (₹)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        disabled={form.variants.length > 0}
                        value={form.mrp}
                        onChange={(e) => updateField('mrp', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Stock</label>
                      <input
                        type="number"
                        step="1"
                        min="0"
                        disabled={form.variants.length > 0}
                        value={form.stock}
                        onChange={(e) => updateField('stock', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Wholesale / B2B Price (₹)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={form.wholesalePrice}
                        onChange={(e) => updateField('wholesalePrice', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Discount Price (₹)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={form.discountPrice}
                        onChange={(e) => updateField('discountPrice', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Cashback (%)</label>
                      <input
                        type="number"
                        step="0.1"
                        min="0"
                        max="100"
                        value={form.cashbackPercentage}
                        onChange={(e) => updateField('cashbackPercentage', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                  </div>
                </section>

                {/* Variants */}
                <section className="rounded-2xl border border-slate-200 p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-[13px] font-black uppercase tracking-wider text-slate-700">
                        Variants / Options ({form.variants.length})
                      </h3>
                      <p className="text-[11px] text-slate-500">
                        Toggle Active / Hidden to control whether shoppers can see and select each option.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={addVariant}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-primary text-white text-[12px] font-bold hover:opacity-90 cursor-pointer shrink-0"
                    >
                      <span className="material-symbols-outlined text-[16px]">add</span>
                      Add option
                    </button>
                  </div>

                  {form.variants.length === 0 ? (
                    <p className="text-[12px] text-slate-400 italic py-2">
                      No variants configured — this product is sold as a single item.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {form.variants.map((v, idx) => (
                        <div key={v._id || `new-${idx}`} className="rounded-xl border border-slate-200 p-3 bg-slate-50/50 space-y-3">
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              placeholder="Option name, e.g. 500 g or Red / XL"
                              value={v.label}
                              onChange={(e) => updateVariant(idx, 'label', e.target.value)}
                              className={inputCls}
                            />
                            <button
                              type="button"
                              onClick={() => updateVariant(idx, 'isActive', v.isActive === false)}
                              title={
                                v.isActive !== false
                                  ? 'Active — visible to customers. Click to hide.'
                                  : 'Hidden — customers cannot see this option. Click to activate.'
                              }
                              className={`h-10 px-3 rounded-xl text-[11px] font-black uppercase tracking-wider border shrink-0 cursor-pointer transition-colors ${
                                v.isActive !== false
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                  : 'bg-slate-200 text-slate-600 border-slate-300'
                              }`}
                            >
                              {v.isActive !== false ? 'Active' : 'Hidden'}
                            </button>
                            <button
                              type="button"
                              onClick={() => removeVariant(idx)}
                              className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 hover:bg-rose-100 flex items-center justify-center shrink-0 cursor-pointer"
                              title="Remove option"
                            >
                              <span className="material-symbols-outlined text-[18px]">delete</span>
                            </button>
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                            <div>
                              <label className={labelCls}>Price (₹)</label>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={v.price}
                                onChange={(e) => updateVariant(idx, 'price', e.target.value)}
                                className={inputCls}
                              />
                            </div>
                            <div>
                              <label className={labelCls}>MRP (₹)</label>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={v.mrp}
                                onChange={(e) => updateVariant(idx, 'mrp', e.target.value)}
                                className={inputCls}
                              />
                            </div>
                            <div>
                              <label className={labelCls}>Stock</label>
                              <input
                                type="number"
                                step="1"
                                min="0"
                                value={v.stock}
                                onChange={(e) => updateVariant(idx, 'stock', e.target.value)}
                                className={inputCls}
                              />
                            </div>
                            <div>
                              <label className={labelCls}>SKU</label>
                              <input
                                type="text"
                                value={v.sku}
                                onChange={(e) => updateVariant(idx, 'sku', e.target.value)}
                                className={inputCls}
                              />
                            </div>
                            <div>
                              <label className={labelCls}>Unit</label>
                              <input
                                type="text"
                                value={v.unit}
                                onChange={(e) => updateVariant(idx, 'unit', e.target.value)}
                                className={inputCls}
                              />
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Taxation / GST */}
                <section className="rounded-2xl border border-slate-200 p-4 space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[13px] font-black uppercase tracking-wider text-slate-700">
                      Taxation / GST
                    </h3>
                    <label className="inline-flex items-center gap-2 text-[12px] font-bold text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.taxation.gstApplicable}
                        onChange={(e) => updateNested('taxation', 'gstApplicable', e.target.checked)}
                        className="w-4 h-4 accent-primary"
                      />
                      GST Applicable
                    </label>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                    <div>
                      <label className={labelCls}>HSN Code</label>
                      <input
                        type="text"
                        value={form.taxation.hsnCode}
                        onChange={(e) => updateNested('taxation', 'hsnCode', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>GST Mode</label>
                      <select
                        value={form.taxation.gstMode}
                        onChange={(e) => updateNested('taxation', 'gstMode', e.target.value)}
                        className={inputCls}
                      >
                        <option value="PERCENTAGE">Percentage (%)</option>
                        <option value="FLAT">Flat Amount (₹)</option>
                      </select>
                    </div>
                    {form.taxation.gstMode === 'FLAT' ? (
                      <div>
                        <label className={labelCls}>Flat Tax (₹)</label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={form.taxation.flatTaxAmount}
                          onChange={(e) => updateNested('taxation', 'flatTaxAmount', e.target.value)}
                          className={inputCls}
                        />
                      </div>
                    ) : (
                      <div>
                        <label className={labelCls}>GST Rate (%)</label>
                        <input
                          type="number"
                          step="0.1"
                          min="0"
                          value={form.gst}
                          onChange={(e) => updateField('gst', e.target.value)}
                          className={inputCls}
                        />
                      </div>
                    )}
                    <div>
                      <label className={labelCls}>Tax Type</label>
                      <select
                        value={form.taxation.taxType}
                        onChange={(e) => updateNested('taxation', 'taxType', e.target.value)}
                        className={inputCls}
                      >
                        <option value="CGST_SGST">CGST + SGST</option>
                        <option value="IGST">IGST</option>
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}>Cess (%)</label>
                      <input
                        type="number"
                        step="0.1"
                        min="0"
                        value={form.taxation.cessPercentage}
                        onChange={(e) => updateNested('taxation', 'cessPercentage', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div className="flex items-end pb-2">
                      <label className="inline-flex items-center gap-2 text-[12px] font-bold text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={form.taxation.priceIncludesGst}
                          onChange={(e) => updateNested('taxation', 'priceIncludesGst', e.target.checked)}
                          className="w-4 h-4 accent-primary"
                        />
                        Price includes GST
                      </label>
                    </div>
                  </div>
                </section>

                {/* Return Policy */}
                <section className="rounded-2xl border border-slate-200 p-4 space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[13px] font-black uppercase tracking-wider text-slate-700">
                      Return Policy
                    </h3>
                    <label className="inline-flex items-center gap-2 text-[12px] font-bold text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.returnPolicy.isReturnable}
                        onChange={(e) => updateNested('returnPolicy', 'isReturnable', e.target.checked)}
                        className="w-4 h-4 accent-primary"
                      />
                      Returnable
                    </label>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className={labelCls}>Return Window (Days)</label>
                      <input
                        type="number"
                        min="0"
                        max="90"
                        disabled={!form.returnPolicy.isReturnable}
                        value={form.returnPolicy.returnWindowDays}
                        onChange={(e) => updateNested('returnPolicy', 'returnWindowDays', e.target.value)}
                        className={inputCls}
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className={labelCls}>Policy Note</label>
                      <input
                        type="text"
                        maxLength={300}
                        value={form.returnPolicy.policyNote}
                        onChange={(e) => updateNested('returnPolicy', 'policyNote', e.target.value)}
                        placeholder="Optional return condition note"
                        className={inputCls}
                      />
                    </div>
                  </div>
                </section>

                {/* Warehouse Location */}
                <section className="rounded-2xl border border-slate-200 p-4 space-y-4">
                  <h3 className="text-[13px] font-black uppercase tracking-wider text-slate-700">
                    Warehouse Location
                  </h3>
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                    {['zone', 'rack', 'shelf', 'bin', 'binCode'].map((field) => (
                      <div key={field}>
                        <label className={labelCls}>
                          {field === 'binCode' ? 'Bin Code' : field}
                        </label>
                        <input
                          type="text"
                          value={form.warehouseLocation[field]}
                          onChange={(e) => updateNested('warehouseLocation', field, e.target.value)}
                          className={inputCls}
                        />
                      </div>
                    ))}
                  </div>
                </section>

                {/* Read-only Metadata */}
                <section className="rounded-2xl border border-slate-200 bg-slate-50/50 p-4 space-y-2 text-[12px] text-slate-600">
                  <h3 className="text-[12px] font-black uppercase tracking-wider text-slate-500">
                    Record Metadata
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <p>
                      <span className="font-bold text-slate-700">Created:</span>{' '}
                      {selectedProduct.createdAt
                        ? new Date(selectedProduct.createdAt).toLocaleString('en-IN')
                        : '—'}
                    </p>
                    <p>
                      <span className="font-bold text-slate-700">Updated:</span>{' '}
                      {selectedProduct.updatedAt
                        ? new Date(selectedProduct.updatedAt).toLocaleString('en-IN')
                        : '—'}
                    </p>
                    {selectedProduct.putawayStatus && (
                      <p>
                        <span className="font-bold text-slate-700">Putaway Status:</span>{' '}
                        {selectedProduct.putawayStatus}
                      </p>
                    )}
                    {selectedProduct.supplierDetails?.name && (
                      <p>
                        <span className="font-bold text-slate-700">Supplier:</span>{' '}
                        {selectedProduct.supplierDetails.name}
                      </p>
                    )}
                  </div>
                  {Array.isArray(selectedProduct.documents) && selectedProduct.documents.length > 0 && (
                    <div className="pt-2">
                      <p className="font-bold text-slate-700 mb-1">Documents:</p>
                      <div className="flex flex-wrap gap-2">
                        {selectedProduct.documents.map((doc, idx) => (
                          <a
                            key={idx}
                            href={getMediaUrl(typeof doc === 'string' ? doc : doc?.url)}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-primary font-semibold hover:bg-primary/5"
                          >
                            <span className="material-symbols-outlined text-[15px]">description</span>
                            {typeof doc === 'object' && doc?.name ? doc.name : `Document ${idx + 1}`}
                          </a>
                        ))}
                      </div>
                    </div>
                  )}
                </section>
              </form>

              {/* Drawer Footer */}
              <div className="px-6 py-4 border-t border-slate-200 bg-white flex items-center justify-end gap-3 shrink-0">
                <button
                  type="button"
                  onClick={closeDetail}
                  disabled={saving}
                  className="px-4 py-2.5 rounded-xl border border-slate-200 text-[13px] font-bold text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  form="admin-product-edit-form"
                  disabled={saving}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-white text-[13px] font-bold hover:opacity-90 shadow-sm cursor-pointer disabled:opacity-60"
                >
                  {saving && (
                    <span className="material-symbols-outlined text-[16px] animate-spin">
                      progress_activity
                    </span>
                  )}
                  {saving ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
