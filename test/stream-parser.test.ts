import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createStreamParserState,
  parseNdjsonLine,
  parseOpenAiSseLine,
} from "../src/stream-parser.ts";

describe("parseNdjsonLine", () => {
  it("parses Claude stream-json deltas without duplicating final assistant/result text", () => {
    const state = createStreamParserState();

    const e1 = parseNdjsonLine(
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } },
      }),
      state,
      "claude",
    );
    const e2 = parseNdjsonLine(
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "world" } },
      }),
      state,
      "claude",
    );
    const e3 = parseNdjsonLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/index.ts" } },
            { type: "text", text: "Hello world" },
          ],
        },
      }),
      state,
      "claude",
    );
    const e4 = parseNdjsonLine(
      JSON.stringify({ type: "result", session_id: "sess-123", result: "Hello world" }),
      state,
      "claude",
    );

    assert.deepEqual(e1, [{ type: "text", text: "Hello " }]);
    assert.deepEqual(e2, [{ type: "text", text: "world" }]);
    assert.deepEqual(e3, [{ type: "tool", toolName: "Read", toolDetail: "src/index.ts" }]);
    assert.equal(state.emittedText, "Hello world");
    assert.ok(e4.some((e) => e.type === "session" && e.sessionId === "sess-123"));
    assert.ok(e4.some((e) => e.type === "done"));
  });

  it("parses Codex exec --json events", () => {
    const state = createStreamParserState();

    const e1 = parseNdjsonLine(
      JSON.stringify({
        type: "item.started",
        item: { id: "cmd1", type: "command_execution", command: "npm test" },
      }),
      state,
      "codex",
    );
    const e2 = parseNdjsonLine(
      JSON.stringify({
        type: "item.completed",
        item: { id: "msg1", type: "agent_message", text: "All tests pass." },
      }),
      state,
      "codex",
    );

    assert.deepEqual(e1, [{ type: "tool", toolName: "shell", toolDetail: "npm test" }]);
    assert.deepEqual(e2, [{ type: "text", text: "All tests pass." }]);
  });

  it("falls back cleanly to raw text when line is not JSON", () => {
    const state = createStreamParserState();
    const events = parseNdjsonLine("Plain text line from CLI", state, "generic");
    assert.deepEqual(events, [{ type: "text", text: "Plain text line from CLI\n" }]);
  });

  it("extracts Claude stream-json permission_denials and tool_result denials regardless of chat language", () => {
    const state = createStreamParserState();

    parseNdjsonLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "python3 build_v6.py" } },
          ],
        },
      }),
      state,
      "claude",
    );

    const userEvents = parseNdjsonLine(
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_1",
              is_error: true,
              content: "Claude requested permissions to use Bash, but you haven't granted it yet.",
            },
          ],
        },
      }),
      state,
      "claude",
    );

    const resultEvents = parseNdjsonLine(
      JSON.stringify({
        type: "result",
        result: "Yapamadım.",
        permission_denials: [
          { tool_name: "Bash", tool_use_id: "tu_2", tool_input: { command: "unzip report.docx" } },
          { tool_name: "Read", tool_use_id: "tu_3", tool_input: { file_path: "/Volumes/Data/r.docx" } },
        ],
      }),
      state,
      "claude",
    );

    const denials = [...userEvents, ...resultEvents]
      .filter((e) => e.type === "permission_denial" && e.denial)
      .map((e) => e.denial!);

    assert.ok(denials.some((d) => d.allowRule === "Bash(python3:*)"));
    assert.ok(denials.some((d) => d.allowRule === "Bash(unzip:*)"));
    assert.ok(denials.some((d) => d.toolName === "Read" && d.detail === "/Volumes/Data/r.docx"));
  });

  it("parses Agy stream-json init, step_update tool & text_delta, and nested result without duplicating text", () => {
    const state = createStreamParserState();

    const eInit = parseNdjsonLine(
      JSON.stringify({
        event: "init",
        conversation_id: "agy-conv-1",
        init: { cwd: "/tmp/proj", permission_mode: "accept-edits" },
      }),
      state,
      "agy",
    );
    assert.ok(eInit.some((e) => e.type === "session" && e.sessionId === "agy-conv-1"));

    const eToolStart = parseNdjsonLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "agy-conv-1",
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "view_file",
          tool_info: { name: "view_file", parameters: { Path: "/tmp/proj/report.docx" } },
        },
      }),
      state,
      "agy",
    );
    const eToolDone = parseNdjsonLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "agy-conv-1",
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "view_file",
          tool_info: { name: "view_file", parameters: { Path: "/tmp/proj/report.docx" } },
        },
      }),
      state,
      "agy",
    );
    assert.ok(eToolStart.some((e) => e.type === "tool" && e.toolName === "view_file" && e.toolDetail === "/tmp/proj/report.docx"));
    assert.equal(eToolDone.some((e) => e.type === "tool"), false, "DONE for same step_index should not duplicate tool");

    const eDelta1 = parseNdjsonLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "agy-conv-1",
          step_index: 3,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "Hayır, ",
        },
      }),
      state,
      "agy",
    );
    const eDelta2 = parseNdjsonLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "agy-conv-1",
          step_index: 3,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "filigran yok.\n",
        },
      }),
      state,
      "agy",
    );
    const eResult = parseNdjsonLine(
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "agy-conv-1",
          status: "SUCCESS",
          response: "Hayır, filigran yok.\n",
        },
      }),
      state,
      "agy",
    );

    assert.ok(eDelta1.some((e) => e.type === "text" && e.text === "Hayır, "));
    assert.ok(eDelta2.some((e) => e.type === "text" && e.text === "filigran yok.\n"));
    assert.equal(state.emittedText, "Hayır, filigran yok.\n");
    assert.equal(eResult.some((e) => e.type === "text"), false, "result.response should not duplicate streamed text");
    assert.ok(eResult.some((e) => e.type === "done"));

    // Fallback when Agy emits only result.response without prior text_delta
    const stateNoDelta = createStreamParserState();
    const eFallback = parseNdjsonLine(
      JSON.stringify({
        event: "result",
        result: { conversation_id: "agy-conv-2", status: "SUCCESS", response: "Direct result answer" },
      }),
      stateNoDelta,
      "agy",
    );
    assert.ok(eFallback.some((e) => e.type === "text" && e.text === "Direct result answer"));
    assert.equal(stateNoDelta.emittedText, "Direct result answer");

    // Error status inside nested result object
    const stateErr = createStreamParserState();
    const eErr = parseNdjsonLine(
      JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "Quota exceeded" },
      }),
      stateErr,
      "agy",
    );
    assert.ok(eErr.some((e) => e.type === "error" && e.text === "Quota exceeded"));

    // Intermediate tool step with state: "ERROR" that recovers to SUCCESS must NOT emit a fatal turn error
    const stateRecovered = createStreamParserState();
    const eFailedTool = parseNdjsonLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "agy-conv-3",
          step_index: 2,
          state: "ERROR",
          step_type: "tool",
          tool_name: "view_file",
          tool_info: { name: "view_file", parameters: { Path: "/tmp/missing.txt" } },
        },
      }),
      stateRecovered,
      "agy",
    );
    assert.equal(eFailedTool.some((e) => e.type === "error"), false, "intermediate tool ERROR must not fail the turn");

    const eRecovDelta = parseNdjsonLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "agy-conv-3",
          step_index: 3,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "Recovered cleanly.",
        },
      }),
      stateRecovered,
      "agy",
    );
    const eRecovResult = parseNdjsonLine(
      JSON.stringify({
        event: "result",
        result: { conversation_id: "agy-conv-3", status: "SUCCESS", response: "Recovered cleanly." },
      }),
      stateRecovered,
      "agy",
    );
    assert.ok(eRecovDelta.some((e) => e.type === "text" && e.text === "Recovered cleanly."));
    assert.equal(eRecovResult.some((e) => e.type === "error"), false);
    assert.equal(stateRecovered.emittedText, "Recovered cleanly.");
  });
});

describe("parseOpenAiSseLine", () => {
  it("parses DeepSeek SSE reasoning_content, content, and [DONE]", () => {
    const r1 = parseOpenAiSseLine(
      'data: {"choices":[{"delta":{"reasoning_content":"Step 1"}}]}',
    );
    const r2 = parseOpenAiSseLine(
      'data: {"choices":[{"delta":{"content":"Answer: 42"}}]}',
    );
    const r3 = parseOpenAiSseLine("data: [DONE]");

    assert.deepEqual(r1, [{ type: "reasoning", text: "Step 1" }]);
    assert.deepEqual(r2, [{ type: "text", text: "Answer: 42" }]);
    assert.deepEqual(r3, [{ type: "done" }]);
  });
});
