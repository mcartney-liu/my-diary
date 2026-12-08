import { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { Mic, Loader2, Sparkles, PenLine } from "lucide-react";
import { detectTemplate, polishTranscript } from "../ai";
import { transcribeAudio } from "../api";
import { TEMPLATES } from "../templates";
import { listTemplates, type UserTemplate } from "../api";
import { isIOSBrowser, isAndroidBrowser } from "../platform";
import Xiaomai from "./Xiaomai";

type Phase = "idle" | "menu" | "recording" | "transcribing" | "input" | "processing" | "match";

interface QuickResult {
  templateId: string;
  reason: string;
  transcript: string;
  candidates?: { templateId: string; confidence: number }[];
}

interface Props {
  dockVariant?: boolean;
  hintVariant?: boolean;  // 空日历引导里的小按钮变体
}

export default function VoiceQuickEntry({ dockVariant = false, hintVariant = false }: Props) {
  const nav = useNavigate();
  const [phase, setPhase] = useState<Phase>("idle");
  const [transcript, setTranscript] = useState("");
  const [typedText, setTypedText] = useState("");
  const [result, setResult] = useState<QuickResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);

  // ⭐ 用户自建模板（语音快记也要能匹配）
  const [userTemplates, setUserTemplates] = useState<UserTemplate[]>([]);

  useEffect(() => {
    // 组件挂载时拉一次用户模板
    listTemplates("mine").then(res => {
      setUserTemplates(res.templates || []);
    }).catch(() => {});
  }, []);

  const stopTimer = () => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
  };

  const startRecording = async () => {
    setError(null);
    setTranscript("");
    chunksRef.current = [];

    // 1. 先检查 MediaRecorder 支持
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError("当前设备浏览器不支持录音，改打字吧");
      setPhase("input");
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e: any) {
      const name = e?.name || "";
      const msg = e?.message || String(e);
      if (name === "NotAllowedError" || msg.includes('Permission') || msg.includes('denied')) {
        // 用户之前拒绝过 → 浏览器记住了，不会再弹框
        let tip = "";
        if (isIOSBrowser) {
          tip = "iPhone：设置 → Safari → 麦克风 → 允许 callmydiary.online";
        } else if (isAndroidBrowser) {
          tip = "安卓：地址栏左边的 🔒 → 网站设置 → 麦克风 → 允许";
        } else {
          tip = "点地址栏左边的 🔒 → 网站设置 → 麦克风 → 允许";
        }
        setError(`麦克风被禁用了。${tip}`);
      } else if (name === "NotFoundError" || msg.includes('NotFound') || msg.includes('device')) {
        setError("没找到麦克风设备，检查系统设置");
      } else if (name === "NotReadableError") {
        setError("麦克风被别的程序占着，关掉别的录音软件再试");
      } else {
        setError("无法启动录音：" + msg);
      }
      setPhase("input");
      return;
    }
    streamRef.current = stream;

    // 2. 选一个浏览器支持的 MIME 类型
    const mimes = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/mp4',
    ];
    const supported = mimes.map(m => `${m}:${MediaRecorder.isTypeSupported(m)}`).join(' | ');
    console.log('[voice] mimeType 支持情况:', supported);
    let mime = '';
    for (const m of mimes) {
      if (MediaRecorder.isTypeSupported(m)) { mime = m; break; }
    }
    console.log('[voice] 选中 mimeType:', mime || '(无，使用浏览器默认)');
    let mr: MediaRecorder;
    try {
      mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    } catch (e: any) {
      console.error('[voice] MediaRecorder 构造失败:', e?.message);
      setError("录音器初始化失败，换 Chrome 或桌面浏览器试试");
      stream.getTracks().forEach(t => t.stop());
      setPhase("input");
      return;
    }

    mr.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };
    mr.onstop = async () => {
      // 停止录音 → 合并 chunks → 传 Worker Whisper 转写
      const blob = new Blob(chunksRef.current, { type: mime || 'audio/webm' });
      // 先关掉麦克风，省电
      streamRef.current?.getTracks().forEach(t => t.stop());
      streamRef.current = null;
      setPhase("transcribing");
      try {
        const text = await transcribeAudio(blob);
        if (!text?.trim()) {
          setError("没识别到语音内容，靠近麦克风再说一次，或改打字");
          setPhase("input");
          return;
        }
        setTranscript(text);
        await runDetect(text.trim());
      } catch (e: any) {
        console.error('[asr] transcribeAudio 失败:', e);
        // Whisper 失败 → 降级：用旧 Web Speech API？不，直接让用户打字
        setError("语音识别服务暂时不可用，改打字吧。错误：" + (e?.message || "网络问题"));
        setPhase("input");
      }
    };
    mr.onerror = (e: any) => {
      setError("录音出错：" + (e?.error?.message || "未知错误"));
      streamRef.current?.getTracks().forEach(t => t.stop());
      streamRef.current = null;
      setPhase("input");
    };

    mediaRecorderRef.current = mr;
    mr.start(1000); // 每秒一次 dataavailable，避免内存里堆太大
    setPhase("recording");
    setElapsed(0);

    const startTs = Date.now();
    timerRef.current = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startTs) / 1000));
    }, 250);
  };

  const runDetect = async (text: string) => {
    setPhase("processing");
    setError(null);
    try {
      // ⭐ 传用户模板给 AI，让它能从 8 官方 + N 用户自建里一起匹配
      const det = await detectTemplate(text, undefined,
        userTemplates.map(t => ({ id: t.id, name: t.name, description: t.description }))
      );
      setResult({ templateId: det.templateId, reason: det.reason, transcript: text, candidates: det.candidates });
      setPhase("match");
    } catch (e) {
      setError((e as Error).message || "分析失败");
      setPhase("input");
    }
  };

  const stopRecording = () => {
    stopTimer();
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try { mediaRecorderRef.current.stop(); } catch {}
      // onstop 回调会自动走 transcribeAudio → runDetect
    } else {
      // MediaRecorder 已 inactive（比如 onerror 触发的）
      const text = transcript.trim();
      if (!text) {
        setError("没识别到语音，改打字试试");
        setPhase("input");
        return;
      }
      runDetect(text);
    }
  };

  const submitTyped = async () => {
    const t = typedText.trim();
    if (!t) { setError("写点什么吧～"); return; }
    await runDetect(t);
  };

  const [isAiPolishing, setIsAiPolishing] = useState(false); // 🔑 确认后 AI 润色 loading
  const [showTemplatePicker, setShowTemplatePicker] = useState(false); // 🔑 手动换模板面板

  const confirmAndGo = async () => {
    if (!result) return;
    setIsAiPolishing(true);
    try {
      // 🔑 先在本页面把 AI 跑完（有 loading 遮罩），拿到结果后再跳转
      const polished = await polishTranscript(result.transcript, {
        templateId: result.templateId,
      });
      sessionStorage.setItem("mydiary.quickentry", JSON.stringify({
        transcript: result.transcript,
        templateId: result.templateId,
        ts: Date.now(),
        polished, // 🔑 把 AI 处理好的 blocks/title/tags/mood 一起传过去
      }));
      nav(`/editor?template=${result.templateId}&ai=1&quick=1`);
    } catch (e) {
      // AI 挂了也不怕——存空 polished，EditorPage 有自己的降级逻辑
      sessionStorage.setItem("mydiary.quickentry", JSON.stringify({
        transcript: result.transcript,
        templateId: result.templateId,
        ts: Date.now(),
      }));
      nav(`/editor?template=${result.templateId}&ai=1&quick=1`);
    } finally {
      setIsAiPolishing(false);
    }
  };

  const cancel = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try { mediaRecorderRef.current.stop(); } catch {}
    }
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    stopTimer();
    chunksRef.current = [];
    setTranscript("");
    setTypedText("");
    setResult(null);
    setError(null);
    setShowTemplatePicker(false);
    setPhase("idle");
    setElapsed(0);
  };

  const fmtTime = (s: number) => {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m.toString().padStart(2, "0")}:${sec.toString().padStart(2, "0")}`;
  };

  // ⭐ 匹配结果可能是官方模板也可能是用户模板
  const matchedTemplate = result
    ? TEMPLATES.find(t => t.id === result.templateId)
      || userTemplates.find(t => t.id === result.templateId)
    : null;

  // 底部按钮样式
  const btnBase = "px-3 py-2 rounded-xl border text-sm transition active:scale-95 select-none flex items-center gap-2";
  const btnClass = phase === "recording"
    ? `${btnBase} bg-paper-accent text-white border-paper-accent animate-pulse`
    : (phase === "transcribing" || phase === "processing" || phase === "match")
      ? `${btnBase} bg-paper-surface border-paper-line text-paper-ink/40 cursor-not-allowed`
      : `${btnBase} bg-paper-surface border-paper-line text-paper-ink hover:bg-paper-line/50`;

  // 🫧 悬浮胶囊坞 — 中心强调圆钮样式
  const dockBtnClass = phase === "recording"
    ? "p-2.5 rounded-full bg-paper-accent text-white hover:bg-paper-accent2 active:scale-95 transition-all shadow-md shadow-paper-accent/25 animate-pulse"
    : (phase === "transcribing" || phase === "processing" || phase === "match")
      ? "p-2.5 rounded-full bg-paper-accent/60 text-white cursor-not-allowed shadow-md shadow-paper-accent/20"
      : "p-2.5 rounded-full bg-paper-accent text-white hover:bg-paper-accent2 active:scale-95 transition-all shadow-md shadow-paper-accent/25";

  const dockLabel = phase === "recording" ? "停止" :
                    phase === "transcribing" ? "转写中" :
                    phase === "input" ? "打字" :
                    phase === "processing" ? "想想" :
                    phase === "match" ? "结果" :
                    "语音";

  const btnLabel = phase === "recording" ? `${fmtTime(elapsed)} · 停止` :
                   phase === "transcribing" ? "小麦转写中..." :
                   phase === "input" ? "语音快记" :
                   phase === "processing" ? "小麦帮你想想..." :
                   phase === "match" ? "查看结果" :
                   "语音快记";

  return (
    <>
      {/* hintVariant：空日历引导里的大按钮 */}
      {hintVariant && (phase === "idle" || phase === "menu") ? (
        <button
          onClick={() => { setPhase("menu"); }}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-gradient-to-r from-amber-400 to-orange-400 text-white font-medium text-sm hover:from-amber-500 hover:to-orange-500 transition active:scale-95 shadow-sm"
        >
          <Mic size={16} />
          试试语音快记
        </button>
      ) : hintVariant ? (
        // hintVariant 录音中/处理中：显示对应 UI
        <button
          onClick={() => { if (phase === "recording") stopRecording(); }}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-paper-surface border border-paper-line text-paper-ink text-sm transition"
        >
          {phase === "recording" ? <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" /> : <Loader2 size={14} className="animate-spin" />}
          {phase === "recording" ? "点击停止" : "正在处理..."}
        </button>
      ) : null}

      {/* 底部导航栏按钮 — 留在 nav 原位 */}
      {dockVariant ? (
        // 🫧 悬浮胶囊坞：中心强调圆钮
        <button
          onClick={() => {
            if (phase === "processing" || phase === "match") return;
            if (phase === "recording") stopRecording();
            else if (phase === "menu" || phase === "input") cancel();
            else setPhase("menu");
          }}
          className={dockBtnClass}
          aria-label={dockLabel}
          title={dockLabel}
        >
          {phase === "processing" ? <Loader2 size={18} className="animate-spin" /> :
           phase === "match" ? <Xiaomai mood="happy" size={22} /> :
           phase === "recording" ? <Mic size={18} /> :
           <Mic size={18} />}
        </button>
      ) : !hintVariant ? (
        // 默认：原底部导航栏按钮（只在既不是 dockVariant 也不是 hintVariant 时渲染）
        <button
          onClick={() => {
            if (phase === "processing" || phase === "match") return;
            if (phase === "recording") stopRecording();
            else if (phase === "menu" || phase === "input") cancel();
            else setPhase("menu");
          }}
          className={btnClass}
        >
          {phase === "processing" ? <Loader2 size={16} className="animate-spin" /> :
           phase === "match" ? <Xiaomai mood="happy" size={18} /> :
           phase === "recording" ? <Mic size={16} /> :
           <Mic size={16} />}
          <span>{btnLabel}</span>
        </button>
      ) : null}

      {/* Portal：fixed 元素渲染到 body，突破 nav stacking context */}
      {createPortal(<>
        {/* 🔑 AI 润色中全屏遮罩 */}
        {isAiPolishing && (
          <div className="fixed inset-0 z-[200] flex flex-col items-center justify-center bg-paper-bg/97 backdrop-blur-sm">
            <div className="w-16 h-16 rounded-full border-4 border-paper-line border-t-paper-accent animate-spin" />
            <div className="mt-4 text-paper-ink font-medium flex items-center gap-2">
              <Xiaomai mood="thinking" size={28} />
              正在整理你的日记...
            </div>
            <div className="mt-1 text-sm text-slate-500">稍等几秒，马上好</div>
          </div>
        )}

        {/* 底部弹出面板 */}
      {phase !== "idle" && (
        <>
        {/* 透明 backdrop — 只负责点外部收起，不挡视觉 */}
        <div className="fixed inset-0 z-40" onClick={cancel} />
        <div className="fixed inset-x-0 bottom-0 z-50 bg-paper-bg border-t border-paper-line shadow-2xl animate-slide-up">
          <div className="max-w-2xl mx-auto px-4 py-4 space-y-4">

            {/* ===== 选项菜单：录音 / 文字 ===== */}
            {phase === "menu" && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    onClick={startRecording}
                    className="py-3 rounded-xl bg-paper-surface border border-paper-line hover:bg-paper-line/50 active:scale-95 text-paper-ink text-sm flex flex-col items-center gap-1.5 transition"
                  >
                    <Mic size={20} />
                    <div>语音录音</div>
                    <div className="text-xs text-paper-ink2 text-xs font-normal">说话即记录</div>
                  </button>
                  <button
                    onClick={() => setPhase("input")}
                    className="py-3 rounded-xl bg-paper-surface border border-paper-line hover:bg-paper-line/50 active:scale-95 text-paper-ink text-sm flex flex-col items-center gap-1.5 transition"
                  >
                    <PenLine size={20} />
                    <div>打字输入</div>
                    <div className="text-xs text-paper-ink2 text-xs font-normal">手动写几句话</div>
                  </button>
                </div>
              </>
            )}

            {/* ===== 录音中 ===== */}
            {phase === "recording" && (
              <>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-paper-line flex items-center justify-center">
                      <span className="w-3 h-3 rounded-full bg-paper-ink animate-pulse" />
                    </div>
                    <div>
                      <div className="font-medium text-paper-ink">正在录音...</div>
                      <div className="text-xs text-paper-ink2">{fmtTime(elapsed)} · 说话中</div>
                    </div>
                  </div>
                  <button onClick={cancel} className="text-paper-ink2 hover:text-paper-ink text-sm">取消</button>
                </div>
                <div className="bg-paper-surface rounded-xl border border-paper-line p-2.5 text-sm text-paper-ink min-h-[40px] max-h-28 overflow-y-auto">
                  {transcript || <span className="text-paper-ink3/60">正在听你说...</span>}
                </div>
                <button
                  onClick={stopRecording}
                  className="w-full py-3 rounded-xl bg-paper-surface border border-paper-line hover:bg-paper-line/50 active:scale-95 text-paper-ink font-medium flex items-center justify-center gap-3"
                >
                  <div className="w-3 h-3 bg-paper-card rounded-sm" />
                  停止录音 · {fmtTime(elapsed)}
                </button>
              </>
            )}

            {/* ===== 手动输入 ===== */}
            {phase === "input" && (
              <>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <PenLine size={18} className="text-paper-ink" />
                    <div className="font-medium text-paper-ink">文字输入</div>
                  </div>
                  <button onClick={cancel} className="text-paper-ink2 hover:text-paper-ink text-sm">取消</button>
                </div>
                <textarea
                  value={typedText}
                  onChange={(e) => setTypedText(e.target.value)}
                  placeholder="写一句话，比如：今天花了50块买奶茶"
                  rows={3}
                  className="w-full bg-paper-surface rounded-xl border border-paper-line p-2.5 text-base text-paper-ink resize-none focus:outline-none focus:border-paper-accent min-h-[80px]"
                />
                <button
                  onClick={submitTyped}
                  disabled={!typedText.trim()}
                  className="w-full py-3 rounded-xl bg-paper-surface border border-paper-line text-paper-ink font-medium hover:bg-paper-line/50 active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  ✨ 帮你分析这句话
                </button>
              </>
            )}

            {/* ===== 小麦转写中 ===== */}
            {phase === "transcribing" && (
              <div className="flex items-center gap-3 py-4">
                <Loader2 size={22} className="animate-spin text-paper-ink" />
                <div>
                  <div className="font-medium text-paper-ink">正在识别语音...</div>
                  <div className="text-xs text-paper-ink2">小麦转写中，稍等 2-3 秒</div>
                </div>
              </div>
            )}

            {/* ===== AI 处理中 ===== */}
            {phase === "processing" && (
              <div className="flex items-center gap-3 py-4">
                <Loader2 size={22} className="animate-spin text-paper-ink" />
                <div>
                  <div className="font-medium text-paper-ink">帮你琢磨...</div>
                  <div className="text-xs text-paper-ink2">识别意图 → 匹配模板</div>
                </div>
              </div>
            )}

            {/* ===== 匹配结果 ===== */}
            {phase === "match" && result && matchedTemplate && (
              <>
                <div className="flex items-center gap-2">
                  <Sparkles size={16} className="text-paper-ink" />
                  <div className="font-medium text-paper-ink">为你推荐模板</div>
                </div>

                {/* 主推荐 */}
                <div className="flex items-center gap-4 p-3 rounded-xl border border-paper-accent/40 bg-paper-accent/5">
                  <div className="text-4xl">{matchedTemplate.icon}</div>
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold text-paper-ink text-lg">{matchedTemplate.name}</div>
                    <div className="text-xs text-paper-ink2 truncate">{matchedTemplate.description}</div>
                    {!result.reason.startsWith("你手动") && (
                      <div className="text-xs text-paper-ink mt-1 flex items-center gap-1"><Xiaomai mood="cheer" size={18} /> {result.reason}</div>
                    )}
                  </div>
                </div>

                {/* top 2-3 候选让用户选 */}
                {result.candidates && result.candidates.length > 1 && (() => {
                  const tplList: { id: string; name: string; icon: string }[] = [...TEMPLATES, ...userTemplates as any];
                  const others: { c: { templateId: string; confidence: number }; tpl: { id: string; name: string; icon: string } }[] = result.candidates
                    .filter((c) => c.templateId !== result.templateId)
                    .slice(0, 2)
                    .map((c) => ({ c, tpl: tplList.find((t) => t.id === c.templateId)! }))
                    .filter((x) => x.tpl);
                  if (!others.length) return null;
                  return (
                    <div>
                      <div className="text-[11px] text-paper-ink3 mb-1.5">或者选别的：</div>
                      <div className="flex gap-2">
                        {others.map(({ c, tpl }) => (
                          <button
                            key={c.templateId}
                            onClick={() => {
                              setResult((prev) => prev && { ...prev, templateId: c.templateId, reason: `你手动选了 ${tpl.name}` });
                            }}
                            className={`shrink-0 flex items-center gap-1.5 h-9 px-3 rounded-xl border text-xs transition ${
                              result.templateId === c.templateId
                                ? "bg-paper-accent text-paper-card border-paper-accent"
                                : "bg-paper-surface text-paper-ink2 border-paper-line hover:border-paper-ink3"
                            }`}
                          >
                            <span className="text-base">{tpl.icon}</span>
                            <span className="font-medium">{tpl.name}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })()}

                {/* 🔑 文字可编辑 —— 改 AI 识别错的地方 */}
                <div className="space-y-1">
                  <div className="text-[11px] text-paper-ink3 flex items-center justify-between">
                    <span>你说（可编辑）</span>
                    {result.transcript.length > 100 && (
                      <span>{result.transcript.length} 字</span>
                    )}
                  </div>
                  <textarea
                    value={result.transcript}
                    onChange={(e) => setResult(prev => prev && { ...prev, transcript: e.target.value })}
                    rows={Math.min(3, Math.max(2, Math.ceil(result.transcript.length / 30)))}
                    className="w-full bg-paper-surface rounded-xl border border-paper-line p-2 text-sm text-paper-ink resize-none focus:outline-none focus:border-paper-accent min-h-[40px] max-h-28"
                  />
                </div>

                {/* 🔑 换模板面板 —— 点击"🔀 换个模板"展开 */}
                {showTemplatePicker && (
                  <div className="bg-paper-surface rounded-xl border border-paper-line p-2 space-y-3">
                    {/* 系统模板 */}
                    <div>
                      <div className="text-[11px] text-paper-ink3 mb-1 px-1">📦 系统模板</div>
                      <div className="grid grid-cols-4 gap-1.5">
                        {TEMPLATES.map(tpl => {
                          const selected = tpl.id === result.templateId;
                          return (
                            <button
                              key={tpl.id}
                              onClick={() => {
                                setResult(prev => prev && {
                                  ...prev,
                                  templateId: tpl.id,
                                  reason: `你手动选择了 ${tpl.name}`,
                                });
                                setShowTemplatePicker(false);
                              }}
                              className={`py-2 rounded-lg text-center transition active:scale-95 ${
                                selected
                                  ? "bg-paper-accent/15 border border-paper-accent text-paper-ink"
                                  : "bg-paper-bg border border-paper-line text-paper-ink2 hover:bg-paper-line/30"
                              }`}
                            >
                              <div className="text-xl leading-none">{tpl.icon}</div>
                              <div className="text-[10px] mt-0.5 truncate">{tpl.name}</div>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* 用户模板（如果有的话） */}
                    {userTemplates.length > 0 && (
                      <div>
                        <div className="text-[11px] text-paper-ink3 mb-1 px-1">🌿 我的模板</div>
                        <div className="grid grid-cols-4 gap-1.5">
                          {userTemplates.map(tpl => {
                            const selected = tpl.id === result.templateId;
                            return (
                              <button
                                key={tpl.id}
                                onClick={() => {
                                  setResult(prev => prev && {
                                    ...prev,
                                    templateId: tpl.id,
                                    reason: `你手动选择了 ${tpl.name}`,
                                  });
                                  setShowTemplatePicker(false);
                                }}
                                className={`py-2 rounded-lg text-center transition active:scale-95 ${
                                  selected
                                    ? "bg-paper-accent/15 border border-paper-accent text-paper-ink"
                                    : "bg-paper-bg border border-paper-line text-paper-ink2 hover:bg-paper-line/30"
                                }`}
                              >
                                <div className="text-xl leading-none">{tpl.icon || "📋"}</div>
                                <div className="text-[10px] mt-0.5 truncate">{tpl.name}</div>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 按钮区 —— 加了"🔀 换个模板" */}
                <div className="flex gap-2 pt-1">
                  <button
                    onClick={cancel}
                    className="flex-1 py-2.5 rounded-xl border border-paper-line text-paper-ink2 text-sm hover:bg-paper-surface"
                  >
                    重新输入
                  </button>
                  <button
                    onClick={() => setShowTemplatePicker(v => !v)}
                    className={`flex-1 py-2.5 rounded-xl border text-sm transition ${
                      showTemplatePicker
                        ? "bg-paper-accent/15 border-paper-accent text-paper-ink"
                        : "border-paper-line text-paper-ink2 hover:bg-paper-surface"
                    }`}
                  >
                    🔀 换模板
                  </button>
                  <button
                    onClick={confirmAndGo}
                    className="flex-[2] py-2.5 rounded-xl bg-paper-surface border border-paper-accent text-paper-ink text-sm font-medium hover:bg-paper-accent/10 active:scale-95"
                  >
                    ✨ 用这个模板
                  </button>
                </div>
              </>
            )}

            {/* 错误提示 */}
            {error && (
              <div className="bg-amber-50 text-amber-800 text-sm rounded-lg px-3 py-2 border border-amber-200">
                ⚠️ {error}
              </div>
            )}
          </div>
        </div>
        </>
      )}
      </>, document.body)}
    </>
  );
}
