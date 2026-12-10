import { useState } from "react";
import { useNavigate } from "react-router-dom";
import type { Diary } from "../types";
import { uid } from "../types";
import { upsertDiary, savePlan, saveMilestone, kbCollect, type XiaomaiAction } from "../api";
import { invalidate } from "../dataCache";
import { toast } from "../uiFeedback";
import Xiaomai from "./Xiaomai";

// 🛠️ 小麦想动手时的确认卡：用户点「记上」才真的写；可以先改一改
// 记账 → 新建一篇今天的「记账」日记（记账页会自动汇总）；提醒 → 计划；纪念日 → 纪念日；收进 → 知识库
const ICON: Record<XiaomaiAction["type"], string> = { finance: "💰", plan: "⏰", milestone: "🎈", collect: "📥" };
const LABEL: Record<XiaomaiAction["type"], string> = { finance: "记一笔", plan: "加个提醒", milestone: "记个纪念日", collect: "收进知识库" };
const GO: Record<XiaomaiAction["type"], string> = { finance: "/finance", plan: "/plans", milestone: "/milestones", collect: "/collections" };

export default function ActionCard({ action, onDone }: { action: XiaomaiAction; onDone?: (ok: boolean) => void }) {
  const nav = useNavigate();
  const [state, setState] = useState<"ask" | "busy" | "done" | "cancel">("ask");
  const [a, setA] = useState<XiaomaiAction>(action);

  async function run() {
    setState("busy");
    try {
      if (a.type === "finance") {
        const now = Date.now();
        const p = a.payload;
        const d: Diary = {
          id: uid("d"), title: "💰 今日记账", date: p.date, moodId: null, templateId: "finance",
          blocks: [{ id: uid("b"), kind: "finance_item", direction: p.direction, category: p.category, value: p.amount, content: p.note }],
          tags: ["记账"], createdAt: now, updatedAt: now,
        };
        await upsertDiary(d);
        invalidate("diaries");
      } else if (a.type === "plan") {
        await savePlan({ title: a.payload.title, target_date: a.payload.target_date || undefined, icon: "⏰" });
        invalidate("plans");
      } else if (a.type === "milestone") {
        await saveMilestone({ ...a.payload, icon: "🎈" });
        invalidate("milestones");
      } else if (a.type === "collect") {
        const r = await kbCollect({ text: a.payload.text });
        if (!r.ok) { toast("小麦没找到合适的知识库，去「小麦记得的」里选一个吧"); setState("ask"); return; }
      }
      setState("done");
      onDone?.(true);
    } catch {
      toast("没记上，稍后再试", "error");
      setState("ask");
    }
  }

  if (state === "cancel") return <div className="mt-2 text-[11px] text-paper-ink3">已取消</div>;

  return (
    <div className="mt-2 rounded-2xl border border-paper-accent/40 bg-paper-accent/5 px-3 py-2.5 font-sans">
      <div className="flex items-center gap-2 text-xs text-paper-ink2">
        <Xiaomai mood={state === "done" ? "cheer" : "happy"} size={22} />
        <span className="font-medium text-paper-ink">{ICON[a.type]} {LABEL[a.type]}</span>
      </div>

      {/* 可以先改一改再记 */}
      {state !== "done" && a.type === "finance" && (
        <div className="mt-2 flex items-center gap-2 text-sm">
          <select value={a.payload.direction} onChange={(e) => setA({ ...a, payload: { ...a.payload, direction: e.target.value as "expense" | "income" } })}
            className="h-8 rounded-lg border border-paper-line bg-paper-card px-1.5 text-xs">
            <option value="expense">支出</option><option value="income">收入</option>
          </select>
          <span className="text-paper-ink3">¥</span>
          <input type="number" value={a.payload.amount} onChange={(e) => setA({ ...a, payload: { ...a.payload, amount: Number(e.target.value) } })}
            className="w-20 h-8 rounded-lg border border-paper-line bg-paper-card px-2 text-sm" />
          <input value={a.payload.note} onChange={(e) => setA({ ...a, payload: { ...a.payload, note: e.target.value } })} placeholder="备注"
            className="flex-1 min-w-0 h-8 rounded-lg border border-paper-line bg-paper-card px-2 text-sm" />
        </div>
      )}
      {state !== "done" && a.type === "plan" && (
        <div className="mt-2 flex items-center gap-2 text-sm">
          <input value={a.payload.title} onChange={(e) => setA({ ...a, payload: { ...a.payload, title: e.target.value } })}
            className="flex-1 min-w-0 h-8 rounded-lg border border-paper-line bg-paper-card px-2 text-sm" />
          <input type="date" value={a.payload.target_date || ""} onChange={(e) => setA({ ...a, payload: { ...a.payload, target_date: e.target.value || null } })}
            className="h-8 rounded-lg border border-paper-line bg-paper-card px-1.5 text-xs" />
        </div>
      )}
      {(state === "done" || a.type === "milestone" || a.type === "collect") && (
        <div className="mt-1.5 text-sm text-paper-ink">{a.summary}</div>
      )}

      <div className="mt-2 flex items-center justify-end gap-2">
        {state === "done" ? (
          <>
            <span className="text-xs text-emerald-700 mr-auto">✓ 记上啦</span>
            <button type="button" onClick={() => nav(GO[a.type])} className="text-xs text-paper-accent">去看看 ›</button>
          </>
        ) : (
          <>
            <button type="button" disabled={state === "busy"} onClick={() => { setState("cancel"); onDone?.(false); }} className="btn-ghost !h-7 !px-3 !text-xs">不用了</button>
            <button type="button" disabled={state === "busy"} onClick={run} className="btn-primary !h-7 !px-4 !text-xs rounded-full disabled:opacity-60">
              {state === "busy" ? "记录中…" : "记上"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
