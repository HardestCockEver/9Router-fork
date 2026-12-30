import { requireDashboardApiAuth } from "@/lib/auth/dashboardApi";
import { setProviderProxyRotation } from "@/lib/db/repos/settingsRepo.js";
import { getProxyPools } from "@/lib/db/repos/proxyPoolsRepo.js";
import { FREE_PROVIDERS } from "@/shared/constants/providers.js";

export async function PATCH(request, { params }) {
  const denied = await requireDashboardApiAuth(request);
  if (denied) return denied;
  const { provider } = await params;
  if (!Object.hasOwn(FREE_PROVIDERS, provider) || !FREE_PROVIDERS[provider].noAuth) {
    return Response.json({ error: "Unknown public provider" }, { status: 404 });
  }

  const body = await request.json().catch(() => null);
  if (!body || !["none", "round-robin", "random"].includes(body.rotateStrategy) ||
      !(body.proxyPoolId === null || typeof body.proxyPoolId === "string")) {
    return Response.json({ error: "Invalid proxy settings" }, { status: 400 });
  }

  const { proxyPoolId, rotateStrategy, rotateProxyPoolIds } = body;
  if (rotateProxyPoolIds !== null && (!Array.isArray(rotateProxyPoolIds) ||
      rotateProxyPoolIds.some(id => typeof id !== "string" || !id) ||
      new Set(rotateProxyPoolIds).size !== rotateProxyPoolIds.length)) {
    return Response.json({ error: "Select each proxy pool once" }, { status: 400 });
  }
  if (rotateStrategy !== "none" && rotateProxyPoolIds && rotateProxyPoolIds.length < 2) {
    return Response.json({ error: "Select at least two proxy pools for rotation" }, { status: 400 });
  }

  try {
    const active = new Set((await getProxyPools({ isActive: true })).filter(pool => pool.proxyUrl?.trim()).map(pool => pool.id));
    const chosen = rotateStrategy === "none" ? [proxyPoolId].filter(Boolean) : rotateProxyPoolIds;
    if (chosen?.some(id => !active.has(id))) {
      return Response.json({ error: "Only active proxy pools can be selected" }, { status: 400 });
    }
    const settings = await setProviderProxyRotation(provider, { proxyPoolId, rotateStrategy, rotateProxyPoolIds });
    return Response.json({ config: settings.providerStrategies[provider] || {} });
  } catch {
    return Response.json({ error: "Could not save proxy settings" }, { status: 500 });
  }
}
