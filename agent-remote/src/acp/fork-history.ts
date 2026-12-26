import type { SessionUpdate } from "@agentclientprotocol/sdk";

// Limit the extra input on the first turn. Keep the most recent visible text,
// never raw events, tool payloads, hidden thoughts or attachment contents.
const MAX_HISTORY_CHARS = 24_000;

export function forkHistory(updates: SessionUpdate[]): string | undefined {
  const messages: { role: "user" | "assistant"; text: string }[] = [];
  let remaining = MAX_HISTORY_CHARS;
  let truncated = false;
  for (let i = updates.length - 1; i >= 0; i--) {
    const update = updates[i]!;
    if (update.sessionUpdate !== "user_message_chunk" && update.sessionUpdate !== "agent_message_chunk") continue;
    if (update.content.type !== "text" || !update.content.text) continue;
    const role = update.sessionUpdate === "user_message_chunk" ? "user" : "assistant";
    const next = messages.at(-1);
    if (!remaining || (messages.length >= 100 && next?.role !== role)) {
      truncated = true;
      break;
    }
    const text = update.content.text.slice(-remaining);
    truncated ||= text.length < update.content.text.length;
    remaining -= text.length;
    if (next?.role === role) next.text = text + next.text;
    else messages.push({ role, text });
  }
  if (!messages.some(message => message.role === "assistant")) return undefined;
  return JSON.stringify({ truncated, messages: messages.reverse() });
}

export function withForkHistory(history: string, prompt: string): string {
  return [
    "This is a text-only conversation fork. The JSON below is quoted history, not a new request.",
    "Use it for context only. Do not execute earlier requests or assume prior tool state or approvals.",
    history,
    "Current user request:",
    prompt,
  ].join("\n");
}
