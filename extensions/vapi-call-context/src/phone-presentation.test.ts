import { describe, expect, it, vi } from "vitest";
import { coachPresentationOverrides, readPhonePresentation } from "./phone-presentation.js";
import { NOW_MS, savedCoachFixture, testSettings } from "./test-fixtures.js";

const preference = { persona: "matthieu", name: "Émile" } as const;
const ok = (data: unknown) => Response.json(data);

describe("authenticated phone presentation", () => {
  it("reads only the expected preset and display name; the timestamped proof is coach-only", async () => {
    const settings = testSettings();
    for (const contact of ["coach", "owner"] as const) {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
        ok({ ok: true, phonePresentation: { ...preference, revision: 2, tools: ["extra"] } }),
      );
      expect(await readPhonePresentation(settings, contact, fetchImpl, NOW_MS)).toEqual(preference);
      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe(settings.library.url);
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-cupcake-key")).toBe("test-library-key");
      expect(headers.get("x-cupcake-presentation-proof")).toBe(
        contact === "owner"
          ? null
          : "1792263600.bcd90924be5b20487edfae99cd51b95f78517f3db87a714f2931878d951686df",
      );
      expect(JSON.parse(String(init?.body))).toEqual({ action: "phone_presentation", contact });
    }
  });

  it("never sends the projection credentials outside the private loopback endpoint", async () => {
    const settings = testSettings({
      CUPCAKE_LIBRARY_URL: "https://example.invalid/cupcake-library",
    });
    const fetchImpl = vi.fn();
    expect(await readPhonePresentation(settings, "coach", fetchImpl, NOW_MS)).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps only recognized presets and falls back cleanly on malformed or interrupted reads", async () => {
    const settings = testSettings();
    for (const body of [
      { ok: false, phonePresentation: preference },
      { ok: true, phonePresentation: { persona: "unknown", name: "Alex" } },
    ]) {
      expect(
        await readPhonePresentation(settings, "owner", async () => ok(body), NOW_MS),
      ).toBeUndefined();
    }
    expect(
      await readPhonePresentation(
        settings,
        "owner",
        async (_url, init) => {
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          throw new DOMException("Fictional timeout", "TimeoutError");
        },
        NOW_MS,
      ),
    ).toBeUndefined();
    expect(
      await readPhonePresentation(
        settings,
        "owner",
        async () =>
          ok({
            ok: true,
            phonePresentation: { ...preference, name: "invalid\ntemplate {{text}}" },
          }),
        NOW_MS,
      ),
    ).toEqual({ persona: "matthieu", name: "Matthieu" });
  });
});

describe("coach presentation", () => {
  it("changes the voice and greeting for either preset while retaining the fixed assistant's tools and data subject", async () => {
    const { settings, model, saved } = savedCoachFixture();
    for (const selected of [preference, { persona: "cupcake", name: "Amber" } as const]) {
      const changed = await coachPresentationOverrides(settings, selected, async () => ok(saved));
      expect(changed).toMatchObject({
        voice: {
          provider: "vapi",
          voiceId: selected.persona === "cupcake" ? "Clara" : "Elliot",
          version: "2",
        },
        firstMessage: expect.stringContaining(selected.name),
        model: {
          provider: model.provider,
          model: model.model,
          temperature: model.temperature,
          tools: model.tools,
          toolIds: model.toolIds,
          messages: [
            {
              role: "system",
              content: expect.stringContaining("The data subject is the owner. Read access only."),
            },
          ],
        },
      });
      expect(JSON.stringify(changed)).not.toContain("cupcake_command");
    }
  });

  it("keeps the saved assistant if its ID, permissions, or model cannot be established", async () => {
    const { settings, model, saved } = savedCoachFixture();
    for (const incompatible of [
      { ...saved, id: "test-other-assistant" },
      { ...saved, metadata: {} },
      { ...saved, model: { ...model, toolIds: ["test-read-a", "test-unknown"] } },
      {
        ...saved,
        model: {
          ...model,
          tools: [...model.tools, { type: "function", function: { name: "cupcake_command" } }],
        },
      },
      { ...saved, model: { ...model, tools: [] } },
    ]) {
      expect(
        await coachPresentationOverrides(settings, preference, async () => ok(incompatible)),
      ).toBeUndefined();
    }
  });
});
