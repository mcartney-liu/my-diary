import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { Diary } from "../types";
import { computeStreak, fmtDate, moodById, MOOD_TAGS, PROMPTS, onThisDay } from "../data";
import { templateById } from "../templates";
import { getProfile, listMilestones, listPlans, diaryReply, dailyNote, newsDays, getToken, type Milestone, type Plan } from "../api";
import { fetchLocationAuto, fetchWeather } from "../weather";
import { dayEvents, springFestivalCountdown, weatherTip } from "../today";
import type { WeatherInfo } from "../types";
import { cachedGet, peek } from "../dataCache";
import LifeLinks from "./LifeLinks";
import Xiaomai, { moodFor } from "./Xiaomai";
import { useHint } from "./useOnce";
import BottomDock from "./BottomDock";
import { useIsPc } from "../layoutMode";
import KbGrowthCard from "./KbGrowthCard";
import WeeklyLetterCard from "./WeeklyLetterCard";
import { InspirationCard } from "./ChannelsPage";
import ChannelStream from "./ChannelStream";
import { openEditorWith } from "../newsMeta";
import WriteSheet from "./WriteSheet";
import OnboardingWizard from "./OnboardingWizard";
import FeatureTour, { hasSeenTour, markTourSeen, type TourStep } from "./FeatureTour";

// ☀️ 今天（新首页，信息架构改版阶段 2，见 docs/ia-redesign.md）
// 原则：只放和"今天"有关的东西；没有内容的卡片不显示 —— 新用户看到的只有写入口
interface Props { diaries: Diary[] }

const WEEK = ["日", "一", "二", "三", "四", "五", "六"];

// 小麦的一句话还没生成好（或生成失败）时的本地问候，按时段挑
function localGreeting(hour: number): string {
  if (hour < 5) return "夜深了，今天辛苦啦。想说什么就写几句，写完早点休息 🌙";
  if (hour < 9) return "早上好～新的一天，慢慢来 ☀️";
  if (hour < 12) return "上午好，今天有什么想记下来的吗？";
  if (hour < 14) return "中午了，记得好好吃饭 🍚";
  if (hour < 18) return "下午好，累了就停下来喝口水 🍵";
  if (hour < 22) return "晚上好，今天过得怎么样？";
  return "快到休息的时间了，跟我说说今天吧 🌾";
}

// 今天页顶部氛围：早上暖黄、白天浅蓝、傍晚橙粉、夜里深蓝；下雨 / 下雪加粒子
function skyFor(hour: number, desc?: string) {
  const night = hour >= 19 || hour < 5;
  const grad =
    hour < 5 ? "from-[#1f2a4d] via-[#2c3866] to-[#4b4f80]" :
    hour < 9 ? "from-[#ffe9c7] via-[#ffd9a8] to-[#fbe3c9]" :
    hour < 16 ? "from-[#dcefff] via-[#eef6ff] to-[#fdf6e9]" :
    hour < 19 ? "from-[#ffc9a3] via-[#f7b5a8] to-[#e9c6d9]" :
                "from-[#2b335e] via-[#3c4275] to-[#5a5a8c]";
  const weather = !desc ? "" : /雪/.test(desc) ? "snow" : /雨/.test(desc) ? "rain" : "";
  const deco = night ? "🌙" : /雨/.test(desc || "") ? "🌧️" : /雪/.test(desc || "") ? "❄️" : /云|阴/.test(desc || "") ? "⛅" : "☀️";
  return { grad, night, weather, deco };
}
function Particles({ kind }: { kind: string }) {
  if (!kind) return null;
  const n = kind === "rain" ? 26 : 18;
  return (
    <div className={`sky-particles ${kind === "rain" ? "sky-rain" : "sky-snow"}`} aria-hidden>
      {Array.from({ length: n }, (_, i) => (
        <i key={i} style={{ left: `${(i * 37) % 100}%`, animationDuration: `${kind === "rain" ? 0.8 + (i % 5) * 0.15 : 4 + (i % 6) * 0.8}s`, animationDelay: `${(i % 7) * -0.6}s` }} />
      ))}
    </div>
  );
}

function firstText(d: Diary): string {
  const t = d.blocks.find((b) => (b.kind === "text" || b.kind === "quote") && b.content?.trim())?.content ?? "";
  return t.trim();
}
// 今日看点的分类标签样式

function firstImage(d: Diary): string | null {
  const b = d.blocks.find((x) => x.kind === "image" && x.content);
  return b ? b.content : null;
}
// 日记内容指纹：内容改了才重新问小麦
function fingerprint(d: Diary): string {
  const raw = (d.title || "") + "|" + d.blocks.map((b) => b.content || "").join("|");
  let h = 0;
  for (let i = 0; i < raw.length; i++) h = (h * 31 + raw.charCodeAt(i)) | 0;
  return String(h);
}
function daysBetween(a: string, b: string): number {
  const [y1, m1, d1] = a.split("-").map(Number);
  const [y2, m2, d2] = b.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

// 按日期稳定地选一个（同一天打开看到的一样，第二天换）
function dayHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) >>> 0;
  return h;
}

// 近期的纪念日 / 倒计时（30 天内）
function upcomingMilestones(list: Milestone[], today: string) {
  const out: { id: string; icon: string; title: string; text: string; days: number }[] = [];
  const year = Number(today.slice(0, 4));
  for (const m of list) {
    if (m.type === "countdown" && m.target_date) {
      const d = daysBetween(today, m.target_date);
      if (d >= 0 && d <= 30) out.push({ id: m.id, icon: m.icon || "⏳", title: m.title, text: d === 0 ? "就是今天！" : `还有 ${d} 天`, days: d });
    } else if (m.type === "fixed" && m.target_mm && m.target_dd) {
      const mm = String(m.target_mm).padStart(2, "0"), dd = String(m.target_dd).padStart(2, "0");
      let next = `${year}-${mm}-${dd}`;
      if (daysBetween(today, next) < 0) next = `${year + 1}-${mm}-${dd}`;
      const d = daysBetween(today, next);
      if (d <= 30) out.push({ id: m.id, icon: m.icon || "🎈", title: m.title, text: d === 0 ? "就是今天 🎉" : `还有 ${d} 天`, days: d });
    } else if (m.type === "start" && m.start_date) {
      const d = daysBetween(m.start_date, today);
      if (d > 0 && (d % 100 === 0 || d % 365 === 0)) out.push({ id: m.id, icon: m.icon || "🌱", title: m.title, text: `第 ${d} 天`, days: 0 });
    }
  }
  return out.sort((a, b) => a.days - b.days).slice(0, 3);
}

// ---------- 小麦的回应（每篇今天的日记下面一句）----------
function XiaomaiReply({ diary }: { diary: Diary }) {
  const nav = useNavigate();
  const key = `mydiary.reply.v1.${diary.id}.${fingerprint(diary)}`;
  const [data, setData] = useState<{ reply: string; ref: { diary_id: string; date: string } | null } | null>(() => {
    try { const c = localStorage.getItem(key); return c ? JSON.parse(c) : null; } catch { return null; }
  });
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (data || !getToken() || firstText(diary).length < 4) return;
    let cancelled = false;
    setLoading(true);
    diaryReply(diary.id)
      .then((r) => {
        if (cancelled) return;
        setData(r);
        if (r.reply) { try { localStorage.setItem(key, JSON.stringify(r)); } catch {} }
      })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (loading) return (
    <div className="mt-3 flex items-center gap-2 text-xs text-paper-ink2">
      <Xiaomai mood="thinking" size={28} /> 小麦在读你的日记…
    </div>
  );
  if (!data?.reply) return null;
  return (
    <div className="mt-3 flex items-start gap-2">
      <Xiaomai mood="happy" size={30} className="shrink-0" />
      <div className="font-story flex-1 rounded-2xl rounded-tl-md bg-amber-50 border border-amber-100 px-3 py-2 text-[15px] text-paper-ink leading-relaxed animate-pop-in">
      {data.reply}
      {data.ref && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); nav(`/editor/${data.ref!.diary_id}`); }}
          className="ml-1 text-xs text-paper-accent hover:underline"
        >
          看看 {data.ref.date} 那篇 ›
        </button>
      )}
      </div>
    </div>
  );
}

export default function TodayPage({ diaries }: Props) {
  // 电脑版：左边写和记、右边小麦动态 + 今日灵感
  const isPc = useIsPc();
  // ✍️「写一篇」先选模板（常用 / 我的 / 全部，或者说一句让小麦选）
  const [writeOpen, setWriteOpen] = useState(false);
  const nav = useNavigate();
  const now = new Date();
  const today = fmtDate(now);
  const streak = computeStreak(diaries);

  const [milestones, setMilestones] = useState<Milestone[]>(() => peek<any>("milestones:all")?.milestones ?? []);
  const [plans, setPlans] = useState<Plan[]>(() => peek<any>("plans:all")?.plans ?? []);
  const [profile, setProfile] = useState<any>(() => peek<any>("profile")?.user ?? null);
  const [promptShift, setPromptShift] = useState(0);
  // 天气：按小时缓存在本地，避免每次打开都请求定位 + 天气
  const [weather, setWeather] = useState<(WeatherInfo & { place?: string }) | null>(() => {
    try {
      const c = JSON.parse(localStorage.getItem("mydiary.today.weather") || "null");
      return c && Date.now() - c.at < 3600_000 ? c.w : null;
    } catch { return null; }
  });
  const [note, setNote] = useState<string>("");
  // On This Day 那几天的新闻快照
  const [otdNews, setOtdNews] = useState<Record<string, { items: { title: string; tag?: string }[] }>>({});
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showTour, setShowTour] = useState(false);

  useEffect(() => {
    cachedGet<any>("milestones:all", listMilestones).then((r) => setMilestones(r?.milestones ?? [])).catch(() => {});
    cachedGet<any>("plans:all", listPlans).then((r) => setPlans(r?.plans ?? [])).catch(() => {});
    // 新手引导：原来挂在月历首页，首页换成「今天」后搬到这里
    cachedGet<any>("profile", getProfile, { ttl: 0 }).then((p) => {
      const u = p?.user;
      if (!u) return;
      setProfile(u);
      if (u.onboarding_done === 0) setShowOnboarding(true);
      else if (!hasSeenTour()) setShowTour(true);
    }).catch(() => {});
  }, []);

  // 节气 / 节日 / 春节倒计时（本地计算）
  const events = useMemo(() => dayEvents(today, 7), [today]);
  const sfDays = useMemo(() => springFestivalCountdown(today), [today]);

  useEffect(() => {
    if (weather) return;
    let cancelled = false;
    (async () => {
      try {
        const loc = await fetchLocationAuto();
        const w = await fetchWeather(loc.lat, loc.lon);
        if (cancelled || !w) return;
        const v = { ...w, place: loc.source === "default" ? undefined : loc.name };
        setWeather(v);
        try { localStorage.setItem("mydiary.today.weather", JSON.stringify({ at: Date.now(), w: v })); } catch {}
      } catch {}
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 🌾 小麦的一句话：每天一句，按日期缓存；等天气拿到（或 3 秒没拿到）再请求
  // 过了零点是新的一天要重新生成：生成中 / 失败时先显示本地的一句问候，不让这块空着
  useEffect(() => {
    if (!getToken()) return;
    const key = "mydiary.today.note." + today;
    const cached = (() => { try { return localStorage.getItem(key); } catch { return null; } })();
    if (cached) { setNote(cached); return; }
    setNote(localGreeting(new Date().getHours()));
    let cancelled = false;
    const run = (retry: boolean) => {
      const evNames = [...events.today.map((e) => e.name), ...events.upcoming.slice(0, 2).map((e) => `${e.days}天后${e.name}`)];
      dailyNote({ date: today, weather: weather ? { temp: weather.temp, description: weather.description } : null, events: evNames })
        .then((r) => {
          if (cancelled) return;
          if (!r.note) { if (retry) setTimeout(() => !cancelled && run(false), 5000); return; }
          setNote(r.note);
          try { localStorage.setItem(key, r.note); } catch {}
        })
        .catch(() => { if (retry && !cancelled) setTimeout(() => !cancelled && run(false), 5000); });
    };
    const timer = setTimeout(() => run(true), weather ? 0 : 3000);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [today, !!weather]);

  const tip = weather ? weatherTip(weather.description, weather.temp) : "";

  const todayDiaries = useMemo(
    () => diaries.filter((d) => d.date === today && !(d.capsuleUnlockAt && d.capsuleUnlockAt > Date.now())),
    [diaries, today]
  );
  // 今天解锁的时光胶囊
  const unlockedCapsules = useMemo(() => {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    return diaries.filter((d) => d.capsuleUnlockAt && d.capsuleUnlockAt >= start && d.capsuleUnlockAt <= Date.now());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diaries, today]);
  const todayPlans = useMemo(
    () => plans.filter((p) => p.target_date === today && p.status !== "completed"),
    [plans, today]
  );
  const soon = useMemo(() => upcomingMilestones(milestones, today), [milestones, today]);

  const prompt = PROMPTS[(dayHash(today) + promptShift) % PROMPTS.length];

  // 那年今日：卡片放在「回忆」里，今天页只留一行提醒
  // 只算往年（onThisDay 会把今天自己写的也算进去，之前因此出现「0 年前」）
  const otd = useMemo(
    () => onThisDay(diaries).filter((d) => d.date.slice(0, 4) < today.slice(0, 4)).sort((a, b) => b.date.localeCompare(a.date)),
    [diaries, today],
  );
  const otdYearsAgo = otd.length ? Number(today.slice(0, 4)) - Number(otd[0].date.slice(0, 4)) : 0;
  const otdYearCount = new Set(otd.map((d) => d.date.slice(0, 4))).size;

  const isNewUser = diaries.length === 0;

  const hour = now.getHours();
  // ===== 写前 / 写后两种状态 =====
  const written = todayDiaries.length > 0;
  // 今天的心情（取最新一篇有心情的）：心情差时今日看点收起、只挑轻松的
  const todayMood = todayDiaries.map((d) => d.moodId).filter(Boolean).pop() || null;
  const lowMood = todayMood === "sad" || todayMood === "anxious" || todayMood === "angry";
  // 昨天没写 → 给个「补写昨天」入口（保住连续天数）
  const yesterday = useMemo(() => { const d = new Date(now); d.setDate(d.getDate() - 1); return fmtDate(d); }, [today]); // eslint-disable-line react-hooks/exhaustive-deps
  const missedYesterday = !isNewUser && !diaries.some((d) => d.date === yesterday) && diaries.some((d) => d.date < yesterday);
  // 晚上 9 点后还没写：今日一问换成更轻的一句
  const lateNoWrite = !written && hour >= 21;

  // On This Day：拉往年那几天的新闻快照（「那天发生了什么」）
  useEffect(() => {
    const dates = Array.from(new Set(otd.map((d) => d.date))).slice(0, 5);
    if (!dates.length || !getToken()) return;
    newsDays(dates).then((r) => setOtdNews(r?.days || {})).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [otd.map((d) => d.date).join(",")]);
  const otdHeadline = useMemo(() => {
    for (const d of otd) { const n = otdNews[d.date]?.items?.[0]; if (n?.title) return n.title; }
    return "";
  }, [otd, otdNews]);

  // ===== 小麦少说几句：一页只有一个主发言位 =====
  // 写前：顶部小麦的一句话；写后：顶部不说，只在今天的日记下面回应（今日看点里的点评默认收起，展开才看到）
  const showTopNote = !!note;
  const sky = skyFor(hour, weather?.description);
  const showWriteHint = useHint("today-write");
  const greet = hour < 6 ? "夜深了" : hour < 11 ? "早上好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : "晚上好";
  const name = profile?.nickname ? `，${profile.nickname}` : "";

  return (
    <div className="min-h-screen bg-paper-bg pb-40">
      {/* 氛围头图：随时段、天气变化（不吸顶，往下滚就收起来） */}
      <header className={`relative overflow-hidden bg-gradient-to-br ${sky.grad} header-safe`}>
        <Particles kind={sky.weather} />
        <span aria-hidden className={`absolute right-5 top-3 text-5xl opacity-80 ${sky.night ? "" : "drop-shadow-sm"}`}>{sky.deco}</span>
        <div className={`relative mx-auto pt-6 pb-5 ${isPc ? "max-w-5xl px-6" : "max-w-xl px-4"}`}>
          <p className={`text-xs ${sky.night ? "text-white/80" : "text-paper-ink2"}`}>{greet}{name}</p>
          <h1 className={`text-[30px] font-bold leading-tight tracking-wide ${sky.night ? "text-white" : "text-paper-ink"}`}>
            {now.getMonth() + 1}月{now.getDate()}日
            <span className={`ml-2 text-base font-normal ${sky.night ? "text-white/80" : "text-paper-ink2"}`}>周{WEEK[now.getDay()]}</span>
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {weather && (
              <span className={`text-xs px-2.5 py-1 rounded-full backdrop-blur-sm ${sky.night ? "bg-white/15 text-white" : "bg-white/60 text-paper-ink"}`}>
                {weather.icon} {weather.temp}° {weather.description}{weather.place ? ` · ${weather.place}` : ""}
              </span>
            )}
            {streak > 0 && (
              <span className={`text-xs px-2.5 py-1 rounded-full backdrop-blur-sm ${sky.night ? "bg-white/15 text-white" : "bg-white/60 text-orange-700"}`}>
                <span className="flame">🔥</span> 连续 {streak} 天
              </span>
            )}
          </div>
        </div>
      </header>

      <main className={isPc ? "max-w-5xl mx-auto px-6 pt-5 grid grid-cols-[minmax(0,1fr)_340px] gap-5 items-start" : "max-w-xl mx-auto px-4 pt-5 space-y-4"}>
        <div className="space-y-4 min-w-0">
        {/* 🌱 新用户：第一次打开只看到这些——小麦的欢迎 + 写第一篇（其余卡片写了以后再陆续出现） */}
        {isNewUser && (
          <section className="rounded-3xl bg-gradient-to-br from-amber-50 to-paper-card border border-amber-100 shadow-card px-5 py-5">
            <div className="flex items-center gap-3">
              <Xiaomai mood="cheer" size={60} />
              <div className="min-w-0">
                <div className="font-story text-lg font-semibold text-paper-ink">你好，我是小麦 🌾</div>
                <div className="text-sm text-paper-ink2 mt-0.5">陪你把每一天记下来</div>
              </div>
            </div>
            <ul className="mt-4 space-y-2 text-sm text-paper-ink2">
              <li>✍️ 写下今天，我会马上回你一句</li>
              <li>👥 写得多了，我会记住你身边的人和去过的地方</li>
              <li>💬 想不起哪天发生了什么，随时问我</li>
            </ul>
            <div className="mt-4 flex items-center gap-2">
              <button id="tour-today-write" type="button" onClick={() => nav("/editor")} className="btn-primary flex-1 !h-11 !text-[15px]">✏️ 写第一篇</button>
            </div>
            <p className="mt-2.5 text-xs text-paper-ink3 text-center">不想打字？点底部 🎙️ 说两句，也算一篇</p>
          </section>
        )}

        {/* 🌾 小麦的一句话 */}
        {showTopNote && !isNewUser && (
          <div className="flex items-start gap-2.5">
            <Xiaomai mood={moodFor({ hour, streak })} size={44} className="shrink-0 -mt-1" />
            <div className="font-story flex-1 rounded-2xl rounded-tl-md bg-amber-50 border border-amber-100 px-3.5 py-2.5 text-[15px] text-paper-ink leading-relaxed shadow-sm animate-pop-in">
              {note}
            </div>
          </div>
        )}

        {/* 节气 / 节日 / 天气提示 / 春节倒计时 */}
        {(events.today.length > 0 || events.upcoming.length > 0 || tip || sfDays) && (
          <div className="flex gap-2 overflow-x-auto no-scrollbar -mx-4 px-4">
            {events.today.map((e) => (
              <span key={"t" + e.name} className="shrink-0 text-xs px-2.5 py-1 rounded-full bg-paper-ink text-paper-bg">{e.icon} 今天{e.name}</span>
            ))}
            {events.upcoming.slice(0, 2).map((e) => (
              <span key={"u" + e.name} className="shrink-0 text-xs px-2.5 py-1 rounded-full bg-paper-card border border-paper-line/70 text-paper-ink2">
                {e.icon} {e.days === 1 ? "明天" : `${e.days} 天后`}{e.name}
              </span>
            ))}
            {sfDays && !events.upcoming.some((e) => e.name === "春节") && (
              <span className="shrink-0 text-xs px-2.5 py-1 rounded-full bg-rose-50 border border-rose-200 text-rose-700">🏮 离春节还有 {sfDays} 天</span>
            )}
            {tip && <span className="shrink-0 text-xs px-2.5 py-1 rounded-full bg-paper-card border border-paper-line/70 text-paper-ink2">{tip}</span>}
          </div>
        )}

        {/* 写入口：最显眼（新用户用上面欢迎卡里的「写第一篇」，这里先不重复） */}
        {!isNewUser && <section id={isNewUser ? undefined : "tour-today-write"} className="rounded-3xl border border-paper-line/70 shadow-card overflow-hidden bg-gradient-to-br from-[#fffaf0] via-paper-card to-[#fdf3e3]">
          <button type="button" onClick={() => setWriteOpen(true)} className="w-full text-left px-5 pt-5 pb-4 group">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-lg font-semibold text-paper-ink">{todayDiaries.length ? "还想再记点什么？" : "今天想记点什么？"}</div>
                {showWriteHint && <div className="text-xs text-paper-ink2 mt-1">写几句，或者点底部 🎙️ 说给小麦听</div>}
              </div>
              <span className="shrink-0 w-11 h-11 rounded-full bg-paper-accent text-white flex items-center justify-center text-xl shadow-md group-hover:scale-105 group-active:scale-95 transition">✏️</span>
            </div>
          </button>
          {/* 一键记心情：点一下直接带着心情开始写 */}
          <div className="px-5 pb-4 pt-3 border-t border-paper-line/50 bg-paper-card/60">
            <div className="text-[11px] text-paper-ink2 mb-2">此刻的心情</div>
            <div className="grid grid-cols-5 gap-2">
              {MOOD_TAGS.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => openEditorWith(nav, { moodId: m.id })}
                  className="tap-bounce flex flex-col items-center gap-1 py-2 rounded-2xl hover:bg-paper-surface transition"
                >
                  <span className="w-10 h-10 rounded-full flex items-center justify-center text-2xl" style={{ background: m.color + "33" }}>{m.icon}</span>
                  <span className="text-[11px] text-paper-ink2">{m.name}</span>
                </button>
              ))}
            </div>
          </div>
        </section>}

        {/* 今日一问（晚上 9 点后还没写，换成「睡前一句」）；新用户先不显示 */}
        {!isNewUser && <section className="card px-5 py-4 relative overflow-hidden">
          <span aria-hidden className="absolute -right-2 -top-6 text-[88px] leading-none text-paper-line/60 select-none">“</span>
          <div className="relative flex items-center justify-between">
            <span className="section-label">{lateNoWrite ? "🌙 睡前一句" : "💭 今日一问"}</span>
            <button type="button" onClick={() => setPromptShift((x) => x + 1)} className="text-[11px] px-2 py-0.5 rounded-full border border-paper-line/70 text-paper-ink2 hover:text-paper-ink hover:bg-paper-surface">🔄 换一个</button>
          </div>
          <button type="button" onClick={() => openEditorWith(nav, { prompt: lateNoWrite ? "今天过得怎么样？" : prompt })} className="relative w-full text-left mt-2">
            <div className="font-story text-[17px] text-paper-ink leading-relaxed border-l-[3px] border-paper-accent/50 pl-3">{lateNoWrite ? "今天过得怎么样？一句话也行，明天的你会想看到的。" : prompt}</div>
            <div className="text-xs text-paper-accent mt-3 font-medium">用这个开始写 ›</div>
          </button>
        </section>}

        {/* 今天的日记 + 小麦的回应 */}
        {todayDiaries.map((d) => {
          const mood = moodById(d.moodId);
          const tpl = templateById(d.templateId || "diary");
          const preview = firstText(d);
          return (
            <div key={d.id} className="card px-4 py-3">
              <button type="button" onClick={() => nav(`/editor/${d.id}`)} className="w-full text-left">
                {firstImage(d) && <img src={firstImage(d)!} alt="" className="mb-2 w-full h-40 object-cover rounded-xl" loading="lazy" />}
                <div className="flex items-center gap-2 text-xs text-paper-ink2">
                  {mood && <span className="text-base">{mood.icon}</span>}
                  {tpl && <span>{tpl.name}</span>}
                </div>
                {d.title && <div className="font-medium text-paper-ink mt-0.5 truncate">{d.title}</div>}
                {preview && <p className="font-story text-[15px] text-paper-ink2 mt-1 line-clamp-2">{preview}</p>}
              </button>
              <XiaomaiReply diary={d} />
              <LifeLinks diaryId={d.id} prefix="这篇提到了" className="mt-2" />
            </div>
          );
        })}

        {/* 昨天没写：补写入口（日期自动设成昨天） */}
        {missedYesterday && (
          <button type="button" onClick={() => nav(`/editor?date=${yesterday}`)}
            className="w-full px-4 py-2.5 flex items-center gap-3 rounded-2xl border border-dashed border-paper-line text-left text-sm text-paper-ink2 hover:bg-paper-surface transition">
            <span className="text-lg shrink-0">🗓️</span>
            <span className="flex-1 min-w-0">昨天忘了写？现在补几句也来得及</span>
            <span className="shrink-0 text-xs text-paper-accent">补写昨天 ›</span>
          </button>
        )}

        {/* 今天解锁的时光胶囊 */}
        {unlockedCapsules.length > 0 && (
          <section className="card px-4 py-3">
            <div className="text-sm font-medium text-paper-ink mb-2">🫧 有 {unlockedCapsules.length} 个时光胶囊今天解锁了</div>
            {unlockedCapsules.map((d) => (
              <button key={d.id} type="button" onClick={() => nav(`/editor/${d.id}`)}
                className="w-full text-left text-sm text-paper-ink2 py-1 hover:text-paper-ink">
                📮 {d.date} 写给今天的你{d.title ? `：${d.title}` : ""} ›
              </button>
            ))}
          </section>
        )}

        {/* 今天到期的计划 */}
        {todayPlans.length > 0 && (
          <section className="card px-4 py-3">
            <div className="section-label mb-2">🎯 今天要做</div>
            {todayPlans.map((p) => (
              <div key={p.id} className="text-sm text-paper-ink2 py-0.5">{p.icon || "•"} {p.title}</div>
            ))}
          </section>
        )}

        {/* 近期纪念日 / 倒计时 */}
        {soon.length > 0 && (
          <section className="card px-4 py-3">
            <div className="section-label mb-2">🎈 快到了</div>
            {soon.map((m) => (
              <div key={m.id} className="flex items-center justify-between text-sm py-0.5">
                <span className="text-paper-ink truncate">{m.icon} {m.title}</span>
                <span className="shrink-0 text-xs text-paper-ink2 ml-2">{m.text}</span>
              </div>
            ))}
          </section>
        )}

        {/* On This Day：一行提醒（标题 + 最近那篇的一句话），点了去「回忆」月历看这一天 */}
        {otd.length > 0 && (
          <button type="button" onClick={() => nav(`/calendar?date=${today}`)}
            className="w-full card px-4 py-3 flex items-center gap-3 text-left hover:shadow-cardHover transition">
            <span className="text-xl shrink-0">🎞️</span>
            <span className="flex-1 min-w-0">
              <span className="flex items-baseline gap-2">
                <span className="text-sm font-medium text-paper-ink">On This Day</span>
                <span className="text-[11px] text-paper-ink2 truncate">
                  {otdYearCount > 1
                    ? `${otdYearCount} 个往年的今天 · ${otd.length} 篇`
                    : `${otdYearsAgo === 1 ? "去年" : otdYearsAgo === 2 ? "前年" : otdYearsAgo + " 年前"}的今天${otd.length > 1 ? ` · ${otd.length} 篇` : ""}`}
                </span>
              </span>
              <span className="block text-xs text-paper-ink2 mt-0.5 truncate">
                {moodById(otd[0].moodId)?.icon ? moodById(otd[0].moodId)!.icon + " " : ""}
                {otd[0].title || firstText(otd[0]) || "那天你写了一篇日记"}
              </span>
              {otdHeadline && <span className="block text-[11px] text-paper-ink3 mt-0.5 truncate">📰 那天的新闻：{otdHeadline}</span>}
            </span>
            <span className="text-paper-ink3 shrink-0">›</span>
          </button>
        )}

        {/* 还没有往年日记：告诉用户明年会发生什么（今天写没写都显示，文案不同） */}
        {otd.length === 0 && !isNewUser && (
          <div className="w-full px-4 py-2.5 flex items-center gap-3 rounded-2xl border border-dashed border-paper-line text-xs text-paper-ink3">
            <span className="text-lg shrink-0 opacity-70">🎞️</span>
            <span className="min-w-0"><span className="font-medium text-paper-ink2">On This Day</span> · {written
              ? "明年的今天，小麦会把今天的日记翻出来给你看 🌾"
              : "今天写下的日记，明年的今天小麦会翻出来给你看 🌾"}</span>
          </div>
        )}

        {/* 「这一周」已搬到「回忆 → 按时间」最上面（信息架构第 2 批） */}

        {/* 💻 电脑版：专栏放左边宽栏（杂志封面需要宽度），右栏只放频道等窄卡，两栏高度接近、不再下面一大片空白 */}
        {isPc && !isNewUser && <InspirationCard lowMood={lowMood} />}
        </div>
        <aside className={`space-y-4 min-w-0 ${isPc ? "sticky top-4" : ""}`}>
        {/* 🌾 小麦这几天帮你做了什么：新认识、整理好、收藏、记住了、里程碑……（没有动态就不显示） */}
        {/* 🌾 小麦这几天：知识库成长 + 小麦做了什么 合成一张（没数据时显示引导，不再整块消失） */}
        {/* 💌 周一~周三：小麦写给你的上周的信 */}
        {!isNewUser && <WeeklyLetterCard />}
        {!isNewUser && <KbGrowthCard />}

        {/* ✨ 今日灵感：一个入口，频道 = 今天的流 → 官方库 → 我的库（见 docs/channel-official-kb-design.md）*/}
        {!isPc && !isNewUser && <InspirationCard lowMood={lowMood} />}
        {/* 📡 频道：原来的 7 个频道原样保留（随手翻、原文充实）；好文章会被小麦升进上面的专栏 */}
        {!isNewUser && <ChannelStream lowMood={lowMood} interests={profile?.interests || ""} today={today} yesterday={yesterday} />}

        {/* 想不起哪天的事？问问小麦 */}
        {!isNewUser && (
          <button type="button" onClick={() => nav("/xiaomai")} className="w-full card px-4 py-3 text-left hover:border-paper-accent/40 transition">
            <div className="flex items-center gap-3">
              <Xiaomai mood="happy" size={40} className="shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-paper-ink">想不起哪天的事？问问小麦</div>
                <div className="text-xs text-paper-ink2 mt-0.5 truncate">"这个月我心情怎么样？""上次见爸妈是什么时候？"</div>
              </div>
              <span className="shrink-0 text-paper-ink3">›</span>
            </div>
          </button>
        )}
        </aside>
      </main>

      <BottomDock active="home" />
      <WriteSheet open={writeOpen} onClose={() => setWriteOpen(false)} diaries={diaries} />

      {showOnboarding && (
        <OnboardingWizard
          nickname={profile?.nickname}
          onComplete={() => { setShowOnboarding(false); setShowTour(true); }}
          onSkip={() => { setShowOnboarding(false); if (!hasSeenTour()) setShowTour(true); }}
        />
      )}
      {showTour && (
        <FeatureTour
          open={showTour}
          steps={TODAY_TOUR}
          onFinish={() => { markTourSeen(); setShowTour(false); }}
          onSkip={() => { markTourSeen(); setShowTour(false); }}
        />
      )}
    </div>
  );
}

const TODAY_TOUR: TourStep[] = [
  { selector: "#tour-today-write", title: "✍️ 写日记", description: "点这里写今天的日记。写完回来，小麦会回你一句话～" },
  { selector: "#tour-dock-voice", title: "🎤 语音快记", description: "不想打字？对着麦克风说几句，小麦帮你整理成日记。" },
  { selector: "#tour-dock-memories", title: "🕰️ 回忆", description: "写过的日记都在这里：时间线、月历，还有小麦记得的「人和事」和你的知识库。" },
  { selector: "#tour-dock-xiaomai", title: "🌾 小麦", description: "想不起哪天发生了什么？问小麦，它读过你所有的日记。" },
  { selector: "#tour-dock-profile", title: "👤 我的", description: "头像、主题、提醒和数据都在这里。新手指引也能在这里重看。" },
];
