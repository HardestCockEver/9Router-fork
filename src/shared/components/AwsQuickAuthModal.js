"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Modal, Button, Input } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

export default function AwsQuickAuthModal({ isOpen, onSuccess, onClose }) {
  const [attemptId, setAttemptId] = useState("");
  const [authUrl, setAuthUrl] = useState("");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [step, setStep] = useState("loading");
  const [linkStep, setLinkStep] = useState(1);
  const [connectedName, setConnectedName] = useState("");
  const [error, setError] = useState("");
  const attemptRef = useRef("");
  const successRef = useRef(onSuccess);
  const completedRef = useRef(false);
  const { copied, copy } = useCopyToClipboard();

  useEffect(() => { successRef.current = onSuccess; }, [onSuccess]);

  const completeSignIn = useCallback((name) => {
    if (completedRef.current) return;
    completedRef.current = true;
    setConnectedName(name || "");
    setCallbackUrl("");
    setError("");
    setStep("success");
    successRef.current?.();
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    let closed = false;
    fetch("/api/oauth/aws-quick/authorize")
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Unable to start Amazon Quick login");
        if (closed) {
          fetch("/api/oauth/aws-quick/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ attemptId: data.attemptId }) }).catch(() => {});
          return;
        }
        attemptRef.current = data.attemptId;
        setAttemptId(data.attemptId);
        setAuthUrl(data.authUrl);
        setStep("open");
      })
      .catch((err) => { if (!closed) { setError(err.message); setStep("error"); } });
    return () => {
      closed = true;
      if (attemptRef.current && !completedRef.current) {
        fetch("/api/oauth/aws-quick/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ attemptId: attemptRef.current }) }).catch(() => {});
      }
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !attemptId || step !== "open") return;
    const controller = new AbortController();
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/oauth/aws-quick/status?attemptId=${encodeURIComponent(attemptId)}`, { signal: controller.signal });
        const data = await res.json();
        if (controller.signal.aborted) return;
        if (data.status === "done") {
          completeSignIn(data.name);
        } else if (data.status === "error" || data.status === "missing") {
          setError(data.error || "Login expired; open the dialog again");
          setStep("error");
        }
      } catch { /* retry on the next poll */ }
    }, 2000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [isOpen, attemptId, step, completeSignIn]);

  async function finish() {
    if (!callbackUrl.trim() || !attemptId || step !== "open") return;
    setStep("submitting");
    setError("");
    try {
      const res = await fetch("/api/oauth/aws-quick/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attemptId, callbackUrl: callbackUrl.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Amazon Quick login failed");
      if (data.status === "continue" && data.authUrl) {
        setAuthUrl(data.authUrl);
        setCallbackUrl("");
        setLinkStep(2);
        setStep("open");
        return;
      }
      if (data.status !== "done") throw new Error("Amazon Quick did not confirm the sign-in. Try again.");
      completeSignIn(data.name);
    } catch (err) {
      setError(err.message);
      setStep("open");
    }
  }

  async function importExisting() {
    if (step !== "open") return;
    setStep("importing");
    setError("");
    try {
      const res = await fetch("/api/oauth/aws-quick/import-existing", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Unable to import the local Quick login");
      if (!data.imported) throw new Error("No local Amazon Quick login found");
      completeSignIn(data.imported === 1 ? data.accounts?.[0] : "");
      if (attemptRef.current) {
        fetch("/api/oauth/aws-quick/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ attemptId: attemptRef.current }) }).catch(() => {});
      }
    } catch (err) {
      setError(err.message);
      setStep("open");
    }
  }

  const busy = step === "submitting" || step === "importing";
  const enteringCallback = step === "open" || busy;
  const secondLink = linkStep === 2;
  return (
    <Modal isOpen={isOpen} title="Sign in to Amazon Quick" onClose={onClose} closeOnOverlay={!busy} size="lg">
      <div className="space-y-4">
        <div role="status" aria-atomic="true">
          {step === "loading" && <p className="text-sm text-text-muted">Creating a sign-in link…</p>}
          {enteringCallback && (secondLink ? (
            <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-3 text-sm">
              <p className="font-semibold text-text-main">Step 1 of 2 complete: Amazon Quick account found</p>
              <p className="mt-1 text-text-muted">Your account is not connected yet. Open the new link below, finish signing in, then paste the new callback URL here.</p>
            </div>
          ) : (
            <p className="text-sm font-semibold text-text-main">Step 1 of 2: Find your Amazon Quick account</p>
          ))}
          {step === "success" && (
            <div className="rounded-lg border border-green-500/30 bg-green-500/10 p-3 text-sm">
              <p className="font-semibold text-text-main">Amazon Quick connected</p>
              {connectedName && <p className="mt-1 break-words text-text-muted">{connectedName}</p>}
              <p className="mt-1 text-text-muted">Your connection is now available in the provider list.</p>
            </div>
          )}
        </div>
        {enteringCallback && <>
          {!secondLink && <p className="text-sm text-text-muted">Open the sign-in link and choose your Amazon Quick account.</p>}
          <div className="flex gap-2">
            <Input value={authUrl} aria-label={secondLink ? "Step 2 sign-in link" : "Step 1 sign-in link"} readOnly className="min-w-0 flex-1 font-mono text-xs" />
            <Button variant="secondary" onClick={() => copy(authUrl, `auth-url-${linkStep}`)} disabled={busy}>
              {copied === `auth-url-${linkStep}` ? "Copied" : "Copy"}
            </Button>
          </div>
          <Button onClick={() => window.open(authUrl, "_blank", "noopener,noreferrer")} disabled={busy}>
            {secondLink ? "Open step 2 sign-in link" : "Open step 1 sign-in link"}
          </Button>
          <Input id="aws-quick-callback" label={secondLink ? "New callback URL" : "Callback URL"} value={callbackUrl} onChange={(event) => setCallbackUrl(event.target.value)} placeholder="Paste the full localhost callback URL" hint="Copy the address from your browser even if the localhost page cannot load." className="font-mono text-xs" disabled={busy} />
          <Button onClick={finish} disabled={!callbackUrl.trim() || busy} loading={step === "submitting"}>
            {step === "submitting" ? (secondLink ? "Connecting account…" : "Preparing step 2…") : (secondLink ? "Complete sign-in" : "Continue to step 2")}
          </Button>
          {!secondLink && <div>
            <Button variant="secondary" onClick={importExisting} disabled={busy} loading={step === "importing"}>Use an existing Quick login on this machine</Button>
          </div>}
        </>}
        {step === "success" && <Button onClick={onClose}>Done</Button>}
        {error && <p role="alert" className="text-sm text-red-500 break-words">{error}</p>}
      </div>
    </Modal>
  );
}

AwsQuickAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onSuccess: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
