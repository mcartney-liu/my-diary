import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  listChannels, channelFeed, channelItem, channelCollect, channelOfficial, channelMine, channelAsk, inspirationToday,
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

// ② 栏目页（杂志的一个栏目）：栏目大标题 → 栏目切换 → 本期精选 → 编号列表（每条一句导语）→ 官方库入口
export function ChannelFeed() {
  const { ch = "" } = useParams();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const key = "channels:feed:" + ch;
  const [data, setData] = useState<Awaited<ReturnType<typeof channelFeed>> | null>(() => peek(key) ?? null);
  const [all, setAll] = useState<ChannelCard[]>(() => peek<{ channels: ChannelCard[] }>("channels:list")?.channels ?? []);
  const [err, setErr] = useState(false);
  const load = (force = false) => cachedGet(key, () => channelFeed(ch), { ttl: 5 * 60_000, force }).then(setData).catch(() => setErr(true));
  useEffect(() => { setData(peek<Awaited<ReturnType<typeof channelFeed>>>(key) ?? null); setErr(false); void load(); }, [ch]);
  useEffect(() => { cachedGet("channels:list", listChannels, { ttl: 5 * 60_000 }).then((r) => setAll(r.channels)).catch(() => {}); }, []);
  const items = data?.items ?? [];
  // 精选：有导读、有图的排前面；只有一句话的条目放后面
  const rich = (x: ChannelItem) => (x.digest ? 2 : 0) + (x.image ? 1 : 0);
  const sorted = [...items].sort((a, b) => rich(b) - rich(a) || b.ts - a.ts);
  const hero = sorted.find((x) => x.image && x.digest) ?? sorted.find((x) => x.image) ?? sorted[0];
  const rest = sorted.filter((x) => x !== hero);
  const c = data?.channel;
  const openId = sp.get("item");
  const off = all.find((x) => x.key === ch);
  return (
    <Shell title="" back={() => nav(-1)}>
      <div className="mag">
        <div className="pt-1">
          <div className="text-[11px] tracking-[0.2em] text-paper-ink3">栏目</div>
          <h1 className="mag-serif text-[28px] font-black text-paper-ink leading-tight mt-0.5">{c ? c.name : "　"}</h1>
          {c && <p className="text-[13px] text-paper-ink2 mt-1">{c.desc}</p>}
        </div>
        <div className="mt-3 flex gap-4 overflow-x-auto no-scrollbar border-b border-paper-line text-[13px]">
          {all.map((x) => (
            <button key={x.key} type="button" onClick={() => nav("/channels/" + x.key, { replace: true })}
              className={`shrink-0 pb-2 -mb-px ${x.key === ch ? "text-paper-ink font-bold border-b-2 border-paper-ink" : "text-paper-ink3"}`}>{x.name}</button>
          ))}
        </div>
        {!data && !err && <div className="space-y-3 mt-4"><div className="skeleton h-48 rounded-2xl" /><div className="skeleton h-16 rounded-xl" /><div className="skeleton h-16 rounded-xl" /></div>}
        {err && <div className="card p-6 text-center text-sm text-paper-ink2 mt-4">暂时没加载出来 <button className="text-paper-accent ml-2" onClick={() => { setErr(false); void load(true); }}>重试</button></div>}
        {data && !items.length && (
          <div className="py-12 text-center"><Xiaomai mood="thinking" size={56} className="mx-auto" /><p className="text-sm text-paper-ink2 mt-2">小麦正在为这个栏目挑文章，过一会儿再来看看</p></div>
        )}
        {hero && (
          <button type="button" onClick={() => setSp({ item: hero.id })} className="block w-full text-left mt-4">
            <span className={`block h-48 md:h-64 rounded-2xl overflow-hidden bg-gradient-to-br ${gradOf(hero.id)}`}>{hero.image && <SafeImg src={hero.image} className="w-full h-full object-cover" />}</span>
            <span className="block mag-serif text-[20px] md:text-[24px] font-black leading-snug text-paper-ink mt-3">{hero.title}</span>
            {(hero.one_line) && <span className="block text-[13px] text-paper-ink2 leading-relaxed mt-1">{hero.one_line}</span>}
            <span className="block text-[11px] text-paper-ink3 mt-1.5">{metaLine(hero)}</span>
          </button>
        )}
        <ol className="mt-2">
          {rest.map((x, i) => (
            <li key={x.id} className="border-t border-paper-line">
              <button type="button" onClick={() => setSp({ item: x.id })} className="w-full flex gap-3 py-3.5 text-left">
                <span className="mag-serif text-[22px] font-black text-paper-line w-6 shrink-0 leading-none pt-0.5">{i + 2}</span>
                <span className="flex-1 min-w-0">
                  <span className="block mag-serif text-[15.5px] font-bold leading-snug text-paper-ink">{x.title}</span>
                  {x.one_line && <span className="block text-xs text-paper-ink2 mt-1 leading-relaxed line-clamp-2">{x.one_line}</span>}
                  <span className="block text-[11px] text-paper-ink3 mt-1">{metaLine(x)}</span>
                </span>
                {x.image && <span className={`shrink-0 w-16 h-16 rounded-xl overflow-hidden bg-gradient-to-br ${gradOf(x.id)}`}><SafeImg src={x.image} className="w-full h-full object-cover" /></span>}
              </button>
            </li>
          ))}
        </ol>
        <button type="button" onClick={() => nav(`/channels/${ch}/official`)} className={`w-full mt-4 mb-6 flex items-center gap-3 rounded-2xl p-4 text-left ${OFF}`}>
          <span className="flex-1 min-w-0 text-[12.5px] leading-relaxed">
            <b className="block text-sm">官方《{c?.name || ""}》</b>
            小麦整理好的 {off?.official ?? 0} 篇{c ? ` · ${c.categories.length} 个分类` : ""} · 可以只问这个库
          </span>
          <span className="text-lg">›</span>
        </button>
        {off && off.mine > 0 && <button type="button" onClick={() => nav(`/channels/${ch}/mine`)} className="w-full -mt-3 mb-6 text-xs text-paper-accent">我收下的 {off.mine} 篇 ›</button>}
      </div>
      {openId && <ItemSheet id={openId} onClose={() => setSp({})} onChanged={() => { invalidate(key); invalidate("channels:list"); void load(true); }} />}
    </Shell>
  );
}

function metaLine(x: ChannelItem) {
  if (x.kind === "photo") return [x.image_credit ? `📷 ${x.image_credit} · Unsplash` : "Unsplash", ago(x.ts)].join(" · ");
  return [x.source, x.digest ? `读 ${x.read_mins} 分钟` : "", x.collected ? "已收下" : ago(x.ts)].filter(Boolean).join(" · ");
}

function writeAbout(nav: (p: string) => void, it: ChannelItem) {
  const lines = [`今天读到一篇：${it.title}`];
  if (it.one_line) lines.push(it.one_line);
  if (it.link) lines.push(`（原文：${it.link}）`);
  lines.push("", "我的看法：");
  openEditorWith(nav, { title: `📖 ${it.title.length > 18 ? it.title.slice(0, 18) + "…" : it.title}`, body: lines.join("\n"), tags: ["灵感", it.category].filter(Boolean) });
}

// ③ 文章页（杂志排版）：大封面 → 栏目·时长 → 衬线大标题 → 原题 / 来源 / 收录位置一行小字
//   → 小麦导读（正文主体，首段大号）→ 引语 → 小麦划的重点 → 和你有关 → 底部「写写看法 / 收进」
export function ItemSheet({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const nav = useNavigate();
  const [d, setD] = useState<Awaited<ReturnType<typeof channelItem>> | null>(null);
  const [step, setStep] = useState(0);            // 0 未开始 · 1~3 整理中 · 4 完成
  const [done, setDone] = useState<Awaited<ReturnType<typeof channelCollect>> | null>(null);
  useEffect(() => { channelItem(id).then(setD).catch(() => toast("这篇暂时打不开", "error")); }, [id]);
  const it = d?.item;
  const collected = !!it?.collected || !!done;
  const paras = (it?.digest || "").split(/\n+/).map((t) => t.trim()).filter(Boolean);
  // 引语：从重点里挑最短的一条（不编造）
  const pull = it && it.points.length >= 2 ? [...it.points].sort((a, b) => a.length - b.length)[0] : "";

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
      <div className="mag relative w-full md:max-w-2xl max-h-[94vh] overflow-y-auto bg-paper-card rounded-t-3xl md:rounded-3xl shadow-2xl" onClick={(e) => e.stopPropagation()}>
        {!it ? <div className="p-8"><div className="skeleton h-56 rounded-2xl" /><div className="skeleton h-6 rounded mt-4 w-2/3" /></div> : (
          <div>
            <div className={`relative h-64 md:h-80 bg-gradient-to-br ${gradOf(it.id)}`}>
              {it.image && <SafeImg src={it.image} className="absolute inset-0 w-full h-full object-cover" />}
              <button type="button" onClick={onClose} aria-label="关闭" className="absolute left-3 top-3 w-9 h-9 rounded-full bg-white/85 text-paper-ink text-lg">‹</button>
            </div>
            <div className="relative -mt-6 bg-paper-card rounded-t-3xl px-5 md:px-8 pt-5">
              {it.kind === "photo" && it.image_credit && (
                <div className="text-[11px] text-paper-ink3 mb-2">📷 <a href={it.image_credit_url} target="_blank" rel="noreferrer" className="underline">{it.image_credit}</a> on <a href={it.link} target="_blank" rel="noreferrer" className="underline">Unsplash</a></div>
              )}
              <div className="text-[11px] font-bold tracking-wide text-paper-accent">{it.channel_name}{it.digest ? <span className="font-normal text-paper-ink3"> · 读 {it.read_mins} 分钟</span> : null}</div>
              <h2 className="mag-serif text-[25px] md:text-[30px] font-black leading-snug text-paper-ink mt-1.5">{it.title}</h2>
              {it.lang === "en" && it.title_orig !== it.title && <p className="text-xs italic text-paper-ink3 mt-1.5">原题：{it.title_orig}</p>}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-paper-ink3 mt-2">
                <span>{it.source}{it.lang === "en" ? " · 英文原文由小麦整理" : ""}</span>
                <a href={it.link} target="_blank" rel="noreferrer" className="text-paper-accent">看原文 ›</a>
                {d?.official && <button type="button" onClick={() => nav(`/channels/${it.channel}/official`)} className={`px-2 py-0.5 rounded-full ${OFF}`}>收在官方《{d.official.name.replace(/^\S+\s/, "")}》· {d.official.category}</button>}
              </div>

              {paras.length > 0 ? (
                <div className="mt-5">
                  <p className="mag-serif mag-drop text-[17px] leading-[1.8] font-medium text-paper-ink">{paras[0]}</p>
                  {paras.slice(1, 2).map((t, i) => <p key={i} className="text-[15px] leading-[1.95] text-paper-ink mt-3.5">{t}</p>)}
                  {pull && <blockquote className="my-5 pl-4 border-l-[3px] border-paper-ink mag-serif text-[18px] leading-relaxed font-bold text-paper-ink">{pull}<span className="block text-[11px] font-normal text-paper-ink3 mt-1.5" style={{ fontFamily: "inherit" }}>—— 小麦划的重点</span></blockquote>}
                  {paras.slice(2).map((t, i) => <p key={i} className="text-[15px] leading-[1.95] text-paper-ink mt-3.5">{t}</p>)}
                </div>
              ) : (
                <>
                  {it.one_line && <p className="mag-serif text-[17px] leading-[1.8] text-paper-ink mt-5">{it.one_line}</p>}
                  {it.kind !== "photo" && <p className="mt-3 text-xs text-paper-ink3">这篇小麦还没写导读，完整内容可以点「看原文」</p>}
                </>
              )}

              {it.points.length > 0 && (
                <div className="mt-6 pt-4 border-t border-paper-line">
                  <div className="text-[11px] font-bold tracking-wide text-paper-ink3">小麦划的重点</div>
                  <ol className="mt-2 list-decimal pl-5 space-y-1.5 text-[14px] leading-relaxed text-paper-ink">{it.points.map((p, i) => <li key={i}>{p}</li>)}</ol>
                </div>
              )}
              {it.why && <p className="mt-4 text-[13px] text-paper-ink2 leading-relaxed">为什么值得读：{it.why}</p>}

              {d && d.related.length > 0 && (
                <div className="mt-5 rounded-2xl bg-amber-50/80 px-4 py-3">
                  <div className="text-xs font-bold text-paper-ink2">🌾 和你有关</div>
                  {d.related.map((r) => (
                    <button key={r.diary_id} type="button" onClick={() => nav(`/editor/${r.diary_id}`)} className="block w-full text-left font-story text-[14px] text-paper-ink mt-1 truncate">
                      {r.date.slice(5).replace("-", "/")}：{r.snippet}
                    </button>
                  ))}
                  <span className="block text-[10.5px] text-paper-ink3 mt-1.5">只有你自己看得到</span>
                </div>
              )}

              {step > 0 && (
                <div className="mt-5 rounded-2xl border border-paper-line bg-paper-surface px-4 py-3">
                  <div className="flex items-center gap-2 font-medium text-sm text-paper-ink"><Xiaomai mood={step === 4 ? "cheer" : "thinking"} size={26} />{step === 4 ? `收好了，放进${done?.kb.title.replace(/^\S+\s/, "我的《")}》` : "小麦正在整理…"}</div>
                  {["从官方库复制导读和重点", `放进我的库 · ${it.category}`, d && d.related.length ? `连上你 ${d.related[0].date.slice(5).replace("-", "/")} 的日记` : "找找和你有关的日记"].map((t, i) => (
                    <div key={i} className={`flex items-center gap-2 text-xs mt-1.5 ${step > i + 1 || step === 4 ? "text-paper-ink" : "text-paper-ink3"}`}>
                      <span className={`w-4 h-4 rounded-full flex items-center justify-center text-[9px] ${step > i + 1 || step === 4 ? "bg-paper-accent text-white" : "border border-paper-line"}`}>{step > i + 1 || step === 4 ? "✓" : i + 1}</span>{t}
                    </div>
                  ))}
                </div>
              )}
              <div className="h-6" />
            </div>
            <div className="sticky bottom-0 px-4 md:px-8 pt-6 pb-3 bg-gradient-to-t from-paper-card via-paper-card to-transparent flex gap-2">
              <button type="button" title="带着这篇去写日记" onClick={() => writeAbout(nav, it)} className="btn-secondary !h-11 !px-4 rounded-full">✍️ 写写看法</button>
              {collected ? (
                <button type="button" onClick={() => nav(`/channels/${it.channel}/mine`)} className="btn-secondary flex-1 !h-11 rounded-full !text-paper-accent">✓ 已收进我的 · 去看看</button>
              ) : it.official_page_id ? (
                <button type="button" disabled={step > 0} onClick={collect} className="btn-primary flex-1 !h-11 rounded-full disabled:opacity-70">收进我的知识库</button>
              ) : (
                <a href={it.link} target="_blank" rel="noreferrer" className="btn-primary flex-1 !h-11 rounded-full flex items-center justify-center">看原文</a>
              )}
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

// ✨ 今天页「今日灵感 · 第 N 期」：小麦每天编的一期小杂志
//   封面主文（导读 ≥250 字、质量 ≥0.7、有大图）+ 今日一图 + 一个小知识 + 每日微语
//   不放频道标签和列表；栏目在「全部栏目」里。新闻在卡片外单独一行，默认不开
const SUBS_KEY = "mydiary.insp.subs";
const NEWS_ON_KEY = "mydiary.insp.news";
type Issue = Awaited<ReturnType<typeof inspirationToday>>;
export function InspirationCard({ lowMood = false }: { lowMood?: boolean }) {
  const nav = useNavigate();
  const [list, setList] = useState<ChannelCard[] | null>(() => peek<{ channels: ChannelCard[] }>("channels:list")?.channels ?? null);
  const [subs, setSubs] = useState<string[] | null>(() => { try { const v = JSON.parse(localStorage.getItem(SUBS_KEY) || "null"); return Array.isArray(v) ? v : null; } catch { return null; } });
  const [newsOn, setNewsOn] = useState(() => { try { return localStorage.getItem(NEWS_ON_KEY) === "1"; } catch { return false; } });
  const subsKey = (subs ?? []).join(",");
  const issueKey = "insp:issue:" + subsKey;
  const [issue, setIssue] = useState<Issue | null>(() => peek<Issue>(issueKey) ?? null);
  const [quote, setQuote] = useState<NewsData | null>(() => readNewsLocal("quote"));
  const [news, setNews] = useState<NewsData | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [newsItem, setNewsItem] = useState<NewsItem | null>(null);
  const [newsList, setNewsList] = useState(false);
  const [plaza, setPlaza] = useState(false);

  useEffect(() => { cachedGet("channels:list", listChannels, { ttl: 5 * 60_000 }).then((r) => setList(r.channels)).catch(() => setList([])); }, []);
  useEffect(() => { fetchNews("quote").then(setQuote).catch(() => {}); }, []);
  useEffect(() => {
    setIssue(peek<Issue>(issueKey) ?? null);
    cachedGet(issueKey, () => inspirationToday(subs ?? []), { ttl: 10 * 60_000 }).then(setIssue).catch(() => setIssue({ no: 0, day: "", degraded: true, cover: null, photo: null, fact: null, why: "" }));
  }, [issueKey]);
  useEffect(() => { if (newsOn && !lowMood) fetchNews("news").then(setNews).catch(() => {}); }, [newsOn, lowMood]);

  const effSubs = subs ?? (list ?? []).map((c) => c.key);
  const saveSubs = (next: string[]) => { setSubs(next); try { localStorage.setItem(SUBS_KEY, JSON.stringify(next)); } catch {} };
  const toggleNews = () => { const v = !newsOn; setNewsOn(v); try { localStorage.setItem(NEWS_ON_KEY, v ? "1" : "0"); } catch {} };
  const quoteText = quote?.items?.[0]?.title || "";
  const cover = issue?.cover, photo = issue?.photo, fact = issue?.fact;
  const refresh = () => { invalidate("insp:issue:"); cachedGet(issueKey, () => inspirationToday(subs ?? []), { force: true }).then(setIssue).catch(() => {}); };

  return (
    <>
    <section className="mag card !p-0 overflow-hidden">
      <div className="flex items-baseline gap-2 px-4 pt-3.5 pb-2.5">
        <span className="mag-serif text-[17px] font-black tracking-wider text-paper-ink">今日灵感</span>
        {!!issue?.no && <span className="text-[11px] text-paper-ink3">第 {issue.no} 期 · 小麦编</span>}
        <span className="flex-1" />
        <button type="button" onClick={() => setPlaza(true)} className="text-xs text-paper-ink3 hover:text-paper-ink">栏目 ⚙</button>
      </div>

      {issue === null ? (
        <div className="px-4 pb-4"><div className="skeleton h-52 rounded-xl" /><div className="skeleton h-6 rounded mt-3 w-3/4" /><div className="skeleton h-4 rounded mt-2" /></div>
      ) : cover ? (
        <button type="button" onClick={() => setOpen(cover.id)} className="block w-full text-left">
          <span className={`block h-52 md:h-64 bg-gradient-to-br ${gradOf(cover.id)}`}><SafeImg src={cover.image} className="w-full h-full object-cover" /></span>
          <span className="block px-4 pt-3.5">
            <span className="block text-[11px] font-bold tracking-wide text-paper-accent">
              {cover.channel_name}<span className="font-normal text-paper-ink3"> · 读 {cover.read_mins} 分钟{cover.lang === "en" ? ` · 译自 ${cover.source}` : ` · ${cover.source}`}</span>
            </span>
            <span className="block mag-serif text-[22px] md:text-[26px] font-black leading-snug text-paper-ink mt-1.5">{cover.title}</span>
            {cover.one_line && <span className="block text-[13.5px] text-paper-ink2 leading-relaxed mt-1.5">{cover.one_line}</span>}
          </span>
        </button>
      ) : (
        <div className="px-4 pb-3 text-center">
          <Xiaomai mood="thinking" size={48} className="mx-auto" />
          <p className="text-sm text-paper-ink2 mt-1.5">小麦正在编今天这一期，过一会儿再来</p>
          <button type="button" onClick={() => nav("/channels")} className="text-xs text-paper-accent mt-1">先去栏目里看看 ›</button>
        </div>
      )}
      {cover && issue?.why && (
        <div className="mx-4 mt-3 px-3 py-2.5 border-l-[3px] border-paper-accent bg-paper-accent/5 rounded-r-xl text-[12.5px] leading-relaxed text-paper-ink">🌾 {issue.why}</div>
      )}

      {(photo || fact) && (
        <div className="grid grid-cols-2 border-t border-paper-line mt-3.5">
          {photo ? (
            <button type="button" onClick={() => setOpen(photo.id)} className="p-3.5 text-left min-w-0">
              <span className="block text-[11px] font-bold tracking-wide text-paper-ink3">今日一图</span>
              <span className={`block h-24 rounded-xl overflow-hidden mt-2 bg-gradient-to-br ${gradOf(photo.id)}`}><SafeImg src={photo.image} className="w-full h-full object-cover" /></span>
              <span className="block text-xs text-paper-ink2 mt-1.5 leading-snug line-clamp-2">{photo.title}</span>
            </button>
          ) : <span />}
          {fact ? (
            <button type="button" onClick={() => setOpen(fact.id)} className="p-3.5 text-left min-w-0 border-l border-paper-line">
              <span className="block text-[11px] font-bold tracking-wide text-paper-ink3">一个小知识</span>
              <span className="block mag-serif text-[15px] font-bold leading-snug text-paper-ink mt-2 line-clamp-4">{fact.one_line || fact.title}</span>
              <span className="block text-[11px] text-paper-ink3 mt-1.5">{fact.channel_name} · {fact.source}</span>
            </button>
          ) : <span />}
        </div>
      )}

      {quoteText && <div className="border-t border-paper-line px-4 py-3 mag-serif text-[14px] leading-relaxed text-paper-ink2">「{quoteText.replace(/^[「“"]|[」”"]$/g, "")}」</div>}
      <div className="flex items-center px-4 pb-3.5 pt-1 text-xs text-paper-ink3">
        <button type="button" onClick={refresh} className="tap-area hover:text-paper-ink">换一期看看</button>
        <span className="flex-1" />
        <button type="button" onClick={() => nav("/channels")} className="tap-area font-bold text-paper-accent">全部栏目 ›</button>
      </div>
    </section>

    {/* 📰 新闻：不进这一期，卡片外单独一行；默认不开，在「栏目 ⚙」里打开 */}
    {newsOn && !lowMood && (news?.items?.length ?? 0) > 0 && (
      <div className="card !py-0 overflow-hidden">
        <button type="button" onClick={() => setNewsList((v) => !v)} className="w-full flex items-center px-4 py-3 text-[13px] text-paper-ink2">
          <span className="flex-1 text-left">📰 今天世界发生了 {Math.min(3, news!.items.length)} 件事</span><span>{newsList ? "收起" : "›"}</span>
        </button>
        {newsList && (
          <ul className="border-t border-paper-line">
            {news!.items.slice(0, 3).map((n) => (
              <li key={n.id || n.title}><button type="button" onClick={() => { setNewsItem(n); trackNews(n.id, "open"); }} className="w-full text-left px-4 py-2.5 text-[14px] text-paper-ink border-b border-paper-line/60 last:border-0 line-clamp-2">{n.title}</button></li>
            ))}
            <li><button type="button" onClick={() => nav("/news?channel=news")} className="w-full px-4 py-2.5 text-xs text-paper-accent text-left">全部新闻 ›</button></li>
          </ul>
        )}
      </div>
    )}

    {open && <ItemSheet id={open} onClose={() => setOpen(null)} onChanged={() => { invalidate("channels:"); }} />}
    <NewsDetailSheet label="📰 新闻" item={newsItem} open={!!newsItem} onClose={() => setNewsItem(null)}
      onWrite={(n, extra) => {
        setNewsItem(null); trackNews(n.id, "write");
        const lines = [`今天看到一条新闻：${n.full || n.title}`, ...(extra?.points ?? []).map((p) => `· ${p}`)];
        if (n.link) lines.push(`（原文：${n.link}）`);
        lines.push("", extra?.question || "我的看法：");
        openEditorWith(nav, { title: `📰 ${n.title.length > 18 ? n.title.slice(0, 18) + "…" : n.title}`, body: lines.join("\n"), tags: ["看点", n.tag || "社会"] });
      }} />

    <Modal open={plaza} onClose={() => setPlaza(false)} size="sm" title="这一期从哪些栏目里挑" scrollable>
      <div className="px-5 pt-3 pb-5">
        <p className="text-xs text-paper-ink2 mb-3">小麦每天从你选的栏目里挑一篇主文、一张图和一个小知识，至少留一个。</p>
        <ul className="space-y-2">
          {(list ?? []).map((c) => {
            const on = effSubs.includes(c.key);
            return (
              <li key={c.key}>
                <button type="button" onClick={() => {
                  const next = on ? effSubs.filter((x) => x !== c.key) : [...effSubs, c.key];
                  if (!next.length) { toast("至少留一个栏目吧", "error"); return; }
                  saveSubs(next);
                }} className={`w-full flex items-start gap-3 text-left px-3 py-2.5 rounded-2xl border transition ${on ? "border-paper-accent/40 bg-paper-accent/5" : "border-paper-line/70 bg-paper-card hover:bg-paper-surface"}`}>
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
        <button type="button" onClick={toggleNews} className="mt-4 w-full flex items-center gap-3 text-left px-3 py-2.5 rounded-2xl border border-paper-line/70">
          <span className="text-xl">📰</span>
          <span className="flex-1"><span className="block text-sm font-medium text-paper-ink">新闻</span><span className="block text-xs text-paper-ink2">不进这一期，只在卡片下面显示一行</span></span>
          <span className={`w-9 h-5 rounded-full relative transition ${newsOn ? "bg-paper-accent" : "bg-paper-line"}`}><span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition-all ${newsOn ? "left-[18px]" : "left-0.5"}`} /></span>
        </button>
      </div>
    </Modal>
    </>
  );
}
