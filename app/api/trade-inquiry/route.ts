import { NextRequest, NextResponse } from "next/server";
import { getRequestId, logError } from "@/lib/log";
import { isTradeInquiryRateLimited } from "@/lib/trade-inquiry-rate-limit";
import { submitTradeInquiry } from "@/lib/trade-leads";
import {
  handleTradeInquiry,
  type TradeInquiryBody,
} from "@/lib/trade-leads-common";

function getClientIp(req: NextRequest): string {
  const forwardedFor = req.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const firstIp = forwardedFor.split(",")[0]?.trim();
    if (firstIp) return firstIp;
  }

  const realIp = req.headers.get("x-real-ip")?.trim();
  return realIp || "unknown";
}

export async function POST(req: NextRequest) {
  const requestId = getRequestId(req.headers);
  try {
    let body: TradeInquiryBody;
    try {
      body = (await req.json()) as TradeInquiryBody;
    } catch {
      return NextResponse.json(
        { ok: false, error: "Invalid request body." },
        { status: 400 }
      );
    }

    const result = await handleTradeInquiry(
      body,
      { clientIp: getClientIp(req), requestId },
      { isRateLimited: isTradeInquiryRateLimited, submit: submitTradeInquiry }
    );
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    logError("trade_inquiry.unexpected", error, { requestId });
    return NextResponse.json(
      { ok: false, error: "Something went wrong on our end. Please try again." },
      { status: 500 }
    );
  }
}
