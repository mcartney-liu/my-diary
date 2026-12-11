import { useEffect, useState } from "react";
import { API_BASE, type ChannelItem } from "../api";
import SafeImg from "./SafeImg";

// 🔍 频道抽查（只给翔哥用）：/admin/channels
// ADMIN_KEY 只存在本机浏览器 localStorage，不进代码；接口用 X-Admin-Key 校验
const KEY = "mydiary.admin.key";

type Data = { review: ChannelItem[]; auto: ChannelItem[]; stats: { channel: string; status: string; n: number }[]; channels: { key: string; name: string }[] };

export default function AdminChannelsPage() {
  const [key, setKey] = useState(() => localStorage.getItem(KEY) || "");
  const [input, setInput] = useState("");
  const [ch, setCh] = useState("");
  const [tab, setTab] = useState<"review" | "auto">("review");
  const [d, setD] = useState<Data | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");

  async function call(method: "GET" | "POST", path: string, body?: unknown) {
    const res = await fetch(API_BASE + path, { method, headers: { "Content-Type": "application/json", "X-Admin-Key": key }, body: body ? JSON.stringify(body) : undefined });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || "HTTP " + res.status);
    return j;
  }
  const load = () => call("GET", "/api/admin/channels/review" + (ch ? "?ch=" + ch : "")).then(setD).catch((e) => setMsg("加载失败：" + e.message));
  useEffect(() => { if (key) void load(); }, [key, ch]);

  async function act(id: string, action: "approve" | "reject") {
    setBusy(id);
    try { await call("POST", "/api/admin/channels/review", { id, action }); await load(); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(""); }
  }
  async function refresh(c: string) {
    setBusy("r:" + c); setMsg("正在刷新 " + c + "（可能要 20~40 秒）…");
    try { const r = await call("POST", "/api/admin/channels/refresh?ch=" + c); setMsg(`${c}：抓到 ${r.fetched}，新的 ${r.fresh}，整理 ${r.organized}，入官方库 ${r.official}${r.errors?.length ? "；错误：" + r.errors.join(" | ") : ""}`); await load(); }
    catch (e: any) { setMsg(c + " 刷新失败：" + e.message); } finally { setBusy(""); }
  }

  // 每篇的明细：RSS 多少字 / 读原文结果 / 正文多少字 / AI 返回多少字 / 导读多少字 / 失败原因
  const [diags, setDiags] = useState<any[]>([]);
  async function redo() {
    setBusy("redo"); setMsg("正在给没有导读的文章补上（每次 3 篇）…");
    try {
      const r = await call("POST", "/api/admin/channels/redo?limit=3" + (ch ? "&ch=" + ch : ""));
      setDiags(r.items || []);
      setMsg(`补好 ${r.done} 篇，还剩 ${r.left} 篇${r.left ? "，再点一次继续" : ""}（明细见下方）`); await load();
    } catch (e: any) { setMsg("补导读失败：" + e.message); } finally { setBusy(""); }
  }
  async function promote() {
    setBusy("promote"); setMsg("正在从频道里挑好文章升进专栏（每次最多 3 篇，可能要 1 分钟）…");
    try {
      const r = await call("POST", "/api/admin/channels/promote?limit=3");
      setDiags(r.items || []);
      setMsg(`升进专栏 ${r.promoted} 篇，每日一图 ${r.photos} 张，正文太短跳过 ${r.skipped} 篇${r.errors?.length ? "；错误：" + r.errors.join(" | ") : ""}`); await load();
    } catch (e: any) { setMsg("升格失败：" + e.message); } finally { setBusy(""); }
  }

  if (!key) return (
    <div className="min-h-screen bg-paper-bg flex items-center justify-center p-6">
      <div className="card p-5 w-full max-w-sm space-y-3">
        <h1 className="font-semibold text-paper-ink">频道抽查</h1>
        <input type="password" value={input} onChange={(e) => setInput(e.target.value)} placeholder="ADMIN_KEY" className="w-full border border-paper-line rounded-lg px-3 py-2 bg-paper-surface" />
        <button type="button" className="btn-primary w-full" onClick={() => { localStorage.setItem(KEY, input.trim()); setKey(input.trim()); }}>进入</button>
        <p className="text-xs text-paper-ink3">只保存在这台电脑的浏览器里</p>
      </div>
    </div>
  );

  const stat = (c: string, s: string) => d?.stats.find((x) => x.channel === c && x.status === s)?.n || 0;
  const list = (tab === "review" ? d?.review : d?.auto) ?? [];
  return (
    <div className="min-h-screen bg-paper-bg p-4 md:p-8">
      <div className="max-w-5xl mx-auto">
        <div className="flex items-center gap-3 mb-4">
          <h1 className="text-lg font-semibold text-paper-ink flex-1">🔍 频道抽查</h1>
          <button type="button" disabled={!!busy} onClick={promote} className="btn-secondary !h-8 !text-xs disabled:opacity-50">{busy === "promote" ? "升格中…" : "⬆️ 从频道升格"}</button>
          <button type="button" disabled={!!busy} onClick={redo} className="btn-secondary !h-8 !text-xs disabled:opacity-50">{busy === "redo" ? "补导读中…" : "📝 补导读"}</button>
          <button type="button" className="text-xs text-paper-ink3" onClick={() => { localStorage.removeItem(KEY); setKey(""); }}>退出</button>
        </div>
        <div className="overflow-x-auto mb-4">
          <table className="text-xs w-full card">
            <thead><tr className="text-paper-ink3"><th className="text-left p-2">频道</th><th>官方</th><th>待审</th><th>低分</th><th>失败</th><th>照片</th><th>驳回</th><th></th></tr></thead>
            <tbody>
              {d?.channels.map((c) => (
                <tr key={c.key} className="border-t border-paper-line/60 text-center">
                  <td className="text-left p-2">{c.name} <span className="text-paper-ink3">{c.key}</span></td>
                  <td>{stat(c.key, "official")}</td><td>{stat(c.key, "review")}</td><td>{stat(c.key, "low")}</td><td>{stat(c.key, "error")}</td><td>{stat(c.key, "shown")}</td><td>{stat(c.key, "rejected")}</td>
                  <td className="p-1"><button type="button" disabled={!!busy} onClick={() => refresh(c.key)} className="btn-secondary !h-7 !text-xs disabled:opacity-50">{busy === "r:" + c.key ? "…" : "刷新"}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {msg && <div className="card p-3 text-xs text-paper-ink2 mb-3 break-all">{msg}</div>}
        {diags.length > 0 && (
          <div className="card p-3 mb-3 overflow-x-auto">
            <table className="text-[11px] w-full">
              <thead><tr className="text-paper-ink3 text-left"><th className="p-1">文章</th><th>RSS 字数</th><th>读原文</th><th>给 AI 的正文</th><th>AI① 返回</th><th>AI② 返回</th><th>导读</th><th>问题</th></tr></thead>
              <tbody>
                {diags.map((d, i) => (
                  <tr key={i} className="border-t border-paper-line/60 align-top">
                    <td className="p-1 max-w-[220px]">{d.title}{d.from ? <span className="text-paper-ink3"> · 来自频道 {d.from}</span> : null}</td>
                    <td>{d.rss ?? "-"}</td><td className="max-w-[160px]">{d.fetch ?? "-"}</td><td>{d.body ?? "-"}</td>
                    <td>{d.ai1 ?? "-"}</td><td>{d.ai2 ?? "-"}</td>
                    <td className={d.digest >= 300 ? "text-paper-accent font-bold" : "text-amber-700"}>{d.digest ?? 0}</td>
                    <td className="text-amber-700 max-w-[200px]">{d.fail || ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex flex-wrap gap-1.5 mb-3">
          <button type="button" onClick={() => setTab("review")} className={`chip ${tab === "review" ? "chip-on" : ""}`}>待审（0.5–0.7）{d?.review.length ?? ""}</button>
          <button type="button" onClick={() => setTab("auto")} className={`chip ${tab === "auto" ? "chip-on" : ""}`}>最近自动入库 {d?.auto.length ?? ""}</button>
          <span className="w-4" />
          <button type="button" onClick={() => setCh("")} className={`chip ${!ch ? "chip-on" : ""}`}>全部</button>
          {d?.channels.map((c) => <button key={c.key} type="button" onClick={() => setCh(c.key)} className={`chip ${ch === c.key ? "chip-on" : ""}`}>{c.name}</button>)}
        </div>
        {!list.length && <p className="text-sm text-paper-ink3 text-center py-10">没有内容</p>}
        <div className="grid md:grid-cols-2 gap-3">
          {list.map((x) => (
            <div key={x.id} className="card p-3 flex gap-3">
              {x.image && <SafeImg src={x.image} className="w-20 h-20 rounded-lg object-cover shrink-0" />}
              <div className="flex-1 min-w-0 text-sm">
                <div className="text-[11px] text-paper-ink3">{x.channel} · {x.category} · {x.source}</div>
                <a href={x.link} target="_blank" rel="noreferrer" className="font-medium text-paper-ink hover:underline">{x.title}</a>
                {x.title_orig !== x.title && <div className="text-[11px] text-paper-ink3 truncate">{x.title_orig}</div>}
                <div className="text-xs text-paper-ink2 mt-1">{x.one_line}</div>
                {x.digest ? <div className="text-xs text-paper-ink2 mt-1 line-clamp-4 whitespace-pre-wrap">{x.digest}</div> : <div className="text-[11px] text-amber-700 mt-1">没有导读</div>}
                {x.points.length > 0 && <ul className="text-xs text-paper-ink2 list-disc pl-4 mt-1">{x.points.map((p, i) => <li key={i}>{p}</li>)}</ul>}
                <div className="flex gap-2 mt-2">
                  {tab === "review" && <button type="button" disabled={busy === x.id} onClick={() => act(x.id, "approve")} className="btn-primary !h-7 !text-xs">✓ 进官方库</button>}
                  <button type="button" disabled={busy === x.id} onClick={() => act(x.id, "reject")} className="btn-danger !h-7 !text-xs">{tab === "review" ? "✕ 不要" : "✕ 撤下"}</button>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
