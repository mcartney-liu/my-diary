import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { weeklyLetter, type WeeklyLetter } from "../api";
import { cachedGet, peek } from "../dataCache";
import Xiaomai from "./Xiaomai";

// 💌 小麦每周的一封信：只在周一~周三的今天页显示；上周没写日记就不显示；看过可以收起（这一周不再出现）
const SEEN = "mydiary.weekly.closed";

export default function WeeklyLetterCard() {
  const nav = useNavigate();
  const [w, setW] = useState<WeeklyLetter | null>(() => peek<WeeklyLetter>("xiaomai:weekly") ?? null);
  const [closed, setClosed] = useState(false);
  const dow = (new Date().getDay() + 6) % 7;   // 周一=0
  const show = dow <= 2;

  useEffect(() => {
    if (!show) return;
    cachedGet("xiaomai:weekly", weeklyLetter, { ttl: 6 * 3600_000 }).then(setW).catch(() => {});
  }, [show]);

  if (!show || !w || !w.letter || closed) return null;
  try { if (localStorage.getItem(SEEN) === w.week) return null; } catch { /* ignore */ }

  const md = (d: string) => { const [, m, dd] = d.split("-").map(Number); return `${m}月${dd}日`; };
  const close = () => { try { localStorage.setItem(SEEN, w.week); } catch { /* ignore */ } setClosed(true); };

  return (
    <section className="card px-4 py-4 bg-gradient-to-br from-amber-50/80 to-paper-card relative overflow-hidden">
      <div className="flex items-center gap-2">
        <Xiaomai mood="cheer" size={36} />
        <div className="flex-1 min-w-0">
          <div className="section-label">💌 小麦的信 · 上周</div>
          <div className="text-[11px] text-paper-ink3">{md(w.from)} – {md(w.to)} · 写了 {w.stats.diaries ?? 0} 篇{w.stats.words ? ` · ${w.stats.words} 字` : ""}</div>
        </div>
        <button type="button" onClick={close} className="text-paper-ink3 hover:text-paper-ink text-sm px-1" aria-label="收起">×</button>
      </div>
      <p className="font-story mt-3 text-[15px] leading-7 text-paper-ink whitespace-pre-wrap">{w.letter}</p>
      <div className="mt-3 flex items-center justify-end gap-2">
        <button type="button" onClick={() => nav(`/calendar?date=${w.from}`)} className="btn-ghost !h-8 !px-3 !text-xs">翻翻上周</button>
        <button type="button" onClick={() => nav("/editor")} className="btn-primary !h-8 !px-4 !text-xs rounded-full">回小麦一篇</button>
      </div>
    </section>
  );
}
