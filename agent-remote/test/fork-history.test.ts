import { expect, it } from "bun:test";
import { forkHistory } from "../src/acp/fork-history.ts";

it("keeps visible chunks in order and excludes private thoughts and tool data", () => {
  const history = forkHistory([
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "secret" } },
    { sessionUpdate: "tool_call", toolCallId: "id", title: "secret", rawInput: { key: "secret" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "two" } },
  ]);
  expect(JSON.parse(history!)).toEqual({ truncated: false, messages: [
    { role: "user", text: "hello" }, { role: "assistant", text: "onetwo" },
  ] });
  expect(forkHistory([])).toBeUndefined();
});

it("bounds the transcript and keeps the latest text", () => {
  const history = forkHistory([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" + "x".repeat(30000) + "recent" } },
  ]);
  expect(history).not.toContain("old");
  expect(history).toContain("recent");
  expect(JSON.parse(history!).truncated).toBe(true);
});
