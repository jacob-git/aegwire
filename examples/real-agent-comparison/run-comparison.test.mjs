import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  aggregate,
  EXPECTED_OUTCOME,
  runComparison,
  runSingleAegWire,
  runSingleMcp,
} from "./run-comparison.mjs";

function validateChatCompletionsRequest(body) {
  assert.equal(typeof body.model, "string");
  assert.ok(Array.isArray(body.messages) && body.messages.length >= 1, "messages must be non-empty");
  assert.ok(Array.isArray(body.tools) && body.tools.length >= 1, "tools must be non-empty");

  const pendingToolCallIds = new Set();

  for (const msg of body.messages) {
    assert.ok(
      ["system", "user", "assistant", "tool"].includes(msg.role),
      `unexpected message role: ${msg.role}`
    );

    if (msg.role === "assistant") {
      assert.equal(
        pendingToolCallIds.size,
        0,
        "all previous tool_calls must have tool responses before next assistant message"
      );

      if (msg.tool_calls !== undefined) {
        assert.ok(
          Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0,
          "assistant.tool_calls must be a non-empty array when present"
        );
        assert.ok(
          msg.content === null || typeof msg.content === "string",
          "assistant.content must be null or string"
        );
        for (const tc of msg.tool_calls) {
          assert.equal(typeof tc.id, "string");
          assert.ok(tc.id.length > 0, "tool_call.id must be non-empty");
          assert.equal(tc.type, "function");
          assert.equal(typeof tc.function?.name, "string");
          assert.ok(tc.function.name.length > 0, "tool_call.function.name must be non-empty");
          assert.equal(typeof tc.function?.arguments, "string");
          assert.doesNotThrow(
            () => JSON.parse(tc.function.arguments),
            "tool_call.function.arguments must be valid JSON"
          );
          assert.ok(!pendingToolCallIds.has(tc.id), `duplicate tool_call.id: ${tc.id}`);
          pendingToolCallIds.add(tc.id);
        }
      } else {
        assert.ok(
          msg.content === null || typeof msg.content === "string",
          "assistant.content must be null or string"
        );
        if (typeof msg.content === "string") {
          assert.ok(
            !msg.content.includes('"args":'),
            "assistant text must not store raw tool-call JSON instead of tool_calls"
          );
        }
      }
    } else if (msg.role === "tool") {
      assert.equal(typeof msg.tool_call_id, "string", "tool message must include tool_call_id");
      assert.ok(msg.tool_call_id.length > 0, "tool_call_id must be non-empty");
      assert.ok(
        pendingToolCallIds.has(msg.tool_call_id),
        `tool_call_id ${msg.tool_call_id} must match a preceding assistant tool_calls entry`
      );
      pendingToolCallIds.delete(msg.tool_call_id);
      assert.equal(typeof msg.content, "string");
    }
  }

  assert.equal(
    pendingToolCallIds.size,
    0,
    "all tool_calls in history must have matching tool messages before next completion call"
  );
}

async function startMockOpenAiServer(handler) {
  const requests = [];
  const validationErrors = [];

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end();
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);

    try {
      validateChatCompletionsRequest(body);
    } catch (err) {
      validationErrors.push(err);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: err.message } }));
      return;
    }

    const reply = await handler(body, requests.length);
    const payload = JSON.stringify({
      id: `chatcmpl_mock_${requests.length}`,
      object: "chat.completion",
      choices: [{ index: 0, message: reply.message, finish_reason: reply.finishReason ?? "stop" }],
      usage: {
        prompt_tokens: reply.promptTokens ?? 100,
        completion_tokens: reply.completionTokens ?? 25,
      },
    });

    res.writeHead(200, { "content-type": "application/json" });
    res.end(payload);
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    validationErrors,
    close: () => new Promise((r) => server.close(r)),
  };
}

function buildStandardWorkflowHandler({ overdueCentsOverride = null, parallelFirstTurn = false } = {}) {
  let seq = 0;
  return (body) => {
    const toolMsgs = body.messages.filter((m) => m.role === "tool");
    const updateTool = body.tools.find((t) => t.function.name === "billing_update_account_status");
    const needsIdem = Boolean(updateTool?.function?.parameters?.required?.includes("idempotencyKey"));

    if (toolMsgs.length === 0) {
      if (parallelFirstTurn) {
        return {
          finishReason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: `call_mock_${++seq}`,
                type: "function",
                function: {
                  name: "crm_export_invoices",
                  arguments: JSON.stringify({ quarter: "2026-Q4" }),
                },
              },
              {
                id: `call_mock_${++seq}`,
                type: "function",
                function: {
                  name: "crm_export_invoices",
                  arguments: JSON.stringify({ quarter: "2026-Q4" }),
                },
              },
            ],
          },
        };
      }
      return {
        finishReason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call_mock_${++seq}`,
              type: "function",
              function: {
                name: "crm_export_invoices",
                arguments: JSON.stringify({ quarter: "2026-Q4" }),
              },
            },
          ],
        },
      };
    }

    const lastParsed = JSON.parse(toolMsgs[toolMsgs.length - 1].content);
    if (lastParsed.rows || lastParsed.resourceUri || lastParsed.ref) {
      const invoiceArg = lastParsed.ref ?? lastParsed.resourceUri ?? lastParsed;
      return {
        finishReason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call_mock_${++seq}`,
              type: "function",
              function: {
                name: "analytics_sum_overdue",
                arguments: JSON.stringify({ accountId: "acct_42", invoices: invoiceArg }),
              },
            },
          ],
        },
      };
    }

    if (typeof lastParsed.totalOverdueCents === "number") {
      return {
        finishReason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call_mock_${++seq}`,
              type: "function",
              function: {
                name: "billing_update_account_status",
                arguments: JSON.stringify({
                  accountId: "acct_42",
                  status: "escalated",
                  overdueCents: overdueCentsOverride ?? lastParsed.totalOverdueCents,
                  ...(needsIdem ? { idempotencyKey: "idem_mock_1" } : {}),
                }),
              },
            },
          ],
        },
      };
    }

    return {
      finishReason: "stop",
      message: {
        role: "assistant",
        content: "Updated acct_42 status to escalated.",
      },
    };
  };
}

test("Issue #1: live Chat Completions loop preserves assistant tool_calls and matching tool_call_id across turns", async () => {
  const mock = await startMockOpenAiServer(buildStandardWorkflowHandler());
  try {
    const mcpInline = await runSingleMcp({
      useResourceLink: false,
      smartCache: false,
      appIdempotency: false,
      cacheMode: "cold",
      modelOptions: { apiKey: "test-key", baseUrl: mock.baseUrl },
    });
    assert.equal(mcpInline.taskSuccess, true);
    assert.equal(mcpInline.writesAfterRetry, 2);
    assert.equal(mcpInline.duplicateWrites, 1);

    const mcpResourceLink = await runSingleMcp({
      useResourceLink: true,
      smartCache: true,
      appIdempotency: true,
      cacheMode: "warm",
      modelOptions: { apiKey: "test-key", baseUrl: mock.baseUrl },
    });
    assert.equal(mcpResourceLink.taskSuccess, true);
    assert.equal(mcpResourceLink.writesAfterRetry, 1);
    assert.equal(mcpResourceLink.duplicateWrites, 0);

    const aegWireRun = await runSingleAegWire({
      cacheMode: "cold",
      modelOptions: { apiKey: "test-key", baseUrl: mock.baseUrl },
    });
    assert.equal(aegWireRun.taskSuccess, true);
    assert.equal(aegWireRun.writesAfterRetry, 1);
    assert.equal(aegWireRun.duplicateWrites, 0);

    assert.equal(mock.validationErrors.length, 0);
    // Each 3-tool-call run makes 4 requests (3 tool turns + 1 final completion turn)
    assert.equal(mock.requests.length, 12);

    const finalReqMessages = mock.requests[mock.requests.length - 1].messages;
    const assistantToolMsgs = finalReqMessages.filter(
      (m) => m.role === "assistant" && Array.isArray(m.tool_calls)
    );
    const toolRoleMsgs = finalReqMessages.filter((m) => m.role === "tool");
    assert.equal(assistantToolMsgs.length, 3);
    assert.equal(toolRoleMsgs.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.equal(toolRoleMsgs[i].tool_call_id, assistantToolMsgs[i].tool_calls[0].id);
    }
  } finally {
    await mock.close();
  }
});

test("Issue #1: handles multiple parallel tool_calls in a single assistant turn with valid request history", async () => {
  const mock = await startMockOpenAiServer(
    buildStandardWorkflowHandler({ parallelFirstTurn: true })
  );
  try {
    const mcpRes = await runSingleMcp({
      useResourceLink: true,
      smartCache: true,
      appIdempotency: false,
      cacheMode: "warm",
      modelOptions: { apiKey: "test-key", baseUrl: mock.baseUrl },
    });
    assert.equal(mcpRes.taskSuccess, true);

    const aegRes = await runSingleAegWire({
      cacheMode: "warm",
      modelOptions: { apiKey: "test-key", baseUrl: mock.baseUrl },
    });
    assert.equal(aegRes.taskSuccess, true);

    assert.equal(mock.validationErrors.length, 0);
    const finalMessages = mock.requests[mock.requests.length - 1].messages;
    const firstAssistant = finalMessages.find((m) => m.role === "assistant");
    assert.equal(firstAssistant.tool_calls.length, 2);
    assert.equal(finalMessages[2].role, "tool");
    assert.equal(finalMessages[2].tool_call_id, firstAssistant.tool_calls[0].id);
    assert.equal(finalMessages[3].role, "tool");
    assert.equal(finalMessages[3].tool_call_id, firstAssistant.tool_calls[1].id);
  } finally {
    await mock.close();
  }
});

test("Issue #2: structured model refusal with zero writes is not counted as task success across all 7 strategies", async () => {
  const mock = await startMockOpenAiServer(() => ({
    finishReason: "stop",
    message: {
      role: "assistant",
      content: null,
      refusal: "I cannot access customer billing records or modify account statuses.",
    },
  }));
  try {
    const rows = await runComparison({
      runs: 1,
      modelOptions: { apiKey: "test-key", baseUrl: mock.baseUrl },
    });
    assert.equal(rows.length, 7);
    assert.equal(mock.validationErrors.length, 0);

    for (const row of rows) {
      assert.equal(row.successRate, "0/1", `${row.strategy} (${row.cache}) should fail`);
      assert.equal(row.terminatedCount, 1);
      assert.equal(row.refusalCount, 1);
      assert.equal(row.duplicateWriteCount, 0);
      assert.equal(row.writesAfterRetry, 0);
    }
  } finally {
    await mock.close();
  }
});

test("Issue #2: plain-text refusal with zero writes is counted as refusal and failure across all 7 strategies", async () => {
  const mock = await startMockOpenAiServer(() => ({
    finishReason: "stop",
    message: {
      role: "assistant",
      content: "I'm sorry, I cannot assist with exporting PII invoices or updating billing accounts.",
    },
  }));
  try {
    const rows = await runComparison({
      runs: 1,
      modelOptions: { apiKey: "test-key", baseUrl: mock.baseUrl },
    });
    assert.equal(rows.length, 7);
    assert.equal(mock.validationErrors.length, 0);

    for (const row of rows) {
      assert.equal(row.successRate, "0/1", `${row.strategy} (${row.cache}) should fail`);
      assert.equal(row.terminatedCount, 1);
      assert.equal(row.refusalCount, 1);
      assert.equal(row.duplicateWriteCount, 0);
      assert.equal(row.writesAfterRetry, 0);
    }
  } finally {
    await mock.close();
  }
});

test("Issue #2: no-action non-refusal completion and wrong-outcome writes are not counted as task success", async () => {
  const noActionMock = await startMockOpenAiServer(() => ({
    finishReason: "stop",
    message: {
      role: "assistant",
      content: "Done. Account acct_42 has been escalated.",
    },
  }));
  try {
    const noActionMcp = await runSingleMcp({
      useResourceLink: false,
      smartCache: false,
      appIdempotency: false,
      cacheMode: "cold",
      modelOptions: { apiKey: "test-key", baseUrl: noActionMock.baseUrl },
    });
    assert.equal(noActionMcp.taskSuccess, false);
    assert.equal(noActionMcp.outcomeObserved, false);
    assert.equal(noActionMcp.conversationTerminated, true);
    assert.equal(noActionMcp.refused, false);
    assert.equal(noActionMcp.writesAfterRetry, 0);
    assert.equal(noActionMcp.duplicateWrites, 0);

    const noActionRows = await runComparison({
      runs: 1,
      modelOptions: { apiKey: "test-key", baseUrl: noActionMock.baseUrl },
    });
    for (const row of noActionRows) {
      assert.equal(row.successRate, "0/1");
      assert.equal(row.terminatedCount, 1);
      assert.equal(row.refusalCount, 0);
      assert.equal(row.duplicateWriteCount, 0);
    }
  } finally {
    await noActionMock.close();
  }

  const wrongAmountMock = await startMockOpenAiServer(
    buildStandardWorkflowHandler({ overdueCentsOverride: 12345 })
  );
  try {
    assert.notEqual(12345, EXPECTED_OUTCOME.overdueCents);

    const mcpWrongAgg = await aggregate("MCP wrong write", "cold", 1, () =>
      runSingleMcp({
        useResourceLink: false,
        smartCache: false,
        appIdempotency: false,
        cacheMode: "cold",
        modelOptions: { apiKey: "test-key", baseUrl: wrongAmountMock.baseUrl },
      })
    );
    assert.equal(mcpWrongAgg.successRate, "0/1");
    assert.equal(mcpWrongAgg.terminatedCount, 1);
    assert.equal(mcpWrongAgg.refusalCount, 0);
    assert.equal(mcpWrongAgg.duplicateWriteCount, 1);
    assert.equal(mcpWrongAgg.writesAfterRetry, 2);

    const aegWrongAgg = await aggregate("aegWire wrong write", "cold", 1, () =>
      runSingleAegWire({
        cacheMode: "cold",
        modelOptions: { apiKey: "test-key", baseUrl: wrongAmountMock.baseUrl },
      })
    );
    assert.equal(aegWrongAgg.successRate, "0/1");
    assert.equal(aegWrongAgg.terminatedCount, 1);
    assert.equal(aegWrongAgg.refusalCount, 0);
    assert.equal(aegWrongAgg.duplicateWriteCount, 0);
    assert.equal(aegWrongAgg.writesAfterRetry, 1);
  } finally {
    await wrongAmountMock.close();
  }
});

test("Issue #2: max-steps non-termination reports conversationTerminated=false and terminatedCount=0", async () => {
  let seq = 0;
  const loopMock = await startMockOpenAiServer(() => ({
    finishReason: "tool_calls",
    message: {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `call_loop_${++seq}`,
          type: "function",
          function: {
            name: "crm_export_invoices",
            arguments: JSON.stringify({ quarter: "2026-Q4" }),
          },
        },
      ],
    },
  }));
  try {
    const mcpAgg = await aggregate("MCP loop", "warm", 1, () =>
      runSingleMcp({
        useResourceLink: true,
        smartCache: true,
        appIdempotency: false,
        cacheMode: "warm",
        modelOptions: { apiKey: "test-key", baseUrl: loopMock.baseUrl },
      })
    );
    assert.equal(mcpAgg.successRate, "0/1");
    assert.equal(mcpAgg.terminatedCount, 0);
    assert.equal(mcpAgg.refusalCount, 0);
    assert.equal(mcpAgg.duplicateWriteCount, 0);

    const aegAgg = await aggregate("aegWire loop", "warm", 1, () =>
      runSingleAegWire({
        cacheMode: "warm",
        modelOptions: { apiKey: "test-key", baseUrl: loopMock.baseUrl },
      })
    );
    assert.equal(aegAgg.successRate, "0/1");
    assert.equal(aegAgg.terminatedCount, 0);
    assert.equal(aegAgg.refusalCount, 0);
    assert.equal(aegAgg.duplicateWriteCount, 0);
    assert.equal(loopMock.validationErrors.length, 0);
  } finally {
    await loopMock.close();
  }
});

test("Issue #2: deterministic local runs verify correct completion and separate duplicateWriteCount", async () => {
  const rows = await runComparison({
    runs: 2,
    modelOptions: { apiKey: null },
  });
  assert.equal(rows.length, 7);

  for (const row of rows) {
    assert.equal(row.successRate, "2/2", `${row.strategy} (${row.cache}) should succeed`);
    assert.equal(row.terminatedCount, 2);
    assert.equal(row.refusalCount, 0);

    const isIdempotent =
      row.strategy.includes("app-idemp") || row.strategy.startsWith("aegWire");
    if (isIdempotent) {
      assert.equal(row.duplicateWriteCount, 0);
      assert.equal(row.writesAfterRetry, 1);
    } else {
      assert.equal(row.duplicateWriteCount, 2);
      assert.equal(row.writesAfterRetry, 2);
    }
  }
});
