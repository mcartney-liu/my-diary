import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import type { Diary } from "../types";
import { fmtDate, moodById, MOOD_TAGS } from "../data";

// 📅 这一周：周一到周日，每天的心情；下面一句总结（信息架构第 2 批：从「今天」页搬到「回忆 → 按时间」最上面）
function daysBetween(a: string, b: string): number {
  const [y1, m1, d1] = a.split("-").map(Number);
  const [y2, m2, d2] = b.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

export default function WeekStrip({ diaries, onPick }: { diaries: Diary[]; onPick?: (date: string) => void }) {
  const nav = useNavigate();
  const now = new Date();
  const today = fmtDate(now);
  const live = useMemo(() => diaries.filter((d) => !d.deletedAt), [diaries]);

  const week = useMemo(() => {
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    base.setDate(base.getDate() - ((base.getDay() + 6) % 7));   // 周一
    const byDate = new Map<string, Diary[]>();
    for (const d of live) {
      if (d.capsuleUnlockAt && d.capsuleUnlockAt > Date.now()) continue;
      const arr = byDate.get(d.date) ?? []; arr.push(d); byDate.set(d.date, arr);
    }
    return Array.from({ length: 7 }, (_, i) => {
      const day = new Date(base); day.setDate(base.getDate() + i);
      const ds = fmtDate(day);
      const list = byDate.get(ds) ?? [];
      const mood = list.map((x) => moodById(x.moodId)).find(Boolean) ?? null;
      return { ds, label: "一二三四五六日"[i], count: list.length, mood, isToday: ds === today, future: ds > today };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, today]);

  const weekCount = week.filter((d) => d.count > 0).length;
  const summary = useMemo(() => {
    if (weekCount === 0) {
      const last = live.filter((d) => d.date < week[0].ds).sort((a, b) => b.date.localeCompare(a.date))[0];
      if (last) {
        const gap = daysBetween(last.date, today);
        return gap <= 1 ? "这周还没开始写，从今天开个头吧" : `上一篇是 ${gap} 天前，今天写几句吧`;
      }
      return "这周还没开始写，从今天开个头吧";
    }
    const counts: Record<string, number> = {};
    let total = 0;
    for (const d of week) { total += d.count; if (d.mood) counts[d.mood.id] = (counts[d.mood.id] || 0) + 1; }
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    const topMood = top ? MOOD_TAGS.find((m) => m.id === top[0]) : null;
    const passed = week.filter((d) => !d.future).length;
    const base = weekCount === passed ? `这周每天都写了 🎉 共 ${total} 篇` : `这周写了 ${weekCount} 天 · ${total} 篇`;
    return topMood ? `${base}，大多是${topMood.icon} ${topMood.name}` : base;
  }, [week, weekCount, live, today]);

  if (live.length === 0) return null;
  const wroteToday = week.some((d) => d.isToday && d.count > 0);

  return (
    <section className="card px-4 pt-3.5 pb-3">
      <div className="text-xs font-medium text-paper-ink2 mb-2">📅 这一周</div>
      <div className="grid grid-cols-7 gap-1">
        {week.map((d) => {
          const written = d.count > 0;
          return (
            <button key={d.ds} type="button" disabled={d.future}
              onClick={() => (written ? (onPick ? onPick(d.ds) : nav(`/calendar?date=${d.ds}`)) : nav(`/editor?date=${d.ds}`))}
              className={`flex flex-col items-center gap-1 py-1 rounded-xl outline-none transition ${d.future ? "opacity-30" : "hover:bg-paper-surface"}`}>
              <span className={`text-[10px] ${d.isToday ? "text-paper-accent font-medium" : "text-paper-ink3"}`}>{d.isToday ? "今天" : d.label}</span>
              <span className={`w-9 h-9 rounded-full flex items-center justify-center transition ${d.isToday && !written ? "ring-2 ring-paper-accent/50 ring-offset-2 ring-offset-paper-card" : ""}`}
                style={{ background: written ? (d.mood ? d.mood.color + "55" : "rgba(139,111,71,0.15)") : "var(--paper-surface)" }}>
                {written
                  ? <span className="text-lg leading-none">{d.mood ? d.mood.icon : "✏️"}</span>
                  : <span className={`text-sm ${d.isToday ? "text-paper-ink font-medium" : "text-paper-ink3"}`}>{Number(d.ds.slice(8))}</span>}
              </span>
              {d.count > 1 && <span className="text-[9px] text-paper-ink3 leading-none">×{d.count}</span>}
            </button>
          );
        })}
      </div>
      <div className="mt-2.5 pt-2.5 border-t border-paper-line/50 flex items-center justify-between gap-2">
        <span className="text-xs text-paper-ink2 min-w-0 truncate">{summary}</span>
        {!wroteToday && (
          <button type="button" onClick={() => nav("/editor")}
            className="shrink-0 text-xs px-3 py-1 rounded-full bg-paper-accent text-white hover:opacity-90 active:scale-95 transition">写今天</button>
        )}
      </div>
    </section>
  );
}
