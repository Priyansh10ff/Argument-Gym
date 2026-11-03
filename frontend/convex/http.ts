import { httpRouter } from "convex/server";
import { auth } from "./auth";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { buildSystemPrompt, SALES_PERSONAS } from "./prompts";
import { streamText, sanitizeText, sanitizeMessages, oneOf, parseArgueOutput } from "./llmClient";

const http = httpRouter();
auth.addHttpRoutes(http);

const ALLOWED_ORIGIN = process.env.SITE_URL || "*";
const cors = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  Vary: "Origin",
};

// ─── Streaming argue endpoint (signed-in users only) ────────────────────────
http.route({
  path: "/api/stream/argue",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return new Response("Unauthorized", { status: 401, headers: cors });
    const userId = identity.subject.split("|")[0] as any;

    let body: any;
    try {
      body = await request.json();
    } catch {
      return new Response("Bad JSON", { status: 400, headers: cors });
    }

    const mode = oneOf(body.mode, ["standard", "courtroom", "sales"] as const, "standard");
    const claims: string[] = Array.isArray(body.claims)
      ? body.claims.filter((c: unknown) => typeof c === "string").slice(0, 5).map((c: string) => sanitizeText(c, 300))
      : [];
    const weaknessProfile = await ctx.runQuery(internal.weaknessProfiles.getForUser, { userId });

    const sys = buildSystemPrompt({
      mode,
      persona: typeof body.persona === "string" && body.persona in SALES_PERSONAS ? body.persona : "skeptical_cfo",
      scenario: sanitizeText(body.scenario ?? "", 3000),
      weaknessProfile,
      topic: sanitizeText(body.topic, 200),
      stance: oneOf(body.stance, ["for", "against"] as const, "for"),
      difficulty: oneOf(body.difficulty, ["casual", "rigorous", "brutal"] as const, "rigorous"),
      claims,
    });
    const messages = sanitizeMessages(body.messages);
    if (messages.length === 0) return new Response("No messages", { status: 400, headers: cors });

    let stream: Awaited<ReturnType<typeof streamText>>;
    try {
      stream = await streamText(sys, messages, 900, body.model);
    } catch (e: any) {
      const msg = String(e?.message || e);
      const status = /429/.test(msg) ? 429 : /401/.test(msg) ? 502 : 502;
      return new Response(JSON.stringify({ error: msg.slice(0, 200) }), {
        status,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const encoder = new TextEncoder();
    const readable = new ReadableStream({
      async start(controller) {
        const send = (obj: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        let fullText = "";
        try {
          for await (const chunk of stream) {
            const token = chunk.choices[0]?.delta?.content || "";
            if (token) {
              fullText += token;
              send({ token });
            }
          }
          const out = parseArgueOutput(fullText, mode, claims.length);
          send({ done: true, ...out });
        } catch (error: any) {
          send({ error: String(error?.message || error).slice(0, 200) });
        } finally {
          controller.close();
        }
      },
    });

    return new Response(readable, {
      status: 200,
      headers: { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    });
  }),
});

http.route({
  path: "/api/stream/argue",
  method: "OPTIONS",
  handler: httpAction(async () => new Response(null, { status: 204, headers: cors })),
});

export default http;
