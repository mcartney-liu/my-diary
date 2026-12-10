import { useEffect, useState } from "react";

// 界面布局：auto = 屏幕够宽（≥1024px）用电脑版，否则手机版；pc / mobile = 用户手动指定
// 存在本机（不同设备各自记），html[data-layout] 给 CSS 用
export type LayoutSetting = "auto" | "pc" | "mobile";
const KEY = "mydiary.layout";
const EVT = "mydiary:layout";
const PC_MIN_WIDTH = 1024;

export function getLayoutSetting(): LayoutSetting {
  try {
    const v = localStorage.getItem(KEY);
    return v === "pc" || v === "mobile" ? v : "auto";
  } catch { return "auto"; }
}

function resolve(setting: LayoutSetting): "pc" | "mobile" {
  if (setting !== "auto") return setting;
  return typeof window !== "undefined" && window.innerWidth >= PC_MIN_WIDTH ? "pc" : "mobile";
}

export function applyLayout() {
  const mode = resolve(getLayoutSetting());
  document.documentElement.setAttribute("data-layout", mode);
  return mode;
}

export function setLayoutSetting(v: LayoutSetting) {
  try {
    if (v === "auto") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, v);
  } catch { /* ignore */ }
  applyLayout();
  window.dispatchEvent(new Event(EVT));
}

export const LAYOUT_LABEL: Record<LayoutSetting, string> = { auto: "自动", pc: "电脑版", mobile: "手机版" };

/** 当前是不是电脑版布局（窗口缩放、手动切换都会实时更新） */
export function useIsPc(): boolean {
  const [pc, setPc] = useState(() => resolve(getLayoutSetting()) === "pc");
  useEffect(() => {
    const update = () => setPc(applyLayout() === "pc");
    window.addEventListener("resize", update);
    window.addEventListener(EVT, update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener(EVT, update);
    };
  }, []);
  return pc;
}

export function useLayoutSetting(): [LayoutSetting, (v: LayoutSetting) => void] {
  const [s, setS] = useState<LayoutSetting>(getLayoutSetting);
  useEffect(() => {
    const h = () => setS(getLayoutSetting());
    window.addEventListener(EVT, h);
    return () => window.removeEventListener(EVT, h);
  }, []);
  return [s, (v) => { setLayoutSetting(v); setS(v); }];
}
