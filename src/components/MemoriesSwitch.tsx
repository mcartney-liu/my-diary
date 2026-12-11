import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { Plus } from "lucide-react";
import WriteSheet from "./WriteSheet";
import { useIsPc } from "../layoutMode";

// 「回忆」三个视图共用的头部：标题 + 写日记按钮 + 视图切换（信息架构第 2 批）
//   按时间：时间线 / 月历合在一起，里面再切「列表 / 月历」（这一周放在最上面）
//   人和事：小麦从日记里记住的人物、地点、事件、关系图
//   知识库：自己建的知识库
// 书柜搬到「我的 → 工具」
export type MemoriesView = "timeline" | "calendar" | "people" | "collections";

const VIEWS: { key: "time" | "people" | "collections"; label: string; path: string; match: MemoriesView[] }[] = [
  { key: "time", label: "按时间", path: "/diaries", match: ["timeline", "calendar"] },
  // 🧠 人和事 + 知识库合成一个入口：小麦记得的（/people、/collections 都还能直接打开）
  { key: "people", label: "小麦记得的", path: "/people", match: ["people", "collections"] },
];

export function MemoriesHeader({ current, subtitle, children }: { current: MemoriesView; subtitle?: string; children?: ReactNode }) {
  const nav = useNavigate();
  const isPc = useIsPc();
  const [writeOpen, setWriteOpen] = useState(false);
  const isTime = current === "timeline" || current === "calendar";
  return (
    <header className={`${isPc && (current === "timeline" || current === "calendar") ? "relative" : "sticky top-0"} z-30 bg-paper-bg/90 backdrop-blur-md header-safe`}>
      <WriteSheet open={writeOpen} onClose={() => setWriteOpen(false)} />
      <div className={`mx-auto pt-4 pb-3 ${isPc && (current === "timeline" || current === "calendar") ? "max-w-6xl px-6" : "max-w-2xl px-4"}`}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-[26px] font-bold text-paper-ink leading-tight tracking-wide">回忆</h1>
            {subtitle && <p className="text-xs text-paper-ink2 mt-0.5 truncate">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={() => setWriteOpen(true)}
            aria-label="写新日记"
            title="写新日记"
            className="shrink-0 w-10 h-10 rounded-full bg-paper-accent text-white flex items-center justify-center shadow-md hover:opacity-90 active:scale-95 transition"
          >
            <Plus className="w-5 h-5" strokeWidth={2.4} />
          </button>
        </div>
        <div className="mt-3"><MemoriesSwitch current={current} /></div>
        {/* 按时间：列表 / 月历 两种看法 */}
        {isTime && (
          <div className="mt-2 flex justify-end">
            <div id="tour-time-views" className="inline-flex p-0.5 rounded-full bg-paper-line/40 text-[11px]">
              {/* 列表 · 月历 · 年度：原来月历页里还有一排「按月 / 按年」，两层切换太乱，合成一排 */}
              {([["timeline", "☰ 列表", "/diaries"], ["calendar", "📅 月历", "/calendar"], ["year", "📊 年度", "/calendar?view=year"]] as const).map(([k, label, path]) => {
                const yearMode = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("view") === "year";
                const on = k === "year" ? current === "calendar" && yearMode : k === "calendar" ? current === "calendar" && !yearMode : k === current;
                return (
                  <button key={k} type="button"
                    onClick={() => { if (!on) nav(path, { replace: true }); }}
                    className={`px-3 py-1 rounded-full transition ${on ? "bg-paper-card text-paper-ink font-medium shadow-sm" : "text-paper-ink2 hover:text-paper-ink"}`}>
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {children}
      </div>
    </header>
  );
}

// 分段切换：三个等宽，选中项白底浮起
export default function MemoriesSwitch({ current }: { current: MemoriesView }) {
  const nav = useNavigate();
  return (
    <div className={`grid p-1 rounded-2xl bg-paper-line/40 ${VIEWS.length === 2 ? "grid-cols-2" : "grid-cols-3"}`}>
      {VIEWS.map((v) => {
        const on = v.match.includes(current);
        return (
          <button
            key={v.key}
            type="button"
            onClick={() => { if (!on) nav(v.path, { replace: true }); }}
            aria-current={on ? "page" : undefined}
            className={`py-1.5 rounded-xl text-sm transition ${
              on ? "bg-paper-card text-paper-ink font-medium shadow-sm" : "text-paper-ink2 hover:text-paper-ink"
            }`}
          >
            {v.label}
          </button>
        );
      })}
    </div>
  );
}
