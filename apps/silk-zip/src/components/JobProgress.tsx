import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CreateProgress } from "../archive";
import { tr } from "../i18n";

/** The speed shown is the average over this long: small files make single moments jump about. */
const SPEED_WINDOW_MS = 5_000;
/** No remaining time before this long: the first moments say little about the rest. */
const ESTIMATE_AFTER_MS = 10_000;
/** Opening a file takes about as long as compressing this many bytes (measured on large folders). */
const FILE_COST_BYTES = 2 * 1024 * 1024;
/** How slowly the remaining time follows a new estimate, in seconds. */
const ESTIMATE_SMOOTHING_S = 20;

const DETAILED_KEY = "silk-zip.progressDetailed";
const listeners = new Set<() => void>();

function toggleDetailed() {
  localStorage.setItem(DETAILED_KEY, String(localStorage.getItem(DETAILED_KEY) !== "true"));
  listeners.forEach((listener) => listener());
}

/** Whether the progress dialogs show their details: the last choice, for every one of them. */
export function useProgressDetailed(): boolean {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => localStorage.getItem(DETAILED_KEY) === "true",
  );
}

type Sample = { time: number; bytes: number };
type Rate = { bytesPerSecond: number | null; remainingSeconds: number | null; history: (number | undefined)[] };

function bytesPerSecond(samples: Sample[]): number | null {
  const first = samples[0];
  const last = samples[samples.length - 1];
  const seconds = (last.time - first.time) / 1000;
  // Under a second of samples says nothing yet.
  return seconds < 1 ? null : (last.bytes - first.bytes) / seconds;
}

/**
 * How many seconds are left, from the average since the start: the recent speed alone swings from
 * minutes to hours whenever one file holds up the others. The work is each file's bytes plus a fixed
 * share for opening it, so that neither a run of small files nor one large file skews the estimate.
 */
function estimateSeconds(progress: CreateProgress, folders: number, elapsedMs: number): number | null {
  if (elapsedMs < ESTIMATE_AFTER_MS) return null;
  // Folders count as done from the start.
  const work = (bytes: number, entries: number) => bytes + Math.max(0, entries - folders) * FILE_COST_BYTES;
  const done = work(progress.completedBytes, progress.completedEntries);
  const total = work(progress.totalBytes, progress.totalEntries);
  return done > 0 ? (((total - done) / done) * elapsedMs) / 1000 : null;
}

/** Speed, remaining time and the speed at each percent so far, from the progress reports. */
function useRate(progress: CreateProgress, percent: number, folders: number, startedAt: number): Rate {
  // Starts with nothing done, so that what happens before the first report is measured too.
  const samples = useRef<Sample[]>([{ time: startedAt, bytes: 0 }]);
  const shown = useRef<{ seconds: number; at: number } | null>(null);
  const [rate, setRate] = useState<Rate>({ bytesPerSecond: null, remainingSeconds: null, history: [] });
  useEffect(() => {
    if (progress.phase !== "writing") return;
    const now = performance.now();
    samples.current.push({ time: now, bytes: progress.completedBytes });
    // The oldest sample kept is at least a window old, however far apart the reports are.
    while (samples.current.length > 2 && now - samples.current[1].time >= SPEED_WINDOW_MS) samples.current.shift();
    const speed = bytesPerSecond(samples.current);
    const estimate = estimateSeconds(progress, folders, now - startedAt);
    if (estimate !== null) {
      const previous = shown.current;
      if (previous) {
        // Counts down by itself and drifts towards the new estimate, instead of jumping to it.
        const passed = (now - previous.at) / 1000;
        const expected = Math.max(0, previous.seconds - passed);
        shown.current = { seconds: expected + (estimate - expected) * (1 - Math.exp(-passed / ESTIMATE_SMOOTHING_S)), at: now };
      } else {
        shown.current = { seconds: estimate, at: now };
      }
    }
    setRate((previous) => {
      const history = previous.history.slice();
      // Percents passed since the last report, those before the first measurement included, get this speed.
      if (speed !== null) {
        for (let at = Math.min(percent, history.length); at <= percent; at += 1) history[at] = speed;
      }
      return { bytesPerSecond: speed, remainingSeconds: shown.current?.seconds ?? null, history };
    });
  }, [progress]);
  return rate;
}

/** "3:07", or "1:02:09" from an hour on. */
function formatClock(ms: number): string {
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

function formatRemaining(seconds: number | null): string {
  if (seconds === null) return tr("남은 시간 계산 중");
  if (seconds < 60) return tr("1분 미만 남음");
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? tr("약 {0}분 남음", minutes) : tr("약 {0}시간 {1}분 남음", Math.floor(minutes / 60), minutes % 60);
}

/** Speed (height) over how far the job is (width), like the copy window of Windows. */
function SpeedGraph({ history, percent, label, formatSize }: {
  history: (number | undefined)[];
  percent: number;
  label: string;
  formatSize: (bytes: number) => string;
}) {
  const points = history.flatMap((speed, at) => (speed === undefined ? [] : [{ percent: at, speed }]));
  const top = Math.max(1, ...points.map((point) => point.speed)) * 1.15;
  const line = points.map((point) => `${point.percent},${(40 - (point.speed / top) * 40).toFixed(2)}`).join(" ");
  const scale = (speed: number) => (points.length > 1 ? `${formatSize(Math.round(speed))}/s` : "");
  return (
    <div className="zip-speed-graph">
      <div className="zip-speed-axis" aria-hidden="true">
        <span>{scale(top)}</span>
        <span>{scale(top / 2)}</span>
        <span>0</span>
      </div>
      <div className="zip-speed-plot">
        <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
          <rect width={percent} height="40" />
          <path d="M0 10H100M0 20H100M0 30H100M10 0V40M20 0V40M30 0V40M40 0V40M50 0V40M60 0V40M70 0V40M80 0V40M90 0V40" />
          {points.length > 1 ? (
            <>
              <polygon points={`${points[0].percent},40 ${line} ${points[points.length - 1].percent},40`} />
              <polyline points={line} />
            </>
          ) : null}
        </svg>
        <span>{label}</span>
      </div>
    </div>
  );
}

/** " (평균 8.5 MB/s)" for a finished job, or nothing when it was too short to say. */
export function averageSpeed(bytes: number, elapsedMs: number, formatSize: (bytes: number) => string): string {
  return bytes > 0 && elapsedMs >= 1000 ? ` ${tr("(평균 {0}/s)", formatSize(Math.round(bytes / (elapsedMs / 1000))))}` : "";
}

/** "name.zip 파일로 압축하고 있습니다.": one line with the archive's name, its full path on hover. */
export function JobTarget({ message, path }: { message: string; path: string }) {
  const [before, after = ""] = tr(message, "\u0000").split("\u0000");
  return (
    <p className="zip-progress-target" title={path}>
      {before}<strong>{path.slice(Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1)}</strong>{after}
    </p>
  );
}

/** Under the progress bar of a compression or extraction: times, counts and, if wanted, the speed. */
export function JobProgress({ progress, folders = 0, percent, formatSize }: {
  progress: CreateProgress;
  /** How many of the entries are folders that count as done from the start. */
  folders?: number;
  percent: number;
  formatSize: (bytes: number) => string;
}) {
  const detailed = useProgressDetailed();
  const [startedAt] = useState(() => performance.now());
  // The clock keeps running while no progress arrives.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const rate = useRate(progress, percent, folders, startedAt);
  const speed = rate.bytesPerSecond === null ? "" : `${formatSize(Math.round(rate.bytesPerSecond))}/s`;
  const counts = [
    `${progress.completedEntries.toLocaleString()} / ${progress.totalEntries.toLocaleString()}${tr("개 항목")}`,
    ...(progress.totalBytes > 0 ? [`${formatSize(progress.completedBytes)} / ${formatSize(progress.totalBytes)}`] : []),
  ].join(" · ");
  const times = [
    `${percent}%`,
    tr("{0} 경과", formatClock(performance.now() - startedAt)),
    ...(progress.phase === "writing" ? [formatRemaining(rate.remainingSeconds)] : []),
  ].join(" · ");
  return (
    <>
      <div className="zip-progress-summary">
        <span className="zip-progress-detail">{times}</span>
        <button type="button" className="zip-progress-toggle" aria-expanded={detailed} onClick={toggleDetailed}>
          <span className={`codicon codicon-chevron-${detailed ? "up" : "down"}`} aria-hidden="true" />
          {detailed ? tr("간단히") : tr("자세히")}
        </button>
      </div>
      {detailed ? <SpeedGraph history={rate.history} percent={percent} label={speed ? `${tr("속도")} ${speed}` : ""} formatSize={formatSize} /> : null}
      {detailed && progress.currentFile ? <span className="zip-progress-detail zip-progress-file" title={progress.currentFile}>{progress.currentFile}</span> : null}
      <span className="zip-progress-detail">{counts}</span>
    </>
  );
}
