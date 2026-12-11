import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { listNews, trackNews, channelPromoted, type NewsData, type NewsItem, type NewsChannel } from "../api";
import { CHANNEL_META, ALL_CHANNELS, NEWS_TAG_STYLE, openEditorWith, newsTime, readNewsLocal, fetchNews, prefetchNews, refreshedText } from "../newsMeta";
import { toast } from "../uiFeedback";
import NewsDetailSheet from "./NewsDetailSheet";
import SafeImg from "./SafeImg";
import Modal from "./Modal";
import { ItemSheet } from "./ChannelsPage";

// 📡 频道（原「今日灵感」7 个频道，原样保留）：随手翻、每天更新、原文充实
// 和「专栏」的关系：频道里的好文章会被小麦写导读后升进专栏（详情页标「已进专栏 ›」）
// 默认订阅：除「新闻」外全部（新闻保留，默认不勾，在 ⚙️ 频道里打开）
export default function ChannelStream({ lowMood = false, interests = "", today, yesterday }: { lowMood?: boolean; interests?: string; today: string; yesterday: string }) {
  const nav = useNavigate();
  // 今日看点：默认开（只露 1 条，点「展开」看 3 条）；用户点过「关闭」就记住
  const [newsOn, setNewsOn] = useState(() => { try { return localStorage.getItem("mydiary.today.news") !== "0"; } catch { return true; } });
  const [tick, setTick] = useState(0);
  const [news, setNews] = useState<NewsData | null>(null);
  // 频道：记住上次看的；心情不好时自动切到心理 / 好文（下面 effect）
  const [channel, setChannel] = useState<NewsChannel>(() => {
    try { const c = localStorage.getItem("mydiary.today.channel") as NewsChannel | null; return c && c in CHANNEL_META ? c : "article"; } catch { return "article"; }
  });
  const [channels, setChannels] = useState<NewsChannel[]>(["news"]);
  // 频道广场：用户订阅的频道（没设置过 = 全部订阅；后端没有内容的频道自动不显示）
  const [subscribed, setSubscribed] = useState<NewsChannel[] | null>(() => {
    try { const v = JSON.parse(localStorage.getItem("mydiary.today.channels") || "null"); return Array.isArray(v) ? v : null; } catch { return null; }
  });
  const [showPlaza, setShowPlaza] = useState(false);
  const saveSubscribed = (list: NewsChannel[]) => { setSubscribed(list); try { localStorage.setItem("mydiary.today.channels", JSON.stringify(list)); } catch {} };
  // 今天页显示的频道 = 后端可用 ∩ 用户订阅（当前频道即使没订阅也保留，比如心情不好时自动切到心理）
  const effSubs: NewsChannel[] = subscribed ?? channels.filter((c) => c !== "news");
  const shownChannels = channels.filter((c) => effSubs.includes(c) || c === channel);
  const newsCacheRef = useRef<Record<string, NewsData>>({});
  // 其他频道只预取一次
  const prefetchedRef = useRef(false);
  // 内容池：看哪一天（"" = 今天）；只能翻最近 7 天
  const [newsDay, setNewsDay] = useState("");
  const [newsOpen, setNewsOpen] = useState(false);   // 只在心情不好时用：点一下才显示
  const [newsPage, setNewsPage] = useState(0);        // 「换一批」翻到第几组
  // 「刷新」按钮已去掉：60s 每天一份，刷新基本不会变；用「换一批」看候选池里的其他新闻
  // 详情弹窗 + 写写看法（列表和弹窗共用）
  const [newsDetailItem, setNewsDetailItem] = useState<NewsItem | null>(null);
  const writeAboutNews = (n: NewsItem, extra?: { points: string[]; question: string }) => {
    trackNews(n.id, "write");
    const full = n.full || n.title;
    const lines = [`今天看到一条新闻：${full}`];
    if (extra?.points?.length) lines.push(...extra.points.map((p) => `· ${p}`));
    if (n.link) lines.push(`（原文：${n.link}）`);
    lines.push("", extra?.question ? `${extra.question}` : "我的看法：");
    openEditorWith(nav, {
      title: `📰 ${n.title.length > 18 ? n.title.slice(0, 18) + "…" : n.title}`,
      body: lines.join("\n") + (extra?.question ? "\n" : ""),
      tags: ["看点", n.tag || "社会"],
    });
  };
  // 不感兴趣的分类（点「不感兴趣」后这一类不再出现）
  const [hiddenTags, setHiddenTags] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem("mydiary.news.hidden") || "[]"); } catch { return []; } });
  const hideTag = (tag: string) => setHiddenTags((list) => {
    const next = list.includes(tag) ? list : [...list, tag];
    try { localStorage.setItem("mydiary.news.hidden", JSON.stringify(next)); } catch {}
    return next;
  });
  // 这条频道文章是否已升进专栏（id → 专栏条目 id）
  const [promoted, setPromoted] = useState<Record<string, string>>({});
  const [colItem, setColItem] = useState<string | null>(null);

  useEffect(() => {
    try { localStorage.setItem("mydiary.today.news", newsOn ? "1" : "0"); } catch {}
    try { localStorage.setItem("mydiary.today.channel", channel); } catch {}
    if (!newsOn) return;
    // 秒开：先显示内存里的 / 本地记住的上次内容，再在后台拉新的，回来了悄悄换掉；拉失败就继续显示旧的
    const ck = channel + "|" + newsDay;
    const local = newsCacheRef.current[ck] || (newsDay ? null : readNewsLocal(channel));
    setNews(local);
    let cancelled = false;
    (newsDay ? listNews(false, channel, newsDay) : fetchNews(channel)).then((r) => {
      if (cancelled) return;
      // 接口返回空（比如后台出错），但本地有旧的 → 继续用旧的
      if (!r?.items?.length && local?.items?.length) return;
      newsCacheRef.current[ck] = r;
      setNews(r);
      if (r.channels?.length) {
        setChannels(r.channels);
        // 第一个频道拿到以后，空闲时把订阅的其他频道也预取一遍
        if (!prefetchedRef.current) { prefetchedRef.current = true; prefetchNews(r.channels, channel); }
      }
    }).catch(() => {
      if (cancelled) return;
      // 网络断了 / 限流：有旧的就继续显示旧的，没有才显示空状态
      if (!local) setNews({ enabled: true, items: [] });
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newsOn, channel, newsDay, tick]);

  useEffect(() => {
    const ids = (news?.items || []).map((n) => n.id).filter(Boolean) as string[];
    if (!ids.length) return;
    channelPromoted(ids).then((r) => setPromoted((m) => ({ ...m, ...r.map }))).catch(() => {});
  }, [news]);

  // ===== 今日看点：从候选池里按兴趣 / 心情 / 不感兴趣挑 3 条 =====
  const newsPicks = useMemo<NewsItem[]>(() => {
    let pool = (news?.items || []).filter((n) => !hiddenTags.includes(n.tag || "社会"));
    if (lowMood) pool = pool.filter((n) => n.light !== false && !["财经", "国际", "社会"].includes(n.tag || ""));
    // 一句话频道不按兴趣排序，保持每天的顺序
    if (channel === "quote") return pool;
    const score = (n: NewsItem) => {
      let s = 0;
      if (interests) {
        const t = (n.full || n.title) + (n.tag || "");
        for (const w of interests.split(/[,，、\s]+/).filter((x) => x.length >= 2)) if (t.includes(w)) s += 2;
        if (n.tag && interests.includes(n.tag)) s += 1;
      }
      if (n.light !== false) s += 0.5;
      return s;
    };
    // 稳定排序：同分保持小麦给的推荐顺序
    return pool.map((n, i) => ({ n, i, s: score(n) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.n);
  }, [news, hiddenTags, lowMood, interests, channel]);
  // 心情不好：今天自动切到「心理」（没有就「好文」/「一句话」），只切一次，用户手动切回来就不管了
  const moodSwitchedRef = useRef(false);
  useEffect(() => {
    if (!lowMood || moodSwitchedRef.current || channel !== "news") return;
    const to = (["psy", "article", "quote"] as NewsChannel[]).find((c) => channels.includes(c));
    if (to) { moodSwitchedRef.current = true; setChannel(to); setNewsPage(0); }
  }, [lowMood, channels, channel]);
  // 每次显示 3 条，「换一批」轮着看候选池里的其他新闻
  const newsPages = Math.max(1, Math.ceil(newsPicks.length / 3));
  const shownNews = newsPicks.slice((newsPage % newsPages) * 3, (newsPage % newsPages) * 3 + 3);
  // 新闻是哪天的（60s 一般上午 10 点左右更新，早上看到的可能是昨天的）
  const newsDateLabel = !news?.date ? "" : news.date === today ? "今天" : news.date === yesterday ? "昨天" : news.date.slice(5).replace("-", "/");

  return (
    <>
        {/* 📰 今日看点：默认 3 条，「换一批」看别的；按兴趣 / 心情 / 不感兴趣挑；心情不好时默认收起 */}
        {newsOn && (lowMood && channel === "news" && !newsOpen ? (
          <button type="button" onClick={() => setNewsOpen(true)} className="w-full text-center text-xs text-paper-ink3 hover:text-paper-ink py-1">
            📰 今天先不看新闻也没关系 · 想看点一下
          </button>
        ) : (
          <section className="card px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="section-label shrink-0">📡 频道 · {CHANNEL_META[channel].icon} {CHANNEL_META[channel].name}</span>
              {news?.enabled && channel !== "psy" && (
                <span className="text-[10px] text-paper-ink3 truncate">
                  {/* 不管多旧都先给看：标出刷新时间；今天不够、用前几天补上时说一声 */}
                  {news?.fetched_at && channel !== "quote" ? refreshedText(news.fetched_at) : newsDateLabel ? `${newsDateLabel}更新` : ""}
                  {news?.newToday ? ` · 新增 ${news.newToday} 条` : ""}
                  {(news as any)?.filled ? " · 先看看之前的" : ""}
                </span>
              )}
              <span className="flex-1" />
              <button type="button" onClick={() => setShowPlaza(true)} title="频道广场：选你想看的频道"
                className="shrink-0 text-xs text-paper-ink3 hover:text-paper-ink">⚙️ 频道</button>
              <button type="button" onClick={() => setNewsOn(false)} className="shrink-0 text-xs text-paper-ink3 hover:text-paper-ink">关闭</button>
            </div>
            {/* 频道切换：只显示后端有内容、并且用户订阅了的频道 */}
            {shownChannels.length > 1 && (
              <div className="mt-2 flex gap-1.5 overflow-x-auto no-scrollbar">
                {shownChannels.map((c) => (
                  <button key={c} type="button" onClick={() => { setChannel(c); setNewsPage(0); setNewsDay(""); }}
                    className={`shrink-0 text-[11px] px-2.5 py-1 rounded-full border transition ${c === channel ? "bg-paper-ink text-paper-bg border-paper-ink" : "bg-paper-card text-paper-ink2 border-paper-line/70 hover:text-paper-ink"}`}>
                    {CHANNEL_META[c].icon} {CHANNEL_META[c].name}
                  </button>
                ))}
              </div>
            )}
            {/* 🌙 一句话：今天的壁纸当书签头图（取不到就不显示） */}
            {channel === "quote" && news?.wallpaper ? (
              <div className="mt-2 relative rounded-2xl overflow-hidden h-28 bg-gradient-to-br from-indigo-100 to-amber-50">
                <SafeImg src={news.wallpaper} className="absolute inset-0 w-full h-full object-cover" />
                <div className="absolute inset-0 bg-gradient-to-t from-black/55 via-black/10 to-transparent" />
                {newsPicks[0] && (
                  <p className="absolute left-3 right-3 bottom-2.5 text-white text-[15px] leading-relaxed drop-shadow line-clamp-2">{newsPicks[0].title}</p>
                )}
              </div>
            ) : null}
            {channel === "news" && news?.tip ? <div className="mt-1 text-xs text-paper-ink2 leading-relaxed">💭 {news.tip}</div> : null}
            <div className="mt-2">
            {!news ? (
              <div className="space-y-4 py-1" aria-label="加载中">
                {[0, 1, 2].map((k) => (
                  <div key={k} className="flex gap-3">
                    <div className="flex-1 space-y-2"><div className="skeleton h-4 w-11/12" /><div className="skeleton h-4 w-3/5" /><div className="skeleton h-3 w-1/4" /></div>
                    <div className="skeleton w-16 h-16 rounded-xl" />
                  </div>
                ))}
              </div>
            ) : !news.enabled ? (
              <div className="text-xs text-paper-ink2">{channel === "news" ? "新闻功能还没开放，敬请期待～" : "这个频道还在准备中～"}</div>
            ) : newsPicks.length === 0 ? (
              <div className="text-xs text-paper-ink2">{hiddenTags.length ? "你关心的分类今天没有新内容" : "暂时没有新内容"}</div>
            ) : (
              <ul className="divide-y divide-paper-line/50">
                {shownNews.map((n) => {
                  const tag = NEWS_TAG_STYLE[n.tag || ""] || NEWS_TAG_STYLE["社会"];
                  const full = n.full || n.title;
                  // 🌙 一句话：大字引用 + 出处，点「用这句开始写」当成今天的写作引子
                  if (channel === "quote") return (
                    <li key={n.title} className="py-3 first:pt-1 last:pb-1">
                      <p className="font-story text-[16px] text-paper-ink leading-relaxed border-l-[3px] border-indigo-200 pl-3">{n.title}</p>
                      <div className="mt-1.5 flex items-center gap-3 pl-3.5">
                        <span className="flex-1 min-w-0 text-[11px] text-paper-ink3 truncate">—— {n.source}</span>
                        <button type="button" onClick={() => openEditorWith(nav, { body: `「${n.title}」——${n.source}\n\n读到这句，我想到：`, tags: ["一句话"] })}
                          className="shrink-0 text-[11px] text-paper-accent hover:underline">✍️ 用这句开始写</button>
                      </div>
                    </li>
                  );
                  return (
                    <li key={n.link || n.title} className="py-3 first:pt-1 last:pb-1">
                      <div className="flex items-start gap-2">
                        <span className={`shrink-0 mt-0.5 text-[10px] px-1.5 py-0.5 rounded-full ${tag.cls}`}>{tag.icon} {n.tag || "社会"}</span>
                        {/* 点标题：弹出详情（小麦划重点 / 和你有什么关系 / 看原文） */}
                        <button type="button" onClick={() => { setNewsDetailItem(n); trackNews(n.id, "open"); }} title={full}
                          className="flex-1 min-w-0 text-left line-clamp-2 text-[15px] leading-snug text-paper-ink hover:text-paper-accent py-0.5">
                          {n.isNew && !newsDay ? <span className="mr-1 align-middle text-[9px] px-1 py-px rounded bg-rose-500 text-white">新</span> : null}
                          {n.title}
                          {n.summary ? <span className="ml-1 text-[11px] text-paper-ink3">›</span> : null}
                          {promoted[n.id || ""] ? <span className="ml-1 align-middle text-[10px] px-1.5 py-0.5 rounded-full bg-paper-accent/15 text-paper-accent">已进专栏</span> : null}
                        </button>
                        {/* 缩略图：没有图 / 加载失败就不占位 */}
                        <button type="button" onClick={() => setNewsDetailItem(n)} className="shrink-0 empty:hidden">
                          <SafeImg src={n.image} className="w-16 h-16 rounded-xl object-cover bg-paper-surface" />
                        </button>
                      </div>
                      {/* 列表只留：标签 + 标题 + 图 + 时间（小麦点评、不感兴趣、写写看法都在详情里） */}
                      {(n.ts || n.source) && (
                        <div className="mt-1 pl-0.5 text-xs text-paper-ink3 truncate">
                          {[newsTime(n.ts, channel), n.source].filter(Boolean).join(" · ")}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            </div>
            {news?.enabled && (newsPicks.length > 3 || hiddenTags.length > 0 || channel !== "quote") && (
              <div className="mt-2 pt-2 border-t border-paper-line/50 flex items-center justify-between text-[11px] text-paper-ink3">
                {hiddenTags.length > 0
                  ? <button type="button" onClick={() => { setHiddenTags([]); try { localStorage.removeItem("mydiary.news.hidden"); } catch {} }} className="hover:text-paper-ink truncate">已隐藏：{hiddenTags.join("、")} · 恢复</button>
                  : <span>{newsPicks.length > 3 ? `今天共 ${newsPicks.length} 条` : ""}</span>}
                <span className="flex items-center gap-3 shrink-0">
                  {newsPicks.length > 3 && (
                    <button type="button" onClick={() => setNewsPage((p) => p + 1)} className="tap-area hover:text-paper-ink">🔄 换一批</button>
                  )}
                  {/* 全部看点：单独一页，按天分组连续往下翻（最近 7 天），卡片本身不拉长 */}
                  {channel !== "quote" && channel !== "psy" && (
                    <button type="button" onClick={() => nav(`/news?channel=${channel}`)} className="tap-area text-paper-accent hover:underline">查看全部 ›</button>
                  )}
                </span>
              </div>
            )}
          </section>
        ))}
        {!newsOn && (
          <button type="button" onClick={() => setNewsOn(true)} className="w-full text-center text-xs text-paper-ink3 hover:text-paper-ink py-1">
            ＋ 在这里显示频道
          </button>
        )}
      {/* 频道广场：勾选想在今天页看到的频道（存在本机） */}
      <Modal open={showPlaza} onClose={() => setShowPlaza(false)} size="sm" title="选频道" scrollable>
        <div className="px-5 pt-3 pb-5">
          <p className="text-xs text-paper-ink2 mb-3">频道每天更新，随手翻翻；好文章会被小麦收进专栏。至少留一个。{subscribed ? `已选 ${subscribed.filter((c) => channels.includes(c)).length} 个` : ""}</p>
          <ul className="space-y-2">
            {ALL_CHANNELS.map((c) => {
              const on = effSubs.includes(c);
              const ready = channels.includes(c);
              return (
                <li key={c}>
                  <button type="button" disabled={!ready}
                    onClick={() => {
                      const cur = effSubs;
                      const next = on ? cur.filter((x) => x !== c) : [...cur, c];
                      if (!next.length) { toast("至少留一个频道吧", "error"); return; }
                      saveSubscribed(next);
                      if (on && c === channel) setChannel(next.find((x) => channels.includes(x)) || "news");
                    }}
                    className={`w-full flex items-start gap-3 text-left px-3 py-2.5 rounded-2xl border transition disabled:opacity-50 ${on && ready ? "border-paper-accent/40 bg-amber-50/50" : "border-paper-line/70 bg-paper-card hover:bg-paper-surface"}`}>
                    <span className="text-xl shrink-0">{CHANNEL_META[c].icon}</span>
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-medium text-paper-ink">{CHANNEL_META[c].name}{!ready && <span className="ml-1.5 text-[10px] text-paper-ink3">准备中</span>}</span>
                      <span className="block text-xs text-paper-ink2 mt-0.5 leading-relaxed">{CHANNEL_META[c].desc}</span>
                    </span>
                    <span className={`shrink-0 mt-0.5 w-5 h-5 rounded-full border flex items-center justify-center text-[11px] ${on && ready ? "bg-paper-accent border-paper-accent text-white" : "border-paper-line"}`}>{on && ready ? "✓" : ""}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-[11px] text-paper-ink3">更多频道陆续上线中 🌾</p>
        </div>
      </Modal>

      <NewsDetailSheet
        label={`${CHANNEL_META[channel].icon} ${CHANNEL_META[channel].label}`}
        item={newsDetailItem}
        open={!!newsDetailItem}
        onClose={() => setNewsDetailItem(null)}
        onWrite={(n, extra) => { setNewsDetailItem(null); writeAboutNews(n, extra); }}
        onHide={(n) => { setNewsDetailItem(null); hideTag(n.tag || "社会"); toast(`以后少给你看「${n.tag || "社会"}」类内容`, "ok"); }}
      />

      <NewsDetailSheet
        label={`${CHANNEL_META[channel].icon} ${CHANNEL_META[channel].name}`}
        item={newsDetailItem}
        open={!!newsDetailItem}
        promotedTo={newsDetailItem?.id ? promoted[newsDetailItem.id] : undefined}
        onOpenColumn={(cid) => { setNewsDetailItem(null); setColItem(cid); }}
        onClose={() => setNewsDetailItem(null)}
        onWrite={(n, extra) => { setNewsDetailItem(null); writeAboutNews(n, extra); }}
        onHide={(n) => { setNewsDetailItem(null); hideTag(n.tag || "社会"); toast(`以后少给你看「${n.tag || "社会"}」类内容`, "ok"); }}
      />
      {colItem && <ItemSheet id={colItem} onClose={() => setColItem(null)} onChanged={() => setTick((t) => t + 1)} />}
    </>
  );
}
