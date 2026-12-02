import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { uuidPattern } from "@/lib/booking/reservation-edit";
import { canViewRefundTransferProof } from "@/lib/booking/refund-proof";

export async function GET(request: Request) {
  const json = (message: string, status: number) => NextResponse.json({ message }, { status, headers: { "Cache-Control": "private, no-store" } });
  const id = new URL(request.url).searchParams.get("refundId") ?? "";
  if (!uuidPattern.test(id)) return json("Choose a valid refund.", 400);
  try {
    const client = await createClient();
    const { data: { user }, error: authError } = await client.auth.getUser();
    if (authError || !user) return json("Sign in to view your refund transfer proof.", 401);
    const { data: refund, error } = await client.from("refund_requests")
      .select("refund_id,status,payout_method,proof_path,reservations!inner(guest_id)")
      .eq("refund_id", id).eq("guest_id", user.id).eq("reservations.guest_id", user.id).maybeSingle();
    if (error) return json("Unable to load your refund transfer proof. Please retry.", 503);
    if (!refund) return json("Refund transfer proof not found for this account.", 404);
    const { data: method, error: methodError } = await client.from("payment_methods").select("name,type").eq("name", refund.payout_method ?? "").maybeSingle();
    if (methodError) return json("Unable to check the refund payment method. Please retry.", 503);
    if (!canViewRefundTransferProof(refund, method)) return json("Transfer proof is available only for completed online refunds with recorded proof.", 404);
    const { data: signed, error: signError } = await createAdminClient().storage.from("refund-proofs").createSignedUrl(refund.proof_path!, 300);
    if (signError || !signed?.signedUrl) return json("Unable to open the transfer proof. Please retry or contact the resort.", 503);
    const response = NextResponse.redirect(signed.signedUrl, 302);
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  } catch { return json("Unable to open your refund transfer proof. Please retry.", 503); }
}
