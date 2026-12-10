import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { Diary } from "../types";
import { TEMPLATES } from "../templates";
import { listTemplates, type UserTemplate } from "../api";
import { cachedGet, peek } from "../dataCache";
import Modal from "./Modal";
import Xiaomai from "./Xiaomai";

// ✍️「写一篇」：先选模板（常用在前 → 我的模板 → 全部），也可以直接说一句让小麦选
// 常用 = 最近 60 篇里用得最多的 4 个模板（普通日记永远排第一）
export default function WriteSheet({ open, onClose, diaries = [], date }: { open: boolean; onClose: () => void; diaries?: Diary[]; date?: string }) {
  const nav = useNavigate();
  const [mine, setMine] = useState<UserTemplate[]>(() => (peek<{ templates: UserTemplate[] }>("templates:editor")?.templates ?? []).filter((t) => t.is_owner));
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    if (!open) return;
    cachedGet("templates:editor", () => listTemplates("all"), { ttl: 60_000 })
      .then((d) => setMine((d.templates || []).filter((t) => t.is_owner)))
      .catch(() => { /* 没登录 / 网络问题：只显示官方模板 */ });
  }, [open]);

  const frequent = useMemo(() => {
    const n: Record<string, number> = {};
    for (const d of diaries.slice(0, 60)) { const k = d.templateId || "diary"; n[k] = (n[k] || 0) + 1; }
    const ids = Object.keys(n).filter((k) => k !== "diary" && TEMPLATES.some((t) => t.id === k)).sort((a, b) => n[b] - n[a]);
    const pick = ["diary", ...ids].slice(0, 4);
    for (const t of TEMPLATES) { if (pick.length >= 4) break; if (!pick.includes(t.id)) pick.push(t.id); }
    return pick.map((id) => TEMPLATES.find((t) => t.id === id)!).filter(Boolean);
  }, [diaries]);

  const go = (tpl: string) => {
    onClose();
    const q = new URLSearchParams();
    if (tpl !== "diary") q.set("template", tpl);
    if (date) q.set("date", date);
    const s = q.toString();
    nav(`/editor${s ? "?" + s : ""}`);
  };

  const voice = () => {
    onClose();
    // 底栏中间的语音按钮就是「说一句，小麦帮你选模板」
    window.setTimeout(() => (document.querySelector("#tour-dock-voice button") as HTMLButtonElement | null)?.click(), 80);
  };

  const Tile = ({ icon, name, onClick, dim = false }: { icon: string; name: string; onClick: () => void; dim?: boolean }) => (
    <button type="button" onClick={onClick}
      className={`flex flex-col items-center gap-1 py-2.5 rounded-2xl border border-paper-line/70 bg-paper-card hover:border-paper-accent/50 hover:bg-paper-surface active:scale-95 transition min-w-0 ${dim ? "text-paper-ink3" : "text-paper-ink"}`}>
      <span className="text-2xl leading-none">{icon}</span>
      <span className="text-xs truncate max-w-full px-1">{name}</span>
    </button>
  );

  const rest = TEMPLATES.filter((t) => !frequent.some((f) => f.id === t.id));

  return (
    <Modal open={open} onClose={onClose} size="sm" title="写一篇" scrollable>
      <div className="px-5 pt-2 pb-5 space-y-4">
        <button type="button" onClick={voice} className="w-full flex items-center gap-3 rounded-2xl bg-paper-accent text-white px-3 py-2.5 text-left active:scale-[0.99] transition">
          <span className="shrink-0 w-10 h-10 rounded-full bg-white/20 flex items-center justify-center text-lg">🎙</span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold">说一句，小麦帮你选模板</span>
            <span className="block text-xs opacity-85 truncate">"中午吃面花了 28" → 自动记成记账</span>
          </span>
          <Xiaomai mood="cheer" size={34} />
        </button>

        <div>
          <div className="section-label mb-2">常用</div>
          <div className="grid grid-cols-4 gap-2">
            {frequent.map((t) => <Tile key={t.id} icon={t.icon} name={t.name} onClick={() => go(t.id)} />)}
          </div>
        </div>

        {mine.length > 0 && (
          <div>
            <div className="section-label mb-2">我的模板</div>
            <div className="grid grid-cols-4 gap-2">
              {mine.slice(0, showAll ? 99 : 4).map((t) => <Tile key={t.id} icon={t.icon || "📋"} name={t.name} onClick={() => go(`custom-${t.id}`)} />)}
            </div>
          </div>
        )}

        {showAll ? (
          <div>
            <div className="section-label mb-2">全部模板</div>
            <div className="grid grid-cols-4 gap-2">
              {rest.map((t) => <Tile key={t.id} icon={t.icon} name={t.name} onClick={() => go(t.id)} />)}
            </div>
          </div>
        ) : (
          <button type="button" onClick={() => setShowAll(true)} className="w-full text-center text-xs text-paper-accent py-1">
            查看全部 {TEMPLATES.length + mine.length} 个模板 ▾
          </button>
        )}
        <p className="text-[11px] text-paper-ink3 text-center">写的时候也能在顶部换模板和信纸</p>
      </div>
    </Modal>
  );
}
