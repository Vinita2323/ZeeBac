import logger from './logger.js';

/**
 * The fixed OTP used while USE_DEFAULT_OTP is on.
 *
 * One switch for every panel — customer, vendor, rider, admin, bank-account
 * verification and the rider's pickup/delivery handover codes. Previously each
 * of those decided for itself, and several also required NODE_ENV to not be
 * 'production', so on a deployed server with NODE_ENV=production the flag was
 * silently ignored and '1234' came back as "Invalid OTP" — then "Too many
 * attempts" after three tries.
 *
 * It is driven by the flag alone now, so turning it on works wherever the
 * server runs. That is a deliberate trade: while it is on, anyone who knows a
 * phone number can sign in as that account. assertTestOtpSafe() logs a loud
 * banner at boot so it can never be on in production unnoticed.
 */
export const TEST_OTP = '1234';

export const isTestOtpEnabled = () => process.env.USE_DEFAULT_OTP === 'true';

/** True when the supplied code is the test code and the test code is enabled. */
export const isTestOtp = (otp) => isTestOtpEnabled() && String(otp || '').trim() === TEST_OTP;

/** Called once at boot. Warns rather than exits: it is a testing aid, not a misconfiguration. */
export const assertTestOtpSafe = ({ log = logger } = {}) => {
  if (!isTestOtpEnabled()) return;
  const where = process.env.NODE_ENV === 'production' ? 'PRODUCTION' : process.env.NODE_ENV || 'development';
  log.warn('================================================================');
  log.warn(`  USE_DEFAULT_OTP is ON in ${where}.`);
  log.warn(`  Every OTP in every panel is "${TEST_OTP}" and no SMS is sent.`);
  log.warn('  Anyone who knows a phone number can sign in as that account.');
  log.warn('  Set USE_DEFAULT_OTP=false before taking real users.');
  log.warn('================================================================');
};

export default { TEST_OTP, isTestOtpEnabled, isTestOtp, assertTestOtpSafe };
