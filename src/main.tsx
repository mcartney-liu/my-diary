import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { AuthProvider } from "./AuthContext";
import { installKeyboardSafeFocus } from "./keyboardSafeFocus";
import "./index.css";
import { applyLayout } from "./layoutMode";

// 🖥️ 电脑版 / 手机版布局：启动时先定好，避免首屏跳一下
applyLayout();

// 🖋️ 启动时立即恢复用户选择的字体（避免首屏闪烁）
// ⚠️ 必须同时设 html 和 body — Tailwind preflight 会给 html 注入 PingFang SC 覆盖手写字体
// UI 优化：默认从「全手写」改成「日记手写」(mix)。老设备上存的 hand 多半是当年的默认值，迁一次；
// 之后用户在「我的 → 字体」里再选全手写就按用户的（标记 mydiary.font.migrated=v1，和 ProfilePage 共用）
let savedFont = localStorage.getItem("mydiary_font");
if (savedFont === "hand" && localStorage.getItem("mydiary.font.migrated") !== "v1") {
  savedFont = "mix";
  try { localStorage.setItem("mydiary_font", "mix"); } catch { /* ignore */ }
}
if (savedFont && ["mix", "hand", "pen", "sans"].includes(savedFont)) {
  document.documentElement.setAttribute("data-font", savedFont);
  document.body.setAttribute("data-font", savedFont);
}

// 🍎 iOS Safari 字体重绘 hack
// iOS WebKit: font-display: swap + 5.6MB 大字体 = 下载完不自动重绘
// 等所有 @font-face 加载完后，加 .fonts-loaded 触发 -webkit-text-stroke 强制重排
if ((document as any).fonts?.ready) {
  (document as any).fonts.ready.then(() => {
    document.documentElement.classList.add("fonts-loaded");
  });
} else {
  // 老浏览器 fallback：3 秒后强制重绘
  setTimeout(() => document.documentElement.classList.add("fonts-loaded"), 3000);
}

// ⌨️ 键盘遮挡兜底：输入框被软键盘盖住时，自动滚到可视区中间
installKeyboardSafeFocus();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <BrowserRouter>
    <AuthProvider>
      <App />
    </AuthProvider>
  </BrowserRouter>
);
