"use client";

import { useEffect, useState } from "react";
import PropTypes from "prop-types";
import Card from "./Card";
import Select from "./Select";
import Badge from "./Badge";
import Button from "./Button";

const NONE_PROXY_POOL_VALUE = "__none__";
const STRATEGIES = [
  { value: "none", label: "None (single pool)" },
  { value: "round-robin", label: "Round-robin" },
  { value: "random", label: "Random" },
];
const POOL_SCOPES = [
  { value: "all", label: "All active pools" },
  { value: "selected", label: "Selected pools" },
];

export default function NoAuthProxyCard({ providerId }) {
  const [proxyPools, setProxyPools] = useState([]);
  const [proxyPoolId, setProxyPoolId] = useState(NONE_PROXY_POOL_VALUE);
  const [rotateStrategy, setRotateStrategy] = useState("none");
  const [poolScope, setPoolScope] = useState("all");
  const [selectedIds, setSelectedIds] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoaded(false);
    setSaved(false);
    setError("");
    const options = { cache: "no-store", signal: controller.signal };
    Promise.all([
      fetch("/api/proxy-pools", options),
      fetch("/api/settings", options),
    ]).then(async ([pools, settings]) => {
      if (!pools.ok || !settings.ok) throw new Error("Could not load proxy settings");
      const [poolData, settingsData] = await Promise.all([pools.json(), settings.json()]);
      if (controller.signal.aborted) return;
      const override = settingsData.providerStrategies?.[providerId] || {};
      const hasSelection = Array.isArray(override.rotateProxyPoolIds);
      setProxyPools(poolData.proxyPools || []);
      setProxyPoolId(override.proxyPoolId || NONE_PROXY_POOL_VALUE);
      setRotateStrategy(override.rotateStrategy || "none");
      setPoolScope(hasSelection ? "selected" : "all");
      setSelectedIds(hasSelection ? override.rotateProxyPoolIds : []);
      setLoaded(true);
    }).catch((err) => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [providerId]);

  const isRotation = rotateStrategy !== "none";
  const activePools = proxyPools.filter(pool => pool.isActive && pool.proxyUrl?.trim());
  const available = activePools.filter(pool => !selectedIds.includes(pool.id));
  const selectedActive = selectedIds.filter(id => activePools.some(pool => pool.id === id));
  const editingSelected = isRotation && poolScope === "selected";
  const disabled = !loaded || saving;

  const change = (setter, value) => {
    setter(value);
    setSaved(false);
    setError("");
  };

  const move = (index, step) => {
    const next = [...selectedIds];
    [next[index], next[index + step]] = [next[index + step], next[index]];
    change(setSelectedIds, next);
  };

  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      const response = await fetch(`/api/settings/provider-proxy/${encodeURIComponent(providerId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proxyPoolId: proxyPoolId === NONE_PROXY_POOL_VALUE ? null : proxyPoolId,
          rotateStrategy,
          rotateProxyPoolIds: poolScope === "selected" ? selectedIds : null,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not save proxy settings");
      setSaved(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <form onSubmit={save} className="flex flex-col gap-4">
        <div className="flex items-center gap-3">
          <div className="inline-flex size-10 items-center justify-center rounded-full bg-green-500/10 text-green-500">
            <span className="material-symbols-outlined text-[20px]">lock_open</span>
          </div>
          <p className="flex-1 text-sm font-medium">No authentication required</p>
          {saved && <Badge variant="success" size="sm">Saved</Badge>}
        </div>

        <Select label="Rotation Strategy" value={rotateStrategy} disabled={disabled}
          onChange={event => change(setRotateStrategy, event.target.value)} options={STRATEGIES} />

        {isRotation ? (
          <Select label="Proxy pools to rotate" value={poolScope} disabled={disabled}
            onChange={event => change(setPoolScope, event.target.value)} options={POOL_SCOPES} />
        ) : (
          <Select label="Proxy Pool" value={proxyPoolId} disabled={disabled}
            onChange={event => change(setProxyPoolId, event.target.value)}
            options={[
              { value: NONE_PROXY_POOL_VALUE, label: "None (direct)" },
              ...activePools.map(pool => ({ value: pool.id, label: pool.name })),
            ]} />
        )}

        {editingSelected && (
          <div className="flex flex-col gap-2">
            {selectedIds.length > 0 && (
              <ol className="space-y-2" aria-label="Selected proxy pools">
                {selectedIds.map((id, index) => {
                  const pool = proxyPools.find(entry => entry.id === id);
                  return (
                    <li key={id} className="flex items-center gap-2 rounded-lg border border-border px-3 py-2">
                      <span className="flex-1 truncate text-sm">
                        {index + 1}. {pool?.name || "Removed pool"}{!selectedActive.includes(id) && " (unavailable)"}
                      </span>
                      <Button type="button" variant="ghost" size="sm" icon="arrow_upward" aria-label={`Move pool ${index + 1} up`}
                        disabled={disabled || index === 0} onClick={() => move(index, -1)} />
                      <Button type="button" variant="ghost" size="sm" icon="arrow_downward" aria-label={`Move pool ${index + 1} down`}
                        disabled={disabled || index === selectedIds.length - 1} onClick={() => move(index, 1)} />
                      <Button type="button" variant="ghost" size="sm" icon="close" aria-label={`Remove pool ${index + 1}`}
                        disabled={disabled} onClick={() => change(setSelectedIds, selectedIds.filter(selected => selected !== id))} />
                    </li>
                  );
                })}
              </ol>
            )}
            <Select label="Add proxy pool" value="" disabled={disabled || !available.length}
              onChange={event => change(setSelectedIds, [...selectedIds, event.target.value])}
              options={available.map(pool => ({ value: pool.id, label: pool.name }))}
              hint={rotateStrategy === "round-robin" ? "Requests cycle through the selected pools in this order." : undefined} />
            {selectedIds.length < 2 && <p className="text-xs text-text-muted">Select at least two pools.</p>}
          </div>
        )}

        {error && <p className="text-sm text-danger" role="alert">{error}</p>}
        <div>
          <Button type="submit" size="sm" loading={saving}
            disabled={disabled || (editingSelected && (selectedIds.length < 2 || selectedActive.length !== selectedIds.length))}>
            Save proxy settings
          </Button>
        </div>
      </form>
    </Card>
  );
}

NoAuthProxyCard.propTypes = {
  providerId: PropTypes.string.isRequired,
};
