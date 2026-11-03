import { query } from "./_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";

// A replay is visible to its owner, or to anyone once the owner shares it.
export const getReplay = query({
  args: { debateId: v.id("debates") },
  handler: async (ctx, args) => {
    const debate = await ctx.db.get(args.debateId);
    if (!debate) return null;
    const viewer = await getAuthUserId(ctx);
    if (!debate.isPublic && viewer !== debate.userId) return null;

    const user = await ctx.db.get(debate.userId);
    return {
      _id: debate._id,
      date: debate.date,
      topic: debate.topic,
      stance: debate.stance ?? null,
      difficulty: debate.difficulty ?? null,
      mode: debate.mode,
      verdict: debate.verdict,
      logicScore: debate.logicScore,
      evidenceScore: debate.evidenceScore,
      originalityScore: debate.originalityScore,
      clarityScore: debate.clarityScore ?? null,
      transcript: debate.transcript ?? null,
      isOwner: viewer === debate.userId,
      userName: user?.name || "Anonymous",
      userImage: user?.image || null,
    };
  },
});
