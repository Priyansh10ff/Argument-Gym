// All "day" boundaries in the app use IST (UTC+5:30).
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function todayIST(now: number = Date.now()): string {
  return new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
}
