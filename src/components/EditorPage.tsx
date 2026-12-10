import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type CSSProperties } from "react";
import { ArrowLeft, Trash2, Save, Mic, ImagePlus, FileText, Smile, Loader2, FileAudio, Music, Bot, MapPin, RefreshCw, Plus, Pencil } from "lucide-react";
import type { Diary, DiaryBlock, MoodId } from "../types";
import { uid } from "../types";
import { MOOD_TAGS, moodById, today, PROMPTS, fmtDateLocal } from "../data";
import { transcribeAudio, listTemplates, saveTemplate, updateTemplate, deleteTemplate, listPapers, patchCapsule, type UserTemplate, type UserPaper } from "../api";
import { cachedGet, peek, invalidate } from "../dataCache";
import { polishTranscript, recommendBooks, kickoffBookNote, inferMilestoneInfo, quickRuleMatch, getAiProvider, type BookRecommendation } from "../ai";
import { fetchWeather, fetchLocation, fetchLocationAuto, type LocationResult } from "../weather";
import { fetchNearbyPois, type Poi } from "../services/poi";
import TextBlock from "./TextBlock";
import ImageBlock from "./ImageBlock";
import AudioBlock from "./AudioBlock";
import { PRESET_PAPERS, matchPreset } from "../presetPapers";
import { TEMPLATES, templateById } from "../templates";
import { categoriesByDir, resolveCategory } from "../categories";
import { isIOSBrowser, isAndroidBrowser } from "../platform";
import GridSnap from "./GridSnap";
import ConfirmDialog from "./ConfirmDialog";
import PromptDialog from "./PromptDialog";
import { toast, notify, confirmAsync } from "../uiFeedback";
import MiniAiBubble from "./MiniAiBubble";
import Xiaomai from "./Xiaomai";
import { useHint } from "./useOnce";
import { useIsPc } from "../layoutMode";
import MentionHints from "./MentionHints";
import type { MentionItem } from "../api";
import { wheatShower } from "../celebrate";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

function gpsFailedMessage(err?: LocationResult["gpsError"]): string {
  switch (err) {
    case "timeout": return "GPS 超时，IP 定位也失败了。点右侧重试或检查权限";
    case "denied": return "定位权限被拒绝，在浏览器设置里允许后重试";
    case "unavailable": return "此设备无 GPS 模块";
    default: return "定位失败，点右侧重试";
  }
}

interface Props {
  initialDiary?: Diary;
  initialTemplateId?: string;
  /** 新建时预填的日期（补写昨天），不传就是今天 */
  initialDate?: string;
  initialPolished?: {
    title?: string;
    blocks?: DiaryBlock[];
    moodId?: MoodId;
    tags?: string[];
  };
  onSave: (d: Diary) => Promise<void>;
  onSoftDelete: (d: Diary) => void;
  onCancel: () => void;
  /** 新建日记第一次保存成功后调用（App 里用来跳回「今天」页看小麦的回应） */
  onCreated?: (d: Diary) => void;
  allDiaries?: Diary[];  // 记账月汇总需要
}

interface PendingRecording {
  blob: Blob;
  dataUrl: string;
  durationMs: number;
  speechText?: string; // Web Speech API 实时转写结果（可编辑后落字）
}

function dateStr(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const cn = ["日", "一", "二", "三", "四", "五", "六"];
  const w = new Date(y, m - 1, d).getDay();
  return `${y} 年 ${m} 月 ${d} 日 · 周${cn[w]}`;
}

function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m}分${r}秒` : `${m}分`;
}

function promptForDate(dateStr: string): string {
  // 用日期哈希固定同一天的 prompt，每天换
  const [y, m, d] = dateStr.split("-").map(Number);
  const seed = (y * 1000 + m * 50 + d) % PROMPTS.length;
  return PROMPTS[seed];
}

// 这些模板标题可以不填：保存时用第一句话当标题
const PAPER_DEFAULT_KEY = "mydiary.paper.default";
function readPaperDefault(): { wallpaper: string; showLines: boolean } | null {
  try { return JSON.parse(localStorage.getItem(PAPER_DEFAULT_KEY) || "null"); } catch { return null; }
}
const TITLE_OPTIONAL_TEMPLATES = new Set(["diary", "gratitude", "health", "sports", "travel"]);
// 只有普通日记显示写作提示和停笔提醒（其他模板有自己的块，不打扰）
const PROMPT_TEMPLATES = new Set(["diary", "gratitude"]);

function autoTitleFrom(blocks: DiaryBlock[]): string {
  const t = blocks.find((b) => b.kind === "text" && b.content && b.content.trim());
  if (!t) return "";
  const first = t.content.trim().split(/[\n。！？!?]/)[0].trim();
  return first.length > 18 ? first.slice(0, 18) + "…" : first;
}

// 🔑 可拖拽的 block 壳 — handle 模式
// setNodeRef 给 block（排序列表锚点），listeners 只给把手（触发点）
// → block 内容区域正常交互，只有把手能触发拖拽
function SortableBlock({ id, children }: { id: string; children: ReactNode }) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  // 手机触摸时临时显示把手（iOS 无 hover，用 touch 模拟）
  const [showHandle, setShowHandle] = useState(false);

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    zIndex: isDragging ? 50 : "auto",
  };

  // 触摸时显示把手 3 秒后自动隐藏
  const handleTouchStart = useCallback(() => {
    setShowHandle(true);
    window.setTimeout(() => setShowHandle(false), 3000);
  }, []);

  return (
    <div
      ref={setNodeRef}
      style={style}
      onTouchStart={handleTouchStart}
      className={`relative group ${isDragging ? "shadow-lg rounded-lg" : ""}`}
    >
      {/* 拖拽把手 — 默认隐藏
          桌面: hover/focus 显示
          手机: onTouchStart 显示 3 秒
          拖拽中: 始终可见 */}
      <button
        type="button"
        {...attributes}
        {...listeners}
        className={`absolute -left-2 top-4 w-6 h-8 flex items-center justify-center cursor-grab active:cursor-grabbing select-none z-10
                    transition-opacity duration-150
                    ${isDragging || showHandle
                      ? "opacity-100"
                      : "opacity-0 group-hover:opacity-100 focus:opacity-100"}`}
        style={{
          WebkitTouchCallout: "none",
          userSelect: "none",
          touchAction: "none",
        }}
        aria-label="拖动排序"
      >
        <span className={`text-base leading-none ${isDragging ? "text-paper-accent" : "text-paper-ink3"}`}>⋮⋮</span>
      </button>
      {children}
    </div>
  );
}

/**
 * 单个日记块（行）的渲染单元。
 *
 * 为什么要单独抽出来 + memo
 * ------------------------
 * 原来这一大段 JSX 内联在 EditorPage 的 `blocks.map` 里，于是「敲一个字」
 * 就会重建整个编辑器的所有块（长日记里等于每帧几十上百个块重渲染）。
 * 抽成独立组件并按 block 引用做浅比较后，只有「被改的那一个块」重渲染，
 * 其余块直接命中 memo 提前返回。
 *
 * 行为等价性
 * ----------
 * 本组件的 JSX 是原内联代码原样搬移，仅做两处机械替换：
 *   - `b`        → `block`
 *   - `idx === blocks.length - 1` → `isLast`
 * 除 props 化外没有任何逻辑、顺序、条件分支的改动。
 */
interface BlockRowProps {
  block: DiaryBlock;
  /** 是否为列表最后一块（原代码用它补 24px 底部留白） */
  isLast: boolean;
  updateBlock: (id: string, patch: Partial<DiaryBlock>) => void;
  markDeleted: (id: string) => void;
  restoreBlock: (id: string) => void;
  textareaRefs: { current: Map<string, HTMLTextAreaElement> };
}

const BlockRow = memo(function BlockRow({
  block: b,
  isLast,
  updateBlock,
  markDeleted,
  restoreBlock,
  textareaRefs,
}: BlockRowProps) {
  return (
    <SortableBlock id={b.id}>
      <div data-block-id={b.id} className={`relative px-4 md:px-6 ${b.deleted ? "opacity-60 pointer-events-none" : ""}`}>
        {/* deleted 时：CSS line-through 盖在字上 + 右上角恢复按钮（可点）*/}
        {b.deleted && (
          <button
            onClick={(e) => { e.stopPropagation(); restoreBlock(b.id); }}
            className="absolute top-1 right-2 z-10 px-2 py-0.5 rounded-md bg-paper-surface border border-paper-line text-xs text-paper-accent hover:border-paper-accent active:scale-95 transition pointer-events-auto"
            title="恢复"
          >↩️ 恢复</button>
        )}
        {b.kind === "text" && (
          <TextBlock
            block={b}
            onChange={(c) => updateBlock(b.id, { content: c })}
            onRemove={() => markDeleted(b.id)}
            extraClass={b.deleted ? "line-through decoration-red-400 decoration-2" : ""}
            onTextareaRef={(el) => {
              if (el) textareaRefs.current.set(b.id, el);
              else textareaRefs.current.delete(b.id);
            }}
          />
        )}
        {b.kind === "image" && (
          <GridSnap minRows={2}><ImageBlock block={b} onUpdate={(patch) => updateBlock(b.id, patch)} onRemove={() => markDeleted(b.id)} /></GridSnap>
        )}
        {b.kind === "audio" && (
          <GridSnap minRows={3}><AudioBlock block={b} onRemove={() => markDeleted(b.id)} /></GridSnap>
        )}

        {/* heading — 小标题，加粗 */}
        {b.kind === "heading" && (
          <div className="py-1.5 group flex items-center gap-2">
            <input
              type="text"
              value={b.content}
              onChange={(e) => updateBlock(b.id, { content: e.target.value })}
              placeholder="标题..."
              className={`flex-1 bg-transparent outline-none font-bold placeholder:text-paper-ink3 ${
                (b.level ?? 2) === 1 ? "text-2xl" : (b.level ?? 2) === 3 ? "text-base" : "text-lg"
              } text-paper-ink`}
            />
            <button
              onClick={() => markDeleted(b.id)}
              className="opacity-0 group-hover:opacity-100 text-paper-ink3 hover:text-red-500 text-sm transition"
              title="删除"
            >×</button>
          </div>
        )}

        {/* number — 数字输入（记账用） */}
        {b.kind === "number" && (
          <div className="py-1 group flex items-center gap-3">
            <span className="text-sm text-paper-ink2 w-16 shrink-0">{b.label ?? "金额"}</span>
            {b.unit && <span className="text-lg text-paper-ink font-semibold">{b.unit}</span>}
            <input
              type="number"
              inputMode="decimal"
              value={b.value ?? ""}
              onChange={(e) => updateBlock(b.id, { value: e.target.value ? Number(e.target.value) : undefined })}
              placeholder="0"
              className="flex-1 bg-transparent outline-none text-lg text-paper-ink font-semibold min-w-0"
            />
            <button
              onClick={() => markDeleted(b.id)}
              className="opacity-0 group-hover:opacity-100 text-paper-ink3 hover:text-red-500 text-sm transition"
              title="删除"
            >×</button>
          </div>
        )}

        {/* divider — 虚线分隔 */}
        {b.kind === "divider" && (
          <div className="py-2 flex items-center gap-3 group">
            <div className="flex-1 h-px border-t border-dashed border-paper-line" />
            <button
              onClick={() => markDeleted(b.id)}
              className="opacity-0 group-hover:opacity-100 text-paper-ink3 hover:text-red-500 text-sm transition"
              title="删除"
            >×</button>
            <div className="flex-1 h-px border-t border-dashed border-paper-line" />
          </div>
        )}

        {/* checkbox — 可勾选的待办 */}
        {b.kind === "checkbox" && (
          <div className="py-1 group flex items-center gap-2">
            <button
              onClick={() => updateBlock(b.id, { checked: !b.checked })}
              className={`w-5 h-5 rounded-md border-2 shrink-0 flex items-center justify-center transition ${
                b.checked
                  ? "bg-paper-accent border-paper-accent text-white"
                  : "border-paper-line hover:border-paper-accent"
              }`}
              title={b.checked ? "取消勾选" : "勾选"}
            >
              {b.checked && <span className="text-xs leading-none">✓</span>}
            </button>
            <input
              type="text"
              value={b.content}
              onChange={(e) => updateBlock(b.id, { content: e.target.value })}
              placeholder="待办事项..."
              className={`flex-1 bg-transparent outline-none text-sm placeholder:text-paper-ink3 min-w-0 ${
                b.checked ? "text-paper-ink3 line-through" : "text-paper-ink"
              }`}
            />
            <button
              onClick={() => markDeleted(b.id)}
              className="opacity-0 group-hover:opacity-100 text-paper-ink3 hover:text-red-500 text-sm transition"
              title="删除"
            >×</button>
          </div>
        )}

        {/* finance_item — 记账流水 */}
        {b.kind === "finance_item" && (
          <FinanceItemRow
            block={b}
            onChange={(patch) => updateBlock(b.id, patch)}
            onRemove={() => markDeleted(b.id)}
          />
        )}

        {/* book — 书籍信息 + 进度条 */}
        {b.kind === "book" && (
          <div className="py-2 group">
            <div className="rounded-xl border border-paper-line bg-paper-surface/60 p-3">
              <div className="flex items-start gap-3">
                <div className="text-3xl shrink-0">📚</div>
                <div className="flex-1 min-w-0">
                  <input
                    type="text"
                    value={b.content}
                    onChange={(e) => {
                      updateBlock(b.id, { content: e.target.value, bookId: e.target.value });
                    }}
                    placeholder="《书名》"
                    className="w-full bg-transparent outline-none text-lg font-bold text-paper-ink placeholder:text-paper-ink3"
                  />
                  <input
                    type="text"
                    value={b.author ?? ""}
                    onChange={(e) => updateBlock(b.id, { author: e.target.value })}
                    placeholder="作者"
                    className="w-full bg-transparent outline-none text-sm text-paper-ink2 placeholder:text-paper-ink3 mt-0.5"
                  />
                  {/* 进度条 */}
                  <div className="mt-2.5">
                    <div className="flex items-center justify-between text-xs text-paper-ink2 mb-1">
                      <span>进度</span>
                      <span>
                        <input
                          type="number"
                          inputMode="numeric"
                          value={b.currentPage ?? 0}
                          onChange={(e) => updateBlock(b.id, { currentPage: e.target.value ? Number(e.target.value) : 0 })}
                          className="w-10 bg-transparent outline-none text-right text-paper-ink font-semibold"
                        />
                        {" / "}
                        <input
                          type="number"
                          inputMode="numeric"
                          value={b.totalPages ?? 200}
                          onChange={(e) => updateBlock(b.id, { totalPages: e.target.value ? Number(e.target.value) : 200 })}
                          className="w-10 bg-transparent outline-none text-right text-paper-ink"
                        />
                        {" 页"}
                      </span>
                    </div>
                    <div className="h-2 bg-paper-line/40 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-paper-accent rounded-full transition-all duration-300"
                        style={{
                          width: `${Math.min(100, ((b.currentPage ?? 0) / Math.max(1, b.totalPages ?? 1)) * 100)}%`,
                        }}
                      />
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => markDeleted(b.id)}
                  className="opacity-0 group-hover:opacity-100 text-paper-ink3 hover:text-red-500 text-sm transition shrink-0"
                  title="删除"
                >×</button>
              </div>
            </div>
          </div>
        )}

        {/* quote — 摘抄 */}
        {b.kind === "quote" && (
          <div className="py-1 group">
            <div className="flex gap-2 items-start">
              <div className="text-paper-accent text-lg leading-none mt-1 shrink-0">"</div>
              <textarea
                value={b.content}
                onChange={(e) => updateBlock(b.id, { content: e.target.value })}
                placeholder="摘抄一段喜欢的话..."
                rows={2}
                className="flex-1 bg-transparent outline-none text-sm text-paper-ink leading-relaxed placeholder:text-paper-ink3 resize-none border-l-2 border-paper-accent/40 pl-2 py-1"
              />
              <div className="flex flex-col items-end gap-1 shrink-0">
                <input
                  type="number"
                  inputMode="numeric"
                  value={b.pageNumber ?? ""}
                  onChange={(e) => updateBlock(b.id, { pageNumber: e.target.value ? Number(e.target.value) : undefined })}
                  placeholder="页"
                  className="w-12 bg-transparent outline-none text-xs text-paper-ink2 text-right placeholder:text-paper-ink3"
                  title="页码"
                />
                <button
                  onClick={() => markDeleted(b.id)}
                  className="opacity-0 group-hover:opacity-100 text-paper-ink3 hover:text-red-500 text-xs transition"
                  title="删除"
                >×</button>
              </div>
            </div>
          </div>
        )}

        {isLast && <div className="h-6" />}
      </div>
    </SortableBlock>
  );
});

export default function EditorPage({ initialDiary, initialDate, initialTemplateId, initialPolished, onSave, onSoftDelete, onCancel, onCreated, allDiaries }: Props) {
  const [title, setTitle] = useState(initialPolished?.title ?? initialDiary?.title ?? "");
  // 日期可以改：补写昨天、出游回来补几天（不能选未来）
  const [date, setDate] = useState(initialDiary?.date ?? initialDate ?? today());
  const [moodId, setMoodId] = useState<MoodId | null>(initialPolished?.moodId ?? initialDiary?.moodId ?? null);
  const [blocks, setBlocksRaw] = useState<DiaryBlock[]>(() => {
    const raw = initialPolished?.blocks?.length      ? initialPolished.blocks
      : initialDiary?.blocks?.length
        ? initialDiary.blocks
        : [{ id: uid("b"), kind: "text" as const, content: "" }];
    // 初始值也走 normalize，避免历史数据里有相邻 text block
    const out: DiaryBlock[] = [];
    for (const b of raw) {
      if (b.kind === "text" && out.length && out[out.length - 1].kind === "text") {
        const last = out[out.length - 1];
        const sep = last.content && b.content ? "\n" : "";
        out[out.length - 1] = { ...last, content: (last.content + sep + b.content).trim() };
      } else {
        out.push({ ...b });
      }
    }
    while (out.length > 1 && out[out.length - 1].kind === "text" && !out[out.length - 1].content.trim()) out.pop();
    if (out[out.length - 1].kind !== "text") out.push({ id: uid("t"), kind: "text" as const, content: "" });
    return out;
  });

  // 底部常驻输入框（Notion 风格：不用 useEffect 自动 focus，直接点击就能弹键盘）

  // normalizeBlocks — 清理 blocks 数组，保证：
  // 1. 没有相邻的 text block（合并成一个，用 \n 分隔）
  // 2. 没有空 text block（除了最后一个可以是空的让用户继续写）
  // 3. 数组最后一定有一个 text block（如果全是 media 或空数组就补一个）
  const normalizeBlocks = (arr: DiaryBlock[]): DiaryBlock[] => {
    if (!arr.length) return [{ id: uid("b"), kind: "text", content: "" }];
    const out: DiaryBlock[] = [];
    for (const b of arr) {
      // deleted 的 block 直接保留，不参与合并判断
      if (b.deleted) {
        out.push({ ...b });
        continue;
      }
      if (b.kind === "text") {
        // 找 out 里最后一个非 deleted 的 text block 才合并
        // 但！两个都有内容的 text block 不合并（用户明确想分开）
        const lastReal = [...out].reverse().find(x => !x.deleted);
        if (lastReal && lastReal.kind === "text") {
          // 只合并"空 + 有"或"空 + 空"，不合并"有 + 有"
          if (!lastReal.content.trim() || !b.content.trim()) {
            const sep = lastReal.content && b.content ? "\n" : "";
            const idx = out.lastIndexOf(lastReal);
            out[idx] = { ...lastReal, content: (lastReal.content + sep + b.content).trim() };
          } else {
            // 两个都有内容 → 保持独立！
            out.push({ ...b });
          }
        } else {
          out.push({ ...b });
        }
      } else {
        out.push({ ...b });
      }
    }
    // 去掉末尾的空 text block（但跳过 deleted 的）
    while (out.length > 1) {
      const last = out[out.length - 1];
      if (last.kind === "text" && !last.deleted && !last.content.trim()) out.pop();
      else break;
    }
    // 确保最后一个（非 deleted）是 text block
    const lastRealIdx = [...out].reverse().findIndex(x => !x.deleted);
    if (lastRealIdx !== -1) {
      const realLast = out[out.length - 1 - lastRealIdx];
      if (realLast.kind !== "text") {
        out.push({ id: uid("t"), kind: "text", content: "" });
      }
    }
    return out;
  };

  // wrapper: 所有 setBlocks 调用都走这个，自动 normalize
  const setBlocks = (updater: DiaryBlock[] | ((prev: DiaryBlock[]) => DiaryBlock[])) => {
    setBlocksRaw((prev) => {
      const next = typeof updater === "function" ? (updater as (p: DiaryBlock[]) => DiaryBlock[])(prev) : updater;
      return normalizeBlocks(next);
    });
  };

  // 🔑 dnd-kit 拖拽配置
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 5, // 移动 5px 才触发拖拽，避免跟滚动冲突
      },
    })
  );

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    // 🔑 直接 setBlocksRaw，跳过 normalize — reorder 不会产生相邻 text block，normalize 反而会干扰
    setBlocksRaw((prev) => {
      const oldIndex = prev.findIndex((b) => b.id === active.id);
      const newIndex = prev.findIndex((b) => b.id === over.id);
      if (oldIndex < 0 || newIndex < 0) return prev;
      return arrayMove(prev, oldIndex, newIndex);
    });
  }
  const [showMood, setShowMood] = useState(false);
  const [weather, setWeather] = useState(initialDiary?.weather ?? null);
  const [location, setLocation] = useState(initialDiary?.location ?? null);
  const [locationSource, setLocationSource] = useState<LocationResult["source"] | null>(null);
  const [locationError, setLocationError] = useState<LocationResult["gpsError"]>();
  const [locationLoading, setLocationLoading] = useState(false);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [nearbyPois, setNearbyPois] = useState<Poi[]>([]);
  const [nearbyLoading, setNearbyLoading] = useState(false);
  const [nearbyError, setNearbyError] = useState<string | null>(null);
  const [nearbyAbortRef, setNearbyAbortRef] = useState<AbortController | null>(null);

  // === 手机调试面板 ===
  const _debugOpen = useState(false); void _debugOpen;
  const _debugLogs = useState<{ t: string; msg: string; level: "info" | "warn" | "error" }[]>([]); void _debugLogs;
  const pushLog = (msg: string, level: "info" | "warn" | "error" = "info") => {
        // setDebugLogs removed
    // 同时写到 console（电脑上 F12 也能看）
    if (level === "info") console.info("[mydiary]", msg);
    else if (level === "warn") console.warn("[mydiary]", msg);
    else console.error("[mydiary]", msg);
  };

  const [capsuleDays, setCapsuleDays] = useState<number | null>(null);
  const [showCapsuleMenu, setShowCapsuleMenu] = useState(false);
  const [wallpaper, setWallpaper] = useState<string | undefined>(() => initialDiary ? initialDiary.wallpaper : (initialTemplateId ? undefined : (readPaperDefault()?.wallpaper || undefined)));
  const [showLines, setShowLines] = useState<boolean>(() => initialDiary ? (initialDiary.showLines ?? true) : (initialTemplateId ? true : (readPaperDefault()?.showLines ?? true)));
  const [showWallpaperMenu, setShowWallpaperMenu] = useState(false);
  const [templateId, setTemplateId] = useState<string | undefined>(initialDiary?.templateId ?? initialTemplateId);
  const [showTemplateMenu, setShowTemplateMenu] = useState(false);
  const [myTemplates, setMyTemplates] = useState<UserTemplate[]>([]);
  const [loadingMyTemplates, setLoadingMyTemplates] = useState(false);
  const [showCustomBuilder, setShowCustomBuilder] = useState(false);
  const [builderName, setBuilderName] = useState("");
  const [builderIcon, setBuilderIcon] = useState("📋");
  const [builderKinds, setBuilderKinds] = useState<string[]>([]);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<UserTemplate | null>(null);
  const [myPapers, setMyPapers] = useState<UserPaper[]>([]);
  const [loadingPapers, setLoadingPapers] = useState(false);
  const wallpaperInputRef = useRef<HTMLInputElement>(null);
  const [saveToast, setSaveToast] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [recording, setRecording] = useState(false);
  const [pendingRec, setPendingRec] = useState<PendingRecording | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [tags, setTags] = useState<string[]>(initialPolished?.tags ?? initialDiary?.tags ?? []);
  const [showTagInput, setShowTagInput] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const [keyboardOffset, setKeyboardOffset] = useState(0);

  // iOS Safari 键盘弹起时用 visualViewport 检测高度变化
  useEffect(() => {
    const vv = (window as unknown as { visualViewport?: VisualViewport }).visualViewport;
    if (!vv) return;
    const update = () => {
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKeyboardOffset(kb);
    };
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    update();
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);

  // 自定义确认弹窗状态
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmSwitchTpl, setConfirmSwitchTpl] = useState(false);
  // 时间胶囊：改期输入弹窗 / 取消封存确认
  const [capsulePromptOpen, setCapsulePromptOpen] = useState(false);
  const [capsuleCancelOpen, setCapsuleCancelOpen] = useState(false);
  const [capsuleError, setCapsuleError] = useState<string | null>(null);
  const [aiBubbleOpen, setAiBubbleOpen] = useState(false);
  const [aiHintDismissed, setAiHintDismissed] = useState(false);
  // 写作体验：顶部「更多」折叠、停笔提示、草稿已存、提示换一个
  const [showMore, setShowMore] = useState(false);
  // 电脑版：信纸更宽、工具栏变成底部居中的浮动胶囊
  const isPc = useIsPc();
  const W = isPc ? "max-w-3xl" : "max-w-2xl";
  const [idleHint, setIdleHint] = useState(false);
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  const [promptShift, setPromptShift] = useState(0);
  const showDragHint = useHint("editor-drag", 3);
  const [dragHintOff, setDragHintOff] = useState(false);
  const [voiceBarOff, setVoiceBarOff] = useState(false);
  const [rememberPaper, setRememberPaper] = useState(() => { try { return !!localStorage.getItem(PAPER_DEFAULT_KEY); } catch { return false; } });
  // 勾了「记住」→ 换信纸时同步更新默认值
  useEffect(() => {
    if (!rememberPaper) return;
    try { localStorage.setItem(PAPER_DEFAULT_KEY, JSON.stringify({ wallpaper: wallpaper ?? "", showLines })); } catch { /* ignore */ }
  }, [rememberPaper, wallpaper, showLines]);
  // 暂存切换模板时选中的目标模板
  const pendingTplRef = useRef<string | undefined>(undefined);
  const pendingCustomTplRef = useRef<UserTemplate | undefined>(undefined);
  const lastFocusIdRef = useRef<string | null>(null);  // 光标最后在哪个块：图片/语音插在它后面
  const pendingFocusIdRef = useRef<string | null>(null);  // addBlock 后需要自动 focus 的 block id
  const textareaRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());  // block.id → textarea ref

  // ===== 模板管理 =====
  async function loadMyTemplates() {
    setLoadingMyTemplates(peek("templates:editor") === undefined);
    try {
      const data = await cachedGet("templates:editor", () => listTemplates("all"), { ttl: 60_000 });
      setMyTemplates(data.templates);
    } catch {
      // 登录过期或网络错误，静默
    } finally {
      setLoadingMyTemplates(false);
    }
  }

  async function deleteMyTemplate(id: string) {
    try {
      await deleteTemplate(id);
      setMyTemplates((prev) => prev.filter((t) => t.id !== id));
      // 模板库页面也读同一份数据，删完主动失效
      invalidate("templates");
    } catch {
      toast("删除失败", "error");
    }
  }

  async function loadPapers() {
    setLoadingPapers(peek("papers:editor") === undefined);
    try {
      const data = await cachedGet("papers:editor", () => listPapers("all"), { ttl: 60_000 });
      setMyPapers(data.papers);
    } catch {}
    finally {
      setLoadingPapers(false);
    }
  }

  function applyOfficialTemplate(tplId: string) {
    const hasContent = blocks.some(
      (b) => b.kind === "text" ? b.content.trim().length > 0 : !!b.content
    );
    // 🔴 只有"新建中"（从未保存过）才弹确认
    // 已保存过的日记（initialDiary 有值）→ 后端会自动新建一篇，原日记不动，无需弹窗
    if (hasContent && !initialDiary) {
      pendingTplRef.current = tplId;
      pendingCustomTplRef.current = undefined;
      setConfirmSwitchTpl(true);
      return;
    }
    doApplyOfficial(tplId);
  }

  function doApplyOfficial(tplId: string) {
    const tpl = templateById(tplId);
    if (!tpl) return;
    setTemplateId(tpl.id);
    setBlocks(tpl.defaultBlocks.map((b) => ({ ...b })));
    if (tpl.defaultTitle) setTitle(tpl.defaultTitle);
    if (tpl.defaultMoodId) setMoodId(tpl.defaultMoodId);
    if (tpl.wallpaper) setWallpaper(tpl.wallpaper);
    else if (tpl.id === "diary") setWallpaper(undefined);
    if (tpl.showLines !== undefined) setShowLines(tpl.showLines);
    if (tpl.defaultTags?.length) setTags([...tpl.defaultTags]);
    setShowTemplateMenu(false);
  }

  function applyMyTemplate(tpl: UserTemplate) {
    const hasContent = blocks.some(
      (b) => b.kind === "text" ? b.content.trim().length > 0 : !!b.content
    );
    if (hasContent && !initialDiary) {
      pendingCustomTplRef.current = tpl;
      pendingTplRef.current = undefined;
      setConfirmSwitchTpl(true);
      return;
    }
    doApplyMy(tpl);
  }

  function doApplyMy(tpl: UserTemplate) {
    setTemplateId(`custom-${tpl.id}`);
    setBlocks(tpl.blocks.map((b) => ({ ...b })));
    if (tpl.default_title) setTitle(tpl.default_title);
    if (tpl.default_mood_id) setMoodId(tpl.default_mood_id as MoodId);
    if (tpl.wallpaper) setWallpaper(tpl.wallpaper);
    if (tpl.show_lines !== undefined) setShowLines(tpl.show_lines);
    if (tpl.default_tags?.length) setTags([...tpl.default_tags]);
    setShowTemplateMenu(false);
  }

  // ===== 模板 Builder =====
  const COMPONENT_LABELS: Record<string, string> = {
    heading: "标题", text: "文字", divider: "分割线", checkbox: "待办",
    number: "数字", finance_item: "记账", quote: "摘抄", book: "读书笔记",
  };

  function blocksSummary(blocks: DiaryBlock[]): string {
    // 去重 + 保留顺序
    const seen = new Set<string>();
    const types: string[] = [];
    for (const b of blocks) {
      if (!seen.has(b.kind)) {
        seen.add(b.kind);
        types.push(b.kind);
      }
    }
    const labels = types.map((k) => COMPONENT_LABELS[k] || k);
    if (labels.length === 0) return "空模板";
    if (labels.length <= 3) return labels.join(" + ");
    return labels.slice(0, 2).join(" + ") + ` +${labels.length - 2}`;
  }

  const AVAILABLE_COMPONENTS = [
    { kind: "heading", label: "标题", icon: "📌" },
    { kind: "text", label: "文字", icon: "📝" },
    { kind: "divider", label: "分割线", icon: "➖" },
    { kind: "checkbox", label: "待办", icon: "☑️" },
    { kind: "number", label: "数字", icon: "🔢" },
    { kind: "finance_item", label: "记账", icon: "💰" },
    { kind: "quote", label: "摘抄", icon: "📖" },
    { kind: "book", label: "读书笔记", icon: "📚" },
  ];

  function toggleKind(kind: string) {
    setBuilderKinds((prev) =>
      prev.includes(kind) ? prev.filter((k) => k !== kind) : [...prev, kind]
    );
  }

  async function handleSaveBuilder() {
    if (!builderName.trim()) { toast("请输入模板名称"); return; }
    if (builderKinds.length === 0) { toast("至少选一个组件"); return; }

    setSavingTemplate(true);
    try {
      const newBlocks: DiaryBlock[] = builderKinds.map((kind) => {
        const base = { id: uid("b"), kind } as DiaryBlock;
        switch (kind) {
          case "heading": return { ...base, content: "标题", level: 2 };
          case "text": return { ...base, content: "" };
          case "divider": return { ...base, content: "" };
          case "checkbox": return { ...base, content: "待办事项", checked: false };
          case "number": return { ...base, content: "", label: "数值", unit: "", value: undefined };
          case "finance_item": return { ...base, content: "", direction: "expense", category: "", value: undefined };
          case "quote": return { ...base, content: "摘抄内容", pageNumber: undefined };
          case "book": return { ...base, content: "选择一本书", author: "", totalPages: 200, currentPage: 0, bookId: "" };
          default: return { ...base, content: "" };
        }
      });

      if (editingTemplate) {
        // 编辑模式 → 更新
        await updateTemplate({
          id: editingTemplate.id,
          name: builderName.trim(),
          icon: builderIcon,
          blocks: newBlocks,
        });
      } else {
        // 新建模式
        await saveTemplate({
          name: builderName.trim(),
          icon: builderIcon,
          blocks: newBlocks,
        });
      }

      // 清空
      setBuilderName("");
      setBuilderIcon("📋");
      setBuilderKinds([]);
      setEditingTemplate(null);
      setShowCustomBuilder(false);

      await loadMyTemplates();
      toast(editingTemplate ? "✅ 模板已更新" : "✅ 模板已保存！下次在模板选择里就能看到了", "ok");
    } catch (e: any) {
      toast("保存失败: " + (e?.message || e), "error");
    } finally {
      setSavingTemplate(false);
    }
  }

  // 添加标签（支持逗号/分号/空格分隔批量）
  const addTag = () => {
    const raw = tagInput.trim();
    if (!raw) return;
    const cleanList = raw
      .split(/[,，;；\s]+/)
      .map((s) => s.trim().replace(/^#+/, ""))
      .filter((s) => s.length > 0);
    setTags((prev) => {
      const set = new Set(prev);
      for (const c of cleanList) set.add(c);
      return Array.from(set);
    });
    setTagInput("");
  };

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);
  const savedIdRef = useRef<string | null>(initialDiary?.id ?? null);
  // 📝 本地草稿：每次改动 1.5 秒后写一次 localStorage，保存成功就删掉
  // 新建日记共用一个草稿位；编辑已有日记按 id 各存一份
  const draftKey = `mydiary.draft.v1.${initialDiary?.id ?? "new"}`;
  const [dirty, setDirty] = useState(false);          // 有没有没保存的改动
  const dirtyArmedRef = useRef(false);                 // 首次渲染不算改动
  const [draftOffer, setDraftOffer] = useState<any>(() => {
    // 从语音快记 / 今天页带内容进来的，不提示恢复（避免覆盖）
    if (initialPolished) return null;
    try {
      const d = JSON.parse(localStorage.getItem(`mydiary.draft.v1.${initialDiary?.id ?? "new"}`) || "null");
      if (!d) return null;
      if (Date.now() - d.at > 7 * 86400000) return null;                     // 超过 7 天的草稿不提示
      if (initialDiary && d.at <= (initialDiary.updatedAt ?? 0)) return null; // 日记在别处更新过
      const hasText = (d.title || "").trim() || (d.blocks || []).some((b: any) => String(b.content || "").trim());
      return hasText ? d : null;
    } catch { return null; }
  });
  const toastTimerRef = useRef<number | null>(null);
  const savedOnceRef = useRef(false);
  const prompt = PROMPTS[(PROMPTS.indexOf(promptForDate(date)) + promptShift) % PROMPTS.length];
  // 顶部「模板 · 信纸」标签上显示的名字
  const tplLabel = (() => {
    const off = templateById(templateId || "diary");
    if (off) return `${off.icon} ${off.name}`;
    const raw = (templateId || "").replace(/^custom-/, "");
    const mine = myTemplates.find((t) => t.id === raw);
    return mine ? `${mine.icon || "📋"} ${mine.name}` : "📋 我的模板";
  })();
  const paperLabel = matchPreset(wallpaper)?.name || (wallpaper ? "我的信纸" : "信纸");

  // 有改动 → 标记 dirty + 防抖写草稿
  useEffect(() => {
    if (!dirtyArmedRef.current) { dirtyArmedRef.current = true; return; }
    setDirty(true);
    const t = window.setTimeout(() => {
      try {
        // 图片 / 音频是很大的 dataURL，不放进草稿（会撑爆 localStorage）
        const lite = blocks.filter((b) => b.kind !== "image" && b.kind !== "audio" && !b.deleted);
        localStorage.setItem(draftKey, JSON.stringify({ at: Date.now(), title, date, moodId, tags, blocks: lite, templateId }));
        setDraftSavedAt(Date.now());
      } catch { /* 存不下就算了，不影响写 */ }
    }, 1500);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, date, moodId, tags, blocks]);

  // 有没保存的改动时，关闭 / 刷新页面先提醒
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  // 停笔 5 秒后小麦才冒出来（不在写的时候打断）
  useEffect(() => {
    setIdleHint(false);
    const hasWords = blocks.some((b) => b.kind === "text" && b.content.trim().length >= 10);
    if (!hasWords) return;
    const t = window.setTimeout(() => setIdleHint(true), 5000);
    return () => window.clearTimeout(t);
  }, [blocks]);

  // 新建日记：打开就把光标放进正文（第一个空的文字块）
  useEffect(() => {
    if (initialDiary) return;
    const t = window.setTimeout(() => {
      const first = blocks.find((b) => b.kind === "text" && !b.deleted);
      const el = first ? textareaRefs.current.get(first.id) : null;
      if (el && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "TEXTAREA") {
        el.focus();
        const n = el.value.length;
        try { el.setSelectionRange(n, n); } catch { /* ignore */ }
      }
    }, 350);
    return () => window.clearTimeout(t);
    // 只在打开时 / 模板切换后对一次焦点
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templateId]);

  // 提示「用这个开头」：写进第一个文字块开头
  const applyPromptStart = () => {
    const first = blocks.find((b) => b.kind === "text" && !b.deleted);
    if (!first) { addBlock("text", prompt + "\n", undefined, false); return; }
    updateBlock(first.id, { content: first.content.trim() ? `${prompt}\n${first.content}` : `${prompt}\n` });
    window.setTimeout(() => {
      const el = textareaRefs.current.get(first.id);
      if (el) { el.focus(); const n = el.value.length; try { el.setSelectionRange(n, n); } catch { /* ignore */ } }
    }, 50);
  };

  const restoreDraft = () => {
    const d = draftOffer;
    if (!d) return;
    setTitle(d.title || "");
    if (d.date && d.date <= today()) setDate(d.date);
    setMoodId(d.moodId ?? null);
    if (Array.isArray(d.tags)) setTags(d.tags);
    if (Array.isArray(d.blocks) && d.blocks.length) setBlocks(d.blocks);
    setDraftOffer(null);
    toast("已恢复上次没保存的内容", "ok");
  };
  const discardDraft = () => {
    try { localStorage.removeItem(draftKey); } catch {}
    setDraftOffer(null);
  };

  // Web Speech API（浏览器原生语音转写，PM-OS 同款）
  const speechRecRef = useRef<any>(null);
  const speechStreamRef = useRef<MediaStream | null>(null);
  const recordingStartRef = useRef(0);
  const speechFinalRef = useRef<string>("");
  const pendingSpeechTextRef = useRef<string>(""); // stopRecording 存的转写文字，等 MediaRecorder onstop 合并
  const [speechInterim, setSpeechInterim] = useState("");
  const [speechSupported] = useState<boolean>(() =>
    typeof window !== "undefined" &&
    ("webkitSpeechRecognition" in window || "SpeechRecognition" in window)
  );
  // 🧠 重连 hack 用的 ref
  const userStoppedSpeechRef = useRef(false);     // 用户主动停的？（用来区分"用户点停止"vs"Chrome 自己断了"）
  const speechRestartTimerRef = useRef<number | null>(null); // 重连防抖 timer

  // 🧠 创建 SpeechRecognition + 自动重连逻辑
  const createSpeechRecognition = () => {
    const SR = (window as any).webkitSpeechRecognition ?? (window as any).SpeechRecognition;
    const rec = new SR();
    rec.lang = "zh-CN";
    rec.continuous = true;
    rec.interimResults = true;

    rec.onresult = (e: any) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) speechFinalRef.current += res[0].transcript;
        else interim += res[0].transcript;
      }
      setSpeechInterim(interim);
    };

    // 🧠 onend: 如果不是用户主动停的 → 自动重启
    rec.onend = () => {
      if (userStoppedSpeechRef.current) return; // 用户主动停的，不重连
      console.warn("[mydiary] SpeechRecognition onend — 自动重启...");
      // 防抖：300ms 后重连（避免连续 onend 风暴）
      if (speechRestartTimerRef.current) clearTimeout(speechRestartTimerRef.current);
      speechRestartTimerRef.current = window.setTimeout(() => {
        if (speechRecRef.current === rec && !userStoppedSpeechRef.current) {
          try { rec.start(); } catch (e) { console.warn("[mydiary] restart failed:", e); }
        }
      }, 300);
    };

    // 🧠 onerror: network / aborted 都重启；no-speech 忽略
    rec.onerror = (e: any) => {
      console.warn("[mydiary] speechRec error:", e.error);
      if (userStoppedSpeechRef.current) return;
      if (e.error === "no-speech") return; // 没人说话，不重连
      if (e.error === "not-allowed" || e.error === "service-not-allowed") return; // 权限问题，重连也没用
      // network / aborted / audio-capture 等 → 重启
      if (speechRestartTimerRef.current) clearTimeout(speechRestartTimerRef.current);
      speechRestartTimerRef.current = window.setTimeout(() => {
        if (speechRecRef.current === rec && !userStoppedSpeechRef.current) {
          try { rec.start(); } catch (err) { console.warn("[mydiary] restart after error failed:", err); }
        }
      }, 500);
    };

    return rec;
  };
  // 弹窗里可编辑的转写文字（初始值来自 pendingSpeechTextRef）
  const [editableTranscript, setEditableTranscript] = useState("");

  // 标签弹框 outside-click 关闭
  const tagPopoverRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showTagInput) return;
    const handler = (e: MouseEvent) => {
      if (tagPopoverRef.current && !tagPopoverRef.current.contains(e.target as Node)) {
        setShowTagInput(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showTagInput]);

  // 新建日记时：如果给了 initialTemplateId → 从模板读初始值
  // 🔑 initialPolished（AI 快记注入）只跳过 blocks/title/mood/tags，但模板的视觉属性（showLines/wallpaper）仍然要应用
  useEffect(() => {
    if (initialDiary) return; // 编辑模式不走这里
    if (!initialTemplateId) return;

    // 1) 先查官方模板
    const official = templateById(initialTemplateId);
    if (official) {
      setTemplateId(official.id);
      if (official.showLines !== undefined) setShowLines(official.showLines);
      if (official.wallpaper) setWallpaper(official.wallpaper);
      // 普通日记：用户记住过的信纸优先
      const pd = official.id === "diary" ? readPaperDefault() : null;
      if (pd) { setWallpaper(pd.wallpaper || undefined); setShowLines(pd.showLines); }
      if (initialPolished) return;
      setBlocks(official.defaultBlocks.map((b) => ({ ...b })));
      if (official.defaultTitle) setTitle(official.defaultTitle);
      if (official.defaultMoodId) setMoodId(official.defaultMoodId);
      if (official.defaultTags?.length) setTags([...official.defaultTags]);
      return;
    }

    // 2) 再查用户自建模板（可能带 custom- 前缀，也可能不带）
    const rawId = initialTemplateId.replace(/^custom-/, "");
    const mine = myTemplates.find(t => t.id === rawId || t.id === initialTemplateId);
    if (mine) {
      setTemplateId(`custom-${mine.id}`);
      if (mine.show_lines !== undefined) setShowLines(mine.show_lines);
      if (mine.wallpaper) setWallpaper(mine.wallpaper);
      if (initialPolished) return;
      setBlocks(mine.blocks.map((b) => ({ ...b })));
      if (mine.default_title) setTitle(mine.default_title);
      if (mine.default_mood_id) setMoodId(mine.default_mood_id as MoodId);
      if (mine.default_tags?.length) setTags([...mine.default_tags]);
    }
  }, [initialDiary, initialTemplateId, initialPolished, myTemplates]);

  // 新建日记时自动加载顶部栏的 定位 + 天气（不用用户点按钮）
  // 注意：自动模式只走 IP 定位，不碰 GPS（iOS Safari 要求 GPS 必须用户手势触发）
  // 用户点「📍 点我定位」按钮则会调 fetchLocation() 拿真实 GPS
  useEffect(() => {
    if (initialDiary) return; // 编辑模式已有数据，不自动拉
    let cancelled = false;

    async function autoLoad() {
      setWeatherLoading(true);
      setLocationLoading(true);
      pushLog(`🚀 自动加载顶部栏 (IP定位+天气), template=${templateId}`);

      // 1) IP 定位（不走 GPS，避免 iOS 静默拦截）
      const loc = await fetchLocationAuto();
      if (cancelled) return;
      pushLog(`📍 自动定位: ${loc.name} (${loc.lat.toFixed(3)}, ${loc.lon.toFixed(3)}) 来源=${loc.source}`);
      setLocation({ name: loc.name, lat: loc.lat, lon: loc.lon });
      setLocationSource(loc.source);

      // 2) 天气
      try {
        const w = await fetchWeather(loc.lat, loc.lon);
        if (!cancelled && w) {
          pushLog(`☀️ 自动天气: ${w.temp}° ${w.description}`);
          setWeather(w);
        }
      } catch (e) {
        pushLog(`⚠️ 天气失败: ${(e as any)?.message ?? e}`, "warn");
      }

      // 3) POI（旅行模板自动拉）
      if (templateId === "travel") {
        pushLog(`🗺️ 自动拉 POI...`);
        await loadNearbyPois(loc.lat, loc.lon);
      }

      setWeatherLoading(false);
      setLocationLoading(false);
    }

    void autoLoad();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 手动重新获取 GPS + 天气 + POI */
  async function refetchAll() {
    let cancelled = false;
    setWeatherLoading(true);
    setLocationLoading(true);
    pushLog(`🚀 开始定位, template=${templateId}, 编辑=${!!initialDiary}`);

    // 1) 定位（最关键，必须成功）
    const loc = await fetchLocation();
    if (cancelled) return;
    pushLog(`📍 定位: ${loc.name} (${loc.lat.toFixed(3)}, ${loc.lon.toFixed(3)}) 来源=${loc.source}${loc.gpsError ? ` GPS错=${loc.gpsError}` : ""}`);
    setLocation({ name: loc.name, lat: loc.lat, lon: loc.lon });
    setLocationSource(loc.source);
    setLocationError(loc.gpsError);

    // 2) 天气（单独 try/catch，别让天气挂了影响 POI）
    try {
      const w = await fetchWeather(loc.lat, loc.lon);
      if (!cancelled && w) {
        pushLog(`☀️ 天气: ${w.temp}° ${w.description}`);
        setWeather(w);
      }
    } catch (e) {
      pushLog(`⚠️ 天气失败（不影响POI）: ${(e as any)?.message ?? e}`, "warn");
    }

    // 3) POI（旅行模板才拉）
    if (!initialDiary && templateId === "travel") {
      pushLog(`🗺️ 开始拉 POI...`);
      await loadNearbyPois(loc.lat, loc.lon);
    } else {
      pushLog(`⏭️ 跳过 POI（不是旅行模板 或 编辑模式）`);
    }

    setWeatherLoading(false);
    setLocationLoading(false);
  }

  /** 拉附近 POI（旅行模板专用） */
  async function loadNearbyPois(lat: number, lon: number) {
    pushLog(`🔍 Overpass 查询中... (${lat.toFixed(3)}, ${lon.toFixed(3)})`);
    setNearbyLoading(true);
    setNearbyError(null);
    nearbyAbortRef?.abort();
    const ctrl = new AbortController();
    setNearbyAbortRef(ctrl);
    try {
      const pois = await fetchNearbyPois(lat, lon, ["attraction", "food", "cafe", "hotel"], ctrl.signal);
      pushLog(`✅ POI 返回 ${pois.length} 个: ${pois.map(p => p.name).slice(0,5).join(", ")}`);
      setNearbyPois(pois);
    } catch (e: any) {
      if (e?.name === "AbortError") return;
      pushLog(`❌ POI 失败: ${e?.message ?? e}`, "error");
      setNearbyError(e?.message ?? "附近 POI 获取失败");
      setNearbyPois([]);
    }
    setNearbyLoading(false);
  }

  /** 模板从非 travel 切到 travel 时，自动拉 POI（如果已有坐标） */
  useEffect(() => {
    if (templateId === "travel" && !initialDiary && location?.lat && location?.lon) {
      void loadNearbyPois(location.lat, location.lon);
    }
  }, [templateId]); // eslint-disable-line react-hooks/exhaustive-deps

  // 当切换到不同的日记时（initialDiary 从 undefined → 有值，或 id 变化），
  // 同步所有 state 到最新的 initialDiary 字段
  useEffect(() => {
    if (!initialDiary) return;
    setTitle(initialDiary.title ?? "");
    setMoodId(initialDiary.moodId ?? null);
    setBlocks(
      initialDiary.blocks?.length
        ? initialDiary.blocks
        : [{ id: uid("b"), kind: "text" as const, content: "" }]
    );
    setWeather(initialDiary.weather ?? null);
    setLocation(initialDiary.location ?? null);
    setTags(initialDiary.tags ?? []);
    setCapsuleDays(null);
    setWallpaper(initialDiary.wallpaper);
    setShowLines(initialDiary.showLines ?? true);
    setTemplateId(initialDiary.templateId);
  }, [initialDiary?.id]);

  // ⚠️ 这三个必须保持稳定引用，否则 BlockRow 的 memo 永远命中不了
  //    （每次 render 新建函数 → props 变化 → 所有块全量重渲染）
  const updateBlock = useCallback((id: string, patch: Partial<DiaryBlock>) => {
    setBlocks((prev) => prev.map((b) => (b.id === id ? { ...b, ...patch } : b)));
  }, []);
  const markDeleted = useCallback((id: string) => {
    setBlocks((prev) => prev.map((b) => (b.id === id ? { ...b, deleted: true } : b)));
  }, []);
  const restoreBlock = useCallback((id: string) => {
    setBlocks((prev) => prev.map((b) => (b.id === id ? { ...b, deleted: false } : b)));
  }, []);

  // 拖拽排序用的 id 列表：只在 blocks 变化时重算，避免每次 render 给 dnd-kit 传新数组
  const blockIds = useMemo(() => blocks.map((b) => b.id), [blocks]);

  // === 记账自动计算 ===
  const financeSummary = useMemo(() => {
    const items = blocks.filter((b) => b.kind === "finance_item" && b.value);
    let expense = 0;
    let income = 0;
    for (const it of items) {
      if (it.direction === "income") income += it.value!;
      else expense += it.value!;
    }
    return { expense, income, balance: income - expense, count: items.length };
  }, [blocks]);

  // addBlock 后自动 focus 新的 text block（iOS 键盘弹出来）
  useEffect(() => {
    const targetId = pendingFocusIdRef.current;
    if (!targetId) return;
    // 用 ref Map 找，不用 DOM 查询
    const ta = textareaRefs.current.get(targetId);
    console.log("[focus] pendingFocusId:", targetId, "refs has?", textareaRefs.current.has(targetId), "el:", !!ta);
    if (ta) {
      ta.focus();
      const len = ta.value.length;
      ta.setSelectionRange(len, len);
    }
    pendingFocusIdRef.current = null;
  }, [blocks]);

  // 本月汇总（所有已保存的 finance 模板日记，且没被软删的）
  const monthSummary = useMemo(() => {
    if (!allDiaries) return null;
    const now = new Date();
    const thisYear = now.getFullYear();
    const thisMonth = now.getMonth();
    let expense = 0;
    let income = 0;
    let diaryCount = 0;
    for (const d of allDiaries) {
      if (d.templateId !== "finance") continue;
      if (d.deletedAt) continue;  // 🔑 软删的日记不算
      const y = Number(d.date.slice(0, 4));
      const m = Number(d.date.slice(5, 7)) - 1;
      if (y !== thisYear || m !== thisMonth) continue;
      diaryCount++;
      for (const b of d.blocks) {
        if (b.kind === "finance_item" && b.value && !b.deleted) {  // 🔑 软删的 block 也不算
          if (b.direction === "income") income += b.value;
          else expense += b.value;
        }
      }
    }
    return { expense, income, balance: income - expense, diaryCount };
  }, [allDiaries, templateId]);

  const isFinanceTemplate = templateId === "finance";
  const isReadingTemplate = templateId === "reading";
  const isMilestoneTemplate = templateId === "milestone";

  // === milestone 模板：自动计算倒计时（类似记账自动算总额）===
  // 显示在模板第一个 heading block 的 content 里
  const milestoneSummary = useMemo(() => {
    if (!isMilestoneTemplate) return null;
    // 从已保存的 milestone 日记里拿（新建时没有，等保存后才有）
    const info = initialDiary?.milestoneInfo;
    if (!info) return null;

    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    if (info.type === "fixed" && info.target_mm && info.target_dd) {
      let year = today.getFullYear();
      let next = new Date(year, info.target_mm - 1, info.target_dd);
      if (next <= today) { year++; next = new Date(year, info.target_mm - 1, info.target_dd); }
      const days = Math.ceil((next.getTime() - today.getTime()) / 86400000);
      return { text: `还有 ${days} 天 · ${year}年 ${info.target_mm}月${info.target_dd}日`, days, kind: days <= 7 ? "upcoming" : "ongoing" as const };
    }
    if (info.type === "start" && info.start_date) {
      const start = new Date(info.start_date);
      const days = Math.floor((today.getTime() - start.getTime()) / 86400000);
      if (days < 0) return { text: `还有 ${-days} 天（尚未开始）`, days: -days, kind: "upcoming" as const };
      return { text: `已经 ${days} 天了`, days, kind: "ongoing" as const };
    }
    if (info.type === "countdown" && info.target_date) {
      const target = new Date(info.target_date);
      const days = Math.ceil((target.getTime() - today.getTime()) / 86400000);
      if (days < 0) return { text: `已过 ${-days} 天`, days: -days, kind: "passed" as const };
      if (days === 0) return { text: "🎉 就是今天！", days: 0, kind: "upcoming" as const };
      return { text: `还有 ${days} 天`, days, kind: days <= 7 ? "upcoming" : "ongoing" as const };
    }
    return null;
  }, [isMilestoneTemplate, initialDiary?.milestoneInfo, blocks]);

  // milestone 倒计时自动更新：找到第一个 heading block，把 content 改成倒计时
  useEffect(() => {
    if (!isMilestoneTemplate || !milestoneSummary) return;
    // 找第一个 heading block
    const firstHeadingIdx = blocks.findIndex(b => b.kind === "heading");
    if (firstHeadingIdx < 0) return;
    const b = blocks[firstHeadingIdx];
    const expected = `🎈 ${milestoneSummary.text}`;
    if (b.content !== expected) {
      setBlocks(prev => prev.map((blk, i) =>
        i === firstHeadingIdx ? { ...blk, content: expected } : blk
      ));
    }
  }, [milestoneSummary, isMilestoneTemplate, blocks]);

  // === 读书模板：跨日记聚合"正在读的书" ===
  const readingBooks = useMemo(() => {
    if (!isReadingTemplate || !allDiaries) return [] as Array<{
      bookId: string; title: string; author: string;
      latestPage: number; totalPages: number; diaryCount: number;
      firstDate: string; lastDate: string; quotes: string[];
    }>;
    const map = new Map<string, {
      title: string; author: string;
      latestPage: number; totalPages: number; diaryCount: number;
      firstDate: string; lastDate: string; quotes: string[];
    }>();
    for (const d of allDiaries) {
      if (d.deletedAt) continue;
      let bookBlock: DiaryBlock | undefined;
      for (const b of d.blocks) if (b.kind === "book" && b.content && b.content !== "选择一本书") { bookBlock = b; break; }
      if (!bookBlock) continue;
      const id = bookBlock.bookId ?? bookBlock.content;
      const existing = map.get(id);
      const quotes = d.blocks.filter(b => b.kind === "quote" && b.content.trim()).map(b => b.content.trim());
      if (existing) {
        existing.latestPage = Math.max(existing.latestPage, bookBlock.currentPage ?? 0);
        existing.totalPages = Math.max(existing.totalPages, bookBlock.totalPages ?? 0);
        existing.diaryCount++;
        if (d.date < existing.firstDate) existing.firstDate = d.date;
        if (d.date > existing.lastDate) existing.lastDate = d.date;
        existing.quotes.push(...quotes);
      } else {
        map.set(id, {
          title: bookBlock.content,
          author: bookBlock.author ?? "",
          latestPage: bookBlock.currentPage ?? 0,
          totalPages: bookBlock.totalPages ?? 0,
          diaryCount: 1,
          firstDate: d.date,
          lastDate: d.date,
          quotes,
        });
      }
    }
    return Array.from(map.entries()).map(([bookId, v]) => ({ bookId, ...v }));
  }, [allDiaries, isReadingTemplate]);

  // 检测当前 book block 是否是默认值（"选择一本书"），如果是则弹出选书面板
  const bookBlock = blocks.find((b) => b.kind === "book");
  const bookNeedsPicking = isReadingTemplate && (!bookBlock?.content || bookBlock.content === "选择一本书");
  const [showBookPicker, setShowBookPicker] = useState(false);
  const [aiRecommendLoading, setAiRecommendLoading] = useState(false);
  const [aiRecommendations, setAiRecommendations] = useState<BookRecommendation[]>([]);
  const [manualBookTitle, setManualBookTitle] = useState("");

  // === 选书面板：进入读书模板且 book 还是默认值时自动打开 ===
  useEffect(() => {
    if (bookNeedsPicking && !showBookPicker) {
      setShowBookPicker(true);
      // 触发 AI 推荐（异步，不阻塞 UI）
      const existingTitles = readingBooks.map(b => b.title);
      setAiRecommendLoading(true);
      recommendBooks(allDiaries ?? [], existingTitles)
        .then(recs => setAiRecommendations(recs))
        .catch(() => setAiRecommendations([]))
        .finally(() => setAiRecommendLoading(false));
    } else if (!bookNeedsPicking && showBookPicker) {
      setShowBookPicker(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookNeedsPicking, isReadingTemplate]);

  /**
   * 选中一本书 —— 支持三种来源：
   * 1. 正在读（BookRecommendation 不含 openingQuote/quickTake → 只填 book block）
   * 2. AI 推荐（含 openingQuote/quickTake → 自动追加 quote + text blocks）
   * 3. 手动输入（manual 分支 → 只填 book block，可选异步 AI 生成 kickoff）
   */
  const pickBook = useCallback((
    target: string | BookRecommendation,
    opts: { totalPages?: number; manual?: boolean; aiKickoff?: boolean } = {}
  ) => {
    if (!bookBlock) return;

    let title: string;
    let author = "";
    let openingQuote: string | undefined;
    let quoteSource: string | undefined;
    let quickTake: string | undefined;

    if (typeof target === "string") {
      title = target.trim();
    } else {
      title = target.title.trim();
      author = target.author ?? "";
      openingQuote = target.openingQuote;
      quoteSource = target.quoteSource;
      quickTake = target.quickTake;
    }
    if (!title) return;

    // 1. 更新 book block
    updateBlock(bookBlock.id, {
      content: title,
      author: author || bookBlock.author,
      bookId: title,
      totalPages: opts.totalPages ?? bookBlock.totalPages ?? 200,
      currentPage: bookBlock.currentPage ?? 0,
    });

    // 2. 如果有 AI 素材，自动追加 quote + text blocks
    const extras: DiaryBlock[] = [];
    if (openingQuote) {
      extras.push({
        id: uid("b"),
        kind: "quote",
        content: openingQuote,
        pageNumber: quoteSource ? undefined : undefined, // quoteSource 是文字描述不是数字页码
      });
    }
    if (quickTake) {
      extras.push({
        id: uid("b"),
        kind: "text",
        content: quickTake,
      });
    }

    if (extras.length > 0) {
      setBlocks((prev) => {
        const idx = prev.findIndex((b) => b.id === bookBlock.id);
        if (idx === -1) return [...prev, ...extras];
        const copy = [...prev];
        copy.splice(idx + 1, 0, ...extras);
        return copy;
      });
    }

    setShowBookPicker(false);
    setManualBookTitle("");

    // 3. 手动输入 + 要求 AI 起头 → 异步调 kickoffBookNote
    if (opts.manual && opts.aiKickoff && !openingQuote) {
      kickoffBookNote(title, author).then((kickoff) => {
        if (!kickoff.openingQuote && !kickoff.quickTake) return;
        setBlocks((prev) => {
          const idx = prev.findIndex((b) => b.id === bookBlock.id);
          const newBlocks: DiaryBlock[] = [];
          if (kickoff.openingQuote) {
            newBlocks.push({ id: uid("b"), kind: "quote", content: kickoff.openingQuote });
          }
          if (kickoff.quickTake) {
            newBlocks.push({ id: uid("b"), kind: "text", content: kickoff.quickTake });
          }
          if (idx === -1) return [...prev, ...newBlocks];
          const copy = [...prev];
          copy.splice(idx + 1, 0, ...newBlocks);
          return copy;
        });
      });
    }
  }, [bookBlock, updateBlock, setBlocks]);

  // 用户主动关闭面板（遮罩或 × 按钮） —— 把 book block 设为空，让 bookNeedsPicking 变 false
  const dismissBookPicker = useCallback(() => {
    if (bookBlock) {
      updateBlock(bookBlock.id, { content: "", bookId: "" });
    }
    setShowBookPicker(false);
    setManualBookTitle("");
  }, [bookBlock, updateBlock]);

  const addFinanceItem = (direction: "expense" | "income" = "expense") => {
    const defaultCat = direction === "income" ? "salary" : "food";
    const newBlock: DiaryBlock = {
      id: uid("f"),
      kind: "finance_item",
      content: "",       // 备注
      value: undefined,  // 🔑 不预填 0，用 placeholder 提示，避免 05 问题
      direction,
      category: defaultCat,
    };
    setBlocks((prev) => {
      // 找到最后一个 finance_item，在它后面插入新的
      const lastFinanceIdx = [...prev].reverse().findIndex((b) => b.kind === "finance_item");
      if (lastFinanceIdx === -1) return [...prev, newBlock];
      const insertAt = prev.length - 1 - lastFinanceIdx + 1;
      return [...prev.slice(0, insertAt), newBlock, ...prev.slice(insertAt)];
    });
  };
  const addBlock = (kind: DiaryBlock["kind"], content = "", durationMs?: number, autoText = true) => {
    const block: DiaryBlock = { id: uid(kind[0]), kind, content, durationMs };
    // 记住要 focus 谁
    pendingFocusIdRef.current = kind === "text" ? block.id : null;
    console.log("[addBlock] called, kind:", kind, "new block id:", block.id);
    setBlocks((prev) => {
      console.log("[addBlock] prev length:", prev.length, "prev ids:", prev.map(b => b.id));
      // 非 text 块 + autoText=true → 自动在后面补一个空 text block
      // 确保用户永远有地方点（模仿 Notion/Word）
      // 光标在中间某块 → 插到那块后面（之后还能拖走）；否则放末尾
      const at = lastFocusIdRef.current ? prev.findIndex((x) => x.id === lastFocusIdRef.current) : -1;
      if (kind !== "text" && at >= 0 && at < prev.length - 1) {
        const result = [...prev.slice(0, at + 1), block, ...prev.slice(at + 1)];
        return result;
      }
      if (kind !== "text" && autoText) {
        const emptyText: DiaryBlock = { id: uid("t"), kind: "text", content: "" };
        pendingFocusIdRef.current = emptyText.id;  // focus 补的那个 text
        const result = [...prev, block, emptyText];
        console.log("[addBlock] result length:", result.length);
        return result;
      }
      const result = [...prev, block];
      console.log("[addBlock] result length:", result.length);
      return result;
    });
  };

  /** 小麦 AI 回答 → 贴到日记末尾（作为带标记的 text block） */
  const handleAppendAiContent = useCallback((content: string) => {
    addBlock("text", `【小麦建议】\n${content}`, undefined, false);
  }, []);

  /** 一键把附近 POI 加入日记（在末尾插入 heading + text block） */
  const insertPoiBlock = (poi: Poi) => {
    const header: DiaryBlock = {
      id: uid("b"),
      kind: "heading",
      content: `${poi.categoryLabel} · ${poi.name}`,
      level: 3,
    };
    const text: DiaryBlock = {
      id: uid("b"),
      kind: "text",
      content: [
        poi.address ? `📍 ${poi.address}` : null,
        `🗺️ ${poi.lat.toFixed(4)}, ${poi.lon.toFixed(4)}`,
        poi.website ? `🔗 ${poi.website}` : null,
        poi.phone ? `📞 ${poi.phone}` : null,
        ...(poi.tags?.length ? [`🏷️ ${poi.tags.join(" · ")}`] : []),
        "",
        "我的感受：",
      ].filter(Boolean).join("\n"),
    };
    setBlocks((prev) => [...prev, header, text]);
    // 加标签
    setTags((prev) => {
      const set = new Set(prev);
      set.add("旅行");
      set.add(poi.categoryLabel);
      return Array.from(set);
    });
  };

  // 图片压缩：长边≤1280px，JPEG quality=0.85 → 通常从 3MB 降到 200-400KB
  const compressImage = (file: File, maxEdge = 1280, quality = 0.85): Promise<string> =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const { width, height } = img;
        const scale = Math.min(maxEdge / Math.max(width, height), 1);
        const w = Math.round(width * scale);
        const h = Math.round(height * scale);
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) { reject(new Error("canvas 不可用")); return; }
        ctx.drawImage(img, 0, 0, w, h);
        // 统一存 JPEG（比 PNG 小 5-10 倍），保留 EXIF 无关紧要
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });

  // 壁纸图片压缩 — 长边≤1920px（壁纸需要覆盖全屏，比日记图片大一点）
  const handleWallpaperPick = async (file: File) => {
    try {
      const compressed = await compressImage(file, 1920, 0.8);
      setWallpaper(compressed);
    } catch {
      const reader = new FileReader();
      reader.onload = () => setWallpaper(reader.result as string);
      reader.readAsDataURL(file);
    }
  };

  const handleImagePick = async (file: File) => {
    try {
      const compressed = await compressImage(file);
      addBlock("image", compressed);
    } catch {
      // fallback：压缩失败就存原始
      const reader = new FileReader();
      reader.onload = () => addBlock("image", reader.result as string);
      reader.readAsDataURL(file);
    }
  };
  const handleAudioPick = async (file: File) => {
    // 音频不做浏览器端压缩（成本高），以后接 FFmpeg.wasm 再说
    const reader = new FileReader();
    reader.onload = () => addBlock("audio", reader.result as string);
    reader.readAsDataURL(file);
  };

  const startRecording = async () => {
    speechFinalRef.current = "";
    setSpeechInterim("");
    userStoppedSpeechRef.current = false; // 🧠 重置：告诉重连逻辑"现在不是用户主动停的"
    if (speechRestartTimerRef.current) { clearTimeout(speechRestartTimerRef.current); speechRestartTimerRef.current = null; }

    // 1) 申请麦克风权限
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      speechStreamRef.current = stream;
    } catch (e: any) {
      const name = e?.name || "";
      const msg = e?.message || String(e);
      if (name === "NotAllowedError") {
        let tip = "";
        if (isIOSBrowser) {
          tip = "iPhone：设置 → Safari → 麦克风 → 允许";
        } else if (isAndroidBrowser) {
          tip = "安卓：地址栏 🔒 → 网站设置 → 麦克风 → 允许";
        } else {
          tip = "点地址栏左边的 🔒 → 网站设置 → 麦克风 → 允许";
        }
        notify(`麦克风被禁用了。${tip}`, "麦克风打不开");
      } else if (name === "NotFoundError") {
        notify("没找到麦克风设备，检查系统设置", "麦克风打不开");
      } else {
        notify("无法访问麦克风：" + (msg || "请检查权限"), "麦克风打不开");
      }
      return;
    }

    // 🎙️ 读设置：用户选了"流式模式" AND 浏览器支持 Web Speech API → 走实时
    //     否则 → 统一走 Whisper 批量转写（准、全平台、自动标点）
    const streaming = localStorage.getItem("mydiary_streaming_voice") === "1";
    const useRealtime = streaming && speechSupported;

    // 2) 如果用实时模式 → Web Speech API
    if (useRealtime) {
      const rec = createSpeechRecognition();
      speechRecRef.current = rec;
      try {
        rec.start();
      } catch (e) {
        console.warn("[mydiary] speechRec start failed:", e);
      }
    }

    // 3) 同时录一份音频做备份
    try {
      const mimeCandidates = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"];
      const supported = mimeCandidates.map(m => `${m}:${MediaRecorder.isTypeSupported(m)}`).join(' | ');
      console.log('[editor] mimeType 支持情况:', supported);
      const mime = mimeCandidates.find((t) => MediaRecorder.isTypeSupported(t)) ?? "audio/webm";
      console.log('[editor] 选中 mimeType:', mime);
      const mr = new MediaRecorder(stream, { mimeType: mime });
      recordedChunksRef.current = [];
      mr.ondataavailable = (e) => { if (e.data.size) recordedChunksRef.current.push(e.data); };
      mr.onstop = async () => {
        const blob = new Blob(recordedChunksRef.current, { type: mime });
        const durationMs = Date.now() - recordingStartRef.current;
        const speechText = pendingSpeechTextRef.current;
        pendingSpeechTextRef.current = ""; // 用完清
        const reader = new FileReader();
        reader.onload = async () => {
          const rec: PendingRecording = { blob, dataUrl: reader.result as string, durationMs };
          if (speechText) {
            rec.speechText = speechText;
            setEditableTranscript(speechText);
          } else {
            setEditableTranscript("");
          }
          setPendingRec(rec);

          // 🎙️ Whisper 模式 → 停了直接调 Worker 转写（不要等用户手动点）
          if (!useRealtime) {
            setTranscribing(true);
            try {
              const text = await transcribeAudio(blob);
              if (text.trim()) setEditableTranscript(text.trim());
            } catch (err) {
              console.warn("[asr] Whisper 转写失败:", err);
            } finally {
              setTranscribing(false);
            }
          }
        };
        reader.readAsDataURL(blob);
      };
      mr.start();
      mediaRecorderRef.current = mr;
    } catch (e) {
      console.warn("[mydiary] MediaRecorder 不可用:", e);
    }

    recordingStartRef.current = Date.now();
    setRecording(true);
  };

  const stopRecording = () => {
    const speechText = (speechFinalRef.current.trim() + " " + speechInterim.trim()).trim();

    userStoppedSpeechRef.current = true;
    if (speechRestartTimerRef.current) { clearTimeout(speechRestartTimerRef.current); speechRestartTimerRef.current = null; }

    try { speechRecRef.current?.stop(); } catch {}
    speechRecRef.current = null;
    try { mediaRecorderRef.current?.stop(); } catch {}
    mediaRecorderRef.current = null;
    speechStreamRef.current?.getTracks().forEach((t) => t.stop());
    speechStreamRef.current = null;
    setRecording(false);
    setSpeechInterim("");

    pendingSpeechTextRef.current = speechText;
  };

  // 把文字 append 到最后一个 text block（空的就填充，有内容就加换行追加）
  // 如果最后没有 text block（不太可能，因为 addBlock 会自动补），就新建一个
  const appendToLastText = (text: string) => {
    if (!text) return;
    setBlocks((prev) => {
      // 找最后一个 text block
      const lastTextIdx = [...prev].reverse().findIndex((b) => b.kind === "text");
      if (lastTextIdx === -1) {
        return [...prev, { id: uid("t"), kind: "text" as const, content: text }];
      }
      const realIdx = prev.length - 1 - lastTextIdx;
      const target = prev[realIdx];
      const sep = target.content.trim() ? "\n" : "";
      const updated = [...prev];
      updated[realIdx] = { ...target, content: target.content + sep + text };
      return updated;
    });
  };

  // 弹窗里的按钮动作
  const confirmSaveAudioAndText = () => {
    if (!pendingRec) return;
    const text = editableTranscript.trim();
    // 先加音频块（带自动补空 text），然后 append 转写文字到最后一个 text block
    addBlock("audio", pendingRec.dataUrl, pendingRec.durationMs);
    if (text) appendToLastText(text);
    cancelPending();
  };
  const confirmSaveTextOnly = () => {
    if (!pendingRec) return;
    appendToLastText(editableTranscript.trim());
    cancelPending();
  };
  const confirmSaveAudioOnly = () => {
    if (!pendingRec) return;
    addBlock("audio", pendingRec.dataUrl, pendingRec.durationMs);
    cancelPending();
  };
  const confirmRerunAI = async () => {
    if (!pendingRec) return;
    const rec = pendingRec;
    setTranscribing(true);
    try {
      const text = await transcribeAudio(rec.blob);
      if (text.trim()) setEditableTranscript(text.trim());
    } catch (err) {
      console.warn("AI 转写失败:", err);
      toast("小麦 转写失败", "error");
    } finally {
      setTranscribing(false);
    }
  };

  // 🆕 AI 美化：把转写文字丢给 polishTranscript，结果追加到现有 blocks 末尾（不覆盖用户手写内容）
  const [aiPolishing, setAiPolishing] = useState(false);
  const confirmAIPolish = async () => {
    if (!pendingRec) return;
    const text = editableTranscript.trim();
    if (!text) { toast("先录点东西呀～"); return; }
    setAiPolishing(true);
    try {
      const polished = await polishTranscript(text, { templateId: templateId ?? "diary" });
      // 🔑 blocks 追加而非替换 — 保用户手写的内容
      if (polished.blocks?.length) {
        const newBlocks: DiaryBlock[] = polished.blocks.map((b) => {
          const base = { id: uid("b"), kind: b.kind, content: b.content ?? "" };
          if (b.kind === "heading") return { ...base, level: b.level ?? 2 };
          if (b.kind === "checkbox") return { ...base, checked: !!b.checked };
          if (b.kind === "number") return { ...base, label: b.label, unit: b.unit, value: b.value };
          if (b.kind === "finance_item") return { ...base, label: b.label, direction: b.direction ?? "expense", category: b.category, value: b.value };
          return base;
        });
        setBlocks([...blocks, ...newBlocks]);
      }
      // 🔑 title/mood/tags 原来没值才设 — 不覆盖用户之前手动选的
      if (polished.title && !title) setTitle(polished.title);
      if (polished.mood && !moodId) setMoodId(polished.mood as MoodId);
      if (polished.tags?.length && !tags?.length) setTags(polished.tags);
      cancelPending();
    } catch (err) {
      console.warn("AI 美化失败:", err);
      toast("小麦 美化失败，试试别的操作吧", "error");
    } finally {
      setAiPolishing(false);
    }
  };
  const cancelPending = () => {
    setPendingRec(null);
    setEditableTranscript("");
  };

  const handleSave = async () => {
    if (savingRef.current) return; // 防重复
    if (date > today()) { toast("不能写未来的日记哦～"); return; }

    // 🛡️ 防线 B：空模板拦截 — 阻止"默认标题 + 所有模板字段都没填值"的误保存
    // 这是重复数据的主要来源：用户点新建 → 改了标题/没改 → 直接点保存 → 新 uid → 后端 INSERT
    const DEFAULT_TITLES_BLOCK = ["今日日记","旅行日记","今日记账","运动日记","读书笔记","感恩日记","健康日记","计划日记","今日记录"];
    const tplId = initialTemplateId || initialDiary?.templateId || "diary";
    const isDefaultTitle = DEFAULT_TITLES_BLOCK.some((t) => (title || "").includes(t)) && (title || "").length < 16;

    if (isDefaultTitle) {
      if (tplId === "finance") {
        // finance 模板：检查有没有填 value 的 finance_item
        const hasFilledFinanceItem = blocks.some(
          (b) => b.kind === "finance_item" && (b.value ?? 0) > 0
        );
        if (!hasFilledFinanceItem) {
          toast("💰 还没填任何收支哦，至少记一笔再保存吧～");
          return;
        }
      } else if (tplId !== "milestone" && tplId !== "plan") {
        // 普通模板 + 默认标题 + 没有有效正文 → 拦住
        const hasRealContent = blocks.some(
          (b) =>
            (b.kind === "text" && b.content && b.content.trim().length >= 1) ||
            b.kind === "image" ||
            b.kind === "audio" ||
            (b.kind === "checkbox" && b.checked) ||
            (b.kind === "finance_item" && (b.value ?? 0) > 0)
        );
        // 只选了心情也算记过（「今天」页一键记心情会走到这里）
        if (!hasRealContent && !moodId) {
          toast("📝 还没写内容哦，写点什么或选个心情再保存吧～");
          return;
        }
      }
      // milestone / plan 模板：允许空标题保存（倒计时本身就是内容）
    }

    const now = Date.now();
    const cleaned = blocks.filter((b) => {
      if (b.deleted) return false;  // 软删除的保存时真删
      // text block 不再过滤空（normalizeBlocks 已经 pop 末尾空 text），保留中间空 text 让 bodyText 拼 heading 等
      if (b.kind === "text") return true;
      if (b.kind === "divider" || b.kind === "heading" || b.kind === "number" || b.kind === "checkbox" || b.kind === "finance_item" || b.kind === "book" || b.kind === "quote") return true;
      return !!b.content; // image/audio 需要有 dataURL
    });
    const finalBlocks: DiaryBlock[] = cleaned.length ? cleaned : [{ id: uid("b"), kind: "text" as const, content: "" }];

    // 🔑 保存前统一归一化 finance_item 的 category — 关键词兜底 + 历史遗留 key 映射
    for (let i = 0; i < finalBlocks.length; i++) {
      const b = finalBlocks[i];
      if (b.kind !== "finance_item") continue;
      const dir = (b.direction ?? "expense") as "expense" | "income";
      const resolved = resolveCategory(b.category, dir, b.content || title);
      if (resolved !== b.category) {
        finalBlocks[i] = { ...b, category: resolved };
      }
    }

    const capsuleUnlockAt = capsuleDays
      ? now + capsuleDays * 24 * 60 * 60 * 1000
      : initialDiary?.capsuleUnlockAt;

    // 扫描正文中的 #xxx hashtag → 自动合并到 tags（去重）
    const hashtagRegex = /#([\p{L}\p{N}_\-]+)/gu;
    // 从所有 block 的 content 拼（heading 也有信息，比如 milestone 模板的标题）
    const bodyText = cleaned
      .filter((b) => b.content && typeof b.content === "string" && !b.deleted)
      .map((b) => b.content.trim())
      .filter(Boolean)
      .join("\n");
    const extractedTags = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = hashtagRegex.exec(bodyText)) !== null) {
      extractedTags.add(m[1]);
    }
    const mergedTags = Array.from(new Set([...tags, ...extractedTags]));

    // 新建日记第一次保存 → 生成 id 并记住；后续保存复用同一 id
    const id = initialDiary?.id ?? savedIdRef.current ?? uid("d");
    if (!savedIdRef.current) savedIdRef.current = id;

    // ⭐ milestone 自动识别 + AI 推断：
    // 条件 ① 用户选了 milestone 模板 或 ② detectTemplate 规则匹配到 milestone（≥2 关键词）
    let milestoneInfo: Diary["milestoneInfo"] | undefined;
    const fullTextForDetect = [title, bodyText].filter(Boolean).join(" ");
    const ruleHint = quickRuleMatch(fullTextForDetect); // 毫秒级规则匹配
    const shouldHandleMilestone =
      templateId === "milestone" ||
      ruleHint?.templateId === "milestone";
    console.log("[editor] 💬 save 触发 — templateId:", templateId, "ruleHint:", ruleHint?.templateId || null, "→ shouldHandleMilestone:", shouldHandleMilestone);
    if (shouldHandleMilestone && fullTextForDetect.trim().length > 2) {
      try {
        const inf = await inferMilestoneInfo(fullTextForDetect, getAiProvider());
        console.log("[editor] 🎈 AI 推断结果:", inf);
        if (inf) {
          milestoneInfo = {
            type: inf.type,
            target_mm: inf.target_mm,
            target_dd: inf.target_dd,
            start_date: inf.start_date,
            target_date: inf.target_date,
            title: inf.title,
            icon: inf.icon,
            description: inf.description,
          };
          console.log("[editor] 🎈 最终 milestoneInfo:", milestoneInfo);
        } else {
          console.warn("[editor] 🎈 AI 返回 null，不写 milestone_info");
        }
      } catch (e) {
        console.warn("[editor] milestone AI 推断失败:", e);
      }
    }

    // ⭐ 如果是 milestone 模板 + AI 推断出了 title → 更新 finalBlocks 里的 heading content
    // 这样保存前用户就能看到有语义的标题（而不是模板默认的 "🎈 纪念日"）
    if (milestoneInfo?.title) {
      const firstHeadingIdx = finalBlocks.findIndex((b) => b.kind === "heading");
      if (firstHeadingIdx >= 0) {
        // 先简单更新成 "🎈 {title}"，保存后倒计时逻辑会接管
        const icon = milestoneInfo.icon || "🎈";
        finalBlocks[firstHeadingIdx] = {
          ...finalBlocks[firstHeadingIdx],
          content: `${icon} ${milestoneInfo.title}`,
        };
        console.log("[editor] 🎈 heading 已更新为:", finalBlocks[firstHeadingIdx].content);
      }
    }

    // ⭐ plan 自动识别 + 日期提取：
    // 条件 ① 用户选了 plan 模板 或 ② 规则强制识别成 plan（未来日期+计划词）
    let planInfo: Diary["planInfo"] | undefined;
    const shouldHandlePlan =
      templateId === "plan" ||
      (ruleHint?.templateId === "plan" && ruleHint?.reason?.includes("未来事件"));
    console.log("[editor] 💬 save 触发 — shouldHandlePlan:", shouldHandlePlan);
    if (shouldHandlePlan && fullTextForDetect.trim().length > 2) {
      try {
        // 简单正则提目标日期（YYYY-MM-DD 或 MM月DD日 或 相对时间）
        let target_date: string | undefined;
        // 1. 完整日期 YYYY-MM-DD
        const fullDateRe = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日|(\d{4})[\-\/\.](\d{1,2})[\-\/\.](\d{1,2})/;
        const m1 = fullDateRe.exec(fullTextForDetect);
        if (m1) {
          const y = m1[1] || m1[4];
          const mo = m1[2] || m1[5];
          const d = m1[3] || m1[6];
          target_date = `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
        } else {
          // 2. MM月DD日
          const mdRe = /(\d{1,2})\s*月\s*(\d{1,2})\s*日/;
          const m2 = mdRe.exec(fullTextForDetect);
          if (m2) {
            const today = new Date();
            let d = new Date(today.getFullYear(), parseInt(m2[1]) - 1, parseInt(m2[2]));
            if (d <= today) d.setFullYear(today.getFullYear() + 1);
            target_date = fmtDateLocal(d);
          } else {
            // 3. 相对时间
            const relMap: Record<string, number> = { "明天": 1, "后天": 2, "大后天": 3, "下周": 7, "这周": 3, "下个月": 30 };
            for (const [k, days] of Object.entries(relMap)) {
              if (fullTextForDetect.includes(k)) {
                const d = new Date();
                d.setDate(d.getDate() + days);
                target_date = fmtDateLocal(d);
                break;
              }
            }
          }
        }
        // 标题 = 规则匹配关键词组合 或 取前 N 个字
        const titleFromText = fullTextForDetect.replace(/[。！？,.!?，\s]/g, "").slice(0, 12) || "计划";
        planInfo = {
          target_date,
          title: titleFromText || title.trim() || "计划",
          icon: "🎯",
          status: "pending",
        };
        console.log("[editor] 🎯 最终 planInfo:", planInfo);
      } catch (e) {
        console.warn("[editor] plan 推断失败:", e);
      }
    }

    const diary: Diary = {
      id,
      title: title.trim() || milestoneInfo?.title || autoTitleFrom(finalBlocks),
      date,
      moodId,
      blocks: finalBlocks,
      weather: weather ?? undefined,
      location: location ?? undefined,
      templateId,
      promptId: capsuleDays ? `capsule-${capsuleDays}d` : undefined,
      capsuleUnlockAt,
      tags: mergedTags.length > 0 ? mergedTags : undefined,
      wallpaper,
      showLines,
      milestoneInfo, // ⭐
      planInfo, // ⭐
      createdAt: initialDiary?.createdAt ?? now,
      updatedAt: now,
    };
    console.log("[editor] 📦 保存 payload milestone_info:", milestoneInfo ? JSON.stringify(milestoneInfo) : "(无)");
    setSaving(true);
    savingRef.current = true;
    const isFirstSave = !initialDiary && !savedOnceRef.current;
    try {
      await onSave(diary);
      savedOnceRef.current = true;
      setDirty(false);
      try { localStorage.removeItem(draftKey); } catch {}
      // 新建日记第一次保存 → 回「今天」页，让用户马上看到小麦的回应
      // 🧠 保存后立刻告诉：正文提到了小麦已经认识的人 / 地方（本地匹配，不调 AI；新名字整点整理后才认得）
      try {
        const idx = peek<{ items: MentionItem[] }>("kb:mentions")?.items ?? [];
        const body = [title, ...finalBlocks.filter((b) => b.kind === "text").map((b) => b.content)].join("\n");
        const hit = idx.filter((it) => it.life && it.kind === "person" && body.includes(it.title)).sort((a, b) => b.mentions - a.mentions)[0];
        if (hit) toast(`🌾 小麦记得${hit.title}，这是 TA 第 ${hit.mentions + 1} 次出现在你的日记里`, "ok");
        else if (isFirstSave) toast("🌾 写好啦！日记里提到的人和地方，小麦过一会儿就会记住", "ok");
      } catch { /* ignore */ }
      if (isFirstSave) wheatShower();
      if (isFirstSave && onCreated) { onCreated(diary); return; }
      // ✅ 只有云端也确认了才显示"已保存"（之前是不管云端成没成都先 toast，误导用户）
      setSaveToast(true);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setSaveToast(false), 2000);
    } finally {
      setSaving(false);
      savingRef.current = false;
    }
  };

  const handleDelete = () => {
    if (!initialDiary) { onCancel(); return; }
    setConfirmDelete(true);
  };

  const hasContent = title.trim() || blocks.some((b) =>
    b.kind === "text" ? b.content.trim().length > 0 : !!b.content
  );

  const isLocked = !!(initialDiary?.capsuleUnlockAt && initialDiary.capsuleUnlockAt > Date.now());

  // 被 capsule 锁定的日记 → 显示封存页面，不让编辑/查看正文
  if (isLocked && initialDiary) {
    const msLeft = initialDiary.capsuleUnlockAt! - Date.now();
    const daysLeft = Math.ceil(msLeft / (24 * 60 * 60 * 1000));
    const hoursLeft = Math.ceil((msLeft % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
    return (
      <div className="min-h-screen bg-paper-bg flex flex-col">
        <header className="sticky top-0 z-10 bg-paper-bg/95 backdrop-blur border-b border-paper-line header-safe">
          <div className="max-w-2xl mx-auto px-4 py-2.5 flex items-center">
            <button
              onClick={onCancel}
              className="p-2 -ml-2 rounded-full hover:bg-paper-surface active:scale-95"
            >
              <ArrowLeft size={20} className="text-paper-ink" />
            </button>
            <div className="ml-2 text-sm text-paper-ink font-medium">封存中</div>
          </div>
        </header>
        <div className="flex-1 max-w-md w-full mx-auto px-6 py-16 flex flex-col items-center text-center">
          <div className="text-6xl mb-6">🔒</div>
          <h1 className="text-xl font-semibold text-amber-800 mb-2">时间胶囊封存中</h1>
          <p className="text-sm text-amber-700/70 mb-6 leading-relaxed">
            这篇日记被你锁进了时间胶囊，<br />
            只有等到解封之日才能看到内容。
          </p>
          <div className="bg-amber-50 border border-amber-200 rounded-2xl px-8 py-5 mb-6">
            <div className="text-3xl font-bold text-amber-700">
              {daysLeft} <span className="text-base font-normal text-amber-600">天</span>
            </div>
            <div className="text-xs text-amber-600/70 mt-1">
              再加 {hoursLeft} 小时 · 解锁于 {new Date(initialDiary.capsuleUnlockAt!).toLocaleDateString("zh-CN")}
            </div>
          </div>
          {/* 管理胶囊：改期 / 取消封存 */}
          <div className="w-full max-w-xs space-y-2">
            <div className="flex gap-2">
              <button
                onClick={() => { setCapsuleError(null); setCapsulePromptOpen(true); }}
                className="flex-1 py-2 rounded-lg text-amber-800 text-sm border border-amber-300 hover:bg-amber-50 transition"
              >📅 改期</button>
              <button
                onClick={() => setCapsuleCancelOpen(true)}
                className="flex-1 py-2 rounded-lg text-red-600 text-sm border border-red-200 hover:bg-red-50 transition"
              >🔓 取消封存</button>
            </div>
          </div>
          <button
            onClick={onCancel}
            className="px-6 py-2.5 rounded-full bg-paper-surface text-amber-800 text-sm font-medium hover:bg-amber-200 transition active:scale-95"
          >
            返回首页
          </button>

          {/* 改期：页内输入弹窗（原 window.prompt 在安卓 WebView 里可能不弹） */}
          <PromptDialog
            open={capsulePromptOpen}
            title="时间胶囊改期"
            message={`当前解锁于 ${initialDiary.capsuleUnlockAt ? new Date(initialDiary.capsuleUnlockAt).toLocaleDateString("zh-CN") : "—"}。延长多少天？`}
            inputType="number"
            defaultValue="30"
            suffix="天"
            confirmText="确定改期"
            error={capsuleError}
            onSubmit={async (v) => {
              const d = parseInt(v, 10);
              if (!d || d < 1) { setCapsuleError("请输入有效天数（至少 1 天）"); return; }
              if (d > 3650) { setCapsuleError("最多延长 3650 天"); return; }
              setCapsuleError(null);
              try {
                await patchCapsule(initialDiary.id, Date.now() + d * 86400000);
                window.location.reload();
              } catch (e) {
                setCapsuleError("改期失败：" + ((e as Error).message || "请稍后再试"));
              }
            }}
            onCancel={() => setCapsulePromptOpen(false)}
          />

          {/* 取消封存：改用页内确认弹窗 */}
          <ConfirmDialog
            open={capsuleCancelOpen}
            title="取消封存？"
            message="取消后立即可以编辑这篇日记。"
            confirmText="取消封存"
            cancelText="再等等"
            confirmTone="danger"
            onConfirm={async () => {
              setCapsuleCancelOpen(false);
              try {
                await patchCapsule(initialDiary.id, null);
                window.location.reload();
              } catch (e) {
                toast("操作失败：" + ((e as Error).message || "请稍后再试"), "error");
              }
            }}
            onCancel={() => setCapsuleCancelOpen(false)}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-paper-bg flex flex-col">
      {/* 顶栏 */}
      <header className="sticky top-0 z-10 bg-paper-bg/95 backdrop-blur border-b border-paper-line header-safe">
        <div className={`${W} mx-auto px-4 py-2.5 flex items-center justify-between`}>
          <button
            onClick={() => {
              // 有没保存的改动（新建 or 编辑都算）→ 提示；内容已经自动存成草稿，下次能恢复
              if (dirty && hasContent) {
                setConfirmLeave(true);
                return;
              }
              onCancel();
            }}
            className="p-2 -ml-2 rounded-full hover:bg-paper-surface active:scale-95"
          >
            <ArrowLeft size={20} className="text-paper-ink" />
          </button>
          {/* 模板 · 信纸：一个入口，点开切换 */}
          <button
            type="button"
            onClick={() => { setShowTemplateMenu(true); void loadMyTemplates(); }}
            className="min-w-0 max-w-[55vw] truncate inline-flex items-center gap-1 px-3 py-1 rounded-full border border-paper-accent/50 bg-paper-accent/10 text-paper-accent text-sm"
            title="换模板 / 信纸"
          >
            <span className="truncate">{tplLabel} · {paperLabel}</span><span className="text-xs opacity-70">▾</span>
          </button>
          <div className="flex items-center gap-1">
            {draftSavedAt && dirty && !saving && !saveToast && (
              <span className="hidden min-[360px]:inline text-xs text-paper-ink3 mr-1">草稿已存</span>
            )}
            {initialDiary && (
              <button onClick={handleDelete} className="p-2 rounded-full hover:bg-red-50 active:scale-95">
                <Trash2 size={18} className="text-red-500" />
              </button>
            )}
            <button
              onClick={handleSave}
              disabled={saving || saveToast}
              className={`flex items-center gap-1 bg-paper-ink text-paper-bg rounded-full px-4 py-1.5 text-sm font-medium transition active:scale-95 ${
                (saving || saveToast) ? "opacity-60 cursor-not-allowed" : "hover:opacity-90"
              }`}
            >
              <Save size={14} /> {saveToast ? "已保存 ✓" : saving ? "保存中..." : "保存"}
            </button>
          </div>
        </div>
      </header>

      {/* 保存成功 toast */}
      {saveToast && (
        <div className="fixed top14-safe left-1/2 -translate-x-1/2 z-50 bg-green-500/95 text-white text-sm px-4 py-2 rounded-full shadow-lg animate-[fade-in_0.3s]">
          ✓ 已保存
        </div>
      )}

      <div className={`${W} w-full mx-auto px-4 pt-1`}>
        {/* 📝 上次没保存的草稿 */}
        {draftOffer && (
          <div className="mt-2 flex items-center gap-2 px-3 py-2 rounded-xl bg-amber-50 border border-amber-200 text-sm">
            <span className="flex-1 min-w-0 text-amber-900 truncate">
              📝 有一份 {new Date(draftOffer.at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} 没保存的内容
            </span>
            <button type="button" onClick={restoreDraft} className="shrink-0 px-2.5 py-1 rounded-full bg-amber-600 text-white text-xs">恢复</button>
            <button type="button" onClick={discardDraft} className="shrink-0 px-2 py-1 rounded-full text-amber-800 text-xs hover:bg-amber-100">不要了</button>
          </div>
        )}
        {/* 🎙 语音快记进来：告诉用户小麦选了哪个模板，一键换 */}
        {initialPolished && !initialDiary && !voiceBarOff && (
          <div className="mt-2 flex items-center gap-2 pl-1 pr-2 py-1 rounded-xl bg-paper-accent/10 text-sm">
            <Xiaomai mood="happy" size={28} />
            <span className="flex-1 min-w-0 truncate text-paper-ink">小麦帮你整理成「{tplLabel}」</span>
            <button type="button" onClick={() => { setShowTemplateMenu(true); void loadMyTemplates(); }} className="shrink-0 px-2 py-0.5 rounded-full text-paper-accent text-xs hover:bg-paper-accent/10">换模板</button>
            <button type="button" onClick={() => setVoiceBarOff(true)} className="shrink-0 text-paper-ink3 text-sm" aria-label="关闭">×</button>
          </div>
        )}
        {/* 标题 */}
        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={TITLE_OPTIONAL_TEMPLATES.has(templateId || "diary") ? "标题（可不填）" : "标题..."}
          className={`w-full font-bold text-paper-ink placeholder:text-paper-ink3 placeholder:font-normal bg-transparent outline-none py-2 ${title ? "text-xl" : "text-base"}`}
        />

        {/* 只读日期 + 心情 + 天气胶囊 */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {/* 日期：点一下可以改（补写） */}
          <label className="relative inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-sm text-paper-ink2 border border-transparent hover:border-paper-line hover:bg-paper-surface cursor-pointer transition">
            {dateStr(date)}
            {date !== today() && <span className="text-[10px] px-1.5 rounded-full bg-amber-100 text-amber-800">补写</span>}
            <span className="text-[10px] opacity-60">▾</span>
            <input
              type="date"
              value={date}
              max={today()}
              onChange={(e) => { if (e.target.value && e.target.value <= today()) setDate(e.target.value); }}
              className="absolute inset-0 opacity-0 cursor-pointer"
              aria-label="修改日期"
            />
          </label>

          {/* 心情按钮 */}
          <button
            onClick={() => setShowMood((s) => !s)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-paper-line bg-paper-surface text-sm"
          >
            {moodId ? (
              <>{moodById(moodId)!.icon} {moodById(moodId)!.name}</>
            ) : (
              <><Smile size={14} /> 选择心情</>
            )}
          </button>

          {/* 天气、位置、胶囊、标签收进「更多」；设过值的照常露出 */}
          {(showMore || !!capsuleDays || isLocked || tags.length > 0) && (<>
          {/* 时间胶囊 */}
          <div className="relative">
            <button
              onClick={() => setShowCapsuleMenu((s) => !s)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-sm transition ${
                capsuleDays || isLocked
                  ? "bg-paper-surface border-amber-300 text-amber-800"
                  : "border-paper-line bg-paper-surface text-paper-ink2 hover:bg-paper-line/50"
              }`}
            >
              🔒 {isLocked
                ? `解锁中 ${Math.ceil((initialDiary!.capsuleUnlockAt! - Date.now()) / 86400000)}天`
                : capsuleDays ? `${capsuleDays}天后解锁` : "时间胶囊"}
            </button>
            {showCapsuleMenu && (
              <div
                className="absolute top-full mt-1 right-0 z-30 bg-paper-card rounded-xl shadow-xl border border-paper-line p-2 w-44 animate-[fade-in_0.15s]"
                onClick={() => setShowCapsuleMenu(false)}
              >
                <div className="text-[10px] text-paper-ink2 px-2 py-1">保存后锁定，到期才能看</div>
                {[7, 30, 90, 365].map((d) => (
                  <button
                    key={d}
                    onClick={() => setCapsuleDays(capsuleDays === d ? null : d)}
                    className={`w-full text-left px-2 py-1.5 rounded-lg text-sm transition ${
                      capsuleDays === d ? "bg-paper-surface text-amber-800" : "hover:bg-paper-surface text-paper-ink"
                    }`}
                  >
                    🔒 {d === 7 ? "一周" : d === 30 ? "一个月" : d === 90 ? "三个月" : "一年"}后解锁
                  </button>
                ))}
                {capsuleDays && (
                  <button
                    onClick={() => setCapsuleDays(null)}
                    className="w-full text-left px-2 py-1.5 rounded-lg text-sm text-paper-ink2 hover:bg-paper-surface"
                  >
                    取消胶囊
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 标签按钮 */}
          <div className="relative">
            <button
              onClick={() => setShowTagInput((s) => !s)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-sm transition ${
                tags.length > 0
                  ? "bg-emerald-50 border-emerald-300 text-emerald-800"
                  : "border-paper-line bg-paper-surface text-paper-ink2 hover:bg-paper-line/50"
              }`}
            >
              🏷️ {tags.length > 0 ? `${tags.length} 个标签` : "标签"}
            </button>
            {showTagInput && (
              <div
                ref={tagPopoverRef}
                className="absolute top-full mt-1 right-0 z-30 bg-paper-card rounded-xl shadow-xl border border-paper-line p-3 w-56 animate-[fade-in_0.15s]"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="text-[11px] text-paper-ink2 px-1 mb-1.5 flex items-center justify-between">
                  <span>回车添加 · 正文写 #xxx 自动识别</span>
                  <button
                    onClick={() => setShowTagInput(false)}
                    className="hover:text-paper-ink text-paper-ink3"
                    aria-label="关闭"
                  >✕</button>
                </div>
                <div className="flex flex-wrap gap-1.5 mb-2 min-h-[24px]">
                  {tags.map((t) => (
                    <span key={t} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-emerald-100 text-emerald-800 border border-emerald-200">
                      #{t}
                      <button
                        onClick={() => setTags((prev) => prev.filter((x) => x !== t))}
                        className="hover:text-red-600 font-bold"
                      >×</button>
                    </span>
                  ))}
                  {tags.length === 0 && <span className="text-xs text-paper-ink3 italic">还没有标签</span>}
                </div>
                <div className="flex items-center gap-1 rounded-lg border border-paper-line bg-paper-surface focus-within:border-paper-accent">
                   <span className="pl-2 text-emerald-600 text-xs font-medium select-none">#</span>
                   <input
                     type="text"
                     value={tagInput}
                     enterKeyHint="done"
                     onChange={(e) => setTagInput(e.target.value)}
                     onBlur={() => {
                       if (tagInput.trim()) addTag();
                     }}
                     onKeyDown={(e) => {
                       if (e.key === "Enter" && tagInput.trim()) {
                         e.preventDefault();
                         addTag();
                       } else if (e.key === "Backspace" && !tagInput && tags.length > 0) {
                         setTags((prev) => prev.slice(0, -1));
                       }
                     }}
                     placeholder="标签名（多个用逗号分隔）"
                     className="flex-1 px-1 py-1.5 text-xs bg-transparent outline-none"
                     autoFocus
                   />
                   <button
                     onClick={addTag}
                     disabled={!tagInput.trim()}
                     className="mr-1 px-2 py-1 text-[11px] rounded-md bg-emerald-500 text-white disabled:opacity-40 disabled:cursor-not-allowed active:scale-95"
                   >
                     添加
                   </button>
                 </div>
              </div>
            )}
          </div>
          </>)}
          {showMore && (<>
          {/* 天气/位置 chip */}
          {weatherLoading || locationLoading ? (
            <span className="inline-flex items-center gap-1 text-xs text-paper-ink2 animate-pulse">
              <Loader2 size={12} className="animate-spin" />
              定位中...
            </span>
          ) : (
            <div className="inline-flex items-center gap-1">
              {weather && (
                <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs bg-paper-surface border border-paper-line">
                  <span>{weather.icon}</span>
                  <span className="text-paper-ink">{weather.temp}°</span>
                </span>
              )}
              {location?.name && (
                <span
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs border ${
                    locationSource === "gps"
                      ? "bg-emerald-50 border-emerald-200 text-emerald-700"
                      : locationSource === "ip"
                      ? "bg-sky-50 border-sky-200 text-sky-700"
                      : locationSource === "default"
                      ? "bg-amber-50 border-amber-200 text-amber-700"
                      : "bg-paper-surface border-paper-line text-paper-ink"
                  }`}
                  title={
                    locationSource === "gps"
                      ? "GPS 精确定位"
                      : locationSource === "ip"
                      ? "IP 定位（粗略）"
                      : locationSource === "default"
                      ? gpsFailedMessage(locationError)
                      : ""
                  }
                >
                  <MapPin size={11} className="shrink-0" />
                  <span>{location.name}</span>
                  {locationSource === "ip" && <span className="opacity-60 text-[10px]">IP</span>}
                  {locationSource === "default" && <span className="opacity-60 text-[10px]">(?)</span>}
                </span>
              )}
              {/* 手动重新定位按钮（仅新建日记且编辑/创建模式） */}
              {!initialDiary && (
                <button
                  onClick={() => refetchAll()}
                  disabled={locationLoading || weatherLoading}
                  title="重新定位"
                  className="p-1 rounded-full hover:bg-paper-surface active:scale-90 text-paper-ink2 disabled:opacity-40"
                >
                  <MapPin size={14} />
                </button>
              )}
            </div>
          )}

          </>)}
          <button
            type="button"
            onClick={() => setShowMore((v) => !v)}
            className="ml-auto inline-flex items-center gap-0.5 px-2 py-1 rounded-full text-xs text-paper-accent hover:bg-paper-surface"
          >
            {showMore ? "收起" : "更多"} <span className="text-[11px]">{showMore ? "▴" : "▾"}</span>
          </button>
        </div>

        {/* 每日 Prompt 卡片（新建日记时显示） */}
        {!initialDiary && PROMPT_TEMPLATES.has(templateId || "diary") && blocks.every((b) => b.kind === "text" && !b.content.trim()) && (
          <div className="mt-3 p-3 rounded-xl bg-paper-accent/10">
            <div className="text-sm text-paper-ink">💡 {prompt}</div>
            <div className="mt-2 flex items-center gap-2">
              <button type="button" onClick={applyPromptStart} className="px-3 py-1 rounded-full bg-paper-accent text-white text-xs">用这个开头</button>
              <button type="button" onClick={() => setPromptShift((n) => n + 1)} className="px-2 py-1 rounded-full text-paper-accent text-xs hover:bg-paper-accent/10">换一个</button>
            </div>
          </div>
        )}

        {/* 心情选择 */}
        {showMood && (
          <div className="pt-2 pb-3 flex gap-2 flex-wrap">
            {MOOD_TAGS.map((m) => (
              <button
                key={m.id}
                onClick={() => { setMoodId(m.id); setShowMood(false); }}
                className={`px-3 py-1.5 rounded-full text-sm border transition ${
                  moodId === m.id ? "ring-2 ring-paper-accent border-paper-accent" : "border-paper-line hover:bg-paper-surface"
                }`}
                style={{ backgroundColor: moodId === m.id ? m.color : undefined }}
              >
                {m.icon} {m.name}
              </button>
            ))}
            {moodId && (
              <button
                onClick={() => setMoodId(null)}
                className="px-3 py-1.5 rounded-full text-sm border border-paper-line text-paper-ink2 hover:bg-paper-surface"
              >
                清除
              </button>
            )}
          </div>
        )}
      </div>

      {/* 附近 POI（仅旅行模板 + 新建日记） */}
      {templateId === "travel" && !initialDiary && (
        <div className={`${W} w-full mx-auto px-4 mb-3`}>
          {!location?.lat ? (
            // === 还没定位 → 显示大按钮 ===
            <button
              onClick={() => refetchAll()}
              disabled={locationLoading || weatherLoading}
              className="w-full rounded-xl border border-amber-300 bg-gradient-to-br from-paper-surface to-orange-50 p-4 text-left hover:shadow-md active:scale-[0.99] transition disabled:opacity-50"
            >
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-paper-surface flex items-center justify-center text-xl">
                  📍
                </div>
                <div className="flex-1">
                  <div className="text-sm font-medium text-amber-900">点我定位，看看附近有什么</div>
                  <div className="text-[11px] text-amber-700/70 mt-0.5">
                    获取 GPS 精确位置 + 天气 + 周边景点美食推荐
                  </div>
                </div>
                {(locationLoading || weatherLoading) && (
                  <Loader2 size={16} className="animate-spin text-amber-600" />
                )}
              </div>
            </button>
          ) : (
            // === 已定位 → 显示 POI 区域 ===
            <div className="rounded-xl border border-amber-200 bg-gradient-to-br from-paper-surface to-orange-50 p-3">
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-sm">🗺️</span>
                  <span className="text-xs font-medium text-amber-800">附近有什么</span>
                  <span className="text-[11px] text-amber-600 opacity-70">· {location.name}</span>
                  {locationSource === "ip" && <span className="text-[10px] text-amber-500/80">IP 粗略</span>}
                </div>
                <button
                  onClick={() => location?.lat && location?.lon && loadNearbyPois(location.lat, location.lon)}
                  disabled={nearbyLoading}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] text-amber-700 hover:bg-paper-surface disabled:opacity-40 active:scale-95"
                >
                  <RefreshCw size={11} className={nearbyLoading ? "animate-spin" : ""} />
                  刷新
                </button>
              </div>

              {nearbyLoading && (
                <div className="text-xs text-amber-700/70 flex items-center gap-1.5 py-2">
                  <Loader2 size={12} className="animate-spin" />
                  搜索附近景点、美食、咖啡、酒店...
                </div>
              )}

              {!nearbyLoading && nearbyError && (
                <div className="text-xs text-red-600 py-2">📍 {nearbyError}</div>
              )}

              {!nearbyLoading && !nearbyError && nearbyPois.length === 0 && (
                <div className="text-xs text-amber-700/60 py-2">附近没搜到 POI，换个位置试试？</div>
              )}

              {!nearbyLoading && nearbyPois.length > 0 && (
                <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1 snap-x snap-mandatory">
                  {nearbyPois.map((poi) => (
                    <NearbyPoiCard
                      key={poi.id}
                      poi={poi}
                      onAdd={() => insertPoiBlock(poi)}
                    />
                  ))}
                </div>
              )}

              <div className="mt-2 pt-2 border-t border-amber-200/50 text-[11px] text-amber-600/70 text-center">
                数据来源 OpenStreetMap · 全球免费 · 精度取决于城市数据
              </div>
            </div>
          )}
        </div>
      )}

      {/* 块列表 — 信纸区域 */}
      <div className={`${W} w-full mx-auto px-4 pb-24`} style={{ paddingBottom: 96 + keyboardOffset }}>
        <div
          onFocusCapture={(e) => {
            const id = (e.target as HTMLElement).closest("[data-block-id]")?.getAttribute("data-block-id");
            if (id) lastFocusIdRef.current = id;
          }}
          className={`paper-editor rounded-card shadow-card min-h-[200px] ${wallpaper ? "has-wallpaper" : ""} ${!showLines ? "no-lines" : ""}`}
          style={wallpaper ? { backgroundImage: `url(${wallpaper})` } : undefined}
        >
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={blockIds} strategy={verticalListSortingStrategy}>
          {blocks.map((b, idx) => (
          <BlockRow
            key={b.id}
            block={b}
            isLast={idx === blocks.length - 1}
            updateBlock={updateBlock}
            markDeleted={markDeleted}
            restoreBlock={restoreBlock}
            textareaRefs={textareaRefs}
          />
          ))}
          </SortableContext>
          </DndContext>

          {/* 拖动提示：前 3 次打开显示 */}
          {showDragHint && !dragHintOff && blocks.filter((x) => !x.deleted).length >= 2 && (
            <div className="mx-4 md:mx-6 mt-1 mb-3 flex items-center gap-2 px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900">
              <span className="flex-1">✋ 按住左边的 ⋮⋮（手机上长按）可以拖动，调整段落和图片的顺序</span>
              <button type="button" onClick={() => setDragHintOff(true)} className="shrink-0 text-amber-700">知道了</button>
            </div>
          )}

          {/* === 记账专属：汇总卡片 + 添加按钮（只在记账模板时显示） === */}
          {isFinanceTemplate && financeSummary.count > 0 && (
            <div className="px-4 md:px-6 mt-2 mb-1">
              <div className="rounded-xl border border-paper-line bg-paper-surface/50 p-3">
                <div className="text-xs text-paper-ink2 mb-2 font-medium">今日汇总</div>
                <div className="flex items-center gap-4 text-sm">
                  <span className="text-paper-ink2">支出</span>
                  <span className="font-semibold text-red-600">¥{financeSummary.expense.toFixed(2)}</span>
                  <span className="text-paper-ink2">收入</span>
                  <span className="font-semibold text-emerald-600">¥{financeSummary.income.toFixed(2)}</span>
                  <div className="flex-1" />
                  <span className={`font-bold ${financeSummary.balance >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                    {financeSummary.balance >= 0 ? "+" : "−"}¥{Math.abs(financeSummary.balance).toFixed(2)}
                  </span>
                </div>
              </div>
             </div>
           )}
          {/* 本月汇总（如果有历史数据） */}
          {isFinanceTemplate && monthSummary && monthSummary.diaryCount > 0 && (
            <div className="px-4 md:px-6 mt-1 mb-1">
              <div className="rounded-xl border border-paper-line bg-paper-surface/30 p-3">
                <div className="text-xs text-paper-ink2 mb-1.5 font-medium flex items-center gap-1.5">
                  📅 本月合计 · {monthSummary.diaryCount} 天
                </div>
                <div className="flex items-center gap-3 text-sm">
                  <span className="text-paper-ink2">支出</span>
                  <span className="font-semibold text-red-600">¥{monthSummary.expense.toFixed(2)}</span>
                  <span className="text-paper-ink2">收入</span>
                  <span className="font-semibold text-emerald-600">¥{monthSummary.income.toFixed(2)}</span>
                  <div className="flex-1" />
                  <span className={`font-bold text-base ${monthSummary.balance >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                    {monthSummary.balance >= 0 ? "+" : "−"}¥{Math.abs(monthSummary.balance).toFixed(2)}
                  </span>
                </div>
              </div>
            </div>
          )}
          {isFinanceTemplate && (
            <div className="px-4 md:px-6 pb-2 flex gap-2">
              <button
                onClick={() => addFinanceItem("expense")}
                className="flex-1 py-2 rounded-xl border border-dashed border-paper-line hover:border-red-300 hover:bg-red-50 text-sm text-paper-ink2 hover:text-red-600 transition active:scale-[0.98]"
              >
                + 添加支出
              </button>
              <button
                onClick={() => addFinanceItem("income")}
                className="flex-1 py-2 rounded-xl border border-dashed border-paper-line hover:border-emerald-300 hover:bg-emerald-50 text-sm text-paper-ink2 hover:text-emerald-600 transition active:scale-[0.98]"
              >
                + 添加收入
              </button>
            </div>
          )}

           {/* Web Speech API 实时转写区（正文区，跟着内容滚动） */}
           {recording && speechSupported && (
             <div className="px-4 md:px-6 mt-2">
               <div className="px-4 py-3 rounded-xl bg-red-50 border border-red-200">
                 <div className="text-xs text-red-400 font-medium mb-2 flex items-center gap-1.5">
                   <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse"></span>
                   正在录音… 实时转写中
                 </div>
                 <div className="text-red-900 leading-relaxed text-sm min-h-[24px]">
                   {speechFinalRef.current.split(/(?<=[。！？，])/).filter(Boolean).join(" ") || ""}
                   {speechInterim && <span className="text-red-400 italic">{speechInterim}</span>}
                   {!speechFinalRef.current && !speechInterim && <span className="text-red-300 italic">开始说话…</span>}
                 </div>
               </div>
             </div>
           )}
         </div>
       </div>

       {/* 录音完成弹窗 — 微信风格：音频 + 可编辑转写 */}
       {pendingRec && (
         <div className="fixed inset-0 z-40 bg-black/40 flex items-center justify-center px-6 animate-[fade-in_0.2s]">
           <div className="bg-paper-card rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4 max-h-[90vh] overflow-y-auto">
             <div className="text-center">
               <div className="text-lg font-medium text-paper-ink">🎙️ 录音完成</div>
               <div className="text-sm text-paper-ink2 mt-1">时长 {fmtDuration(pendingRec.durationMs)}</div>
             </div>

             {/* 音频播放器 */}
             <div className="rounded-xl bg-paper-surface p-3">
               <audio src={pendingRec.dataUrl} controls className="w-full" />
             </div>

             {/* 可编辑转写文字 */}
            {transcribing ? (
              <div className="rounded-xl bg-blue-50 border border-blue-200 px-3 py-2 text-xs text-blue-700 flex items-center gap-2">
                <span className="inline-block w-3 h-3 border-2 border-blue-400 border-t-transparent rounded-full animate-spin" />
                🎙️ 小麦正在转写，请稍候...
              </div>
            ) : pendingRec.speechText !== undefined || editableTranscript ? (
              <div>
                <div className="text-xs text-paper-accent font-medium mb-1.5 flex items-center gap-1.5">
                   <FileText size={13} /> 语音转文字（可编辑）
                  </div>
                 <textarea
                   value={editableTranscript}
                   onChange={(e) => setEditableTranscript(e.target.value)}
                   rows={4}
                   placeholder="没有识别出文字"
                   className="w-full px-3 py-2 text-sm bg-paper-surface border border-paper-line rounded-xl outline-none focus:border-paper-accent resize-none text-paper-ink leading-relaxed"
                 />
               </div>
             ) : (
               <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-700">
                 💡 暂时没识别出文字。保存音频后可手动输入或点「🤖 AI 转写」重新识别。
               </div>
             )}

             <div className="space-y-2 pt-1">
               {editableTranscript.trim() && (
                 <button
                   onClick={confirmAIPolish}
                   disabled={aiPolishing}
                   className="w-full py-3 rounded-xl bg-paper-surface border border-paper-line text-paper-ink text-sm font-medium hover:bg-paper-line/50 active:scale-95 transition flex items-center justify-center gap-2 disabled:opacity-50"
                 >
                   {aiPolishing ? <Loader2 size={16} className="animate-spin" /> : <Bot size={16} />}
                   {aiPolishing ? "小麦 美化中..." : "小麦 美化"}
                 </button>
               )}
               {editableTranscript.trim() && (
                 <button
                   onClick={confirmSaveTextOnly}
                   className="w-full py-3 rounded-xl bg-paper-surface border border-paper-line text-paper-ink text-sm font-medium hover:bg-paper-line/50 active:scale-95 transition flex items-center justify-center gap-2"
                 >
                   <FileText size={16} /> 仅保留文字
                 </button>
               )}
               <button
                 onClick={confirmSaveAudioAndText}
                 className="w-full py-3 rounded-xl bg-paper-surface border border-paper-line text-paper-ink text-sm font-medium hover:bg-paper-line/50 active:scale-95 transition flex items-center justify-center gap-2"
               >
                 <FileAudio size={16} /> 保留音频 + 文字
               </button>
               <button
                 onClick={confirmSaveAudioOnly}
                 className="w-full py-3 rounded-xl bg-paper-surface border border-paper-line text-paper-ink text-sm font-medium hover:bg-paper-line/50 active:scale-95 transition flex items-center justify-center gap-2"
               >
                 <Music size={16} /> 仅保留音频
               </button>
               {!speechSupported && (
                 <button
                   onClick={confirmRerunAI}
                   disabled={transcribing}
                   className="w-full py-2.5 rounded-xl bg-paper-surface border border-paper-line text-paper-ink text-sm hover:bg-paper-line/50 active:scale-95 transition disabled:opacity-50 flex items-center justify-center gap-2"
                 >
                   <Bot size={16} /> {transcribing ? "小麦 识别中..." : "小麦 重新转写"}
                 </button>
               )}
              <button
                onClick={cancelPending}
                className="w-full py-2 rounded-xl text-paper-ink2 text-sm hover:bg-paper-surface active:scale-95"
              >
                取消
              </button>
            </div>
           </div>
         </div>
       )}

      {/* 转写 loading */}
      {transcribing && (
        <div className="fixed inset-0 z-40 bg-black/30 flex items-center justify-center animate-[fade-in_0.2s] pointer-events-none">
          <div className="bg-paper-card rounded-2xl shadow-2xl px-6 py-5 flex items-center gap-3">
            <Loader2 size={20} className="text-paper-accent animate-spin" />
            <span className="text-sm text-paper-ink">正在听你说了什么...</span>
          </div>
        </div>
      )}

      {/* 底部添加栏 */}
      <footer className={isPc ? "fixed bottom-5 left-1/2 -translate-x-1/2 z-20 rounded-full bg-paper-surface/90 backdrop-blur-md border border-paper-line/80 shadow-lg shadow-paper-ink/5" : "fixed bottom-0 left-0 right-0 bg-paper-bg/95 backdrop-blur border-t border-paper-line z-20 footer-safe"} style={isPc ? undefined : { bottom: keyboardOffset }}>
        <div className={isPc ? "px-2 py-1.5 flex items-center justify-center gap-2" : "max-w-2xl mx-auto px-4 py-3 flex items-center justify-center gap-3"}>
          <input ref={imageInputRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => e.target.files?.[0] && handleImagePick(e.target.files[0])} />
          <input ref={audioInputRef} type="file" accept="audio/*" className="hidden"
            onChange={(e) => e.target.files?.[0] && handleAudioPick(e.target.files[0])} />
          <input ref={wallpaperInputRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) handleWallpaperPick(f); e.target.value = ""; }} />

          <button onClick={() => imageInputRef.current?.click()} className="flex items-center justify-center gap-1 h-10 px-3 rounded-xl bg-paper-surface border border-paper-line text-paper-ink text-sm hover:bg-paper-line/50 active:scale-95" title="图片">
             <ImagePlus size={18} /> 图片
           </button>

           {/* 录音按钮：点一下切换录音状态，长按也支持 */}
            <RecordingButton
              recording={recording}
              disabled={transcribing || !!pendingRec}
              onToggle={() => recording ? stopRecording() : startRecording()}
            />

            {/* 小麦助手按钮 — 最右边 */}
            <button
              onClick={() => setAiBubbleOpen((v) => !v)}
              className={`relative flex items-center justify-center gap-1 h-10 pl-1.5 pr-3 rounded-xl border text-sm transition active:scale-95 ${
                aiBubbleOpen
                  ? "bg-paper-accent text-white border-paper-accent"
                  : "bg-paper-surface border-paper-line text-paper-ink hover:bg-paper-line/50"
              }`}
              title="小麦助手"
            >
              <Xiaomai mood={aiBubbleOpen ? "cheer" : "happy"} size={26} /> 小麦
            </button>
          </div>
        </footer>

        {/* 信纸选择 Drawer — 半屏底部弹出 */}
        {showWallpaperMenu && (
          <div className={`fixed inset-0 z-50 footer-safe flex ${isPc ? "items-center justify-center p-6" : "items-end"}`} onClick={() => setShowWallpaperMenu(false)}>
            {/* 遮罩 */}
            <div className="absolute inset-0 bg-black/30 backdrop-blur-sm animate-[fade-in_0.2s]" />

            {/* 面板主体 */}
            <div
              className={`relative w-full max-h-[75vh] bg-paper-card shadow-2xl overflow-hidden flex flex-col ${isPc ? "max-w-2xl rounded-2xl animate-[modal-pop_0.2s_ease-out_both]" : "rounded-t-2xl animate-[drawer-up_0.28s_ease-out]"}`}
              onClick={(e) => e.stopPropagation()}
            >
              {/* 拖拽把手 */}
              <div className="flex justify-center pt-2 pb-1">
                <div className="w-10 h-1 rounded-full bg-paper-line" />
              </div>

              {/* 标题 */}
              <div className="flex items-center justify-between px-5 py-2 border-b border-paper-line">
                <div className="flex gap-1 p-0.5 rounded-lg bg-paper-surface border border-paper-line">
                  <button type="button" onClick={() => { setShowWallpaperMenu(false); setShowTemplateMenu(true); void loadMyTemplates(); }} className={`px-3 py-1 rounded-md text-sm ${'text-paper-ink2'}`}>模板</button>
                  <button type="button" onClick={() => { setShowTemplateMenu(false); setShowWallpaperMenu(true); void loadPapers(); }} className={`px-3 py-1 rounded-md text-sm ${'bg-paper-card font-semibold text-paper-ink shadow-sm'}`}>信纸</button>
                </div>
                <button
                  onClick={() => setShowWallpaperMenu(false)}
                  className="w-8 h-8 rounded-full hover:bg-paper-surface flex items-center justify-center text-paper-ink2"
                  aria-label="关闭"
                >✕</button>
              </div>

              {/* 内容区 — 可滚动 */}
              <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
                {/* 记住这次的信纸：以后新建普通日记默认用 */}
                <label className="flex items-center justify-between gap-3 px-3 py-2 rounded-xl bg-paper-surface border border-paper-line text-sm text-paper-ink2 cursor-pointer">
                  <span>记住这次的信纸，下次写日记默认用</span>
                  <input
                    type="checkbox"
                    checked={rememberPaper}
                    onChange={(e) => {
                      setRememberPaper(e.target.checked);
                      try {
                        if (e.target.checked) localStorage.setItem(PAPER_DEFAULT_KEY, JSON.stringify({ wallpaper: wallpaper ?? "", showLines }));
                        else localStorage.removeItem(PAPER_DEFAULT_KEY);
                      } catch { /* ignore */ }
                    }}
                    className="w-4 h-4 accent-paper-accent"
                  />
                </label>
                {/* 预设信纸网格 */}
                <div>
                  <div className="text-xs text-paper-ink2 mb-3">预设信纸</div>
                  <div className="grid grid-cols-4 gap-3">
                    {PRESET_PAPERS.map((p) => {
                      const current = matchPreset(wallpaper);
                      const selected = current?.id === p.id || (!wallpaper && p.id === "default");
                      return (
                        <button
                          key={p.id}
                          onClick={() => {
                            // default 预设 → 清空 wallpaper 让 CSS 接管
                            setWallpaper(p.id === "default" ? undefined : p.full);
                            // 纯纹理/方格纸 → 关掉横线更干净
                            if (p.isPattern) setShowLines(false);
                          }}
                          className={`group relative aspect-[3/4] rounded-lg border-2 overflow-hidden transition ${
                            selected ? "border-violet-400 ring-2 ring-violet-200" : "border-paper-line hover:border-paper-ink2"
                          }`}
                          title={p.name}
                        >
                          <img src={p.thumbnail} alt={p.name} className="w-full h-full object-cover" />
                          {selected && (
                            <div className="absolute inset-0 flex items-start justify-end p-1 pointer-events-none">
                              <span className="w-5 h-5 rounded-full bg-violet-500 text-white text-xs flex items-center justify-center shadow">✓</span>
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 我的信纸 */}
                {(() => {
                  const owned = myPapers.filter((p) => p.is_owner);
                  if (owned.length === 0 && !loadingPapers) return null;
                  return (
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <div className="text-xs text-paper-ink2">👤 我的信纸</div>
                      {loadingPapers && <Loader2 size={12} className="animate-spin text-paper-ink3" />}
                    </div>
                    <div className="grid grid-cols-4 gap-3">
                      {owned.map((p) => {
                        const selected = wallpaper === p.image_data;
                        return (
                          <button
                            key={p.id}
                            onClick={() => { setWallpaper(p.image_data); if (p.show_lines !== undefined) setShowLines(p.show_lines); }}
                            className={`group relative aspect-[3/4] rounded-lg border-2 overflow-hidden transition ${
                              selected ? "border-violet-400 ring-2 ring-violet-200" : "border-paper-line hover:border-paper-ink2"
                            }`}
                            title={p.name}
                          >
                            <img src={p.thumbnail || p.image_data} alt={p.name} className="w-full h-full object-cover" />
                            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/50 to-transparent px-1 py-0.5">
                              <div className="text-[9px] text-white truncate">{p.name}</div>
                            </div>
                            {selected && (
                              <div className="absolute inset-0 flex items-start justify-end p-1 pointer-events-none">
                                <span className="w-5 h-5 rounded-full bg-violet-500 text-white text-xs flex items-center justify-center shadow">✓</span>
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  );
                })()}

                {/* 共享信纸 */}
                {(() => {
                  const shared = myPapers.filter((p) => !p.is_owner);
                  if (shared.length === 0) return null;
                  return (
                  <div>
                    <div className="text-xs text-paper-ink2 mb-3">🌐 共享信纸</div>
                    <div className="grid grid-cols-4 gap-3">
                      {shared.map((p) => {
                        const selected = wallpaper === p.image_data;
                        return (
                          <button
                            key={p.id}
                            onClick={() => { setWallpaper(p.image_data); if (p.show_lines !== undefined) setShowLines(p.show_lines); }}
                            className={`group relative aspect-[3/4] rounded-lg border-2 overflow-hidden transition ${
                              selected ? "border-violet-400 ring-2 ring-violet-200" : "border-paper-line hover:border-paper-ink2"
                            }`}
                            title={p.name}
                          >
                            <img src={p.thumbnail || p.image_data} alt={p.name} className="w-full h-full object-cover" />
                            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/60 to-transparent px-2 py-1">
                              <div className="text-[10px] text-white truncate font-medium">{p.name}</div>
                              {p.author_name && (
                                <div className="text-[9px] text-white/80 truncate">👤 by {p.author_name}</div>
                              )}
                            </div>
                            {selected && (
                              <div className="absolute inset-0 flex items-start justify-end p-1 pointer-events-none">
                                <span className="w-5 h-5 rounded-full bg-violet-500 text-white text-xs flex items-center justify-center shadow">✓</span>
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  );
                })()}

                {/* 横线开关 */}
                <div className="flex items-center justify-between p-3 rounded-xl bg-paper-surface border border-paper-line">
                  <div>
                    <div className="text-sm text-paper-ink font-medium">显示横线</div>
                    <div className="text-xs text-paper-ink2">横线独立于信纸，可单独关闭</div>
                  </div>
                  <button
                    onClick={() => setShowLines((v) => !v)}
                    className={`relative inline-block w-10 h-5 rounded-full transition-colors ${showLines ? "bg-amber-400" : "bg-gray-300"}`}
                    aria-label="切换横线"
                  >
                    <span
                      className={`absolute top-0.5 w-4 h-4 bg-paper-card rounded-full shadow transition-[left] duration-200 ${showLines ? "left-[22px]" : "left-0.5"}`}
                    />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 模板选择 Drawer */}
        {showTemplateMenu && (
          <div className={`fixed inset-0 z-50 footer-safe flex ${isPc ? "items-center justify-center p-6" : "items-end"}`} onClick={() => setShowTemplateMenu(false)}>
            <div className="absolute inset-0 bg-black/30 backdrop-blur-sm animate-[fade-in_0.2s]" />
            <div
              className={`relative w-full max-h-[75vh] bg-paper-card shadow-2xl overflow-hidden flex flex-col ${isPc ? "max-w-2xl rounded-2xl animate-[modal-pop_0.2s_ease-out_both]" : "rounded-t-2xl animate-[drawer-up_0.28s_ease-out]"}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex justify-center pt-2 pb-1">
                <div className="w-10 h-1 rounded-full bg-paper-line" />
              </div>
              <div className="flex items-center justify-between px-5 py-2 border-b border-paper-line">
                <div className="flex gap-1 p-0.5 rounded-lg bg-paper-surface border border-paper-line">
                  <button type="button" onClick={() => { setShowWallpaperMenu(false); setShowTemplateMenu(true); void loadMyTemplates(); }} className={`px-3 py-1 rounded-md text-sm ${'bg-paper-card font-semibold text-paper-ink shadow-sm'}`}>模板</button>
                  <button type="button" onClick={() => { setShowTemplateMenu(false); setShowWallpaperMenu(true); void loadPapers(); }} className={`px-3 py-1 rounded-md text-sm ${'text-paper-ink2'}`}>信纸</button>
                </div>
                <button
                  onClick={() => setShowTemplateMenu(false)}
                  className="w-8 h-8 rounded-full hover:bg-paper-surface flex items-center justify-center text-paper-ink2"
                  aria-label="关闭"
                >✕</button>
              </div>
              <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
                {/* ===== 官方模板 ===== */}
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <span className="text-xs font-medium text-paper-ink3">📚 官方模板</span>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    {TEMPLATES.map((tpl) => {
                      const selected = templateId === tpl.id || (!templateId && tpl.id === "diary");
                      return (
                        <button
                          key={tpl.id}
                          onClick={() => applyOfficialTemplate(tpl.id)}
                          className={`p-3 rounded-xl border-2 text-left transition ${
                            selected
                              ? "border-violet-400 ring-2 ring-violet-200 bg-violet-50/50"
                              : "border-paper-line hover:border-paper-ink2 hover:bg-paper-surface"
                          }`}
                        >
                          <div className="flex items-center gap-2 mb-1">
                            <span className="text-xl">{tpl.icon}</span>
                            <span className={`font-medium text-sm ${selected ? "text-violet-900" : "text-paper-ink"}`}>
                              {tpl.name}
                            </span>
                            {selected && <span className="ml-auto w-5 h-5 rounded-full bg-violet-500 text-white text-xs flex items-center justify-center">✓</span>}
                          </div>
                          <div className="text-[11px] text-paper-ink2 leading-tight">{tpl.description}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* ===== 我的模板（网格卡片，和官方一致） ===== */}
                {(() => {
                  const owned = myTemplates.filter((t) => t.is_owner);
                  return (
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-medium text-paper-ink3">👤 我的模板</span>
                      {loadingMyTemplates && <Loader2 size={12} className="animate-spin text-paper-ink3" />}
                    </div>
                    {owned.length === 0 && !loadingMyTemplates ? (
                      <div className="text-center py-4 text-[11px] text-paper-ink3 italic">
                        还没有自定义模板，去「我的 → 模板库」创建吧
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 gap-3">
                        {owned.map((tpl) => {
                          const selected = templateId === `custom-${tpl.id}`;
                          const desc = tpl.description?.trim() || blocksSummary(tpl.blocks);
                          return (
                            <div key={tpl.id} className="relative group">
                              <button
                                onClick={() => applyMyTemplate(tpl)}
                                className={`w-full text-left p-3 rounded-xl border-2 transition ${
                                  selected
                                    ? "border-violet-400 ring-2 ring-violet-200 bg-violet-50/50"
                                    : "border-paper-line hover:border-paper-ink2 hover:bg-paper-surface"
                                }`}
                              >
                                <div className="flex items-center gap-2 mb-1">
                                  <span className="text-2xl">{tpl.icon}</span>
                                  <span className={`font-medium text-sm ${selected ? "text-violet-900" : "text-paper-ink"}`}>
                                    {tpl.name}
                                  </span>
                                  {selected && <span className="ml-auto w-5 h-5 rounded-full bg-violet-500 text-white text-xs flex items-center justify-center">✓</span>}
                                </div>
                                <div className="text-[11px] text-paper-ink2 leading-snug">
                                  {desc}
                                </div>
                              </button>
                              {/* hover 浮现的操作按钮 */}
                              <div className="absolute -top-1 -right-1 flex gap-1 opacity-0 group-hover:opacity-100 transition z-10">
                                <button
                                  title="编辑"
                                  onClick={(e) => {
                                    e.stopPropagation(); e.preventDefault();
                                    setEditingTemplate(tpl);
                                    setBuilderName(tpl.name);
                                    setBuilderIcon(tpl.icon);
                                    setBuilderKinds([...new Set(tpl.blocks.map((b) => b.kind))]);
                                    setShowCustomBuilder(true);
                                    setShowTemplateMenu(false);
                                  }}
                                  className="w-6 h-6 rounded-full bg-paper-card border border-paper-line text-paper-ink2 hover:border-violet-300 hover:text-violet-500 flex items-center justify-center shadow"
                                ><Pencil size={10} /></button>
                                <button
                                  title="删除"
                                  onClick={(e) => {
                                    e.stopPropagation(); e.preventDefault();
                                    void confirmAsync({
                                      title: "删除模板",
                                      message: `删除模板"${tpl.name}"？删掉后模板库里的记录也会一起移除。`,
                                      confirmText: "删除",
                                      confirmTone: "danger",
                                    }).then((ok) => { if (ok) deleteMyTemplate(tpl.id); });
                                  }}
                                  className="w-6 h-6 rounded-full bg-paper-card border border-paper-line text-paper-ink2 hover:border-red-200 hover:text-red-500 flex items-center justify-center shadow"
                                ><Trash2 size={10} /></button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  );
                })()}

                {/* ===== 共享模板（网格卡片） ===== */}
                {(() => {
                  const shared = myTemplates.filter((t) => !t.is_owner);
                  if (shared.length === 0) return null;
                  return (
                  <div>
                    <div className="text-xs font-medium text-paper-ink3 mb-2">🌐 共享模板</div>
                    <div className="grid grid-cols-2 gap-3">
                      {shared.map((tpl) => {
                        const selected = templateId === `custom-${tpl.id}`;
                        const desc = tpl.description?.trim() || blocksSummary(tpl.blocks);
                        return (
                          <button
                            key={tpl.id}
                            onClick={() => applyMyTemplate(tpl)}
                            className={`w-full text-left p-3 rounded-xl border-2 transition ${
                              selected
                                ? "border-violet-400 ring-2 ring-violet-200 bg-violet-50/50"
                                : "border-paper-line hover:border-paper-ink2 hover:bg-paper-surface"
                            }`}
                          >
                            <div className="flex items-center gap-2 mb-1">
                              <span className="text-2xl">{tpl.icon}</span>
                              <span className={`font-medium text-sm ${selected ? "text-violet-900" : "text-paper-ink"}`}>
                                {tpl.name}
                              </span>
                              {selected && <span className="ml-auto w-5 h-5 rounded-full bg-violet-500 text-white text-xs flex items-center justify-center">✓</span>}
                            </div>
                            <div className="text-[11px] text-paper-ink2 leading-snug">
                              {desc}
                            </div>
                            {tpl.author_name && (
                              <div className="mt-1.5 flex items-center gap-1 text-[10px] text-paper-ink3">
                                <span>👤</span>
                                <span>by {tpl.author_name}</span>
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  );
                })()}
              </div>
            </div>
          </div>
        )}

        {/* ===== 自定义模板 Builder ===== */}
        {showCustomBuilder && (
          <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center" onClick={() => setShowCustomBuilder(false)}>
            <div className="absolute inset-0 bg-black/40 animate-[fade-in_0.2s]" />
            <div
              className="relative w-full max-w-md max-h-[85vh] bg-paper-card rounded-t-2xl sm:rounded-2xl shadow-2xl overflow-hidden flex flex-col animate-[drawer-up_0.28s_ease-out]"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-5 py-3 border-b border-paper-line">
                <h3 className="font-semibold text-paper-ink">✏️ {editingTemplate ? "编辑模板" : "自定义模板"}</h3>
                <button
                  onClick={() => { setShowCustomBuilder(false); setBuilderName(""); setBuilderKinds([]); setEditingTemplate(null); }}
                  className="w-8 h-8 rounded-full hover:bg-paper-surface flex items-center justify-center text-paper-ink2"
                >✕</button>
              </div>

              <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
                {/* 模板名称 */}
                <div>
                  <label className="text-xs font-medium text-paper-ink3 mb-1 block">模板名称</label>
                  <input
                    value={builderName}
                    onChange={(e) => setBuilderName(e.target.value)}
                    placeholder="比如：每周复盘"
                    className="w-full px-3 py-2 rounded-xl border border-paper-line bg-paper-surface text-sm focus:outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-200"
                    maxLength={20}
                  />
                </div>

                {/* 模板图标 */}
                <div>
                  <label className="text-xs font-medium text-paper-ink3 mb-1 block">图标</label>
                  <div className="flex flex-wrap gap-2">
                    {["📋", "🎈", "💼", "🏃", "📖", "✈️", "🧘", "💡", "🎨", "🍱"].map((ic) => (
                      <button
                        key={ic}
                        onClick={() => setBuilderIcon(ic)}
                        className={`w-9 h-9 rounded-lg text-lg flex items-center justify-center transition ${
                          builderIcon === ic
                            ? "bg-violet-100 border-2 border-violet-400"
                            : "bg-paper-surface border border-paper-line hover:border-paper-ink2"
                        }`}
                      >{ic}</button>
                    ))}
                  </div>
                </div>

                {/* 组件选择 */}
                <div>
                  <label className="text-xs font-medium text-paper-ink3 mb-2 block">
                    选择组件（勾选后按顺序组合）
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {AVAILABLE_COMPONENTS.map((comp) => {
                      const checked = builderKinds.includes(comp.kind);
                      return (
                        <button
                          key={comp.kind}
                          onClick={() => toggleKind(comp.kind)}
                          className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-sm transition text-left ${
                            checked
                              ? "bg-violet-50 border-violet-400 text-violet-800"
                              : "bg-paper-surface border-paper-line text-paper-ink hover:border-paper-ink2"
                          }`}
                        >
                          <span className="text-base">{comp.icon}</span>
                          <span>{comp.label}</span>
                          {checked && <span className="ml-auto text-violet-500">✓</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 预览 */}
                {builderKinds.length > 0 && (
                  <div className="rounded-xl border border-paper-line bg-paper-surface/50 p-3">
                    <div className="text-[11px] text-paper-ink3 mb-2">📐 预览结构：</div>
                    <div className="space-y-1 text-[12px]">
                      {builderKinds.map((k, i) => {
                        const comp = AVAILABLE_COMPONENTS.find((c) => c.kind === k);
                        return (
                          <div key={i} className="flex items-center gap-2 text-paper-ink2">
                            <span className="text-paper-ink3">{i + 1}.</span>
                            <span>{comp?.icon} {comp?.label}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div className="px-5 py-3 border-t border-paper-line flex gap-3">
                <button
                  onClick={() => { setShowCustomBuilder(false); setBuilderName(""); setBuilderKinds([]); setEditingTemplate(null); }}
                  className="flex-1 py-2.5 rounded-xl border border-paper-line text-paper-ink2 hover:bg-paper-surface text-sm"
                >取消</button>
                <button
                  onClick={handleSaveBuilder}
                  disabled={savingTemplate}
                  className="flex-1 py-2.5 rounded-xl bg-violet-500 text-white text-sm font-medium hover:bg-violet-600 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                  {savingTemplate && <Loader2 size={14} className="animate-spin" />}
                  保存模板
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 自定义确认弹窗：放弃未保存内容 */}
        <ConfirmDialog
          open={confirmLeave}
          title="放弃编辑？"
          message="内容还没保存。离开后草稿会保留 7 天，下次打开可以恢复。"
          confirmText="先离开"
          cancelText="留下来写"
          confirmTone="danger"
          onConfirm={() => { setConfirmLeave(false); onCancel(); }}
          secondaryText="不要了"
          onSecondary={() => { setConfirmLeave(false); discardDraft(); setDirty(false); onCancel(); }}
          onCancel={() => setConfirmLeave(false)}
        />

        {/* 自定义确认弹窗：删除日记 */}
        <ConfirmDialog
          open={confirmDelete}
          title="删除日记？"
          message="删除后会进入回收站，30 天内可恢复。"
          confirmText="删除"
          cancelText="取消"
          confirmTone="danger"
          onConfirm={() => { setConfirmDelete(false); if (initialDiary) onSoftDelete(initialDiary); }}
          onCancel={() => setConfirmDelete(false)}
        />

        {/* 自定义确认弹窗：切换模板 */}
        <ConfirmDialog
          open={confirmSwitchTpl}
          title="切换模板？"
          message="切换模板会替换当前内容，确定继续吗？"
          confirmText="切换"
          cancelText="取消"
          onConfirm={() => {
            setConfirmSwitchTpl(false);
            // 先检查是不是自定义模板
            const customTpl = pendingCustomTplRef.current;
            if (customTpl) {
              doApplyMy(customTpl);
              return;
            }
            const tplId = pendingTplRef.current;
            if (!tplId) return;
            doApplyOfficial(tplId);
          }}
          onCancel={() => setConfirmSwitchTpl(false)}
        />

        {/* ====== 启动读书笔记 Modal ====== */}
        {showBookPicker && (
          <div className="fixed inset-0 z-50 footer-safe flex items-end sm:items-center justify-center">
            {/* 遮罩 */}
            <div
              className="absolute inset-0 bg-black/40 backdrop-blur-sm"
              onClick={() => dismissBookPicker()}
            />
            {/* 面板 */}
            <div className="relative bg-paper-bg rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-md max-h-[85vh] flex flex-col overflow-hidden border border-paper-line">
              {/* 头部 */}
              <div className="flex items-center justify-between px-4 py-3 border-b border-paper-line shrink-0">
                <div className="flex items-center gap-2">
                  <span className="text-xl">📚</span>
                  <span className="font-semibold text-paper-ink">启动读书笔记</span>
                </div>
                <button
                  onClick={dismissBookPicker}
                  className="p-1.5 -mr-1.5 rounded-full text-paper-ink3 hover:text-paper-ink hover:bg-paper-surface transition"
                >×</button>
              </div>

              {/* 滚动区 */}
              <div className="flex-1 overflow-y-auto px-4 py-3 space-y-5">
                {/* === Section 1: 继续读 === */}
                {readingBooks.length > 0 && (
                  <section>
                    <h3 className="text-xs font-semibold text-paper-ink2 uppercase tracking-wider mb-2 flex items-center gap-1">
                      <span className="text-paper-accent">▶</span> 继续读
                    </h3>
                    <div className="space-y-2">
                      {readingBooks.map((rb) => {
                        const pct = Math.min(100, (rb.latestPage / Math.max(1, rb.totalPages)) * 100);
                        return (
                          <button
                            key={rb.bookId}
                            onClick={() => pickBook(rb.title, { totalPages: rb.totalPages })}
                            className="w-full text-left rounded-xl border border-paper-line bg-paper-surface/70 hover:bg-paper-surface p-3 transition active:scale-[0.98]"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex-1 min-w-0">
                                <div className="font-bold text-paper-ink truncate">《{rb.title}》</div>
                                {rb.author && (
                                  <div className="text-xs text-paper-ink2 truncate mt-0.5">{rb.author}</div>
                                )}
                              </div>
                              <div className="text-right shrink-0">
                                <div className="text-xs text-paper-ink font-semibold">
                                  {rb.latestPage}/{rb.totalPages}
                                </div>
                                <div className="text-[10px] text-paper-ink3">{rb.diaryCount} 篇日记</div>
                              </div>
                            </div>
                            <div className="mt-2 h-1.5 bg-paper-line/50 rounded-full overflow-hidden">
                              <div className="h-full bg-paper-accent rounded-full transition-all" style={{ width: `${pct}%` }} />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}

                {/* === Section 2: AI 推荐 === */}
                <section>
                  <h3 className="text-xs font-semibold text-paper-ink2 uppercase tracking-wider mb-2 flex items-center gap-1">
                    <span className="text-paper-accent">✨</span> 为你推荐（附金句）
                  </h3>
                  {aiRecommendLoading ? (
                    <div className="space-y-2">
                      {[0, 1, 2].map((i) => (
                        <div key={i} className="animate-pulse rounded-xl border border-paper-line bg-paper-surface/50 p-3 space-y-2">
                          <div className="h-4 w-2/3 bg-paper-line/60 rounded" />
                          <div className="h-3 w-1/2 bg-paper-line/40 rounded" />
                          <div className="h-3 w-full bg-paper-line/30 rounded" />
                        </div>
                      ))}
                    </div>
                  ) : aiRecommendations.length > 0 ? (
                    <div className="space-y-2">
                      {aiRecommendations.map((rec, idx) => (
                        <button
                          key={idx}
                          onClick={() => pickBook(rec)}
                          className="w-full text-left rounded-xl border border-paper-line bg-paper-surface/70 hover:bg-paper-surface p-3 transition active:scale-[0.98]"
                        >
                          <div className="font-bold text-paper-ink">《{rec.title}》</div>
                          {rec.author && <div className="text-xs text-paper-ink2 mt-0.5">{rec.author}</div>}
                          {rec.openingQuote && (
                            <div className="mt-2 pl-2 border-l-2 border-paper-accent/40 text-xs text-paper-ink2 leading-relaxed italic line-clamp-2">
                              "{rec.openingQuote}"
                            </div>
                          )}
                          {rec.quickTake && (
                            <div className="text-[11px] text-paper-ink3 mt-1.5 line-clamp-2 leading-relaxed">
                              💡 {rec.quickTake}
                            </div>
                          )}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs text-paper-ink3 italic">暂时没有推荐，试试手动输入吧</div>
                  )}
                </section>

                {/* === Section 3: 手动输入 === */}
                <section>
                  <h3 className="text-xs font-semibold text-paper-ink2 uppercase tracking-wider mb-2 flex items-center gap-1">
                    <span className="text-paper-accent">✏️</span> 自己填一本
                  </h3>
                  <div className="space-y-2">
                    <input
                      type="text"
                      value={manualBookTitle}
                      onChange={(e) => setManualBookTitle(e.target.value)}
                      placeholder="《书名》"
                      className="w-full rounded-xl border border-paper-line bg-paper-surface/70 px-3 py-2.5 text-sm text-paper-ink placeholder:text-paper-ink3 outline-none focus:border-paper-accent transition"
                    />
                    <div className="flex gap-2">
                      <button
                        onClick={() => manualBookTitle.trim() && pickBook(manualBookTitle, { manual: true, aiKickoff: false })}
                        disabled={!manualBookTitle.trim()}
                        className="flex-1 px-4 py-2.5 rounded-xl border border-paper-line bg-paper-surface text-paper-ink text-sm font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:brightness-95 active:scale-95 transition"
                      >
                        直接开始
                      </button>
                      <button
                        onClick={() => manualBookTitle.trim() && pickBook(manualBookTitle, { manual: true, aiKickoff: true })}
                        disabled={!manualBookTitle.trim()}
                        className="flex-1 px-4 py-2.5 rounded-xl bg-paper-accent text-white text-sm font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:brightness-105 active:scale-95 transition flex items-center justify-center gap-1"
                      >
                        <span>✨</span> 帮你起个头
                      </button>
                    </div>
                  </div>
                </section>
              </div>
            </div>
          </div>
        )}

      {/* 小麦提示：停笔 5 秒后才出现（只在普通日记/感恩），不在写的时候打断 */}
      {idleHint && PROMPT_TEMPLATES.has(templateId || "diary") && !aiHintDismissed && !aiBubbleOpen && !keyboardOffset && (
        <div className="fixed bottom20-safe left-3 right-3 z-30 flex justify-center animate-[fade-in_0.3s]">
          <div className="max-w-md w-full bg-paper-card border border-paper-line rounded-2xl shadow-lg pl-1.5 pr-3 py-1.5 flex items-center gap-2 text-sm">
            <Xiaomai mood="thinking" size={30} />
            <span className="flex-1 min-w-0 truncate text-paper-ink2">停下来了？我可以帮你接着写、起个标题</span>
            <button
              onClick={() => setAiBubbleOpen(true)}
              className="shrink-0 px-3 py-1 bg-paper-accent text-white rounded-full text-xs font-medium"
            >试试</button>
            <button
              onClick={() => setAiHintDismissed(true)}
              className="shrink-0 text-paper-ink3 hover:text-paper-ink text-sm"
              aria-label="关闭小麦提示"
            >×</button>
          </div>
        </div>
      )}

      {/* 🧠 写的时候提到认识的人 / 知识库里的东西 → 小麦想起了这些（本地匹配，不调 AI） */}
      {!aiBubbleOpen && !keyboardOffset && !(idleHint && PROMPT_TEMPLATES.has(templateId || "diary") && !aiHintDismissed) && (
        <MentionHints blocks={blocks} title={title} bottom={isPc ? 84 : 76} />
      )}

      {/* 小麦 AI 辅助 — 面板浮在工具栏上方 */}
      <MiniAiBubble
        open={aiBubbleOpen}
        onOpenChange={setAiBubbleOpen}
        diaryBlocks={blocks}
        moodId={moodId}
        onAppendBlock={handleAppendAiContent}
      />
      </div>
    );
  }

// 记账流水条目组件 — 支持切换方向 / 选分类 / 填金额 / 写备注
function FinanceItemRow({
  block,
  onChange,
  onRemove,
}: {
  block: DiaryBlock;
  onChange: (patch: Partial<DiaryBlock>) => void;
  onRemove: () => void;
}) {
  const dir = block.direction ?? "expense";
  const catList = categoriesByDir(dir);

  const dirText = dir === "income" ? "收入" : "支出";
  const amountColor = dir === "income" ? "text-emerald-600" : "text-red-600";

  return (
    <div className={`group flex items-center gap-2 py-1.5 border-b border-paper-line/40 last:border-b-0 rounded-lg hover:bg-paper-surface/50 px-1 transition`}>
      {/* 方向切换（支出/收入） */}
      <button
        onClick={() => onChange({ direction: dir === "income" ? "expense" : "income" } as Partial<DiaryBlock>)}
        className={`shrink-0 w-12 h-7 rounded-full text-xs font-semibold flex items-center justify-center transition ${
          dir === "income"
            ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200"
            : "bg-red-100 text-red-700 hover:bg-red-200"
        }`}
        title={`切换为${dir === "income" ? "支出" : "收入"}`}
      >
        {dirText}
      </button>

      {/* 分类下拉 */}
      <select
        value={block.category ?? ""}
        onChange={(e) => onChange({ category: e.target.value } as Partial<DiaryBlock>)}
        className="shrink-0 bg-paper-surface border border-paper-line rounded-lg px-2 py-1 text-sm outline-none focus:border-paper-accent cursor-pointer"
      >
        {catList.map((c) => (
          <option key={c.key} value={c.key}>
            {c.icon} {c.name}
          </option>
        ))}
      </select>

      {/* 金额 */}
      <div className="flex items-center gap-1 shrink-0">
        <span className={`text-lg font-bold ${amountColor}`}>{dir === "income" ? "+" : "−"}</span>
        <span className={`text-sm font-medium ${amountColor}`}>¥</span>
        <input
          type="number"
          inputMode="decimal"
          value={block.value ?? ""}
          onChange={(e) => {
            const raw = e.target.value;
            // 🔑 空字符串 → undefined（不预填 0），有值才转 Number
            onChange({ value: raw === "" ? undefined : Number(raw) } as Partial<DiaryBlock>);
          }}
          placeholder="0"
          className="w-16 bg-transparent outline-none text-lg font-bold text-paper-ink text-right min-w-0"
        />
      </div>

      {/* 备注（可选） */}
      <input
        type="text"
        value={block.content}
        onChange={(e) => onChange({ content: e.target.value })}
        placeholder="备注..."
        className="flex-1 bg-transparent outline-none text-xs text-paper-ink2 placeholder:text-paper-ink3 min-w-0"
      />

      {/* 删除按钮 */}
      <button
        onClick={onRemove}
        className="opacity-0 group-hover:opacity-100 text-paper-ink3 hover:text-red-500 text-sm transition shrink-0"
        title="删除"
      >×</button>
    </div>
  );
}

// 录音按钮组件 — 支持点击切换 + 长按停止
function RecordingButton({
  recording,
  disabled,
  onToggle,
}: {
  recording: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const pressTimerRef = useRef<number | null>(null);
  const longPressedRef = useRef(false);

  const handleDown = () => {
    if (disabled) return;
    longPressedRef.current = false;
    // 300ms 后判定为"长按"→ 自动开始录音
    pressTimerRef.current = window.setTimeout(() => {
      longPressedRef.current = true;
      if (!recording) onToggle(); // 长按 = 开始录
    }, 300);
  };

  const handleUp = () => {
    if (pressTimerRef.current) {
      window.clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
    if (longPressedRef.current) {
      // 长按模式：松开 = 停止录音
      if (recording) onToggle();
      longPressedRef.current = false;
      return;
    }
    // 点击模式：<300ms 点一下 = 切换（开/关）
    onToggle();
  };

  return (
    <button
      onMouseDown={handleDown}
      onMouseUp={handleUp}
      onMouseLeave={() => {
        if (pressTimerRef.current) window.clearTimeout(pressTimerRef.current);
        if (recording && longPressedRef.current) onToggle();
      }}
      onTouchStart={(e) => { e.preventDefault(); handleDown(); }}
      onTouchEnd={(e) => { e.preventDefault(); handleUp(); }}
      onTouchCancel={() => {
        if (pressTimerRef.current) window.clearTimeout(pressTimerRef.current);
        if (recording && longPressedRef.current) onToggle();
        longPressedRef.current = false;
      }}
      disabled={disabled}
      title={recording ? "停止录音" : "点按录音"}
      className={`flex items-center justify-center gap-1 h-10 px-3 rounded-xl border text-sm transition active:scale-95 select-none ${
        recording ? "bg-red-500 text-white border-red-500 animate-pulse" :
        disabled ? "bg-paper-surface border-paper-line text-paper-ink/40 cursor-not-allowed" :
        "bg-paper-surface border-paper-line text-paper-ink hover:bg-paper-line/50"
      }`}
    >
      <Mic size={18} /> {recording ? "停止" : "说话"}
    </button>
  );
}



// === 附近 POI 卡片组件（EditorPage 专用） ===
const POI_ICON: Record<string, string> = {
  attraction: '🏯',
  food: '🍜',
  cafe: '☕',
  hotel: '🏨',
};

const POI_CATEGORY_COLOR: Record<string, string> = {
  attraction: 'bg-emerald-100 text-emerald-700 border-emerald-200',
  food: 'bg-rose-100 text-rose-700 border-rose-200',
  cafe: 'bg-paper-surface text-amber-700 border-amber-200',
  hotel: 'bg-sky-100 text-sky-700 border-sky-200',
};

function NearbyPoiCard({ poi, onAdd }: { poi: Poi; onAdd: () => void }) {
  return (
    <div className="shrink-0 w-44 snap-start bg-paper-card rounded-lg border border-paper-line p-2.5 hover:shadow-md transition">
      <div className="flex items-start justify-between gap-1 mb-1">
        <div className="text-base leading-none">{POI_ICON[poi.category] ?? '📍'}</div>
        <span className={`text-[10px] px-1.5 py-0.5 rounded border ${POI_CATEGORY_COLOR[poi.category] ?? 'bg-paper-surface text-paper-ink2 border-paper-line'}`}>
          {poi.categoryLabel}
        </span>
      </div>
      <div className="text-xs font-medium text-paper-ink truncate leading-tight">{poi.name}</div>
      {poi.address && (
        <div className="text-[10px] text-paper-ink3 truncate mt-0.5">{poi.address}</div>
      )}
      {poi.tags && poi.tags.length > 0 && (
        <div className="flex flex-wrap gap-0.5 mt-1">
          {poi.tags.slice(0, 2).map((t) => (
            <span key={t} className="text-[9px] px-1 bg-paper-surface text-paper-ink2 rounded">{t}</span>
          ))}
        </div>
      )}
      <button
        onClick={onAdd}
        className="mt-2 w-full inline-flex items-center justify-center gap-1 py-1 rounded-md text-[11px] bg-paper-surface text-amber-800 hover:bg-amber-200 active:scale-95 transition"
      >
        <Plus size={10} /> 加入日记
      </button>
    </div>
  );
}