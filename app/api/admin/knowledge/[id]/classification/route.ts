import { type NextRequest, NextResponse } from "next/server";
import { requireAdminActor } from "@/lib/admin-auth";
import {
  badRequestResponse,
  getBearerToken,
  unauthorizedResponse,
} from "@/lib/api-auth";
import { apiErrorResponse } from "@/lib/api-error";
import { getRequestId, logInfo } from "@/lib/log";
import {
  knowledgeActorOf,
  updateKnowledgeClassification,
} from "@/lib/knowledge-admin";
import { parseKnowledgeClassificationInput } from "@/lib/knowledge-common";

interface RouteParams {
  params: Promise<{ id: string }>;
}

// Metadata-only classification: updates category/type without publishing,
// bumping the version, or writing a revision snapshot.
export async function POST(req: NextRequest, { params }: RouteParams) {
  const requestId = getRequestId(req.headers);
  const idToken = getBearerToken(req);
  if (!idToken) return unauthorizedResponse();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequestResponse("Invalid JSON body.");
  }

  try {
    const actor = await requireAdminActor(idToken);
    const { id } = await params;
    const parsed = parseKnowledgeClassificationInput(body);
    if (!parsed.ok) return badRequestResponse(parsed.error);

    const article = await updateKnowledgeClassification(
      id,
      parsed.input,
      knowledgeActorOf(actor)
    );
    logInfo("knowledge.classification_updated", {
      slug: article.slug,
      requestId,
    });
    return NextResponse.json({ ok: true, article });
  } catch (error) {
    return apiErrorResponse(error, {
      fallback: "Failed to update article classification.",
      event: "knowledge.classification_update_failed",
      context: { requestId },
    });
  }
}
