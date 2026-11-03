// ─── Shared LLM client — single source of truth for models, keys, parsing ───
import OpenAI from "openai";

export type ModelKey = "auto" | "claude" | "gpt4" | "gemini" | "llama";

// OpenRouter slugs. "claude" is routed to Anthropic directly when
// ANTHROPIC_API_KEY is set (see getClient).
export const MODELS: Record<ModelKey, string> = {
  auto: "deepseek/deepseek-v4-flash",
  claude: "anthropic/claude-sonnet-4.5",
  gpt4: "openai/gpt-4o",
  gemini: "google/gemini-2.5-flash",
  llama: "meta-llama/llama-3.3-70b-instruct",
};

const ANTHROPIC_DIRECT_MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5";

export function resolveModelKey(key?: string): ModelKey {
  return key && key in MODELS ? (key as ModelKey) : "auto";
}

export function getClient(modelKey?: string): { client: OpenAI; model: string; provider: string } {
  const key = resolveModelKey(modelKey);

  if (key === "claude" && process.env.ANTHROPIC_API_KEY) {
    return {
      provider: "anthropic",
      model: ANTHROPIC_DIRECT_MODEL,
      client: new OpenAI({
        baseURL: "https://api.anthropic.com/v1/",
        apiKey: process.env.ANTHROPIC_API_KEY,
      }),
    };
  }

  if (!process.env.PRIMARY_LLM_API_KEY) {
    throw new Error("PRIMARY_LLM_API_KEY is not set (npx convex env set PRIMARY_LLM_API_KEY ...)");
  }
  return {
    provider: "openrouter",
    model: MODELS[key],
    client: new OpenAI({
      baseURL: process.env.PRIMARY_LLM_BASE_URL || "https://openrouter.ai/api/v1",
      apiKey: process.env.PRIMARY_LLM_API_KEY,
      defaultHeaders: {
        "HTTP-Referer": process.env.SITE_URL || "https://github.com/Priyansh10ff/Argument-Gym",
        "X-Title": "Argument Gym",
      },
    }),
  };
}

export type ChatMessage = { role: "user" | "assistant"; content: string };

export async function completeText(
  systemPrompt: string,
  messages: ChatMessage[],
  maxTokens = 700,
  modelKey?: string
): Promise<string> {
  const { client, model } = getClient(modelKey);
  const res = await client.chat.completions.create({
    model,
    max_tokens: maxTokens,
    messages: [{ role: "system", content: systemPrompt }, ...messages],
  });
  return res.choices[0]?.message?.content || "";
}

export async function streamText(
  systemPrompt: string,
  messages: ChatMessage[],
  maxTokens = 900,
  modelKey?: string
) {
  const { client, model } = getClient(modelKey);
  return client.chat.completions.create({
    model,
    max_tokens: maxTokens,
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
