import { PROVIDER_MEDIA } from "../../providers/index.js";
import { MUSE2API_ID } from "../../providers/registry/muse2api.js";
import { fetchMuse2Api, muse2ApiAuth, readMuse2ApiJson } from "../../services/muse2api.js";

export default {
  useExecutor: true,

  async executeViaExecutor(model, body, credentials) {
    const { baseUrl, timeoutMs } = PROVIDER_MEDIA[MUSE2API_ID].imageConfig;
    const { prompt, size, aspect_ratio, image, images, image_url, image_urls, reference_images } = body;
    const response = await fetchMuse2Api(baseUrl, {
      method: "POST",
      headers: { ...muse2ApiAuth(credentials.apiKey), "Content-Type": "application/json" },
      body: JSON.stringify({
        model, prompt, size, aspect_ratio, image, images, image_url, image_urls, reference_images,
        response_format: "b64_json",
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return readMuse2ApiJson(response);
  },

  normalize: (response) => response,
};
