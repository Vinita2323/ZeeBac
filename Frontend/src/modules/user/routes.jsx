import { Routes, Route, Outlet, useLocation } from 'react-router-dom';
import SplashScreen from './pages/SplashScreen';
import LocationPermissionScreen from './pages/LocationPermissionScreen';
import HomeScreen from './pages/HomeScreen';
import ExploreScreen from './pages/ExploreScreen';
import VendorDetailScreen from './pages/VendorDetailScreen';
import ProductDetailScreen from './pages/ProductDetailScreen';
import CreateTransactionScreen from './pages/CreateTransactionScreen';
import TransactionSuccessScreen from './pages/TransactionSuccessScreen';
import WalletScreen from './pages/WalletScreen';
import WalletPassbookScreen from './pages/WalletPassbookScreen';
import RequestCashbackScreen from './pages/RequestCashbackScreen';
import RequestDetailsScreen from './pages/RequestDetailsScreen';
import ProfileScreen from './pages/ProfileScreen';
import ScanQRScreen from './pages/ScanQRScreen';
import FindVendorScreen from './pages/FindVendorScreen';
import PayVendorScreen from './pages/PayVendorScreen';
import ChatScreen from './pages/ChatScreen';
import ApplyLoanScreen from './pages/ApplyLoanScreen';
import NotificationsScreen from './pages/NotificationsScreen';
import BnplScreen from './pages/BnplScreen';
import CartScreen from './pages/CartScreen';
import OrdersScreen from './pages/OrdersScreen';
import OrderTrackingScreen from './pages/OrderTrackingScreen';
import OrderPlacedScreen from './pages/OrderPlacedScreen';
import WishlistScreen from './pages/WishlistScreen';
import ProtectedRoute from '../auth/components/ProtectedRoute';

export default function UserRoutes() {
  return (
    <Routes>
      {/* Public Routes */}
      <Route path="/" element={<SplashScreen />} />
      <Route path="/location-permission" element={<LocationPermissionScreen />} />

      {/* Protected Customer Routes */}
      <Route element={<ProtectedRoute allowedRole="customer"><RouteWrapper /></ProtectedRoute>}>
        <Route path="/home" element={<HomeScreen />} />
        <Route path="/explore" element={<ExploreScreen />} />
        <Route path="/vendor-detail" element={<VendorDetailScreen />} />
        <Route path="/product/:productId" element={<ProductDetailScreen />} />
        <Route path="/chat" element={<ChatScreen />} />
        <Route path="/create-transaction" element={<CreateTransactionScreen />} />
        <Route path="/transaction-success" element={<TransactionSuccessScreen />} />
        <Route path="/wallet" element={<WalletScreen />} />
        <Route path="/passbook" element={<WalletPassbookScreen />} />
        <Route path="/wallet/passbook" element={<WalletPassbookScreen />} />
        <Route path="/bills" element={<WalletPassbookScreen initialTab="Bills" />} />
        <Route path="/invoices" element={<WalletPassbookScreen initialTab="Bills" />} />
        <Route path="/request-cashback" element={<RequestCashbackScreen />} />
        <Route path="/request/:id" element={<RequestDetailsScreen />} />
        <Route path="/profile" element={<ProfileScreen />} />
        <Route path="/profile/:section" element={<ProfileScreen />} />
        <Route path="/refer-earn" element={<ProfileScreen forcedSection="refer-earn" />} />
        <Route path="/scan" element={<ScanQRScreen />} />
        <Route path="/find-vendor" element={<FindVendorScreen />} />
        <Route path="/pay-vendor" element={<PayVendorScreen />} />
        <Route path="/apply-loan" element={<ApplyLoanScreen />} />
        <Route path="/bnpl" element={<BnplScreen />} />
        <Route path="/cart" element={<CartScreen />} />
        <Route path="/orders" element={<OrdersScreen />} />
        <Route path="/order-placed/:orderId" element={<OrderPlacedScreen />} />
        <Route path="/orders/:orderId" element={<OrderTrackingScreen />} />
        <Route path="/my-orders" element={<OrdersScreen />} />
        <Route path="/my-orders/:orderId" element={<OrderTrackingScreen />} />
        <Route path="/wishlist" element={<WishlistScreen />} />
        <Route path="/favorites" element={<WishlistScreen />} />
        <Route path="/notifications" element={<NotificationsScreen />} />
      </Route>
    </Routes>
  );
}

// Wraps nested routes and fades each page in on navigation (keyed by path)
function RouteWrapper() {
  const location = useLocation();
  return (
    <div key={location.pathname} className="page-fade-in">
      <Outlet />
    </div>
  );
}
