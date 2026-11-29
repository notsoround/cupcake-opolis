import { createHmac } from "node:crypto";
import type { CallContextSettings } from "./config.js";
import { isRecord, type FetchLike } from "./sources/types.js";
import { buildInlineTools } from "./tools.js";

export type PhonePresentation = { persona: "cupcake" | "matthieu"; name: string };

export async function readPhonePresentation(
  settings: CallContextSettings,
  contact: "owner" | "coach",
  fetchImpl: FetchLike,
  nowMs: number,
): Promise<PhonePresentation | undefined> {
  if (!settings.library.key) return undefined;
  try {
    const url = new URL(settings.library.url);
    if (
      !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return undefined;
  } catch {
    return undefined;
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-cupcake-key": settings.library.key,
  };
  if (contact === "coach") {
    if (!settings.vapiApiKey) return undefined;
    const timestamp = Math.floor(nowMs / 1000);
    const signature = createHmac("sha256", settings.vapiApiKey)
      .update(`cupcake-phone-presentation/v1\ncoach\n${timestamp}`)
      .digest("hex");
    headers["x-cupcake-presentation-proof"] = `${timestamp}.${signature}`;
  }
  try {
    const res = await fetchImpl(settings.library.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "phone_presentation", contact }),
      redirect: "error",
      signal: AbortSignal.timeout(settings.sourceTimeoutMs),
    });
    if (!res.ok) return undefined;
    const body: unknown = await res.json();
    const profile = isRecord(body) && body.ok === true ? body.phonePresentation : undefined;
    if (!isRecord(profile) || (profile.persona !== "cupcake" && profile.persona !== "matthieu")) {
      return undefined;
    }
    const name =
      typeof profile.name === "string" &&
      /^[\p{L}\p{M}][\p{L}\p{M} '\u2019-]{0,23}$/u.test(profile.name)
        ? profile.name
        : profile.persona === "matthieu"
          ? "Matthieu"
          : "Cupcake";
    return { persona: profile.persona, name };
  } catch {
    return undefined;
  }
}

export const profileVoice = (p?: PhonePresentation) =>
  ({
    provider: "vapi",
    voiceId: p?.persona === "matthieu" ? "Elliot" : "Clara",
    version: "2",
  }) as const;

// The coach's saved model owns its read permissions and the identity of the data's subject.
// Vapi replaces the model wholesale on override. Keep the same two Library tools and
// reconstruct only its existing inline readers using this service's trusted credentials.
export async function coachPresentationOverrides(
  settings: CallContextSettings,
  profile: PhonePresentation,
  fetchImpl: FetchLike,
): Promise<Record<string, unknown> | undefined> {
  if (!settings.coachAssistantId || !settings.vapiApiKey) return undefined;
  try {
    const response = await fetchImpl(
      new URL(
        `/assistant/${encodeURIComponent(settings.coachAssistantId)}`,
        settings.vapiBaseUrl,
      ).toString(),
      {
        headers: { authorization: `Bearer ${settings.vapiApiKey}` },
        redirect: "error",
        signal: AbortSignal.timeout(settings.sourceTimeoutMs),
      },
    );
    if (!response.ok) return undefined;
    const assistant: unknown = await response.json();
    if (
      !isRecord(assistant) ||
      assistant.id !== settings.coachAssistantId ||
      !isRecord(assistant.metadata) ||
      assistant.metadata.cupcakePolicy !== "cupcake-private-coach-v1" ||
      !isRecord(assistant.model)
    )
      return undefined;
    const model = assistant.model;
    const safeTools = buildInlineTools(settings, { identity: "coach" });
    if (
      !safeTools.length ||
      !Array.isArray(model.tools) ||
      model.tools.length !== safeTools.length ||
      !Array.isArray(model.toolIds) ||
      model.toolIds.length !== 2 ||
      new Set(model.toolIds).size !== 2 ||
      !model.toolIds.every((id) => typeof id === "string" && settings.toolIds.includes(id)) ||
      !Array.isArray(model.messages) ||
      model.messages.length !== 1
    )
      return undefined;
    const allowed = new Set(safeTools.map((tool) => tool.function.name));
    for (const tool of model.tools) {
      if (
        !isRecord(tool) ||
        tool.type !== "function" ||
        !isRecord(tool.function) ||
        typeof tool.function.name !== "string" ||
        !allowed.delete(tool.function.name)
      )
        return undefined;
    }
    const prompt = model.messages[0];
    if (
      !isRecord(prompt) ||
      prompt.role !== "system" ||
      typeof prompt.content !== "string" ||
      !prompt.content.includes("You are Cupcake,")
    )
      return undefined;
    const french = profile.persona === "matthieu";
    const content =
      prompt.content.replace("You are Cupcake,", () => `You are ${profile.name},`) +
      (french
        ? "\nSpeak in warm, composed English as the French assistant. Keep the professional coach relationship."
        : "");
    return {
      voice: profileVoice(profile),
      firstMessage: `${french ? "Bonjour" : "Hello"}, it’s ${profile.name}. What would you like to go over?`,
      endCallMessage: french ? "Merci. À bientôt." : "Take care. Talk soon.",
      model: { ...model, messages: [{ ...prompt, content }], tools: safeTools },
    };
  } catch {
    return undefined;
  }
}
