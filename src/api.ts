// Cloud API client — talks to Cloudflare Workers
//
// 核心原则：
//   - Web Pages 部署 → 空字符串（相对路径 /api/*）→ Pages Function 代理
//     Pages Function 会按 hostname 自动转发到 dev Worker 或 prod Worker
//     （同域请求，完全无 CORS 问题 ✅）
//   - Vite dev server → dev Worker 绝对地址
//   - Capacitor App 副本 → 显式 VITE_API_BASE（在 .env.production 里设置）
//
// 判断优先级：
//   1. Vite dev server (import.meta.env.DEV)  → dev Worker 绝对地址
//   2. VITE_API_BASE 显式注入（App 副本）     → 直接用
//   3. 其他（Web Pages 部署）                  → "" → Pages Function 代理

import type { Diary } from "./types";
import { getToken as platformGetToken, setToken as platformSetToken } from "./platform";

const envBase = (import.meta as unknown as { env?: { VITE_API_BASE?: string } }).env?.VITE_API_BASE;

export const API_BASE =
  import.meta.env.DEV
    ? "https://mydiary-api-dev.mcartneyliu.workers.dev"
    : (envBase ?? "");

// token 存取 → 委托 platform.ts（key 的 dev/prod 判定在那里统一维护）
// 原先这里按 hostname 判 dev/prod，但 Capacitor WebView 恒为 localhost，
// 导致 App 被误判为 dev、token 存错 key（已修，详见 platform.ts 注释）。
export function setToken(t: string | null) { platformSetToken(t); }
export function getToken(): string | null { return platformGetToken(); }

async function request<T>(path: string, init?: RequestInit, auth = true): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init?.headers as Record<string, string> ?? {}),
  };
  const token = auth ? getToken() : null;
  if (auth && token) headers["Authorization"] = "Bearer " + token;
  const fullUrl = API_BASE + path;
  const res = await fetch(fullUrl, { ...init, headers });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    console.warn("[api] FAIL", res.status, path, text);
    if (res.status === 401) setToken(null);
    throw new Error(res.status + ": " + text);
  }
  const json = await res.json();
  return json as T;
}

// ====== Auth ======
export interface AuthUser { id: string; email: string; nickname: string }
export interface AuthResult { token: string; user: AuthUser }

export function sendVerificationCode(email: string, turnstileToken?: string) {
  return request<{ ok: boolean; dev_code?: string | null }>("/api/auth/send-code", {
    method: "POST", body: JSON.stringify({ email, ...(turnstileToken ? { turnstile_token: turnstileToken } : {}) }),
  }, false);
}
export function register(email: string, password: string, code: string, nickname?: string) {
  return request<AuthResult>("/api/auth/register", {
    method: "POST", body: JSON.stringify({ email, password, code, nickname }),
  }, false);
}
export function login(email: string, password: string) {
  return request<AuthResult>("/api/auth/login", {
    method: "POST", body: JSON.stringify({ email, password }),
  }, false);
}
export function changePassword(old_password: string, new_password: string) {
  return request<{ ok: boolean }>("/api/auth/change-password", {
    method: "POST", body: JSON.stringify({ old_password, new_password }),
  });
}
export function me() {
  return request<{ user: AuthUser }>("/api/auth/me");
}
export function logout() { setToken(null); }

// ====== Diaries ======
export function listDiaries(params?: { from?: string; to?: string; limit?: number }) {
  const qs = new URLSearchParams();
  if (params?.from) qs.set("from", params.from);
  if (params?.to) qs.set("to", params.to);
  if (params?.limit) qs.set("limit", String(params.limit));
  const q = qs.toString();
  return request<{ diaries: Diary[] }>(`/api/diaries${q ? "?" + q : ""}`);
}
export function upsertDiary(d: Diary) {
  return request<{ id: string }>("/api/diaries", { method: "POST", body: JSON.stringify({
    id: d.id, date: d.date, template_id: d.templateId, title: d.title,
    mood_id: d.moodId, tags: d.tags, weather: d.weather, blocks: d.blocks,
    milestone_info: d.milestoneInfo,
    plan_info: d.planInfo,
    deleted_at: d.deletedAt ?? null,
    capsule_unlock_at: d.capsuleUnlockAt ?? null,
    wallpaper: d.wallpaper ?? null,
    show_lines: d.showLines ?? 1,
  })});
}
export function deleteDiary(id: string, forceHardDelete = false) {
  const q = forceHardDelete ? `?id=${encodeURIComponent(id)}&force=1` : `?id=${encodeURIComponent(id)}`;
  return request<{ ok: boolean }>(`/api/diaries${q}`, { method: "DELETE" });
}

// ====== Profile ======
export interface ProfileStats { total_diaries: number; streak_days: number; total_words: number }
export interface ProfileResult { user: AuthUser; profile: any; stats: ProfileStats }

export function getProfile() {
  return request<ProfileResult>("/api/profile");
}
export function patchProfile(patch: Record<string, any>) {
  return request<{ ok: boolean }>("/api/profile", { method: "PATCH", body: JSON.stringify(patch) });
}

// ====== 测试/工具 ======
export function healthCheck() {
  try { return fetch(`${API_BASE}/api/auth/me`).then(r => r.status !== 404).catch(() => false); } catch { return false; }
}

// Whisper 语音转文字（本地 → 云端 fallback）
export async function transcribeAudio(blob: Blob): Promise<string> {
  const token = getToken();
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
  if (token) headers["Authorization"] = "Bearer " + token;
  try {
    const res = await fetch("/api/transcribe", { method: "POST", body: blob, headers });
    if (res.ok) {
      const data = (await res.json()) as { text?: string };
      if (data.text?.trim()) return data.text.trim();
    }
  } catch {}
  const res = await fetch(`${API_BASE}/api/transcribe`, { method: "POST", body: blob, headers });
  if (!res.ok) throw new Error(`transcribe failed: ${res.status}`);
  const data = (await res.json()) as { text?: string };
  return data.text ?? "";
}

// ====== Feedback ======
export function submitFeedback(payload: { type?: string; title?: string; content: string; app_version?: string; device?: string }) {
  return request("/api/feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_version: "0.1.0", ...payload }),
  });
}

// ====== Templates ======
export interface UserTemplate {
  id: string;
  name: string;
  icon: string;
  description: string;
  blocks: Diary["blocks"];
  default_title: string;
  default_tags: string[];
  wallpaper: string;
  show_lines: boolean;
  default_mood_id: string;
  is_public: boolean;
  author_id: string;
  author_name: string;
  is_owner: boolean;
  created_at: number;
  updated_at: number;
}

export function saveTemplate(payload: {
  name: string; icon?: string; description?: string;
  blocks: Diary["blocks"]; default_title?: string; default_tags?: string[];
  wallpaper?: string; show_lines?: boolean; default_mood_id?: string;
}) {
  return request<{ id: string; ok: boolean }>("/api/templates", {
    method: "POST", body: JSON.stringify(payload),
  });
}

export function listTemplates(scope: "mine" | "public" | "all" = "mine") {
  return request<{ templates: UserTemplate[] }>(`/api/templates?scope=${scope}`);
}

export function deleteTemplate(id: string) {
  return request<{ ok: boolean }>(`/api/templates?id=${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function updateTemplate(patch: Partial<UserTemplate> & { id: string }) {
  return request<{ ok: boolean }>("/api/templates", { method: "PATCH", body: JSON.stringify(patch) });
}

export function shareTemplate(id: string, is_public: boolean) {
  return request<{ ok: boolean }>("/api/templates/share", {
    method: "PATCH", body: JSON.stringify({ id, is_public }),
  });
}

// ====== Papers (信纸库) ======
export interface UserPaper {
  id: string;
  name: string;
  description: string;
  image_data: string;
  thumbnail: string;
  show_lines: boolean;
  is_public: boolean;
  author_id: string;
  author_name: string;
  is_owner: boolean;
  created_at: number;
  updated_at: number;
}

export function savePaper(payload: {
  name: string; description?: string; image_data: string; thumbnail?: string; show_lines?: boolean;
}) {
  return request<{ id: string; ok: boolean }>("/api/papers", {
    method: "POST", body: JSON.stringify(payload),
  });
}

export function listPapers(scope: "mine" | "public" | "all" = "mine") {
  return request<{ papers: UserPaper[] }>(`/api/papers?scope=${scope}`);
}

export function deletePaper(id: string) {
  return request<{ ok: boolean }>(`/api/papers?id=${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function sharePaper(id: string, is_public: boolean) {
  return request<{ ok: boolean }>("/api/papers/share", {
    method: "PATCH", body: JSON.stringify({ id, is_public }),
  });
}

// ====== Milestones ======
export type MilestoneType = "fixed" | "start" | "countdown";

export interface Milestone {
  id: string;
  type: MilestoneType;
  target_mm?: number | null;
  target_dd?: number | null;
  start_date?: string | null;
  target_date?: string | null;
  icon: string;
  title: string;
  description: string;
  diary_id?: string | null;
  auto_created: boolean;
  created_at: number;
  updated_at: number;
}

export function saveMilestone(payload: {
  type: MilestoneType;
  target_mm?: number; target_dd?: number;
  start_date?: string; target_date?: string;
  icon?: string; title: string; description?: string;
  diary_id?: string; auto_created?: boolean;
}) {
  return request<{ id: string; ok: boolean }>("/api/milestones", {
    method: "POST", body: JSON.stringify(payload),
  });
}

export function listMilestones() {
  return request<{ milestones: Milestone[] }>("/api/milestones");
}

export function deleteMilestone(id: string) {
  return request<{ ok: boolean }>(`/api/milestones?id=${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function updateMilestone(patch: Partial<Milestone> & { id: string }) {
  return request<{ ok: boolean }>("/api/milestones", {
    method: "PATCH", body: JSON.stringify(patch),
  });
}

// ====== Plans ======
export type PlanStatus = "pending" | "completed" | "overdue";

export interface Plan {
  id: string;
  target_date?: string | null;
  status: PlanStatus;
  icon: string;
  title: string;
  description: string;
  diary_id?: string | null;
  auto_created: boolean;
  created_at: number;
  updated_at: number;
  days_until?: number | null;
}

export function savePlan(payload: {
  target_date?: string; status?: PlanStatus;
  icon?: string; title: string; description?: string;
  diary_id?: string; auto_created?: boolean;
}) {
  return request<{ id: string; ok: boolean }>("/api/plans", {
    method: "POST", body: JSON.stringify(payload),
  });
}

export function listPlans() {
  return request<{ plans: Plan[] }>("/api/plans");
}

export function deletePlan(id: string) {
  return request<{ ok: boolean }>(`/api/plans?id=${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function updatePlan(patch: Partial<Plan> & { id: string }) {
  return request<{ ok: boolean }>("/api/plans", {
    method: "PATCH", body: JSON.stringify(patch),
  });
}
// ====== Daily Summaries ======
export interface DailySummary {
  user_id: string;
  date: string;
  summary: string;
  diary_count: number;
  created_at: number;
  updated_at: number;
}

export function saveSummary(date: string, summary: string, diary_count = 0) {
  return request<{ ok: boolean }>('/api/summaries', {
    method: 'POST',
    body: JSON.stringify({ date, summary, diary_count }),
  });
}

export function listSummaries() {
  return request<{ summaries: DailySummary[] }>('/api/summaries');
}

// AI 日记问答
export function askDiary(question: string, history?: { role: "user" | "assistant"; content: string }[], web_search = false, scope?: "all") {
  return request<{ answer: string; sources: AskStreamSource[]; action?: XiaomaiAction }>('/api/ai/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, history, web_search, scope }),
  });
}

// 小麦日记问答 · 流式版（SSE）
// 边生成边回调 onDelta；检索到的引用通过 onSources 先到。
// 返回值 received=true 表示已经收到过内容（调用方据此决定失败时是否还能退回非流式接口）。
// 🛠️ 小麦想动手时返回的确认卡（用户点了才执行）
export type XiaomaiAction =
  | { type: "finance"; summary: string; payload: { direction: "expense" | "income"; amount: number; category: string; note: string; date: string } }
  | { type: "plan"; summary: string; payload: { title: string; target_date: string | null } }
  | { type: "milestone"; summary: string; payload: { type: "fixed" | "countdown"; title: string; target_mm?: number; target_dd?: number; target_date?: string } }
  | { type: "collect"; summary: string; payload: { text: string } };
export type AskStreamSource = { diary_id?: string; date?: string; score: number; content?: string; kind?: "wiki"; kb_id?: string; kb_title?: string; page_id?: string; title?: string; summary?: string };
export class AskStreamError extends Error {
  received: boolean;
  constructor(message: string, received: boolean) { super(message); this.received = received; }
}
export async function askDiaryStream(
  question: string,
  history: { role: "user" | "assistant"; content: string }[] | undefined,
  web_search: boolean,
  on: { delta: (text: string) => void; sources?: (s: AskStreamSource[]) => void; action?: (a: XiaomaiAction) => void },
  signal?: AbortSignal,
  scope?: "all",
): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = getToken();
  if (token) headers["Authorization"] = "Bearer " + token;
  let received = false;
  let res: Response;
  try {
    res = await fetch(API_BASE + "/api/ai/ask", {
      method: "POST", headers, signal,
      body: JSON.stringify({ question, history, web_search, stream: true, scope }),
    });
  } catch (e: any) {
    throw new AskStreamError(e?.message || "network error", false);
  }
  if (!res.ok) {
    if (res.status === 401) setToken(null);
    throw new AskStreamError(String(res.status), false);
  }
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("text/event-stream") || !res.body) {
    // 后端还是旧版本（不认识 stream 参数）→ 直接按 JSON 处理
    const j = await res.json().catch(() => null);
    if (j?.sources?.length) on.sources?.(j.sources);
    if (j?.action) on.action?.(j.action);
    if (j?.answer) { received = true; on.delta(j.answer); return; }
    throw new AskStreamError("empty response", false);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();   // 不用 TextDecoderStream：部分旧版安卓 WebView 没有
  let buf = "";
  const handleEvent = (raw: string) => {
    const line = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
    if (!line) return;
    let ev: any;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === "sources") on.sources?.(ev.sources || []);
    else if (ev.type === "meta" && ev.action) on.action?.(ev.action);
    else if (ev.type === "delta" && ev.text) { received = true; on.delta(ev.text); }
    else if (ev.type === "error") throw new AskStreamError(ev.message || "stream error", received);
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        handleEvent(chunk);
      }
    }
    buf += decoder.decode();
    if (buf.trim()) handleEvent(buf);
  } catch (e: any) {
    if (e instanceof AskStreamError) throw e;
    throw new AskStreamError(e?.message || "stream broken", received);
  }
  if (!received) throw new AskStreamError("empty response", false);
}

// ====== 🌾 写完日记，小麦回一句 ======
export function diaryReply(diaryId: string) {
  return request<{ reply: string; ref: { diary_id: string; date: string } | null }>("/api/ai/reply", {
    method: "POST", body: JSON.stringify({ diary_id: diaryId }),
  });
}

// ====== ☀️ 今天页的动态信息 ======
export function dailyNote(payload: { date: string; weather?: { temp: number; description: string } | null; events?: string[] }) {
  return request<{ note: string }>("/api/ai/daily-note", { method: "POST", body: JSON.stringify(payload) });
}
// 今日看点：items 是小麦挑过的候选池（最多 8 条，tag 分类 / full 原标题 / say 小麦的一句话 / light 是否轻松）
// 前端按个人兴趣、今天心情、不感兴趣的分类再选 3 条；date 是新闻对应的日期
export type NewsItem = { id?: string; title: string; link: string; tag?: string; full?: string; say?: string; light?: boolean; summary?: string; source?: string; image?: string; isNew?: boolean;
  /** 时间（毫秒）：来源发布时间，没有就用第一次抓到的时间；day：归到哪一天 */ ts?: number; day?: string };
export type NewsChannel = "news" | "article" | "science" | "nature" | "culture" | "psy" | "quote";
export type NewsData = { enabled: boolean; items: NewsItem[]; tip?: string; picked?: boolean; error?: string; date?: string; updated?: string; channel?: NewsChannel; channels?: NewsChannel[]; wallpaper?: string;
  /** 内容池：当前看的是哪天、最近 7 天有哪些、今天一共多少条 */
  day?: string; days?: string[]; total?: number; counts?: Record<string, number>; newToday?: number; fetched_at?: number };
// channel：频道；fresh=true 跳过 30 分钟缓存；day：看往期（最近 7 天）
export function listNews(fresh = false, channel: NewsChannel = "news", day?: string) {
  const q = new URLSearchParams({ channel });
  if (fresh) q.set("fresh", "1");
  if (day) q.set("day", day);
  return request<NewsData>("/api/news?" + q.toString());
}
// 今日看点统计：点开 / 收进知识库 / 写看法（只计次数）
export function trackNews(id: string | undefined, action: "open" | "collect" | "write") {
  if (!id) return;
  request("/api/news/track", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, action }) }).catch(() => {});
}
// On This Day：往年那几天的新闻快照
// 今日看点详情：小麦根据摘要提炼的要点 + 和你有什么关系 + 写作小问题
export function newsDetail(n: { title: string; summary?: string; link?: string; source?: string }) {
  return request<{ points: string[]; relate: string; question: string }>("/api/news/detail", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: n.title, summary: n.summary || "", link: n.link || "", source: n.source || "" }),
  });
}
export function newsDays(dates: string[]) {
  return request<{ days: Record<string, { items: { title: string; tag?: string; link?: string }[]; tip?: string }> }>(
    "/api/news/days?dates=" + encodeURIComponent(dates.join(",")));
}

// ====== 👤 人物页（「我的生活」知识库）======
export type LifeKind = "person" | "place" | "event" | "other";
export interface LifeItem { id: string; title: string; summary: string; kind: LifeKind; mentions: number; updated_at: number }
export interface LifePageDetail {
  page: { id: string; title: string; summary: string; content: string; kind: LifeKind; updated_at: number };
  diaries: { id: string; date: string; title: string; mood_id?: string; snippet: string }[];
  related: { id: string; title: string; kind: LifeKind }[];
}
export function lifeOverview() {
  return request<{ kb_id: string; items: LifeItem[]; pending: number }>("/api/life/overview");
}
export function lifePage(pageId: string) {
  return request<LifePageDetail>("/api/life/pages/" + pageId);
}
export function lifeRename(pageId: string, title: string) {
  return request<{ ok: boolean; title?: string }>("/api/life/pages/" + pageId + "/rename", { method: "POST", body: JSON.stringify({ title }) });
}
export function lifeMerge(pageId: string, intoId: string) {
  return request<{ ok: boolean; into_id: string; title: string }>("/api/life/pages/" + pageId + "/merge", { method: "POST", body: JSON.stringify({ into_id: intoId }) });
}
export function lifeDelete(pageId: string) {
  return request<{ ok: boolean }>("/api/life/pages/" + pageId, { method: "DELETE" });
}

// ====== 🧭 知识：把成果带到日常页面 + 统一入口 + 简化添加 ======
export type LifeLink = { id: string; title: string; kind: LifeKind };
export function lifeByDiaries(ids: string[]) {
  return request<{ links: Record<string, LifeLink[]> }>("/api/life/by-diaries", { method: "POST", body: JSON.stringify({ ids }) });
}
export function kbCleanDescriptions() {
  return request<{ ok: boolean; fixed: number }>("/api/kb/clean-descriptions", { method: "POST" });
}
/** 前端显示兜底：旧知识库说明里带「→ topic」等内部模板名、编号列表 → 只显示第一句（后端清洗前也不难看） */
export function kbDescText(raw?: string | null): string {
  let t = String(raw || "").trim();
  if (!t) return "";
  t = t.replace(/\s*(?:→|->|=>)\s*[A-Za-z_][\w-]*/g, "");
  const first = t.split(/\n+/).map((x) => x.trim()).filter(Boolean)[0] || "";
  return first.replace(/^\d+[.、)]\s*/, "");
}
export function lifeRepairLinks() {
  return request<{ ok: boolean; fixed: number; removed: number }>("/api/life/repair-links", { method: "POST" });
}
export function lifeRecent(days = 3) {
  return request<{ created: LifeLink[]; updated: LifeLink[] }>("/api/life/recent?days=" + days);
}
// 🌾 小麦这几天帮你做了什么（今天页卡片）
export type XiaomaiActivityItem = {
  kind: "milestone" | "met" | "linked" | "organized" | "pending" | "collected" | "grew" | "remembered" | "recalled" | "wrote" | "picked" | "voice" | "connected" | "tidied";
  priority: number; at: number;
  text?: string; count?: number; diaries?: number; scanned?: number; fixed?: number;
  links?: { id: string; title: string; kind: string }[];
  pairs?: { a: string; b: string; relation: string }[];
  kbs?: { id: string; title: string; count: number }[];
  memories?: { id: number; type: string; content: string }[];
  diary?: { id: string; title: string };
  ref?: { diary_id: string; date: string };
  merges?: { from: string; into: string; into_id: string }[];
};
export function xiaomaiActivity(days = 7) {
  return request<{ days: number; items: XiaomaiActivityItem[] }>("/api/xiaomai/activity?days=" + days);
}
export interface KbCard { id: string; title: string; description: string; pages: number; pending: number; week_new?: number; last_at: number | null }
// 🧠 今天页「这周小麦帮你记住了」
export interface KbGrowth {
  people: number; places: number; kb_items: number;
  new_people: { id: string; title: string; mentions: number }[];
  new_places: { id: string; title: string }[];
  kbs: { id: string; title: string; count: number; titles: string[] }[];
  faded: { id: string; title: string; days: number }[];
  suggest: { topic: string; diaries: number } | null;
  progress?: { topic: string; diaries: number; need: number } | null;
  total_life?: number; total_kb?: number;
}
// 💌 小麦每周的一封信（上周一~周日；同一周只生成一次）
export interface WeeklyLetter { week: string; from: string; to: string; letter: string; stats: { diaries?: number; moods?: Record<string, number>; words?: number } }
export function weeklyLetter() { return request<WeeklyLetter>("/api/xiaomai/weekly"); }
export function kbGrowth() { return request<KbGrowth>("/api/kb/growth"); }
// ✍️ 写日记时本地匹配用（人和事 + 知识库条目标题）
export interface MentionItem { id: string; kb_id: string; kb_title: string; title: string; life: boolean; kind: string; mentions: number; updated_at: number; summary: string }
export function kbMentionIndex() { return request<{ items: MentionItem[] }>("/api/kb/mention-index"); }
export function kbSuggestCreate(topic: string) {
  return request<{ ok: boolean; kb: { id: string; title: string }; added: number }>("/api/kb/suggest-create", { method: "POST", body: JSON.stringify({ topic }) });
}
export function kbOverview() {
  return request<{ life: KbCard | null; kbs: KbCard[]; presets?: KbCard[] }>("/api/kb/overview");
}
export function kbQuickCreate(name: string, purpose: string) {
  return request<{ ok: boolean; kb: { id: string; title: string; description: string } }>("/api/kb/quick-create", {
    method: "POST", body: JSON.stringify({ name, purpose }),
  });
}
export function kbCollect(payload: { text: string; title?: string; kb_id?: string }) {
  return request<{ ok: boolean; kb?: { id: string; title: string }; need_kb?: boolean; suggest_name?: string; kbs?: { id: string; title: string }[] }>(
    "/api/kb/collect", { method: "POST", body: JSON.stringify(payload) });
}

// AI 知识库问答（小麦内部切换 source_type 使用）
export function askWiki(question: string, kbId: string, history?: { role: "user" | "assistant"; content: string }[], web_search = false, import_mode = false) {
  return request<{
    answer: string;
    kb_title?: string;
    sources: { page_id: string; title: string; summary: string; score: number }[];
    can_save?: boolean;        // import_mode=true 时：可以汇入
    category_hint?: string;    // import_mode=true 时：推荐汇入的分类
    need_confirm?: boolean;    // check-match low 时：需要用户确认
    match_level?: string;      // high / medium / low
    match_reason?: string;
  }>('/api/ai/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, history, source_type: 'wiki', kb_id: kbId, web_search, import_mode }),
  });
}

// 气泡用：推荐知识库实体
export function wikiSuggestEntities(kbId: string, count = 2) {
  return request<{ suggestions: { category: string; entity: string }[]; kb_title: string }>(
    '/api/wiki/kbs/' + kbId + '/suggest?count=' + count
  );
}

// 长期记忆
export function listMemory() {
  return request<{ memories: { id: number; type: string; content: string; confidence: number; status: string; created_at: string }[] }>('/api/memory');
}
export function addMemory(type: string, content: string, confidence = 0.7) {
  return request<{ ok: boolean; id: number }>('/api/memory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, content, confidence }),
  });
}
export function deleteMemory(id: number) {
  return request<{ ok: boolean }>(`/api/memory?id=${id}`, { method: 'DELETE' });
}
export function editMemory(id: number, content: string) {
  return request<{ ok: boolean }>(`/api/memory?id=${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}
export function patchCapsule(id: string, unlockAt: number | null) {
  return request<{ ok: boolean }>(`/api/diary-capsule?id=${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ unlockAt }),
  });
}

// ====== Wiki 知识库 v4 ======
export interface WikiKB { id: string; slug?: string; title: string; description?: string; is_official?: number; created_at: number; updated_at: number; }
export interface WikiCategory {
  id: string; kb_id: string; user_id: string; name: string; slug: string;
  sort_order: number; extract_hints: string; page_format: string;
  created_at: number; updated_at: number;
}
export interface WikiSource {
  id: string; kb_id?: string | null; user_id?: string; kind: string;
  ref_id?: string | null; title?: string | null; raw_text: string;
  tags?: string | null; ingested: number; ingested_at?: number | null; created_at: number;
}
export interface WikiPage {
  id: string; kb_id: string; category_id: string | null; title: string;
  content: string; is_system: number; created_at: number; updated_at: number; summary?: string;
}
export interface WikiLink {
  from_title: string; to_title: string; relation: string;
  from_page_id?: string | null; to_page_id?: string | null;
  from_is_system?: number; to_is_system?: number;
}

export function wikiListKbs() { return request<{ kbs: WikiKB[] }>('/api/wiki/kbs'); }
export function wikiAddKb(title: string, description?: string) { return request<WikiKB>('/api/wiki/kbs', { method: 'POST', body: JSON.stringify({ title, description }) }); }
export function wikiUpdateKb(kbId: string, patch: { title?: string; description?: string }) { return request<{ ok: boolean }>('/api/wiki/kbs/' + kbId, { method: 'PATCH', body: JSON.stringify(patch) }); }
export function wikiDeleteKb(kbId: string) { return request<{ ok: boolean }>('/api/wiki/kbs/' + kbId, { method: 'DELETE' }); }

export function wikiListCategories(kbId: string) { return request<{ categories: WikiCategory[]; kb: WikiKB }>('/api/wiki/kbs/' + kbId + '/categories'); }
export function wikiAddCategory(kbId: string, cat: { name: string; page_format?: string; template_key?: string | null; sort_order?: number }) {
  return request<{ id: string; name: string; slug: string; ok: boolean }>('/api/wiki/kbs/' + kbId + '/categories', { method: 'POST', body: JSON.stringify(cat) });
}
export function wikiUpdateCategory(kbId: string, patch: { id: string; name?: string; page_format?: string; extract_hints?: string }) {
  return request<{ ok: boolean }>('/api/wiki/kbs/' + kbId + '/categories', { method: 'PATCH', body: JSON.stringify(patch) });
}
export function wikiDeleteCategory(kbId: string, id: string) {
  return request<{ ok: boolean }>('/api/wiki/kbs/' + kbId + '/categories?id=' + encodeURIComponent(id), { method: 'DELETE' });
}

export function wikiListSources(kbId: string) { return request<{ sources: WikiSource[] }>('/api/wiki/kbs/' + kbId + '/sources'); }
export function wikiAddSourceText(kbId: string, text: string, title?: string) {
  return request<{ source_id: string; ok: boolean }>('/api/wiki/kbs/' + kbId + '/sources/text', { method: 'POST', body: JSON.stringify({ text, title }) });
}
export async function wikiUploadSourceFile(kbId: string, file: File) {
  const token = getToken() || '';
  const fd = new FormData();
  fd.append('file', file);
  const res = await fetch('/api/wiki/kbs/' + kbId + '/sources/file', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token },
    body: fd,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data as { id: string; ok: boolean; title: string; chars: number };
}
export function wikiDeleteSource(kbId: string, sourceId: string) {
  return request<{ ok: boolean }>('/api/wiki/kbs/' + kbId + '/sources/' + sourceId, { method: 'DELETE' });
}
export function wikiBatchDeleteSources(kbId: string, ids: string[]) {
  return request<{ ok: boolean; deleted: number }>('/api/wiki/kbs/' + kbId + '/sources/batch', { method: 'DELETE', body: JSON.stringify({ ids }) });
}

export function wikiListPages(kbId: string) { return request<{ pages: WikiPage[] }>('/api/wiki/kbs/' + kbId + '/pages'); }
export function wikiGetPage(kbId: string, pageId: string) {
  return request<{ page: WikiPage; outlinks: WikiLink[]; backlinks: WikiLink[] }>('/api/wiki/kbs/' + kbId + '/pages/' + pageId);
}
export function wikiSearch(kbId: string, q: string) {
  return request<{ results: { id: string; title: string; summary: string; updated_at: number }[] }>('/api/wiki/kbs/' + kbId + '/search?q=' + encodeURIComponent(q));
}

export interface WikiGraphNode {
  id: string; title: string; category: string | null; is_system: boolean;
}
export interface WikiGraphEdge { source: string; target: string; }
export function wikiGraph(kbId: string) {
  return request<{ nodes: WikiGraphNode[]; links: WikiGraphEdge[] }>('/api/wiki/kbs/' + kbId + '/graph');
}
export function wikiIngestAll(kbId: string, ids?: string[]) {
  const body = ids ? JSON.stringify({ ids }) : undefined;
  return request<{ ok: boolean; message?: string; ingested_count: number; created: number; updated: number; links_added: number; pages: { title: string; category_slug: string; summary: string }[] }>('/api/wiki/kbs/' + kbId + '/ingest', { method: 'POST', body });
}

// ====== 范本库 v5 — 全局化，范本不再绑定 KB ======
export interface WikiTemplate {
  id: string; name: string; description?: string; extract_hints: string; page_format: string;
  kind: 'official' | 'user'; builtin_key?: string; category?: string;
}
export function wikiListTemplates(_kbId?: string) {
  return request<{ official: WikiTemplate[]; mine: WikiTemplate[] }>('/api/wiki/templates');
}
export function wikiAddTemplate(tplOrKb: string | { name: string; description?: string; extract_hints?: string; page_format?: string }, tpl?: { name: string; description?: string; extract_hints?: string; page_format?: string }) {
  // 兼容旧签名：wikiAddTemplate(kbId, tpl) 和新签名：wikiAddTemplate(tpl)
  const data = typeof tplOrKb === 'string' ? tpl! : tplOrKb;
  return request<{ id: string; name: string; ok: boolean }>('/api/wiki/templates', { method: 'POST', body: JSON.stringify(data) });
}
export function wikiDeleteTemplate(idOrKb: string, id?: string) {
  // 兼容旧签名：wikiDeleteTemplate(kbId, id) 和新签名：wikiDeleteTemplate(id)
  const realId = id ?? idOrKb;
  return request<{ ok: boolean }>('/api/wiki/templates?id=' + encodeURIComponent(realId), { method: 'DELETE' });
}
export function wikiBindTemplate(kbId: string, templateId: string, categoryId: string) {
  return request<{ ok: boolean }>('/api/wiki/kbs/' + kbId + '/templates/bind', { method: 'POST', body: JSON.stringify({ template_id: templateId, category_id: categoryId }) });
}
export async function wikiUpdatePage(kbId: string, pageId: string, data: { content?: string; summary?: string; title?: string; category_id?: string | null }) {
  return request<{ ok: boolean }>('/api/wiki/kbs/' + kbId + '/pages/' + pageId, { method: 'PATCH', body: JSON.stringify(data) });
}

export async function wikiDeletePage(kbId: string, pageId: string) {
  return request<{ ok: boolean; deleted_title?: string }>('/api/wiki/kbs/' + kbId + '/pages/' + pageId, { method: 'DELETE' });
}

export async function wikiGenerateEntity(kbId: string, data: { entity_name: string; source_text: string; category_id?: string }) {
  return request<{ ok: boolean; page_id?: string; already_exists?: boolean }>('/api/wiki/kbs/' + kbId + '/generate-entity', { method: 'POST', body: JSON.stringify(data) });
}

// ====== 全局资料（不绑定某个 KB） ======
export function wikiGlobalListSources(tag?: string) {
  const q = tag ? '?tag=' + encodeURIComponent(tag) : '';
  return request<{ sources: WikiSource[] }>('/api/wiki/sources' + q);
}
export function wikiGlobalAddSource(data: { title?: string; text: string; kind?: string; tags?: string[]; kb_id?: string | null }) {
  return request<{ source_id: string; ok: boolean }>('/api/wiki/sources', { method: 'POST', body: JSON.stringify(data) });
}
export function wikiGlobalDeleteSource(sourceId: string) {
  return request<{ ok: boolean }>('/api/wiki/sources/' + sourceId, { method: 'DELETE' });
}
export function wikiUpdateSourceTags(sourceId: string, tags: string[]) {
  return request<{ ok: boolean }>('/api/wiki/sources/' + sourceId + '/tags', { method: 'PATCH', body: JSON.stringify({ tags }) });
}

export interface WikiOfficialPreset {
  slug: string;
  title: string;
  description: string;
  icon: string;
  category_count: number;
}
export function wikiListOfficialPresets() {
  return request<{ presets: WikiOfficialPreset[] }>('/api/wiki/official/presets');
}
export function wikiSeedOfficialPreset(slug: string) {
  return request<{ ok: boolean; kb_id: string; title: string }>('/api/wiki/official/seed', {
    method: 'POST',
    body: JSON.stringify({ slug }),
  });
}

// AI 建议标题（粘贴文本后自动填标题）
export function wikiSuggestTitle(text: string) {
  return request<{ title: string }>('/api/wiki/suggest-title', {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
}

export function wikiCheckMatch(kbId: string, text: string) {
  return request<{ match: 'high' | 'medium' | 'low' }>(`/api/wiki/${kbId}/check-match`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
}

export interface AIDesignedCategory {
  name: string;
  template_key: string | null;
  sort_order: number;
}

export function wikiAIDesignCategories(kb_title: string, kb_description: string) {
  return request<{ kb_title: string; categories: AIDesignedCategory[] }>('/api/wiki/ai-design-categories', {
    method: 'POST',
    body: JSON.stringify({ kb_title, kb_description }),
  });
}

export function wikiOptimizeDescription(description: string, kb_title?: string) {
  return request<{ description: string }>('/api/wiki/optimize-description', {
    method: 'POST',
    body: JSON.stringify({ description, kb_title: kb_title || '' }),
  });
}

// ====== Chat Sessions 云端持久化 ======
export interface CloudSession {
  id: string; title: string; source_type: "diary" | "wiki";
  kb_id?: string; msgs: any[]; createdAt: number; updatedAt: number;
}

export function chatListSessions() {
  return request<{ sessions: CloudSession[] }>('/api/chat/sessions');
}

export function chatUpsertSessions(sessions: CloudSession[]) {
  return request<{ ok: boolean; count: number }>('/api/chat/sessions', {
    method: 'POST', body: JSON.stringify({ sessions }),
  });
}

export function chatDeleteSession(id: string) {
  return request<{ ok: boolean }>('/api/chat/sessions/' + id, { method: 'DELETE' });
}

// ====== 📡 频道 ↔ 官方知识库（一期）======
export interface ChannelCard { key: string; name: string; icon: string; desc: string; categories: string[]; official: number; mine: number; cover: string }
export interface ChannelItem {
  id: string; channel: string; kind: "article" | "photo"; title: string; title_orig: string; one_line: string; points: string[]; why: string;
  category: string; link: string; source: string; lang: string; image: string; image_credit: string; image_credit_url: string; digest: string; body: string; read_mins: number; channel_name: string;
  official_page_id: string | null; status: string; ts: number; day: string; collected: boolean;
}
export interface ChannelDiaryRef { diary_id: string; date: string; snippet: string }
export interface OfficialPage { id: string; title: string; summary: string; category: string; source_name: string; source_url: string; source_lang: string; cover_url: string; created_at: number; collected: boolean }
export interface MyChannelPage { id: string; title: string; summary: string; category: string; from_official: boolean; source_name: string; source_url: string; cover_url: string; diary_refs: ChannelDiaryRef[]; created_at: number }
export interface KbHead { id: string; title: string; total: number; week: number; diaries?: number; categories: { name: string; count: number }[] }
export function listChannels() { return request<{ channels: ChannelCard[] }>("/api/channels"); }
export function channelFeed(ch: string) { return request<{ channel: Omit<ChannelCard, "official" | "mine" | "cover">; items: ChannelItem[] }>("/api/channels/" + ch); }
export function channelItem(id: string) { return request<{ item: ChannelItem; related: ChannelDiaryRef[]; official: { name: string; category: string } | null }>("/api/channels/item/" + encodeURIComponent(id)); }
export function channelCollect(p: { item_id?: string; page_id?: string }) {
  return request<{ ok: boolean; already?: boolean; page_id: string; kb: { id: string; title: string }; category?: string; title?: string; summary?: string; content?: string; related?: ChannelDiaryRef[] }>(
    "/api/channels/collect", { method: "POST", body: JSON.stringify(p) });
}
export function channelOfficial(ch: string, category?: string) {
  return request<{ kb: KbHead; pages: OfficialPage[] }>("/api/channels/" + ch + "/official" + (category ? "?category=" + encodeURIComponent(category) : ""));
}
export function channelMine(ch: string) { return request<{ kb: KbHead | null; pages: MyChannelPage[]; insight: string }>("/api/channels/" + ch + "/mine"); }
export interface OfficialAskSource { kind: "official"; page_id: string; title: string; summary: string; source_name: string; source_url: string }
export function channelAsk(ch: string, question: string) {
  return request<{ answer: string; sources: OfficialAskSource[] }>("/api/channels/" + ch + "/ask", { method: "POST", body: JSON.stringify({ question }) });
}
// ✨ 今日灵感 · 每天一期（封面主文 + 今日一图 + 一个小知识）
export function inspirationToday(subs: string[]) {
  return request<{ no: number; day: string; degraded: boolean; cover: ChannelItem | null; photo: ChannelItem | null; fact: ChannelItem | null; why: string }>(
    "/api/inspiration/today" + (subs.length ? "?subs=" + encodeURIComponent(subs.join(",")) : ""));
}
// 频道条目是否已升进专栏：{ 频道条目 id: 专栏条目 id }
export function channelPromoted(ids: string[]) {
  return request<{ map: Record<string, string> }>("/api/channels/promoted", { method: "POST", body: JSON.stringify({ ids }) });
}
