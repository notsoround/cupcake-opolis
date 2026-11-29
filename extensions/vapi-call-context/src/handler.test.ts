import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createCallContextHandler } from "./handler.js";
import type { FetchLike } from "./sources/types.js";
import { DEFAULT_PERSONA_SECTIONS } from "./persona.js";
import {
  ALL_ROUTES,
  CALL_ID,
  NOW_MS,
  OWNER_NUMBER,
  SECRET,
  STRANGER_NUMBER,
  COACH_NUMBER,
  COACH_PROFILE_ENV,
  savedCoachFixture,
  stubFetch,
  testSettings,
} from "./test-fixtures.js";

type Captured = { status: number; body: unknown };

async function invoke(
  payload: unknown,
  opts: {
    headers?: Record<string, string>;
    env?: Record<string, string>;
    nowMs?: number;
    calls?: string[];
    fetchImpl?: FetchLike;
  } = {},
): Promise<Captured> {
  const handler = createCallContextHandler({
    settings: testSettings(opts.env),
    sections: DEFAULT_PERSONA_SECTIONS,
    fetchImpl: opts.fetchImpl ?? stubFetch(ALL_ROUTES, opts.calls),
    now: () => opts.nowMs ?? NOW_MS,
  });
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
    method: "POST",
    headers: opts.headers ?? { "x-vapi-secret": SECRET, "content-type": "application/json" },
  }) as unknown as IncomingMessage;
  const captured: Captured = { status: 0, body: undefined };
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader() {},
    writeHead(status: number) {
      captured.status = status;
      return this;
    },
    end(chunk?: string) {
      if (captured.status === 0) {
        captured.status = this.statusCode;
      }
      captured.body = chunk ? (JSON.parse(chunk) as unknown) : undefined;
    },
  } as unknown as ServerResponse;
  await handler(req, res);
  return captured;
}

const assistantRequest = (number: string, extra: Record<string, unknown> = {}) => ({
  message: {
    type: "assistant-request",
    call: {
      id: CALL_ID,
      type: "inboundPhoneCall",
      phoneNumberId: "phone-number-1",
      customer: { number },
      ...extra,
    },
  },
});

describe("Vapi call-context handler", () => {
  it("rejects unverified requests before doing any work", async () => {
    const calls: string[] = [];
    const result = await invoke(assistantRequest(OWNER_NUMBER), {
      headers: { "x-vapi-secret": "wrong" },
      calls,
    });
    expect(result.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("answers the owner's assistant-request with a fully rendered private context", async () => {
    const calls: string[] = [];
    const result = await invoke(assistantRequest(OWNER_NUMBER), { calls });
    expect(result.status).toBe(200);
    const body = result.body as {
      assistantId: string;
      assistantOverrides: {
        firstMessage: string;
        variableValues: Record<string, string>;
        model: { messages: { content: string }[] };
      };
    };
    expect(body.assistantId).toBe("assistant-owner");
    expect(body.assistantOverrides.firstMessage).toBe("Hey Matt. I’m here. What do you need?");
    expect(body.assistantOverrides.variableValues.welcome).toBe(
      body.assistantOverrides.firstMessage,
    );
    const prompt = body.assistantOverrides.model.messages[0]?.content ?? "";
    expect(prompt).toContain("Food logged, last 24 hours");
    expect(prompt).not.toMatch(/\{\{|\$json/);
    // Sources were fetched concurrently and none of them hit Vapi's create endpoint.
    expect(calls.some((c) => c.startsWith("POST https://api.vapi.ai"))).toBe(false);
  });

  it("never gives private context to unknown or spoofed callers", async () => {
    for (const payload of [
      assistantRequest(STRANGER_NUMBER),
      assistantRequest(OWNER_NUMBER, { phoneNumberId: "someone-elses-number" }),
      assistantRequest(OWNER_NUMBER, { type: "webCall" }),
      {
        message: {
          ...assistantRequest(OWNER_NUMBER).message,
          customer: { number: STRANGER_NUMBER },
        },
      },
    ]) {
      const calls: string[] = [];
      const result = await invoke(payload, { calls });
      expect(result.body).toEqual({ assistantId: "assistant-public" });
      expect(calls).toEqual([]);
    }
  });

  it("uses the owner's selected preset while preserving day tools, the night register and caller identity", async () => {
    const dayEnv = {
      CUPCAKE_VAPI_OWNER_NAME: "River",
      CUPCAKE_BRAIN_KEY: "test-key",
      CUPCAKE_VAPI_TOOL_IDS: "test-reader",
      CUPCAKE_VAPI_NIGHT_ASSISTANT_ID: "test-night-assistant",
    };
    for (const night of [false, true]) {
      for (const [persona, name, voice] of [
        ["cupcake", "Amber", "Clara"],
        ["matthieu", "Émile", "Elliot"],
      ]) {
        const contacts: unknown[] = [];
        const fetchImpl = stubFetch({
          ...ALL_ROUTES,
          library: (body) => {
            if (body.action !== "phone_presentation") return ALL_ROUTES.library?.(body);
            contacts.push(body.contact);
            return { ok: true, phonePresentation: { persona, name, revision: 1 } };
          },
        });
        const result = await invoke(assistantRequest(OWNER_NUMBER), {
          env: dayEnv,
          fetchImpl,
          nowMs: night ? Date.parse("2026-10-17T08:00:00Z") : NOW_MS,
        });
        expect(contacts).toEqual(["owner"]);
        expect(result.body).toMatchObject({
          assistantId: night ? dayEnv.CUPCAKE_VAPI_NIGHT_ASSISTANT_ID : "assistant-owner",
          assistantOverrides: {
            voice: { provider: "vapi", voiceId: voice, version: "2" },
            variableValues: { owner_name: "River" },
          },
        });
        const { assistantOverrides: overrides } = result.body as {
          assistantOverrides: {
            firstMessage: string;
            model: { messages: { content: string }[]; tools?: unknown[]; toolIds?: string[] };
          };
        };
        expect(overrides.firstMessage).toMatch(persona === "matthieu" ? /^Bonjour/ : /^Hey/);
        expect(overrides.model.messages[0].content).toContain(name);
        expect(
          overrides.model.messages.some((message) =>
            message.content.includes("the owner of this personal data"),
          ),
        ).toBe(true);
        if (night) {
          expect(overrides.model.tools).toBeUndefined();
          expect(overrides.model.toolIds).toBeUndefined();
        } else {
          expect(overrides.model.toolIds).toEqual(["test-reader"]);
          expect(overrides.model.tools).toContainEqual(
            expect.objectContaining({
              function: expect.objectContaining({ name: "cupcake_command" }),
            }),
          );
        }
      }
    }
  });

  it("routes the coach to the coach assistant without owner overrides", async () => {
    expect((await invoke(assistantRequest(COACH_NUMBER))).body).toEqual({
      assistantId: "assistant-coach",
    });
  });

  it("routes the coach to their own presentation and fetches no owner context", async () => {
    const { settings, saved } = savedCoachFixture();
    const fetches: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (url === settings.library.url) {
        const { action, contact } = JSON.parse(String(init?.body));
        fetches.push(`${action}:${contact}`);
        return Response.json({
          ok: true,
          phonePresentation: { persona: "matthieu", name: "Émile" },
        });
      }
      expect(new URL(url).pathname).toBe("/assistant/assistant-coach");
      fetches.push("saved coach");
      return Response.json(saved);
    };
    const result = await invoke(assistantRequest(COACH_NUMBER), {
      env: COACH_PROFILE_ENV,
      fetchImpl,
    });
    expect(fetches).toEqual(["phone_presentation:coach", "saved coach"]);
    expect(result.body).toMatchObject({
      assistantId: settings.coachAssistantId,
      assistantOverrides: {
        firstMessage: expect.stringContaining("Émile"),
        model: { toolIds: saved.model.toolIds },
      },
    });
  });

  it("uses the dedicated night assistant and calm register at 3am when configured", async () => {
    const result = await invoke(assistantRequest(OWNER_NUMBER), {
      env: { CUPCAKE_VAPI_NIGHT_ASSISTANT_ID: "assistant-night" },
      nowMs: Date.parse("2026-10-17T08:00:00Z"), // 3:00 AM Chicago
    });
    const body = result.body as {
      assistantId: string;
      assistantOverrides: { firstMessage: string };
    };
    expect(body.assistantId).toBe("assistant-night");
    expect(body.assistantOverrides.firstMessage).toContain("I'm right here.");
  });

  it("serves get_call_context tool calls for the owner only", async () => {
    const toolCall = (number: string) => ({
      message: {
        type: "tool-calls",
        call: { id: CALL_ID, customer: { number } },
        toolCallList: [
          { id: "tc1", type: "function", function: { name: "get_call_context", arguments: {} } },
        ],
      },
    });
    const owner = (await invoke(toolCall(OWNER_NUMBER))).body as {
      results: { toolCallId: string; result: string }[];
    };
    expect(owner.results[0]?.toolCallId).toBe("tc1");
    expect(JSON.parse(owner.results[0]?.result ?? "{}")).toMatchObject({ spend_7d: "$64.44" });
    const stranger = (await invoke(toolCall(STRANGER_NUMBER))).body as {
      results: { result: string }[];
    };
    expect(JSON.parse(stranger.results[0]?.result ?? "{}")).toEqual({ available: false });
  });

  it("acknowledges informational events", async () => {
    expect((await invoke({ message: { type: "status-update", status: "ended" } })).body).toEqual(
      {},
    );
  });
});
