import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { kbGrowth, kbSuggestCreate, type KbGrowth } from "../api";
import { cachedGet, peek, invalidate } from "../dataCache";
import { toast } from "../uiFeedback";
import Xiaomai from "./Xiaomai";

// 🧠 今天页「这周小麦帮你记住了」：三个数字 + 最新几条 + 自动建库建议 + 好久没写到的人
// 一周什么都没长、也没有建议 → 不显示（不占地方）
const SKIP_KEY = "mydiary.kb.suggest.skip";   // { topic: 拒绝时间 }，30 天内不再提

function skipped(topic: string): boolean {
  try { const m = JSON.parse(localStorage.getItem(SKIP_KEY) || "{}"); return !!m[topic] && Date.now() - m[topic] < 30 * 86400000; } catch { return false; }
}
function skip(topic: string) {
  try { const m = JSON.parse(localStorage.getItem(SKIP_KEY) || "{}"); m[topic] = Date.now(); localStorage.setItem(SKIP_KEY, JSON.stringify(m)); } catch { /* ignore */ }
}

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
  const grew = !suggestOnly && g.people + g.places + g.kb_items > 0;
  if (!grew && !suggest && !g.faded.length) return null;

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

  return (
    <>
      {grew && (
        <section className="card px-4 py-3.5">
          <div className="flex items-center gap-2">
            <Xiaomai mood="happy" size={34} />
            <div className="section-label flex-1">这周小麦帮你记住了</div>
            <button type="button" onClick={() => nav("/people")} className="text-xs text-paper-accent">去看看 ›</button>
          </div>
          <div className="mt-2.5 grid grid-cols-3 gap-2">
            {[["认识的人", g.people], ["去过的地方", g.places], ["知识库条目", g.kb_items]].map(([k, n]) => (
              <div key={k as string} className="rounded-2xl bg-paper-surface border border-paper-line/60 py-2 text-center">
                <div className="text-lg font-semibold text-paper-accent leading-tight">{(n as number) > 0 ? `+${n}` : "0"}</div>
                <div className="text-[11px] text-paper-ink3">{k}</div>
              </div>
            ))}
          </div>
          <div className="mt-2.5 space-y-1 text-xs text-paper-ink2 leading-relaxed">
            {g.new_people.slice(0, 2).map((p) => (
              <button key={p.id} type="button" onClick={() => nav("/people/" + p.id)} className="block text-left hover:text-paper-ink">
                👋 新认识了 <b className="text-paper-ink">{p.title}</b>{p.mentions > 1 ? `（出现在 ${p.mentions} 篇日记里）` : ""}
              </button>
            ))}
            {g.kbs.slice(0, 2).map((k) => (
              <button key={k.id} type="button" onClick={() => nav("/collections")} className="block text-left hover:text-paper-ink truncate max-w-full">
                📚《{k.title.replace(/^\p{Extended_Pictographic}\s*/u, "")}》多了 {k.count} 条：{k.titles.join("、")}
              </button>
            ))}
            {g.new_places.slice(0, 1).map((p) => (
              <button key={p.id} type="button" onClick={() => nav("/people/" + p.id)} className="block text-left hover:text-paper-ink">
                📍 第一次记下 <b className="text-paper-ink">{p.title}</b>
              </button>
            ))}
          </div>
        </section>
      )}

      {suggest && (
        <section className="card px-4 py-3.5 !border-dashed !border-paper-accent/50 bg-paper-accent/5">
          <div className="flex items-start gap-2">
            <Xiaomai mood="cheer" size={34} />
            <div className="flex-1 min-w-0">
              <div className="text-sm font-semibold text-paper-ink">你最近常写「{suggest.topic}」</div>
              <div className="text-xs text-paper-ink2 mt-0.5">已经找到 {suggest.diaries} 篇相关日记，要帮你建一个「{suggest.topic}」知识库吗？</div>
            </div>
          </div>
          <div className="mt-2.5 flex justify-end gap-2">
            <button type="button" onClick={() => { skip(suggest.topic); setHideSuggest(true); }} className="btn-ghost !h-8 !px-3 !text-xs">以后再说</button>
            <button type="button" disabled={building} onClick={build} className="btn-primary !h-8 !px-4 !text-xs rounded-full disabled:opacity-60">{building ? "建库中…" : "帮我建"}</button>
          </div>
        </section>
      )}

      {g.faded.slice(0, 1).map((p) => (
        <button key={p.id} type="button" onClick={() => nav("/people/" + p.id)}
          className="w-full card px-4 py-2.5 text-left text-xs text-paper-ink2 hover:border-paper-accent/40 transition">
          💌 已经 {p.days} 天没写到 <b className="text-paper-ink">{p.title}</b> 了，最近还好吗？
        </button>
      ))}
    </>
  );
}
