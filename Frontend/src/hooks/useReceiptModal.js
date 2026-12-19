import { useEffect } from 'react';
import useScrollLock from './useScrollLock';

/**
 * For a modal that shows a printable bill: locks the page behind it, and marks
 * <body> so the print stylesheet (index.css, "Receipt modal") prints only the
 * bill. The mark stays for as long as the modal is open, rather than being
 * toggled around window.print(), because on Android print() returns before the
 * preview has been laid out.
 *
 * The modal must be portalled to <body> with the class `receipt-overlay`, and
 * the bill inside it must have the class `receipt-print`.
 */
export default function useReceiptModal(open) {
  useScrollLock(open);
  useEffect(() => {
    if (!open) return undefined;
    document.body.classList.add('receipt-open');
    return () => document.body.classList.remove('receipt-open');
  }, [open]);
}
