export const MUSE2API_ID = "muse2api";
export const MUSE2API_ORIGIN = "http://127.0.0.1:18610";

const api = `${MUSE2API_ORIGIN}/v1`;
const chat = { format: "openai", baseUrl: `${api}/chat/completions` };
const timeoutMs = 330_000;

export default {
  id: MUSE2API_ID,
  category: "apikey",
  features: { usage: true, usageApikey: true },
  display: {
    name: "Muse Web",
    icon: "auto_awesome",
    color: "#7C3AED",
    textIcon: "MU",
    website: "https://muse.ai",
    notice: {
      text: "Connect your Muse account in the local muse2api admin panel. This provider uses the sidecar's API key.",
    },
  },
  serviceKinds: ["llm", "image", "video"],
  transport: { ...chat, validateUrl: `${api}/models`, timeoutMs },
  transports: [
    chat,
    { format: "openai-responses", baseUrl: `${api}/responses`, thinkingFormat: "openai-responses" },
    { format: "claude", baseUrl: `${api}/messages` },
  ],
  imageConfig: { baseUrl: `${api}/images/generations`, timeoutMs: 630_000 },
  videoConfig: { baseUrl: `${api}/videos`, executorDriven: true, timeoutMs: 630_000 },
  models: [
    { id: "muse-spark", name: "Muse Spark", supportedFormats: ["openai", "openai-responses", "claude"] },
    { id: "muse-image", name: "Muse Image", params: ["size"], kind: "image" },
    { id: "muse-image-2.0", name: "Muse Image 2.0", params: ["size"], kind: "image" },
    { id: "muse-video", name: "Muse Video", params: ["size", "seconds", "image"], kind: "video" },
    { id: "muse-video-2.0", name: "Muse Video 2.0", params: ["size", "seconds", "image"], kind: "video" },
  ],
};
