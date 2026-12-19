import { Routes, Route, Navigate } from 'react-router-dom';
import VendorLayout from './components/common/VendorLayout';
import useAuthStore from '../../store/useAuthStore';
import VendorApplicationRoutes from './pages/onboarding/VendorApplicationRoutes';

// Pages
import DashboardPage from './pages/DashboardPage';
import TransactionsPage from './pages/TransactionsPage';
import WalletPage from './pages/WalletPage';
import PassbookPage from './pages/PassbookPage';
import SettlementPage from './pages/SettlementPage';
import CustomersPage from './pages/CustomersPage';
import ProfilePage from './pages/ProfilePage';
import RatingsPage from './pages/RatingsPage';
import NotificationsPage from './pages/NotificationsPage';
import ChatPage from './pages/ChatPage';
import VendorScanCustomerScreen from './pages/VendorScanCustomerScreen';
import VendorLogTransactionScreen from './pages/VendorLogTransactionScreen';
import StorefrontPage from './pages/StorefrontPage';
import ProductsPage from './pages/ProductsPage';
import InventoryPage from './pages/InventoryPage';
import RequestsPage from './pages/RequestsPage';
import VendorOrderDetailPage from './pages/VendorOrderDetailPage';
import VendorReturnsPage from './pages/VendorReturnsPage';
import SupportPage from './pages/SupportPage';
import VendorSubscriptionPage from './pages/VendorSubscriptionPage';
import VendorLoanPage from './pages/VendorLoanPage';
import MerchantPaymentPage from './pages/MerchantPaymentPage';
import B2BBillingPage from './pages/B2BBillingPage';
import SupplierStorePage from './pages/SupplierStorePage';
import GSTTaxPage from './pages/GSTTaxPage';
import VendorPutawayPage from './pages/VendorPutawayPage';

export default function VendorRoutes() {
  const vendorUser = useAuthStore((s) => s.vendorUser) || (() => {
    try {
      const raw = localStorage.getItem('zeebac_vendor_user');
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  })();
  const currentUserStatus = useAuthStore((s) => s.currentUser?.status);
  const status = vendorUser?.status || currentUserStatus;

  // A vendor whose application isn't yet approved never reaches the real
  // dashboard — they only see their application status/rejection/resubmit flow.
  // However, they can visit the subscription page when onboarding is approved.
  if (status !== 'Verified') {
    return (
      <Routes>
        <Route path="application/*" element={<VendorApplicationRoutes />} />
        <Route path="onboarding/*" element={<VendorApplicationRoutes />} />
        <Route path="subscription" element={<VendorSubscriptionPage standalone />} />
        <Route path="subscriptions" element={<VendorSubscriptionPage standalone />} />
        <Route path="*" element={<Navigate to="application" replace />} />
      </Routes>
    );
  }

  return (
    <Routes>
      {/* Full screen routes outside layout */}
      <Route path="scan-customer" element={<VendorScanCustomerScreen />} />
      
      {/* Routes inside layout */}
      <Route path="*" element={
        <VendorLayout>
          <Routes>
            <Route path="/" element={<DashboardPage />} />
            <Route path="dashboard" element={<DashboardPage />} />
            <Route path="subscription" element={<VendorSubscriptionPage />} />
            <Route path="subscriptions" element={<VendorSubscriptionPage />} />
            <Route path="merchant-payment" element={<MerchantPaymentPage />} />
            <Route path="transactions" element={<TransactionsPage />} />
            <Route path="wallet" element={<WalletPage />} />
            <Route path="passbook" element={<PassbookPage />} />
            <Route path="settlements" element={<SettlementPage />} />
            <Route path="customers" element={<CustomersPage />} />
            <Route path="profile" element={<ProfilePage />} />
            <Route path="documents" element={<ProfilePage openDocs={true} />} />
            <Route path="kyc" element={<ProfilePage openDocs={true} />} />
            <Route path="verification" element={<ProfilePage openDocs={true} />} />
            <Route path="ratings" element={<RatingsPage />} />
            <Route path="reviews" element={<RatingsPage />} />
            <Route path="notifications" element={<NotificationsPage />} />
            <Route path="chat" element={<ChatPage />} />
            <Route path="log-transaction" element={<VendorLogTransactionScreen />} />
            <Route path="requests" element={<RequestsPage />} />
            <Route path="requests/:orderId" element={<VendorOrderDetailPage />} />
            <Route path="orders" element={<RequestsPage />} />
            <Route path="orders/:orderId" element={<VendorOrderDetailPage />} />
            <Route path="returns" element={<VendorReturnsPage />} />
            <Route path="storefront" element={<StorefrontPage />} />
            <Route path="products" element={<ProductsPage />} />
            <Route path="inventory" element={<InventoryPage />} />
            <Route path="putaway" element={<VendorPutawayPage />} />
            <Route path="billing" element={<B2BBillingPage />} />
            <Route path="pos" element={<B2BBillingPage />} />
            <Route path="gst" element={<GSTTaxPage />} />
            <Route path="gst-tax" element={<GSTTaxPage />} />
            <Route path="tax" element={<GSTTaxPage />} />
            <Route path="b2b-billing" element={<B2BBillingPage />} />
            <Route path="b2b" element={<B2BBillingPage />} />
            {/* Buyer side of B2B: order stock from a supplier's catalogue. */}
            <Route path="buy-stock" element={<SupplierStorePage />} />
            <Route path="support" element={<SupportPage />} />
            <Route path="apply-loan" element={<VendorLoanPage />} />
            <Route path="loans" element={<VendorLoanPage />} />
            <Route path="loan" element={<VendorLoanPage />} />
            <Route path="*" element={<Navigate to="/vendor" replace />} />
          </Routes>
        </VendorLayout>
      } />
    </Routes>
  );
}
