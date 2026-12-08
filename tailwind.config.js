/** @type {import('tailwindcss').Config} */

// 主题色是 CSS 变量，透明度要靠 color-mix 算：<alpha-value> 由 Tailwind 替换（/70 → 0.7，不写 → 1）
// 只在 tailwind.config 里用；不要在 index.css 里 @apply bg-paper-xxx/50（之前这么改导致过 index.css 500 白屏）
function withAlpha(name, fallback) {
  return `color-mix(in srgb, var(${name}, ${fallback}) calc(<alpha-value> * 100%), transparent)`;
}

export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  // 触屏设备没有 hover：手机上点一下之后 hover 样式会一直"粘"在元素上，
  // 看起来像被选中。开启后所有 hover: 工具类自动包进 @media (hover: hover)，
  // 只在有鼠标的设备生效（纯 CSS 行为变化，不改任何交互逻辑）。
  future: {
    hoverOnlyWhenSupported: true,
  },
  theme: {
    extend: {
      colors: {
        // ⚠️ 颜色来自 CSS 变量（换主题用），Tailwind 没法自己算透明度：
        //    原来写成 "var(--paper-line)" 时，bg-paper-line/50、border-paper-line/70 这类带 /数字 的写法
        //    根本不会生成 CSS（全项目约 350 处，静默失效：边框没了、吸顶栏背景是透明的……）。
        //    改成 color-mix + <alpha-value>：Tailwind 会把 /70 换成 0.7、不带 /数字 时换成 1，两种写法都生效。
        //    color-mix 需要 Chrome/安卓 WebView 111+、Safari 16.2+（index.css 里 .card 早就在用了）。
        paper: {
          bg: withAlpha("--paper-bg", "#faf6ef"),
          surface: withAlpha("--paper-surface", "#fdfaf3"),
          card: withAlpha("--paper-card", "#ffffff"),
          line: withAlpha("--paper-line", "#e8e0cc"),
          redline: "#e57373",
          ink: withAlpha("--paper-ink", "#2d1f14"),
          ink2: withAlpha("--paper-ink2", "#7a6a54"),
          ink3: withAlpha("--paper-ink3", "#b0a28a"),
          accent: withAlpha("--paper-accent", "#8b6f47"),
          accent2: withAlpha("--paper-accent2", "#a68656"),
        },
        mood: {
          happy: "#ffd93d",
          calm: "#7bc47f",
          anxious: "#f0a04b",
          sad: "#6c8ebf",
          angry: "#d7263d",
        },
      },
        fontFamily: {
    hand: ['"Ma Shan Zheng"', '"Kalam"', '"KaiTi"', '"STKaiti"', '"楷体"', "system-ui", "sans-serif"],
    sans: ['"PingFang SC"', '"Microsoft YaHei"', '"Helvetica Neue"', 'system-ui', 'sans-serif'],
    kalam: ['"Kalam"', '"Ma Shan Zheng"', '"KaiTi"', '"STKaiti"', '"楷体"', "system-ui", "sans-serif"],
  
        },
        boxShadow: {
        card: "var(--shadow-card, 0 2px 12px -2px rgba(45,31,20,0.08))",
        cardHover: "var(--shadow-card-hover, 0 8px 24px -4px rgba(45,31,20,0.12))",
        soft: "var(--shadow-soft, 0 1px 3px rgba(45,31,20,0.06))",
        inset: "inset 0 1px 2px rgba(45,31,20,0.06)",
      },
      borderRadius: {
        card: "14px",
        chip: "999px",
      },
      keyframes: {
        "fade-up": {
          "0%": { opacity: "0", transform: "translateY(12px)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
        "fade-in": {
          "0%": { opacity: "0" },
          "100%": { opacity: "1" },
        },
        "scale-in": {
          "0%": { opacity: "0", transform: "scale(0.92)" },
          "100%": { opacity: "1", transform: "scale(1)" },
        },
        shimmer: {
          "0%": { backgroundPosition: "-200% 0" },
          "100%": { backgroundPosition: "200% 0" },
        },
        "slide-up": {
          "0%": { opacity: "0", transform: "translateY(100%)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
      },
      animation: {
        "fade-up": "fade-up 0.18s ease-out both",
        "fade-in": "fade-in 0.25s ease-out both",
        "scale-in": "scale-in 0.25s cubic-bezier(0.2,0.8,0.2,1) both",
        "slide-up": "slide-up 0.3s cubic-bezier(0.2,0.8,0.2,1) both",
      },
    },
  },
  plugins: [],
};
