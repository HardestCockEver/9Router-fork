import { NextResponse } from "next/server";
import { deleteAccountPool, listAccountPools, saveAccountPool } from "@/lib/db/repos/accountPoolsRepo.js";
import { getProviderNodeById } from "@/lib/db/repos/nodesRepo.js";
import { AI_PROVIDERS, FREE_PROVIDERS, resolveProviderId } from "@/shared/constants/providers.js";
import { ACCOUNT_POOL_STRATEGIES, parsePoolNumber } from "open-sse/services/accountPoolModels.js";

export const dynamic = "force-dynamic";

function json(body, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function resolvePoolProvider(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const provider = resolveProviderId(value.trim());
  if (FREE_PROVIDERS[provider]?.noAuth) return null;
  if (Object.hasOwn(AI_PROVIDERS, provider) || await getProviderNodeById(provider)) return provider;
  return null;
}

export async function GET(request) {
  const provider = new URL(request.url).searchParams.get("provider");
  const resolved = provider === null ? undefined : await resolvePoolProvider(provider);
  if (provider !== null && !resolved) return json({ error: "Invalid provider" }, 400);
  return json({ pools: await listAccountPools(resolved) });
}

async function write(request, create) {
  const body = await request.json().catch(() => null);
  const provider = await resolvePoolProvider(body?.provider);
  const number = parsePoolNumber(body?.number);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const strategy = body?.strategy || "inherit";
  const connectionIds = body?.connectionIds;
  if (!provider || !number || !name || !ACCOUNT_POOL_STRATEGIES.includes(strategy) ||
      !Array.isArray(connectionIds) || connectionIds.some((id) => typeof id !== "string" || !id)) {
    return json({ error: "Enter a provider, positive pool number, name and valid account list." }, 400);
  }
  const pool = { provider, number, name, strategy, connectionIds: [...new Set(connectionIds)] };
  const result = await saveAccountPool(pool, { create });
  if (result === "exists") return json({ error: "This provider already has that pool number." }, 409);
  if (result === "missing") return json({ error: "Account pool not found." }, 404);
  if (result === "invalid_connection") return json({ error: "Select existing accounts for this provider." }, 400);
  return json({ pool }, create ? 201 : 200);
}

export const POST = (request) => write(request, true);
export const PUT = (request) => write(request, false);

export async function DELETE(request) {
  const query = new URL(request.url).searchParams;
  const provider = await resolvePoolProvider(query.get("provider"));
  const number = parsePoolNumber(query.get("number"));
  if (!provider || !number) return json({ error: "Enter a provider and positive pool number." }, 400);
  await deleteAccountPool(provider, number);
  return json({ ok: true });
}
