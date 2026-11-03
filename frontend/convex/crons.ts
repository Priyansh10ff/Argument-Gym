import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Abandon rooms idle for 3 hours
crons.interval("abandon-expired-rooms", { minutes: 30 }, internal.rooms.abandonExpiredRooms, {});

// 23:30 IST = 18:00 UTC — prepare tomorrow's daily topic
crons.daily("generate-daily-topic", { hourUTC: 18, minuteUTC: 0 }, internal.daily.generateDailyTopic, {});

export default crons;
