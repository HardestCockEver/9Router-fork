const SAFE_MODEL_ID = /^[A-Za-z0-9._:/-]{1,180}$/;

function reportResolvedModel(log, mode, usage) {
  const resolved = usage?.resolved_model_id;
  if (typeof resolved !== "string" || !SAFE_MODEL_ID.test(resolved)) return;
  const message = `mode=${mode} → resolved_model_id=${resolved}`;
  if (log?.info) log.info("AWS_QUICK", message);
  else console.info(`[AWS_QUICK] ${message}`);
}

// Quick's adapter reports the concrete server-routed model in usage. Observe
// it before 9router's generic response translation drops provider extras.
export async function observeQuickResponse(response, { log, mode, stream, clientIncludesUsage }) {
  if (!response?.ok) return response;
  if (!stream) {
    try { reportResolvedModel(log, mode, (await response.clone().json()).usage); } catch { /* no usage */ }
    return response;
  }
  if (!response.body) return response;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  const emitFrames = (controller, text, flush = false) => {
    pending += text;
    let end;
    while ((end = pending.indexOf("\n\n")) !== -1) {
      const frame = pending.slice(0, end + 2);
      pending = pending.slice(end + 2);
      const line = frame.split("\n").find((part) => part.startsWith("data: "));
      let payload = null;
      if (line && line !== "data: [DONE]") {
        try { payload = JSON.parse(line.slice(6)); } catch { /* preserve unknown frame */ }
      }
      reportResolvedModel(log, mode, payload?.usage);
      const usageOnly = payload?.usage && Array.isArray(payload.choices) && payload.choices.length === 0;
      if (!usageOnly || clientIncludesUsage) controller.enqueue(encoder.encode(frame));
    }
    if (flush && pending) {
      controller.enqueue(encoder.encode(pending));
      pending = "";
    }
  };
  const body = new ReadableStream({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        emitFrames(controller, decoder.decode(), true);
        controller.close();
      } else {
        emitFrames(controller, decoder.decode(value, { stream: true }));
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
