"use client";

import { useEffect, useState } from "react";
import { Button, ModelSelectModal, Toggle } from "@/shared/components";

const EMPTY = { enabled: false, prompt: "" };
const samePrompt = (a = EMPTY, b = EMPTY) =>
  a.enabled === b.enabled && a.prompt === b.prompt;

export default function CustomPromptSettings() {
  const [prompts, setPrompts] = useState(null);
  const [persisted, setPersisted] = useState({});
  const [target, setTarget] = useState("");
  const [modelInput, setModelInput] = useState("");
  const [search, setSearch] = useState("");
  const [modelAliases, setModelAliases] = useState({});
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/settings", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Failed to load custom prompts");
        if (controller.signal.aborted) return;
        setPrompts(data.customPromptsByModel || {});
        setPersisted(data.customPromptsByModel || {});
      })
      .catch((e) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, []);

  const current = prompts?.[target];
  const dirty = !!current && !samePrompt(current, persisted[target]);
  const pending = Object.keys(prompts || {}).filter((model) => !samePrompt(prompts[model], persisted[model])).length;
  useEffect(() => {
    if (!pending) return;
    const warn = (event) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending]);

  const selectTarget = (model) => {
    setTarget(model);
    setSaved("");
    setError("");
  };

  const addModel = async (value) => {
    const input = value.trim();
    if (!input) return;
    setSelecting(true);
    setError("");
    try {
      const response = await fetch(`/api/settings/model-prompt?model=${encodeURIComponent(input)}`, { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not select model");
      const model = data.resolved_model;
      const entry = { enabled: data.enabled, prompt: data.prompt };
      // Switching between models keeps each unsaved draft in this page.
      setPrompts((values) => Object.hasOwn(values, model) ? values : {
        ...values, [model]: data.prompt ? entry : { enabled: true, prompt: "" },
      });
      setPersisted((values) => Object.hasOwn(values, model) ? values : { ...values, [model]: entry });
      selectTarget(model);
      setSearch("");
      setModelInput("");
    } catch (e) {
      setError(e.message);
    } finally {
      setSelecting(false);
    }
  };

  const openModelPicker = async () => {
    setShowModelPicker(true);
    try {
      const response = await fetch("/api/models/alias", { cache: "no-store" });
      if (response.ok) setModelAliases((await response.json()).aliases || {});
    } catch { /* Manual input and the picker still work without aliases. */ }
  };

  const updatePrompt = (patch) => {
    setPrompts((values) => ({ ...values, [target]: { ...values[target], ...patch } }));
    setSaved("");
    setError("");
  };

  const save = async () => {
    if (!target || !current) return;
    setSaving(true);
    setError("");
    setSaved("");
    try {
      const response = await fetch("/api/settings/model-prompt", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: target, ...current }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to save custom prompt");
      const entry = { enabled: data.enabled, prompt: data.prompt };
      setPrompts((values) => ({ ...values, [target]: entry }));
      setPersisted((values) => ({ ...values, [target]: entry }));
      setSaved(`Saved for ${target}`);
    } catch (e) {
      // Keep the full draft on errors so retrying does not lose any text.
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    setPrompts((values) => ({ ...values, [target]: persisted[target] || EMPTY }));
    setSaved("");
    setError("");
  };

  const models = Object.keys(prompts || {}).sort();
  const visible = models.filter((model) => model === target || model.toLowerCase().includes(search.toLowerCase()));

  return (
    <section aria-label="Per-model custom system prompt" className="pt-4 mt-4 border-t border-border space-y-3">
      <div>
        <p className="font-medium">Per-model custom system prompt</p>
        <p className="text-sm text-text-muted">
          Add instructions for a selected model. Each model in a combo uses its own saved prompt.
        </p>
      </div>
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {!prompts ? (
        !error && <p className="text-sm text-text-muted">Loading custom prompts…</p>
      ) : (
        <fieldset disabled={saving || selecting} className="space-y-3 min-w-0">
          {models.length > 0 && <>
            <input aria-label="Search configured models" type="search" value={search}
              onChange={(e) => setSearch(e.target.value)} placeholder="Search configured models"
              className="w-full rounded border border-border bg-transparent p-2 text-sm" />
            <label className="block text-sm">
              Model
              <select aria-label="Model prompt" value={target} onChange={(e) => selectTarget(e.target.value)}
                className="mt-1 w-full rounded border border-border bg-surface p-2 text-sm">
                <option value="">Choose a model</option>
                {visible.map((model) => (
                  <option key={model} value={model}>
                    {model}{!samePrompt(prompts[model], persisted[model]) ? " · Unsaved" : prompts[model].enabled && prompts[model].prompt.trim() ? " · Enabled" : " · Off"}
                  </option>
                ))}
              </select>
            </label>
          </>}
          <div className="flex gap-2 flex-wrap">
            <input aria-label="Model for custom prompt" value={modelInput}
              onChange={(e) => setModelInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addModel(modelInput); } }}
              placeholder="provider/model-id"
              className="min-w-0 flex-1 rounded border border-border bg-transparent p-2 text-sm" />
            <Button size="sm" variant="secondary" onClick={() => addModel(modelInput)} disabled={!modelInput.trim()}>
              Add model
            </Button>
            <Button size="sm" variant="secondary" onClick={openModelPicker}>Browse models</Button>
          </div>
          {current ? <>
            <div className="flex items-center justify-between gap-3">
              <Toggle checked={!!current.enabled} disabled={saving || selecting}
                onChange={(enabled) => updatePrompt({ enabled })} label="Enable for this model" />
              <Button size="sm" variant="ghost" onClick={() => updatePrompt({ prompt: "", enabled: false })} disabled={!current.prompt}>
                Clear prompt
              </Button>
            </div>
            <textarea id="model-custom-prompt" aria-label="Model custom system prompt" value={current.prompt}
              onChange={(e) => updatePrompt({ prompt: e.target.value })} rows={10}
              placeholder="Additional instructions for this model"
              className="w-full resize-y rounded border border-border bg-transparent p-3 text-sm leading-relaxed"
              spellCheck={false} />
            <div className="flex flex-wrap justify-between gap-2 text-xs text-text-muted">
              <p>Appended to this model’s client instructions. Clear and save to restore its default behavior.</p>
              <span>{Array.from(current.prompt).length.toLocaleString()} characters</span>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" onClick={save} loading={saving} disabled={!dirty}>Save model prompt</Button>
              <Button size="sm" variant="ghost" onClick={discard} disabled={!dirty}>Discard changes</Button>
              <span role="status" className="text-xs text-text-muted">
                {saved || (dirty ? "Unsaved changes for this model" : "")}
              </span>
            </div>
          </> : <p className="text-xs text-text-muted">
            Choose or add a model to edit its prompt. Unconfigured models keep their default behavior.
          </p>}
          <p className="text-xs text-text-muted">
            Saves only the selected model. If the global prompt above is enabled, unconfigured models use that prompt.
            {pending > (dirty ? 1 : 0) ? ` Other unsaved models: ${pending - (dirty ? 1 : 0)}.` : ""}
          </p>
        </fieldset>
      )}
      {showModelPicker && (
        <ModelSelectModal isOpen onClose={() => setShowModelPicker(false)}
          onSelect={(model) => addModel(model.value)} selectedModel={target}
          modelAliases={modelAliases} includeCombos={false} title="Select model for custom prompt" />
      )}
    </section>
  );
}
