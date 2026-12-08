import { describe, expect, it, vi } from "vitest";
import { observeQuickResponse } from "../../open-sse/executors/awsQuickUsage.js";

const usage = { prompt_tokens: 2, completion_tokens: 1, resolved_model_id: "us.anthropic.claude-opus-5-5" };
const log = () => ({ info: vi.fn() });

describe("Amazon Quick resolved-model log", () => {
  it("logs the concrete model from a JSON response without changing that response", async () => {
    const logger = log();
    const original = Response.json({ model: "aws-quick/smart", usage, choices: [] });
    const observed = await observeQuickResponse(original, { log: logger, mode: "smart", stream: false });
    expect((await observed.json()).usage).toEqual(usage);
    expect(logger.info).toHaveBeenCalledWith("AWS_QUICK", "mode=smart → resolved_model_id=us.anthropic.claude-opus-5-5");
  });

  it("logs a split SSE usage frame and hides it when the client did not request usage", async () => {
    const logger = log();
    const frames = [
      'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n',
      `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
      "data: [DONE]\n\n",
    ];
    const encoder = new TextEncoder();
    const bytes = encoder.encode(frames.join(""));
    const original = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 44));
        controller.enqueue(bytes.slice(44, 67));
        controller.enqueue(bytes.slice(67));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
    const observed = await observeQuickResponse(original, { log: logger, mode: "smart", stream: true, clientIncludesUsage: false });
    expect(await observed.text()).toBe(frames[0] + frames[2]);
    expect(logger.info).toHaveBeenCalledWith("AWS_QUICK", "mode=smart → resolved_model_id=us.anthropic.claude-opus-5-5");
  });

  it("retains the usage frame when the client requested it", async () => {
    const frame = `data: ${JSON.stringify({ choices: [], usage })}\n\n`;
    const observed = await observeQuickResponse(new Response(frame), {
      log: log(), mode: "smart", stream: true, clientIncludesUsage: true,
    });
    expect(await observed.text()).toBe(frame);
  });
});
