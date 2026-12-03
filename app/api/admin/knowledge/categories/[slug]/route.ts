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
  deleteKnowledgeCategory,
  knowledgeActorOf,
  updateKnowledgeCategory,
} from "@/lib/knowledge-admin";
import { parseKnowledgeCategoryInput } from "@/lib/knowledge-common";

interface RouteParams {
  params: Promise<{ slug: string }>;
}

export async function PUT(req: NextRequest, { params }: RouteParams) {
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
    const { slug } = await params;
    const parsed = parseKnowledgeCategoryInput(body);
    if (!parsed.ok) return badRequestResponse(parsed.error);
    if (parsed.input.slug !== slug) {
      return badRequestResponse("Category slug cannot be changed.");
    }

    const category = await updateKnowledgeCategory(
      slug,
      parsed.input.label,
      knowledgeActorOf(actor)
    );
    logInfo("knowledge.category_updated", { slug, requestId });
    return NextResponse.json({ ok: true, category });
  } catch (error) {
    return apiErrorResponse(error, {
      fallback: "Failed to update knowledge category.",
      event: "knowledge.category_update_failed",
      context: { requestId },
    });
  }
}

export async function DELETE(req: NextRequest, { params }: RouteParams) {
  const requestId = getRequestId(req.headers);
  const idToken = getBearerToken(req);
  if (!idToken) return unauthorizedResponse();

  try {
    const actor = await requireAdminActor(idToken);
    const { slug } = await params;
    await deleteKnowledgeCategory(slug, knowledgeActorOf(actor));
    logInfo("knowledge.category_deleted", { slug, requestId });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return apiErrorResponse(error, {
      fallback: "Failed to delete knowledge category.",
      event: "knowledge.category_delete_failed",
      context: { requestId },
    });
  }
}
