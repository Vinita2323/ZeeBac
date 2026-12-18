import logger from './logger.js';

// Sends a 4-digit OTP via SMS India Hub's pushsms gateway.
//
// India requires a DLT-approved template for transactional SMS, so the text
// sent must match the approved template character-for-character (only the
// ##var## placeholders may change). The template lives in
// SMS_INDIA_HUB_TEMPLATE_TEXT so it can be re-approved and updated without a
// code change.
//
// Until the credentials are configured:
//   - in development, the OTP is logged to the server console instead of
//     being sent, so local/dev testing keeps working without a real account.
//   - in production, sending throws instead of silently no-op'ing — an
//     unconfigured SMS provider in production must never look like success.

// The current SendSMS API. The older /vendorsms/pushsms.aspx endpoint takes
// only user+password and has NO DLT template parameter, so the gateway cannot
// match the message to an approved template and rejects it as invalid text.
const DEFAULT_URL = 'https://cloud.smsindiahub.in/api/mt/SendSMS';
const DEFAULT_TEMPLATE =
  'Welcome to the {{APP}} powered by Appzeto.Your OTP for registration is {{OTP}}.BGADEC';

// Fills the DLT template's variables. Keep the surrounding text untouched —
// the gateway rejects any message that drifts from the approved template.
const buildMessage = (otp) => {
  const template = process.env.SMS_INDIA_HUB_TEMPLATE_TEXT || DEFAULT_TEMPLATE;
  return template
    .replace(/\{\{APP\}\}/g, process.env.SMS_INDIA_HUB_APP_NAME || 'ZeeBac')
    .replace(/\{\{OTP\}\}/g, otp)
    .replace(/\{\{MINUTES\}\}/g, process.env.OTP_EXPIRY_MINUTES || '10');
};

export const sendOtpSms = async (phone, otp) => {
  // Matches auth.controller's useTestOtp(): in production the real gateway is
  // always used, so a stale USE_DEFAULT_OTP never silently stops OTP delivery.
  if (process.env.USE_DEFAULT_OTP === 'true' && process.env.NODE_ENV !== 'production') {
    logger.warn(`[OTP] Default OTP mode enabled — OTP for ${phone}: ${otp}`);
    return { delivered: true, dev: true };
  }

  const apiKey = process.env.SMS_INDIA_HUB_API_KEY;
  const senderId = process.env.SMS_INDIA_HUB_SENDER_ID;

  if (!apiKey || !senderId) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'SMS_INDIA_HUB_API_KEY / SMS_INDIA_HUB_SENDER_ID are not configured — cannot send OTP in production'
      );
    }
    logger.warn(`[DEV OTP] SMS India Hub not configured — OTP for ${phone}: ${otp}`);
    return { delivered: false, dev: true };
  }

  const mobile = phone.startsWith('91') ? phone : `91${phone}`;

  const params = new URLSearchParams({
    APIKey: apiKey,
    senderid: senderId,
    channel: 'Trans', // transactional route — OTPs must not go via the promo route
    DCS: '0',
    flashsms: '0',
    number: mobile,
    text: buildMessage(otp),
  });

  // Parameter names are case-sensitive on this gateway.
  const templateId = process.env.SMS_INDIA_HUB_DLT_TEMPLATE_ID;
  if (templateId) params.set('DLTTemplateId', templateId);

  const peId = process.env.SMS_INDIA_HUB_PE_ID;
  if (peId) params.set('PEId', peId);

  const route = process.env.SMS_INDIA_HUB_ROUTE;
  if (route) params.set('route', route);

  const url = process.env.SMS_INDIA_HUB_URL || DEFAULT_URL;
  const timeoutMs = Number(process.env.SMS_INDIA_HUB_TIMEOUT_MS) || 10000;

  let response;
  let body;
  try {
    response = await fetch(`${url}?${params.toString()}`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = await response.text();
  } catch (error) {
    logger.error(`[sendOtpSms] SMS India Hub request failed for ${phone}: ${error.message}`);
    throw new Error('Failed to send OTP SMS');
  }

  // The gateway answers with JSON on success and sometimes with a bare error
  // string, so parse defensively and treat anything that isn't ErrorCode 000
  // as a failure.
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }

  const errorCode = parsed?.ErrorCode ?? parsed?.errorCode;
  const ok = response.ok && (errorCode === undefined ? /success|done/i.test(body) : String(errorCode) === '000');

  if (!ok) {
    // Log the message we sent alongside the gateway's reply: template
    // rejections (ErrorCode 024) can only be diagnosed by comparing our text
    // against the approved DLT template character for character.
    logger.error(
      `[sendOtpSms] SMS India Hub failed for ${phone}: ${body} | sent text: ${JSON.stringify(buildMessage('____'))}`
    );
    throw new Error(parsed?.ErrorMessage || 'Failed to send OTP SMS');
  }

  return { delivered: true, dev: false, jobId: parsed?.JobId };
};
