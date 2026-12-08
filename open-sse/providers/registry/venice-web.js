import { VENICE_WEB, VENICE_WEB_MODEL } from "../../config/veniceWeb.js";

export default {
  id: VENICE_WEB.id,
  alias: VENICE_WEB.id,
  priority: 221,
  display: {
    name: "Venice Web", icon: "shield", color: "#DC2626", textIcon: "VW",
    website: VENICE_WEB.referer,
  },
  category: "webCookie",
  authType: "cookie",
  authHint: "Paste the __client cookie from clerk.venice.ai. Venice Web renews the session automatically. Free chat quota still applies.",
  transport: {
    baseUrl: VENICE_WEB.chatUrl,
    format: "openai",
    authType: "cookie",
    forceStream: true,
    reasoningCommitsStream: true,
  },
  models: [VENICE_WEB_MODEL],
};
