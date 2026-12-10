import { useNavigate } from "react-router-dom";
import { Pencil } from "lucide-react";
import type { Diary } from "../types";
import { moodById } from "../data";
import { templateById } from "../templates";
import LifeLinks from "./LifeLinks";
import EmptyState from "./EmptyState";

// 🖥️ 电脑版「回忆」右栏：只读看一篇日记，点「编辑」才进编辑器
// 只渲染常见块（文字/标题/图片/语音/待办/摘抄/记账/书），其它块显示成一行文字
export default function DiaryPreview({ diary }: { diary?: Diary | null }) {
  const nav = useNavigate();
  if (!diary) {
    return <div className="card p-8"><EmptyState mood="happy" title="选一篇日记看看" hint="左边点一篇，这里就会显示全文" /></div>;
  }
  const mood = moodById(diary.moodId);
  const tpl = templateById(diary.templateId || "diary");
  const [y, m, d] = diary.date.split("-").map(Number);
  const week = ["日", "一", "二", "三", "四", "五", "六"][new Date(y, m - 1, d).getDay()];
  const blocks = diary.blocks.filter((b) => !b.deleted);

  return (
    <article className="card overflow-hidden">
      <header className="px-6 pt-5 pb-3 border-b border-paper-line/50">
        <div className="flex items-center gap-2 text-xs text-paper-ink2">
          <span>{y}年{m}月{d}日 · 周{week}</span>
          {mood && <span className="chip !h-6">{mood.icon} {mood.name}</span>}
          {tpl && tpl.id !== "diary" && <span className="chip !h-6">{tpl.icon} {tpl.name}</span>}
          {diary.weather && <span className="chip !h-6">{diary.weather.icon} {diary.weather.temp}°</span>}
          <button type="button" onClick={() => nav(`/editor/${diary.id}`)} className="ml-auto btn-secondary !h-8 !px-3 !text-xs inline-flex items-center gap-1 rounded-full">
            <Pencil className="w-3.5 h-3.5" /> 编辑
          </button>
        </div>
        {diary.title && <h2 className="mt-2 text-xl font-bold text-paper-ink">{diary.title}</h2>}
      </header>

      <div className="px-6 py-5 space-y-3 max-h-[calc(100vh-6rem)] overflow-y-auto break-words">
        {blocks.map((b) => {
          switch (b.kind) {
            case "text":
              return b.content.trim() ? <p key={b.id} className="font-story text-[16px] leading-8 text-paper-ink whitespace-pre-wrap break-words">{b.content}</p> : null;
            case "heading":
              return <h3 key={b.id} className="font-semibold text-paper-ink">{b.content}</h3>;
            case "image":
              return b.content ? <img key={b.id} src={b.content} alt="" loading="lazy" className="rounded-2xl max-h-96 object-contain border border-paper-line/60" style={{ width: `${Math.min(b.widthPercent ?? 100, 100)}%` }} /> : null;
            case "audio":
              return b.content ? <audio key={b.id} src={b.content} controls className="w-full" /> : null;
            case "checkbox":
              return <div key={b.id} className={`text-sm flex items-center gap-2 ${b.checked ? "text-paper-ink3 line-through" : "text-paper-ink"}`}>{b.checked ? "☑" : "☐"} {b.content}</div>;
            case "quote":
              return <blockquote key={b.id} className="font-story border-l-2 border-paper-accent/50 pl-3 text-paper-ink2">{b.content}{b.pageNumber ? <span className="text-xs text-paper-ink3"> · p{b.pageNumber}</span> : null}</blockquote>;
            case "finance_item":
              return (
                <div key={b.id} className="flex items-center gap-2 text-sm px-3 py-2 rounded-xl bg-paper-surface border border-paper-line/60">
                  <span className="text-paper-ink2">{b.content || "（无备注）"}</span>
                  <span className={`ml-auto font-mono ${b.direction === "income" ? "text-emerald-700" : "text-rose-700"}`}>{b.direction === "income" ? "+" : "-"}{b.value ?? 0}</span>
                </div>
              );
            case "book":
              return <div key={b.id} className="px-3 py-2 rounded-xl bg-paper-surface border border-paper-line/60 text-sm"><b>{b.content}</b>{b.author ? ` · ${b.author}` : ""}{b.totalPages ? <span className="text-paper-ink3"> · {b.currentPage ?? 0}/{b.totalPages} 页</span> : null}</div>;
            case "divider":
              return <hr key={b.id} className="border-dashed border-paper-line" />;
            default:
              return b.content ? <p key={b.id} className="text-sm text-paper-ink2">{b.content}</p> : null;
          }
        })}
        <LifeLinks diaryId={diary.id} max={6} className="pt-2" />
        {(diary.tags?.length ?? 0) > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">{diary.tags!.map((t) => <span key={t} className="chip !h-6">#{t}</span>)}</div>
        )}
      </div>
    </article>
  );
}
