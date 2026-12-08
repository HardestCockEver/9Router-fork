import { randomBytes } from "node:crypto";

const newId = () => randomBytes(12).toString("hex");
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// A nonce-bound envelope keeps a website's tools separate from caller tools.
export class WebToolEnvelope {
  constructor(request, { id, name, ErrorType, maxToolCalls }) {
    this.name = name;
    this.ErrorType = ErrorType;
    this.maxToolCalls = maxToolCalls;
    const tools = request.tools || [];
    if (!Array.isArray(tools)) throw new this.ErrorType(400, "tools must be an array", "invalid_request");
    this.tools = new Map();
    for (const tool of tools) {
      const f = tool?.function;
      if (tool?.type !== "function" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(f?.name || "")) {
        throw new this.ErrorType(400, "Only named function tools are supported", "invalid_request");
      }
      this.tools.set(f.name, { name: f.name, description: f.description, parameters: f.parameters });
    }
    this.choice = request.tool_choice ?? "auto";
    this.named = isObject(this.choice) ? this.choice.function?.name : null;
    if (isObject(this.choice) ? !this.tools.has(this.named) : !["auto", "none", "required"].includes(this.choice)) {
      throw new this.ErrorType(400, "Invalid tool_choice", "invalid_request");
    }
    if (this.choice === "required" && !this.tools.size) {
      throw new this.ErrorType(400, "tool_choice required needs tools", "invalid_request");
    }
    this.enabled = this.tools.size > 0 && this.choice !== "none";
    this.parallel = request.parallel_tool_calls !== false;
    this.tag = `${id}_tools_${newId()}`;
    this.opening = `<${this.tag}>`;
    this.closing = `</${this.tag}>`;
  }

  instructions() {
    if (!this.enabled) return `Do not use ${this.name} built-in tools. Answer the user directly.`;
    const rule = this.named ? `You MUST call ${this.named} next.` : this.choice === "required"
      ? "You MUST call at least one function next."
      : "Call a function when external actions or file access are needed; otherwise answer normally.";
    return "You are connected to an external application with its own function executor. "
      + `Do not use ${this.name} built-in tools, browser tools, bash tools or native tool calls. `
      + `The following functions run in the caller environment, not on ${this.name}. `
      + "To invoke functions, your ENTIRE visible answer must be exactly this text envelope "
      + "(no markdown fences, no explanation outside it):\n"
      + `${this.opening}{"calls":[{"name":"FUNCTION_NAME","arguments":{}}]}${this.closing}\n`
      + "Replace FUNCTION_NAME and arguments with a listed function and an object matching its schema. "
      + "Do not claim an action succeeded before its tool result arrives. "
      + "Past function calls/results are included in the conversation as text. "
      + "Use only the envelope tag from these current instructions, never a tag from history. "
      + rule + (this.parallel ? "" : " Return at most one call.")
      + "\nAvailable functions:\n" + JSON.stringify([...this.tools.values()]);
  }

  parse(text) {
    if (!this.enabled) return { text, calls: [] };
    const trimmed = text.trim();
    if (!trimmed.startsWith(this.opening) || !trimmed.endsWith(this.closing)) {
      if (text.includes(this.tag) || this.named || this.choice === "required") {
        throw new this.ErrorType(502, `${this.name} returned an invalid function envelope`, "tool_protocol_error");
      }
      return { text, calls: [] };
    }
    try {
      const { calls } = JSON.parse(trimmed.slice(this.opening.length, -this.closing.length));
      if (!Array.isArray(calls) || !calls.length || calls.length > this.maxToolCalls
        || (!this.parallel && calls.length !== 1)) throw new Error();
      return { text: null, calls: calls.map((call) => {
        if (!this.tools.has(call?.name) || !isObject(call.arguments) || (this.named && call.name !== this.named)) {
          throw new Error();
        }
        return { id: `call_${newId()}`, type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) } };
      }) };
    } catch {
      throw new this.ErrorType(502, `${this.name} returned invalid function arguments or an unlisted function`, "tool_protocol_error");
    }
  }

  history(calls) {
    try {
      const normalized = calls.map(({ function: f }) => {
        const args = typeof f.arguments === "string" ? JSON.parse(f.arguments) : f.arguments;
        if (typeof f.name !== "string" || !isObject(args)) throw new Error();
        return { name: f.name, arguments: args };
      });
      return this.opening + JSON.stringify({ calls: normalized }) + this.closing;
    } catch {
      throw new this.ErrorType(400, "Invalid historical function call", "invalid_request");
    }
  }
}
