import { tr } from "./i18n";

/** "6.2초" for a very short job, else whole seconds: "42초", "1분 6초", "1시간 2분 3초". */
export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  // Tenths only matter when there are few seconds to tell apart.
  if (seconds < 9.95) return tr("{0}초", seconds.toFixed(1));
  const whole = Math.round(seconds);
  if (whole < 60) return tr("{0}초", whole);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return tr("{0}{1}분 {2}초", hours ? tr("{0}시간 ", hours) : "", minutes, whole % 60);
}
