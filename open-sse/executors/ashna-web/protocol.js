import { randomBytes } from "node:crypto";
import { ASHNA_WEB } from "../../config/ashnaWeb.js";
import { ROLE } from "../../translator/schema/roles.js";
import { normalizeSessionCookieHeader } from "../../utils/webCookieAuth.js";
import { WebToolEnvelope } from "../../utils/webToolEnvelope.js";

const newId = () => randomBytes(12).toString("hex");
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export class AshnaError extends Error {
  constructor(status, message, code = "upstream_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function ashnaCookie(raw) {
  let cookie;
  try {
    cookie = normalizeSessionCookieHeader(String(raw || ""), ASHNA_WEB.cookieName);
  } catch {
    throw new AshnaError(401, "Invalid Ashna cookie export", "authentication_error");
  }
  if (!cookie || /[\r\n]/.test(cookie) || !cookie.split(";").some((part) =>
    part.trim().startsWith(`${ASHNA_WEB.cookieName}=`) && part.trim().length > ASHNA_WEB.cookieName.length + 1)) {
    throw new AshnaError(401, "Missing ashna-web session cookie", "authentication_error");
  }
  return cookie;
}

function contentText(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.some((part) => !isObject(part) || !["text", "input_text"].includes(part.type))) {
    throw new AshnaError(400, "Ashna Web currently supports text input only", "unsupported_content");
  }
  return content.map((part) => String(part.text || "")).join("\n");
}

export class AshnaToolProtocol extends WebToolEnvelope {
  constructor(request) {
    super(request, { id: "ashna", name: "Ashna", ErrorType: AshnaError, maxToolCalls: ASHNA_WEB.maxToolCalls });
  }
}

export function makeAshnaBody(request, model, protocol) {
  if (!Array.isArray(request.messages) || !request.messages.length) {
    throw new AshnaError(400, "messages must be a nonempty array", "invalid_request");
  }
  const messages = [], instructions = [];
  const message = (role, text) => ({ id: newId(), role, parts: [{ type: "text", text }] });
  for (const msg of request.messages) {
    if (!isObject(msg)) throw new AshnaError(400, "Invalid message", "invalid_request");
    let role = msg.role, text = contentText(msg.content);
    if ([ROLE.SYSTEM, ROLE.DEVELOPER].includes(role)) { instructions.push(text); continue; }
    if (role === ROLE.TOOL) {
      text = `[External function result, call id=${msg.tool_call_id || ""}]\n${text}`;
      role = ROLE.USER;
    } else if (role === ROLE.ASSISTANT && msg.tool_calls?.length) {
      text = protocol.history(msg.tool_calls);
    }
    if (![ROLE.USER, ROLE.ASSISTANT].includes(role)) {
      throw new AshnaError(400, "Unsupported message role", "invalid_request");
    }
    if (text) messages.push(message(role, text));
  }
  if (!messages.length) throw new AshnaError(400, "A user or assistant message is required", "invalid_request");
  if (instructions.some(Boolean)) messages.unshift(message(ROLE.USER,
    `[Application instructions]\n${instructions.filter(Boolean).join("\n\n")}\n[End application instructions]`));
  const reminder = `\n\n[Current external function protocol]\n${protocol.instructions()}`;
  if (messages.at(-1).role === ROLE.USER) messages.at(-1).parts[0].text += reminder;
  else messages.push(message(ROLE.USER, reminder));
  const selected = structuredClone(model);
  const effort = request.reasoning_effort || request.output_config?.effort;
  if (selected.reasoningCapability?.supportedEfforts?.includes(effort)) selected.reasoningEffort = effort;
  else if (["none", "minimal"].includes(effort) && selected.reasoningCapability?.canDisable) selected.reasoningEnabled = false;
  const chatId = newId();
  return { chatId, id: chatId, currentlySelectedBotModel: selected, messages, temporaryChatEnabled: true };
}
