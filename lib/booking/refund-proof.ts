import { isCashMethod } from "./payment-method";

export type RefundProofRecord = { refund_id: string; status: string; payout_method: string | null; proof_path: string | null };

export function canViewRefundTransferProof(refund: RefundProofRecord, method?: { name: string; type: string } | null): boolean {
  if (refund.status !== "refunded" || !refund.payout_method?.trim() || !method || isCashMethod(method)) return false;
  return Boolean(refund.proof_path?.startsWith(`${refund.refund_id}/`) && !refund.proof_path.includes("..") && !refund.proof_path.includes("\\"));
}
