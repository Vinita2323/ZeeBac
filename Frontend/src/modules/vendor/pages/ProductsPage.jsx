import { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { VendorAPI, getMediaUrl } from '../../../services/api';
import { onSaleVariants, variantSummary } from '../../../utils/productVariants';
import useLanguageStore from '../../../store/useLanguageStore';
import useAuthStore from '../../../store/useAuthStore';
import { toast } from 'react-hot-toast';
import ProductBarcodeScannerModal from '../../../components/common/ProductBarcodeScannerModal';
import { getStoreTypeConfig } from '../../user/data/storeCategoryConfigs';
import { effectiveCashbackRate } from '../../../utils/cashbackRate';

export default function ProductsPage() {
  const navigate = useNavigate();
  const { t } = useLanguageStore();
  const currentVendor = useAuthStore((s) => s.currentUser) || {};

  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('All');

  // Custom Category State
  const storePreset = getStoreTypeConfig(currentVendor?.category);
  const defaultCategoryList = (storePreset?.categorySections?.[0]?.categories || []).map(c => c.name);
  const fallbackDefaults = defaultCategoryList.length > 0
    ? defaultCategoryList
    : ['Bestsellers', 'Featured', 'New Arrivals', 'Daily Essentials', 'Others'];

  const [storeCategories, setStoreCategories] = useState([]);
  // Grouped catalogue for the product-category picker, and this store's own
  // business category's sub-list, which is offered first as "Suggested".
  const [categoryGroups, setCategoryGroups] = useState([]);
  const [ownCategories, setOwnCategories] = useState([]);
  const [showAddCategoryModal, setShowAddCategoryModal] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [isAddingCategory, setIsAddingCategory] = useState(false);
  const [isCustomCategoryInput, setIsCustomCategoryInput] = useState(false);
  const [customCategoryInputText, setCustomCategoryInputText] = useState('');

  // Add / Edit Product Modal State (3-Step Wizard)
  const [showAddModal, setShowAddModal] = useState(false);
  const [addProductStep, setAddProductStep] = useState(1);
  const [editingProductId, setEditingProductId] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Barcode Scanner Modal
  const [showBarcodeScanner, setShowBarcodeScanner] = useState(false);

  // Snapshot of the product exactly as it was when the editor opened, so Cancel
  // can restore the old content instead of leaving edits behind. Held in a ref
  // because it must never trigger a re-render.
  const pristineFormRef = useRef(null);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);

  // Direct Image Upload State
  const [imageFile, setImageFile] = useState(null);
  const [imagePreview, setImagePreview] = useState('');
  const [showUrlInput, setShowUrlInput] = useState(false);
  const fileInputRef = useRef(null);

  const initialFormState = {
    productId: '',
    name: '',
    category: fallbackDefaults[0] || 'General',
    brand: '',
    barcode: '',
    batchNumber: '',
    expiryDate: '',
    mrp: '',
    wholesalePrice: '',
    price: '',
    discountPrice: '',
    stock: '',
    unit: 'Pcs',
    // Size / weight / colour options, each with its own price, MRP and stock.
    // Empty means the product is sold as a single SKU.
    variants: [],
    gst: 5,
    // ── Taxation (mirrors Product.taxation on the backend) ──
    gstApplicable: true,
    hsnCode: '',
    gstMode: 'PERCENTAGE',
    flatTaxAmount: '',
    priceIncludesGst: false,
    taxType: 'CGST_SGST',
    cessPercentage: 0,
    // ── Return policy (mirrors Product.returnPolicy on the backend) ──
    // Matches the Product model default. A seller who never reaches the Return
    // Policy toggle should still list something a customer can send back;
    // perishables are an explicit opt-out, not a silent one.
    isReturnable: true,
    returnWindowDays: 7,
    returnPolicyNote: '',
    cashbackPercentage: '', // empty = use the store rate
    description: '',
    image: null,
    images: [],
  };

  const [productForm, setProductForm] = useState(initialFormState);

  const updateProductForm = (key, value) => {
    setProductForm((prev) => ({ ...prev, [key]: value }));
  };

  // Only a GST-registered seller may charge GST. Mirrors GSTIN_REGEX in
  // backend/src/utils/orderPricing.util.js.
  const sellerGstRegistered = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(
    String(currentVendor?.gstNumber || '').trim().toUpperCase()
  );

  // Once there is an option row, price, MRP and stock come from the options.
  const hasVariantRows = productForm.variants.length > 0;
  const formSummary = variantSummary(productForm.variants);
  const basePrice = hasVariantRows ? (formSummary?.price || 0) : Number(productForm.price);

  // What one unit actually costs the customer, with the settings above applied.
  // Mirrors computeLineTax in backend/src/utils/orderPricing.util.js.
  const gstPreview = useMemo(() => {
    const price = basePrice;
    if (!sellerGstRegistered || !productForm.gstApplicable || !Number.isFinite(price) || price <= 0) return null;

    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const cess = Math.max(0, Number(productForm.cessPercentage) || 0);
    const inclusive = Boolean(productForm.priceIncludesGst);
    let taxable;
    let tax;
    let rateLabel;

    if (productForm.gstMode === 'FLAT') {
      const flat = Math.max(0, Number(productForm.flatTaxAmount) || 0);
      tax = inclusive ? r2(Math.min(flat, price)) : flat;
      taxable = inclusive ? r2(price - tax) : price;
      rateLabel = ` (₹${r2(flat)}/unit)`;
    } else {
      const rate = Math.max(0, Number(productForm.gst) || 0);
      const totalRate = rate + cess;
      taxable = inclusive && totalRate > 0 ? r2(price / (1 + totalRate / 100)) : price;
      tax = r2(taxable * (rate / 100));
      rateLabel = ` @ ${rate}%`;
    }

    const cessAmount = cess > 0 ? r2(taxable * (cess / 100)) : 0;
    return {
      taxable: r2(taxable).toFixed(2),
      tax: r2(tax).toFixed(2),
      cess: r2(cessAmount).toFixed(2),
      total: r2(inclusive ? price : price + tax + cessAmount).toFixed(2),
      rateLabel,
    };
  }, [
    sellerGstRegistered,
    basePrice,
    productForm.gst,
    productForm.gstApplicable,
    productForm.gstMode,
    productForm.flatTaxAmount,
    productForm.priceIncludesGst,
    productForm.cessPercentage,
  ]);

  // Fetch Products
  const loadProducts = async () => {
    try {
      setLoading(true);
      const res = await VendorAPI.getProducts();
      if (res.success) {
        setProducts(res.data || []);
      }
    } catch (err) {
      console.error('Failed to load products', err);
      toast.error('Failed to load products');
    } finally {
      setLoading(false);
    }
  };

  const loadCategories = async () => {
    try {
      const res = await VendorAPI.getCategories();
      if (res.success && res.data?.categories) {
        setStoreCategories(res.data.categories.filter(c => c !== 'All'));
        // The whole catalogue, grouped by parent category. Filing is not
        // limited to the one category this seller registered under — a
        // manufacturer produces across several and a general store stocks from
        // most of them — so the picker offers every one, grouped so a long
        // list stays navigable.
        setCategoryGroups(res.data.categoryGroups || []);
        setOwnCategories(res.data.ownCategories || []);
      }
    } catch (_) {
      setStoreCategories(fallbackDefaults);
    }
  };

  useEffect(() => {
    loadProducts();
    loadCategories();
  }, [currentVendor?.category]);

  // The server already returns one reconciled list: the admin's sub-categories
  // for this store's business category, plus anything this seller has added or
  // already filed products under. `fallbackDefaults` is deliberately NOT mixed
  // in here -- it comes from a separate frontend keyword map
  // (getStoreTypeConfig), and merging it meant the picker showed the union of
  // two different guesses at what an electronics shop sells, which is where
  // the duplicate and irrelevant options came from. It is only used if the
  // request fails outright.
  // Names the grouped catalogue does not already carry: this seller's own
  // additions and anything already filed on their products.
  const groupedNames = new Set(categoryGroups.flatMap((g) => g.items));
  const extraCategories = Array.from(
    new Set([...storeCategories, ...products.map((p) => p.category).filter(Boolean)])
  ).filter((c) => c && c !== 'All' && c !== 'Others' && !groupedNames.has(c));

  const allCategories = Array.from(new Set([
    'All',
    ...storeCategories,
    ...products.map(p => p.category).filter(Boolean)
  ]));

  const handleAddCategory = async (catName) => {
    const trimmed = String(catName || '').trim();
    if (!trimmed) return;
    try {
      setIsAddingCategory(true);
      await VendorAPI.addCategory(trimmed);
      setStoreCategories(prev => Array.from(new Set([...prev, trimmed])));
      setSelectedCategory(trimmed);
      updateProductForm('category', trimmed);
      toast.success(`Category "${trimmed}" added!`);
      setShowAddCategoryModal(false);
      setNewCategoryName('');
      return trimmed;
    } catch (err) {
      setStoreCategories(prev => Array.from(new Set([...prev, trimmed])));
      setSelectedCategory(trimmed);
      updateProductForm('category', trimmed);
      toast.success(`Category "${trimmed}" added!`);
      setShowAddCategoryModal(false);
      setNewCategoryName('');
      return trimmed;
    } finally {
      setIsAddingCategory(false);
    }
  };

  // Filter Products by Search & Category
  const filteredProducts = products.filter((p) => {
    const matchesSearch =
      !searchQuery.trim() ||
      p.name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      p.barcode?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      p.productId?.toLowerCase().includes(searchQuery.toLowerCase());

    const matchesCategory =
      selectedCategory === 'All' ||
      p.category?.toLowerCase() === selectedCategory.toLowerCase();

    return matchesSearch && matchesCategory;
  });

  // Open Edit Modal
  const handleEditProduct = (p) => {
    const existingPreview = p.image
      ? getMediaUrl(p.image)
      : (p.images && p.images[0] ? getMediaUrl(p.images[0]) : '');

    setEditingProductId(p._id);
    setImageFile(null);
    setImagePreview(existingPreview);
    setShowUrlInput(false);

    const pristine = {
      productId: p.productId || '',
      name: p.name || '',
      category: p.category || 'Snacks',
      brand: p.brand || '',
      barcode: p.barcode || '',
      batchNumber: p.batchNumber || '',
      expiryDate: p.expiryDate ? p.expiryDate.split('T')[0] : '',
      mrp: p.mrp || p.price || '',
      wholesalePrice: p.wholesalePrice || '',
      price: p.price || '',
      discountPrice: p.discountPrice || '',
      stock: p.stock ?? '',
      unit: p.unit || 'Pcs',
      variants: (p.variants || []).map((v) => ({
        _id: v._id,
        label: v.label || '',
        sku: v.sku || '',
        price: v.price ?? '',
        mrp: v.mrp ?? '',
        stock: v.stock ?? '',
        isActive: v.isActive !== false,
      })),
      gst: p.gst ?? 5,
      gstApplicable: p.taxation?.gstApplicable !== false,
      hsnCode: p.taxation?.hsnCode || '',
      gstMode: p.taxation?.gstMode === 'FLAT' ? 'FLAT' : 'PERCENTAGE',
      flatTaxAmount: p.taxation?.flatTaxAmount ?? '',
      priceIncludesGst: Boolean(p.taxation?.priceIncludesGst),
      taxType: p.taxation?.taxType === 'IGST' ? 'IGST' : 'CGST_SGST',
      cessPercentage: p.taxation?.cessPercentage ?? 0,
      isReturnable: p.returnPolicy?.isReturnable === true,
      returnWindowDays: p.returnPolicy?.returnWindowDays ?? 7,
      returnPolicyNote: p.returnPolicy?.policyNote || '',
      // Show empty when the product just follows the store rate.
      cashbackPercentage: Number(p.cashbackPercentage) > Number(currentVendor?.cashbackRate || 0) ? p.cashbackPercentage : '',
      description: p.description || '',
      image: p.image || null,
      images: p.images || [],
    };

    // Remember the original so Cancel / Revert can put it back verbatim.
    pristineFormRef.current = { form: pristine, imagePreview: existingPreview };

    setProductForm(pristine);
    setAddProductStep(1);
    setShowAddModal(true);
  };

  // Open the wizard for a brand-new product.
  const handleOpenAddProduct = () => {
    setEditingProductId(null);
    setProductForm(initialFormState);
    setImageFile(null);
    setImagePreview('');
    setShowUrlInput(false);
    setAddProductStep(1);
    pristineFormRef.current = { form: initialFormState, imagePreview: '' };
    setShowAddModal(true);
  };

  // Wipe every trace of the wizard. Without this, a cancelled edit leaked its
  // values into the next "Add Product" click.
  const resetProductModal = () => {
    setShowAddModal(false);
    setShowDiscardConfirm(false);
    setEditingProductId(null);
    setProductForm(initialFormState);
    setImageFile(null);
    setImagePreview('');
    setShowUrlInput(false);
    setAddProductStep(1);
    pristineFormRef.current = null;
  };

  // True when the user has actually touched something worth warning about.
  const isProductFormDirty = useMemo(() => {
    const pristine = pristineFormRef.current;
    if (!showAddModal || !pristine) return false;
    if (imageFile) return true;
    if (imagePreview !== pristine.imagePreview) return true;
    return Object.keys(pristine.form).some((key) => {
      const before = pristine.form[key];
      const after = productForm[key];
      if (Array.isArray(before) || Array.isArray(after)) {
        return JSON.stringify(before || []) !== JSON.stringify(after || []);
      }
      // Loose compare: '5' from an input and 5 from the API are not a change.
      return String(before ?? '') !== String(after ?? '');
    });
  }, [showAddModal, productForm, imageFile, imagePreview]);

  // Put the original values back without leaving the editor.
  const handleRevertProductChanges = () => {
    const pristine = pristineFormRef.current;
    if (!pristine) return;
    setProductForm(pristine.form);
    setImageFile(null);
    setImagePreview(pristine.imagePreview);
    setShowUrlInput(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
    toast.success('Changes reverted to the saved version');
  };

  // Cancel. Asks first if there is anything to lose; never calls the update API.
  const handleCancelProductEdit = () => {
    if (isProductFormDirty) {
      setShowDiscardConfirm(true);
      return;
    }
    resetProductModal();
  };

  // Image Selection & Upload Handlers
  const handleImageFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      toast.error('Please select an image file (JPG, PNG, WEBP)');
      return;
    }

    if (file.size > 10 * 1024 * 1024) {
      toast.error('Image size must be less than 10MB');
      return;
    }

    setImageFile(file);
    const previewUrl = URL.createObjectURL(file);
    setImagePreview(previewUrl);
    updateProductForm('image', '');
  };

  const handleRemoveImage = () => {
    setImageFile(null);
    setImagePreview('');
    updateProductForm('image', '');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleImageUrlChange = (url) => {
    updateProductForm('image', url);
    setImageFile(null);
    setImagePreview(url);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // Toggle In Stock / Out of Stock
  const handleToggleStock = async (product) => {
    // Only the seller knows how many arrived, or which option ran out, so both
    // open the stock step instead of guessing a number.
    const hasOptions = product.variants?.length > 0;
    if (hasOptions || !(product.stock > 0)) {
      handleEditProduct(product);
      setAddProductStep(2);
      toast(hasOptions ? 'Update the stock of each option' : 'Enter how many you have in stock');
      return;
    }
    try {
      const res = await VendorAPI.updateProduct(product._id, { stock: 0 });
      if (res.success) {
        setProducts((prev) =>
          prev.map((item) => (item._id === product._id ? { ...item, stock: 0 } : item))
        );
        toast.success('Product marked Out of Stock');
      }
    } catch {
      toast.error('Failed to update stock status');
    }
  };

  // Delete Product
  const handleDeleteProduct = async (id, name) => {
    if (!window.confirm(`Delete product "${name}"?`)) return;
    try {
      const res = await VendorAPI.deleteProduct(id);
      if (res.success) {
        setProducts((prev) => prev.filter((p) => p._id !== id));
        toast.success(`"${name}" deleted!`);
      }
    } catch {
      toast.error('Failed to delete product');
    }
  };

  // Live flag for the inline MRP error beside the field.
  const mrpBelowPrice = (() => {
    const price = Number(productForm.price);
    const mrp = Number(productForm.mrp);
    if (!Number.isFinite(price) || price <= 0) return false;
    if (productForm.mrp === '' || !Number.isFinite(mrp) || mrp <= 0) return false;
    return mrp < price;
  })();

  // Rows the seller actually filled in. A blank row they added and left alone
  // is not an error — it is simply not a variant.
  const filledVariants = (productForm.variants || []).filter(
    (v) => String(v.label || '').trim() || v.price !== '' || v.stock !== ''
  );

  /**
   * Everything that must be true before a product can be saved.
   * Returns an error string, or null when the pricing is sound.
   *
   * MRP is the printed maximum retail price — selling above it is not allowed,
   * so the form refuses it here rather than letting the server reject the save
   * after the seller has filled in three steps.
   */
  const validatePricing = () => {
    if (!hasVariantRows) {
      const price = Number(productForm.price);
      if (!productForm.price || !Number.isFinite(price) || price <= 0) {
        return 'Enter a valid selling price';
      }
      const mrp = productForm.mrp === '' ? null : Number(productForm.mrp);
      if (mrp !== null && Number.isFinite(mrp) && mrp > 0 && mrp < price) {
        return `MRP ₹${mrp} cannot be less than the selling price ₹${price}`;
      }
      if (productForm.stock === '' || !(Number(productForm.stock) >= 0)) {
        return 'Enter how many you have in stock (0 if none)';
      }
    } else if (filledVariants.length === 0) {
      return 'Fill in the option you added, or remove it';
    }

    const seen = new Set();
    for (const [i, v] of filledVariants.entries()) {
      const label = String(v.label || '').trim();
      if (!label) return `Variant ${i + 1} needs a name (for example "500 g" or "Red / XL")`;
      const key = label.toLowerCase();
      if (seen.has(key)) return `Two variants are both named "${label}". Give each a different name.`;
      seen.add(key);

      const vp = Number(v.price);
      if (!v.price || !Number.isFinite(vp) || vp <= 0) {
        return `Variant "${label}" needs a selling price greater than ₹0`;
      }
      const vm = v.mrp === '' ? null : Number(v.mrp);
      if (vm !== null && Number.isFinite(vm) && vm > 0 && vm < vp) {
        return `Variant "${label}": MRP ₹${vm} cannot be less than the selling price ₹${vp}`;
      }
    }
    return null;
  };

  const todayIsoLocal = useMemo(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }, []);

  // Submit Product (Create / Update)
  const handleSubmitProduct = async (e) => {
    if (e) e.preventDefault();
    if (!productForm.name.trim()) return toast.error('Product name is required');
    const pricingError = validatePricing();
    if (pricingError) return toast.error(pricingError);
    if (productForm.expiryDate) {
      const currentEditing = editingProductId ? products.find((p) => p._id === editingProductId) : null;
      const prevExp = currentEditing?.expiryDate ? String(currentEditing.expiryDate).split('T')[0] : '';
      if ((!editingProductId || productForm.expiryDate !== prevExp) && productForm.expiryDate < todayIsoLocal) {
        return toast.error('Expiry date cannot be in the past');
      }
    }

    // Normalised once, so the multipart and JSON branches cannot disagree about
    // what the seller entered.
    const variantsPayload = filledVariants.map((v) => ({
      ...(v._id ? { _id: v._id } : {}),
      label: String(v.label).trim(),
      sku: String(v.sku || '').trim(),
      price: Number(v.price),
      mrp: v.mrp === '' ? Number(v.price) : Number(v.mrp),
      stock: v.stock === '' ? 0 : Number(v.stock),
      isActive: v.isActive !== false,
    }));

    const price = basePrice;
    const mrp = hasVariantRows ? formSummary.mrp : (Number(productForm.mrp) || price);
    const stock = hasVariantRows ? formSummary.stock : Number(productForm.stock);

    setIsSubmitting(true);
    try {
      let res;
      if (imageFile) {
        // Send multipart form-data when a new direct photo is uploaded
        const formData = new FormData();
        formData.append('name', productForm.name.trim());
        formData.append('category', productForm.category || 'General');
        formData.append('brand', productForm.brand || '');
        formData.append('barcode', (productForm.barcode || '').trim());
        formData.append('price', price);
        formData.append('mrp', mrp);
        formData.append('wholesalePrice', productForm.wholesalePrice ? Number(productForm.wholesalePrice) : price);
        formData.append('discountPrice', productForm.discountPrice || '');
        formData.append('stock', stock);
        formData.append('unit', productForm.unit || 'Pcs');
        formData.append('gst', Number(productForm.gst ?? 5));
        formData.append('gstApplicable', productForm.gstApplicable ? 'true' : 'false');
        formData.append('hsnCode', (productForm.hsnCode || '').trim());
        formData.append('gstMode', productForm.gstMode || 'PERCENTAGE');
        formData.append('flatTaxAmount', Number(productForm.flatTaxAmount) || 0);
        formData.append('priceIncludesGst', productForm.priceIncludesGst ? 'true' : 'false');
        // Always sent, even when empty: [] is how the seller removes every
        // variant, and leaving the field out would mean "keep them".
        formData.append('variants', JSON.stringify(variantsPayload));
        formData.append('taxType', productForm.taxType || 'CGST_SGST');
        formData.append('cessPercentage', Number(productForm.cessPercentage) || 0);
        formData.append('isReturnable', productForm.isReturnable ? 'true' : 'false');
        formData.append('returnWindowDays', Number(productForm.returnWindowDays) || 0);
        formData.append('returnPolicyNote', (productForm.returnPolicyNote || '').trim());
        formData.append('cashbackPercentage', Number(productForm.cashbackPercentage || 0));
        formData.append('description', productForm.description || '');
        if (productForm.productId) formData.append('productId', productForm.productId);
        if (productForm.batchNumber) formData.append('batchNumber', productForm.batchNumber.trim());
        if (productForm.expiryDate) formData.append('expiryDate', productForm.expiryDate);

        formData.append('image', imageFile);

        if (editingProductId) {
          res = await VendorAPI.updateProduct(editingProductId, formData);
        } else {
          res = await VendorAPI.createProduct(formData);
        }
      } else {
        // Plain JSON object when existing image or URL is used
        const payload = {
          ...productForm,
          batchNumber: productForm.batchNumber ? productForm.batchNumber.trim() : undefined,
          expiryDate: productForm.expiryDate || undefined,
          price,
          mrp,
          stock,
          variants: variantsPayload,
          cashbackPercentage: Number(productForm.cashbackPercentage || 0),
        };

        if (editingProductId) {
          res = await VendorAPI.updateProduct(editingProductId, payload);
        } else {
          res = await VendorAPI.createProduct(payload);
        }
      }

      if (res.success) {
        toast.success(editingProductId ? 'Product updated successfully!' : 'Product added to catalog!');
        setShowAddModal(false);
        setEditingProductId(null);
        setProductForm(initialFormState);
        setImageFile(null);
        setImagePreview('');
        setShowUrlInput(false);
        setAddProductStep(1);
        loadProducts();
      } else {
        toast.error(res.message || 'Operation failed');
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to save product');
    } finally {
      setIsSubmitting(false);
    }
  };


  return (
    <div className="min-h-screen bg-[#f8f9fc] pb-24 text-left">
      {/* ── TOP HEADER (Matching Reference Screen 2) ── */}
      <header className="sticky top-0 z-30 bg-white px-4 pt-4 pb-3 border-b border-slate-100 shadow-xs">
        <div className="w-full space-y-3">
          <div className="flex items-center justify-between">
            <h1 className="font-display font-black text-[22px] text-slate-900 tracking-tight">
              Products
            </h1>
            <button
              onClick={handleOpenAddProduct}
              className="px-3.5 py-1.5 rounded-2xl bg-purple-700 hover:bg-purple-800 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm active:scale-95 transition-all cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]">add</span>
              <span>Add Product</span>
            </button>
          </div>

          {/* Search Box */}
          <div className="relative">
            <span className="material-symbols-outlined absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-[19px]">
              search
            </span>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search products..."
              className="w-full h-11 pl-10 pr-4 bg-slate-100/80 border border-slate-200/80 rounded-2xl text-[13.5px] font-medium text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-purple-600 focus:bg-white transition-all"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <span className="material-symbols-outlined text-[16px]">cancel</span>
              </button>
            )}
          </div>

          {/* Category Filter Pills (Horizontal Scroll) */}
          <div className="flex items-center gap-2 overflow-x-auto hide-scrollbar pt-1 pb-0.5">
            <button
              type="button"
              onClick={() => setShowAddCategoryModal(true)}
              className="px-3 py-1.5 rounded-full text-xs font-bold whitespace-nowrap transition-all cursor-pointer bg-purple-50 text-purple-700 border border-purple-200 hover:bg-purple-100 flex items-center gap-1 shrink-0"
              title="Add a new product category"
            >
              <span className="material-symbols-outlined text-[14px]">add</span>
              <span>Add Category</span>
            </button>
            {allCategories.map((cat) => {
              const isSelected = selectedCategory === cat;
              return (
                <button
                  key={cat}
                  onClick={() => setSelectedCategory(cat)}
                  className={`px-4 py-1.5 rounded-full text-xs font-bold whitespace-nowrap transition-all cursor-pointer shrink-0 ${
                    isSelected
                      ? 'bg-purple-700 text-white shadow-sm'
                      : 'bg-white hover:bg-slate-100 text-slate-600 border border-slate-200/80'
                  }`}
                >
                  {cat}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {/* ── PRODUCTS LIST CONTAINER ── */}
      <main className="w-full px-4 py-4 space-y-3">
        {loading ? (
          <div className="py-20 text-center">
            <div className="w-8 h-8 border-3 border-purple-600 border-t-transparent rounded-full animate-spin mx-auto mb-2" />
            <p className="text-xs text-slate-500 font-bold">Loading catalog...</p>
          </div>
        ) : filteredProducts.length === 0 ? (
          <div className="py-16 text-center bg-white rounded-3xl border border-slate-100 p-6 shadow-2xs space-y-3">
            <div className="w-16 h-16 rounded-full bg-purple-50 text-purple-700 flex items-center justify-center mx-auto">
              <span className="material-symbols-outlined text-[32px]">inventory_2</span>
            </div>
            <div>
              <h3 className="font-bold text-slate-800 text-[15px]">No products found</h3>
              <p className="text-slate-500 text-[12px] max-w-xs mx-auto mt-0.5">
                {searchQuery || selectedCategory !== 'All'
                  ? 'Try clearing the search or category filters.'
                  : 'Add products to your catalog to start selling and issuing cashback!'}
              </p>
            </div>
            <button
              onClick={handleOpenAddProduct}
              className="px-5 py-2.5 rounded-2xl bg-purple-700 hover:bg-purple-800 text-white font-bold text-xs shadow-md active:scale-95 transition-all cursor-pointer inline-flex items-center gap-1.5"
            >
              <span className="material-symbols-outlined text-[18px]">add</span>
              <span>Add Your First Product</span>
            </button>
          </div>
        ) : (
          <div className="space-y-2.5 md:space-y-0 md:grid md:grid-cols-2 2xl:grid-cols-3 md:gap-3 md:items-start">
            {filteredProducts.map((product) => {
              // On a product sold in options the real inventory is on the
              // variant rows, so the card totals those.
              const liveVariants = onSaleVariants(product);
              const hasVariants = liveVariants.length > 0;
              const stockCount = hasVariants
                ? liveVariants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0)
                : Number(product.stock) || 0;
              const isOutOfStock = stockCount <= 0;
              const variantPrices = liveVariants.map((v) => Number(v.price) || 0);
              const cashbackPercent = effectiveCashbackRate(product, currentVendor);

              return (
                <div
                  key={product._id}
                  className="bg-white rounded-2xl p-3 sm:p-3.5 border border-slate-100 shadow-2xs hover:border-purple-200 transition-all flex items-center gap-3.5 group"
                >
                  {/* Left: Product Image in rounded container */}
                  <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-xl bg-slate-50 border border-slate-100 flex items-center justify-center p-1.5 shrink-0 overflow-hidden">
                    {product.image ? (
                      <img
                        src={getMediaUrl(product.image)}
                        alt={product.name}
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <span className="material-symbols-outlined text-purple-700 text-[26px]">
                        shopping_basket
                      </span>
                    )}
                  </div>

                  {/* Middle: Details (Matching Reference Screen 2) */}
                  <div className="flex-1 min-w-0">
                    <h3 className="font-bold text-[14px] text-slate-900 truncate">
                      {product.name}
                    </h3>

                    {/* Price • Cashback % */}
                    <div className="flex items-center gap-2 mt-1">
                      <span className="font-black text-[14px] text-slate-900 font-mono">
                        {hasVariants
                          ? variantPrices.length > 1 &&
                            Math.min(...variantPrices) !== Math.max(...variantPrices)
                            ? `₹${Math.min(...variantPrices)} – ₹${Math.max(...variantPrices)}`
                            : `₹${variantPrices[0]}`
                          : `₹${product.price}`}
                      </span>
                      <span className="text-[12px] text-slate-400">•</span>
                      <span className="text-[12px] font-bold text-emerald-600">
                        {cashbackPercent}% Cashback
                      </span>
                    </div>

                    {/* Stock & Expiry Status Badges */}
                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                          isOutOfStock
                            ? 'bg-rose-50 text-rose-700 border border-rose-200'
                            : stockCount < 10
                            ? 'bg-amber-50 text-amber-700 border border-amber-200'
                            : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        }`}
                      >
                        {isOutOfStock
                          ? 'Out of Stock'
                          : `${stockCount} ${hasVariants ? 'total' : (product.unit || 'Pcs')} In Stock`}
                      </span>
                      {hasVariants && (
                        <span
                          className="text-[10px] font-bold text-purple-800 bg-purple-50 px-1.5 py-0.5 rounded border border-purple-200"
                          title={liveVariants.map((v) => `${v.label}: ₹${v.price} • ${v.stock} left`).join('\n')}
                        >
                          {liveVariants.length} option{liveVariants.length > 1 ? 's' : ''}
                        </span>
                      )}
                      {product.batchNumber && (
                        <span className="text-[10px] font-mono font-bold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200">
                          Batch: {product.batchNumber}
                        </span>
                      )}
                      {product.expiryDate && (
                        <span className="text-[10px] font-medium text-purple-700 bg-purple-50 px-1.5 py-0.5 rounded border border-purple-100">
                          Exp: {product.expiryDate.split('T')[0]}
                        </span>
                      )}
                      {product.barcode && (
                        <span className="text-[10px] text-slate-400 font-mono hidden sm:inline">
                          Code: {product.barcode}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Right Actions: Quick Edit & Delete */}
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={() => handleToggleStock(product)}
                      className={`w-8 h-8 rounded-xl flex items-center justify-center transition-colors cursor-pointer ${
                        isOutOfStock ? 'text-slate-300 hover:text-emerald-600' : 'text-emerald-600 hover:text-rose-600'
                      }`}
                      title={isOutOfStock ? 'Mark In Stock' : 'Mark Out of Stock'}
                    >
                      <span className="material-symbols-outlined text-[19px]">
                        {isOutOfStock ? 'toggle_off' : 'toggle_on'}
                      </span>
                    </button>

                    <button
                      onClick={() => handleEditProduct(product)}
                      className="w-8 h-8 rounded-xl hover:bg-purple-50 text-slate-500 hover:text-purple-700 flex items-center justify-center transition-colors cursor-pointer"
                      title="Edit Product"
                    >
                      <span className="material-symbols-outlined text-[18px]">edit</span>
                    </button>

                    <button
                      onClick={() => handleDeleteProduct(product._id, product.name)}
                      className="w-8 h-8 rounded-xl hover:bg-rose-50 text-slate-400 hover:text-rose-600 flex items-center justify-center transition-colors cursor-pointer"
                      title="Delete Product"
                    >
                      <span className="material-symbols-outlined text-[18px]">delete</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>

      {/* ── MODAL: ADD NEW CATEGORY ── */}
      {showAddCategoryModal && createPortal(
        <div className="fixed inset-0 z-[250] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 shadow-2xl border border-gray-100 space-y-4 animate-scale-up text-left max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-full bg-purple-50 text-purple-700 flex items-center justify-center">
                  <span className="material-symbols-outlined text-[18px]">category</span>
                </div>
                <h3 className="font-bold text-slate-900 text-[15px]">Add Store Category</h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowAddCategoryModal(false);
                  setNewCategoryName('');
                }}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            <p className="text-xs text-slate-500">
              Create a custom category for your shop products (e.g. Smartwatches, Audio, Winter Collection, Organic Cereals).
            </p>

            <div>
              <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                Category Name *
              </label>
              <input
                type="text"
                value={newCategoryName}
                onChange={(e) => setNewCategoryName(e.target.value)}
                placeholder="e.g. Smartwatches, Casual Shirts..."
                className="w-full h-11 px-3.5 bg-slate-50 border border-slate-200 rounded-xl text-[13.5px] font-bold text-slate-900 focus:outline-none focus:border-purple-600 focus:bg-white"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newCategoryName.trim()) {
                    handleAddCategory(newCategoryName);
                  }
                }}
              />
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setShowAddCategoryModal(false);
                  setNewCategoryName('');
                }}
                className="flex-1 py-2.5 rounded-xl border border-slate-200 text-slate-700 font-bold text-xs hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleAddCategory(newCategoryName)}
                disabled={!newCategoryName.trim() || isAddingCategory}
                className="flex-1 py-2.5 rounded-xl bg-purple-700 hover:bg-purple-800 text-white font-bold text-xs active:scale-95 disabled:opacity-50 cursor-pointer shadow-sm shadow-purple-200"
              >
                {isAddingCategory ? 'Adding...' : 'Add Category'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ── MODAL: 3-STEP ADD / EDIT PRODUCT WIZARD ── */}
      {showAddModal &&
        createPortal(
          <div className="fixed inset-0 z-[200] flex flex-col bg-slate-50 animate-reveal text-left overflow-hidden">
            {/* Modal Header */}
            <header className="sticky top-0 z-30 bg-white border-b border-slate-100 flex items-center px-4 h-16 shadow-xs justify-between">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (addProductStep > 1) {
                      setAddProductStep((s) => s - 1);
                    } else {
                      handleCancelProductEdit();
                    }
                  }}
                  className="w-10 h-10 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-700 active:scale-95 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-purple-700">
                    {addProductStep > 1 ? 'arrow_back' : 'close'}
                  </span>
                </button>
                <div>
                  <h3 className="font-display text-[16px] font-black text-slate-900 leading-tight">
                    {editingProductId ? 'Update Product' : 'Add New Product'}
                  </h3>
                  <p className="text-[11px] text-slate-500 font-medium">
                    Step {addProductStep} of 3 • {addProductStep === 1 ? 'Details' : addProductStep === 2 ? 'Price & Stock' : 'Photos & Review'}
                  </p>
                </div>
              </div>

              {/* Step Pills */}
              <div className="flex items-center gap-1.5">
                {[1, 2, 3].map((step) => (
                  <div
                    key={step}
                    className={`w-6 h-6 rounded-full flex items-center justify-center text-[10.5px] font-bold ${
                      addProductStep === step
                        ? 'bg-purple-700 text-white'
                        : addProductStep > step
                        ? 'bg-emerald-500 text-white'
                        : 'bg-slate-200 text-slate-600'
                    }`}
                  >
                    {addProductStep > step ? '✓' : step}
                  </div>
                ))}

                {/* Always reachable, at every step: leaves without saving. */}
                <button
                  type="button"
                  onClick={handleCancelProductEdit}
                  className="ml-1 px-2.5 py-1.5 rounded-xl text-[11.5px] font-bold text-slate-600 hover:bg-slate-100 active:scale-95 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </header>

            {/* Modal Body Form */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-6 max-w-xl mx-auto w-full">
              {/* STEP 1: Basic Details */}
              {addProductStep === 1 && (
                <div className="space-y-4">
                  <div>
                    <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                      Product Name *
                    </label>
                    <input
                      type="text"
                      value={productForm.name}
                      onChange={(e) => updateProductForm('name', e.target.value)}
                      placeholder="e.g. Lay's Classic Chips, Patanjali Atta 5kg..."
                      className="w-full h-11 px-3.5 bg-white border border-slate-200 rounded-xl text-[14px] font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                      autoFocus
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                        Category *
                      </label>
<div>
                        <select
                          value={isCustomCategoryInput ? '__custom__' : productForm.category}
                          onChange={(e) => {
                            if (e.target.value === '__custom__') {
                              setIsCustomCategoryInput(true);
                              setCustomCategoryInputText('');
                            } else {
                              setIsCustomCategoryInput(false);
                              updateProductForm('category', e.target.value);
                            }
                          }}
                          className="w-full h-11 px-3 bg-white border border-slate-200 rounded-xl text-[13px] font-bold text-slate-900 focus:outline-none focus:border-purple-600 cursor-pointer"
                        >
                          {categoryGroups.length > 0 ? (
                            <>
                              {ownCategories.length > 0 && (
                                <optgroup label="Suggested for your store">
                                  {ownCategories.map((c) => (
                                    <option key={`own-${c}`} value={c}>{c}</option>
                                  ))}
                                </optgroup>
                              )}
                              {categoryGroups.map((g) => (
                                <optgroup key={g.slug || g.category} label={g.category}>
                                  {g.items.map((c) => (
                                    <option key={`${g.slug}-${c}`} value={c}>{c}</option>
                                  ))}
                                </optgroup>
                              ))}
                              {extraCategories.length > 0 && (
                                <optgroup label="Your own categories">
                                  {extraCategories.map((c) => (
                                    <option key={`extra-${c}`} value={c}>{c}</option>
                                  ))}
                                </optgroup>
                              )}
                            </>
                          ) : (
                            allCategories.filter((c) => c !== 'All').map((c) => (
                              <option key={c} value={c}>{c}</option>
                            ))
                          )}
                          <option value="__custom__">+ Add New Category...</option>
                        </select>

                        {isCustomCategoryInput && (
                          <div className="mt-2 flex items-center gap-2">
                            <input
                              type="text"
                              value={customCategoryInputText}
                              onChange={(e) => setCustomCategoryInputText(e.target.value)}
                              placeholder="Type new category..."
                              className="flex-1 h-10 px-3 bg-slate-50 border border-purple-300 rounded-xl text-[13px] font-bold text-slate-900 focus:outline-none focus:border-purple-600 focus:bg-white"
                              autoFocus
                            />
                            <button
                              type="button"
                              onClick={() => {
                                if (customCategoryInputText.trim()) {
                                  const c = customCategoryInputText.trim();
                                  handleAddCategory(c);
                                  updateProductForm('category', c);
                                  setIsCustomCategoryInput(false);
                                }
                              }}
                              disabled={!customCategoryInputText.trim()}
                              className="h-10 px-3 bg-purple-700 text-white rounded-xl text-xs font-bold active:scale-95 disabled:opacity-50 cursor-pointer"
                            >
                              Add
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    <div>
                      <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                        Brand / Company
                      </label>
                      <input
                        type="text"
                        value={productForm.brand}
                        onChange={(e) => updateProductForm('brand', e.target.value)}
                        placeholder="e.g. Lay's, Amul, Nestle"
                        className="w-full h-11 px-3 bg-white border border-slate-200 rounded-xl text-[13px] font-medium text-slate-900 focus:outline-none focus:border-purple-600"
                      />
                    </div>
                  </div>

                  {/* Barcode with Camera Scan button */}
                  <div>
                    <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                      Barcode / EAN (Optional)
                    </label>
                    <div className="flex items-center gap-2">
                      <div className="relative flex-1">
                        <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-[18px]">
                          barcode
                        </span>
                        <input
                          type="text"
                          value={productForm.barcode}
                          onChange={(e) => updateProductForm('barcode', e.target.value)}
                          placeholder="8901008310247"
                          className="w-full h-11 pl-9 pr-3 bg-white border border-slate-200 rounded-xl text-[13px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowBarcodeScanner(true)}
                        className="h-11 px-3.5 bg-purple-50 text-purple-700 border border-purple-200 rounded-xl font-bold text-xs flex items-center gap-1 active:scale-95 cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[18px]">photo_camera</span>
                        <span>Scan</span>
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                      Description
                    </label>
                    <textarea
                      value={productForm.description}
                      onChange={(e) => updateProductForm('description', e.target.value)}
                      placeholder="Product details, weight, ingredients..."
                      className="w-full h-20 p-3 bg-white border border-slate-200 rounded-xl text-[13px] text-slate-900 focus:outline-none focus:border-purple-600 resize-none"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      if (!productForm.name.trim()) return toast.error('Product name is required');
                      setAddProductStep(2);
                    }}
                    className="w-full py-3.5 rounded-2xl bg-purple-700 hover:bg-purple-800 text-white font-bold text-[14px] shadow-sm active:scale-95 transition-all cursor-pointer mt-4"
                  >
                    Next: Pricing & Stock →
                  </button>
                </div>
              )}

              {/* STEP 2: Pricing & Stock */}
              {addProductStep === 2 && (
                <div className="space-y-4">
                  {/* Sold in options: each option carries its own price, MRP and
                      stock, so there is nothing separate to type here. */}
                  {hasVariantRows ? (
                    <div className="rounded-2xl border border-purple-200 bg-purple-50/60 p-3.5">
                      <div className="grid grid-cols-3 gap-2">
                        {[
                          ['Selling price', formSummary?.priceText || '—'],
                          ['MRP', formSummary?.mrpText || '—'],
                          ['Total stock', formSummary ? `${formSummary.stock} ${productForm.unit || 'Pcs'}` : '—'],
                        ].map(([label, value]) => (
                          <div key={label} className="min-w-0">
                            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">{label}</p>
                            <p className="text-[13.5px] font-mono font-bold text-slate-900 mt-0.5 break-words">{value}</p>
                          </div>
                        ))}
                      </div>
                      <p className="text-[11px] text-slate-500 mt-2 leading-snug">
                        Worked out from the options below. Change them there.
                      </p>
                    </div>
                  ) : (
                  <>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                        Retail Selling Price (₹) *
                      </label>
                      <input
                        type="number"
                        value={productForm.price}
                        onChange={(e) => updateProductForm('price', e.target.value)}
                        placeholder="20"
                        className="w-full h-11 px-3.5 bg-white border border-slate-200 rounded-xl text-[14px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                        autoFocus
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                        Printed MRP (₹)
                      </label>
                      <input
                        type="number"
                        value={productForm.mrp}
                        onChange={(e) => updateProductForm('mrp', e.target.value)}
                        placeholder="25"
                        className={`w-full h-11 px-3.5 bg-white border rounded-xl text-[14px] font-mono font-bold text-slate-900 focus:outline-none ${
                          mrpBelowPrice
                            ? 'border-rose-400 focus:border-rose-500'
                            : 'border-slate-200 focus:border-purple-600'
                        }`}
                      />
                    </div>
                  </div>

                  {/* MRP is the printed maximum retail price; selling above it
                      is not allowed, so say so the moment it is entered rather
                      than at save time. */}
                  {mrpBelowPrice && (
                    <p className="flex items-start gap-1.5 text-[11.5px] font-bold text-rose-600 -mt-2">
                      <span className="material-symbols-outlined text-[14px] mt-px">error</span>
                      <span>
                        MRP cannot be less than the selling price. You cannot sell above the printed MRP.
                      </span>
                    </p>
                  )}
                  </>
                  )}

                  {/* ── Variants: sizes, weights, colours, pack sizes ── */}
                  <VariantEditor
                    variants={productForm.variants}
                    onChange={(next) => updateProductForm('variants', next)}
                  />

                  <div className={hasVariantRows ? '' : 'grid grid-cols-2 gap-3'}>
                    {!hasVariantRows && (
                    <div>
                      <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                        {editingProductId ? 'Stock Quantity *' : 'Initial Stock Quantity *'}
                      </label>
                      <input
                        type="number"
                        value={productForm.stock}
                        onChange={(e) => updateProductForm('stock', e.target.value)}
                        min="0"
                        placeholder="How many you have"
                        className="w-full h-11 px-3.5 bg-white border border-slate-200 rounded-xl text-[14px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                      />
                    </div>
                    )}
                    <div>
                      <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                        Unit
                      </label>
                      <select
                        value={productForm.unit}
                        onChange={(e) => updateProductForm('unit', e.target.value)}
                        className="w-full h-11 px-3 bg-white border border-slate-200 rounded-xl text-[13px] font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                      >
                        <option value="Pcs">Pcs</option>
                        <option value="Pack">Pack</option>
                        <option value="Kg">Kg</option>
                        <option value="Gram">Gram</option>
                        <option value="Ltr">Ltr</option>
                        <option value="Bottle">Bottle</option>
                      </select>
                    </div>
                  </div>

                  {/* ── TAXATION / GST ───────────────────────────────── */}
                  <div className="p-3 bg-amber-50/50 rounded-2xl border border-amber-100 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="material-symbols-outlined text-[18px] text-amber-700">receipt_long</span>
                        <span className="text-[11px] font-bold text-slate-700 uppercase tracking-wider">
                          Taxation (GST)
                        </span>
                      </div>
                      {/* Charge GST on this product? */}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={productForm.gstApplicable}
                        disabled={!sellerGstRegistered}
                        onClick={() => updateProductForm('gstApplicable', !productForm.gstApplicable)}
                        className={`relative w-11 h-6 rounded-full transition-colors shrink-0 ${
                          !sellerGstRegistered
                            ? 'bg-slate-200 cursor-not-allowed'
                            : productForm.gstApplicable
                            ? 'bg-emerald-600 cursor-pointer'
                            : 'bg-slate-300 cursor-pointer'
                        }`}
                      >
                        <span
                          className={`absolute top-0.5 w-5 h-5 bg-white rounded-full shadow transition-all ${
                            productForm.gstApplicable && sellerGstRegistered ? 'left-[22px]' : 'left-0.5'
                          }`}
                        />
                      </button>
                    </div>

                    {/* An unregistered seller must not collect GST separately. */}
                    {!sellerGstRegistered ? (
                      <div className="flex items-start gap-2 bg-white border border-amber-200 rounded-xl p-2.5">
                        <span className="material-symbols-outlined text-[16px] text-amber-700 mt-0.5">info</span>
                        <p className="text-[11px] text-slate-600 leading-snug">
                          <strong className="text-slate-900">GST is off for your store.</strong> You are not
                          GST-registered, so you must not collect GST separately. Add a valid GSTIN in{' '}
                          <button
                            type="button"
                            onClick={() => navigate('/vendor/profile')}
                            className="text-purple-700 font-bold underline cursor-pointer"
                          >
                            Business Profile
                          </button>{' '}
                          to charge GST. Your bills will be issued as a Bill of Supply.
                        </p>
                      </div>
                    ) : !productForm.gstApplicable ? (
                      <p className="text-[11px] text-slate-500 bg-white border border-amber-200 rounded-xl p-2.5">
                        No GST will be charged on this product. Use this for exempt or non-taxable goods.
                      </p>
                    ) : (
                      <>
                        {/* HSN + Tax Type */}
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <label className="text-[10.5px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                              HSN / SAC Code
                            </label>
                            <input
                              type="text"
                              value={productForm.hsnCode}
                              onChange={(e) => updateProductForm('hsnCode', e.target.value.toUpperCase())}
                              placeholder="e.g. 1006"
                              maxLength={8}
                              className="w-full h-11 px-3 bg-white border border-slate-200 rounded-xl text-[13px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                            />
                            <p className="text-[10px] text-slate-400 mt-1">Required on the tax invoice.</p>
                          </div>
                          <div>
                            <label className="text-[10.5px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                              Tax Type
                            </label>
                            <select
                              value={productForm.taxType}
                              onChange={(e) => updateProductForm('taxType', e.target.value)}
                              className="w-full h-11 px-3 bg-white border border-slate-200 rounded-xl text-[12.5px] font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                            >
                              <option value="CGST_SGST">CGST + SGST</option>
                              <option value="IGST">IGST</option>
                            </select>
                            <p className="text-[10px] text-slate-400 mt-1">
                              Auto-switched by delivery state.
                            </p>
                          </div>
                        </div>

                        {/* Percentage vs Flat */}
                        <div>
                          <label className="text-[10.5px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                            Charge GST As
                          </label>
                          <div className="grid grid-cols-2 gap-2">
                            {[
                              { v: 'PERCENTAGE', label: 'Percentage (%)', icon: 'percent' },
                              { v: 'FLAT', label: 'Flat ₹ per unit', icon: 'currency_rupee' },
                            ].map((opt) => (
                              <button
                                key={opt.v}
                                type="button"
                                onClick={() => updateProductForm('gstMode', opt.v)}
                                className={`h-11 rounded-xl border text-[12px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer transition-all ${
                                  productForm.gstMode === opt.v
                                    ? 'bg-purple-600 border-purple-600 text-white shadow-xs'
                                    : 'bg-white border-slate-200 text-slate-600 hover:border-purple-300'
                                }`}
                              >
                                <span className="material-symbols-outlined text-[15px]">{opt.icon}</span>
                                <span>{opt.label}</span>
                              </button>
                            ))}
                          </div>
                        </div>

                        {productForm.gstMode === 'FLAT' ? (
                          <div>
                            <label className="text-[10.5px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                              Flat Tax Amount (₹ per unit)
                            </label>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={productForm.flatTaxAmount}
                              onChange={(e) => updateProductForm('flatTaxAmount', e.target.value)}
                              placeholder="e.g. 10"
                              className="w-full h-11 px-3.5 bg-white border border-slate-200 rounded-xl text-[14px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                            />
                            <p className="text-[10px] text-slate-400 mt-1">
                              Charged once per unit sold, whatever the price.
                            </p>
                          </div>
                        ) : (
                          <div className="grid grid-cols-2 gap-3">
                            <div>
                              <label className="text-[10.5px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                                GST Rate (%)
                              </label>
                              <select
                                value={productForm.gst}
                                onChange={(e) => updateProductForm('gst', Number(e.target.value))}
                                className="w-full h-11 px-3 bg-white border border-slate-200 rounded-xl text-[13px] font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                              >
                                <option value={0}>0% — exempt / nil</option>
                                <option value={0.25}>0.25%</option>
                                <option value={3}>3%</option>
                                <option value={5}>5%</option>
                                <option value={12}>12%</option>
                                <option value={18}>18%</option>
                                <option value={28}>28%</option>
                              </select>
                            </div>
                            <div>
                              <label className="text-[10.5px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                                Cess (%)
                              </label>
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                value={productForm.cessPercentage}
                                onChange={(e) => updateProductForm('cessPercentage', e.target.value)}
                                placeholder="0"
                                className="w-full h-11 px-3.5 bg-white border border-slate-200 rounded-xl text-[14px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                              />
                              <p className="text-[10px] text-slate-400 mt-1">Usually 0.</p>
                            </div>
                          </div>
                        )}

                        {/* Inclusive vs exclusive pricing */}
                        <div>
                          <label className="text-[10.5px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                            Is the price you entered GST-inclusive?
                          </label>
                          <div className="grid grid-cols-2 gap-2">
                            {[
                              { v: false, label: 'Exclusive', sub: 'GST added on top' },
                              { v: true, label: 'Inclusive', sub: 'GST already inside' },
                            ].map((opt) => (
                              <button
                                key={String(opt.v)}
                                type="button"
                                onClick={() => updateProductForm('priceIncludesGst', opt.v)}
                                className={`px-2 py-2 rounded-xl border text-left cursor-pointer transition-all ${
                                  Boolean(productForm.priceIncludesGst) === opt.v
                                    ? 'bg-purple-600 border-purple-600 text-white shadow-xs'
                                    : 'bg-white border-slate-200 text-slate-600 hover:border-purple-300'
                                }`}
                              >
                                <span className="block text-[12px] font-bold">{opt.label}</span>
                                <span
                                  className={`block text-[10px] ${
                                    Boolean(productForm.priceIncludesGst) === opt.v
                                      ? 'text-purple-100'
                                      : 'text-slate-400'
                                  }`}
                                >
                                  {opt.sub}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>

                        {/* Live preview of what the customer actually pays */}
                        {gstPreview && (
                          <div className="bg-white border border-amber-200 rounded-xl p-2.5 text-[11px] space-y-1">
                            <p className="font-bold text-slate-700 uppercase tracking-wider text-[10px]">
                              Customer pays (1 unit{hasVariantRows ? ', lowest-priced option' : ''})
                            </p>
                            <div className="flex justify-between text-slate-600">
                              <span>Taxable value</span>
                              <span className="font-mono font-bold">₹{gstPreview.taxable}</span>
                            </div>
                            <div className="flex justify-between text-slate-600">
                              <span>
                                {productForm.taxType === 'IGST'
                                  ? `IGST${gstPreview.rateLabel}`
                                  : `CGST + SGST${gstPreview.rateLabel}`}
                              </span>
                              <span className="font-mono font-bold">₹{gstPreview.tax}</span>
                            </div>
                            {Number(gstPreview.cess) > 0 && (
                              <div className="flex justify-between text-slate-600">
                                <span>Cess</span>
                                <span className="font-mono font-bold">₹{gstPreview.cess}</span>
                              </div>
                            )}
                            <div className="flex justify-between border-t border-slate-100 pt-1 text-slate-900 font-black">
                              <span>Total</span>
                              <span className="font-mono">₹{gstPreview.total}</span>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {/* ── RETURN POLICY ─────────────────────────────────── */}
                  <div className="p-3 bg-emerald-50/50 rounded-2xl border border-emerald-100 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="material-symbols-outlined text-[18px] text-emerald-700">assignment_return</span>
                        <span className="text-[11px] font-bold text-slate-700 uppercase tracking-wider">
                          Return Policy
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={productForm.isReturnable}
                        onClick={() => updateProductForm('isReturnable', !productForm.isReturnable)}
                        className={`relative w-11 h-6 rounded-full transition-colors shrink-0 cursor-pointer ${
                          productForm.isReturnable ? 'bg-emerald-600' : 'bg-slate-300'
                        }`}
                      >
                        <span
                          className={`absolute top-0.5 w-5 h-5 bg-white rounded-full shadow transition-all ${
                            productForm.isReturnable ? 'left-[22px]' : 'left-0.5'
                          }`}
                        />
                      </button>
                    </div>

                    {!productForm.isReturnable ? (
                      <p className="text-[11px] text-slate-500 bg-white border border-emerald-200 rounded-xl p-2.5">
                        This product cannot be returned. Customers will not see a return option for it after delivery.
                      </p>
                    ) : (
                      <>
                        <div>
                          <label className="text-[10.5px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                            Return Window
                          </label>
                          <div className="grid grid-cols-4 gap-2">
                            {[1, 3, 7, 15].map((d) => (
                              <button
                                key={d}
                                type="button"
                                onClick={() => updateProductForm('returnWindowDays', d)}
                                className={`h-10 rounded-xl border text-[12px] font-bold cursor-pointer transition-all ${
                                  Number(productForm.returnWindowDays) === d
                                    ? 'bg-emerald-600 border-emerald-600 text-white shadow-xs'
                                    : 'bg-white border-slate-200 text-slate-600 hover:border-emerald-300'
                                }`}
                              >
                                {d} {d === 1 ? 'day' : 'days'}
                              </button>
                            ))}
                          </div>
                          <input
                            type="number"
                            min="0"
                            max="90"
                            value={productForm.returnWindowDays}
                            onChange={(e) => updateProductForm('returnWindowDays', e.target.value)}
                            placeholder="Custom days"
                            className="w-full h-11 px-3.5 mt-2 bg-white border border-slate-200 rounded-xl text-[14px] font-mono font-bold text-slate-900 focus:outline-none focus:border-emerald-600"
                          />
                          <p className="text-[10px] text-slate-400 mt-1">
                            Counted from delivery. The customer can raise a return until it closes.
                          </p>
                        </div>

                        <div>
                          <label className="text-[10.5px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                            Policy Note (optional)
                          </label>
                          <input
                            type="text"
                            maxLength={300}
                            value={productForm.returnPolicyNote}
                            onChange={(e) => updateProductForm('returnPolicyNote', e.target.value)}
                            placeholder="e.g. Return only in original packaging with the tag intact"
                            className="w-full h-11 px-3.5 bg-white border border-slate-200 rounded-xl text-[12.5px] font-medium text-slate-900 focus:outline-none focus:border-emerald-600"
                          />
                          <p className="text-[10px] text-slate-400 mt-1">Shown to the customer before they return.</p>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Batch & Expiry Fields */}
                  <div className="grid grid-cols-2 gap-3 p-3 bg-purple-50/50 rounded-2xl border border-purple-100/80">
                    <div>
                      <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                        Batch / Lot No.
                      </label>
                      <input
                        type="text"
                        value={productForm.batchNumber}
                        onChange={(e) => updateProductForm('batchNumber', e.target.value)}
                        placeholder="e.g. BATCH-001"
                        className="w-full h-11 px-3.5 bg-white border border-slate-200 rounded-xl text-[13px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                        Expiry Date
                      </label>
                      <input
                        type="date"
                        min={todayIsoLocal}
                        value={productForm.expiryDate}
                        onChange={(e) => updateProductForm('expiryDate', e.target.value)}
                        className="w-full h-11 px-3.5 bg-white border border-slate-200 rounded-xl text-[13px] font-medium text-slate-900 focus:outline-none focus:border-purple-600"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block mb-1">
                      Extra cashback for this product (%) — optional
                    </label>
                    <input
                      type="number"
                      value={productForm.cashbackPercentage}
                      onChange={(e) => updateProductForm('cashbackPercentage', e.target.value)}
                      placeholder={`Store rate: ${currentVendor?.cashbackRate || 0}%`}
                      min={currentVendor?.cashbackRate || 0}
                      className="w-full h-11 px-3.5 bg-white border border-slate-200 rounded-xl text-[14px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                    />
                    <p className="text-[11px] text-slate-500 mt-1">
                      Leave empty to give your store rate ({currentVendor?.cashbackRate || 0}%). Enter a higher % only if you want to give more cashback on this product. It can&apos;t be lower than your store rate.
                    </p>
                  </div>

                  <div className="flex gap-2 pt-4">
                    <button
                      type="button"
                      onClick={() => setAddProductStep(1)}
                      className="w-1/3 py-3.5 rounded-2xl bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold text-[13px] cursor-pointer"
                    >
                      ← Back
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const err = validatePricing();
                        if (err) return toast.error(err);
                        setAddProductStep(3);
                      }}
                      className="w-2/3 py-3.5 rounded-2xl bg-purple-700 hover:bg-purple-800 text-white font-bold text-[14px] shadow-sm active:scale-95 transition-all cursor-pointer"
                    >
                      Next: Image & Review →
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 3: Image & Submit */}
              {addProductStep === 3 && (
                <div className="space-y-4">
                  {/* Photo Upload Card */}
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wider">
                        Product Photo
                      </label>
                      <span className="text-[10px] text-purple-700 font-bold bg-purple-50 px-2 py-0.5 rounded-full border border-purple-100">
                        Gallery / Camera
                      </span>
                    </div>

                    <input
                      type="file"
                      ref={fileInputRef}
                      accept="image/*"
                      onChange={handleImageFileChange}
                      className="hidden"
                    />

                    {imagePreview ? (
                      /* Preview & Change/Remove Box */
                      <div className="p-3 bg-white rounded-2xl border border-purple-200 shadow-xs flex items-center gap-3">
                        <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-xl overflow-hidden bg-slate-100 border border-slate-200 shrink-0 flex items-center justify-center">
                          <img
                            src={imagePreview}
                            alt="Product Preview"
                            className="w-full h-full object-cover"
                            onError={(e) => {
                              e.target.onerror = null;
                              e.target.src = 'https://placehold.co/100x100?text=No+Photo';
                            }}
                          />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5 text-emerald-600 text-xs font-bold mb-0.5">
                            <span className="material-symbols-outlined text-[16px]">check_circle</span>
                            <span>Photo Selected</span>
                          </div>
                          <p className="text-[11px] text-slate-500 truncate">
                            {imageFile ? imageFile.name : (productForm.image ? 'Custom Image URL' : 'Product Photo')}
                          </p>
                          <div className="flex items-center gap-2 mt-2">
                            <button
                              type="button"
                              onClick={() => fileInputRef.current?.click()}
                              className="px-2.5 py-1 bg-purple-50 hover:bg-purple-100 text-purple-700 rounded-lg text-xs font-bold flex items-center gap-1 transition-colors cursor-pointer"
                            >
                              <span className="material-symbols-outlined text-[14px]">photo_camera</span>
                              <span>Change</span>
                            </button>
                            <button
                              type="button"
                              onClick={handleRemoveImage}
                              className="px-2.5 py-1 bg-rose-50 hover:bg-rose-100 text-rose-600 rounded-lg text-xs font-bold flex items-center gap-1 transition-colors cursor-pointer"
                            >
                              <span className="material-symbols-outlined text-[14px]">delete</span>
                              <span>Remove</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      /* Tap to Upload Dropzone */
                      <div
                        onClick={() => fileInputRef.current?.click()}
                        className="w-full p-5 sm:p-6 rounded-2xl border-2 border-dashed border-purple-300 hover:border-purple-600 bg-purple-50/40 hover:bg-purple-50/80 transition-all flex flex-col items-center justify-center text-center cursor-pointer group active:scale-[0.99]"
                      >
                        <div className="w-12 h-12 rounded-2xl bg-purple-100 text-purple-700 flex items-center justify-center mb-2 group-hover:scale-110 transition-transform shadow-2xs">
                          <span className="material-symbols-outlined text-[28px]">add_a_photo</span>
                        </div>
                        <p className="text-[13px] font-black text-purple-950">
                          Tap to Upload Product Photo
                        </p>
                        <p className="text-[11px] text-slate-500 mt-0.5">
                          Directly take photo with camera or choose from gallery
                        </p>
                        <span className="inline-block mt-2 px-3 py-1 bg-white border border-purple-200 text-purple-700 font-bold text-[11px] rounded-xl shadow-2xs">
                          Choose File (JPG, PNG, WEBP)
                        </span>
                      </div>
                    )}

                    {/* Or Paste URL Toggle */}
                    <div className="mt-2.5">
                      {!showUrlInput && !productForm.image ? (
                        <button
                          type="button"
                          onClick={() => setShowUrlInput(true)}
                          className="text-[11px] text-purple-700 hover:text-purple-800 font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <span className="material-symbols-outlined text-[14px]">link</span>
                          <span>Or paste image URL instead</span>
                        </button>
                      ) : (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between">
                            <label className="text-[11px] font-bold text-slate-600">
                              Image Web Link (URL)
                            </label>
                            {showUrlInput && !productForm.image && (
                              <button
                                type="button"
                                onClick={() => setShowUrlInput(false)}
                                className="text-[10px] text-slate-400 hover:text-slate-600 cursor-pointer"
                              >
                                Hide
                              </button>
                            )}
                          </div>
                          <input
                            type="text"
                            value={productForm.image || ''}
                            onChange={(e) => handleImageUrlChange(e.target.value)}
                            placeholder="Paste image URL (e.g. https://...)"
                            className="w-full h-10 px-3 bg-white border border-slate-200 rounded-xl text-[12px] text-slate-900 focus:outline-none focus:border-purple-600"
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Summary Review Card */}
                  <div className="p-3.5 bg-gradient-to-br from-purple-50/80 to-indigo-50/40 rounded-2xl border border-purple-200/80 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <p className="text-[10.5px] font-black uppercase tracking-wider text-purple-900 flex items-center gap-1">
                        <span className="material-symbols-outlined text-[14px]">preview</span>
                        <span>Product Review Summary</span>
                      </p>
                      <span className="text-[10px] font-bold text-purple-700 bg-white/80 px-2 py-0.5 rounded-md border border-purple-200">
                        {productForm.category || 'General'}
                      </span>
                    </div>

                    <div className="flex items-center gap-3">
                      {imagePreview ? (
                        <img
                          src={imagePreview}
                          alt={productForm.name}
                          className="w-14 h-14 rounded-xl object-cover border border-purple-200 bg-white shrink-0"
                          onError={(e) => {
                            e.target.onerror = null;
                            e.target.src = 'https://placehold.co/60x60?text=Item';
                          }}
                        />
                      ) : (
                        <div className="w-14 h-14 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center shrink-0 border border-purple-200">
                          <span className="material-symbols-outlined text-[24px]">inventory_2</span>
                        </div>
                      )}
                      <div className="flex-1 min-w-0">
                        <p className="font-black text-[14px] text-slate-900 truncate">
                          {productForm.name || 'Untitled Product'}
                        </p>
                        {productForm.brand && (
                          <p className="text-[11px] text-slate-500 font-medium">Brand: {productForm.brand}</p>
                        )}
                        <p className="text-[10.5px] text-slate-400 font-mono">
                          Barcode: {productForm.barcode || 'Auto-generated'}
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-[12px] pt-1 border-t border-purple-100">
                      <div>Selling Price: <strong className="text-slate-900 font-bold">{hasVariantRows ? formSummary?.priceText : `₹${productForm.price || '0'}`}</strong></div>
                      <div>MRP: <strong className="text-slate-900 font-bold">{hasVariantRows ? formSummary?.mrpText : `₹${productForm.mrp || productForm.price || '0'}`}</strong></div>
                      <div>Stock: <strong className="text-slate-900 font-bold">{hasVariantRows ? formSummary?.stock : (productForm.stock || 0)} {productForm.unit || 'Pcs'}</strong></div>
                      <div>Cashback: <strong className="text-emerald-600 font-bold">{Math.max(Number(productForm.cashbackPercentage) || 0, Number(currentVendor?.cashbackRate) || 0)}%</strong></div>
                      {productForm.batchNumber && (
                        <div>Batch: <strong className="text-slate-800 font-mono font-bold">{productForm.batchNumber}</strong></div>
                      )}
                      {productForm.expiryDate && (
                        <div>Expiry: <strong className="text-purple-700 font-bold">{productForm.expiryDate}</strong></div>
                      )}
                    </div>
                  </div>

                  {/* Undo every edit and go back to the saved version, without
                      leaving the editor. Only meaningful while editing. */}
                  {editingProductId && isProductFormDirty && (
                    <button
                      type="button"
                      onClick={handleRevertProductChanges}
                      className="mt-4 w-full py-2.5 rounded-2xl border border-amber-300 bg-amber-50 text-amber-800 font-bold text-[12.5px] active:scale-95 transition-all cursor-pointer flex items-center justify-center gap-1.5"
                    >
                      <span className="material-symbols-outlined text-[17px]">undo</span>
                      <span>Revert to saved version</span>
                    </button>
                  )}

                  <div className="flex gap-2 pt-4">
                    <button
                      type="button"
                      onClick={() => setAddProductStep(2)}
                      className="w-1/3 py-3.5 rounded-2xl bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold text-[13px] cursor-pointer"
                    >
                      ← Back
                    </button>
                    <button
                      type="button"
                      onClick={handleSubmitProduct}
                      disabled={isSubmitting}
                      className="w-2/3 py-3.5 rounded-2xl bg-gradient-to-r from-purple-700 to-indigo-800 text-white font-bold text-[14px] shadow-lg shadow-purple-600/25 active:scale-95 transition-all cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1.5"
                    >
                      {isSubmitting ? (
                        <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      ) : (
                        <>
                          <span className="material-symbols-outlined text-[18px]">check</span>
                          <span>{editingProductId ? 'Update Product' : 'Add to Catalog'}</span>
                        </>
                      )}
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleCancelProductEdit}
                    disabled={isSubmitting}
                    className="w-full py-3 rounded-2xl text-slate-600 font-bold text-[13px] hover:bg-slate-100 active:scale-95 transition-all cursor-pointer disabled:opacity-50"
                  >
                    Cancel {editingProductId ? 'without updating' : 'without saving'}
                  </button>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}

      {/* ── MODAL: DISCARD UNSAVED PRODUCT CHANGES ── */}
      {showDiscardConfirm &&
        createPortal(
          <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 px-6 animate-reveal">
            <div className="w-full max-w-sm bg-white rounded-3xl p-5 shadow-2xl text-left">
              <div className="w-11 h-11 rounded-2xl bg-amber-50 flex items-center justify-center mb-3">
                <span className="material-symbols-outlined text-amber-600">warning</span>
              </div>
              <h3 className="font-display text-[16px] font-black text-slate-900 leading-tight">
                Discard your changes?
              </h3>
              <p className="text-[12.5px] text-slate-500 font-medium mt-1.5">
                {editingProductId
                  ? 'This product will stay exactly as it is now. Nothing will be updated.'
                  : 'This product has not been created yet and the details will be lost.'}
              </p>

              <div className="flex gap-2 pt-4">
                <button
                  type="button"
                  onClick={() => setShowDiscardConfirm(false)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-200 text-slate-700 font-bold text-xs hover:bg-slate-50 cursor-pointer"
                >
                  Keep editing
                </button>
                <button
                  type="button"
                  onClick={resetProductModal}
                  className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs active:scale-95 cursor-pointer shadow-sm"
                >
                  Discard changes
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ── MODAL: CAMERA BARCODE SCANNER ── */}
      <ProductBarcodeScannerModal
        isOpen={showBarcodeScanner}
        onClose={() => setShowBarcodeScanner(false)}
        title="Scan Product Barcode"
        subtitle="Hold product barcode inside the viewfinder to fill automatically"
        onScan={(decodedText) => {
          updateProductForm('barcode', decodedText);
          toast.success(`Barcode scanned: ${decodedText}`);
        }}
      />
    </div>
  );
}


/**
 * Variant editor: sizes, weights, colours, pack sizes — whatever this seller
 * sells as separate options of one product.
 *
 * Each row carries its OWN price, MRP and stock, because that is the point:
 * 500 g and 1 kg are not the same price and do not share a shelf count. A
 * product with at least one active row cannot be bought without choosing one,
 * and checkout charges the chosen row's price — so what the customer picked
 * and what they pay can never drift apart.
 *
 * Available to every kind of seller: a manufacturer selling pack sizes and a
 * clothing shop selling sizes need exactly the same thing.
 */
function VariantEditor({ variants = [], onChange }) {
  const rows = variants || [];

  const setRow = (idx, patch) =>
    onChange(rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));

  const addRow = () =>
    onChange([...rows, { label: '', sku: '', price: '', mrp: '', stock: '', isActive: true }]);

  const removeRow = (idx) => onChange(rows.filter((_, i) => i !== idx));

  // Same rule the form and the server enforce, shown per row.
  const rowError = (r) => {
    const label = String(r.label || '').trim();
    const price = Number(r.price);
    const mrp = r.mrp === '' ? null : Number(r.mrp);
    if (!label && r.price === '' && r.stock === '') return null; // untouched row
    if (!label) return 'Name this option';
    if (!r.price || !Number.isFinite(price) || price <= 0) return 'Price must be more than ₹0';
    if (mrp !== null && Number.isFinite(mrp) && mrp > 0 && mrp < price) {
      return 'MRP cannot be below the price';
    }
    const twin = rows.find(
      (o) => o !== r && String(o.label || '').trim().toLowerCase() === label.toLowerCase()
    );
    if (twin) return 'Another option has this name';
    return null;
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-slate-50/60 p-3.5 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[11px] font-bold text-slate-700 uppercase tracking-wider">
            Variants / Options
          </p>
          <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
            Sizes, weights, colours or pack sizes — each with its own price and stock.
            {rows.length > 0
              ? ' Customers must pick one before they can add this to their basket.'
              : ' Leave empty if this product is sold as a single item.'}
          </p>
        </div>
        <button
          type="button"
          onClick={addRow}
          className="shrink-0 px-2.5 py-1.5 rounded-xl bg-purple-700 hover:bg-purple-800 text-white font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer active:scale-95 transition-all"
        >
          <span className="material-symbols-outlined text-[14px]">add</span>
          <span>Add option</span>
        </button>
      </div>

      {rows.length === 0 ? (
        <p className="text-[11.5px] text-slate-400 font-medium py-1">No options added.</p>
      ) : (
        <div className="space-y-2.5">
          {rows.map((r, idx) => {
            const err = rowError(r);
            return (
              <div
                key={r._id || idx}
                className={`rounded-xl border bg-white p-2.5 space-y-2 ${
                  err ? 'border-rose-300' : 'border-slate-200'
                } ${r.isActive === false ? 'opacity-60' : ''}`}
              >
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={r.label}
                    onChange={(e) => setRow(idx, { label: e.target.value })}
                    placeholder="Option name, e.g. 500 g or Red / XL"
                    className="flex-1 min-w-0 h-10 px-3 bg-white border border-slate-200 rounded-lg text-[13px] font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                  />
                  <button
                    type="button"
                    onClick={() => removeRow(idx)}
                    title="Remove this option"
                    className="shrink-0 w-9 h-9 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-600 flex items-center justify-center cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[17px]">delete</span>
                  </button>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="text-[9.5px] font-bold text-slate-500 uppercase tracking-wider block mb-0.5">
                      Price (₹) *
                    </label>
                    <input
                      type="number"
                      value={r.price}
                      onChange={(e) => setRow(idx, { price: e.target.value })}
                      placeholder="120"
                      className="w-full h-9 px-2.5 bg-white border border-slate-200 rounded-lg text-[13px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                    />
                  </div>
                  <div>
                    <label className="text-[9.5px] font-bold text-slate-500 uppercase tracking-wider block mb-0.5">
                      MRP (₹)
                    </label>
                    <input
                      type="number"
                      value={r.mrp}
                      onChange={(e) => setRow(idx, { mrp: e.target.value })}
                      placeholder="150"
                      className="w-full h-9 px-2.5 bg-white border border-slate-200 rounded-lg text-[13px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                    />
                  </div>
                  <div>
                    <label className="text-[9.5px] font-bold text-slate-500 uppercase tracking-wider block mb-0.5">
                      Stock
                    </label>
                    <input
                      type="number"
                      value={r.stock}
                      onChange={(e) => setRow(idx, { stock: e.target.value })}
                      placeholder="0"
                      className="w-full h-9 px-2.5 bg-white border border-slate-200 rounded-lg text-[13px] font-mono font-bold text-slate-900 focus:outline-none focus:border-purple-600"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <input
                    type="text"
                    value={r.sku}
                    onChange={(e) => setRow(idx, { sku: e.target.value })}
                    placeholder="SKU (optional)"
                    className="flex-1 min-w-0 h-8 px-2.5 bg-white border border-slate-200 rounded-lg text-[11.5px] font-mono text-slate-700 focus:outline-none focus:border-purple-600"
                  />
                  {/* Retiring beats deleting: an option that past orders point
                      at stays resolvable, it just stops being offered. */}
                  <button
                    type="button"
                    onClick={() => setRow(idx, { isActive: r.isActive === false })}
                    className={`shrink-0 px-2.5 h-8 rounded-lg font-bold text-[10.5px] uppercase tracking-wide cursor-pointer ${
                      r.isActive === false
                        ? 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                        : 'bg-emerald-100 text-emerald-800 hover:bg-emerald-200'
                    }`}
                    title={r.isActive === false ? 'Hidden from customers — tap to make active' : 'Visible to customers — tap to hide'}
                  >
                    {r.isActive === false ? 'Hidden' : 'Active'}
                  </button>
                </div>

                {err && (
                  <p className="flex items-center gap-1 text-[11px] font-bold text-rose-600">
                    <span className="material-symbols-outlined text-[13px]">error</span>
                    <span>{err}</span>
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
