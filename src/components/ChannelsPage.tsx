import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  listChannels, channelFeed, channelItem, channelCollect, channelOfficial, channelMine, channelAsk,
  type OfficialAskSource,
  type ChannelCard, type ChannelItem, type ChannelDiaryRef, type OfficialPage, type MyChannelPage, type KbHead,
} from "../api";
import { cachedGet, peek, invalidate } from "../dataCache";
import { toast } from "../uiFeedback";
import SafeImg from "./SafeImg";
import Xiaomai from "./Xiaomai";
import BottomDock from "./BottomDock";
import { useIsPc } from "../layoutMode";
import Modal from "./Modal";
import NewsDetailSheet from "./NewsDetailSheet";
import { fetchNews, readNewsLocal, openEditorWith } from "../newsMeta";
import { trackNews, type NewsData, type NewsItem } from "../api";

// 📡 灵感 · 频道（一期）：频道广场 → 频道页 → 文章页（收进我的）→ 官方库 / 我的库
// 颜色：蓝灰 = 官方知识库（共享、只读）；绿色 = 我的知识库（私密、连着日记）
// 路由：/channels  /channels/:ch  /channels/:ch/official  /channels/:ch/mine  文章页用 ?item= 弹层

const OFF = "bg-[#eef2f6] text-[#3d5166]";
const GRADS = ["from-[#c98b5b] via-[#6d4a3a] to-[#2b2321]", "from-[#b9a7c9] to-[#5b4a6e]", "from-[#9aa7b0] to-[#3c4a55]",
  "from-[#c7b48f] to-[#6e5a3c]", "from-[#a9c3a1] to-[#4a6741]", "from-[#8fb0c7] to-[#33506b]"];
const gradOf = (key: string) => GRADS[Math.abs([...key].reduce((n, c) => n + c.charCodeAt(0), 0)) % GRADS.length];

function ago(ts: number) {
  const d = Math.floor((Date.now() - ts) / 86400000);
  return d <= 0 ? "今天" : d === 1 ? "昨天" : d < 30 ? `${d} 天前` : `${Math.floor(d / 30)} 个月前`;
}

function Shell({ title, back, right, children }: { title: string; back?: () => void; right?: ReactNode; children: ReactNode }) {
  const isPc = useIsPc();
  return (
    <div className="min-h-screen bg-paper-bg pb-32">
      <header className="sticky top-0 z-20 bg-paper-bg/90 backdrop-blur-md header-safe">
        <div className={`mx-auto px-4 h-14 flex items-center gap-2 ${isPc ? "max-w-4xl" : "max-w-2xl"}`}>
          {back && <button type="button" onClick={back} className="btn-ghost w-9 h-9 -ml-2 text-lg" aria-label="返回">‹</button>}
          <h1 className="flex-1 min-w-0 truncate text-base font-semibold text-paper-ink">{title}</h1>
          {right}
        </div>
      </header>
      <main className={`mx-auto px-4 ${isPc ? "max-w-4xl" : "max-w-2xl"}`}>{children}</main>
      <BottomDock active="home" />
    </div>
  );
}

// ① 频道广场
export function ChannelsHome() {
  const nav = useNavigate();
  const [list, setList] = useState<ChannelCard[] | null>(() => peek<{ channels: ChannelCard[] }>("channels:list")?.channels ?? null);
  useEffect(() => { cachedGet("channels:list", listChannels, { ttl: 5 * 60_000 }).then((r) => setList(r.channels)).catch(() => setList([])); }, []);
  return (
    <Shell title="今日灵感 · 频道" back={() => nav("/")}>
      <p className="text-sm text-paper-ink2 mt-1 mb-4">好内容收下来，会变成你的知识库。蓝灰是大家共享的官方库，绿色是你自己的。</p>
      {list === null ? (
        <div className="grid grid-cols-2 gap-3">{[0, 1, 2, 3].map((k) => <div key={k} className="skeleton h-32 rounded-2xl" />)}</div>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          {list.map((c, i) => (
            <button key={c.key} type="button" onClick={() => nav("/channels/" + c.key)}
              className={`relative overflow-hidden rounded-2xl text-left text-white p-3 flex flex-col justify-end active:scale-[0.99] transition ${i === 0 ? "col-span-2 h-40" : "h-32"} bg-gradient-to-br ${gradOf(c.key)}`}>
              {c.cover && <SafeImg src={c.cover} className="absolute inset-0 w-full h-full object-cover" />}
              <span className="absolute inset-0 bg-gradient-to-b from-transparent via-black/10 to-black/60" />
              <span className="absolute top-2 left-2 right-2 flex flex-wrap gap-1 z-10">
                <span className={`text-[10px] px-2 py-0.5 rounded-full ${OFF}`}>官方 · {c.official}</span>
                {c.mine > 0 && <span className="text-[10px] px-2 py-0.5 rounded-full bg-paper-accent text-white">我的 · {c.mine}</span>}
              </span>
              <span className="relative z-10 font-semibold">{c.icon} {c.name}</span>
              <span className="relative z-10 text-[11px] opacity-90">{c.desc}</span>
            </button>
          ))}
        </div>
      )}
    </Shell>
  );
}

// ② 频道页
export function ChannelFeed() {
  const { ch = "" } = useParams();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const key = "channels:feed:" + ch;
  const [data, setData] = useState<Awaited<ReturnType<typeof channelFeed>> | null>(() => peek(key) ?? null);
  const [err, setErr] = useState(false);
  const load = (force = false) => cachedGet(key, () => channelFeed(ch), { ttl: 5 * 60_000, force }).then(setData).catch(() => setErr(true));
  useEffect(() => { void load(); }, [ch]);
  const items = data?.items ?? [];
  const hero = items.find((x) => x.image) ?? items[0];
  const rest = items.filter((x) => x !== hero);
  const openId = sp.get("item");
  return (
    <Shell title={data ? `${data.channel.icon} ${data.channel.name}` : "频道"} back={() => nav("/channels")}
      right={<button type="button" onClick={() => nav(`/channels/${ch}/official`)} className={`shrink-0 text-xs px-2.5 py-1 rounded-full ${OFF}`}>官方库 ›</button>}>
      {!data && !err && <div className="space-y-3 mt-2"><div className="skeleton h-48 rounded-3xl" /><div className="skeleton h-16 rounded-2xl" /><div className="skeleton h-16 rounded-2xl" /></div>}
      {err && <div className="card p-6 text-center text-sm text-paper-ink2 mt-4">暂时没加载出来 <button className="text-paper-accent ml-2" onClick={() => { setErr(false); void load(true); }}>重试</button></div>}
      {data && !items.length && (
        <div className="card p-6 text-center mt-4"><Xiaomai mood="thinking" size={56} className="mx-auto" /><p className="text-sm text-paper-ink2 mt-2">小麦正在为这个频道挑内容，过一会儿再来看看～</p></div>
      )}
      {hero && (
        <button type="button" onClick={() => setSp({ item: hero.id })} className={`relative w-full h-52 rounded-3xl overflow-hidden text-left text-white p-4 flex flex-col justify-end mt-1 mb-3 bg-gradient-to-br ${gradOf(hero.id)}`}>
          {hero.image && <SafeImg src={hero.image} className="absolute inset-0 w-full h-full object-cover" />}
          <span className="absolute inset-0 bg-gradient-to-b from-transparent via-black/10 to-black/65" />
          <span className="absolute top-3 left-3 z-10 text-[11px] px-2.5 py-0.5 rounded-full bg-white/90 text-paper-ink">今日精选</span>
          <span className="relative z-10 text-[11px] opacity-90">{hero.category}{hero.lang === "en" ? " · 英文原文" : ""}</span>
          <span className="relative z-10 text-lg font-semibold leading-snug mt-1">{hero.title}</span>
          {hero.kind === "photo" && hero.image_credit && <span className="relative z-10 text-[10px] opacity-80 mt-1">📷 {hero.image_credit} on Unsplash</span>}
        </button>
      )}
      <ul className="divide-y divide-paper-line/60">
        {rest.map((x) => (
          <li key={x.id}>
            <button type="button" onClick={() => setSp({ item: x.id })} className="w-full flex gap-3 py-3 text-left">
              <span className={`shrink-0 w-[72px] h-[72px] rounded-xl overflow-hidden bg-gradient-to-br ${gradOf(x.id)}`}>{x.image && <SafeImg src={x.image} className="w-full h-full object-cover" />}</span>
              <span className="flex-1 min-w-0">
                <span className="block text-[15px] font-medium text-paper-ink leading-snug line-clamp-2">
                  {x.title}{x.collected && <span className="ml-1 align-middle text-[10px] px-1.5 py-0.5 rounded-full bg-paper-accent/15 text-paper-accent">已收下</span>}
                </span>
                <span className="block text-xs text-paper-ink3 mt-1 truncate">
                  {[x.category, x.kind === "photo" && x.image_credit ? `📷 ${x.image_credit} on Unsplash` : x.source, ago(x.ts)].filter(Boolean).join(" · ")}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {openId && <ItemSheet id={openId} onClose={() => setSp({})} onChanged={() => { invalidate(key); invalidate("channels:list"); void load(true); }} />}
    </Shell>
  );
}

function writeAbout(nav: (p: string) => void, it: ChannelItem) {
  const lines = [`今天读到一篇：${it.title}`];
  if (it.one_line) lines.push(it.one_line);
  if (it.link) lines.push(`（原文：${it.link}）`);
  lines.push("", "我的看法：");
  openEditorWith(nav, { title: `📖 ${it.title.length > 18 ? it.title.slice(0, 18) + "…" : it.title}`, body: lines.join("\n"), tags: ["灵感", it.category].filter(Boolean) });
}

// ③ 文章页（底部弹层）：已收录在官方库 / 小麦划重点 / 和你有关 / 收进我的
export function ItemSheet({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const nav = useNavigate();
  const [d, setD] = useState<Awaited<ReturnType<typeof channelItem>> | null>(null);
  const [step, setStep] = useState(0);            // 0 未开始 · 1~3 整理中 · 4 完成
  const [done, setDone] = useState<Awaited<ReturnType<typeof channelCollect>> | null>(null);
  useEffect(() => { channelItem(id).then(setD).catch(() => toast("这篇暂时打不开", "error")); }, [id]);
  const it = d?.item;
  const collected = !!it?.collected || !!done;

  async function collect() {
    if (!it || collected) return;
    setStep(1);
    const t1 = window.setTimeout(() => setStep(2), 450);
    const t2 = window.setTimeout(() => setStep(3), 900);
    try {
      const r = await channelCollect({ item_id: it.id });
      await new Promise((res) => setTimeout(res, 1100));
      setDone(r); setStep(4); onChanged();
      if (r.already) toast("之前已经收下过啦", "ok");
    } catch (e: any) {
      window.clearTimeout(t1); window.clearTimeout(t2); setStep(0);
      toast(String(e?.message || "").includes("409") ? "这篇还没收录进官方库，暂时不能收进" : "没收进去，稍后再试", "error");
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div className="relative w-full md:max-w-2xl max-h-[90vh] overflow-y-auto bg-paper-card rounded-t-3xl md:rounded-3xl shadow-2xl" onClick={(e) => e.stopPropagation()}>
        {!it ? <div className="p-8"><div className="skeleton h-40 rounded-2xl" /></div> : (
          <div>
            {it.image ? <SafeImg src={it.image} className="w-full h-56 object-cover" /> : <div className={`w-full h-28 bg-gradient-to-br ${gradOf(it.id)}`} />}
            {it.kind === "photo" && it.image_credit && (
              <div className="px-5 pt-2 text-[11px] text-paper-ink3">📷 <a href={it.image_credit_url} target="_blank" rel="noreferrer" className="underline">{it.image_credit}</a> on <a href={it.link} target="_blank" rel="noreferrer" className="underline">Unsplash</a></div>
            )}
            <div className="px-5 pt-4">
              <h2 className="text-xl font-bold text-paper-ink leading-snug">{it.title}</h2>
              {it.lang === "en" && it.title_orig !== it.title && <p className="text-xs text-paper-ink3 mt-1">原题：{it.title_orig}</p>}
              <p className="text-xs text-paper-ink3 mt-1">来源：{it.source}{it.lang === "en" ? "（英文）" : ""} · <a href={it.link} target="_blank" rel="noreferrer" className="text-paper-accent">看原文 ›</a></p>
              {d?.official && (
                <button type="button" onClick={() => nav(`/channels/${it.channel}/official`)} className={`mt-3 w-full flex items-center gap-2 rounded-xl px-3 py-2 text-xs ${OFF}`}>
                  📚 已收录在 <b>官方《{d.official.name.replace(/^\S+\s/, "")}》· {d.official.category}</b><span className="ml-auto">›</span>
                </button>
              )}
              {it.one_line && <p className="mt-4 text-[15px] text-paper-ink">{it.one_line}</p>}
              {it.digest && (<>
                <div className="section-label mt-4 mb-2">小麦导读{it.lang === "en" ? " · 从英文原文整理" : ""}</div>
                <div className="space-y-2.5 text-[15px] leading-7 text-paper-ink">{it.digest.split(/\n+/).filter(Boolean).map((t, i) => <p key={i}>{t}</p>)}</div>
              </>)}
              {!it.digest && it.kind !== "photo" && <p className="mt-3 text-xs text-paper-ink3">小麦还在细读这篇，先看要点，完整内容点「看原文」</p>}
              {it.points.length > 0 && (<>
                <div className="section-label mt-4 mb-2">小麦划的重点</div>
                <ul className="rounded-2xl bg-paper-surface border border-paper-line/60 px-4 py-3 space-y-1.5 text-sm text-paper-ink list-disc pl-8">{it.points.map((p, i) => <li key={i}>{p}</li>)}</ul>
              </>)}
              {it.why && <p className="mt-3 text-sm text-paper-ink2">💡 为什么值得读：{it.why}</p>}
              {d && d.related.length > 0 && (
                <div className="mt-4 flex gap-2 items-start rounded-2xl bg-amber-50/80 border border-amber-100 px-3 py-2.5">
                  <Xiaomai mood="happy" size={30} />
                  <div className="text-sm min-w-0">
                    <b className="text-paper-ink">和你有关</b>
                    {d.related.map((r) => (
                      <button key={r.diary_id} type="button" onClick={() => nav(`/editor/${r.diary_id}`)} className="block text-left font-story text-paper-ink2 mt-0.5 truncate max-w-full">
                        {r.date.slice(5).replace("-", "/")}：{r.snippet}
                      </button>
                    ))}
                    <span className="block text-[10px] text-paper-ink3 mt-1">只有你自己看得到，不会出现在官方库里</span>
                  </div>
                </div>
              )}
              {step > 0 && (
                <div className="mt-4 rounded-2xl border border-paper-line bg-paper-surface px-4 py-3">
                  <div className="flex items-center gap-2 font-medium text-sm text-paper-ink"><Xiaomai mood={step === 4 ? "cheer" : "thinking"} size={26} />{step === 4 ? `收好了，放进${done?.kb.title.replace(/^\S+\s/, "我的《")}》✨` : "小麦正在整理…"}</div>
                  {["从官方库复制要点和分类", `放进我的库 · ${it.category}`, d && d.related.length ? `连上你 ${d.related[0].date.slice(5).replace("-", "/")} 的日记` : "找找和你有关的日记"].map((t, i) => (
                    <div key={i} className={`flex items-center gap-2 text-xs mt-1.5 ${step > i + 1 || step === 4 ? "text-paper-ink" : "text-paper-ink3"}`}>
                      <span className={`w-4 h-4 rounded-full flex items-center justify-center text-[9px] ${step > i + 1 || step === 4 ? "bg-paper-accent text-white" : "border border-paper-line"}`}>{step > i + 1 || step === 4 ? "✓" : i + 1}</span>{t}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="sticky bottom-0 left-0 right-0 px-4 pt-6 pb-3 bg-gradient-to-t from-paper-card via-paper-card to-transparent flex gap-2">
              <button type="button" onClick={onClose} className="btn-secondary !h-11 !px-4 rounded-full">关闭</button>
              {collected ? (
                <button type="button" onClick={() => nav(`/channels/${it.channel}/mine`)} className="btn-secondary flex-1 !h-11 rounded-full !text-paper-accent">✓ 已收进我的 · 去看看 ›</button>
              ) : it.official_page_id ? (
                <button type="button" disabled={step > 0} onClick={collect} className="btn-primary flex-1 !h-11 rounded-full disabled:opacity-70">📥 收进我的知识库</button>
              ) : (
                <a href={it.link} target="_blank" rel="noreferrer" className="btn-primary flex-1 !h-11 rounded-full flex items-center justify-center">看原文 ›</a>
              )}
              <button type="button" title="带着这篇去写日记" onClick={() => writeAbout(nav, it)} className="btn-secondary !h-11 !px-4 rounded-full">✍️ 写写看法</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function KbHeader({ kb, official, sub }: { kb: KbHead; official: boolean; sub: string }) {
  return (
    <div className={`rounded-3xl p-4 text-white mt-1 mb-3 ${official ? "bg-gradient-to-br from-[#55708a] to-[#2f4256]" : "bg-gradient-to-br from-[#6b8e5a] to-[#3b5534]"}`}>
      {official && <div className="text-[10px] tracking-widest opacity-80">MYDIARY 官方知识库</div>}
      <div className="text-xl font-bold mt-0.5">{official ? kb.title : kb.title.replace(/^(\S+)\s/, "$1 我的")}</div>
      <div className="text-xs opacity-90">{sub}</div>
      <div className="mt-3 grid grid-cols-3 gap-2 text-center text-[11px]">
        <div className="rounded-xl bg-white/15 py-1.5"><b className="block text-base">{kb.total}</b>条</div>
        <div className="rounded-xl bg-white/15 py-1.5"><b className="block text-base">{official ? kb.categories.length : kb.diaries ?? 0}</b>{official ? "个分类" : "篇日记"}</div>
        <div className="rounded-xl bg-white/15 py-1.5"><b className="block text-base">+{kb.week}</b>本周</div>
      </div>
    </div>
  );
}

// ④ 官方库（只读，可以一条条收进）
export function ChannelOfficial() {
  const { ch = "" } = useParams();
  const nav = useNavigate();
  const [cat, setCat] = useState("");
  const [d, setD] = useState<{ kb: KbHead; pages: OfficialPage[] } | null>(null);
  const [busy, setBusy] = useState("");
  const load = () => channelOfficial(ch, cat || undefined).then(setD).catch(() => toast("官方库暂时没加载出来", "error"));
  useEffect(() => { void load(); }, [ch, cat]);
  async function take(p: OfficialPage) {
    setBusy(p.id);
    try { await channelCollect({ page_id: p.id }); toast("收进我的知识库了 ✨", "ok"); invalidate("channels:"); await load(); }
    catch { toast("没收进去，稍后再试", "error"); } finally { setBusy(""); }
  }
  return (
    <Shell title="官方知识库" back={() => nav(`/channels/${ch}`)}>
      {!d ? <div className="skeleton h-40 rounded-3xl mt-2" /> : (<>
        <KbHeader kb={d.kb} official sub={ch === "psy" ? "从各频道里汇集的情绪、关系、自我成长好文章" : "小麦每天从频道里挑选、整理，大家共享"} />
        <OfficialAsk ch={ch} name={d.kb.title} />
        <div className="flex gap-1.5 flex-wrap mb-3">
          <button type="button" onClick={() => setCat("")} className={`chip ${!cat ? "chip-on" : ""}`}>全部</button>
          {d.kb.categories.map((c) => <button key={c.name} type="button" onClick={() => setCat(c.name)} className={`chip ${cat === c.name ? "chip-on" : ""}`}>{c.name} {c.count}</button>)}
        </div>
        {!d.pages.length && <p className="text-sm text-paper-ink3 text-center py-8">这里还没有内容，小麦整理好会放进来</p>}
        <div className="space-y-2">
          {d.pages.map((p) => (
            <div key={p.id} className="card p-3.5 flex gap-3">
              <div className="flex-1 min-w-0">
                <div className="text-[11px] text-paper-ink3">{ago(p.created_at)} · {p.category}{p.source_name ? " · " + p.source_name : ""}</div>
                <div className="text-sm font-medium text-paper-ink mt-0.5">{p.title}</div>
                {p.summary && <div className="text-xs text-paper-ink2 mt-1 line-clamp-2">{p.summary}</div>}
              </div>
              <button type="button" disabled={p.collected || busy === p.id} onClick={() => take(p)}
                className={`shrink-0 self-start text-xs px-3 py-1 rounded-full ${p.collected ? "bg-paper-accent/15 text-paper-accent" : "bg-paper-ink text-paper-bg"} disabled:opacity-80`}>
                {p.collected ? "已收下" : busy === p.id ? "…" : "收进"}
              </button>
            </div>
          ))}
        </div>
        <p className="text-[11px] text-paper-ink3 text-center mt-4">只存小麦写的中文要点和原文链接 · 不存原文</p>
        <div className="text-center mt-3"><button type="button" onClick={() => nav(`/channels/${ch}/mine`)} className="text-xs text-paper-accent">去看我的知识库 ›</button></div>
      </>)}
    </Shell>
  );
}

// 「只问官方库」：只在这个官方库里找答案，不看你的日记
function OfficialAsk({ ch, name }: { ch: string; name: string }) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ q: string; answer: string; sources: OfficialAskSource[] } | null>(null);
  async function ask() {
    const question = q.trim();
    if (!question || busy) return;
    setBusy(true);
    try { const r = await channelAsk(ch, question); setRes({ q: question, ...r }); setQ(""); }
    catch { toast("小麦这会儿有点忙，稍后再试", "error"); } finally { setBusy(false); }
  }
  return (
    <div className={`rounded-2xl p-3 mb-3 ${OFF}`}>
      <div className="flex gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void ask(); }}
          placeholder={`只问${name.replace(/^\S+\s/, "官方《")}》…（不看你的日记）`}
          className="flex-1 min-w-0 rounded-full bg-white/80 px-3 py-2 text-sm text-paper-ink outline-none" />
        <button type="button" disabled={busy || !q.trim()} onClick={ask} className="shrink-0 rounded-full bg-[#3d5166] text-white text-sm px-4 disabled:opacity-50">{busy ? "…" : "问"}</button>
      </div>
      {res && (
        <div className="mt-3 rounded-xl bg-white/85 p-3 text-sm text-paper-ink">
          <div className="text-xs text-paper-ink3 mb-1">问：{res.q}</div>
          <div className="flex gap-2 items-start"><Xiaomai mood="happy" size={24} /><p className="whitespace-pre-wrap flex-1">{res.answer}</p></div>
          {res.sources.length > 0 && (
            <ol className="mt-2 space-y-1 text-xs text-paper-ink2 list-decimal pl-5">
              {res.sources.map((s) => <li key={s.page_id}>{s.title}{s.source_url && <a href={s.source_url} target="_blank" rel="noreferrer" className="ml-1 text-paper-accent">原文 ›</a>}</li>)}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}

// ⑤ 我的《X》
export function ChannelMine() {
  const { ch = "" } = useParams();
  const nav = useNavigate();
  const [d, setD] = useState<{ kb: KbHead | null; pages: MyChannelPage[]; insight: string } | null>(null);
  const [cat, setCat] = useState("");
  useEffect(() => { channelMine(ch).then(setD).catch(() => toast("暂时没加载出来", "error")); }, [ch]);
  const pages = useMemo(() => (d?.pages ?? []).filter((p) => !cat || p.category === cat), [d, cat]);
  return (
    <Shell title="我的知识库" back={() => nav(`/channels/${ch}`)}>
      {!d ? <div className="skeleton h-40 rounded-3xl mt-2" /> : !d.kb ? (
        <div className="card p-6 text-center mt-4">
          <Xiaomai mood="happy" size={56} className="mx-auto" />
          <p className="text-sm text-paper-ink mt-2">还没有收下这个频道的内容</p>
          <p className="text-xs text-paper-ink3 mt-1">在频道里看到喜欢的，点「收进我的知识库」就会出现在这里，还会连上你的日记</p>
          <button type="button" onClick={() => nav(`/channels/${ch}`)} className="btn-primary !h-9 !text-sm rounded-full mt-3">去频道看看</button>
        </div>
      ) : (<>
        <KbHeader kb={d.kb} official={false} sub="从官方库收下的，加上你自己的日记" />
        {d.insight && <div className="flex gap-2 items-start rounded-2xl bg-amber-50/80 border border-amber-100 px-3 py-2.5 mb-3"><Xiaomai mood="happy" size={28} /><p className="font-story text-[15px] text-paper-ink">{d.insight}</p></div>}
        <div className="flex gap-1.5 flex-wrap mb-3">
          <button type="button" onClick={() => setCat("")} className={`chip ${!cat ? "chip-on" : ""}`}>全部</button>
          {d.kb.categories.filter((c) => c.count).map((c) => <button key={c.name} type="button" onClick={() => setCat(c.name)} className={`chip ${cat === c.name ? "chip-on" : ""}`}>{c.name} {c.count}</button>)}
        </div>
        <div className="space-y-2">
          {pages.map((p) => (
            <div key={p.id} className="card p-3.5">
              <div className="text-[11px] text-paper-ink3 flex items-center gap-1.5">
                {ago(p.created_at)} · {p.category}
                {p.from_official ? <span className={`px-1.5 rounded-full ${OFF}`}>来自官方</span> : <span className="px-1.5 rounded-full bg-paper-accent/15 text-paper-accent">来自你的日记</span>}
              </div>
              <div className="text-sm font-medium text-paper-ink mt-0.5">{p.title}</div>
              {p.summary && <div className="text-xs text-paper-ink2 mt-1">{p.summary}</div>}
              {p.diary_refs.map((r: ChannelDiaryRef) => (
                <button key={r.diary_id} type="button" onClick={() => nav(`/editor/${r.diary_id}`)} className="mt-2 block w-full text-left font-story text-[13px] text-paper-ink bg-amber-50/80 rounded-lg px-2 py-1 truncate">
                  🔗 {r.date.slice(5).replace("-", "/")}：{r.snippet}
                </button>
              ))}
              {p.source_url && <a href={p.source_url} target="_blank" rel="noreferrer" className="inline-block mt-1.5 text-[11px] text-paper-accent">看原文 ›</a>}
            </div>
          ))}
        </div>
      </>)}
    </Shell>
  );
}

// 今天页里的小入口：频道广场
export function ChannelsEntry() {
  const nav = useNavigate();
  const [list, setList] = useState<ChannelCard[] | null>(() => peek<{ channels: ChannelCard[] }>("channels:list")?.channels ?? null);
  useEffect(() => { cachedGet("channels:list", listChannels, { ttl: 5 * 60_000 }).then((r) => setList(r.channels)).catch(() => {}); }, []);
  if (!list?.length) return null;
  return (
    <section className="card px-4 py-3.5">
      <div className="flex items-center gap-2 mb-2.5">
        <span className="section-label flex-1">📚 好内容 · 收进你的知识库</span>
        <button type="button" onClick={() => nav("/channels")} className="text-xs text-paper-accent">全部频道 ›</button>
      </div>
      <div className="flex gap-2 overflow-x-auto no-scrollbar -mx-1 px-1 lg:grid lg:grid-cols-3 lg:overflow-visible">
        {list.map((c) => (
          <button key={c.key} type="button" onClick={() => nav("/channels/" + c.key)}
            className={`relative shrink-0 w-32 lg:w-auto h-24 rounded-2xl overflow-hidden text-left text-white p-2.5 flex flex-col justify-end bg-gradient-to-br ${gradOf(c.key)}`}>
            {c.cover && <SafeImg src={c.cover} className="absolute inset-0 w-full h-full object-cover" />}
            <span className="absolute inset-0 bg-gradient-to-b from-transparent to-black/60" />
            <span className="relative z-10 text-[13px] font-semibold leading-tight">{c.icon} {c.name}</span>
            <span className="relative z-10 text-[10px] opacity-90">{c.official ? `已整理 ${c.official} 篇` : "小麦整理中…"}{c.mine ? ` · 我收了 ${c.mine}` : ""}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

export default ChannelsHome;

// ✨ 今天页唯一的「今日灵感」卡片：顶部每日微语 + 订阅的频道 + 每次 3 条 / 换一批
// 新频道：内容来自 channel_items（小麦导读、可收进）；「新闻」是旧内容池，只有今天的流、不进官方库，默认不订阅
const SUBS_KEY = "mydiary.insp.subs";
const NEWS_KEY = "news";
export function InspirationCard({ lowMood = false }: { lowMood?: boolean }) {
  const nav = useNavigate();
  const [list, setList] = useState<ChannelCard[] | null>(() => peek<{ channels: ChannelCard[] }>("channels:list")?.channels ?? null);
  const [subs, setSubs] = useState<string[] | null>(() => { try { const v = JSON.parse(localStorage.getItem(SUBS_KEY) || "null"); return Array.isArray(v) ? v : null; } catch { return null; } });
  const [cur, setCur] = useState<string>(() => { try { return localStorage.getItem("mydiary.insp.cur") || ""; } catch { return ""; } });
  const [page, setPage] = useState(0);
  const [feed, setFeed] = useState<ChannelItem[] | null>(null);
  const [news, setNews] = useState<NewsData | null>(null);
  const [quote, setQuote] = useState<NewsData | null>(() => readNewsLocal("quote"));
  const [open, setOpen] = useState<string | null>(null);
  const [newsItem, setNewsItem] = useState<NewsItem | null>(null);
  const [plaza, setPlaza] = useState(false);

  useEffect(() => { cachedGet("channels:list", listChannels, { ttl: 5 * 60_000 }).then((r) => setList(r.channels)).catch(() => setList([])); }, []);
  useEffect(() => { fetchNews("quote").then(setQuote).catch(() => {}); }, []);

  const all = useMemo(() => [...(list ?? []).map((c) => ({ key: c.key, name: c.name, icon: c.icon, desc: c.desc })), { key: NEWS_KEY, name: "新闻", icon: "📰", desc: "每天几条和生活有关的新闻（只看今天，不进知识库）" }], [list]);
  const effSubs = subs ?? all.filter((c) => c.key !== NEWS_KEY).map((c) => c.key);
  const shown = all.filter((c) => effSubs.includes(c.key));
  // 心情不好：不看新闻，先看「心理」/「思想与自我」
  const fallback = lowMood ? (shown.find((c) => c.key === "psy" || c.key === "self")?.key ?? shown[0]?.key) : shown[0]?.key;
  const active = shown.some((c) => c.key === cur) && !(lowMood && cur === NEWS_KEY) ? cur : (fallback || "");

  useEffect(() => {
    if (!active) return;
    try { localStorage.setItem("mydiary.insp.cur", active); } catch {}
    setPage(0);
    if (active === NEWS_KEY) {
      setNews(readNewsLocal("news"));
      fetchNews("news").then(setNews).catch(() => {});
      return;
    }
    const key = "channels:feed:" + active;
    setFeed((peek<any>(key)?.items as ChannelItem[]) ?? null);
    cachedGet(key, () => channelFeed(active), { ttl: 5 * 60_000 }).then((r) => setFeed(r.items)).catch(() => setFeed([]));
  }, [active]);

  const saveSubs = (next: string[]) => { setSubs(next); try { localStorage.setItem(SUBS_KEY, JSON.stringify(next)); } catch {} };
  const isNews = active === NEWS_KEY;
  const items: { id: string; title: string; image?: string; meta: string; collected?: boolean; raw: any }[] = isNews
    ? (news?.items ?? []).map((n) => ({ id: n.id || n.title, title: n.title, image: n.image, meta: n.source || "", raw: n }))
    : (feed ?? []).map((x) => ({ id: x.id, title: x.title, image: x.image, meta: [x.category, x.kind === "photo" && x.image_credit ? `📷 ${x.image_credit} · Unsplash` : x.source].filter(Boolean).join(" · "), collected: x.collected, raw: x }));
  const pages = Math.max(1, Math.ceil(items.length / 3));
  const show = items.slice((page % pages) * 3, (page % pages) * 3 + 3);
  const quoteText = quote?.items?.[0]?.title || "";
  const loading = isNews ? news === null : feed === null;

  return (
    <section className="card px-4 py-3.5">
      <div className="flex items-center gap-2">
        <span className="section-label flex-1">✨ 今日灵感</span>
        <button type="button" onClick={() => setPlaza(true)} className="text-xs text-paper-ink3 hover:text-paper-ink">⚙️ 频道</button>
      </div>
      {quoteText && <p className="mt-1.5 text-[13px] text-paper-ink2 font-story leading-relaxed">🌙 {quoteText}</p>}
      {shown.length > 1 && (
        <div className="mt-2.5 flex gap-1.5 overflow-x-auto no-scrollbar">
          {shown.map((c) => (
            <button key={c.key} type="button" onClick={() => setCur(c.key)}
              className={`shrink-0 text-xs px-2.5 py-1 rounded-full border transition ${c.key === active ? "bg-paper-ink text-paper-bg border-paper-ink" : "bg-paper-card text-paper-ink2 border-paper-line/70 hover:text-paper-ink"}`}>
              {c.icon} {c.name}
            </button>
          ))}
        </div>
      )}
      <div className="mt-2">
        {loading ? (
          <div className="space-y-2 py-1">{[0, 1, 2].map((k) => <div key={k} className="skeleton h-14 rounded-xl" />)}</div>
        ) : !items.length ? (
          <p className="text-xs text-paper-ink3 py-4 text-center">小麦正在为这个频道挑内容，过一会儿再来看看～</p>
        ) : (
          <ul className="divide-y divide-paper-line/60">
            {show.map((x) => (
              <li key={x.id}>
                <button type="button" onClick={() => { if (isNews) { setNewsItem(x.raw); trackNews(x.raw.id, "open"); } else setOpen(x.id); }} className="w-full flex gap-3 py-2.5 text-left">
                  <span className="flex-1 min-w-0">
                    <span className="block text-[15px] text-paper-ink leading-snug line-clamp-2">
                      {x.title}{x.collected && <span className="ml-1 align-middle text-[10px] px-1.5 py-0.5 rounded-full bg-paper-accent/15 text-paper-accent">已收下</span>}
                    </span>
                    <span className="block text-xs text-paper-ink3 mt-1 truncate">{x.meta}</span>
                  </span>
                  {x.image && <span className="shrink-0 w-16 h-16 rounded-xl overflow-hidden bg-paper-surface"><SafeImg src={x.image} className="w-full h-full object-cover" /></span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {items.length > 0 && (
        <div className="mt-1 flex items-center gap-3 text-xs text-paper-ink3">
          <span className="flex-1">{items.length > 3 ? `共 ${items.length} 条` : ""}</span>
          {items.length > 3 && <button type="button" onClick={() => setPage((p) => p + 1)} className="tap-area hover:text-paper-ink">🔄 换一批</button>}
          <button type="button" onClick={() => nav(isNews ? "/news?channel=news" : "/channels/" + active)} className="tap-area text-paper-accent">
            {isNews ? "全部新闻 ›" : "频道和官方库 ›"}
          </button>
        </div>
      )}

      {open && <ItemSheet id={open} onClose={() => setOpen(null)} onChanged={() => { invalidate("channels:"); cachedGet("channels:feed:" + active, () => channelFeed(active), { force: true }).then((r) => setFeed(r.items)).catch(() => {}); }} />}
      <NewsDetailSheet label="📰 新闻" item={newsItem} open={!!newsItem} onClose={() => setNewsItem(null)}
        onWrite={(n, extra) => {
          setNewsItem(null); trackNews(n.id, "write");
          const lines = [`今天看到一条新闻：${n.full || n.title}`, ...(extra?.points ?? []).map((p) => `· ${p}`)];
          if (n.link) lines.push(`（原文：${n.link}）`);
          lines.push("", extra?.question || "我的看法：");
          openEditorWith(nav, { title: `📰 ${n.title.length > 18 ? n.title.slice(0, 18) + "…" : n.title}`, body: lines.join("\n"), tags: ["看点", n.tag || "社会"] });
        }} />

      <Modal open={plaza} onClose={() => setPlaza(false)} size="sm" title="选频道" scrollable>
        <div className="px-5 pt-3 pb-5">
          <p className="text-xs text-paper-ink2 mb-3">选你想在「今天」看到的频道，至少留一个。好内容会进官方库，你也能收进自己的知识库。</p>
          <ul className="space-y-2">
            {all.map((c) => {
              const on = effSubs.includes(c.key);
              return (
                <li key={c.key}>
                  <button type="button" onClick={() => {
                    const next = on ? effSubs.filter((x) => x !== c.key) : [...effSubs, c.key];
                    if (!next.length) { toast("至少留一个频道吧", "error"); return; }
                    saveSubs(next);
                  }} className={`w-full flex items-start gap-3 text-left px-3 py-2.5 rounded-2xl border transition ${on ? "border-paper-accent/40 bg-amber-50/50" : "border-paper-line/70 bg-paper-card hover:bg-paper-surface"}`}>
                    <span className="text-xl shrink-0">{c.icon}</span>
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-medium text-paper-ink">{c.name}</span>
                      <span className="block text-xs text-paper-ink2 mt-0.5 leading-relaxed">{c.desc}</span>
                    </span>
                    <span className={`shrink-0 mt-0.5 w-5 h-5 rounded-full border flex items-center justify-center text-[11px] ${on ? "bg-paper-accent border-paper-accent text-white" : "border-paper-line"}`}>{on ? "✓" : ""}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          <button type="button" onClick={() => { setPlaza(false); nav("/channels"); }} className="mt-3 text-xs text-paper-accent">去频道广场看看 ›</button>
        </div>
      </Modal>
    </section>
  );
}
