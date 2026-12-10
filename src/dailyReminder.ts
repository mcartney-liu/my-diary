import { useEffect } from "react";
import type { Diary } from "./types";
import { getProfile } from "./api";
import { peek, cachedGet } from "./dataCache";
import { notify, onAppResume } from "./platform";

// 🔔 小麦的每日提醒（P2 有分寸地主动）
// - 用「我的 → 每日提醒」里设的时间（remind_enabled / remind_time）
// - 每天最多 1 条；今天已经写过就不提醒（除了周一的信）
// - Web：页面开着时到点弹浏览器通知；安卓 App：用本地通知插件提前排好（装了插件才生效）
// - 文案按情况挑：周一有小麦的信 → 「小麦给你写了封信」；有好久没写到的人 → 提一句；否则温柔地问一句今天
const SENT_KEY = "mydiary.remind.sent";   // 发过的日期

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function pickMessage(wroteToday: boolean): { title: string; body: string } | null {
  const dow = (new Date().getDay() + 6) % 7;
  const weekly = peek<{ letter?: string; week?: string }>("xiaomai:weekly");
  if (dow === 0 && weekly?.letter) return { title: "🌾 小麦给你写了封信", body: "上周的事我都记着呢，来看看吧～" };
  if (wroteToday) return null;
  const g = peek<{ faded?: { title: string; days: number }[] }>("kb:growth");
  const f = g?.faded?.[0];
  if (f) return { title: "🌾 小麦想你了", body: `好久没听你说起${f.title}了，今天过得怎么样？` };
  const lines = ["今天有什么想记下来的吗？一句话也好～", "忙完了吗？来跟我说说今天吧", "今天的你，值得被记住 🌾"];
  return { title: "🌾 小麦", body: lines[new Date().getDate() % lines.length] };
}

export function useDailyReminder(diaries: Diary[]) {
  useEffect(() => {
    let timer: number | undefined;
    let cancelled = false;

    const plan = async () => {
      window.clearTimeout(timer);
      let enabled = false, time = "21:00";
      try {
        const p = await cachedGet<any>("profile", getProfile as any, { ttl: 10 * 60_000 });
        enabled = !!p?.profile?.remind_enabled;
        time = p?.profile?.remind_time || "21:00";
      } catch { return; }
      if (cancelled || !enabled) return;

      const today = todayStr();
      try { if (localStorage.getItem(SENT_KEY) === today) return; } catch { /* ignore */ }
      const [hh, mm] = time.split(":").map(Number);
      const at = new Date(); at.setHours(hh || 21, mm || 0, 0, 0);
      const wrote = diaries.some((d) => d.date === today && !d.deletedAt);
      const msg = pickMessage(wrote);
      if (!msg) return;

      const send = async () => {
        const ok = await notify(msg.title, msg.body, { id: Number(today.replace(/-/g, "")) % 2147483647 });
        if (ok) { try { localStorage.setItem(SENT_KEY, today); } catch { /* ignore */ } }
      };
      const wait = at.getTime() - Date.now();
      if (wait <= 0) {
        // 已过提醒时间：只在过点 2 小时内补发一次（避免半夜打开 App 还弹）
        if (wait > -2 * 3600_000) void send();
        return;
      }
      timer = window.setTimeout(() => { void send(); }, Math.min(wait, 2 ** 31 - 1));
    };

    void plan();
    const off = onAppResume(() => { void plan(); });
    return () => { cancelled = true; window.clearTimeout(timer); off(); };
  }, [diaries]);
}
