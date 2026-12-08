"use client";

import { useEffect, useState } from "react";
import { Button, ModelSelectModal, Toggle } from "@/shared/components";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { resolveProviderAlias } from "open-sse/services/model.js";

export default function CustomPromptSettings() {
  const [settings, setSettings] = useState(null);
  const [target, setTarget] = useState("");
  const [modelInput, setModelInput] = useState("");
  const [modelAliases, setModelAliases] = useState({});
  const [providerPrefixes, setProviderPrefixes] = useState({});
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [response, nodes] = await Promise.all([
          fetch("/api/settings", { cache: "no-store" }),
          fetch("/api/provider-nodes", { cache: "no-store" })
            .then((res) => res.ok ? res.json() : {})
            .catch(() => ({})),
        ]);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Failed to load custom prompts");
        if (!cancelled) setProviderPrefixes(Object.fromEntries(
          (nodes.nodes || []).map((node) => [node.prefix, node.id])
        ));
        if (!cancelled) setSettings({
          customPromptsByModel: data.customPromptsByModel || {},
        });
      } catch (e) {
        if (!cancelled) setError(e.message);
      }
    };
    load();
    return () => { cancelled = true; };
  }, []);

  const markDirty = () => {
    setDirty(true);
    setSaved(false);
    setError("");
  };

  const addModel = (value) => {
    const input = value.trim();
    const slash = input.indexOf("/");
    if (slash <= 0 || slash === input.length - 1) {
      setError("Enter a model as provider/model-id.");
      return;
    }
    const prefix = input.slice(0, slash);
    const resolved = resolveProviderAlias(prefix);
    const provider = AI_PROVIDERS[resolved] ? resolved : providerPrefixes[prefix] || resolved;
    const model = `${provider}/${input.slice(slash + 1)}`;
    if (!Object.prototype.hasOwnProperty.call(settings.customPromptsByModel, model)) {
      setSettings((current) => ({
        ...current,
        customPromptsByModel: {
          ...current.customPromptsByModel,
          [model]: { enabled: true, prompt: "" },
        },
      }));
      markDirty();
    }
    setTarget(model);
    setModelInput("");
    setError("");
  };

  const openModelPicker = async () => {
    setShowModelPicker(true);
    try {
      const response = await fetch("/api/models/alias", { cache: "no-store" });
      if (response.ok) setModelAliases((await response.json()).aliases || {});
    } catch { /* The picker and manual input still work without aliases. */ }
  };

  const updatePrompt = (patch) => {
    if (!target) return;
    setSettings((current) => ({
      ...current,
      customPromptsByModel: {
        ...current.customPromptsByModel,
        [target]: { ...current.customPromptsByModel[target], ...patch },
      },
    }));
    markDirty();
  };

  const removeOverride = () => {
    setSettings((current) => {
      const next = { ...current.customPromptsByModel };
      delete next[target];
      return { ...current, customPromptsByModel: next };
    });
    setTarget("");
    markDirty();
  };

  const save = async () => {
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const customPromptsByModel = Object.fromEntries(
        Object.entries(settings.customPromptsByModel).filter(([, config]) => config.prompt.trim())
      );
      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customPromptsByModel }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to save custom prompts");
      setSettings({ customPromptsByModel: data.customPromptsByModel || {} });
      if (!Object.prototype.hasOwnProperty.call(data.customPromptsByModel || {}, target)) setTarget("");
      setDirty(false);
      setSaved(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const current = settings?.customPromptsByModel[target];

  return (
    <div className="pt-4 mt-4 border-t border-border space-y-3">
      <div>
        <p className="font-medium">Per-model custom system prompt</p>
        <p className="text-sm text-text-muted">
          Set model-specific instructions here. Other models use the global
          custom prompt above when it is enabled.
        </p>
      </div>
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {!settings ? (
        !error && <p className="text-sm text-text-muted">Loading custom prompts…</p>
      ) : (
        <fieldset disabled={saving} className="space-y-3 min-w-0">
          <label className="block text-sm">
            Model
            <select
              aria-label="Model prompt"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              className="mt-1 w-full rounded border border-border bg-surface p-2 text-sm"
            >
              <option value="">Choose a model</option>
              {Object.keys(settings.customPromptsByModel).map((model) => (
                <option key={model} value={model}>{model}</option>
              ))}
            </select>
          </label>
          <div className="flex gap-2 flex-wrap">
            <input
              aria-label="Model for custom prompt"
              value={modelInput}
              onChange={(e) => setModelInput(e.target.value)}
              placeholder="provider/model-id"
              className="min-w-0 flex-1 rounded border border-border bg-transparent p-2 text-sm"
            />
            <Button size="sm" variant="secondary" onClick={() => addModel(modelInput)} disabled={!modelInput.trim()}>
              Add model
            </Button>
            <Button size="sm" variant="secondary" onClick={openModelPicker}>Browse models</Button>
          </div>
          {current ? <>
          <div className="flex items-center justify-between gap-3">
            <Toggle
              checked={!!current.enabled}
              disabled={saving}
              onChange={(enabled) => updatePrompt({ enabled })}
              label="Enable for this model"
            />
            <Button size="sm" variant="ghost" onClick={removeOverride}>Remove prompt</Button>
          </div>
          <textarea
            id="custom-prompt"
            aria-label="Custom system prompt"
            value={current.prompt}
            onChange={(e) => updatePrompt({ prompt: e.target.value })}
            rows={4}
            placeholder="e.g. Prefer editing existing files over creating new ones."
            className="w-full rounded border border-border bg-transparent p-2 text-xs"
          />
          <p className="text-xs text-text-muted">
            Appended to this model’s existing system instructions, including when
            selected by a combo. Clear the prompt and save to use the global setting.
          </p>
          </> : <p className="text-xs text-text-muted">
            Choose or add a model to edit its prompt. No extra instruction is
            applied to models without a saved prompt unless the global setting is enabled.
          </p>}
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={save} loading={saving} disabled={!dirty}>Save prompts</Button>
            <span role="status" className="text-xs text-text-muted">
              {saved ? "Prompts saved" : dirty ? "Unsaved changes" : ""}
            </span>
          </div>
        </fieldset>
      )}
      {showModelPicker && (
        <ModelSelectModal
          isOpen={showModelPicker}
          onClose={() => setShowModelPicker(false)}
          onSelect={(model) => addModel(model.value)}
          selectedModel={target}
          modelAliases={modelAliases}
          includeCombos={false}
          title="Select model for custom prompt"
        />
      )}
    </div>
  );
}
