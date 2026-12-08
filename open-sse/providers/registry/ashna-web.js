import { ASHNA_WEB, ASHNA_DEFAULT_MODEL } from "../../config/ashnaWeb.js";

export default {
  id: ASHNA_WEB.id,
  alias: ASHNA_WEB.id,
  priority: 220,
  display: {
    name: "Ashna Web", icon: "auto_awesome", color: "#8B5CF6", textIcon: "AW",
    website: ASHNA_WEB.origin,
  },
  category: "webCookie",
  authType: "cookie",
  authHint: "Paste the ashna-web cookie value from app.ashna.ai, a full Cookie header, or a Cookie Editor JSON export.",
  transport: {
    baseUrl: ASHNA_WEB.chatUrl,
    format: "openai",
    authType: "cookie",
    forceStream: true,
    // Once thinking is visible, switching candidates would merge two answers.
    reasoningCommitsStream: true,
  },
  models: [{ id: ASHNA_DEFAULT_MODEL.id, name: "Claude Opus 5", supportsReasoning: true }],
  passthroughModels: true,
  thinkingConfig: { options: ["auto", "low", "high", "max"], defaultMode: "auto" },
};
