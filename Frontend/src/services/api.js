// ─── API Service Layer ──────────────────────────────────────────────────────
// Production API Client configured with Axios, JWT Interceptors & Token Refresh
// ─────────────────────────────────────────────────────────────────────────────

import axios from 'axios';
import useAuthStore from '../store/useAuthStore.js';

const rawApiUrl = import.meta.env.VITE_API_URL || (typeof window !== 'undefined' && window.location.hostname !== 'localhost' ? `${window.location.protocol}//${window.location.host}/api` : 'http://localhost:5001/api');
export const SERVER_URL = rawApiUrl.replace(/\/api\/?$/, '');
export const API_BASE_URL = `${SERVER_URL}/api`;

// Safely resolves media URLs from Cloudinary, external HTTPS, data URIs, or server uploads
export const getMediaUrl = (url) => {
  if (!url) return '';
  if (typeof url !== 'string') return '';
  if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:') || url.startsWith('blob:')) {
    return url;
  }
  const cleanPath = url.startsWith('/') ? url : `/${url}`;
  return `${SERVER_URL}${cleanPath}`;
};

// ─── Axios Instance & Interceptors ──────────────────────────────────────────
export const apiClient = axios.create({
  baseURL: API_BASE_URL,
});

apiClient.interceptors.request.use((config) => {
  const url = config.url || '';
  let token = null;

  // 1. Role-specific token resolution based on target endpoint
  if (url.startsWith('/vendor') || url.startsWith('vendor') || url.includes('/vendor/')) {
    token = useAuthStore.getState().vendorToken || localStorage.getItem('zeebac_vendor_token');
    if (!token) {
      try {
        const cur = localStorage.getItem('zeebac_current_user');
        if (cur) {
          const parsed = JSON.parse(cur);
          if (parsed.role === 'vendor' || parsed.storeName || parsed.ownerName || parsed.businessType || parsed.shopType) {
            token = localStorage.getItem('zeebac_access_token');
            if (token && !localStorage.getItem('zeebac_vendor_token')) {
              localStorage.setItem('zeebac_vendor_token', token);
              localStorage.setItem('zeebac_vendor_user', cur);
            }
          }
        }
      } catch {}
    }
  } else if (url.startsWith('/admin') || url.startsWith('admin') || url.includes('/admin/')) {
    token = useAuthStore.getState().adminToken || localStorage.getItem('zeebac_admin_token');
  } else if (url.startsWith('/delivery') || url.startsWith('delivery') || url.includes('/delivery/')) {
    token = localStorage.getItem('zeebac_delivery_token') || useAuthStore.getState().accessToken;
  } else if (url.startsWith('/user') || url.startsWith('user') || url.includes('/user/')) {
    token = useAuthStore.getState().customerToken || localStorage.getItem('zeebac_customer_token');
  }

  // 2. Location-based fallback if generic endpoint (e.g. /chat, /notifications)
  if (!token && typeof window !== 'undefined') {
    if (window.location.pathname.startsWith('/delivery')) {
      token = localStorage.getItem('zeebac_delivery_token');
    } else if (window.location.pathname.startsWith('/vendor')) {
      token = useAuthStore.getState().vendorToken || localStorage.getItem('zeebac_vendor_token');
    } else if (window.location.pathname.startsWith('/admin')) {
      token = useAuthStore.getState().adminToken || localStorage.getItem('zeebac_admin_token');
    } else {
      token = useAuthStore.getState().customerToken || localStorage.getItem('zeebac_customer_token');
    }
  }

  // 3. Fallback to active access token
  if (!token) {
    token = useAuthStore.getState().accessToken || localStorage.getItem('zeebac_access_token');
  }

  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

let isRefreshing = false;
let failedQueue = [];

const processQueue = (error, token = null) => {
  failedQueue.forEach((prom) => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve(token);
    }
  });
  failedQueue = [];
};

apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;
    if (!originalRequest) return Promise.reject(error);

    if (error.response?.status === 413) {
      if (typeof error.response.data !== 'object' || !error.response.data?.message) {
        error.response.data = {
          message: 'The uploaded file or total request size is too large (exceeds server limit). Please select smaller files (under 5MB each).'
        };
      }
    }

    // NOTE: the /security/* PIN & biometric endpoints are intentionally NOT
    // listed here. They sit behind the same access token as everything else,
    // so a 401 from them can legitimately mean "token expired" and should go
    // through the normal refresh-and-retry path below. They now only ever
    // return 401 for that reason — a wrong PIN responds 400 and a PIN lockout
    // responds 429 (see user.controller.js / vendor.controller.js) — so this
    // can't be confused with "incorrect PIN" anymore. Excluding them used to
    // make a correct PIN look rejected whenever the access token had quietly
    // expired while the app was locked/backgrounded.
    const isAuthEndpoint = originalRequest.url?.includes('/auth/login') ||
                           originalRequest.url?.includes('/auth/refresh') ||
                           originalRequest.url?.includes('/auth/send-otp') ||
                           originalRequest.url?.includes('/auth/customer/login') ||
                           originalRequest.url?.includes('/auth/vendor-app/login');

    if (error.response?.status === 401 && !originalRequest._retry && !isAuthEndpoint) {
      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        })
          .then((token) => {
            originalRequest.headers.Authorization = `Bearer ${token}`;
            return apiClient(originalRequest);
          })
          .catch((err) => Promise.reject(err));
      }

      originalRequest._retry = true;
      isRefreshing = true;

      try {
        const reqUrl = originalRequest.url || '';
        let targetRole = 'customer';
        if (reqUrl.includes('/vendor')) targetRole = 'vendor';
        else if (reqUrl.includes('/admin')) targetRole = 'admin';
        else if (typeof window !== 'undefined' && window.location.pathname.startsWith('/vendor')) targetRole = 'vendor';
        else if (typeof window !== 'undefined' && window.location.pathname.startsWith('/admin')) targetRole = 'admin';

        let refreshToken = null;
        if (targetRole === 'vendor') {
          refreshToken = localStorage.getItem('zeebac_vendor_refresh_token');
        } else if (targetRole === 'admin') {
          refreshToken = localStorage.getItem('zeebac_admin_refresh_token');
        } else {
          refreshToken = localStorage.getItem('zeebac_customer_refresh_token') || localStorage.getItem('zeebac_refresh_token');
        }

        if (!refreshToken) {
          refreshToken = localStorage.getItem('zeebac_refresh_token') || localStorage.getItem('zeebac_customer_refresh_token') || localStorage.getItem('zeebac_vendor_refresh_token');
        }

        if (!refreshToken) throw new Error('No refresh token');

        const { data } = await axios.post(`${API_BASE_URL}/auth/refresh`, { refreshToken });
        const newAccessToken = data.accessToken;
        useAuthStore.getState().setAccessToken(newAccessToken, targetRole);
        originalRequest.headers.Authorization = `Bearer ${newAccessToken}`;

        processQueue(null, newAccessToken);
        return apiClient(originalRequest);
      } catch (err) {
        processQueue(err, null);
        // ONLY log out if the refresh token itself was genuinely rejected (401 or 403)
        // AND logout ONLY the affected role, never all sessions!
        if (err.response?.status === 401 || err.response?.status === 403) {
          const reqUrl = originalRequest.url || '';
          let failedRole = 'customer';
          if (reqUrl.includes('/vendor') || (typeof window !== 'undefined' && window.location.pathname.startsWith('/vendor'))) {
            failedRole = 'vendor';
          } else if (reqUrl.includes('/admin') || (typeof window !== 'undefined' && window.location.pathname.startsWith('/admin'))) {
            failedRole = 'admin';
          }
          console.warn(`[apiClient] Refresh token rejected for ${failedRole}. Logging out only ${failedRole}.`);
          useAuthStore.getState().logout(failedRole);
        }
        return Promise.reject(err);
      } finally {
        isRefreshing = false;
      }
    }
    return Promise.reject(error);
  }
);


// ── Auth Service (REAL BACKEND INTEGRATION) ──
export const AuthAPI = {
  sendOtp: async (data) => {
    const res = await apiClient.post('/auth/send-otp', data);
    return res.data;
  },
  // Public: { enabled, referrerReward, refereeReward, minOrderAmount }
  getReferralStatus: async () => {
    const res = await apiClient.get('/auth/referral/status');
    return res.data;
  },
  validateReferralCode: async (code) => {
    const res = await apiClient.get('/auth/referral/validate', { params: { code } });
    return res.data; // { success, data: { code, referrerName } }
  },
  customerLogin: async (data) => {
    const res = await apiClient.post('/auth/customer/login', data);
    return res.data; // { success, accessToken, refreshToken, user }
  },
  vendorLogin: async (data) => {
    const res = await apiClient.post('/auth/vendor-app/login', data);
    return res.data;
  },
  adminLogin: async (data) => {
    const res = await apiClient.post('/auth/admin/login', data);
    return res.data;
  },
  customerSignup: async (formData) => {
    // formData must be FormData object if sending files (profilePic)
    const res = await apiClient.post('/auth/customer/signup', formData);
    return res.data;
  },
  // Vendor onboarding — Step 1 (account creation). Issues tokens immediately
  // so Steps 2-4 can be saved via VendorApplicationAPI as an authenticated vendor.
  vendorRegister: async (data) => {
    const res = await apiClient.post('/auth/vendor/register', data);
    return res.data;
  },
  getVendorCategories: async () => {
    const res = await apiClient.get('/auth/vendor/categories');
    return res.data;
  },
  getCashbackRules: async () => {
    const res = await apiClient.get('/auth/vendor/cashback-rules');
    return res.data;
  },
  logout: async () => {
    try {
      await apiClient.post('/auth/logout').catch(() => {});
    } finally {
      useAuthStore.getState().logout();
    }
  },
  getMe: async () => {
    const res = await apiClient.get('/auth/me');
    return res.data;
  },
  // Records terms/privacy acceptance on the account (not just this device),
  // so logging in again never re-shows the consent gate.
  acceptConsent: async (version) => {
    const res = await apiClient.post('/auth/consent', version ? { version } : {});
    return res.data;
  },
  // audience: 'customer' | 'vendor' | 'delivery'
  getLegalContent: async (audience = 'customer') => {
    const res = await apiClient.get('/auth/content/legal', { params: { audience } });
    return res.data;
  }
};

// ── Admin Service ──
export const AdminAPI = {
  // ── Logged-in admin's own profile ──
  getMyProfile: async () => (await apiClient.get('/admin/me')).data,
  updateMyProfile: async (data) => (await apiClient.put('/admin/me', data)).data,
  changeMyPassword: async (data) => (await apiClient.put('/admin/me/password', data)).data,
  // ── Centralized collection & seller settlements ──
  getSettlementSummary: async () => (await apiClient.get('/admin/settlements/summary')).data,
  getSellerSettlementLedger: async (vendorId, params = {}) => (await apiClient.get(`/admin/settlements/vendors/${vendorId}/ledger`, { params })).data,
  recordSellerPayout: async (vendorId, data, idempotencyKey) =>
    (await apiClient.post(`/admin/settlements/vendors/${vendorId}/payout`, data, idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined)).data,
  recordSellerAdjustment: async (vendorId, data, idempotencyKey) =>
    (await apiClient.post(`/admin/settlements/vendors/${vendorId}/adjustment`, data, idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined)).data,
  getSettlementPayoutRequests: async (params = {}) => (await apiClient.get('/admin/settlements/payout-requests', { params })).data,
  rejectSettlementPayoutRequest: async (id, reason) => (await apiClient.post(`/admin/settlements/payout-requests/${id}/reject`, { reason })).data,
  getCodPendingOrders: async (params = {}) => (await apiClient.get('/admin/settlements/cod-pending', { params })).data,
  confirmCodCollection: async (orderIds) => (await apiClient.post('/admin/settlements/cod/confirm', { orderIds })).data,
  getOrderFinancials: async (params = {}) => (await apiClient.get('/admin/settlements/orders', { params })).data,
  getOrderFinancialDetail: async (orderId) => (await apiClient.get(`/admin/settlements/orders/${orderId}`)).data,
  refundOrder: async (orderId, data) => (await apiClient.post(`/admin/settlements/orders/${orderId}/refund`, data)).data,
  getSettlementReconciliation: async (params = {}) => (await apiClient.get('/admin/settlements/reconciliation', { params })).data,
  getSettlementAuditLogs: async (params = {}) => (await apiClient.get('/admin/settlements/audit-logs', { params })).data,
  getOrderPricingConfig: async () => (await apiClient.get('/admin/settlements/config')).data,
  // Rider Updates page content
  getRiderUpdates: async (kind = '') => (await apiClient.get('/admin/delivery/updates', { params: kind ? { kind } : {} })).data,
  createRiderUpdate: async (form) => (await apiClient.post('/admin/delivery/updates', form, { headers: { 'Content-Type': 'multipart/form-data' } })).data,
  updateRiderUpdate: async (id, form) => (await apiClient.put(`/admin/delivery/updates/${id}`, form, { headers: { 'Content-Type': 'multipart/form-data' } })).data,
  deleteRiderUpdate: async (id) => (await apiClient.delete(`/admin/delivery/updates/${id}`)).data,
  pushRiderUpdate: async (id) => (await apiClient.post(`/admin/delivery/updates/${id}/push`)).data,
  getAdminDeliveryZones: async () => (await apiClient.get('/admin/delivery/zones')).data,
  createDeliveryZone: async (body) => (await apiClient.post('/admin/delivery/zones', body)).data,
  updateDeliveryZone: async (id, body) => (await apiClient.patch(`/admin/delivery/zones/${id}`, body)).data,
  deleteDeliveryZone: async (id) => (await apiClient.delete(`/admin/delivery/zones/${id}`)).data,
  // Zeebac coins
  getCoinTopups: async (params = {}) => (await apiClient.get('/admin/coins/topups', { params })).data,
  approveCoinTopup: async (id, note = '') => (await apiClient.post(`/admin/coins/topups/${id}/approve`, { note })).data,
  rejectCoinTopup: async (id, note) => (await apiClient.post(`/admin/coins/topups/${id}/reject`, { note })).data,
  getVendorCoinOverview: async (params = {}) => (await apiClient.get('/admin/coins/vendors', { params })).data,
  getVendorCoinTransactions: async (vendorId, params = {}) => (await apiClient.get(`/admin/coins/vendors/${vendorId}/transactions`, { params })).data,
  // Send notifications to customers / vendors / delivery partners
  getBroadcasts: async (page = 1) => (await apiClient.get('/admin/broadcasts', { params: { page } })).data,
  lookupBroadcastRecipient: async (role, q) => (await apiClient.get('/admin/broadcasts/lookup', { params: { role, q } })).data,
  getBroadcastFilters: async () => (await apiClient.get('/admin/broadcasts/filters')).data,
  previewBroadcast: async (audience) => (await apiClient.post('/admin/broadcasts/preview', { audience })).data,
  sendBroadcast: async (data) => (await apiClient.post('/admin/broadcasts', data)).data,
  cancelBroadcast: async (id) => (await apiClient.post(`/admin/broadcasts/${id}/cancel`)).data,
  updateOrderPricingConfig: async (data) => (await apiClient.put('/admin/settlements/config', data)).data,
  // Delivery Partner Management & Operations
  getDeliveryStats: async () => {
    const res = await apiClient.get('/admin/delivery/stats');
    return res.data;
  },
  getDeliveryPartners: async (params = {}) => {
    const res = await apiClient.get('/admin/delivery/partners', { params });
    return res.data;
  },
  getDeliveryPartnerById: async (id) => {
    const res = await apiClient.get(`/admin/delivery/partners/${id}`);
    return res.data;
  },
  approveDeliveryPartner: async (id, data = {}) => {
    const res = await apiClient.post(`/admin/delivery/partners/${id}/approve`, data);
    return res.data;
  },
  rejectDeliveryPartner: async (id, reason) => {
    const res = await apiClient.post(`/admin/delivery/partners/${id}/reject`, { reason });
    return res.data;
  },
  markDeliveryPartnerUnderReview: async (id, notes = '') => {
    const res = await apiClient.post(`/admin/delivery/partners/${id}/under-review`, { notes });
    return res.data;
  },
  suspendDeliveryPartner: async (id, reason) => {
    const res = await apiClient.post(`/admin/delivery/partners/${id}/suspend`, { reason });
    return res.data;
  },
  reactivateDeliveryPartner: async (id, reason = '') => {
    const res = await apiClient.post(`/admin/delivery/partners/${id}/reactivate`, { reason });
    return res.data;
  },
  getLiveDeliveryOperations: async () => {
    const res = await apiClient.get('/admin/delivery/operations/live');
    return res.data;
  },
  assignDeliveryOrder: async (orderId, riderId) => {
    const res = await apiClient.post('/admin/delivery/operations/assign', { orderId, riderId });
    return res.data;
  },
  cancelDeliveryAssignment: async (orderId, reason = '') => {
    const res = await apiClient.post('/admin/delivery/operations/cancel-assignment', { orderId, reason });
    return res.data;
  },
  getDeliveryPayoutConfig: async () => {
    const res = await apiClient.get('/admin/delivery/payout-config');
    return res.data;
  },
  markParcelReturned: async (orderId, note = '') => {
    const res = await apiClient.post(`/admin/delivery/orders/${orderId}/parcel-returned`, { note });
    return res.data;
  },
  updateDeliveryPayoutConfig: async (data) => {
    const res = await apiClient.put('/admin/delivery/payout-config', data);
    return res.data;
  },
  settleDeliveryPartnerCash: async (id, data) => {
    const res = await apiClient.post(`/admin/delivery/partners/${id}/settle-cash`, data);
    return res.data;
  },
  getRiderEarningsSummary: async (params = {}) => {
    const res = await apiClient.get('/admin/delivery/earnings', { params });
    return res.data;
  },
  getRiderEarningsLedger: async (riderId, params = {}) => {
    const res = await apiClient.get(`/admin/delivery/earnings/${riderId}`, { params });
    return res.data;
  },
  getRiderCashLedgerSummary: async (params = {}) => {
    const res = await apiClient.get('/admin/delivery/cash-ledger', { params });
    return res.data;
  },
  getRiderCashLedger: async (riderId, params = {}) => {
    const res = await apiClient.get(`/admin/delivery/cash-ledger/${riderId}`, { params });
    return res.data;
  },
  getRiderSettlementRequests: async (params = {}) => {
    const res = await apiClient.get('/admin/delivery/settlement-requests', { params });
    return res.data;
  },
  processRiderWithdrawal: async (riderId, requestId, data) => {
    const res = await apiClient.post(`/admin/delivery/partners/${riderId}/withdrawals/${requestId}/process`, data);
    return res.data;
  },
  verifyRiderCashDeposit: async (riderId, depositId, data) => {
    const res = await apiClient.post(`/admin/delivery/partners/${riderId}/cash-deposits/${depositId}/verify`, data);
    return res.data;
  },
  saveAdminFcmToken: async (token) => {
    const res = await apiClient.post('/admin/fcm-token', { token });
    return res.data;
  },
  getDashboardStats: async () => {
    const res = await apiClient.get('/admin/dashboard/stats');
    return res.data;
  },
  getSalesAnalytics: async (period = 'today', startDate = '', endDate = '') => {
    let url = `/admin/sales-analytics?period=${period}`;
    if (startDate) url += `&startDate=${encodeURIComponent(startDate)}`;
    if (endDate) url += `&endDate=${encodeURIComponent(endDate)}`;
    const res = await apiClient.get(url);
    return res.data;
  },
  getVendors: async (applicationStatus = '', page = 1, search = '') => {
    const res = await apiClient.get(`/admin/vendors?applicationStatus=${applicationStatus}&page=${page}&search=${encodeURIComponent(search)}`);
    return res.data;
  },
  getVendorById: async (id) => {
    const res = await apiClient.get(`/admin/vendors/${id}`);
    return res.data;
  },
  approveVendor: async (id, cashbackRate) => {
    const res = await apiClient.patch(`/admin/vendors/${id}/approve`, { cashbackRate });
    return res.data;
  },
  rejectVendor: async (id, reasonCategory, comment = '') => {
    const res = await apiClient.patch(`/admin/vendors/${id}/reject`, { reasonCategory, comment });
    return res.data;
  },
  suspendVendor: async (id, reason) => {
    const res = await apiClient.patch(`/admin/vendors/${id}/suspend`, { reason });
    return res.data;
  },
  reactivateVendor: async (id, reason = '') => {
    const res = await apiClient.patch(`/admin/vendors/${id}/reactivate`, { reason });
    return res.data;
  },
  updateVendorRequestLimit: async (id, dailyRequestLimitOverride) => {
    const res = await apiClient.patch(`/admin/vendors/${id}/request-limit`, { dailyRequestLimitOverride });
    return res.data;
  },
  // Products (All Vendors & Business Types)
  getProducts: async (params = {}) => {
    const res = await apiClient.get('/admin/products', { params });
    return res.data;
  },
  getProductById: async (id) => {
    const res = await apiClient.get(`/admin/products/${id}`);
    return res.data;
  },
  updateProduct: async (id, data) => {
    const res = await apiClient.patch(`/admin/products/${id}`, data);
    return res.data;
  },
  toggleProductStatus: async (id) => {
    const res = await apiClient.patch(`/admin/products/${id}/toggle`);
    return res.data;
  },
  getUsers: async (page = 1, search = '', status = '') => {
    const res = await apiClient.get(`/admin/users?page=${page}&search=${encodeURIComponent(search)}&status=${encodeURIComponent(status)}`);
    return res.data;
  },
  getUserById: async (id) => {
    const res = await apiClient.get(`/admin/users/${id}`);
    return res.data;
  },
  suspendUser: async (id, reason = '') => {
    const res = await apiClient.patch(`/admin/users/${id}/suspend`, { reason });
    return res.data;
  },
  blockUser: async (id, reason = '') => {
    const res = await apiClient.patch(`/admin/users/${id}/block`, { reason });
    return res.data;
  },
  unsuspendUser: async (id) => {
    const res = await apiClient.patch(`/admin/users/${id}/unsuspend`);
    return res.data;
  },
  deleteUser: async (id) => {
    const res = await apiClient.delete(`/admin/users/${id}`);
    return res.data;
  },
  // Payouts & Withdrawals
  getPendingPayouts: async () => {
    const res = await apiClient.get('/admin/payouts/pending');
    return res.data;
  },
  refundTransaction: async (txnId, reason = '') => {
    const res = await apiClient.post(`/admin/transactions/${txnId}/refund`, { reason });
    return res.data;
  },
  processPayout: async (id, data) => {
    const res = await apiClient.post(`/admin/payouts/${id}/process`, data);
    return res.data;
  },
  // Phase 8
  getReferralStats: async () => {
    const res = await apiClient.get('/admin/referrals/stats');
    return res.data;
  },
  // Phase A: Cashback Rules
  // ── Business categories (admin-managed) ──
  getCategories: async () => {
    const res = await apiClient.get('/admin/categories');
    return res.data;
  },
  createCategory: async (data) => {
    const res = await apiClient.post('/admin/categories', data);
    return res.data;
  },
  updateCategory: async (id, data) => {
    const res = await apiClient.patch(`/admin/categories/${id}`, data);
    return res.data;
  },
  deleteCategory: async (id, { reassignTo } = {}) => {
    const res = await apiClient.delete(
      `/admin/categories/${id}${reassignTo ? `?reassignTo=${encodeURIComponent(reassignTo)}` : ''}`
    );
    return res.data;
  },
  // ── Product sub-categories, managed under their parent category ──
  addSubcategory: async (categoryId, name) => {
    const res = await apiClient.post(`/admin/categories/${categoryId}/subcategories`, { name });
    return res.data;
  },
  updateSubcategory: async (categoryId, subId, data) => {
    const res = await apiClient.patch(`/admin/categories/${categoryId}/subcategories/${subId}`, data);
    return res.data;
  },
  deleteSubcategory: async (categoryId, subId, { force = false } = {}) => {
    const res = await apiClient.delete(
      `/admin/categories/${categoryId}/subcategories/${subId}${force ? '?force=true' : ''}`
    );
    return res.data;
  },
  reorderSubcategories: async (categoryId, order) => {
    const res = await apiClient.put(`/admin/categories/${categoryId}/subcategories/reorder`, { order });
    return res.data;
  },
  reorderCategories: async (ids) => {
    const res = await apiClient.put('/admin/categories/reorder', { ids });
    return res.data;
  },
  seedCategoriesFromVendors: async () => {
    const res = await apiClient.post('/admin/categories/seed');
    return res.data;
  },

  getCashbackRules: async () => {
    const res = await apiClient.get('/admin/cashback-rules');
    return res.data;
  },
  createCashbackRule: async (data) => {
    const res = await apiClient.post('/admin/cashback-rules', data);
    return res.data;
  },
  updateCashbackRule: async (id, data) => {
    const res = await apiClient.put(`/admin/cashback-rules/${id}`, data);
    return res.data;
  },
  deleteCashbackRule: async (id) => {
    const res = await apiClient.delete(`/admin/cashback-rules/${id}`);
    return res.data;
  },
  // Phase B: Transactions
  getAllTransactions: async (page = 1, status = '', search = '', sortBy = 'newest') => {
    const res = await apiClient.get(
      `/admin/transactions?page=${page}&limit=20&status=${status}&search=${encodeURIComponent(search)}&sortBy=${sortBy}`
    );
    return res.data;
  },
  // Phase C: Analytics
  getRevenueAnalytics: async () => {
    const res = await apiClient.get('/admin/analytics/revenue');
    return res.data;
  },
  getUserAnalytics: async () => {
    const res = await apiClient.get('/admin/analytics/users');
    return res.data;
  },
  getTopVendors: async () => {
    const res = await apiClient.get('/admin/analytics/top-vendors');
    return res.data;
  },
  getVendorCategoryBreakdown: async () => {
    const res = await apiClient.get('/admin/analytics/categories');
    return res.data;
  },
  // Phase E: Wallet Monitor
  getWalletStats: async () => {
    const res = await apiClient.get('/admin/wallet/stats');
    return res.data;
  },
  getAllWalletTransactions: async (page = 1, type = 'All', search = '', sortBy = 'newest') => {
    const res = await apiClient.get(
      `/admin/wallet/transactions?page=${page}&limit=20&type=${type}&search=${encodeURIComponent(search)}&sortBy=${sortBy}`
    );
    return res.data;
  },
  // Phase F: Fraud Detection
  getFraudAlerts: async (params = {}) => (await apiClient.get('/admin/fraud/alerts', { params })).data,
  getFraudAlertDetail: async (id) => (await apiClient.get(`/admin/fraud/alerts/${id}`)).data,
  updateFraudAlertStatus: async (id, status, note = '') =>
    (await apiClient.patch(`/admin/fraud/alerts/${id}/status`, { status, note })).data,
  addFraudAlertNote: async (id, text) => (await apiClient.post(`/admin/fraud/alerts/${id}/notes`, { text })).data,
  takeFraudAlertAction: async (id, payload) => (await apiClient.post(`/admin/fraud/alerts/${id}/actions`, payload)).data,
  runFraudScan: async () => (await apiClient.post('/admin/fraud/scan')).data,
  getFraudConfig: async () => (await apiClient.get('/admin/fraud/config')).data,
  updateFraudConfig: async (config) => (await apiClient.put('/admin/fraud/config', config)).data,
  getFraudAuditLogs: async (params = {}) => (await apiClient.get('/admin/fraud/audit-logs', { params })).data,
  // Phase G: Support Tickets
  getAllTickets: async (status = 'All', userType = 'All', search = '') => {
    const params = new URLSearchParams();
    if (status) params.append('status', status);
    if (userType) params.append('userType', userType);
    if (search) params.append('search', search);
    const res = await apiClient.get(`/admin/support/tickets?${params.toString()}`);
    return res.data;
  },
  createTicket: async (ticketData) => {
    const res = await apiClient.post('/admin/support/tickets', ticketData);
    return res.data;
  },
  replyToTicket: async (id, replyMessage, status = 'Resolved') => {
    const res = await apiClient.put(`/admin/support/tickets/${id}/reply`, { replyMessage, status });
    return res.data;
  },
  closeTicket: async (id) => {
    const res = await apiClient.put(`/admin/support/tickets/${id}/close`);
    return res.data;
  },
  getSupportConfig: async () => {
    const res = await apiClient.get('/admin/support/config');
    return res.data;
  },
  updateSupportConfig: async (data) => {
    const res = await apiClient.put('/admin/support/config', data);
    return res.data;
  },
  // FAQ Management
  getFaqs: async (target = 'all', category = 'All', status = 'all', search = '') => {
    const params = new URLSearchParams();
    if (target && target !== 'all') params.append('target', target);
    if (category && category !== 'All') params.append('category', category);
    if (status && status !== 'all') params.append('status', status);
    if (search) params.append('search', search);
    const res = await apiClient.get(`/admin/faqs?${params.toString()}`);
    return res.data;
  },
  createFaq: async (faqData) => {
    const res = await apiClient.post('/admin/faqs', faqData);
    return res.data;
  },
  updateFaq: async (id, faqData) => {
    const res = await apiClient.put(`/admin/faqs/${id}`, faqData);
    return res.data;
  },
  deleteFaq: async (id) => {
    const res = await apiClient.delete(`/admin/faqs/${id}`);
    return res.data;
  },
  toggleFaq: async (id) => {
    const res = await apiClient.patch(`/admin/faqs/${id}/toggle`);
    return res.data;
  },
  // Phase H: Peak Activity Heatmap
  // Phase H: Peak Activity Heatmap
  getPeakActivityHours: async () => {
    const res = await apiClient.get('/admin/analytics/peak-hours');
    return res.data;
  },
  // Rewards & Offers
  getRewardConfig: async () => {
    const res = await apiClient.get('/admin/rewards/config');
    return res.data;
  },
  updateRewardConfig: async (data) => {
    const res = await apiClient.put('/admin/rewards/config', data);
    return res.data;
  },
  getPartnerOffers: async () => {
    const res = await apiClient.get('/admin/rewards/offers');
    return res.data;
  },
  createPartnerOffer: async (data) => {
    const res = await apiClient.post('/admin/rewards/offers', data);
    return res.data;
  },
  updatePartnerOffer: async (id, data) => {
    const res = await apiClient.put(`/admin/rewards/offers/${id}`, data);
    return res.data;
  },
  deletePartnerOffer: async (id) => {
    const res = await apiClient.delete(`/admin/rewards/offers/${id}`);
    return res.data;
  },
  // Subscriptions (Admin)
  getSubscriptionPlans: async () => {
    const res = await apiClient.get('/admin/subscription-plans');
    return res.data;
  },
  createSubscriptionPlan: async (data) => {
    const res = await apiClient.post('/admin/subscription-plans', data);
    return res.data;
  },
  updateSubscriptionPlan: async (id, data) => {
    const res = await apiClient.put(`/admin/subscription-plans/${id}`, data);
    return res.data;
  },
  deleteSubscriptionPlan: async (id) => {
    const res = await apiClient.delete(`/admin/subscription-plans/${id}`);
    return res.data;
  },
  toggleSubscriptionPlan: async (id) => (await apiClient.patch(`/admin/subscription-plans/${id}/toggle`)).data,
  updateSubscriptionSettings: async (settings) => (await apiClient.put('/admin/subscription-settings', settings)).data,
  getVendorOrderUsage: async (vendorId) => {
    const res = await apiClient.get(`/admin/settlements/vendors/${vendorId}/order-usage`);
    return res.data;
  },
  reverseOrderUsage: async (orderId, reason) => {
    const res = await apiClient.post(`/admin/settlements/orders/${orderId}/reverse-usage`, { reason });
    return res.data;
  },
  activateVendorSubscription: async (vendorId, data = {}) => {
    const res = await apiClient.post(`/admin/vendors/${vendorId}/activate-subscription`, data);
    return res.data;
  },
  getSubscriptionPayments: async (page = 1, paymentStatus = '', paymentMethod = '') => {
    let url = `/admin/subscription-payments?page=${page}`;
    if (paymentStatus) url += `&paymentStatus=${paymentStatus}`;
    if (paymentMethod) url += `&paymentMethod=${paymentMethod}`;
    const res = await apiClient.get(url);
    return res.data;
  },
  // Legal & Policy CMS
  getLegalContent: async () => {
    const res = await apiClient.get('/admin/content/legal');
    return res.data;
  },
  updateLegalContent: async (data) => {
    const res = await apiClient.put('/admin/content/legal', data);
    return res.data;
  },
};

// ── Vendor Service ──
export const VendorAPI = {
  pushTest: async () => (await apiClient.post('/vendor/push-test')).data,
  // ── Settlement balance owed by ZeeBac (online + COD orders) ──
  getSettlement: async (params = {}) => (await apiClient.get('/vendor/settlement', { params })).data,
  requestSettlementPayout: async (amount, note) => (await apiClient.post('/vendor/settlement/withdraw', { amount, note })).data,
  cancelSettlementRequest: async (id) => (await apiClient.post(`/vendor/settlement/requests/${id}/cancel`)).data,
  getProfile: async () => {
    const res = await apiClient.get('/vendor/me');
    return res.data;
  },
  // Signed, short-lived QR payload — render locally (e.g. via the `qrcode`
  // package), never send it to a third-party QR-image service.
  getQrToken: async () => {
    const res = await apiClient.get('/vendor/qr-token');
    return res.data;
  },
  updateProfile: async (data) => {
    const res = await apiClient.put('/vendor/me', data);
    return res.data;
  },
  toggleStoreStatus: async (data = {}) => {
    const res = await apiClient.post('/vendor/store-status', data);
    return res.data;
  },
  // Onboarding application (Steps 2-4 + resubmission) — formData is a FormData
  // instance, may contain plain fields, JSON-stringified nested objects
  // (address, businessHours), and files.
  saveApplicationDraft: async (formData) => {
    const res = await apiClient.patch('/vendor/application/draft', formData);
    return res.data;
  },
  submitApplication: async (formData) => {
    const res = await apiClient.post('/vendor/application/submit', formData);
    return res.data;
  },
  resubmitApplication: async (formData) => {
    const res = await apiClient.post('/vendor/application/resubmit', formData);
    return res.data;
  },
  getSalesAnalytics: async (period = 'today', startDate = '', endDate = '') => {
    let url = `/vendor/sales-analytics?period=${period}`;
    if (startDate) url += `&startDate=${encodeURIComponent(startDate)}`;
    if (endDate) url += `&endDate=${encodeURIComponent(endDate)}`;
    const res = await apiClient.get(url);
    return res.data;
  },
  // Phase 3B: Categories & Products
  getCategories: async () => {
    const res = await apiClient.get('/vendor/categories');
    return res.data;
  },
  addCategory: async (category) => {
    const res = await apiClient.post('/vendor/categories', { category });
    return res.data;
  },
  deleteCategory: async (category) => {
    const res = await apiClient.delete(`/vendor/categories/${encodeURIComponent(category)}`);
    return res.data;
  },
  getProducts: async () => {
    const res = await apiClient.get('/vendor/products');
    return res.data;
  },
  createProduct: async (data) => {
    const isFormData = data instanceof FormData;
    const res = await apiClient.post('/vendor/products', data, {
      headers: isFormData ? { 'Content-Type': 'multipart/form-data' } : undefined
    });
    return res.data;
  },
  updateProduct: async (id, data) => {
    // If it's a FormData object (when updating image), use multipart, else json
    const isFormData = data instanceof FormData;
    const res = await apiClient.put(`/vendor/products/${id}`, data, {
      headers: isFormData ? { 'Content-Type': 'multipart/form-data' } : undefined
    });
    return res.data;
  },
  deleteProduct: async (id) => {
    const res = await apiClient.delete(`/vendor/products/${id}`);
    return res.data;
  },
  checkExpiryAlerts: async () => {
    const res = await apiClient.post('/vendor/products/check-expiry-alerts');
    return res.data;
  },
  discardExpiredStock: async (id) => {
    const res = await apiClient.post(`/vendor/products/${id}/discard-expired`);
    return res.data;
  },
  applyClearanceDiscount: async (id, data) => {
    const res = await apiClient.post(`/vendor/products/${id}/clearance-discount`, data);
    return res.data;
  },
  // Storefront Media
  getMedia: async () => {
    const res = await apiClient.get('/vendor/media');
    return res.data;
  },
  uploadMedia: async (data) => {
    const res = await apiClient.post('/vendor/media', data, {
      headers: { 'Content-Type': 'multipart/form-data' }
    });
    return res.data;
  },
  deleteMedia: async (id) => {
    const res = await apiClient.delete(`/vendor/media/${id}`);
    return res.data;
  },
  // Promotions
  getPromotions: async () => {
    const res = await apiClient.get('/vendor/promotions');
    return res.data;
  },
  createPromotion: async (data) => {
    const res = await apiClient.post('/vendor/promotions', data);
    return res.data;
  },
  togglePromotion: async (id) => {
    const res = await apiClient.put(`/vendor/promotions/${id}`);
    return res.data;
  },
  deletePromotion: async (id) => {
    const res = await apiClient.delete(`/vendor/promotions/${id}`);
    return res.data;
  },
  // Phase 3C: Transaction & Wallet
  lookupCustomerByPhone: async (phone) => {
    console.log(`[Frontend API] Calling /vendor/customers/${phone}`);
    try {
      const res = await apiClient.get(`/vendor/customers/${phone}`);
      console.log(`[Frontend API] Success response:`, res.data);
      return res.data;
    } catch (err) {
      console.error(`[Frontend API] Error:`, err.response?.data || err.message);
      throw err;
    }
  },
  logPurchase: async (data) => {
    const res = await apiClient.post('/vendor/transactions/log', data);
    return res.data;
  },
  createPosBillIntent: async (data) => {
    const res = await apiClient.post('/pos/bill-intent', data);
    return res.data;
  },
  getPosBillStatus: async (billCode) => {
    const res = await apiClient.get(`/pos/bill-intent/${billCode}/status`);
    return res.data;
  },
  verifyPosBillUtr: async (billCode, utr) => {
    const res = await apiClient.post('/pos/verify-intent-utr', { billCode, utr });
    return res.data;
  },
  getTransactions: async () => {
    const res = await apiClient.get('/vendor/transactions');
    return res.data;
  },
  getWallet: async () => {
    const res = await apiClient.get('/vendor/wallet');
    return res.data;
  },
  getSmartCashbackSettlement: async (params = {}) => {
    let query = '';
    if (typeof params === 'object') {
      const sp = new URLSearchParams();
      if (params.page) sp.set('page', params.page);
      if (params.limit) sp.set('limit', params.limit);
      if (params.startDate) sp.set('startDate', params.startDate);
      if (params.endDate) sp.set('endDate', params.endDate);
      if (params.type && params.type !== 'ALL') sp.set('type', params.type);
      if (params.search) sp.set('search', params.search);
      const str = sp.toString();
      query = str ? `?${str}` : '';
    } else {
      query = `?page=${params}&limit=30`;
    }
    const res = await apiClient.get(`/vendor/cashback-settlement${query}`);
    return res.data;
  },
  getPendingRequests: async () => {
    const res = await apiClient.get('/vendor/requests/pending');
    return res.data;
  },
  respondToRequest: async (requestId, action) => {
    const res = await apiClient.post(`/vendor/requests/${requestId}/respond`, { action });
    return res.data;
  },
  holdRequest: async (requestId, reason) => {
    const res = await apiClient.post(`/vendor/requests/${requestId}/hold`, { reason });
    return res.data;
  },
  unholdRequest: async (requestId) => {
    const res = await apiClient.post(`/vendor/requests/${requestId}/unhold`);
    return res.data;
  },
  generatePosBill: async (data) => {
    const res = await apiClient.post('/pos/create-bill', data);
    return res.data;
  },
  createRazorpayOrder: async (amount) => {
    const res = await apiClient.post('/vendor/wallet/create-order', { amount });
    return res.data;
  },
  verifyRazorpayPayment: async (paymentData) => {
    const res = await apiClient.post('/vendor/wallet/verify-payment', paymentData);
    return res.data;
  },
  // Merchant-to-Merchant (B2B)
  searchMerchant: async (query) => {
    const res = await apiClient.get(`/vendor/merchant-payment/search?query=${encodeURIComponent(query)}`);
    return res.data;
  },
  processMerchantPayment: async (data) => {
    const res = await apiClient.post('/vendor/merchant-payment/pay', data);
    return res.data;
  },
  createMerchantPaymentOrder: async (data) => {
    const res = await apiClient.post('/vendor/merchant-payment/razorpay/order', data);
    return res.data;
  },
  verifyMerchantPayment: async (data) => {
    const res = await apiClient.post('/vendor/merchant-payment/razorpay/verify', data);
    return res.data;
  },
  // Phase 3D: Final Dashboard & Withdrawals
  getDashboardStats: async () => {
    const res = await apiClient.get('/vendor/dashboard/stats');
    return res.data;
  },
  getVendorCustomers: async () => {
    const res = await apiClient.get('/vendor/customers/list');
    return res.data;
  },
  requestWithdrawal: async (amount, upiId) => {
    const payload = typeof amount === 'object' ? amount : { amount, upiId };
    const res = await apiClient.post('/vendor/wallet/withdraw', payload);
    return res.data;
  },
  updateUpiId: async (upiId) => {
    const res = await apiClient.put('/vendor/upi-id', { upiId });
    return res.data;
  },
  // Security: PIN & Biometrics
  setupSecurityPin: async (pin, currentPin = null) => {
    const res = await apiClient.post('/vendor/security/setup-pin', { pin, currentPin });
    return res.data;
  },
  toggleBiometricSecurity: async (enabled, credentialId = null) => {
    const res = await apiClient.post('/vendor/security/toggle-biometric', { enabled, credentialId });
    return res.data;
  },
  verifySecurityPin: async (pin) => {
    const res = await apiClient.post('/vendor/security/verify-pin', { pin });
    return res.data;
  },

  // Reviews
  getMyProductReviews: async () => (await apiClient.get('/vendor/product-reviews')).data,
  replyToProductReview: async (reviewId, text) =>
    (await apiClient.post(`/vendor/product-reviews/${reviewId}/reply`, { text })).data,
  getMyReviews: async () => { const res = await apiClient.get('/vendor/reviews'); return res.data; },
  replyToReview: async (reviewId, text) => { const res = await apiClient.post(`/vendor/reviews/${reviewId}/reply`, { text }); return res.data; },

  // Support
  createSupportTicket: async (subject, message) => {
    const res = await apiClient.post('/vendor/support', { subject, message });
    return res.data;
  },
  getMySupportTickets: async () => {
    const res = await apiClient.get('/vendor/support');
    return res.data;
  },
  // Subscriptions (Vendor)
  getSubscriptionPlans: async () => {
    const res = await apiClient.get('/vendor/subscription/plans');
    return res.data;
  },
  getOrderUsage: async () => {
    const res = await apiClient.get('/vendor/subscription/usage');
    return res.data;
  },
  getOrderDues: async () => (await apiClient.get('/vendor/subscription/dues')).data,
  payOrderDues: async () => (await apiClient.post('/vendor/subscription/dues/pay')).data,
  getOrderUsageHistory: async (limit = 12) => {
    const res = await apiClient.get(`/vendor/subscription/usage/history?limit=${limit}`);
    return res.data;
  },
  getCycleOrders: async (cycleId) => {
    const res = await apiClient.get(`/vendor/subscription/usage/cycles/${cycleId}`);
    return res.data;
  },
  getSubscriptionStatus: async () => {
    const res = await apiClient.get('/vendor/subscription/status');
    return res.data;
  },
  createSubscriptionRazorpayOrder: async (data) => {
    const res = await apiClient.post('/vendor/subscription/create-order', data);
    return res.data;
  },
  verifySubscriptionRazorpayPayment: async (data) => {
    const res = await apiClient.post('/vendor/subscription/verify-payment', data);
    return res.data;
  },
  cancelSubscriptionRazorpayOrder: async (data) => {
    const res = await apiClient.post('/vendor/subscription/cancel-order', data);
    return res.data;
  },
  paySubscriptionFromWallet: async (data) => {
    const res = await apiClient.post('/vendor/subscription/pay-from-wallet', data);
    return res.data;
  },
  subscribePlan: async (planType) => {
    const res = await apiClient.post('/vendor/subscription/subscribe', { planType });
    return res.data;
  },
  // Bank Account Management with OTP Verification
  getBankAccount: async () => {
    const res = await apiClient.get('/vendor/bank-account');
    return res.data;
  },
  sendBankOtp: async () => {
    const res = await apiClient.post('/vendor/bank-account/send-otp');
    return res.data;
  },
  verifyAndSaveBankAccount: async (bankData) => {
    const res = await apiClient.post('/vendor/bank-account/verify', bankData);
    return res.data;
  },
  // Checks a UPI ID against the UPI network and returns the name registered
  // against it. Read-only — does not save it or mark it verified.
  lookupUpiId: async (upiId) => {
    const res = await apiClient.post('/vendor/bank-account/lookup-upi', { upiId });
    return res.data;
  },
  // Confirms the vendor's UPI ID with the OTP from sendBankOtp. Body: { otp, upiId }
  verifyUpiId: async (data) => {
    const res = await apiClient.post('/vendor/bank-account/verify-upi', data);
    return res.data;
  },
  // GST and Tax Filing
  getGstReport: async (params = {}) => {
    const res = await apiClient.get('/vendor/gst-report', { params });
    return res.data;
  },
  fileGst: async (data) => {
    const res = await apiClient.post('/vendor/gst-file', data);
    return res.data;
  },
  // Server-built export: format 'gstr1' | 'csv'. Returns 422 while blocking issues exist.
  exportGst: async (params = {}) => {
    const res = await apiClient.get('/vendor/gst-export', { params });
    return res.data;
  },
  getGstHistory: async () => {
    const res = await apiClient.get('/vendor/gst-history');
    return res.data;
  },
};

// ─── Customer API ───
export const UserAPI = {
  getBnplInterest: async () => {
    const res = await apiClient.get('/user/bnpl/interest');
    return res.data;
  },
  registerBnplInterest: async () => {
    const res = await apiClient.post('/user/bnpl/interest');
    return res.data;
  },
  getProfile: async () => {
    const res = await apiClient.get('/user/me');
    return res.data;
  },
  getDeletionEligibility: async () => (await apiClient.get('/user/me/deletion-eligibility')).data,
  // body: { mode: 'IMMEDIATE'|'GRACE', otp, reason, acknowledgeForfeit }
  deleteAccount: async (body) => (await apiClient.delete('/user/me', { data: body })).data,
  // Signed, short-lived QR payload — render locally, never send it to a
  // third-party QR-image service.
  getQrToken: async () => {
    const res = await apiClient.get('/user/qr-token');
    return res.data;
  },
  updateLocation: async (data) => {
    const res = await apiClient.put('/user/location', data);
    return res.data;
  },
  sendBankOtp: async () => {
    const res = await apiClient.post('/user/bank-account/send-otp');
    return res.data;
  },
  updateLinkedAccount: async (data) => {
    const res = await apiClient.put('/user/me/linked-account', data);
    return res.data;
  },
  // Vendor Lookup
  lookupVendor: async (query) => {
    const res = await apiClient.get(`/user/vendors/${encodeURIComponent(query)}`);
    return res.data;
  },
  // Create Transaction (Customer pays vendor - Cash)
  // POS Flow: Claim printed bill QR (ZEEBAC-89214)
  claimPosBill: async (billCode) => {
    const res = await apiClient.post('/pos/claim', { billCode });
    return res.data;
  },
  getPosBillDetails: async (billCode) => {
    const res = await apiClient.get(`/pos/bill-intent/${billCode}/status`);
    return res.data;
  },
  payPosBillIntent: async (data) => {
    const res = await apiClient.post('/pos/pay-bill-intent', data);
    return res.data;
  },
  getNearbyVendors: async (lat, lng, radius = 10000) => {
    const res = await apiClient.get(`/user/vendors/nearby?lat=${lat}&lng=${lng}&radius=${radius}`);
    return res.data;
  },
  getRecentVendors: async () => {
    const res = await apiClient.get('/user/recent-vendors');
    return res.data;
  },
  searchVendors: async (query, lat, lng) => {
    let url = `/user/vendors/search?q=${encodeURIComponent(query)}`;
    if (lat && lng) url += `&lat=${lat}&lng=${lng}`;
    const res = await apiClient.get(url);
    return res.data;
  },
  getVendorMedia: async (vendorId) => {
    const res = await apiClient.get(`/user/vendors/${vendorId}/media`);
    return res.data;
  },
  getVendorPromotions: async (vendorId) => {
    const res = await apiClient.get(`/user/vendors/${vendorId}/promotions`);
    return res.data;
  },
  getCategories: async () => {
    const res = await apiClient.get('/user/vendors/categories');
    return res.data;
  },
  getVendorsByCategory: async (category, lat, lng) => {
    let url = `/user/vendors/category/${encodeURIComponent(category)}`;
    if (lat && lng) url += `?lat=${lat}&lng=${lng}`;
    const res = await apiClient.get(url);
    return res.data;
  },
  getVendorDetails: async (query) => {
    const res = await apiClient.get(`/user/vendors/${encodeURIComponent(query)}`);
    return res.data;
  },
  toggleFavorite: async (vendorId) => {
    const res = await apiClient.post(`/user/favorites/${vendorId}`);
    return res.data;
  },
  getFavorites: async () => {
    const res = await apiClient.get('/user/favorites');
    return res.data;
  },
  // Product wishlist (separate from saved stores)
  toggleFavoriteProduct: async (productId) => {
    const res = await apiClient.post(`/user/favorite-products/${productId}`);
    return res.data;
  },
  getFavoriteProducts: async () => {
    const res = await apiClient.get('/user/favorite-products');
    return res.data;
  },
  // Phase 4D: Wallet & Passbook
  getMyWallet: async () => {
    const res = await apiClient.get('/user/wallet');
    return res.data;
  },
  getMyTransactions: async () => {
    const res = await apiClient.get('/user/transactions');
    return res.data;
  },
  getCustomerBills: async () => {
    const res = await apiClient.get('/user/bills');
    return res.data;
  },
  requestWithdrawal: async (amount) => {
    const res = await apiClient.post('/user/wallet/withdraw', { amount });
    return res.data;
  },
  getUserWithdrawals: async () => {
    const res = await apiClient.get('/user/wallet/withdrawals');
    return res.data;
  },
  // Wallet Add Funds (Razorpay & Dynamic UPI QR)
  createWalletOrder: async (amount) => {
    const res = await apiClient.post('/user/wallet/create-order', { amount });
    return res.data;
  },
  verifyWalletPayment: async (data) => {
    const res = await apiClient.post('/user/wallet/verify-payment', data);
    return res.data;
  },
  getWalletDynamicQr: async (amount) => {
    const res = await apiClient.post('/user/wallet/dynamic-qr', { amount });
    return res.data;
  },
  claimWalletUpiUtr: async (utr, amount) => {
    const res = await apiClient.post('/user/wallet/claim-upi-utr', { utr, amount });
    return res.data;
  },
  // Mobile Recharge (Wallet Balance)
  getRechargePlans: async (operator = 'Jio', circle = 'Delhi NCR') => {
    const res = await apiClient.get(`/user/recharge/plans?operator=${encodeURIComponent(operator)}&circle=${encodeURIComponent(circle)}`);
    return res.data;
  },
  processMobileRecharge: async (data) => {
    const res = await apiClient.post('/user/recharge/process', data);
    return res.data;
  },
  getMyRecharges: async () => {
    const res = await apiClient.get('/user/recharge/history');
    return res.data;
  },
  // Security: PIN & Biometrics
  setupSecurityPin: async (pin, currentPin = null) => {
    const res = await apiClient.post('/user/security/setup-pin', { pin, currentPin });
    return res.data;
  },
  toggleBiometricSecurity: async (enabled, credentialId = null) => {
    const res = await apiClient.post('/user/security/toggle-biometric', { enabled, credentialId });
    return res.data;
  },
  verifySecurityPin: async (pin) => {
    const res = await apiClient.post('/user/security/verify-pin', { pin });
    return res.data;
  },
  // Phase 4E
  updateProfile: async (data) => {
    const res = await apiClient.put('/user/me', data);
    return res.data;
  },
  // Profile photo: validated upload (JPG/PNG/WEBP, max 5 MB) → stored image URL
  uploadProfilePhoto: async (file) => {
    const form = new FormData();
    form.append('profilePhoto', file);
    const res = await apiClient.post('/user/profile/photo', form, { headers: { 'Content-Type': 'multipart/form-data' } });
    return res.data;
  },
  removeProfilePhoto: async () => (await apiClient.delete('/user/profile/photo')).data,
  getMyCashbackRequests: async () => {
    const res = await apiClient.get('/user/cashback-requests');
    return res.data;
  },
  // Phase H: Support
  createSupportTicket: async (subject, message) => {
    const res = await apiClient.post('/support', { subject, message });
    return res.data;
  },
  getMySupportTickets: async () => {
    const res = await apiClient.get('/support');
    return res.data;
  },
  getCashbackRequestById: async (id) => {
    const res = await apiClient.get(`/user/cashback-requests/${id}`);
    return res.data;
  },
  getVendorProducts: async (vendorId) => {
    const res = await apiClient.get(`/user/vendors/${vendorId}/products`);
    return res.data;
  },
  getProductDetail: async (productId) => {
    const res = await apiClient.get(`/user/products/${productId}`);
    return res.data;
  },
  getProductReviews: async (productId, page = 1) => {
    const res = await apiClient.get(`/user/products/${productId}/reviews`, { params: { page } });
    return res.data;
  },
  // Reviews
  getVendorReviews: async (vendorId) => {
    const res = await apiClient.get(`/user/vendors/${vendorId}/reviews`);
    return res.data;
  },
  createReview: async (vendorId, data) => {
    const res = await apiClient.post(`/user/vendors/${vendorId}/reviews`, data);
    return res.data;
  },
  deleteReview: async (vendorId) => {
    const res = await apiClient.delete(`/user/vendors/${vendorId}/reviews`);
    return res.data;
  },
  // Referrals
  getMyReferrals: async () => {
    const res = await apiClient.get('/user/referrals');
    return res.data;
  },
  // Rewards & Offers
  getRewardsData: async () => {
    const res = await apiClient.get('/user/rewards-data');
    return res.data;
  },
    claimScratchCard: async () => {
    const res = await apiClient.post('/user/rewards/scratch');
    return res.data;
  },
  // Saved Delivery Addresses (Zomato-style step-by-step address management)
  getSavedAddresses: async () => {
    const res = await apiClient.get('/user/addresses');
    return res.data;
  },
  addSavedAddress: async (data) => {
    const res = await apiClient.post('/user/addresses', data);
    return res.data;
  },
  updateSavedAddress: async (addressId, data) => {
    const res = await apiClient.put(`/user/addresses/${addressId}`, data);
    return res.data;
  },
  deleteSavedAddress: async (addressId) => {
    const res = await apiClient.delete(`/user/addresses/${addressId}`);
    return res.data;
  },
  setDefaultAddress: async (addressId) => {
    const res = await apiClient.put(`/user/addresses/${addressId}/default`);
    return res.data;
  }
};

export const ChatAPI = {
  getConversations: async () => {
    const res = await apiClient.get('/chat/conversations');
    return res.data;
  },
  getOrCreateConversation: async (data) => {
    // data: { vendorId } for customer, { customerId } for vendor
    const res = await apiClient.post('/chat/conversations', data);
    return res.data;
  },
  getMessages: async (conversationId, page = 1) => {
    const res = await apiClient.get(`/chat/conversations/${conversationId}/messages?page=${page}&limit=50`);
    return res.data;
  },
  uploadChatImage: async (file) => {
    const formData = new FormData();
    formData.append('chatImage', file);
    const res = await apiClient.post('/chat/upload', formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
    });
    return res.data;
  }
};

// ── Notification API ──
export const NotificationAPI = {
  getAll: async (page = 1) => {
    const res = await apiClient.get(`/notifications?page=${page}`);
    return res.data;
  },
  getUnreadCount: async () => {
    const res = await apiClient.get('/notifications/unread-count');
    return res.data;
  },
  markRead: async (id) => {
    const res = await apiClient.patch(`/notifications/${id}/read`);
    return res.data;
  },
  markAllRead: async () => {
    const res = await apiClient.patch('/notifications/read-all');
    return res.data;
  },
};

export const PosAPI = {
  createBill: async (vendorZeebacId, amount, billCode) => {
    const res = await apiClient.post('/pos/create-bill', { vendorZeebacId, amount, billCode });
    return res.data;
  },
  getBillStatus: async (billCode) => {
    const res = await apiClient.get(`/pos/bill/${encodeURIComponent(billCode)}`);
    return res.data;
  }
};

// ── 24-Hour Instagram Stories API ──
export const StoryAPI = {
  createStory: async (formData) => {
    const res = await apiClient.post('/stories', formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
    });
    return res.data;
  },
  getActiveStories: async (lat, lng, radius = 10000) => {
    let url = '/stories/active';
    if (lat && lng) {
      url += `?lat=${lat}&lng=${lng}&radius=${radius}`;
    }
    const res = await apiClient.get(url);
    return res.data;
  },
  getVendorStories: async (vendorId) => {
    const res = await apiClient.get(`/stories/vendor/${vendorId}`);
    return res.data;
  },
  getMyStories: async () => {
    const res = await apiClient.get('/stories/my');
    return res.data;
  },
  recordStoryView: async (storyId) => {
    const res = await apiClient.post(`/stories/${storyId}/view`);
    return res.data;
  },
  getStoryViewers: async (storyId) => {
    const res = await apiClient.get(`/stories/${storyId}/viewers`);
    return res.data;
  },
  deleteStory: async (storyId) => {
    const res = await apiClient.delete(`/stories/${storyId}`);
    return res.data;
  },
};

// ── Support & FAQ Service ──
export const SupportAPI = {
  getFaqs: async (target = 'all', category = 'All', search = '') => {
    const params = new URLSearchParams();
    if (target && target !== 'all') params.append('target', target);
    if (category && category !== 'All') params.append('category', category);
    if (search) params.append('search', search);
    const res = await apiClient.get(`/support/faqs?${params.toString()}`);
    return res.data;
  },
  getConfig: async () => {
    const res = await apiClient.get('/support/config');
    return res.data;
  },
};

// ── Order & Delivery Service (Direct UPI Intent & Product-Level Cashback) ──
export const OrderAPI = {
  // The bill for a cart, priced by the server exactly as the order will be.
  getQuote: async (data) => (await apiClient.post('/orders/quote', data, { timeout: 8000 })).data,
  verifyRazorpayPayment: async (orderId, data) => (await apiClient.post(`/orders/${orderId}/razorpay/verify`, data)).data,
  abandonRazorpayPayment: async (orderId) => (await apiClient.post(`/orders/${orderId}/razorpay/abandon`)).data,
  getRazorpayCheckout: async (orderId) => (await apiClient.get(`/orders/${orderId}/razorpay/checkout`)).data,
  createOrder: async (data) => {
    const res = await apiClient.post('/orders', data);
    return res.data;
  },
  verifyOrderUpi: async (orderId, utr) => {
    const res = await apiClient.post(`/orders/${orderId}/verify-upi`, { utr });
    return res.data;
  },
  // Store: did the UPI payment the customer reported arrive?
  answerUpiPayment: async (orderId, received) =>
    (await apiClient.post(`/orders/${orderId}/upi-payment`, { received })).data,
  getMyOrders: async (params = {}) => {
    const res = await apiClient.get('/orders/my-orders', { params });
    return res.data;
  },
  getOrderById: async (id) => {
    const res = await apiClient.get(`/orders/${id}`);
    return res.data;
  },
  getCancelPreview: async (orderId) => (await apiClient.get(`/orders/${orderId}/cancel-preview`)).data,
  cancelOrder: async (orderId, reason, acceptedCharge = 0) =>
    (await apiClient.post(`/orders/${orderId}/cancel`, { reason, acceptedCharge })).data,

  // ── Returns ──
  // Customer
  getReturnEligibility: async (orderId) => (await apiClient.get(`/returns/order/${orderId}/eligibility`)).data,
  uploadReturnProofImages: async (files) => {
    const formData = new FormData();
    (files || []).slice(0, 3).forEach((file) => {
      formData.append('returnProof', file);
    });
    return (
      await apiClient.post('/returns/upload-proof', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      })
    ).data;
  },
  createReturn: async (orderId, payload) => (await apiClient.post(`/returns/order/${orderId}`, payload)).data,
  getMyReturns: async () => (await apiClient.get('/returns/my')).data,
  getReturnById: async (returnId) => (await apiClient.get(`/returns/${returnId}`)).data,
  cancelReturn: async (returnId, reason) => (await apiClient.patch(`/returns/${returnId}/cancel`, { reason })).data,
  // Home pickup is chargeable: createReturn returns a pickupFeeCheckout for the
  // Razorpay sheet, and this confirms it once the customer has paid.
  getReturnPickupFeeCheckout: async (returnId) =>
    (await apiClient.get(`/returns/${returnId}/pickup-fee/checkout`)).data,
  verifyReturnPickupFee: async (returnId, payload) =>
    (await apiClient.post(`/returns/${returnId}/pickup-fee/verify`, payload)).data,
  // Abandon an unpaid pickup charge and drop the item at the store for free.
  switchReturnToStore: async (returnId) =>
    (await apiClient.patch(`/returns/${returnId}/switch-to-store`)).data,
  // Seller / admin
  listReturns: async (params = {}) => (await apiClient.get('/returns', { params })).data,
  // Seller: returns awaiting their action (menu badge)
  getSellerReturnCount: async () => (await apiClient.get('/returns/seller/pending-count')).data,
  getReturnRiders: async () => (await apiClient.get('/returns/riders')).data,
  approveReturn: async (returnId, note) => (await apiClient.patch(`/returns/${returnId}/approve`, { note })).data,
  rejectReturn: async (returnId, reason) => (await apiClient.patch(`/returns/${returnId}/reject`, { reason })).data,
  assignReturnRider: async (returnId, riderId) =>
    (await apiClient.post(`/returns/${returnId}/assign-rider`, { riderId })).data,
  // In-store drop-off: the seller books the item in at the counter against the
  // code the customer reads out. Stands in for the entire rider leg.
  receiveReturnInStore: async (returnId, payload) =>
    (await apiClient.post(`/returns/${returnId}/receive-in-store`, payload)).data,
  qualityCheckReturn: async (returnId, payload) =>
    (await apiClient.post(`/returns/${returnId}/quality-check`, payload)).data,
  // Admin only: { method: 'WALLET' | 'UPI' | 'BANK', transactionReference, note }
  processReturnRefund: async (returnId, payload = {}) => (await apiClient.post(`/returns/${returnId}/refund`, payload)).data,
  // Orders paid straight to the seller: they refund at the counter by UPI or
  // cash, and record it here. No ZeeBac wallet credit, no gateway refund.
  recordSellerDirectRefund: async (returnId, payload) =>
    (await apiClient.post(`/returns/${returnId}/seller-refund`, payload)).data,
  // Rider
  getRiderReturns: async () => (await apiClient.get('/returns/rider/assigned')).data,
  riderPickupReturn: async (returnId, payload) =>
    (await apiClient.post(`/returns/${returnId}/rider/pickup`, payload)).data,
  // The rider's NOT_SAME verdict: the item shown is not the item the customer
  // photographed, so nothing is collected and nobody is charged.
  riderRejectReturnPickup: async (returnId, payload) =>
    (await apiClient.post(`/returns/${returnId}/rider/not-same`, payload)).data,
  riderHandoverReturn: async (returnId, payload) =>
    (await apiClient.post(`/returns/${returnId}/rider/handover`, payload)).data,
  getOrderProductReviews: async (orderId) =>
    (await apiClient.get(`/orders/${orderId}/product-reviews`)).data,
  submitProductReview: async (orderId, payload) =>
    (await apiClient.post(`/orders/${orderId}/product-reviews`, payload)).data,
  submitOrderFeedback: async (orderId, feedbackData) => {
    const res = await apiClient.post(`/orders/${orderId}/feedback`, feedbackData);
    return res.data;
  },
  getVendorOrders: async (params = {}) => {
    const res = await apiClient.get('/orders/vendor/list', { params });
    return res.data;
  },
  assignRider: async (orderId, riderData) => {
    const res = await apiClient.patch(`/orders/${orderId}/assign-rider`, riderData);
    return res.data;
  },
  updateOrderStatus: async (orderId, statusData) => {
    const res = await apiClient.patch(`/orders/${orderId}/status`, statusData);
    return res.data;
  },
  rateRiderByVendor: async (orderId, ratingData) => {
    const res = await apiClient.post(`/orders/${orderId}/rate-rider`, ratingData);
    return res.data;
  },
  // Store pickup in-store billing
  generateStoreBill: async (orderId) => {
    const res = await apiClient.post(`/orders/${orderId}/store-bill`);
    return res.data;
  },
  confirmStoreBillPayment: async (orderId, data) => {
    const res = await apiClient.post(`/orders/${orderId}/store-bill/confirm`, data);
    return res.data;
  },
  createVendorCashbackReserveUpiIntent: async (amount) => {
    const res = await apiClient.post('/orders/vendor/cashback-reserve/upi-intent', { amount });
    return res.data;
  },
  claimVendorCashbackReserveUpi: async (utr, amount) => {
    const res = await apiClient.post('/orders/vendor/cashback-reserve/claim-upi', { utr, amount });
    return res.data;
  },
  startPicking: async (orderId, data = {}) => {
    const res = await apiClient.post(`/orders/${orderId}/start-picking`, data);
    return res.data;
  },
  pickOrderItem: async (orderId, data) => {
    const res = await apiClient.post(`/orders/${orderId}/pick-item`, data);
    return res.data;
  },
  finishPacking: async (orderId, data = {}) => {
    const res = await apiClient.post(`/orders/${orderId}/finish-packing`, data);
    return res.data;
  },
};

// ─── B2B (Manufacturer to Wholesaler & Barcode Billing) API ───
export const B2BAPI = {
  searchProducts: async (params) => {
    const res = await apiClient.get('/b2b/products/search', { params });
    return res.data;
  },
  searchBuyers: async (params) => {
    const res = await apiClient.get('/b2b/buyers/search', { params });
    return res.data;
  },
  getDashboardStats: async () => {
    const res = await apiClient.get('/b2b/dashboard-stats');
    return res.data;
  },
  // Supplier discovery for a retailer looking to restock.
  searchSuppliers: async (params) => {
    const res = await apiClient.get('/b2b/suppliers/search', { params });
    return res.data;
  },
  // Buyer-initiated: order stock from a supplier's catalogue. Payment is a
  // direct UPI intent to that supplier, with no platform settlement.
  createPurchaseOrder: async (data) => {
    const res = await apiClient.post('/b2b/purchase-orders', data);
    return res.data;
  },
  createInvoice: async (data) => {
    const res = await apiClient.post('/b2b/invoices', data);
    return res.data;
  },
  verifyAndTransferStock: async (invoiceId, data) => {
    const res = await apiClient.post(`/b2b/invoices/${invoiceId}/verify-and-transfer`, data);
    return res.data;
  },
  getSellerInvoices: async (params) => {
    const res = await apiClient.get('/b2b/invoices/seller', { params });
    return res.data;
  },
  getBuyerInvoices: async (params) => {
    const res = await apiClient.get('/b2b/invoices/buyer', { params });
    return res.data;
  },
  getRepurchaseProducts: async () => {
    const res = await apiClient.get('/b2b/repurchase-products');
    return res.data;
  },
  getInvoiceById: async (id) => {
    const res = await apiClient.get(`/b2b/invoices/${id}`);
    return res.data;
  },
  getStockLedger: async (params) => {
    const res = await apiClient.get('/b2b/stock-ledger', { params });
    return res.data;
  },
  recordStockPutaway: async (data) => {
    const res = await apiClient.post('/b2b/putaway', data);
    return res.data;
  },
  recordStockAudit: async (data) => {
    const res = await apiClient.post('/b2b/audit', data);
    return res.data;
  },
  getAdminInvoices: async (params) => {
    const res = await apiClient.get('/b2b/admin/invoices', { params });
    return res.data;
  },
  getAdminStockLedger: async (params) => {
    const res = await apiClient.get('/b2b/admin/stock-ledger', { params });
    return res.data;
  },
  getAdminSupplyChainCatalogue: async (params) => {
    const res = await apiClient.get('/b2b/admin/catalogue-ownership', { params });
    return res.data;
  },
};

// ─── Delivery Partner (Rider) API ───
export const DeliveryAPI = {
  pushTest: async () => (await apiClient.post('/delivery/push-test')).data,
  // Updates page: admin announcements / stories / videos + rider notifications
  getUpdatesFeed: async () => (await apiClient.get('/delivery/updates')).data,
  getNotifications: async (page = 1) => (await apiClient.get('/delivery/notifications', { params: { page } })).data,
  markNotificationRead: async (id) => (await apiClient.patch(`/delivery/notifications/${id}/read`)).data,
  markAllNotificationsRead: async () => (await apiClient.post('/delivery/notifications/read-all')).data,
  saveFcmToken: async (token) => (await apiClient.post('/delivery/fcm-token', { token })).data,
  checkPhone: async (phone) => {
    const res = await apiClient.get(`/delivery/check-phone?phone=${encodeURIComponent(phone)}`);
    return res.data;
  },
  register: async (data) => {
    const res = await apiClient.post('/delivery/register', data);
    return res.data;
  },
  login: async (data) => {
    const res = await apiClient.post('/delivery/login', data);
    return res.data;
  },
  getProfile: async () => {
    const res = await apiClient.get('/delivery/profile');
    return res.data;
  },
  updateProfile: async (data) => {
    const res = await apiClient.patch('/delivery/profile', data);
    return res.data;
  },
  getDeletionEligibility: async () => (await apiClient.get('/delivery/profile/deletion-eligibility')).data,
  deleteAccount: async (body) => (await apiClient.delete('/delivery/profile', { data: body })).data,
  toggleAvailability: async (data) => {
    const res = await apiClient.patch('/delivery/availability', data);
    return res.data;
  },
  updateLocation: async (data) => {
    const res = await apiClient.patch('/delivery/location', data);
    return res.data;
  },
  getOrders: async () => {
    const res = await apiClient.get('/delivery/orders');
    return res.data;
  },
  acceptOrder: async (id) => {
    const res = await apiClient.post(`/delivery/orders/${id}/accept`);
    return res.data;
  },
  updateOrderStatus: async (id, data) => {
    const isFormData = typeof FormData !== 'undefined' && data instanceof FormData;
    const res = await apiClient.patch(`/delivery/orders/${id}/status`, data, {
      headers: isFormData ? { 'Content-Type': 'multipart/form-data' } : undefined,
    });
    return res.data;
  },
  getHistory: async (params) => {
    const res = await apiClient.get('/delivery/history', { params });
    return res.data;
  },
  getStatus: async () => {
    const res = await apiClient.get('/delivery/status');
    return res.data;
  },
  resubmit: async (data) => {
    const res = await apiClient.post('/delivery/resubmit', data);
    return res.data;
  },
  returnParcelToStore: async (id, otp) => {
    const res = await apiClient.post(`/delivery/orders/${id}/return-to-store`, { otp });
    return res.data;
  },
  rejectOrder: async (id, reason) => {
    const res = await apiClient.post(`/delivery/orders/${id}/reject`, { reason });
    return res.data;
  },
  getEarnings: async () => {
    const res = await apiClient.get('/delivery/earnings');
    return res.data;
  },
  getPayoutConfig: async () => {
    const res = await apiClient.get('/delivery/payout-config');
    return res.data;
  },
  withdraw: async (data) => {
    const res = await apiClient.post('/delivery/withdraw', data);
    return res.data;
  },
  depositCash: async (data) => {
    const res = await apiClient.post('/delivery/deposit-cash', data);
    return res.data;
  },
  getCashDeposits: async () => (await apiClient.get('/delivery/cash-deposits')).data,
  logout: async () => {
    // Pass this device's push token so the server stops sending pushes here after logout
    const fcmToken = localStorage.getItem('zeebac_delivery_fcm_token') || undefined;
    const res = await apiClient.post('/delivery/logout', { fcmToken });
    localStorage.removeItem('zeebac_delivery_fcm_token');
    return res.data;
  },
  getZones: async (params) => {
    const res = await apiClient.get('/delivery/zones', { params });
    return res.data;
  },
  detectWorkingZone: async (coords) => (await apiClient.post('/delivery/zone/detect', coords)).data,
  updateWorkingZone: async (data) => {
    const res = await apiClient.put('/delivery/zone', data);
    return res.data;
  },
  getGigs: async (params) => {
    const res = await apiClient.get('/delivery/gigs', { params });
    return res.data;
  },
  bookGig: async (data) => {
    const res = await apiClient.post('/delivery/gigs/book', data);
    return res.data;
  },
  cancelGig: async (gigId) => {
    const res = await apiClient.post(`/delivery/gigs/${gigId}/cancel`);
    return res.data;
  },
  checkInGig: async (gigId) => {
    const res = await apiClient.post(`/delivery/gigs/${gigId}/check-in`);
    return res.data;
  },
};

// ── Dark Store / Warehouse Putaway Service ──
export const PutawayAPI = {
  getTasks: async (params) => {
    const res = await apiClient.get('/vendor/putaway/tasks', { params });
    return res.data;
  },
  scanItem: async (data) => {
    const res = await apiClient.post('/vendor/putaway/scan-item', data);
    return res.data;
  },
  verifyBin: async (data) => {
    const res = await apiClient.post('/vendor/putaway/verify-bin', data);
    return res.data;
  },
  confirmPutaway: async (data) => {
    const res = await apiClient.post('/vendor/putaway/confirm', data);
    return res.data;
  },
  createTask: async (data) => {
    const res = await apiClient.post('/vendor/putaway/tasks', data);
    return res.data;
  },
  cancelTask: async (taskId, reason = '') => {
    const res = await apiClient.post(`/vendor/putaway/tasks/${taskId}/cancel`, { reason });
    return res.data;
  },
  getDarkStoreBins: async () => {
    const res = await apiClient.get('/vendor/putaway/bins');
    return res.data;
  },
  getAdminTelemetry: async (params) => {
    const res = await apiClient.get('/putaway/admin/telemetry', { params });
    return res.data;
  },
};



