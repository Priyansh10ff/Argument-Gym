import { query, internalMutation, internalAction } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { todayIST } from "./dates";
import { completeText } from "./llmClient";

const FALLBACKS = [
  "Artificial intelligence will eventually replace most creative professions.",
  "Universal Basic Income is the only realistic answer to automation.",
  "Social media has done more harm than good for teenage mental health.",
  "Colonising Mars should be a priority for humanity this century.",
  "Remote work is more productive than in-office work for most industries.",
  "Standardised exams are a fair way to allocate university places.",
  "Nuclear energy is the most practical path to clean power.",
  "Cities should ban private cars from their centres.",
  "Free speech online should have fewer limits, not more.",
  "A four-day work week would raise productivity.",
  "Governments should tax sugar like tobacco.",
  "Space exploration is worth its cost.",
  "Smartphones have made people less intelligent.",
  "Open-source software should be the default for governments.",
];

function fallbackFor(date: string): string {
  let h = 0;
  for (const c of date) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return FALLBACKS[h % FALLBACKS.length];
}

export const getDailyTopic = query({
  args: {},
  handler: async (ctx) => {
    const today = todayIST();
    const daily = await ctx.db
      .query("dailyTopics")
      .withIndex("by_date", (q) => q.eq("date", today))
      .unique();
    return daily ? daily.topic : fallbackFor(today);
  },
});

export const setTopicForDate = internalMutation({
  args: { date: v.string(), topic: v.string() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("dailyTopics")
      .withIndex("by_date", (q) => q.eq("date", args.date))
      .unique();
    if (existing) await ctx.db.patch(existing._id, { topic: args.topic });
    else await ctx.db.insert("dailyTopics", { date: args.date, topic: args.topic });
  },
});

// Cron: generate tomorrow's topic with the LLM; fall back to the fixed list.
export const generateDailyTopic = internalAction({
  args: {},
  handler: async (ctx) => {
    const date = todayIST(Date.now() + 24 * 60 * 60 * 1000);
    let topic = fallbackFor(date);
    try {
      const raw = await completeText(
        "You write debate motions. Reply with ONE motion only: a single declarative sentence under 110 characters, contestable from both sides, no quotes, no numbering.",
        [{ role: "user", content: `Write a fresh debate motion for ${date}. Avoid: ${FALLBACKS.slice(0, 5).join(" | ")}` }],
        80
      );
      const line = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").split("\n").map((s) => s.trim()).filter(Boolean)[0];
      if (line && line.length >= 20 && line.length <= 160) topic = line.replace(/^["'\-\d.\s]+|["']+$/g, "");
    } catch (e) {
      console.warn("[daily] generation failed, using fallback", e);
    }
    await ctx.runMutation(internal.daily.setTopicForDate, { date, topic });
  },
});
