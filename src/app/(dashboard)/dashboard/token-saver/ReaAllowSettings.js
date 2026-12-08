"use client";

import { useState } from "react";
import { Button, ModelSelectModal, Toggle } from "@/shared/components";

export default function ReaAllowSettings({ initialSettings }) {
  const [enabled, setEnabled] = useState(initialSettings.enabled);
  const [models, setModels] = useState(initialSettings.models ?? []);
  const [selectedOnly, setSelectedOnly] = useState(initialSettings.models !== null);
  const [showPicker, setShowPicker] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  const change = (update) => {
    update();
    setError("");
    setSaved(false);
    setDirty(true);
  };

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reaAllowEnabled: enabled, reaAllowModels: selectedOnly ? models : null }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to save REA Allow settings");
      if (Array.isArray(data.reaAllowModels)) setModels(data.reaAllowModels);
      setDirty(false);
      setSaved(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset className="pt-4 mt-4 border-t border-border space-y-3 min-w-0" disabled={saving}>
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="font-medium">REA Allow</p>
          <p className="text-sm text-text-muted">Choose which models can use REA Allow. Combos use the scope of the model handling each attempt.</p>
        </div>
        <Toggle checked={enabled} onChange={(value) => change(() => setEnabled(value))} label="Enable REA Allow" />
      </div>
      <label className="block text-sm">
        Apply to
        <select value={selectedOnly ? "selected" : "all"} onChange={(e) => change(() => setSelectedOnly(e.target.value === "selected"))}
          className="mt-1 w-full rounded border border-border bg-surface p-2 text-sm">
          <option value="selected">Selected models</option>
          <option value="all">All models</option>
        </select>
      </label>
      {selectedOnly && (
        <div className="space-y-2">
          {models.length === 0 && <p className="text-sm text-text-muted">No models selected. REA Allow won&apos;t apply to any model.</p>}
          {models.length > 0 && <ul className="space-y-1">{models.map((model) => (
            <li key={model} className="flex items-center justify-between gap-2 text-sm">
              <span className="min-w-0 break-all">{model}</span>
              <Button size="sm" variant="ghost" aria-label={`Remove ${model}`} onClick={() => change(() => setModels((current) => current.filter((item) => item !== model)))}>Remove</Button>
            </li>
          ))}</ul>}
          <Button size="sm" variant="secondary" onClick={() => setShowPicker(true)}>Add model</Button>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      <div className="flex items-center gap-3">
        <Button size="sm" onClick={save} loading={saving} disabled={!dirty || saving}>Save REA Allow</Button>
        <span role="status" className="text-xs text-text-muted">{saved ? "Saved" : dirty ? "Unsaved changes" : ""}</span>
      </div>
      {showPicker && <ModelSelectModal isOpen title="Select model for REA Allow" includeCombos={false}
        onClose={() => setShowPicker(false)} onSelect={({ value }) => {
          if (typeof value !== "string" || !value.includes("/") || models.includes(value)) return;
          change(() => setModels((current) => [...current, value]));
        }} />}
    </fieldset>
  );
}
