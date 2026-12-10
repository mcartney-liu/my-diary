import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../AuthContext";
import { getProfile, patchProfile, submitFeedback, changePassword, type ProfileStats, listMemory, addMemory, editMemory, deleteMemory } from "../api";
import { cachedGet, peek, invalidate } from "../dataCache";
import { polishFeedback, getAiProvider } from "../ai";
import { toast, notify, confirmAsync } from "../uiFeedback";
import TemplateLibrary from "./TemplateLibrary";
import PaperLibrary from "./PaperLibrary";
import WikiTemplatesView from "./WikiTemplatesView";
import Captcha from "./Captcha";
import BottomDock from "./BottomDock";
import platform from "../platform";
import { useLayoutSetting, useIsPc, LAYOUT_LABEL, type LayoutSetting } from "../layoutMode";

interface MemoryItem { id: number; type: string; content: string; confidence: number; status: string; created_at: string; }

declare const __APP_VERSION__: string;

interface ProfileData {
  user: { id: string; email: string; nickname?: string; avatar?: string; identity?: string; interests?: string; onboarding_done?: number };
  profile: { bio?: string; theme?: string; default_mood?: string; daily_goal?: number; remind_enabled?: number; remind_time?: string; font?: string } | null;
  stats: ProfileStats;
}

// 预设头像池（key → 本地图片路径）
const AVATAR_POOL: { key: string; label: string }[] = [
  { key: "avatar-plush", label: "Mint 豆包" },
  { key: "avatar-bunny", label: "垂耳兔" },
  { key: "avatar-cat", label: "橘猫 Wink" },
  { key: "avatar-bear", label: "眼镜熊" },
  { key: "avatar-fox", label: "珊瑚狐狸" },
  { key: "avatar-pink-round", label: "粉色肉球" },
  { key: "avatar-blue-round", label: "蓝色圆豆" },
  { key: "avatar-purple-round", label: "紫梦豆豆" },
];
function avatarSrc(key?: string) {
  if (!key) return "";
  if (key.startsWith("http")) return key;
  return `/avatars/${key}.jpg`;
}
function getAvatarImg(key?: string): string | null {
  if (!key) return null;
  return avatarSrc(key);
}

export default function ProfilePage() {
  const [layout, setLayout] = useLayoutSetting();
  // 电脑版：左栏 个人卡片 + 工具，右栏 统计 / 模板 / 记忆
  const isPc = useIsPc();
  const nav = useNavigate();
  const auth = useAuth();
  // 🔑 首帧优先用缓存：有上一份资料就直接渲染，不再整页「加载中...」
  const [data, setData] = useState<ProfileData | null>(() => peek<ProfileData>("profile") ?? null);
  const [loading, setLoading] = useState(() => peek("profile") === undefined);
  const [error, setError] = useState<string | null>(null);
  const [editingNickname, setEditingNickname] = useState(false);
  const [nicknameInput, setNicknameInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [activeTab, setActiveTab] = useState<"profile" | "memory" | "sources" | "knowledge">("profile");
  const [showAvatarPicker, setShowAvatarPicker] = useState(false);
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [profileSub, setProfileSub] = useState<"templates" | "wikiTemplates" | "papers">("templates");
  const [memories, setMemories] = useState<MemoryItem[]>(() => peek<{ memories?: MemoryItem[] }>("memory:all")?.memories ?? []);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [newMemType, setNewMemType] = useState("fact");
  const [newMemContent, setNewMemContent] = useState("");

  // 反馈弹窗
  const [showFeedback, setShowFeedback] = useState(false);
  const [showChangelog, setShowChangelog] = useState(false);
  const [fbType, setFbType] = useState("suggestion");
  const [fbTitle, setFbTitle] = useState("");
  const [fbContent, setFbContent] = useState("");
  const [fontSetting, setFontSetting] = useState(localStorage.getItem("mydiary_font") || "mix");
  const [showFontPicker, setShowFontPicker] = useState(false);
  const [showSettings, setShowSettings] = useState(false); // ⭐ 齿轮弹出菜单
  // 设置弹窗
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [showThemeModal, setShowThemeModal] = useState(false);
  const [showRemindModal, setShowRemindModal] = useState(false);
  const [showVoiceModal, setShowVoiceModal] = useState(false); // 🎙️ 流式语音识别设置弹窗
  const [showIdentityModal, setShowIdentityModal] = useState(false);
  const [showInterestsModal, setShowInterestsModal] = useState(false);
  const [themeSetting, setThemeSetting] = useState(localStorage.getItem("mydiary_theme") || "forest");
  // 🎙️ 语音识别流式模式（默认关 → Whisper 批量转写，准但等 2-3 秒）
  const [streamingVoice, setStreamingVoice] = useState(
    () => localStorage.getItem("mydiary_streaming_voice") === "1"
  );
  useEffect(() => {
    localStorage.setItem("mydiary_streaming_voice", streamingVoice ? "1" : "0");
  }, [streamingVoice]);
  // 修改密码表单
  const [pwOld, setPwOld] = useState("");
  const [pwNew, setPwNew] = useState("");
  const [pwConfirm, setPwConfirm] = useState("");
  const [pwSubmitting, setPwSubmitting] = useState(false);
  const [pwMsg, setPwMsg] = useState<string | null>(null);
  const [pwCaptcha, setPwCaptcha] = useState("");
  const [pwCaptchaInput, setPwCaptchaInput] = useState("");
  // 每日提醒
  const [remindEnabled, setRemindEnabled] = useState(false);
  const [remindTime, setRemindTime] = useState("21:00");
  // 记忆编辑
  const [editingMemoryId, setEditingMemoryId] = useState<number | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [fbSubmitting, setFbSubmitting] = useState(false);
  const [fbSent, setFbSent] = useState(false);
  // 语音录入
  const [fbRecording, setFbRecording] = useState(false);
  const fbSpeechRef = useRef<any>(null);
  const fbSpeechSupported = typeof (window as any).SpeechRecognition !== "undefined" || typeof (window as any).webkitSpeechRecognition !== "undefined";
  // AI 美化
  const [fbPolishing, setFbPolishing] = useState(false);

  useEffect(() => {
    // ttl: 0 —— 缓存只用于首帧先上屏，资料仍是每次进页面拉最新
    cachedGet<ProfileData>("profile", getProfile as () => Promise<ProfileData>, { ttl: 0 })
      .then(r => setData(r))
      .catch(e => setError(e.message || "加载失败"))
      .finally(() => setLoading(false));
  }, []);

  // ===== 字体切换：fontSetting 变化 → localStorage + html/body[data-font] =====
  // ⚠️ 必须同时设 html 和 body — Tailwind preflight 会给 html 注入 PingFang SC
  useEffect(() => {
    localStorage.setItem("mydiary_font", fontSetting);
    document.documentElement.setAttribute("data-font", fontSetting);
    document.body.setAttribute("data-font", fontSetting);
  }, [fontSetting]);

  // ===== 主题切换 =====
  useEffect(() => {
    localStorage.setItem("mydiary_theme", themeSetting);
    document.documentElement.setAttribute("data-theme", themeSetting);
  }, [themeSetting]);

  // ===== 加载资料后初始化提醒状态 =====
  useEffect(() => {
    if (data?.profile) {
      setRemindEnabled(!!data.profile.remind_enabled);
      setRemindTime(data.profile.remind_time || "21:00");
      // 如果后端存了 theme，覆盖 localStorage
      if (data.profile.theme && data.profile.theme !== themeSetting) {
        setThemeSetting(data.profile.theme);
      }
      // 如果后端存了 font，覆盖 localStorage（换设备同步用）
      // ⚠️ 数据库 font 列默认值是 'hand'：老用户没手动选过也会是 hand。
      //    UI 优化后默认改成 mix（日记手写、界面无衬线），这里一次性把「默认的 hand」迁到 mix；
      //    之后用户自己再选 hand，就按用户的来（mydiary.font.migrated=v1 标记只迁一次）
      let font = data.profile.font;
      if (font === "hand" && localStorage.getItem("mydiary.font.migrated") !== "v1") {
        font = "mix"; patchProfile({ font: "mix" }).catch(() => {});
      }
      try { localStorage.setItem("mydiary.font.migrated", "v1"); } catch {}
      if (font && font !== fontSetting) {
        setFontSetting(font);
      }
    }
  }, [data]);

  // ===== 切换到记忆 tab 时加载 =====
  useEffect(() => {
    if (activeTab !== "memory") return;
    // 有缓存就不转圈；60s 内直接复用上次结果
    setMemoryLoading(peek("memory:all") === undefined);
    cachedGet("memory:all", listMemory, { ttl: 60_000 })
      .then(r => setMemories(r.memories || []))
      .catch(() => setMemories([]))
      .finally(() => setMemoryLoading(false));
  }, [activeTab]);

  // 写操作后强制刷新（跳过缓存），保证刚加/刚改的一定在列表里
  const reloadMemories = async () => {
    const r = await cachedGet("memory:all", listMemory, { ttl: 0, force: true });
    setMemories(r.memories || []);
  };

  const handleAddMemory = async () => {
    if (!newMemContent.trim()) return;
    try {
      await addMemory(newMemType, newMemContent.trim(), 0.8);
      setNewMemContent("");
      await reloadMemories();
    } catch {}
  };

  const handleDeleteMemory = async (id: number) => {
    if (!(await confirmAsync({
      title: "删除这条记忆",
      message: "删除后小麦 下次就不会用上了。",
      confirmText: "删除",
      confirmTone: "danger",
    }))) return;
    try {
      await deleteMemory(id);
      setMemories(prev => prev.filter(m => m.id !== id));
      invalidate("memory:all");
    } catch {}
  };

  const handleLogout = () => {
    void confirmAsync({
      title: "退出登录",
      message: "确定要退出登录吗？退出后需要重新登录才能看到日记。",
      confirmText: "退出",
      confirmTone: "danger",
    }).then((ok) => {
      if (!ok) return;
      auth.logout();
      nav("/", { replace: true });
    });
  };

  const startEditNickname = () => {
    setNicknameInput(data?.user.nickname || "");
    setEditingNickname(true);
  };

  const submitFeedbackNow = async () => {
    if (!fbContent.trim()) return;
    setFbSubmitting(true);
    try {
      await submitFeedback({ type: fbType, title: fbTitle, content: fbContent });
      setFbSent(true);
      setTimeout(() => {
        setShowFeedback(false);
        setFbSent(false);
        setFbTitle("");
        setFbContent("");
        setFbType("suggestion");
      }, 1500);
    } catch (e: any) {
      toast("提交失败: " + (e.message || "网络错误，请稍后再试"), "error");
    } finally {
      setFbSubmitting(false);
    }
  };

  // ===== 反馈语音录入 =====
  const startFbRecording = () => {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) { notify("当前浏览器不支持语音识别，换成手机自带键盘的语音输入试试。", "不能语音输入"); return; }
    const rec = new SR();
    rec.lang = "zh-CN";
    rec.interimResults = true;
    rec.continuous = true;
    let finalText = "";
    rec.onresult = (e: any) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t;
        else interim += t;
      }
      setFbContent((prev) => {
        const base = prev.replace(/\s*(临时:.*)?$/, "");
        return finalText + interim ? finalText + interim : base;
      });
    };
    rec.onerror = (e: any) => {
      console.warn("反馈语音识别错误:", e.error);
      setFbRecording(false);
    };
    rec.onend = () => {
      setFbRecording(false);
    };
    fbSpeechRef.current = rec;
    rec.start();
    setFbRecording(true);
  };
  const stopFbRecording = () => {
    try { fbSpeechRef.current?.stop(); } catch {}
    setFbRecording(false);
  };

  // ===== 反馈 AI 美化（开发视角 bug report）=====
  const runFbPolish = async () => {
    if (!fbContent.trim()) { toast("先写点东西再整理吧"); return; }
    setFbPolishing(true);
    try {
      const polished = await polishFeedback(fbContent, fbType, getAiProvider());
      setFbContent(polished);
      // 自动提取标题：格式是 "标题：xxx" 或 "标题: xxx"
      const titleMatch = polished.match(/^标题[:：]\s*(.+)$/m);
      if (titleMatch) setFbTitle(titleMatch[1].trim());
    } catch (e: any) {
      toast("整理失败: " + (e.message || "试试文字输入吧"), "error");
    } finally {
      setFbPolishing(false);
    }
  };

  const saveNickname = async () => {
    if (!nicknameInput.trim()) { setEditingNickname(false); return; }
    setSaving(true);
    try {
      await patchProfile({ nickname: nicknameInput.trim() });
      setData(d => d ? { ...d, user: { ...d.user, nickname: nicknameInput.trim() } } : d);
      // 同步更新 AuthContext 里的 user
      auth.refresh();
      setEditingNickname(false);
    } catch (e: any) {
      toast("保存失败: " + (e.message || "未知错误"), "error");
    } finally {
      setSaving(false);
    }
  };

  // 根据昵称生成头像 emoji（简单规则）
  const avatarEmoji = (nick: string) => {
    const emojis = ["🌟", "📚", "☕", "🌿", "🎨", "🎵", "🍀", "🌸", "🐱", "🦊", "🐼", "🌈", "✨", "🍁", "🌙"];
    let hash = 0;
    for (let i = 0; i < nick.length; i++) hash = (hash * 31 + nick.charCodeAt(i)) >>> 0;
    return emojis[hash % emojis.length];
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-paper-bg flex items-center justify-center">
        <div className="text-paper-ink2 text-sm">加载中...</div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="min-h-screen bg-paper-bg flex flex-col items-center justify-center gap-4 px-6">
        <div className="text-paper-ink">😢 {error || "加载失败"}</div>
        <button onClick={() => nav(-1)} className="px-4 py-2 rounded-full border border-paper-line bg-paper-surface text-sm">返回</button>
      </div>
    );
  }

  const { user, stats } = data;
  const displayName = user.nickname || user.email.split("@")[0];

  return (
    <div className="min-h-screen bg-paper-bg pb-24">
      {/* 顶部 */}
      <header className="sticky top-0 z-20 backdrop-blur-sm bg-paper-bg/85 border-b border-paper-line/60 header-safe">
        <div className={`mx-auto py-3 flex items-center gap-3 ${isPc ? "max-w-6xl px-6" : "max-w-3xl px-4"}`}>
          <h1 className="text-paper-ink font-semibold text-lg tracking-wide flex-1">我的</h1>
          {/* ⭐ 右上角齿轮按钮 */}
          <div className="relative">
            <button
              onClick={() => setShowSettings(v => !v)}
              title="设置"
              className={`px-2.5 py-1.5 rounded-full border text-sm transition active:scale-95 ${
                showSettings
                  ? "border-paper-accent bg-paper-accent/10 text-paper-ink"
                  : "border-paper-line bg-paper-surface hover:bg-paper-line/50 text-paper-ink"
              }`}
            >
              ⚙️
            </button>

            {/* ⭐ 设置弹出菜单 */}
            {showSettings && (
              <>
                {/* 背景遮罩（点击关闭） */}
                <div className="fixed inset-0 z-30" onClick={() => setShowSettings(false)} />
                {/* 菜单面板 */}
                <div className="absolute right-0 top-full mt-2 w-64 bg-paper-card rounded-card shadow-card border border-paper-line/80 overflow-hidden z-40 animate-fade-up">
                  {/* 设置区 */}
                  <div className="px-4 pt-3 pb-1 text-[10px] font-medium tracking-wider uppercase text-paper-ink3">⚙️ 设置</div>
                  <button
                    onClick={() => { setShowSettings(false); setShowFontPicker(true); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>🖋️</span>
                    <span className="flex-1 text-left">字体样式</span>
                    <span className="text-xs text-paper-ink2">
                      {fontSetting === "mix" ? "日记手写" : fontSetting === "hand" ? "全手写" : fontSetting === "pen" ? "钢笔中文" : "系统默认"}
                    </span>
                    <span className="text-paper-ink3">›</span>
                  </button>
                  {/* 🖥️ 界面布局：自动 / 电脑版 / 手机版（存本机） */}
                  <div className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink">
                    <span>🖥️</span>
                    <span className="flex-1 text-left">界面布局</span>
                    <div className="flex p-0.5 rounded-full bg-paper-line/40">
                      {(["auto", "pc", "mobile"] as LayoutSetting[]).map((k) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => setLayout(k)}
                          className={`h-6 px-2 rounded-full text-xs transition ${layout === k ? "bg-paper-card text-paper-ink font-medium shadow-sm" : "text-paper-ink2"}`}
                        >{LAYOUT_LABEL[k]}</button>
                      ))}
                    </div>
                  </div>
                  <button
                    onClick={() => { setShowSettings(false); setShowThemeModal(true); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>🎨</span>
                    <span className="flex-1 text-left">主题色</span>
                    <span className="text-xs text-paper-ink2">
                      {themeSetting === "paper" ? "纸笺" : themeSetting === "forest" ? "墨林" : themeSetting === "moon" ? "月白" : themeSetting === "glass" ? "玻璃" : "纸笺"}
                    </span>
                    <span className="text-paper-ink3">›</span>
                  </button>
                  <button
                    onClick={() => { setShowSettings(false); setShowRemindModal(true); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>🔔</span>
                    <span className="flex-1 text-left">每日提醒</span>
                    <span className="text-xs text-paper-ink2">
                      {remindEnabled ? `已开启 ${remindTime}` : "未开启"}
                    </span>
                    <span className="text-paper-ink3">›</span>
                  </button>
                  {/* 🎙️ 流式语音识别 — 按钮风格（跟每日提醒一致） */}
                  <button
                    onClick={() => setShowVoiceModal(true)}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>🎙️</span>
                    <span className="flex-1 text-left">语音识别</span>
                    <span className="text-xs text-paper-ink2">
                      {streamingVoice ? "边说边出字" : "录完再转"}
                    </span>
                    <span className="text-paper-ink3">›</span>
                  </button>
                  <button
                    onClick={() => { setShowSettings(false); setShowIdentityModal(true); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>👤</span>
                    <span className="flex-1 text-left">我的身份</span>
                    <span className="text-xs text-paper-ink2">
                      {(() => {
                        const map: Record<string, string> = { student: "学生", worker: "职场人", creative: "创作者", parent: "家长", freelancer: "自由职业", other: "其他" };
                        return map[data?.user?.identity || ""] || "未设置";
                      })()}
                    </span>
                    <span className="text-paper-ink3">›</span>
                  </button>
                  <button
                    onClick={() => { setShowSettings(false); setShowInterestsModal(true); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>💡</span>
                    <span className="flex-1 text-left">我的兴趣</span>
                    <span className="text-xs text-paper-ink2">
                      {(() => {
                        try {
                          const arr = JSON.parse(data?.user?.interests || "[]");
                          return arr.length ? `${arr.length} 项` : "未设置";
                        } catch { return "未设置"; }
                      })()}
                    </span>
                    <span className="text-paper-ink3">›</span>
                  </button>
                  <button disabled className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink3 cursor-not-allowed">
                    <span>📤</span>
                    <span className="flex-1 text-left">导出数据</span>
                    <span className="text-[10px]">即将上线</span>
                  </button>
                  <button
                    onClick={() => { setShowSettings(false); setShowPasswordModal(true); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>🔐</span>
                    <span className="flex-1 text-left">修改密码</span>
                    <span className="text-paper-ink3">›</span>
                  </button>
                  <button
                    onClick={() => {
                      setShowSettings(false);
                      try { localStorage.removeItem("mydiary.has_seen_tour"); } catch {}
                      nav("/");
                    }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>🧭</span>
                    <span className="flex-1 text-left">查看新手指引</span>
                    <span className="text-paper-ink3">›</span>
                  </button>

                  {/* 分隔线 */}
                  <div className="border-t border-paper-line/60 my-1" />

                  {/* 关于区 */}
                  <div className="px-4 pt-2 pb-1 text-[10px] font-medium tracking-wider uppercase text-paper-ink3">💬 关于</div>
                  <button
                    onClick={() => { setShowSettings(false); setShowChangelog(true); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>ℹ️</span>
                    <span className="flex-1 text-left">版本 v{__APP_VERSION__}</span>
                    <span className="text-xs text-paper-accent">更新记录</span>
                  </button>
                  <button
                    onClick={() => { setShowSettings(false); setShowFeedback(true); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-sm text-paper-ink hover:bg-paper-surface transition"
                  >
                    <span>❤️</span>
                    <span className="flex-1 text-left">反馈与建议</span>
                    <span className="text-paper-ink3">›</span>
                  </button>

                  {/* 退出登录：移动端习惯位置是「设置」最底部，红色危险项，而不是常驻在页面正文里 */}
                  <div className="border-t border-paper-line/60 my-1" />
                  <button
                    onClick={() => { setShowSettings(false); handleLogout(); }}
                    className="w-full flex items-center justify-center gap-2 px-4 py-3 text-sm font-medium text-red-600 hover:bg-red-50 transition"
                  >
                    <span>🚪</span>
                    <span>退出登录</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      <main className={isPc ? "max-w-6xl mx-auto px-6 pt-5 pb-10 grid grid-cols-[360px_minmax(0,1fr)] gap-5 items-start animate-fade-up" : "max-w-3xl mx-auto px-4 pt-5 space-y-5 animate-fade-up"}>
        <div className={isPc ? "space-y-5 min-w-0 sticky top-20" : "space-y-5"}>
        {/* 用户卡片 */}
        <section className="bg-paper-card rounded-card shadow-card border border-paper-line/50 p-5">
          <div className="flex items-center gap-4">
            {/* 头像 */}
            <button
              onClick={() => setShowAvatarPicker(true)}
              className="relative group w-16 h-16 rounded-full bg-gradient-to-br from-amber-100 to-paper-surface border-2 border-paper-line/60 overflow-hidden shadow-soft transition active:scale-95"
              title="点击更换头像"
            >
              {getAvatarImg(data.user.avatar) ? (
                <img src={avatarSrc(data.user.avatar)} alt="头像" className="w-full h-full object-contain" />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-3xl">{avatarEmoji(displayName)}</div>
              )}
              <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition">
                <span className="text-white text-[10px] font-medium">换头像</span>
              </div>
            </button>

            {/* 昵称 + 邮箱 */}
            <div className="flex-1 min-w-0">
              {editingNickname ? (
                <div className="flex items-center gap-2">
                  <input
                    autoFocus
                    value={nicknameInput}
                    onChange={e => setNicknameInput(e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter") saveNickname(); if (e.key === "Escape") setEditingNickname(false); }}
                    maxLength={20}
                    className="flex-1 px-2 py-1 rounded-md border border-paper-line bg-paper-surface text-paper-ink text-lg font-semibold focus:outline-none focus:border-paper-accent"
                  />
                  <button
                    onClick={saveNickname}
                    disabled={saving}
                    className="px-3 py-1 rounded-full bg-paper-ink text-paper-bg text-xs font-medium disabled:opacity-50"
                  >
                    {saving ? "保存中..." : "保存"}
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <h2 className="text-paper-ink text-xl font-semibold truncate">{displayName}</h2>
                  <button
                    onClick={startEditNickname}
                    title="编辑昵称"
                    className="text-paper-ink3 hover:text-paper-accent text-sm transition"
                  >
                    ✏️
                  </button>
                </div>
              )}
              <p className="text-paper-ink2 text-sm mt-0.5 truncate">{user.email}</p>
            </div>
          </div>
        </section>

        {/* 🧰 工具：记账、计划、纪念日、胶囊、标签、书柜、回收站统一放这里（信息架构第 1 批） */}
        <section className="rounded-2xl bg-paper-card border border-paper-line/70 shadow-card px-4 py-3">
          <div className="text-xs font-medium text-paper-ink2 mb-2">🧰 工具</div>
          <div className="grid grid-cols-4 gap-2">
            {[
              { icon: "💰", label: "记账", path: "/finance" },
              { icon: "🎯", label: "计划", path: "/plans" },
              { icon: "🎈", label: "纪念日", path: "/milestones" },
              { icon: "🫧", label: "时光胶囊", path: "/capsule" },
              { icon: "🏷️", label: "标签", path: "/tags" },
              { icon: "📚", label: "书柜", path: "/shelf" },
              { icon: "📚", label: "知识库", path: "/collections" },
              { icon: "🗑️", label: "回收站", path: "/trash" },
            ].map((q) => (
              <button key={q.path} type="button" onClick={() => nav(q.path)}
                className="flex flex-col items-center gap-1 py-2 rounded-xl hover:bg-paper-surface active:scale-95 transition">
                <span className="text-xl leading-none">{q.icon}</span>
                <span className="text-[11px] text-paper-ink2">{q.label}</span>
              </button>
            ))}
          </div>
        </section>

        </div>
        <div className={isPc ? "space-y-5 min-w-0" : "space-y-5"}>
        {/* Tab bar — 资料 / 知识已并入「回忆 → 知识」 */}
        <div className="flex gap-1 p-1 bg-paper-card rounded-card shadow-card border border-paper-line/50">
          {[
            { k: "profile", label: "👤 个人" },
            { k: "memory", label: "🧠 记忆" },
          ].map((t) => (
            <button
              key={t.k}
              onClick={() => setActiveTab(t.k as any)}
              className={`flex-1 py-2 rounded-md text-sm transition ${
                activeTab === t.k ? "bg-paper-card shadow-sm text-paper-ink font-medium" : "text-paper-ink2"
              }`}
            >{t.label}</button>
          ))}
        </div>

        {activeTab === "profile" && (
        <>
        {/* 统计卡片 */}
        <section className="bg-paper-card rounded-card shadow-card border border-paper-line/50 p-5">
          <h3 className="text-paper-ink2 text-xs font-medium tracking-wider uppercase mb-4">📊 写作统计</h3>
          <div className="grid grid-cols-3 gap-3">
            <StatTile label="总篇日记" value={stats.total_diaries.toString()} />
            <StatTile label="连续天数" value={stats.streak_days.toString()} suffix="天" />
            <StatTile label="累计字数" value={formatNumber(stats.total_words)} />
          </div>
        </section>

        {/* 模板 & 范本 & 信纸 — 内嵌 toggle */}
        <section className="bg-paper-card rounded-card shadow-card border border-paper-line/50 p-5">
          <div className="flex gap-1 mb-4 bg-paper-surface rounded-lg p-1 border border-paper-line/50 w-fit">
            <button
              onClick={() => setProfileSub("templates")}
              className={`px-3 py-1 rounded-md text-sm transition ${
                profileSub === "templates" ? "bg-paper-card shadow-sm text-paper-ink font-medium" : "text-paper-ink2"
              }`}
            >📝 模板</button>
            <button
              onClick={() => setProfileSub("papers")}
              className={`px-3 py-1 rounded-md text-sm transition ${
                profileSub === "papers" ? "bg-paper-card shadow-sm text-paper-ink font-medium" : "text-paper-ink2"
              }`}
            >🎨 信纸</button>
            <button
              onClick={() => setProfileSub("wikiTemplates")}
              className={`px-3 py-1 rounded-md text-sm transition ${
                profileSub === "wikiTemplates" ? "bg-paper-card shadow-sm text-paper-ink font-medium" : "text-paper-ink2"
              }`}
            >📋 范本</button>
          </div>
          {profileSub === "templates" ? <TemplateLibrary /> : profileSub === "papers" ? <PaperLibrary /> : <WikiTemplatesView />}
        </section>
        </>)}

        {activeTab === "memory" && (
          <section className="bg-paper-card rounded-card shadow-card border border-paper-line/50 p-5 space-y-4">
            {/* 标题 */}
            <div>
              <h3 className="text-paper-ink2 text-xs font-medium tracking-wider uppercase">🧠 我的记忆</h3>
              <p className="text-paper-ink3 text-xs mt-1">小麦 会记住这些，下次自动用上</p>
            </div>

            {/* 手动加一条 */}
            <div className="border border-paper-line/60 rounded-xl p-3 space-y-2">
              <div className="flex gap-2">
                <select
                  value={newMemType}
                  onChange={e => setNewMemType(e.target.value)}
                  className="px-2 py-1.5 rounded-lg border border-paper-line bg-paper-card text-xs text-paper-ink focus:outline-none focus:border-paper-ink/40"
                >
                  <option value="preference">偏好 💫</option>
                  <option value="profile">个人 📋</option>
                  <option value="fact">事实 📌</option>
                  <option value="task">待办 ✅</option>
                  <option value="interest">兴趣 🎨</option>
                </select>
                <input
                  value={newMemContent}
                  onChange={e => setNewMemContent(e.target.value)}
                  placeholder="记住一件事，比如：我讨厌加班"
                  className="flex-1 px-3 py-1.5 rounded-lg border border-paper-line bg-paper-card text-sm text-paper-ink focus:outline-none focus:border-paper-ink/40"
                  onKeyDown={e => { if (e.key === "Enter") handleAddMemory(); }}
                />
                <button
                  onClick={handleAddMemory}
                  disabled={!newMemContent.trim()}
                  className="px-3 py-1.5 rounded-lg bg-paper-ink text-paper-bg text-sm disabled:opacity-40"
                >添加</button>
              </div>
            </div>

            {/* 记忆列表 */}
            {memoryLoading ? (
              <div className="text-center text-paper-ink3 text-sm py-6">加载中…</div>
            ) : memories.length === 0 ? (
              <div className="text-center text-paper-ink3 text-sm py-8 border border-dashed border-paper-line/60 rounded-xl">
                还没有记忆 🌱 和小麦聊几次天，它会自动记住重要的事
              </div>
            ) : (
              <div className="space-y-2">
                {memories.map(m => {
                  const isEditing = editingMemoryId === m.id;
                  return (
                  <div key={m.id} className="border border-paper-line/60 rounded-xl p-3 hover:border-paper-ink/30 transition group">
                    {isEditing ? (
                      <div className="space-y-2">
                        <textarea
                          value={editingContent}
                          onChange={e => setEditingContent(e.target.value)}
                          rows={2}
                          className="w-full px-2 py-1.5 rounded-lg border border-paper-line bg-paper-surface text-paper-ink text-sm focus:outline-none focus:border-paper-accent resize-none"
                          autoFocus
                        />
                        <div className="flex gap-2 justify-end">
                          <button
                            onClick={() => setEditingMemoryId(null)}
                            className="text-xs text-paper-ink3 hover:text-paper-ink transition px-2 py-1"
                          >取消</button>
                          <button
                            onClick={async () => {
                              if (!editingContent.trim()) return;
                              try {
                                await editMemory(m.id, editingContent.trim());
                                setEditingMemoryId(null);
                                setEditingContent("");
                                // 刷新记忆列表（跳过缓存）
                                await reloadMemories();
                              } catch (e) { toast("保存失败：" + (e as Error).message, "error"); }
                            }}
                            className="text-xs text-paper-card bg-paper-accent hover:opacity-90 transition px-3 py-1 rounded-md"
                          >保存</button>
                        </div>
                      </div>
                    ) : (
                    <>
                    <div className="flex items-start gap-2">
                      <span className={`text-[10px] px-1.5 py-0.5 rounded-md font-medium shrink-0 ${
                        m.type === "preference" ? "bg-paper-surface text-amber-700" :
                        m.type === "profile"    ? "bg-blue-100 text-blue-700" :
                        m.type === "task"       ? "bg-green-100 text-green-700" :
                        m.type === "interest"   ? "bg-pink-100 text-pink-700" :
                                                  "bg-paper-surface text-paper-ink2"
                      }`}>
                        {m.type === "preference" ? "偏好" : m.type === "profile" ? "个人" : m.type === "task" ? "待办" : m.type === "interest" ? "兴趣" : "事实"}
                      </span>
                      <span className="flex-1 text-sm text-paper-ink leading-relaxed">{m.content}</span>
                      <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition">
                        <button
                          onClick={() => { setEditingMemoryId(m.id); setEditingContent(m.content); }}
                          className="text-paper-ink3 hover:text-paper-accent text-xs transition"
                          title="编辑这条记忆"
                        >✏️</button>
                        <button
                          onClick={() => handleDeleteMemory(m.id)}
                          className="text-paper-ink3 hover:text-red-500 text-xs transition"
                          title="删除这条记忆"
                        >🗑️</button>
                      </div>
                    </div>
                    <div className="mt-1.5 text-[10px] text-paper-ink3">
                      置信度 {Math.round(m.confidence * 100)}% · {new Date(m.created_at).toLocaleDateString()}
                    </div>
                    </>
                    )}
                  </div>
                  );
                })}
              </div>
            )}
          </section>
        )}



        <p className="text-center text-paper-ink3 text-xs pt-2">
          MyDiary · 纸风格日记 · Powered by Cloudflare
        </p>
        </div>
      </main>

      {/* 📮 反馈弹窗 */}
      {showFeedback && (
        <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => !fbSubmitting && setShowFeedback(false)}>
          <div
            className="bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-md border border-paper-line animate-slide-up"
            onClick={e => e.stopPropagation()}
          >
            {fbSent ? (
              <div className="p-8 text-center">
                <div className="text-5xl mb-3">🎉</div>
                <div className="text-paper-ink font-semibold text-lg">提交成功！</div>
                <div className="text-paper-ink2 text-sm mt-1">感谢你的反馈，我会认真看的～</div>
              </div>
            ) : (
              <>
                <div className="px-5 pt-5 pb-3 flex items-center justify-between border-b border-paper-line">
                  <h3 className="text-paper-ink font-semibold text-lg">💬 反馈与建议</h3>
                  <button
                    onClick={() => !fbSubmitting && setShowFeedback(false)}
                    disabled={fbSubmitting}
                    className="text-paper-ink3 hover:text-paper-ink text-2xl leading-none w-8 h-8 flex items-center justify-center rounded-full hover:bg-paper-surface transition disabled:opacity-30"
                  >
                    ×
                  </button>
                </div>

                <div className="p-5 space-y-4">
                  {/* 类型选择 */}
                  <div>
                    <label className="text-paper-ink2 text-xs font-medium">类型</label>
                    <div className="flex gap-2 mt-1.5">
                      {[
                        { v: "suggestion", label: "💡 建议" },
                        { v: "bug",        label: "🐛 Bug" },
                        { v: "other",      label: "📝 其他" },
                      ].map(o => (
                        <button
                          key={o.v}
                          onClick={() => setFbType(o.v)}
                          className={[
                            "px-3 py-1.5 rounded-full text-sm border transition",
                            fbType === o.v
                              ? "bg-paper-ink text-paper-bg border-paper-ink"
                              : "bg-paper-surface text-paper-ink2 border-paper-line hover:border-paper-ink3",
                          ].join(" ")}
                        >
                          {o.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 标题（可选） */}
                  <div>
                    <label className="text-paper-ink2 text-xs font-medium">标题（可选）</label>
                    <input
                      value={fbTitle}
                      onChange={e => setFbTitle(e.target.value)}
                      maxLength={50}
                      placeholder="简短描述一下..."
                      className="w-full mt-1.5 px-3 py-2 rounded-lg border border-paper-line bg-paper-surface text-paper-ink focus:outline-none focus:border-paper-accent"
                    />
                  </div>

                  {/* 内容 */}
                  <div>
                    <label className="text-paper-ink2 text-xs font-medium">详细描述</label>
                    <textarea
                      value={fbContent}
                      onChange={e => setFbContent(e.target.value)}
                      maxLength={2000}
                      rows={5}
                      placeholder="遇到了什么问题？或者有什么好想法？"
                      className="w-full mt-1.5 px-3 py-2 rounded-lg border border-paper-line bg-paper-surface text-paper-ink focus:outline-none focus:border-paper-accent resize-none"
                    />
                    <div className="text-right text-paper-ink3 text-xs mt-1">{fbContent.length}/2000</div>
                    {/* 语音录入 + AI 整理 */}
                    <div className="flex gap-2 mt-2">
                      {fbSpeechSupported ? (
                        <button
                          onClick={fbRecording ? stopFbRecording : startFbRecording}
                          disabled={fbPolishing}
                          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs border transition ${
                            fbRecording
                              ? "bg-red-500 text-white border-red-500 animate-pulse"
                              : "bg-paper-surface text-paper-ink2 border-paper-line hover:border-paper-accent"
                          } disabled:opacity-40`}
                        >
                          {fbRecording ? "⏹️ 停止录音" : "🎙️ 语音录入"}
                        </button>
                      ) : null}
                      <button
                        onClick={runFbPolish}
                        disabled={!fbContent.trim() || fbPolishing}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs border border-paper-line bg-paper-surface text-paper-ink2 hover:border-paper-accent transition disabled:opacity-40"
                      >
                        {fbPolishing ? "✨ 整理中..." : "✨ 整理成反馈报告"}
                      </button>
                    </div>
                  </div>

                  {/* 提交按钮 */}
                  <button
                    onClick={submitFeedbackNow}
                    disabled={!fbContent.trim() || fbSubmitting}
                    className="w-full py-3 rounded-card bg-paper-ink text-paper-bg font-medium hover:bg-paper-ink/90 transition active:scale-[0.98] disabled:opacity-40"
                  >
                    {fbSubmitting ? "提交中..." : "提交反馈"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 📋 版本更新记录弹窗 */}
      {showChangelog && (
        <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setShowChangelog(false)}>
          <div
            className="bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-md border border-paper-line animate-slide-up max-h-[85vh] flex flex-col"
            onClick={e => e.stopPropagation()}
          >
            <div className="px-5 pt-5 pb-3 flex items-center justify-between border-b border-paper-line shrink-0">
              <h3 className="text-paper-ink font-semibold text-lg">📋 更新记录</h3>
              <button
                onClick={() => setShowChangelog(false)}
                className="text-paper-ink3 hover:text-paper-ink text-2xl leading-none w-8 h-8 flex items-center justify-center rounded-full hover:bg-paper-surface transition"
              >×</button>
            </div>
            <div className="px-5 py-4 overflow-y-auto text-sm text-paper-ink space-y-4">
     {/* === v0.5.17 当前版本（高亮） === */}
              <div>
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-accent">v0.5.17</span>
                  <span className="text-paper-ink3 text-xs">2026年11月18日</span>
                  <span className="text-[10px] px-1.5 py-0.5 bg-paper-accent/10 text-paper-accent rounded">最新</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">⚡ 性能优化</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>🚀 <b>页面秒开：缓存层</b> — 日历/模板库/记忆/里程碑等页面首次加载后，再次进入直接秒出，不再整屏「加载中」；同事 Doubao 加的内存缓存 + stale-while-revalidate</li>
                    <li>🔄 <b>切回前台只刷一次</b> — 从别的 App 切回来时，之前 visibilitychange + focus 会成对触发导致 2–3 次全量拉取；现在 30 秒节流 + 并发去重，同一时刻最多一次</li>
                  </ul>
                </div>
              </div>
     {/* === v0.5.16 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.16</span>
                  <span className="text-paper-ink3 text-xs">2026年11月18日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">⚡ 优化</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>✍️ <b>编辑器流畅度大幅提升</b> — 长日记里敲一个字不再卡顿；之前每打一个字，编辑器里所有日记块都会一起重渲染（20+ 块的日记等于每秒几十次），现在只重渲染你正在编辑的那一行；同事 Doubao 帮忙抽的 memo 组件，体感明显顺滑</li>
                  </ul>
                </div>
              </div>
     {/* === v0.5.15 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.15</span>
                  <span className="text-paper-ink3 text-xs">2026年10月30日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">✨ 新功能</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>🌾 <b>演示模式 · 免注册逛本子</b> — WorkBuddy 1024 大赛投稿特别版；登录页底部加了「🌾 先逛逛 · 演示模式」按钮，点一下直接进主界面，看到 5 条精心准备的示例日记（记账/读书笔记/倒计时/心情/感恩），每条都有壁纸；所有数据每天中午自动重置，不脏</li>
                    <li>🚫 <b>演示态顶部提示条</b> — 演示账号登录后，顶部挂一条可关闭的琥珀色小横幅：「🌾 当前是演示账号哦，所有数据每天都会重置；用邮箱注册一下，拥有你自己的专属小本子～」，小麦口吻，不出现 AI 字样</li>
                  </ul>
                </div>
              </div>
     {/* === v0.5.14 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.14</span>
                  <span className="text-paper-ink3 text-xs">2026年10月26日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎨 优化</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>📋 <b>底部导航「写日记」→「日记」</b> — 点进去不再直接进编辑器，先看到你所有日记的清单（按日期分组、支持搜索和心情筛选），右下角有 + 按钮新建日记；想快速写日记，底部那个 🎤 语音快记按钮随时可用</li>
                    <li>💬 <b>小麦问答操作按钮改扁平文字条</b> — 之前胶囊气泡样式跟推荐问题气泡长得一样，分不清哪个是操作哪个是推荐；现在改成灰色文字 + icon 的扁平按钮，跟内容气泡、推荐气泡视觉上明显区分开</li>
                    <li>⚡ <b>首屏字体加载减半</b> — 手写中文/英文字体从 TTF 换成 WOFF2，总负载从 6.2MB 减到 3.4MB，打开更快</li>
                  </ul>
                </div>
              </div>
     {/* === v0.5.13 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.13</span>
                  <span className="text-paper-ink3 text-xs">2026年10月15日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎨 优化</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>🎙️ <b>语音识别体验全面升级</b> — 换成小麦自己的 AI 识别引擎，iPhone / 安卓 / Chrome 三端统一可用，准确率更高还自动加标点，录完等 2-3 秒就出字；语音识别设置也改成了跟主题色、我的身份一样的弹窗点选，两个模式一目了然</li>
                    <li>📋 <b>底部导航图标垂直排列</b> — 写日记 / 书柜 / 我的三个 tab 改成图标在上、文字在下，更整齐</li>
                    <li>🎯 <b>语音会计说啥是啥</b> — 对着语音会计说"今天11点修手机、13点到14点开会"，老老实实生成待办清单，不会再冒出奇怪的收支条目</li>
                    <li>🔍 <b>知识库问答更老实</b> — 问一个知识库里没有的问题，现在会直接说"暂时没有"，不会硬扯</li>
                    <li>👤 <b>账号切换更干净</b> — 登出换号后，每个账号的日记互相隔离，不会串了</li>
                  </ul>
                </div>
              </div>
     {/* === v0.5.12 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.12</span>
                  <span className="text-paper-ink3 text-xs">2026年10月13日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎉 新功能</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>✨ <b>小麦问答：气泡点击浮出操作菜单</b> — 知识 / 日记 tab 的每条小麦回答点一下就弹出操作菜单：🔄 重新回答（用原问题再问一遍）、📥 汇入知识库（知识 tab）或存入日记（日记 tab，自动匹配模板）、🗑️ 删除这条回答；默认隐藏不占位，想操作才出现</li>
                    <li>✨ <b>知识 tab 收集功能完整上线</b> — 之前的"帮我收集"从顶部开关改成对话内气泡，点一下弹出两个选项：⚡ 直接收集体自动联网查找资料、✏️ 插入到输入框自己改好再发；小麦回答后底部常驻 4 个气泡，前 3 个是小麦根据当前话题推荐的后续问题，最后一个永远是收集入口</li>
                    <li>✨ <b>联网查询开关移到输入框旁</b> — 之前每条小麦回答底部都有"联网重试 / 仅本地重试"按钮，状态和功能混在一起；现在统一成输入框旁的🌐图标（会话级），灰色=仅用知识库/日记回答，点亮蓝色=联网搜索补充资料；知识 tab 和日记 tab 都能用</li>
                  </ul>
                  <div><b className="text-paper-ink">🎨 优化</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>📋 <b>知识库页面引用弹窗显示</b> — 小麦回答里的 [[页面名]] 链接之前点了会跳到知识库 tab，返回时要重新切回来；现在点了直接弹出详情面板，看完关掉就回到问答界面，原来的对话状态完全不变</li>
                    <li>📝 <b>小麦气泡底部纯状态展示</b> — 小麦回答底部之前是"🔎 联网搜索回答 + 🔒 仅本地重试"，一个状态标签混着一个功能按钮，用户看不懂；现在只剩纯状态，一眼知道这条回答是怎么来的</li>
                    <li>✏️ <b>写日记润色/改写更干净</b> — 之前点"帮我润色"，小麦会先分析你的写作风格、再给建议、最后才给润色版，还带一堆前言；现在润色/改写/精简类请求小麦直接输出改造后的文本，干净利落</li>
                  </ul>
                </div>
              </div>
     {/* === v0.5.11 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.11</span>
                  <span className="text-paper-ink3 text-xs">2026年10月11日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎉 新功能</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>✨ <b>一键创建知识库</b> — 不用再填繁琐表单了，跟小麦说一句话就能建好知识库；两个入口任选：①「我的 → 知识库」页面 → 点新建 → 填名字和用途 → 点「✨ 小麦创建」按钮；②首页小麦问答 → 切到🌳知识 tab → 下拉选「🆕 + 创建知识库」；比如跟小麦说「路亚笔记，记录钓鱼经验和装备评测」，小麦自动帮你优化说明 → 建知识库 → 设计分类 → 每个分类配好模板，一条龙搞定</li>
                    <li>☁️ <b>小麦会话云端同步</b> — 之前会话历史只存在本地浏览器，清缓存 / 换设备就没了；现在所有小麦对话自动同步到云端，换设备后历史自动恢复，完全自动不用手动备份</li>
                  </ul>
                  <div><b className="text-paper-ink">🎨 优化</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>📋 <b>历史对话体验优化</b> — 切 tab / 切知识库反复切换不会再堆一堆空会话；历史抽屉标题上的数字和实际数量一致；选了某个知识库后，历史里这个知识库的分组自动置顶</li>
                  </ul>
                  <div><b className="text-paper-ink">🐛 Bug 修复</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>🔧 <b>所有弹窗不居中</b> — 弹窗没挂到页面顶层被父级裁剪，统一用 createPortal 挂到 body</li>
                  </ul>
                </div>
              </div>
     {/* === v0.5.10 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.10</span>
                  <span className="text-paper-ink3 text-xs">2026年10月09日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎉 新功能</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>📚 <b>书架：日记变成书来读</b> — 所有日记自动按模板分组，每本日记就是一本书；3D 翻书效果，正面写完翻过来背面接，像真的在翻日记本；窄屏自动变成单页模式，左右滑动翻页</li>
                    <li>🤖 <b>写日记时的小麦辅助</b> — 底部工具栏新增小麦按钮，写日记时点一下就能让小麦帮忙；4 个快捷建议：帮我润色、起个标题、写个结尾、来句名言；小麦给的建议一键贴到日记里，前面带"小麦建议"标识</li>
                  </ul>
                </div>
              </div>
              {/* === v0.5.9 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.9</span>
                  <span className="text-paper-ink3 text-xs">2026年10月08日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <ul className="list-disc pl-5 space-y-1">
                    <li>✨ <b>新手引导</b> — 第一次打开会引导你完成基本设置（身份 / 兴趣 / 欢迎）</li>
                    <li>👤 <b>底部导航「我的」tab 用头像</b> — 不再是 emoji，显示你上传的头像</li>
                    <li>📂 <b>资料 tab 内嵌个人资料</b> — 不用跳页面，直接在资料列表下面看到自己的资料卡片</li>
                  </ul>
                </div>
              </div>
              {/* === v0.5.8 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.8</span>
                  <span className="text-paper-ink3 text-xs">2026年10月07日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <ul className="list-disc pl-5 space-y-1">
                    <li>📚 <b>语文阅读理解知识库</b> — 新增语文 / 数学官方知识库预设，帮你快速开始</li>
                    <li>💬 <b>Modal 基础组件</b> — 统一的弹窗组件，后续各种弹窗都复用</li>
                    <li>🔍 <b>汇入前匹配度预检</b> — 汇入资料前先预检匹配度，避免重复汇入</li>
                    <li>📝 <b>模板切换不覆盖已保存日记</b> — 切换模板时已保存的日记不会被覆盖</li>
                  </ul>
                </div>
              </div>
              {/* === v0.5.7 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.7</span>
                  <span className="text-paper-ink3 text-xs">2026年10月06日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <ul className="list-disc pl-5 space-y-1">
                    <li>🍚 <b>全局 "AI" 替换为 "小麦"</b> — 用户可见的所有 "AI" 字样全部改成「小麦」，更有温度</li>
                  </ul>
                </div>
              </div>
              {/* === v0.5.6 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.6</span>
                  <span className="text-paper-ink3 text-xs">2026年10月05日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <ul className="list-disc pl-5 space-y-1">
                    <li>🎨 <b>Onboarding 引导卡升级</b> — 新手引导第二步改成温暖卡片，更有温度</li>
                    <li>🏷️ <b>身份 / 兴趣设置入口</b> — 「我的」页面加了身份和兴趣的快速编辑入口，统一交互</li>
                    <li>⏳ <b>启动转圈防主界面闪</b> — bootLoading 期间不渲染主界面，加了个转圈 loading</li>
                  </ul>
                </div>
              </div>
              {/* === v0.5.5 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.5</span>
                  <span className="text-paper-ink3 text-xs">2026年10月04日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <ul className="list-disc pl-5 space-y-1">
                    <li>🎁 <b>官方知识库上线</b> — 预先配置好多个官方知识库（语文阅读理解、数学等），直接就能用</li>
                    <li>🖼️ <b>3D 头像</b> — 用户头像升级成有立体感的卡片</li>
                    <li>🗑️ <b>实体删除</b> — 知识库里的实体可以删除了</li>
                    <li>🔧 <b>汇入前置匹配度预检</b> — 汇入资料前先检查匹配度，避免重复</li>
                  </ul>
                </div>
              </div>
              {/* === v0.5.4（变灰） === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.4</span>
                  <span className="text-paper-ink3 text-xs">2026年09月29日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">📌 知识库排序 & 数据一致性修复</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>📚 <b>知识库按更新时间排序</b> — 卡片/列表/图谱三种视图统一按更新时间排，最近有汇入或编辑的知识库自动冒泡到最上</li>
                    <li>🛡️ <b>DB 触发器兜底</b> — 新增 3 个 SQLite 触发器，以后任何 page 的增删改都会自动维护 KB 排序</li>
                    <li>🔧 <b>Prod DB 官方分类同步</b> — 修复生产环境比测试环境少 11 个官方分类的漂移问题（健康档案、学习笔记、读书观影、播客）</li>
                  </ul>
                </div>
              </div>
              {/* === v0.5.3 === */}
              <div>
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.3</span>
                  <span className="text-paper-ink3 text-xs">2026年09月29日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎨 知识库 UI 界面重构</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>📚 <b>双视图切换</b> — 知识库新增🗂️卡片 / 📋列表 / 🌐图谱三种浏览方式，随时切换</li>
                    <li>📁 <b>个人知识库图标区分</b> — 官方知识库用🎁，自己建的用📁文件夹图标，一眼分清</li>
                    <li>🔗 <b>实体详情页统一复用</b> — 卡片和列表模式点实体都弹出完整详情（Markdown/编辑/反链/出链/双链跳转），不再两套 UI</li>
                    <li>✨ <b>录入资料小麦 标题方式优化</b> — 标题不再被小麦 直接占满，改为下方"💡 小麦 建议 — 点一下应用"，用户可以主动选也可以自己输入</li>
                    <li>🛡️ <b>链接一致性修复</b> — 后端 wiki_links 加唯一索引，链接只从 content 里真实的 `[[双链]]` 提取，不再出现重复链接或"原文上下文未找到"</li>
                  </ul>
                </div>
              </div>
              {/* === v0.5.2 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.5.2</span>
                  <span className="text-paper-ink3 text-xs">2026年09月29日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎉 新功能</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>💬 <b>日记知识库改名为「小麦」</b> — 原 v0.4.0 新增的「日记知识库」正式更名为「💬 小麦」，多会话管理 / 历史抽屉 / 自动保存全部保留，功能不变</li>
                    <li>🧠 <b>小麦会记住你了 — 长期记忆系统</b> — 聊天时提到自己的事会自动提取成记忆存下来，下次聊到相关的自动用上；我的页面新增「🧠 记忆」tab：手动加、看全部、删除；五种记忆类型：💫 偏好 / 📋 个人 / 📌 事实 / ✅ 待办 / 🎨 兴趣</li>
                    <li>🔍 <b>回答更准了 — 检索三层升级</b> — 向量相似度（0.7）+ 关键词匹配（0.3）加权融合，再加 bge-reranker-base 精排（初筛 top12 → 专家精选 top5）；常识问题自动跳过日记检索</li>
                  </ul>
                </div>
              </div>

              {/* === v0.4.0 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.4.0</span>
                  <span className="text-paper-ink3 text-xs">2026年09月19日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎉 新功能</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>💬 <b>日记知识库</b> — 首页顶部 Tab 新增「💬 知识库」入口，和月历 / 年度回顾并列；能从所有日记里按语义找片段回答问题，附带引用来源</li>
                    <li>🧠 <b>多会话管理</b> — 点左上角 ☰ 打开历史抽屉，「＋ 新对话」新建空白，点历史项切换回去，鼠标悬停可删除单个会话</li>
                    <li>💾 <b>聊天记录自动保存</b> — 所有对话持久化到本地，刷新页面、重新登录都不丢；当前活跃哪个会话也记住</li>
                    <li>😊 <b>问候不再死板</b> — "你好"、"你是谁" 不再说"没找到相关内容"，会友好介绍自己能帮什么</li>
                  </ul>
                  <div><b className="text-paper-ink">🧭 交互调整</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>顶栏导航变成三 Tab（📅 月历 / 📊 年度回顾 / 💬 知识库），问答入口从底部导航移除，保持底部三项不变</li>
                    <li>知识库内嵌在 Tab 切换区，不再是右侧抽屉，和月历 / 年度回顾同级同宽</li>
                    <li>全局不用 "AI" 字样，统一叫「小麦」「知识库」、图标 💬</li>
                  </ul>
                </div>
              </div>

              {/* === v0.3.1 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.3.0</span>
                  <span className="text-paper-ink3 text-xs">2026年09月17日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎉 新功能</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>🎯 <b>计划模块（原每日计划升级）</b> — 从「每日计划」模板扩展成完整的计划系统，任何未来日期的计划都能写成日记并自动倒计时；顶部导航栏 🎯 入口 + PlanPage/PlanLibrary 组件</li>
                    <li>📖 <b>每日一句话入库 + 历史查看</b> — 每天自动提炼的一句话会存起来，点「📖 历史」弹出抽屉按日期倒序查看；空状态四种温暖文案覆盖全部场景</li>
                    <li>📅 <b>纪念日独立页面</b> — 从 Profile「我的」移除，统一归首页顶部导航 🎈 入口</li>
                    <li>⚙️ <b>设置移到右上角</b> — 齿轮按钮弹出菜单（字体切换 / 智能服务 / 反馈 / 关于），更符合移动端常规操作</li>
                    <li>🎤 <b>语音识别断线自动重连</b> — Chrome 原生语音识别会随机断开（网络抖动、切后台），现在自动重启 + 防抖 timer，识别稳定性显著提升</li>
                  </ul>
                  <div><b className="text-paper-ink">🐛 修复</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>每日一句话永远走兜底 — callChatCompletion 写死 json_object 强制返回 JSON → 每次命中错误兜底。加 responseFormat 参数，summarizeDay 用纯文本</li>
                    <li>总结缓存 key bump v2，清掉之前坏掉的兜底缓存</li>
                  </ul>
                  <div><b className="text-paper-ink">🧹 交互改进</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>4 个列表页（标签/纪念日/计划/时间胶囊）空状态统一：顶部常驻说明文字、空状态 py-12 居中布局</li>
                    <li>顶部导航栏 🏷️ 🎈 🎯 🫧 🗑️ 一键直达，不再 toggle 选中</li>
                  </ul>
                </div>
              </div>

              {/* === v0.2.1 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.2.1</span>
                  <span className="text-paper-ink3 text-xs">2026年09月16日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎉 新功能</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>💾 <b>日记 Block 软删除</b> — 删除后划掉 + 恢复按钮，确认后才真正删除</li>
                    <li>✍️ <b>继续书写</b> — 编辑器底部直接写，不用点按钮新建 block</li>
                    <li>📚 <b>模板/信纸共享系统</b> — 共享给所有人、带作者信息</li>
                    <li>🖋️ <b>字体自定义</b> — 我的→设置→字体样式，三种可选
                      <span className="text-paper-ink3 text-xs ml-1">（全手写推荐 / 钢笔中文 / 系统默认）</span>
                    </li>
                    <li>🧪 <b>Dev Pages 测试环境</b> — mydiary-web-dev.pages.dev，永久不变</li>
                  </ul>
                  <div><b className="text-paper-ink">🐛 修复</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>删除后恢复功能 — 修了很久的核心交互</li>
                    <li>iOS Safari 中文不手写 — font-display:swap + 大字体不自动重绘</li>
                    <li>Tailwind preflight 覆盖手写字体 — html+body 双重保险</li>
                    <li>字体栈顺序：Kalam 放第一位覆盖英文数字</li>
                  </ul>
                </div>
              </div>

              {/* === v0.2.0 === 恢复原始完整内容 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink">v0.2.0</span>
                  <span className="text-paper-ink3 text-xs">2026年09月16日</span>
                </div>
                <div className="space-y-2 text-paper-ink2 leading-relaxed">
                  <div><b className="text-paper-ink">🎉 新功能</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>📚 模板共享 — 创建 / 编辑 / 共享自定义模板</li>
                    <li>🎨 信纸共享 — 上传信纸 / 一键共享</li>
                    <li>👤 全新「我的」页面 — 3 个 Tab</li>
                    <li>💬 反馈与建议 — 直接提交到 D1</li>
                  </ul>
                  <div><b className="text-paper-ink">🔧 改进</b></div>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>模板切换有内容时弹确认框</li>
                    <li>选中色统一紫色 (violet)</li>
                    <li>Drawer 精简，编辑/删除统一去「我的」</li>
                  </ul>
                </div>
              </div>

              {/* === v0.1.0 === 恢复原始完整内容 === */}
              <div className="border-t border-paper-line pt-4">
                <div className="flex items-baseline gap-2 mb-2">
                  <span className="font-bold text-paper-ink3">v0.1.0</span>
                  <span className="text-paper-ink3 text-xs">2026年09月10日</span>
                </div>
                <div className="space-y-1 text-paper-ink3 leading-relaxed text-xs">
                  <ul className="list-disc pl-5 space-y-1">
                    <li>邮箱注册/登录 + JWT 鉴权</li>
                    <li>日记 CRUD + 云端同步</li>
                    <li>10 种 Block 组件</li>
                    <li>8 个官方模板</li>
                  </ul>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 🖋️ 字体选择器 */}
      {showFontPicker && (
        <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setShowFontPicker(false)}>
          <div
            className="bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-md border border-paper-line animate-slide-up"
            onClick={e => e.stopPropagation()}
          >
            <div className="px-5 pt-5 pb-3 flex items-center justify-between border-b border-paper-line">
              <h3 className="text-paper-ink font-semibold text-lg">🖋️ 选择字体</h3>
              <button
                onClick={() => setShowFontPicker(false)}
                className="text-paper-ink3 hover:text-paper-ink text-2xl leading-none w-8 h-8 flex items-center justify-center rounded-full hover:bg-paper-surface transition"
              >×</button>
            </div>

            <div className="p-5 space-y-3">
              {[
                { key: "mix",  label: "日记手写（推荐）", desc: "日记和小麦用手写，其他地方清楚好读", sample: "MyDiary 2026 ✨ 今天天气不错～" },
                { key: "hand", label: "全手写", desc: "中文钢笔 + 英文手写，整个界面都是手写", sample: "MyDiary 2026 ✨ 今天天气不错～" },
                { key: "pen",  label: "钢笔中文",       desc: "中文手写，英文印刷", sample: "MyDiary 2026 ✨ 今天天气不错～" },
                { key: "sans", label: "系统默认",       desc: "简洁印刷体",       sample: "MyDiary 2026 ✨ 今天天气不错～" },
              ].map(o => {
                const active = fontSetting === o.key;
                const fontFamily =
                  o.key === "hand" || o.key === "mix" ? `"Kalam", "Ma Shan Zheng", "楷体", "KaiTi", system-ui, sans-serif` :
                  o.key === "pen"  ? `"Ma Shan Zheng", "Kalam", "楷体", "KaiTi", system-ui, sans-serif` :
                                     `"PingFang SC", "Microsoft YaHei", system-ui, sans-serif`;
                return (
                  <button
                    key={o.key}
                    onClick={() => { try { localStorage.setItem("mydiary.font.migrated", "v1"); } catch {} setFontSetting(o.key); patchProfile({ font: o.key }); setShowFontPicker(false); }}
                    className={[
                      "w-full text-left p-4 rounded-xl border-2 transition flex items-center gap-4",
                      active
                        ? "border-paper-accent bg-paper-surface"
                        : "border-paper-line bg-paper-card hover:border-paper-ink3",
                    ].join(" ")}
                  >
                    {/* 预览文字（用对应字体渲染） */}
                    <div
                      className="text-[22px] text-paper-ink leading-snug min-w-0 flex-1 truncate"
                      style={{ fontFamily }}
                    >{o.sample}</div>
                    {/* 右侧：标签 + 对勾 */}
                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <span className={[
                        "text-sm font-medium",
                        active ? "text-paper-accent" : "text-paper-ink2",
                      ].join(" ")}>{o.label}</span>
                      <span className="text-paper-ink3 text-xs">{o.desc}</span>
                    </div>
                    {active && (
                      <span className="text-paper-accent text-xl shrink-0">✓</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ===== 修改密码弹窗 ===== */}
      {showPasswordModal && (
        <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setShowPasswordModal(false)}>
          <div className="bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-md border border-paper-line animate-scale-in" onClick={e => e.stopPropagation()}>
            <div className="px-5 pt-5 pb-3 flex items-center justify-between border-b border-paper-line">
              <h3 className="text-paper-ink font-semibold text-lg">🔐 修改密码</h3>
              <button onClick={() => setShowPasswordModal(false)} className="text-paper-ink3 hover:text-paper-ink text-2xl leading-none w-8 h-8 flex items-center justify-center rounded-full hover:bg-paper-surface transition">×</button>
            </div>
            <div className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-paper-ink2 mb-1">当前密码</label>
                <input type="password" value={pwOld} onChange={e => setPwOld(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-paper-line bg-paper-card text-paper-ink focus:outline-none focus:border-paper-accent"
                  placeholder="输入当前密码" />
              </div>
              <div>
                <label className="block text-xs font-medium text-paper-ink2 mb-1">新密码（至少 6 位）</label>
                <input type="password" value={pwNew} onChange={e => setPwNew(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-paper-line bg-paper-card text-paper-ink focus:outline-none focus:border-paper-accent"
                  placeholder="输入新密码" />
              </div>
              <div>
                <label className="block text-xs font-medium text-paper-ink2 mb-1">确认新密码</label>
                <input type="password" value={pwConfirm} onChange={e => setPwConfirm(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-paper-line bg-paper-card text-paper-ink focus:outline-none focus:border-paper-accent"
                  placeholder="再次输入新密码" />
              </div>
              <div>
                <label className="block text-xs font-medium text-paper-ink2 mb-1">验证码</label>
                <div className="flex gap-2 items-center pw-captcha">
                  <input type="text" value={pwCaptchaInput} onChange={e => setPwCaptchaInput(e.target.value)}
                    placeholder="输入图中字符" maxLength={4}
                    className="flex-1 px-3 py-2 rounded-lg border border-paper-line bg-paper-card text-paper-ink focus:outline-none focus:border-paper-accent tracking-widest" />
                  <Captcha onCodeChange={setPwCaptcha} />
                </div>
              </div>
              {pwMsg && (
                <div className={`text-xs px-3 py-2 rounded-lg ${pwMsg.startsWith("✅") ? "bg-green-50 text-green-700" : "bg-red-50 text-red-600"}`}>{pwMsg}</div>
              )}
              <button
                disabled={pwSubmitting}
                onClick={async () => {
                  setPwMsg(null);
                  if (!pwOld || !pwNew || !pwConfirm) { setPwMsg("请填写所有字段"); return; }
                  if (pwNew.length < 6) { setPwMsg("新密码至少 6 位"); return; }
                  if (pwNew !== pwConfirm) { setPwMsg("两次密码输入不一致"); return; }
                  if (pwOld === pwNew) { setPwMsg("新密码不能和旧密码相同"); return; }
                  if (!pwCaptchaInput.trim()) { setPwMsg("请输入验证码"); return; }
                  if (pwCaptchaInput.toUpperCase() !== pwCaptcha.toUpperCase()) {
                    setPwMsg("验证码错误");
                    setPwCaptchaInput("");
                    // 刷新验证码
                    const canvas = document.querySelector(".pw-captcha canvas") as HTMLCanvasElement;
                    canvas?.click();
                    return;
                  }
                  setPwSubmitting(true);
                  try {
                    await changePassword(pwOld, pwNew);
                    setPwMsg("✅ 密码修改成功");
                    setPwOld(""); setPwNew(""); setPwConfirm(""); setPwCaptchaInput("");
                    setTimeout(() => { setShowPasswordModal(false); setPwMsg(null); }, 1200);
                  } catch (e: any) {
                    setPwMsg(e?.message || "修改失败");
                  } finally { setPwSubmitting(false); }
                }}
                className="w-full py-2.5 rounded-lg bg-paper-accent text-paper-card font-medium hover:opacity-90 transition disabled:opacity-50"
              >{pwSubmitting ? "保存中..." : "确认修改"}</button>
            </div>
          </div>
        </div>
      )}

      {/* ===== 主题色弹窗 ===== */}
      {showThemeModal && (
        <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setShowThemeModal(false)}>
          <div className="bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-md border border-paper-line animate-scale-in" onClick={e => e.stopPropagation()}>
            <div className="px-5 pt-5 pb-3 flex items-center justify-between border-b border-paper-line">
              <h3 className="text-paper-ink font-semibold text-lg">🎨 主题色</h3>
              <button onClick={() => setShowThemeModal(false)} className="text-paper-ink3 hover:text-paper-ink text-2xl leading-none w-8 h-8 flex items-center justify-center rounded-full hover:bg-paper-surface transition">×</button>
            </div>
            <div className="p-5 grid grid-cols-3 gap-3">
              {[
                { key: "paper",  label: "纸笺", desc: "温暖米黄", swatch: "#8b6f47" },
        { key: "forest", label: "墨林", desc: "绿意盎然", swatch: "#4a6741" },
        { key: "moon",   label: "月白", desc: "冷淡高级", swatch: "#5c6b7a" },
        { key: "glass",  label: "玻璃", desc: "官网同款", swatch: "#7C3AED" },
              ].map(o => {
                const active = themeSetting === o.key;
                return (
                  <button key={o.key}
                    onClick={() => { setThemeSetting(o.key); patchProfile({ theme: o.key }); setShowThemeModal(false); }}
                    className={[
                      "p-4 rounded-xl border-2 transition flex flex-col items-center gap-2",
                      active ? "border-paper-accent bg-paper-surface" : "border-paper-line bg-paper-card hover:border-paper-ink3",
                    ].join(" ")}
                  >
                    <div className="w-10 h-10 rounded-full shadow-sm" style={{ backgroundColor: o.swatch }} />
                    <div className="text-sm font-medium text-paper-ink">{o.label}</div>
                    <div className="text-[10px] text-paper-ink2">{o.desc}</div>
                    {active && <span className="text-paper-accent text-sm">✓</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ===== 每日提醒弹窗 ===== */}
      {showRemindModal && (
        <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setShowRemindModal(false)}>
          <div className="bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-md border border-paper-line animate-scale-in" onClick={e => e.stopPropagation()}>
            <div className="px-5 pt-5 pb-3 flex items-center justify-between border-b border-paper-line">
              <h3 className="text-paper-ink font-semibold text-lg">🔔 每日提醒</h3>
              <button onClick={() => setShowRemindModal(false)} className="text-paper-ink3 hover:text-paper-ink text-2xl leading-none w-8 h-8 flex items-center justify-center rounded-full hover:bg-paper-surface transition">×</button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-xs text-paper-ink2 leading-relaxed">
                设置你习惯的写日记时间。
                <span className="text-amber-600">功能正在开发中：当前会保存你的偏好，等通知能力接通后自动生效。</span>
              </p>
              <div className="flex items-center justify-between p-3 rounded-lg border border-paper-line bg-paper-card">
                <div>
                  <div className="text-sm font-medium text-paper-ink">开启提醒</div>
                  <div className="text-[11px] text-paper-ink2">{remindEnabled ? `每天 ${remindTime} 提醒` : "开启后在设定时间弹窗通知"}</div>
                </div>
                <button
                  onClick={async () => {
                    const newVal = !remindEnabled;
                    if (newVal) {
                      // 请求通知权限
                      if (!platform.capabilities.pushNotification) { notify("这个浏览器不支持系统通知，换用 App 或系统浏览器试试。", "不能开提醒"); return; }
                      const ok = await platform.requestNotifyPermission();
                      if (!ok) { notify("通知权限被拒绝了。到设置里把这个应用 / 站点的通知打开，再回来开启提醒。", "通知权限没开"); return; }
                    }
                    setRemindEnabled(newVal);
                    patchProfile({ remind_enabled: newVal ? 1 : 0, remind_time: remindTime });
                  }}
                  className={[
                    "relative w-12 h-7 rounded-full transition",
                    remindEnabled ? "bg-paper-accent" : "bg-paper-line",
                  ].join(" ")}
                >
                  <span className={[
                    "absolute top-0.5 w-6 h-6 rounded-full bg-paper-card shadow transition",
                    remindEnabled ? "left-[22px]" : "left-0.5",
                  ].join(" ")} />
                </button>
              </div>
              {remindEnabled && (
                <div className="flex items-center gap-3 p-3 rounded-lg border border-paper-line bg-paper-card">
                  <label className="text-sm font-medium text-paper-ink shrink-0">提醒时间</label>
                  <input
                    type="time"
                    value={remindTime}
                    onChange={e => { setRemindTime(e.target.value); patchProfile({ remind_time: e.target.value }); }}
                    className="flex-1 px-3 py-1.5 rounded-lg border border-paper-line bg-paper-surface text-paper-ink text-sm focus:outline-none focus:border-paper-accent"
                  />
                </div>
              )}
              <button
                onClick={() => setShowRemindModal(false)}
                className="w-full py-2.5 rounded-lg bg-paper-accent text-paper-card font-medium hover:opacity-90 transition"
              >完成</button>
            </div>
          </div>
        </div>
      )}

      {/* 🎙️ 语音识别 设置弹窗 — 两个选项卡直接点选 */}
      {showVoiceModal && (
        <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setShowVoiceModal(false)}>
          <div className="bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-md border border-paper-line animate-scale-in" onClick={e => e.stopPropagation()}>
            <div className="px-5 pt-5 pb-3 flex items-center justify-between border-b border-paper-line">
              <h3 className="text-paper-ink font-semibold text-lg">🎙️ 语音识别</h3>
              <button onClick={() => setShowVoiceModal(false)} className="text-paper-ink3 hover:text-paper-ink text-2xl leading-none w-8 h-8 flex items-center justify-center rounded-full hover:bg-paper-surface transition">×</button>
            </div>
            <div className="p-5 space-y-3">
              {/* 选项 1：录完再转 */}
              <button
                onClick={() => setStreamingVoice(false)}
                className={`w-full text-left p-4 rounded-xl border-2 transition active:scale-[0.99] ${
                  !streamingVoice ? "border-paper-accent bg-paper-accent/5" : "border-paper-line hover:border-paper-ink3 bg-white"
                }`}
              >
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-sm font-semibold text-paper-ink">录完再转</span>
                  {!streamingVoice && <span className="text-[10px] bg-paper-accent text-paper-card px-1.5 py-0.5 rounded">当前</span>}
                  <span className="text-[10px] text-paper-accent">推荐</span>
                </div>
                <p className="text-[11px] text-paper-ink2 leading-relaxed">
                  小麦用 AI 一次性转写，准确率高、自动加标点，
                  桌面浏览器、iOS Safari、Android App 全平台可用。
                  录完等 2-3 秒出结果。
                </p>
              </button>
              {/* 选项 2：边说边出字 */}
              <button
                onClick={() => setStreamingVoice(true)}
                className={`w-full text-left p-4 rounded-xl border-2 transition active:scale-[0.99] ${
                  streamingVoice ? "border-paper-accent bg-paper-accent/5" : "border-paper-line hover:border-paper-ink3 bg-white"
                }`}
              >
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-sm font-semibold text-paper-ink">边说边出字</span>
                  {streamingVoice && <span className="text-[10px] bg-paper-accent text-paper-card px-1.5 py-0.5 rounded">当前</span>}
                </div>
                <p className="text-[11px] text-paper-ink2 leading-relaxed">
                  浏览器原生实时转写，说话时同步出字。
                  ⚠️ 我们暂未适配移动端，iOS / Android 上可能不可用。
                </p>
              </button>
              <button
                onClick={() => setShowVoiceModal(false)}
                className="w-full py-2.5 mt-2 rounded-lg bg-paper-accent text-paper-card font-medium hover:opacity-90 transition"
              >完成</button>
            </div>
          </div>
        </div>
      )}

      {/* 头像选择器 Modal */}
      {showAvatarPicker && (
        <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setShowAvatarPicker(false)}>
          <div className="w-full sm:max-w-md bg-paper-bg rounded-t-2xl sm:rounded-card shadow-card border border-paper-line overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 pt-4 pb-2 border-b border-paper-line/60">
              <h3 className="text-paper-ink font-semibold text-lg">🎨 选个头像</h3>
              <button className="text-paper-ink2 hover:text-paper-ink text-xl leading-none" onClick={() => setShowAvatarPicker(false)}>✕</button>
            </div>
            <div className="p-5">
              <div className="grid grid-cols-4 gap-3">
                {AVATAR_POOL.map(o => {
                  const active = data.user.avatar === o.key;
                  return (
                    <button
                      key={o.key}
                      disabled={avatarSaving}
                      onClick={async () => {
                        setAvatarSaving(true);
                        try {
                          await patchProfile({ avatar: o.key });
                          setData(prev => prev ? { ...prev, user: { ...prev.user, avatar: o.key } } : prev);
                          setShowAvatarPicker(false);
                        } catch { toast("保存失败，请重试", "error"); }
                        finally { setAvatarSaving(false); }
                      }}
                      className={`aspect-square rounded-full border-2 overflow-hidden flex items-center justify-center transition active:scale-95 ${active ? "border-paper-accent ring-2 ring-paper-accent/30" : "border-paper-line hover:border-paper-ink3"} ${avatarSaving ? "opacity-50" : ""}`}
                    >
                      <img src={avatarSrc(o.key)} alt={o.label} className="w-full h-full object-contain" />
                    </button>
                  );
                })}
              </div>
              <p className="text-[10px] text-paper-ink3 text-center mt-4">点击图片更换头像，当前选中的会有高亮边框</p>
            </div>
          </div>
        </div>
      )}

      {/* ===== 身份选择弹窗 ===== */}
      {showIdentityModal && (
        <IdentityPicker
          value={data?.user?.identity || ""}
          onSave={async (key) => {
            await patchProfile({ identity: key });
            setData(d => d ? { ...d, user: { ...d.user, identity: key } } : d);
            setShowIdentityModal(false);
          }}
          onClose={() => setShowIdentityModal(false)}
        />
      )}

      {/* ===== 兴趣选择弹窗 ===== */}
      {showInterestsModal && (
        <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setShowInterestsModal(false)}>
          <div className="w-full sm:max-w-md bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl border border-paper-line animate-scale-in" onClick={e => e.stopPropagation()}>
            <div className="px-5 pt-5 pb-3 flex items-center justify-between border-b border-paper-line">
              <h3 className="text-paper-ink font-semibold text-lg">💡 我的兴趣</h3>
              <button onClick={() => setShowInterestsModal(false)} className="text-paper-ink3 hover:text-paper-ink text-2xl leading-none w-8 h-8 flex items-center justify-center rounded-full hover:bg-paper-surface transition">×</button>
            </div>
            <InterestsPicker
              value={(() => { try { return JSON.parse(data?.user?.interests || "[]"); } catch { return []; } })()}
              onChange={async (keys) => {
                await patchProfile({ interests: JSON.stringify(keys) });
                setData(d => d ? { ...d, user: { ...d.user, interests: JSON.stringify(keys) } } : d);
                setShowInterestsModal(false);
              }}
            />
          </div>
        </div>
      )}

      {/* Tab 页：底栏常驻（原来这里靠「← 返回」回首页，Tab 习惯下不需要） */}
      <BottomDock active="profile" />
    </div>
  );
}

function StatTile({ label, value, suffix }: { label: string; value: string; suffix?: string }) {
  return (
    <div className="text-center">
      <div className="text-2xl font-bold text-paper-ink">
        {value}
        {suffix && <span className="text-sm font-normal text-paper-ink2 ml-0.5">{suffix}</span>}
      </div>
      <div className="text-paper-ink3 text-xs mt-1">{label}</div>
    </div>
  );
}

function formatNumber(n: number): string {
  if (n >= 10000) return (n / 10000).toFixed(1) + "w";
  return n.toLocaleString();
}

// rebuild trigger 07:41:03

/** 身份选择卡片弹窗（与 InterestsPicker 统一交互：选了只是高亮，点保存才提交） */
function IdentityPicker({ value, onSave, onClose }: { value: string; onSave: (key: string) => void; onClose: () => void }) {
  const [draft, setDraft] = useState<string>(value);
  const OPTIONS = [
    { key: "student",    label: "👨‍🎓 学生",     desc: "记录学习日常" },
    { key: "worker",     label: "💼 职场人",     desc: "工作复盘·心情" },
    { key: "creative",   label: "🎨 创作者",     desc: "灵感笔记·素材" },
    { key: "parent",     label: "👪 家长",       desc: "育儿日常·回忆" },
    { key: "freelancer", label: "🏖️ 自由职业",   desc: "项目·工作生活" },
    { key: "other",      label: "✨ 其他",       desc: "慢慢摸索节奏" },
  ];
  const changed = draft !== value;
  return (
    <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm" onClick={onClose}>
      <div className="w-full sm:max-w-md bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl border border-paper-line animate-scale-in" onClick={e => e.stopPropagation()}>
        <div className="px-5 pt-5 pb-3 flex items-center justify-between border-b border-paper-line">
          <h3 className="text-paper-ink font-semibold text-lg">👤 我的身份</h3>
          <button onClick={onClose} className="text-paper-ink3 hover:text-paper-ink text-2xl leading-none w-8 h-8 flex items-center justify-center rounded-full hover:bg-paper-surface transition">×</button>
        </div>
        <div className="p-5">
          <p className="text-xs text-paper-ink2 mb-3">选一个最贴近你的，小麦会更懂你</p>
          <div className="grid grid-cols-2 gap-3">
            {OPTIONS.map(o => {
              const active = draft === o.key;
              return (
                <button
                  key={o.key}
                  onClick={() => setDraft(o.key)}
                  className={`p-4 rounded-xl border-2 text-left transition active:scale-[0.98] ${
                    active ? "border-paper-accent bg-paper-accent/5" : "border-paper-line/70 hover:border-paper-ink3 bg-white"
                  }`}
                >
                  <div className="text-sm font-medium text-paper-ink">{o.label}</div>
                  <div className="text-[11px] text-paper-ink3 mt-0.5">{o.desc}</div>
                  {active && <span className="text-paper-accent text-sm mt-1 inline-block">✓</span>}
                </button>
              );
            })}
          </div>
          <button
            disabled={!changed || !draft}
            onClick={() => onSave(draft)}
            className="w-full mt-5 py-2.5 rounded-lg bg-paper-accent text-paper-card font-medium hover:opacity-90 transition disabled:opacity-40"
          >保存</button>
        </div>
      </div>
    </div>
  );
}

/** 兴趣多选胶囊（供 ProfilePage 和 OnboardingWizard 共用） */
function InterestsPicker({ value, onChange }: { value: string[]; onChange: (keys: string[]) => void }) {
  const [draft, setDraft] = useState<string[]>(value);
  const OPTIONS = [
    { key: "food",    label: "🍜 美食" },
    { key: "reading",  label: "📚 读书" },
    { key: "fitness",  label: "💪 健身" },
    { key: "travel",   label: "✈️ 旅行" },
    { key: "tech",     label: "💻 科技" },
    { key: "emotion",  label: "💭 情感" },
    { key: "career",   label: "📈 职场" },
    { key: "law",      label: "⚖️ 法律" },
    { key: "finance",  label: "💰 理财" },
    { key: "health",   label: "🌿 健康" },
  ];
  const toggle = (k: string) => setDraft(prev => prev.includes(k) ? prev.filter(x => x !== k) : [...prev, k]);
  return (
    <div className="p-5">
      <p className="text-xs text-paper-ink2 mb-3">多选几项，至少选一个</p>
      <div className="flex flex-wrap gap-2">
        {OPTIONS.map(o => {
          const active = draft.includes(o.key);
          return (
            <button
              key={o.key}
              onClick={() => toggle(o.key)}
              className={`px-3.5 py-2 rounded-full text-sm border transition active:scale-95 ${
                active ? "bg-paper-accent text-white border-paper-accent" : "bg-white text-paper-ink2 border-paper-line/70 hover:border-paper-ink3"
              }`}
            >{o.label}</button>
          );
        })}
      </div>
      <button
        disabled={draft.length === 0}
        onClick={() => onChange(draft)}
        className="w-full mt-5 py-2.5 rounded-lg bg-paper-accent text-paper-card font-medium hover:opacity-90 transition disabled:opacity-40"
      >保存</button>
    </div>
  );
}



