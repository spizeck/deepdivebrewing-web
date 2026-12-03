import "server-only";
import { type NextRequest, NextResponse } from "next/server";

export function getBearerToken(req: NextRequest): string | null {
  const authHeader = req.headers.get("authorization") ?? "";
  const [scheme, token] = authHeader.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return null;
  }
  return token;
}

export async function readJsonBodyWithLimit(
  req: NextRequest,
  maxBytes: number
): Promise<
  | { ok: true; value: unknown }
  | { ok: false; reason: "invalid" | "too-large" }
> {
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (contentLength > maxBytes) return { ok: false, reason: "too-large" };
  if (!req.body) return { ok: false, reason: "invalid" };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { ok: false, reason: "too-large" };
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

export function unauthorizedResponse(message = "Unauthorized."): NextResponse {
  return NextResponse.json({ ok: false, error: message }, { status: 401 });
}

export function forbiddenResponse(message = "Forbidden."): NextResponse {
  return NextResponse.json({ ok: false, error: message }, { status: 403 });
}

export function badRequestResponse(message: string): NextResponse {
  return NextResponse.json({ ok: false, error: message }, { status: 400 });
}

export function serverErrorResponse(message = "Internal server error."): NextResponse {
  return NextResponse.json({ ok: false, error: message }, { status: 500 });
}
