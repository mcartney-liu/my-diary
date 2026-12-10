import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { kbGrowth, kbSuggestCreate, type KbGrowth } from "../api";
import { cachedGet, peek, invalidate } from "../dataCache";
import { toast } from "../uiFeedback";
import Xiaomai from "./Xiaomai";
import XiaomaiActivityCard from "./XiaomaiActivityCard";

// 🌾「小麦这几天」—— 今天页唯一一张小麦卡（合并了原来的「这周小麦帮你记住了」和「小麦这几天帮你做了」）
// 三种状态：
//   A 新用户（一个人和事、一条知识都没有）→ 一直显示：三格灰色预告 + 怎么让它出现 + 写一篇
//   B 刚开始 → 有数字的格子亮起来，空的格子继续写引导；建库差几篇显示进度
//   C 数据多 → 三个数字 + 最重要的几条动态（新认识 / 知识库多了 / 建库建议 / 好久没写到）+ 查看全部
// suggestOnly：在「回忆 → 小麦记得的」里只显示建库建议 / 进度
const SKIP_KEY = "mydiary.kb.suggest.skip";   // { topic: 拒绝时间 }，30 天内不再提

function skipped(topic: string): boolean {
  try { const m = JSON.parse(localStorage.getItem(SKIP_KEY) || "{}"); return !!m[topic] && Date.now() - m[topic] < 30 * 86400000; } catch { return false; }
}
function skip(topic: string) {
  try { const m = JSON.parse(localStorage.getItem(SKIP_KEY) || "{}"); m[topic] = Date.now(); localStorage.setItem(SKIP_KEY, JSON.stringify(m)); } catch { /* ignore */ }
}

const CELLS = [
  { key: "people", icon: "👥", label: "认识的人", how: "日记里提到朋友、家人的名字" },
  { key: "places", icon: "📍", label: "去过的地方", how: "写写今天去了哪儿" },
  { key: "kb_items", icon: "📚", label: "知识条目", how: "收藏文章，或同一件事写够 5 篇" },
] as const;

export default function KbGrowthCard({ suggestOnly = false }: { suggestOnly?: boolean }) {
  const nav = useNavigate();
  const [g, setG] = useState<KbGrowth | null>(() => peek<KbGrowth>("kb:growth") ?? null);
  const [building, setBuilding] = useState(false);
  const [hideSuggest, setHideSuggest] = useState(false);

  useEffect(() => {
    cachedGet("kb:growth", kbGrowth, { ttl: 10 * 60_000 }).then(setG).catch(() => {});
  }, []);
  if (!g) return null;

  const suggest = g.suggest && !hideSuggest && !skipped(g.suggest.topic) ? g.suggest : null;
  const progress = !suggest && g.progress && !skipped(g.progress.topic) ? g.progress : null;
  const isNew = (g.total_life ?? 0) + (g.total_kb ?? 0) === 0;

  const build = async () => {
    if (!suggest) return;
    setBuilding(true);
    try {
      const r = await kbSuggestCreate(suggest.topic);
      toast(`建好了「${r.kb.title}」，放进了 ${r.added} 篇日记，小麦整理好会告诉你 ✨`, "ok");
      invalidate("kb:growth");
      setHideSuggest(true);
    } catch (e: any) {
      toast(String(e?.message || "").startsWith("409") ? "已经建过啦" : "建库失败，稍后再试", "error");
    } finally { setBuilding(false); }
  };

  const suggestBlock = suggest ? (
    <div className="rounded-2xl border border-dashed border-paper-accent/50 bg-paper-accent/5 px-3 py-2.5">
      <div className="text-sm font-semibold text-paper-ink">你最近常写「{suggest.topic}」</div>
      <div className="text-xs text-paper-ink2 mt-0.5">已经有 {suggest.diaries} 篇相关日记，要帮你建一个「{suggest.topic}」知识库吗？</div>
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" onClick={() => { skip(suggest.topic); setHideSuggest(true); }} className="btn-ghost !h-7 !px-3 !text-xs">以后再说</button>
        <button type="button" disabled={building} onClick={build} className="btn-primary !h-7 !px-4 !text-xs rounded-full disabled:opacity-60">{building ? "建库中…" : "帮我建"}</button>
      </div>
    </div>
  ) : progress ? (
    <div className="rounded-2xl bg-paper-surface border border-paper-line/60 px-3 py-2.5">
      <div className="flex items-center justify-between text-xs">
        <span className="text-paper-ink">「{progress.topic}」已经写了 {progress.diaries}/{progress.need} 篇</span>
        <span className="text-paper-ink3">再写 {progress.need - progress.diaries} 篇，小麦帮你建个知识库</span>
      </div>
      <div className="mt-1.5 h-1.5 rounded-full bg-paper-line/60 overflow-hidden">
        <div className="h-full rounded-full bg-paper-accent" style={{ width: `${Math.min(100, (progress.diaries / progress.need) * 100)}%` }} />
      </div>
    </div>
  ) : null;

  if (suggestOnly) return suggestBlock ? <section>{suggestBlock}</section> : null;

  const faded = g.faded[0];

  return (
    <section className="card px-4 py-3.5">
      <div className="flex items-center gap-2">
        <Xiaomai mood={isNew ? "cheer" : "happy"} size={34} />
        <div className="flex-1 min-w-0">
          <div className="section-label">🌾 小麦这几天</div>
          {isNew && <div className="text-xs text-paper-ink2 mt-0.5">多写几篇，我会帮你记住这些 👇</div>}
        </div>
        {!isNew && <button type="button" onClick={() => nav("/people")} className="text-xs text-paper-accent shrink-0">小麦记得的 ›</button>}
      </div>

      {/* 三格：有数字就亮，没有就写怎么让它出现 */}
      <div className="mt-2.5 grid grid-cols-3 gap-2">
        {CELLS.map((c) => {
          const n = g[c.key] as number;
          const on = n > 0;
          return (
            <div key={c.key} className={`rounded-2xl border py-2 px-1.5 text-center ${on ? "bg-paper-accent/10 border-paper-accent/30" : "bg-paper-surface border-paper-line/60"}`}>
              <div className={`text-lg font-semibold leading-tight ${on ? "text-paper-accent" : "text-paper-ink3"}`}>{on ? `+${n}` : c.icon}</div>
              <div className={`text-[11px] ${on ? "text-paper-ink2" : "text-paper-ink3"}`}>{c.label}</div>
              {!on && <div className="text-[10px] text-paper-ink3 leading-snug mt-0.5">{c.how}</div>}
            </div>
          );
        })}
      </div>

      {isNew ? (
        <button type="button" onClick={() => nav("/editor")} className="mt-3 w-full btn-primary !h-9 !text-sm rounded-full">✍️ 写一篇试试</button>
      ) : (
        <div className="mt-2.5 space-y-2">
          {suggestBlock}
          {faded && (
            <button type="button" onClick={() => nav("/people/" + faded.id)} className="block w-full text-left text-xs text-paper-ink2 hover:text-paper-ink">
              💌 已经 {faded.days} 天没写到 <b className="text-paper-ink">{faded.title}</b> 了，最近还好吗？
            </button>
          )}
          {/* 原「小麦这几天帮你做了」的动态，挑最重要的 4 条，其余在查看全部里 */}
          <XiaomaiActivityCard embedded max={4} />
        </div>
      )}
    </section>
  );
}
