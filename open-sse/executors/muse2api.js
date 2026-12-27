import { setTimeout as delay } from "node:timers/promises";
import { DefaultExecutor } from "./default.js";
import { PROVIDER_MEDIA } from "../providers/index.js";
import { MUSE2API_ID } from "../providers/registry/muse2api.js";
import {
  fetchMuse2Api,
  muse2ApiAuth,
  muse2ApiErrorMessage,
  readMuse2ApiJson,
} from "../services/muse2api.js";

export class Muse2ApiExecutor extends DefaultExecutor {
  constructor() {
    super(MUSE2API_ID);
  }

  async execute({ model, body, stream, credentials, signal }) {
    const url = this.buildUrl(model, stream, 0, credentials);
    const transformedBody = this.transformRequest(model, body, stream, credentials);
    const headers = this.buildHeaders(credentials, stream, url, model, transformedBody);
    const connect = new AbortController();
    const timer = setTimeout(() => connect.abort(new Error("muse2api response timed out")), this.config.timeoutMs);
    try {
      const response = await fetchMuse2Api(url, {
        method: "POST",
        headers,
        body: JSON.stringify(transformedBody),
        signal: signal ? AbortSignal.any([signal, connect.signal]) : connect.signal,
      });
      return { response, url, headers, transformedBody };
    } finally {
      clearTimeout(timer);
    }
  }

  parseError(response, text) {
    return super.parseError(response, muse2ApiErrorMessage(text));
  }

  // Match the existing executor-driven video flow, which returns inline media to clients.
  async generateMedia({ prompt, model, size, duration, resolution, images, credentials, signal }) {
    const { baseUrl, timeoutMs } = PROVIDER_MEDIA[MUSE2API_ID].videoConfig;
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const headers = muse2ApiAuth(credentials.apiKey);
    const created = await fetchMuse2Api(baseUrl, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt, size, duration, resolution, images }),
      signal: requestSignal,
    }).then(readMuse2ApiJson);
    if (typeof created.id !== "string" || !/^[\w-]+$/.test(created.id)) {
      throw new Error("muse2api did not return a valid video task ID");
    }
    const taskUrl = `${baseUrl}/${created.id}`;
    while (true) {
      await delay(2_000, undefined, { signal: requestSignal });
      const task = await fetchMuse2Api(taskUrl, { headers, signal: requestSignal }).then(readMuse2ApiJson);
      if (task.status === "failed" || task.status === "cancelled") {
        throw new Error(task.error || "muse2api video generation failed");
      }
      if (task.status === "completed") break;
    }
    const media = await fetchMuse2Api(`${taskUrl}/content`, { headers, signal: requestSignal });
    if (!media.ok) await readMuse2ApiJson(media);
    return [{ mime: "video/mp4", b64: Buffer.from(await media.arrayBuffer()).toString("base64") }];
  }
}
