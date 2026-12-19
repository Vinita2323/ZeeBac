import jwt from 'jsonwebtoken';
import logger from '../utils/logger.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import DeliveryPartner from '../models/DeliveryPartner.js';
import { buildVendorSuspendedPayload } from '../utils/vendorSuspension.util.js';

// Protect routes — verify accessToken
export const protect = async (req, res, next) => {
  try {
    let token;
    const authHeader = req.headers.authorization || req.headers.Authorization;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }

    if (!token) {
      logger.warn(`[protect middleware] No token provided`);
      return res.status(401).json({ success: false, message: 'Not authorized, no token' });
    }

    const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
    req.user = {
      ...decoded,
      _id: decoded.id || decoded._id,
      id: decoded.id || decoded._id
    };

    // Access tokens live for 30 days, so a deleted / deactivated account must be
    // rejected here rather than waiting for the token to expire.
    const DeletableModel = decoded.role === 'delivery_partner' ? DeliveryPartner
      : decoded.role === 'customer' ? User : null;
    if (DeletableModel) {
      let gone = false;
      try {
        gone = await DeletableModel.exists({
          _id: req.user.id,
          'accountDeletion.status': { $in: ['PENDING', 'DELETED'] },
        });
      } catch (lookupErr) {
        logger.warn(`[protect middleware] deletion check skipped: ${lookupErr.message}`);
      }
      if (gone) {
        return res.status(401).json({ success: false, code: 'ACCOUNT_DELETED', message: 'This account has been deleted' });
      }
    }
    next();
  } catch (error) {
    logger.error(`[protect middleware] Token failed: ${error.message}`);
    return res.status(401).json({ success: false, message: 'Not authorized, token failed' });
  }
};

// Optional auth — extracts user if token provided, but doesn't block if missing
export const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || req.headers.Authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
      req.user = {
        ...decoded,
        _id: decoded.id || decoded._id,
        id: decoded.id || decoded._id,
      };
    }
    next();
  } catch (_) {
    next();
  }
};

// Role guard
export const requireRole = (...roles) => {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authorized' });
    }

    // Direct match or Super Admin / Admin bypass
    if (roles.includes(req.user.role) || req.user.role === 'super_admin' || req.user.role === 'admin') {
      return next();
    }

    // Fallback: If 'vendor' role is required, verify if req.user is a Vendor in DB
    if (roles.includes('vendor')) {
      try {
        let vendor = await Vendor.findById(req.user.id);
        if (!vendor && req.user.phone) {
          vendor = await Vendor.findOne({ phone: req.user.phone });
        }
        if (!vendor && req.user.id) {
          const u = await User.findById(req.user.id).select('phone');
          if (u?.phone) {
            vendor = await Vendor.findOne({ phone: u.phone });
          }
        }
        if (vendor) {
          req.user.role = 'vendor';
          req.user.id = vendor._id.toString();
          req.user._id = vendor._id;
          req.user.zeebacId = vendor.zeebacId;
          req.vendor = vendor;
          return next();
        }
      } catch (e) {
        logger.error(`[requireRole vendor fallback] error: ${e.message}`);
      }
    }

    // Fallback: If 'customer' role is required, verify if req.user is a Customer in DB
    if (roles.includes('customer')) {
      try {
        let cust = await User.findById(req.user.id);
        if (!cust && req.user.phone) {
          cust = await User.findOne({ phone: req.user.phone });
        }
        if (!cust && req.user.id) {
          const v = await Vendor.findById(req.user.id).select('phone');
          if (v?.phone) {
            cust = await User.findOne({ phone: v.phone });
          }
        }
        if (cust) {
          req.user.role = 'customer';
          req.user.id = cust._id.toString();
          req.user._id = cust._id;
          req.user.zeebacId = cust.zeebacId;
          return next();
        }
      } catch (e) {
        logger.error(`[requireRole customer fallback] error: ${e.message}`);
      }
    }

    logger.warn(`[requireRole] Access denied for user ${req.user?.id}. Required: ${roles}, Got: ${req.user?.role}`);
    return res.status(403).json({ success: false, message: 'Access denied: insufficient permissions' });
  };
};

// Admin Sub-Permission Guard (Super Admin bypasses all checks)
export const requirePermission = (permission) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authorized' });
    }
    if (req.user.role === 'super_admin') {
      return next();
    }
    if (req.user.role === 'admin' && req.user.permissions && req.user.permissions.includes(permission)) {
      return next();
    }
    // If no explicit permissions array set on JWT, default admin role is granted access
    if (req.user.role === 'admin' && (!req.user.permissions || req.user.permissions.length === 0)) {
      return next();
    }
    logger.warn(`[requirePermission] Access denied for admin ${req.user.id}. Required permission: ${permission}`);
    return res.status(403).json({ success: false, message: `Access denied: missing ${permission} permission` });
  };
};

// Blocks vendors whose onboarding application isn't yet approved from reaching
// trading/dashboard functionality (profile + application endpoints stay open —
// see vendor.routes.js for which routes this is applied to).
export const requireApprovedVendor = async (req, res, next) => {
  try {
    const vendor = await Vendor.findById(req.user.id).select('status applicationStatus suspensionReason suspendedAt');
    if (!vendor) {
      return res.status(404).json({ success: false, message: 'Vendor not found' });
    }
    if (vendor.status === 'Suspended') {
      return res.status(403).json({
        ...buildVendorSuspendedPayload(vendor),
        applicationStatus: vendor.applicationStatus,
      });
    }
    if (vendor.status !== 'Verified') {
      return res.status(403).json({
        success: false,
        message: 'Your vendor application is not yet approved.',
        applicationStatus: vendor.applicationStatus,
        status: vendor.status,
      });
    }
    next();
  } catch (error) {
    logger.error(`[requireApprovedVendor] ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// POS Bill Creation Guard — requires vendor JWT or valid POS API key
export const authenticatePosOrVendor = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || req.headers.Authorization;
    const posKey = req.headers['x-pos-key'] || req.headers['x-api-key'] || req.query?.apiKey;

    // 1. Check Bearer JWT Token
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
      req.user = {
        ...decoded,
        _id: decoded.id || decoded._id,
        id: decoded.id || decoded._id,
      };

      if (req.user.role !== 'vendor' && req.user.role !== 'admin' && req.user.role !== 'super_admin') {
        logger.warn(`[authenticatePosOrVendor] Forbidden role: ${req.user.role}`);
        return res.status(403).json({ success: false, message: 'Access denied: only vendors or POS clients can create bills' });
      }

      if (req.user.role === 'vendor') {
        const vendor = await Vendor.findById(req.user.id);
        if (!vendor) {
          return res.status(404).json({ success: false, message: 'Authenticated vendor not found' });
        }
        req.vendor = vendor;
        req.user.zeebacId = vendor.zeebacId;
      }
      return next();
    }

    // 2. Check POS API Key
    const configuredPosKey = process.env.POS_API_KEY;
    if (posKey && configuredPosKey && posKey === configuredPosKey) {
      req.isPosApiKey = true;
      return next();
    }

    logger.warn(`[authenticatePosOrVendor] Unauthorized attempt to create POS bill`);
    return res.status(401).json({
      success: false,
      message: 'Not authorized: POS bill creation requires vendor authentication or valid POS API key',
    });
  } catch (error) {
    logger.error(`[authenticatePosOrVendor] ${error.message}`);
    return res.status(401).json({ success: false, message: 'Not authorized, authentication failed' });
  }
};
