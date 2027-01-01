// ─── Shared LLM client — single source of truth for models, keys, parsing ───
import OpenAI from "openai";

// Provider is chosen from the Convex environment, never by the client.
//   LLM_PROVIDER = anthropic | openai | local | openrouter   (optional; auto-detected from keys)
//   ANTHROPIC_API_KEY, ANTHROPIC_MODEL   (default claude-opus-5-5)
//   OPENAI_API_KEY,    OPENAI_MODEL      (default gpt-6-luna)
//   LOCAL_LLM_BASE_URL, LOCAL_LLM_MODEL, LOCAL_LLM_API_KEY   (any OpenAI-compatible server: Ollama, LM Studio, vLLM)
//   PRIMARY_LLM_API_KEY, PRIMARY_LLM_BASE_URL, PRIMARY_LLM_MODEL   (OpenRouter or similar)
export type Provider = "anthropic" | "openai" | "local" | "openrouter";

const DEFAULTS: Record<Provider, { baseURL: string; model: string }> = {
  anthropic:  { baseURL: "https://api.anthropic.com/v1/", model: "claude-opus-5-5" },
  openai:     { baseURL: "https://api.openai.com/v1",     model: "gpt-6-luna" },
  local:      { baseURL: "http://localhost:11434/v1",     model: "llama3.1" },
  openrouter: { baseURL: "https://openrouter.ai/api/v1",  model: "anthropic/claude-sonnet-4.5" },
};

export function detectProvider(): Provider {
  const explicit = (process.env.LLM_PROVIDER || "").toLowerCase();
  if (explicit in DEFAULTS) return explicit as Provider;
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (process.env.OPENAI_API_KEY) return "openai";
  if (process.env.LOCAL_LLM_BASE_URL) return "local";
  if (process.env.PRIMARY_LLM_API_KEY) return "openrouter";
  throw new Error(
    "No LLM configured. Set ANTHROPIC_API_KEY, OPENAI_API_KEY, LOCAL_LLM_BASE_URL or PRIMARY_LLM_API_KEY with `npx convex env set`."
  );
}

export function getClient(): { client: OpenAI; model: string; provider: Provider } {
  const provider = detectProvider();
  const d = DEFAULTS[provider];
  const env = process.env;

  switch (provider) {
    case "anthropic":
      if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set");
      return {
        provider,
        model: env.ANTHROPIC_MODEL || d.model,
        // Anthropic's OpenAI-compatible endpoint
        client: new OpenAI({ baseURL: d.baseURL, apiKey: env.ANTHROPIC_API_KEY }),
      };
    case "openai":
      if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set");
      return {
        provider,
        model: env.OPENAI_MODEL || d.model,
        client: new OpenAI({ baseURL: env.OPENAI_BASE_URL || d.baseURL, apiKey: env.OPENAI_API_KEY }),
      };
    case "local":
      // NOTE: Convex functions run in Convex's cloud, so a local server must be
      // reachable from the internet (tunnel) or you must run `npx convex dev --local`.
      return {
        provider,
        model: env.LOCAL_LLM_MODEL || d.model,
        client: new OpenAI({ baseURL: env.LOCAL_LLM_BASE_URL || d.baseURL, apiKey: env.LOCAL_LLM_API_KEY || "local" }),
      };
    case "openrouter":
      if (!env.PRIMARY_LLM_API_KEY) throw new Error("PRIMARY_LLM_API_KEY is not set");
      return {
        provider,
        model: env.PRIMARY_LLM_MODEL || d.model,
        client: new OpenAI({
          baseURL: env.PRIMARY_LLM_BASE_URL || d.baseURL,
          apiKey: env.PRIMARY_LLM_API_KEY,
          defaultHeaders: {
            "HTTP-Referer": env.SITE_URL || "https://github.com/Priyansh10ff/Argument-Gym",
            "X-Title": "Argument Gym",
          },
        }),
      };
  }
}

// gpt-6-luna rejects max_tokens, and by default spends the token limit on reasoning.
// Other providers' OpenAI-compatible servers still expect max_tokens.
// Cast: openai v4's types predate reasoning_effort "none".
function limits(model: string, maxTokens: number): { max_tokens?: number } {
  return model.startsWith("gpt-6-luna")
    ? ({ max_completion_tokens: maxTokens, reasoning_effort: "none" } as {})
    : { max_tokens: maxTokens };
}

export type ChatMessage = { role: "user" | "assistant"; content: string };

export async function completeText(
  systemPrompt: string,
  messages: ChatMessage[],
  maxTokens = 700
): Promise<string> {
  const { client, model } = getClient();
  const res = await client.chat.completions.create({
    model,
    ...limits(model, maxTokens),
    messages: [{ role: "system", content: systemPrompt }, ...messages],
  });
  return res.choices[0]?.message?.content || "";
}

export async function streamText(
  systemPrompt: string,
  messages: ChatMessage[],
  maxTokens = 900
) {
  const { client, model } = getClient();
  return client.chat.completions.create({
    model,
    ...limits(model, maxTokens),
    stream: true,
    messages: [{ role: "system", content: systemPrompt }, ...messages],
  });
}

// ─── Text hygiene ────────────────────────────────────────────────────────────
const TAG_RE = /\|\|\|[A-Za-z_ ]+\|\|\|/g;

export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

// Removes our control delimiters and caps length. Does NOT strip "<"/">" —
// users legitimately write "x < y" or "<$50".
export function sanitizeText(val: unknown, maxLen = 3000): string {
  if (typeof val !== "string") return "";
  return val.replace(TAG_RE, "").slice(0, maxLen).trim();
}

export function sanitizeMessages(raw: unknown, maxEach = 4000, maxCount = 40): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  for (const m of raw.slice(-maxCount)) {
    if (!m || typeof m !== "object") continue;
    const role = (m as any).role === "assistant" ? "assistant" : (m as any).role === "user" ? "user" : null;
    const content = sanitizeText((m as any).content, maxEach);
    if (!role || !content) continue;
    out.push({ role, content });
  }
  return out;
}

export function oneOf<T extends string>(val: unknown, allowed: readonly T[], fallback: T): T {
  return typeof val === "string" && (allowed as readonly string[]).includes(val) ? (val as T) : fallback;
}

// ─── Structured block parsing ────────────────────────────────────────────────
export function parseBlock<T = unknown>(text: string, tag: string): T | null {
  const re = new RegExp(`\\|\\|\\|${tag}\\|\\|\\|([\\s\\S]*?)\\|\\|\\|END\\|\\|\\|`);
  const m = text.match(re);
  if (!m) return null;
  try {
    return JSON.parse(m[1].trim()) as T;
  } catch {
    // Models sometimes wrap JSON in code fences
    try {
      return JSON.parse(m[1].replace(/```(?:json)?/g, "").trim()) as T;
    } catch {
      return null;
    }
  }
}

export function stripBlocks(text: string): string {
  return text.replace(/\|\|\|[A-Z_]+\|\|\|[\s\S]*?\|\|\|END\|\|\|/g, "").trim();
}

const clamp = (n: unknown, lo: number, hi: number): number | null =>
  typeof n === "number" && Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : null;

export type RoundScores = { logic: number; evidence: number; originality: number; roundFeedback: string };
export type ArgueResult = {
  argument: string;
  scores: RoundScores | null;    // null when the model omitted/garbled them
  claimHits: boolean[] | null;
  judgeRuling: { ruling: string; comment: string } | null;
};

export function parseArgueOutput(raw: string, mode: string, claimCount = 3): ArgueResult {
  const text = stripThinking(raw);
  let argument = stripBlocks(text);
  if (mode === "courtroom") argument = argument.replace(/^COUNSEL:\s*/i, "").trim();

  const s = parseBlock<any>(text, "SCORES");
  const scores: RoundScores | null =
    s && clamp(s.logic, 0, 10) !== null
      ? {
          logic: clamp(s.logic, 0, 10)!,
          evidence: clamp(s.evidence, 0, 10) ?? 5,
          originality: clamp(s.originality, 0, 10) ?? 5,
          roundFeedback: typeof s.roundFeedback === "string" ? s.roundFeedback.slice(0, 300) : "",
        }
      : null;

  const h = parseBlock<unknown>(text, "CLAIM_HITS");
  const claimHits = Array.isArray(h)
    ? Array.from({ length: claimCount }, (_, i) => h[i] === true)
    : null;

  const j = parseBlock<any>(text, "JUDGE");
  const judgeRuling =
    j && typeof j === "object"
      ? {
          ruling: oneOf(j.ruling, ["sustained", "overruled", "noted"] as const, "noted"),
          comment: typeof j.comment === "string" ? j.comment.slice(0, 300) : "",
        }
      : null;

  return { argument, scores, claimHits, judgeRuling };
}

export type VerdictResult = {
  claimResults: { claim: string; survived: boolean; note: string }[];
  overallFeedback: string;
  strengths: string[];
  weaknesses: string[];
  scores: { logic: number; evidence: number; originality: number; perspective?: number };
  clarityScore: number;
  verdict: "Won" | "Lost" | "Draw";
};

export function parseVerdict(raw: string): VerdictResult {
  const text = stripThinking(raw);
  const v = parseBlock<any>(text, "VERDICT");
  if (!v || typeof v !== "object") {
    throw new Error("The model did not return a verdict in the expected format. Try again or switch model.");
  }
  const strs = (a: unknown, n = 6) =>
    Array.isArray(a) ? a.filter((x) => typeof x === "string").slice(0, n).map((x) => x.slice(0, 300)) : [];
  const sc = v.scores && typeof v.scores === "object" ? v.scores : {};
  const scores = {
    logic: clamp(sc.logic, 0, 100) ?? 50,
    evidence: clamp(sc.evidence, 0, 100) ?? 50,
    originality: clamp(sc.originality, 0, 100) ?? 50,
    ...(clamp(sc.perspective, 0, 100) !== null ? { perspective: clamp(sc.perspective, 0, 100)! } : {}),
  };
  return {
    claimResults: Array.isArray(v.claimResults)
      ? v.claimResults
          .filter((c: any) => c && typeof c === "object")
          .slice(0, 6)
          .map((c: any) => ({
            claim: typeof c.claim === "string" ? c.claim.slice(0, 300) : "",
            survived: c.survived === true,
            note: typeof c.note === "string" ? c.note.slice(0, 400) : "",
          }))
      : [],
    overallFeedback: typeof v.overallFeedback === "string" ? v.overallFeedback.slice(0, 1200) : "",
    strengths: strs(v.strengths),
    weaknesses: strs(v.weaknesses),
    scores,
    clarityScore: clamp(v.clarityScore, 0, 100) ?? Math.round((scores.logic + scores.evidence + scores.originality) / 3),
    verdict: oneOf(v.verdict, ["Won", "Lost", "Draw"] as const, "Draw"),
  };
}
