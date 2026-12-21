"use client";

import { useEffect, useState } from "react";
import { Button, Card, ConfirmModal, Input, Select } from "@/shared/components";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { formatAccountPoolModel } from "open-sse/services/accountPoolModels.js";

const strategyOptions = [
  { value: "inherit", label: "Use provider setting" },
  { value: "fill-first", label: "Use accounts in order" },
  { value: "round-robin", label: "Rotate accounts" },
];

const accountName = (account) => account.displayName || account.name || account.email || account.id;

async function poolRequest(url, options) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "Could not update account pools");
  return body;
}

export default function AccountPoolsCard({ provider, alias, connections }) {
  const [pools, setPools] = useState(null);
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(null);
  const url = `/api/account-pools?provider=${encodeURIComponent(provider)}`;
  const byId = new Map(connections.map((connection) => [connection.id, connection]));
  const poolsByAccount = new Map();
  for (const pool of pools || []) {
    for (const id of pool.connectionIds) {
      if (!poolsByAccount.has(id)) poolsByAccount.set(id, []);
      poolsByAccount.get(id).push(`#${pool.number} ${pool.name}`);
    }
  }
  const exampleModel = getModelsByProviderId(provider).find((model) => !model.kind || model.kind === "llm")?.id;

  useEffect(() => {
    const controller = new AbortController();
    poolRequest(url, { signal: controller.signal })
      .then((body) => { if (!controller.signal.aborted) setPools(body.pools); })
      .catch((err) => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [url]);

  function startDraft(pool) {
    setError("");
    if (pool) {
      setDraft({ ...pool, isNew: false, connectionIds: pool.connectionIds.filter((id) => byId.has(id)) });
      return;
    }
    let number = 1;
    const used = new Set(pools.map((entry) => entry.number));
    while (used.has(number)) number++;
    setDraft({ provider, number, name: `Pool ${number}`, strategy: "inherit", connectionIds: [], isNew: true });
  }

  function edit(patch) {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function moveAccount(index, offset) {
    const connectionIds = [...draft.connectionIds];
    const target = index + offset;
    [connectionIds[index], connectionIds[target]] = [connectionIds[target], connectionIds[index]];
    edit({ connectionIds });
  }

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const { isNew, ...pool } = draft;
      const { pool: saved } = await poolRequest("/api/account-pools", {
        method: isNew ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pool),
      });
      setPools((current) => [...current.filter((entry) => entry.number !== saved.number), saved]
        .sort((a, b) => a.number - b.number));
      setDraft(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    setSaving(true);
    setError("");
    try {
      await poolRequest(`${url}&number=${deleting.number}`, { method: "DELETE" });
      setPools((current) => current.filter((pool) => pool.number !== deleting.number));
      setDeleting(null);
    } catch (err) {
      setDeleting(null);
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <section aria-label="Account pools" className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Account pools</h2>
            <p className="text-sm text-text-muted">A model ID with a pool number uses only the accounts in that pool.</p>
          </div>
          <Button size="sm" icon="add" onClick={() => startDraft()} disabled={!pools || !!draft}>Create pool</Button>
        </div>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {pools && pools.length > 0 && (
          <ul className="divide-y divide-border">
            {pools.map((pool) => {
              const active = pool.connectionIds.filter((id) => byId.has(id) && byId.get(id).isActive !== false).length;
              return (
                <li key={pool.number} className="flex flex-wrap items-center justify-between gap-2 py-3">
                  <div className="min-w-0">
                    <span className="font-medium">#{pool.number} {pool.name}</span>
                    <p className="text-xs text-text-muted">{active} active · {strategyOptions.find((option) => option.value === pool.strategy)?.label}</p>
                    <code className="break-all text-xs text-text-muted">
                      {alias}/{exampleModel ? formatAccountPoolModel(provider, exampleModel, pool.number) : `model~${pool.number}`}
                    </code>
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" variant="secondary" aria-label={`Edit pool ${pool.number}`}
                      disabled={!!draft} onClick={() => startDraft(pool)}>Edit</Button>
                    <Button size="sm" variant="ghost" aria-label={`Delete pool ${pool.number}`}
                      disabled={!!draft} onClick={() => setDeleting(pool)}>Delete</Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {draft && (
          <form onSubmit={save} className="rounded-lg border border-border p-4">
            <fieldset disabled={saving} className="min-w-0 space-y-4">
              <div className="grid gap-3 sm:grid-cols-[7rem_1fr_1fr]">
                <Input label="Pool number" type="number" min="1" step="1" value={draft.number}
                  disabled={!draft.isNew} required onChange={(event) => edit({ number: event.target.value })} />
                <Input label="Pool name" value={draft.name} required onChange={(event) => edit({ name: event.target.value })} />
                <Select label="Account selection" value={draft.strategy} options={strategyOptions}
                  onChange={(event) => edit({ strategy: event.target.value })} />
              </div>
              <div>
                <h3 className="text-sm font-medium">Accounts in this pool</h3>
                {draft.connectionIds.length > 0 && (
                  <ol className="mt-2 space-y-2">
                    {draft.connectionIds.map((id, index) => (
                      <li key={id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-3 py-1.5">
                        <span className="min-w-0 break-all text-sm">
                          {index + 1}. {byId.has(id) ? accountName(byId.get(id)) : "Removed account"}
                          {byId.get(id)?.isActive === false ? " (paused)" : ""}
                        </span>
                        <div className="flex items-center gap-1">
                          <Button type="button" size="xs" variant="ghost" icon="arrow_upward" aria-label={`Move account ${index + 1} up`}
                            disabled={index === 0} onClick={() => moveAccount(index, -1)} />
                          <Button type="button" size="xs" variant="ghost" icon="arrow_downward" aria-label={`Move account ${index + 1} down`}
                            disabled={index === draft.connectionIds.length - 1} onClick={() => moveAccount(index, 1)} />
                          <Button type="button" size="xs" variant="ghost" aria-label={`Remove account ${index + 1}`}
                            onClick={() => edit({ connectionIds: draft.connectionIds.filter((member) => member !== id) })}>Remove</Button>
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
                <div className="mt-2">
                  <Select label="Add account" placeholder="Choose an account" value=""
                    options={connections.filter((account) => !draft.connectionIds.includes(account.id))
                      .map((account) => {
                        const memberships = poolsByAccount.get(account.id);
                        return {
                          value: account.id,
                          label: memberships?.length ? `${accountName(account)} · ${memberships.join(", ")}` : accountName(account),
                        };
                      })}
                    onChange={(event) => {
                    if (event.target.value) edit({ connectionIds: [...draft.connectionIds, event.target.value] });
                  }} />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
                <Button type="submit" size="sm" loading={saving}>Save pool</Button>
              </div>
            </fieldset>
          </form>
        )}
        {deleting && <ConfirmModal isOpen loading={saving} title={`Delete pool ${deleting.number}?`}
          message="Its model IDs will stop routing. The connected accounts stay available on the provider."
          confirmText="Delete" onConfirm={remove} onClose={() => { if (!saving) setDeleting(null); }} />}
      </section>
    </Card>
  );
}
