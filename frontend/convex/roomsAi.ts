import { internalAction } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { HVH_MONITOR_PROMPT } from "./prompts";
import { completeText, sanitizeText, stripThinking, parseBlock } from "./llmClient";

// ─── HvH Monitor / Verdict are triggered server-side from rooms.ts ───────────
async function scoreExchange(args: {
  topic: string; player1Name: string; player2Name: string; p1Text: string; p2Text: string;
}) {
  const monitor = `TOPIC: ${sanitizeText(args.topic, 200)}\nP1 (${args.player1Name}, FOR): ${sanitizeText(args.p1Text)}\nP2 (${args.player2Name}, AGAINST): ${sanitizeText(args.p2Text)}\nScore this exchange.`;
  const raw = await completeText(HVH_MONITOR_PROMPT, [{ role: "user", content: monitor }], 500);
  return parseBlock<any>(stripThinking(raw), "HVH_SCORES");
}

async function judgeMatch(args: {
  topic: string; player1Name: string; player2Name: string; transcript: string;
}) {
  const raw = await completeText(
    HVH_MONITOR_PROMPT,
    [{
      role: "user",
      content: `TOPIC: ${sanitizeText(args.topic, 200)}\nP1: ${args.player1Name} (FOR)\nP2: ${args.player2Name} (AGAINST)\n\nTRANSCRIPT:\n${sanitizeText(args.transcript, 20000)}\n\nACTION: FINAL_VERDICT`,
    }],
    1000
  );
  const v = parseBlock<any>(stripThinking(raw), "HVH_VERDICT");
  if (!v || typeof v !== "object") throw new Error("Verdict format error");
  return v;
}

const clamp10 = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : 5);
const side = (p: any) => ({
  logic: clamp10(p?.logic),
  evidence: clamp10(p?.evidence),
  originality: clamp10(p?.originality),
  feedback: typeof p?.feedback === "string" ? p.feedback.slice(0, 300) : "",
});

export const monitorRound = internalAction({
  args: { roomId: v.id("rooms"), round: v.number() },
  handler: async (ctx, args) => {
    const data = await ctx.runQuery(internal.rooms.getRoomInternal, { roomId: args.roomId });
    if (!data) return;
    const { room, messages } = data;
    const pair = messages.slice((args.round - 1) * 2, args.round * 2);
    const p1 = pair.find((m: Doc<"roomMessages">) => m.playerIndex === 1);
    const p2 = pair.find((m: Doc<"roomMessages">) => m.playerIndex === 2);
    if (!p1 || !p2) return;

    let scores: any = null;
    try {
      scores = await scoreExchange({
        topic: room.topic,
        player1Name: room.playerNames[0] || "P1",
        player2Name: room.playerNames[1] || "P2",
        p1Text: p1.text,
        p2Text: p2.text,
      });
    } catch (e) {
      console.warn("[hvh] monitor failed", e);
      return;
    }
    if (!scores) return;

    await ctx.runMutation(internal.rooms.addAnalysis, {
      roomId: args.roomId,
      round: args.round,
      player1: side(scores.player1),
      player2: side(scores.player2),
      roundWinner: ["player1", "player2", "tie"].includes(scores.roundWinner) ? scores.roundWinner : "tie",
      momentum: ["player1", "player2", "neutral"].includes(scores.momentum) ? scores.momentum : "neutral",
      keyInsight: typeof scores.keyInsight === "string" ? scores.keyInsight.slice(0, 300) : "",
    });
  },
});

export const judgeRoom = internalAction({
  args: { roomId: v.id("rooms") },
  handler: async (ctx, args) => {
    const data = await ctx.runQuery(internal.rooms.getRoomInternal, { roomId: args.roomId });
    if (!data) return;
    const { room, messages } = data;
    const transcript = messages.map((m: Doc<"roomMessages">) => `${m.playerName} (P${m.playerIndex}): ${m.text}`).join("\n\n");
    try {
      const verdict = await judgeMatch({
        topic: room.topic,
        player1Name: room.playerNames[0] || "P1",
        player2Name: room.playerNames[1] || "P2",
        transcript,
      });
      await ctx.runMutation(internal.rooms.setVerdict, { roomId: args.roomId, verdict });
    } catch (e: any) {
      await ctx.runMutation(internal.rooms.setVerdict, {
        roomId: args.roomId,
        error: String(e?.message || e).slice(0, 200),
      });
    }
  },
});
