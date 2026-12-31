import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

/**
 * The application's theme vocabulary (W6 single token set): `light`,
 * `dark`, or `system`. The vendor-named `zai-light` / `zai-dark` themes the
 * codebase shipped through 2026 were folded into these two themes — their
 * token values ARE the light/dark token values now (styles.css @theme and
 * .dark), so the fold changed no rendered colour; it retired the second
 * theme stratum and its class toggles.
 *
 * Stored preferences written by older builds (`zai-light` / `zai-dark`)
 * migrate to `light` / `dark` on read (see normalizeThemePreference); the
 * legacy names survive only at external boundaries that speak them — the
 * Rewards web app URL and the embedded coding-plan webview — which map the
 * resolved theme at the boundary (DESIGN.md, "Theme Modes").
 */
export type Theme = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

const STORAGE_KEY = "kanbanos-theme";
const BROWSER_THEME_SURFACE_ATTRIBUTE = "data-kanbanos-browser-theme-surface";
const SYSTEM_DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

function getSystemTheme(): ResolvedTheme {
  return window.matchMedia(SYSTEM_DARK_MEDIA_QUERY).matches ? "dark" : "light";
}

function noopUnsubscribe() {}

export function resolveTheme(theme: Theme): ResolvedTheme {
  if (theme === "system") {
    return getSystemTheme();
  }

  return theme === "dark" ? "dark" : "light";
}

function readAppliedTheme(): ResolvedTheme {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

/**
 * 把主题偏好解析成当前生效的明暗，并在 `system` 下跟随系统外观变化。
 *
 * 问题：`theme === "system"` 时 store 里的值不随系统外观变化，渲染期调用
 * `resolveTheme` 只读一次 matchMedia；被 memo 的组件（如消息 markdown）props 不变就不会
 * 重渲染，已显示内容会停在旧配色。
 * 修法：用 useSyncExternalStore 订阅外部状态，系统切换时直接触发订阅组件重渲染。
 * 数据源取根节点上已应用的 `dark` class，不直接订阅 matchMedia：store 和本 hook 各自监听
 * matchMedia 时两边回调先后不定，组件先重渲染会读到还没切换的 CSS 变量（Mermaid 配色就是这样
 * 停在浅色文字的）。applyTheme 是 `dark` class 的唯一写入方，等它写完再通知组件，顺序就确定了。
 * 非 system 时不订阅，直接返回解析结果（手动换肤时 applyTheme 先于 store 更新执行）。
 */
export function useResolvedTheme(theme: Theme): ResolvedTheme {
  const followsSystem = theme === "system";
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (
        !followsSystem ||
        typeof document === "undefined" ||
        typeof MutationObserver === "undefined"
      ) {
        return noopUnsubscribe;
      }
      const observer = new MutationObserver(onChange);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
      return () => observer.disconnect();
    },
    [followsSystem],
  );
  const getSnapshot = useCallback(
    (): ResolvedTheme => (followsSystem ? readAppliedTheme() : resolveTheme(theme)),
    [followsSystem, theme],
  );
  // 服务端没有 document，system 无法解析时按浅色渲染，客户端水合后再按真实外观更新。
  const getServerSnapshot = useCallback(
    (): ResolvedTheme => (followsSystem ? "light" : resolveTheme(theme)),
    [followsSystem, theme],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * 把任何历史主题值收敛到现行词汇：旧版本的 `zai-light` / `zai-dark`
 * 分别迁移为 `light` / `dark`（两者的 token 已并入现行主题，迁移不改变渲染结果）。
 */
export function normalizeThemePreference(theme: Theme | string): Theme {
  if (theme === "zai-dark" || theme === "dark") return "dark";
  if (theme === "zai-light" || theme === "light") return "light";
  return "system";
}

function setThemeMetaContent(name: "theme-color" | "color-scheme", content: string) {
  let meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = name;
    document.head.append(meta);
  }
  meta.content = content;
}

function syncBrowserThemeSurface(resolved: ResolvedTheme) {
  const root = document.documentElement;
  if (
    typeof root.hasAttribute !== "function" ||
    !root.hasAttribute(BROWSER_THEME_SURFACE_ATTRIBUTE)
  ) {
    return;
  }

  // Electron 为 vibrancy 保持透明根背景，但普通浏览器需要从文档根和标准 meta
  // 获得页面主题。只切换 React 的 dark class 会让浏览器工具栏、原生控件和 overscroll 留在旧主题。
  root.setAttribute(BROWSER_THEME_SURFACE_ATTRIBUTE, resolved);
  root.style.colorScheme = resolved;
  setThemeMetaContent("color-scheme", resolved);

  const background = getComputedStyle(root).getPropertyValue("--color-background").trim();
  if (background) {
    setThemeMetaContent("theme-color", background);
  }
}

export function applyTheme(theme: Theme) {
  const resolved = resolveTheme(theme);
  document.documentElement.classList.toggle("dark", resolved === "dark");
  syncBrowserThemeSurface(resolved);
}

function isTheme(value: string | null): value is Theme {
  return value === "light" || value === "dark" || value === "system";
}

function isLegacyTheme(value: string | null): boolean {
  return value === "zai-light" || value === "zai-dark";
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(() => {
    const saved = localStorage.getItem(STORAGE_KEY);
    // 默认主题统一收敛到 dark，避免旧 hook 兜底值和 Zustand store 默认值分叉。
    if (isTheme(saved)) return saved;
    // 旧版本写入的 zai-* 偏好一次性迁移到现行词汇。
    if (isLegacyTheme(saved)) return normalizeThemePreference(saved as string);
    return "dark";
  });

  const setTheme = useCallback((t: Theme) => {
    localStorage.setItem(STORAGE_KEY, t);
    setThemeState(t);
    applyTheme(t);
  }, []);

  // 初始化 + system 模式下监听系统偏好变化
  useEffect(() => {
    applyTheme(theme);

    if (theme !== "system") return;

    const mq = window.matchMedia(SYSTEM_DARK_MEDIA_QUERY);
    const handler = () => applyTheme("system");
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, [theme]);

  return { theme, setTheme } as const;
}
