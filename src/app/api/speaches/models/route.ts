/**
 * Speaches model manager for the dashboard (provider page → Speaches).
 *
 *   GET    /api/speaches/models[?connectionId=…][&available=1]
 *          installed models (mirrored into the `speaches` custom models), plus with
 *          `available=1` every model the server can install
 *   POST   /api/speaches/models  { modelId, connectionId? }   download, then mirror
 *   DELETE /api/speaches/models  { modelId, connectionId? }   remove, then mirror
 *
 * The server is the base URL stored on the operator's `speaches` connection, never a URL
 * from the request. Management auth like every dashboard API (Tier 3); nothing is spawned.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import {
  SpeachesError,
  deleteSpeachesModel,
  downloadSpeachesModel,
  listAvailableSpeachesModels,
  listInstalledSpeachesModels,
  resolveSpeachesBaseUrl,
  speachesModelIdSchema,
  syncSpeachesCustomModels,
} from "@/lib/speaches/client";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";

export const dynamic = "force-dynamic";

const connectionIdSchema = z.string().trim().min(1).max(128).optional().nullable();

const actionSchema = z
  .object({ modelId: speachesModelIdSchema, connectionId: connectionIdSchema })
  .strict();

function failure(err: unknown) {
  if (err instanceof SpeachesError) {
    return NextResponse.json(
      { error: { message: sanitizeErrorMessage(err.message) } },
      { status: err.status }
    );
  }
  return NextResponse.json({ error: { message: "Speaches request failed" } }, { status: 500 });
}

/** Reads the installed models and mirrors them; returns them. */
async function refreshInstalled(baseUrl: string) {
  const installed = await listInstalledSpeachesModels(baseUrl);
  await syncSpeachesCustomModels(installed);
  return installed;
}

export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;
  const params = new URL(request.url).searchParams;
  const connectionId = connectionIdSchema.safeParse(params.get("connectionId"));
  if (!connectionId.success) {
    return NextResponse.json({ error: { message: "Invalid connectionId" } }, { status: 400 });
  }
  try {
    const baseUrl = await resolveSpeachesBaseUrl(connectionId.data);
    const installed = await refreshInstalled(baseUrl);
    const available =
      params.get("available") === "1" ? await listAvailableSpeachesModels(baseUrl) : null;
    return NextResponse.json({ baseUrl, installed, available });
  } catch (err) {
    return failure(err);
  }
}

async function readAction(request: Request) {
  const body = await request.json().catch(() => null);
  const parsed = actionSchema.safeParse(body);
  if (!parsed.success) {
    return {
      error: NextResponse.json(
        { error: { message: parsed.error.issues[0]?.message ?? "Invalid request" } },
        { status: 400 }
      ),
    };
  }
  return { action: parsed.data };
}

export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;
  const { action, error } = await readAction(request);
  if (error) return error;
  try {
    const baseUrl = await resolveSpeachesBaseUrl(action.connectionId);
    const { alreadyInstalled } = await downloadSpeachesModel(baseUrl, action.modelId);
    const installed = await refreshInstalled(baseUrl);
    return NextResponse.json({ ok: true, alreadyInstalled, installed });
  } catch (err) {
    return failure(err);
  }
}

export async function DELETE(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;
  const { action, error } = await readAction(request);
  if (error) return error;
  try {
    const baseUrl = await resolveSpeachesBaseUrl(action.connectionId);
    await deleteSpeachesModel(baseUrl, action.modelId);
    const installed = await refreshInstalled(baseUrl);
    return NextResponse.json({ ok: true, installed });
  } catch (err) {
    return failure(err);
  }
}
