import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { DiaryBlock } from "../types";
import { kbMentionIndex, type MentionItem } from "../api";
import { cachedGet, peek } from "../dataCache";
import Xiaomai from "./Xiaomai";

// ✍️ 写日记时：正文里提到认识的人、地方、知识库条目 → 底部浮出「小麦想起了这些」
// 只在本地做关键词匹配（名字索引 10 分钟拉一次），不调 AI、不花钱
// 停笔 2 秒才算；× 关掉后这篇日记不再弹
const ICON: Record<string, string> = { person: "👤", place: "📍", event: "✨", other: "✨", kb: "📚" };

function daysAgo(ts: number): string {
  const d = Math.floor((Date.now() - (ts > 1e12 ? ts : ts * 1000)) / 86400000);
  return d <= 0 ? "今天" : d === 1 ? "昨天" : d < 30 ? `${d} 天前` : `${Math.floor(d / 30)} 个月前`;
}

export default function MentionHints({ blocks, title, bottom = 76 }: { blocks: DiaryBlock[]; title: string; bottom?: number }) {
  const nav = useNavigate();
  const [index, setIndex] = useState<MentionItem[]>(() => peek<{ items: MentionItem[] }>("kb:mentions")?.items ?? []);
  const [text, setText] = useState("");
  const [closed, setClosed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    cachedGet("kb:mentions", kbMentionIndex, { ttl: 10 * 60_000 }).then((r) => setIndex(r.items || [])).catch(() => {});
  }, []);

  // 停笔 2 秒再匹配
  useEffect(() => {
    const t = window.setTimeout(() => {
      setText([title, ...blocks.filter((b) => !b.deleted && (b.kind === "text" || b.kind === "heading" || b.kind === "quote")).map((b) => b.content)].join("\n"));
    }, 2000);
    return () => window.clearTimeout(t);
  }, [blocks, title]);

  const hits = useMemo(() => {
    if (!text || !index.length) return [];
    const seen = new Set<string>();
    return index
      .filter((it) => text.includes(it.title))
      .sort((a, b) => (Number(b.life) - Number(a.life)) || (b.title.length - a.title.length) || (b.mentions - a.mentions))
      .filter((it) => { if (seen.has(it.title)) return false; seen.add(it.title); return true; })
      .slice(0, 3);
  }, [text, index]);

  if (closed || !hits.length) return null;

  return (
    <div className="fixed left-3 right-3 z-30 flex justify-center pointer-events-none" style={{ bottom }}>
      <div className="pointer-events-auto max-w-md w-full bg-paper-card border border-paper-line/80 rounded-2xl shadow-lg px-3 py-2 animate-[fade-in_0.3s]">
        <div className="flex items-center gap-1.5 text-[11px] text-paper-ink3 mb-1">
          <Xiaomai mood="happy" size={18} /> 小麦想起了这些
          <button type="button" onClick={() => setClosed(true)} className="ml-auto px-1 text-paper-ink3 hover:text-paper-ink" aria-label="关闭">×</button>
        </div>
        {hits.map((it) => (
          <div key={it.id}>
            <button type="button" onClick={() => setOpen(open === it.id ? null : it.id)} className="w-full flex items-center gap-2 py-1 text-left">
              <span className="shrink-0 w-7 h-7 rounded-full bg-paper-accent/10 flex items-center justify-center text-sm">{ICON[it.kind] || "✨"}</span>
              <span className="flex-1 min-w-0">
                <span className="text-sm text-paper-ink font-medium">{it.title}</span>
                <span className="text-[11px] text-paper-ink3"> · {it.life ? "人和事" : it.kb_title.replace(/^\p{Extended_Pictographic}\s*/u, "")}</span>
                <span className="block text-[11px] text-paper-ink2 truncate">
                  {it.life ? `你记过 ${Math.max(it.mentions, 1)} 次 · 上次是${daysAgo(it.updated_at)}` : (it.summary || `${daysAgo(it.updated_at)}更新`)}
                </span>
              </span>
              <span className="shrink-0 text-paper-ink3 text-xs">{open === it.id ? "▴" : "›"}</span>
            </button>
            {open === it.id && (
              <div className="ml-9 mb-1.5 text-xs text-paper-ink2 leading-relaxed">
                {it.summary || "小麦还在整理这条的内容"}
                <button type="button" onClick={() => nav(it.life ? "/people/" + it.id : "/collections")} className="ml-2 text-paper-accent">看全部 ›</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
