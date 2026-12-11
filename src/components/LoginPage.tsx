import { useEffect, useRef, useState } from "react";
import { useAuth } from "../AuthContext";

type Mode = "login" | "register";

// ====== Cloudflare Turnstile 人机验证 ======
// Site Key：公开，可写进前端。正式站点 key 从环境变量 VITE_TURNSTILE_SITE_KEY 读；
// 没配时回退到官方测试 key（总是通过），方便本地 wrangler dev / CI 构建
const TURNSTILE_SITEKEY =
  (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_TURNSTILE_SITE_KEY
  ?? "1x00000000000000000000AA";
// Turnstile 的 JS SDK（异步加载，不阻塞页面首屏）
const TURNSTILE_SDK_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js";

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: { sitekey: string; callback?: (token: string) => void }) => number;
      reset: (widgetId?: number | string) => void;
      getResponse: (widgetId?: number | string) => string | undefined;
      ready: (cb: () => void) => void;
    };
  }
}

export default function LoginPage() {
  const { login, register, sendCode } = useAuth();
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [nickname, setNickname] = useState("");
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [demoLoading, setDemoLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [countdown, setCountdown] = useState(0);
  const [devCode, setDevCode] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string>("");
  const [turnstileReady, setTurnstileReady] = useState(false);

  // Turnstile widget 容器 + widgetId
  const turnstileElRef = useRef<HTMLDivElement>(null);
  const turnstileWidgetId = useRef<number | null>(null);

  // 动态加载 Turnstile SDK（只加载一次）
  useEffect(() => {
    if (mode !== "register") return;
    if (window.turnstile) {
      setTurnstileReady(true);
      return;
    }
    // onload 触发后 SDK 脚本已执行，但 turnstile 全局对象可能还需一帧初始化
    // 直接 setTimeout 100ms 等，不调 turnstile.ready()——Cloudflare 自己说 ready()
    // 在 SDK 刚加载完就调会丢 callback（"would break if called before onload"）
    const markReady = () => {
      let waited = 0;
      const tryReady = () => {
        if (window.turnstile) { setTurnstileReady(true); return; }
        waited += 50;
        if (waited < 2000) setTimeout(tryReady, 50);
      };
      setTimeout(tryReady, 100);
    };
    const existing = document.querySelector<HTMLScriptElement>(`script[src^="${TURNSTILE_SDK_URL}"]`);
    if (existing) {
      existing.addEventListener("load", markReady, { once: true });
      return;
    }
    const s = document.createElement("script");
    s.src = TURNSTILE_SDK_URL;
    s.async = true;
    s.defer = true;
    s.onload = markReady;
    document.head.appendChild(s);
  }, [mode]);

  // Turnstile widget 渲染 / 重置（sitekey 可能切换 → 重新 render）
  useEffect(() => {
    if (mode !== "register" || !turnstileReady || !turnstileElRef.current || !window.turnstile) return;
    // 先 reset（如果之前 render 过）
    if (turnstileWidgetId.current !== null) {
      try { window.turnstile.reset(turnstileWidgetId.current); } catch {}
      turnstileWidgetId.current = null;
    }
    setTurnstileToken("");
    turnstileWidgetId.current = window.turnstile.render(turnstileElRef.current, {
      sitekey: TURNSTILE_SITEKEY,
      callback: (t) => setTurnstileToken(t),
    });
  }, [mode, turnstileReady]);

  // 切到登录模式时清掉 token
  useEffect(() => {
    if (mode !== "register") setTurnstileToken("");
  }, [mode]);

  const startCountdown = () => {
    setCountdown(60);
    const t = setInterval(() => {
      setCountdown(c => {
        if (c <= 1) { clearInterval(t); return 0; }
        return c - 1;
      });
    }, 1000);
  };

  // 从 api Error 里解析 { status, error_text }
  const parseApiError = (raw: string): { status: number; error: string } => {
    const m = raw.match(/^(\d+):\s*(.*)$/s);
    if (!m) return { status: 0, error: raw.replace(/^\d+:\s*/, "") };
    const status = parseInt(m[1], 10);
    let errText = m[2].trim();
    // 如果 body 是 JSON（后端统一返回 {"error":"xxx"}），提取 error 字段
    try {
      const j = JSON.parse(errText);
      if (j && typeof j === "object" && typeof j.error === "string") errText = j.error;
    } catch {}
    return { status, error: errText };
  };

  const handleSendCode = async () => {
    setError("");
    setSuccess("");
    setDevCode(null);
    if (!email) { setError("请填邮箱"); return; }
    const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
    if (!EMAIL_RE.test(email)) { setError("邮箱格式不对"); return; }
    if (!turnstileToken) { setError("请先完成人机验证（点一下发送按钮前那个方框）"); return; }
    setLoading(true);
    try {
      const res = await sendCode(email, turnstileToken);
      if (res.dev_code) {
        // dev 模式：Worker 没配 Email Sending，返回 mock 验证码
        setDevCode(res.dev_code);
      } else {
        setSuccess("验证码已发送，查收邮箱");
      }
      startCountdown();
      // 成功后重置 Turnstile（拿新 token 用下一次）
      if (turnstileWidgetId.current !== null && window.turnstile) {
        window.turnstile.reset(turnstileWidgetId.current);
        setTurnstileToken("");
      }
    } catch (e: any) {
      const rawMsg = e.message || "发送失败";
      const { status, error } = parseApiError(rawMsg);
      // 429 → 限流 / 熔断；403 → 人机验证没过；409 → 已注册
      if (status === 429) setError(error); // 后端已返回中文："发得太频繁了" / "今天注册的人太多啦"
      else if (status === 403) {
        setError("验证没通过，刷新页面再试");
        // 人机验证失败 → 强制重置 Turnstile
        if (turnstileWidgetId.current !== null && window.turnstile) {
          window.turnstile.reset(turnstileWidgetId.current);
          setTurnstileToken("");
        }
      }
      else if (status === 409) setError("这个邮箱已经注册过了");
      else if (status === 500 && error.includes("Resend")) {
        // 邮件服务商临时失败
        setError("邮件发送失败，请稍后再试");
      }
      else setError(error || "发送失败，请稍后再试");
    } finally { setLoading(false); }
  };

  const submit = async () => {
    setError("");
    setSuccess("");
    if (!email || !password) { setError("请填写邮箱和密码"); return; }
    if (mode === "register") {
      if (!code) { setError("请填写验证码"); return; }
      if (password.length < 6) { setError("密码至少 6 位"); return; }
    }
    setLoading(true);
    try {
      if (mode === "login") await login(email, password);
      else await register(email, password, code, nickname || undefined);
    } catch (e: any) {
      const msg = e.message || "操作失败";
      const clean = msg.replace(/^\d+:\s*/, "");
      if (msg.includes("409")) setError("这个邮箱已经注册了");
      else if (msg.includes("验证码已过期")) setError("验证码已过期，重新获取一下");
      else if (msg.includes("验证码不对")) setError("验证码不对，再看看邮箱");
      else setError(clean);
    } finally { setLoading(false); }
  };

  const handleDemo = async () => {
    setError(""); setSuccess("");
    setDemoLoading(true);
    try {
      await login("demo@callmydiary.online", "demodemo123");
    } catch (e: any) {
      setError(e.message || "演示登录失败，请稍后再试");
      setDemoLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#f5f0e8] flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-paper-bg rounded-2xl shadow-xl border border-paper-line p-8">
        {/* 标题 */}
        <div className="text-center mb-6">
          <div className="text-4xl mb-2">📒</div>
          <h1 className="text-xl font-bold text-paper-ink">MyDiary</h1>
          <p className="text-xs text-paper-ink2 mt-1">登录后数据自动云端同步 · 永不丢失</p>
        </div>

        {/* 切换 */}
        <div className="flex bg-paper-surface rounded-xl p-1 mb-6 border border-paper-line">
          {(["login", "register"] as Mode[]).map(m => (
            <button
              key={m}
              onClick={() => { setMode(m); setError(""); setSuccess(""); setCode(""); setDevCode(null); }}
              className={`flex-1 py-2 text-sm rounded-lg transition ${
                mode === m ? "bg-paper-accent/20 text-paper-ink font-medium" : "text-paper-ink2"
              }`}
            >
              {m === "login" ? "登录" : "注册"}
            </button>
          ))}
        </div>

        {/* 表单 */}
        <div className="space-y-3">
          {/* 昵称（注册才显示） */}
          {mode === "register" && (
            <div>
              <label className="text-[11px] text-paper-ink3 mb-1 block">昵称（可选）</label>
              <input
                type="text"
                value={nickname}
                onChange={e => setNickname(e.target.value)}
                placeholder="你的名字"
                className="w-full bg-paper-surface rounded-xl border border-paper-line px-3 py-2.5 text-sm text-paper-ink outline-none focus:border-paper-accent"
              />
            </div>
          )}

          {/* 邮箱 */}
          <div>
            <label className="text-[11px] text-paper-ink3 mb-1 block">邮箱</label>
            <input
              type="email"
              value={email}
              onChange={e => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              className="w-full bg-paper-surface rounded-xl border border-paper-line px-3 py-2.5 text-sm text-paper-ink outline-none focus:border-paper-accent"
            />
          </div>

          {/* 验证码（注册才显示） */}
          {mode === "register" && (
            <div>
              <label className="text-[11px] text-paper-ink3 mb-1 block">邮箱验证码</label>

              {/* Cloudflare Turnstile 人机验证（隐形模式，用官方测试 sitekey 自动通过）*/}
              <div className="mb-2">
                <div ref={turnstileElRef} className="min-h-[44px]" />
                {!turnstileReady && (
                  <div className="text-[11px] text-paper-ink3">正在加载人机验证…</div>
                )}
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  value={code}
                  onChange={e => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="6 位数字"
                  inputMode="numeric"
                  maxLength={6}
                  className="flex-1 bg-paper-surface rounded-xl border border-paper-line px-3 py-2.5 text-sm text-paper-ink outline-none focus:border-paper-accent"
                  onKeyDown={e => e.key === "Enter" && submit()}
                />
                <button
                  onClick={handleSendCode}
                  disabled={countdown > 0 || loading || !turnstileToken}
                  title={!turnstileToken ? "请先完成人机验证" : ""}
                  className="px-3 py-2.5 rounded-xl bg-paper-surface border border-paper-line text-xs text-paper-ink whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed hover:border-paper-accent transition"
                >
                  {countdown > 0 ? `${countdown}s 后重发` : "发送验证码"}
                </button>
              </div>
              {devCode && (
                <div className="mt-1 text-[11px] text-amber-700 bg-amber-50 rounded-lg px-2 py-1 border border-amber-200">
                  🛠️ dev 模式：验证码 <b className="font-mono">{devCode}</b>（Worker 未配 Email Sending，不会真发邮件）
                </div>
              )}
            </div>
          )}

          {/* 密码 */}
          <div>
            <label className="text-[11px] text-paper-ink3 mb-1 block">密码</label>
            <input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              placeholder={mode === "login" ? "你的密码" : "至少 6 位"}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              onKeyDown={e => e.key === "Enter" && submit()}
              className="w-full bg-paper-surface rounded-xl border border-paper-line px-3 py-2.5 text-sm text-paper-ink outline-none focus:border-paper-accent"
            />
          </div>

          {error && (
            <div className="bg-red-50 text-red-700 text-xs rounded-lg px-3 py-2 border border-red-200">
              {error}
            </div>
          )}
          {success && !error && !devCode && (
            <div className="bg-green-50 text-green-700 text-xs rounded-lg px-3 py-2 border border-green-200">
              {success}
            </div>
          )}

          <button
            onClick={submit}
            disabled={loading}
            className="w-full py-3 rounded-xl bg-paper-accent text-white text-sm font-medium active:scale-95 transition disabled:opacity-60 disabled:active:scale-100 mt-2"
          >
            {loading ? "..." : mode === "login" ? "登录" : "注册并登录"}
          </button>

          {/* 分隔线 + 演示模式 */}
          <div className="flex items-center gap-3 my-5">
            <div className="flex-1 h-px bg-paper-line"></div>
            <span className="text-[11px] text-paper-ink3 whitespace-nowrap">或者</span>
            <div className="flex-1 h-px bg-paper-line"></div>
          </div>
          <button
            onClick={handleDemo}
            disabled={demoLoading}
            className="w-full py-2.5 rounded-xl bg-paper-surface border border-paper-line text-sm text-paper-ink2 hover:text-paper-ink hover:border-paper-accent active:scale-[0.98] transition disabled:opacity-60"
          >
            {demoLoading ? "..." : "🌾 先逛逛 · 演示模式"}
          </button>
          <p className="text-[11px] text-paper-ink3 text-center mt-2">无需注册，数据每日重置</p>
        </div>

        {/* 官网地址 */}
        <div className="mt-6 text-center text-[11px] text-paper-ink3">
          <span>官网地址：</span>
          <a
            href="https://www.callmydiary.online"
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-paper-accent transition"
          >www.callmydiary.online</a>
        </div>
      </div>
    </div>
  );
}
