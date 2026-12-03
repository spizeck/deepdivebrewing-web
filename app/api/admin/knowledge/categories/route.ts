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
  createKnowledgeCategory,
  knowledgeActorOf,
  listKnowledgeCategories,
} from "@/lib/knowledge-admin";
import { parseKnowledgeCategoryInput } from "@/lib/knowledge-common";

export async function GET(req: NextRequest) {
  const requestId = getRequestId(req.headers);
  const idToken = getBearerToken(req);
  if (!idToken) return unauthorizedResponse();

  try {
    await requireAdminActor(idToken);
    const categories = await listKnowledgeCategories();
    return NextResponse.json({ ok: true, categories });
  } catch (error) {
    return apiErrorResponse(error, {
      fallback: "Failed to load knowledge categories.",
      event: "knowledge.categories_list_failed",
      context: { requestId },
    });
  }
}

export async function POST(req: NextRequest) {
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
    const parsed = parseKnowledgeCategoryInput(body);
    if (!parsed.ok) return badRequestResponse(parsed.error);

    const category = await createKnowledgeCategory(
      parsed.input,
      knowledgeActorOf(actor)
    );
    logInfo("knowledge.category_created", {
      slug: category.slug,
      requestId,
    });
    return NextResponse.json({ ok: true, category });
  } catch (error) {
    return apiErrorResponse(error, {
      fallback: "Failed to create knowledge category.",
      event: "knowledge.category_create_failed",
      context: { requestId },
    });
  }
}
