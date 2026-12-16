import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import appIcon from "./assets/images/icon.png";
import SiteNav from "./SiteNav";
import bmcButton from "./assets/images/bmc-button.png";
import emberWindowsLight from "./assets/images/ember-windows-light.jpg";
import emberWindowsDark from "./assets/images/ember-windows-dark.jpg";
import emberMacLight from "./assets/images/ember-mac-light.jpg";
import emberMacDark from "./assets/images/ember-mac-dark.jpg";
import emberImagePane from "./assets/images/ember-image-pane.jpeg";
import discordNotification from "./assets/images/discord-notification.png";
import emberRiberLayout1 from "./assets/images/ember-riber-layout-1.jpg";
import emberRiberLayout2 from "./assets/images/ember-riber-layout-2.jpeg";
import emberWindowsImagePane from "./assets/images/ember-windows-image-pane.jpeg";
import emberGlassOffLight from "./assets/images/ember-windows-glass-off-light.jpg";
import emberGlassOffDark from "./assets/images/ember-windows-glass-off-dark.jpg";
import emberGlassOnLight from "./assets/images/ember-windows-glass-on-light.jpg";
import emberGlassOnDark from "./assets/images/ember-windows-glass-on-dark.jpg";
import aiSettings from "./assets/images/ai-settings.png";
import aiSummarize from "./assets/images/ai-summarize.png";
import aiChat from "./assets/images/ai-chat.png";
import aiStatus from "./assets/images/ai-status.png";
import aiResponseAssist from "./assets/images/ai-response-assist.jpg";
import aiTranslate from "./assets/images/ai-translate.png";
import searchAllBoards from "./assets/images/search-all-boards.png";
import mobileAnchorCards from "./assets/images/mobile/popup.jpg";
import badgeAppStore from "./assets/images/mobile/appstore.png";
import badgeGooglePlay from "./assets/images/mobile/googleplay.png";

const APP_STORE_URL = "https://apps.apple.com/jp/app/id6831091040";
const GOOGLE_PLAY_URL = "https://play.google.com/store/apps/details?id=net.votepurchase.ember";

const REPO_RELEASES_URL = "https://github.com/kiyohken2000/5ch-browser-template/releases";
const GITHUB_URL = "https://github.com/kiyohken2000/5ch-browser-template";
const ISSUES_URL = "https://github.com/kiyohken2000/5ch-browser-template/issues";
const X_URL = "https://x.com/votepurchase";
const BMC_URL = "https://buymeacoffee.com/votepurchase";
const BLOG_URL = "https://capsaicin.site";

type PlatformAsset = {
  sha256: string;
  size: number;
  filename: string;
};

type LatestJson = {
  version: string;
  released_at: string;
  download_page_url: string;
  platforms: {
    "windows-x64"?: PlatformAsset;
    "macos-arm64"?: PlatformAsset;
    "linux-x64"?: PlatformAsset;
    "linux-aarch64"?: PlatformAsset;
  };
};

type ZoomImage = {
  src: string;
  alt: string;
};

type PlatformKey = "windows" | "mac";
type ThemeKey = "light" | "dark";
type GlassKey = "on" | "off";
type AiTabKey = "settings" | "summarize" | "chat" | "assist" | "translate" | "status";

type Shot = {
  src: string;
  width: number;
  height: number;
};

const aiShowcase: Record<AiTabKey, Shot & { alt: string; caption: string }> = {
  settings: { src: aiSettings, width: 1422, height: 932, alt: "AI 設定 - モデル選択と推論バックエンド", caption: "モデルをワンクリックでダウンロードして有効化。GPU / CPU の切替も可能。" },
  summarize: { src: aiSummarize, width: 1422, height: 932, alt: "AI スレッド要約", caption: "長いスレッドを開いたまま、サイドパネルで要約。読みどころが一目で分かる。" },
  chat: { src: aiChat, width: 1422, height: 932, alt: "AI チャット", caption: "現在開いているスレッドの内容を前提にチャット。気になる流れを掘り下げる。" },
  assist: { src: aiResponseAssist, width: 1628, height: 932, alt: "AI レスバトル支援 - 投稿前チェック", caption: "投稿予定のレスをスレ文脈込みで AI がチェック。誤字・揚げ足・平易の3観点で指摘。" },
  translate: { src: aiTranslate, width: 1422, height: 929, alt: "AI 翻訳 - 外国語レスを日本語で読む", caption: "翻訳特化モデル Hy-MT2 で外国語レスを日本語に。書き込みも英・中・韓へ翻訳可能。" },
  status: { src: aiStatus, width: 1422, height: 932, alt: "AI ステータス", caption: "ロード中のモデル、推論バックエンド、検出 GPU/CPU デバイスを一目で確認。" },
};

const THEME_STORAGE_KEY = "ember.landing.theme";

function readInitialColorScheme(): ThemeKey {
  if (typeof document === "undefined") return "dark";
  const current = document.documentElement.dataset.theme;
  if (current === "light" || current === "dark") return current;
  if (typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: light)").matches) {
    return "light";
  }
  return "dark";
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  const kb = size / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

function buildAssetUrl(downloadPageUrl: string, filename: string): string {
  const marker = "/releases/tag/";
  const i = downloadPageUrl.indexOf(marker);
  if (i < 0) return downloadPageUrl;
  const base = downloadPageUrl.slice(0, i);
  const tag = downloadPageUrl.slice(i + marker.length);
  if (!tag) return downloadPageUrl;
  return `${base}/releases/download/${tag}/${filename}`;
}

const themeShowcase: Record<PlatformKey, Record<ThemeKey, Shot>> = {
  windows: {
    light: { src: emberWindowsLight, width: 1468, height: 932 },
    dark: { src: emberWindowsDark, width: 1468, height: 932 },
  },
  mac: {
    light: { src: emberMacLight, width: 1402, height: 902 },
    dark: { src: emberMacDark, width: 1401, height: 902 },
  },
};

const glassShowcase: Record<GlassKey, Record<ThemeKey, Shot>> = {
  on: {
    light: { src: emberGlassOnLight, width: 1415, height: 932 },
    dark: { src: emberGlassOnDark, width: 1415, height: 932 },
  },
  off: {
    light: { src: emberGlassOffLight, width: 1415, height: 932 },
    dark: { src: emberGlassOffDark, width: 1415, height: 932 },
  },
};

export default function App() {
  const [meta, setMeta] = useState<LatestJson | null>(null);
  const [metaStatus, setMetaStatus] = useState("loading...");
  const [zoomedImage, setZoomedImage] = useState<ZoomImage | null>(null);
  const [platform, setPlatform] = useState<PlatformKey>("windows");
  const [theme, setTheme] = useState<ThemeKey>("light");
  const [glass, setGlass] = useState<GlassKey>("on");
  const [glassTheme, setGlassTheme] = useState<ThemeKey>("light");
  const [aiTab, setAiTab] = useState<AiTabKey>("settings");
  const [colorScheme, setColorScheme] = useState<ThemeKey>(() => readInitialColorScheme());
  const [stats, setStats] = useState<Record<string, number> | null>(null);
  const [statsStatus, setStatsStatus] = useState<"loading" | "ok" | "error">("loading");
  const [showDailyStats, setShowDailyStats] = useState(false);
  const windowsAsset = meta?.platforms["windows-x64"] ?? null;
  const macAsset = meta?.platforms["macos-arm64"] ?? null;
  const primaryDownloadUrl = meta?.download_page_url || REPO_RELEASES_URL;

  useEffect(() => {
    void (async () => {
      try {
        const r = await fetch("/latest.json", { cache: "no-store" });
        if (!r.ok) throw new Error(`status=${r.status}`);
        const data = (await r.json()) as LatestJson;
        setMeta(data);
        setMetaStatus("ok");
      } catch (e) {
        setMetaStatus(`failed: ${String(e)}`);
      }
    })();
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const r = await fetch("/stats");
        if (!r.ok) throw new Error(`status=${r.status}`);
        const data = (await r.json()) as Record<string, number>;
        setStats(data);
        setStatsStatus("ok");
      } catch (e) {
        console.warn("stats fetch failed", e);
        setStatsStatus("error");
      }
    })();
  }, []);

  const statsRows = useMemo(() => {
    if (!stats) return [] as Array<{ date: string; count: number }>;
    const days: Array<{ date: string; count: number }> = [];
    for (const [key, val] of Object.entries(stats)) {
      const m = key.match(/^latest:app:(\d{4}-\d{2}-\d{2})$/);
      if (!m) continue;
      days.push({ date: m[1], count: val });
    }
    return days
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .slice(0, 5);
  }, [stats]);

  // 表に出しているのは直近 5 日だけなので、合計もその 5 日分に揃える。
  // 全期間の累計 (stats["latest:app:total"]) を出すと、表の各行と桁が
  // 合わず「件数がおかしい」と見えてしまうため使わない。
  const statsRecentTotal = useMemo(() => {
    if (!stats) return null;
    return statsRows.reduce((sum, row) => sum + row.count, 0);
  }, [stats, statsRows]);

  const statsMax = useMemo(
    () => statsRows.reduce((max, row) => Math.max(max, row.count), 0),
    [statsRows],
  );

  const emberParticles = useMemo(
    () =>
      Array.from({ length: 54 }, (_, i) => ({
        id: i,
        left: Math.random() * 100,
        size: 3 + Math.random() * 5,
        delay: Math.random() * 12,
        duration: 7 + Math.random() * 8,
        drift: (Math.random() - 0.5) * 140,
        maxOpacity: 0.55 + Math.random() * 0.45,
      })),
    [],
  );

  useEffect(() => {
    document.documentElement.dataset.theme = colorScheme;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, colorScheme);
    } catch (e) {
      console.warn("theme persist failed", e);
    }
  }, [colorScheme]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const targets = document.querySelectorAll<HTMLElement>(".reveal");
    if (reduced) {
      targets.forEach((el) => el.classList.add("is-visible"));
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -40px 0px" },
    );
    targets.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const nodes = Array.from(document.querySelectorAll<HTMLElement>(".shot-button.tilt"));
    const cleanups: Array<() => void> = [];
    nodes.forEach((node) => {
      const max = Number(node.dataset.tilt) || 7;
      const onMove = (event: MouseEvent) => {
        const rect = node.getBoundingClientRect();
        const px = (event.clientX - rect.left) / rect.width - 0.5;
        const py = (event.clientY - rect.top) / rect.height - 0.5;
        node.style.setProperty("--tilt-x", `${(-py * max).toFixed(2)}deg`);
        node.style.setProperty("--tilt-y", `${(px * max).toFixed(2)}deg`);
        node.classList.add("is-tilting");
      };
      const onLeave = () => {
        node.style.setProperty("--tilt-x", "0deg");
        node.style.setProperty("--tilt-y", "0deg");
        node.classList.remove("is-tilting");
      };
      node.addEventListener("mousemove", onMove);
      node.addEventListener("mouseleave", onLeave);
      cleanups.push(() => {
        node.removeEventListener("mousemove", onMove);
        node.removeEventListener("mouseleave", onLeave);
      });
    });
    return () => cleanups.forEach((fn) => fn());
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!window.matchMedia("(hover: hover)").matches) return;
    const nodes = Array.from(document.querySelectorAll<HTMLElement>(".card"));
    const cleanups: Array<() => void> = [];
    nodes.forEach((node) => {
      const onMove = (event: MouseEvent) => {
        const rect = node.getBoundingClientRect();
        node.style.setProperty("--spot-x", `${event.clientX - rect.left}px`);
        node.style.setProperty("--spot-y", `${event.clientY - rect.top}px`);
      };
      node.addEventListener("mousemove", onMove);
      cleanups.push(() => node.removeEventListener("mousemove", onMove));
    });
    return () => cleanups.forEach((fn) => fn());
  }, []);

  useEffect(() => {
    if (!zoomedImage) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setZoomedImage(null);
    };
    document.body.classList.add("zoom-open");
    window.addEventListener("keydown", onKeyDown);
    zoomCloseRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.classList.remove("zoom-open");
      previousFocus?.focus();
    };
  }, [zoomedImage]);

  const zoomCloseRef = useRef<HTMLButtonElement | null>(null);

  const openZoom = (src: string, alt: string) => {
    setZoomedImage({ src, alt });
  };

  const showcaseShot = themeShowcase[platform][theme];
  const showcaseAlt = `Ember ${platform === "windows" ? "Windows" : "macOS"} (${theme === "light" ? "Light" : "Dark"})`;
  const glassShot = glassShowcase[glass][glassTheme];
  const glassAlt = `Ember ガラス効果 ${glass === "on" ? "オン" : "オフ"} (${glassTheme === "light" ? "Light" : "Dark"})`;

  return (
    <>
      <div className="bg-aurora" aria-hidden="true" />
      <div className="bg-texture" aria-hidden="true" />

      <SiteNav
        brandHref="#top"
        links={[
          { href: "#features", label: "機能" },
          { href: "#install", label: "インストール" },
          { href: "#sync", label: "データ共有" },
          { href: "/ai-ng.html", label: "曖昧NG" },
          { href: "/mobile.html", label: "モバイル版" },
          { href: "#download", label: "ダウンロード" },
          { href: GITHUB_URL, label: "GitHub", external: true },
        ]}
        themeButton={
          <button
            type="button"
            className="theme-toggle"
            onClick={() => setColorScheme(colorScheme === "light" ? "dark" : "light")}
            aria-label={colorScheme === "light" ? "ダークモードに切り替え" : "ライトモードに切り替え"}
            title={colorScheme === "light" ? "ダークモードに切り替え" : "ライトモードに切り替え"}
          >
            {colorScheme === "light" ? <MoonIcon /> : <SunIcon />}
          </button>
        }
      />

      <main className="page" id="top">
        <section className="hero">
          <div className="ember-field" aria-hidden="true">
            {emberParticles.map((p) => (
              <span
                key={p.id}
                className="ember-particle"
                style={{
                  left: `${p.left}%`,
                  width: `${p.size}px`,
                  height: `${p.size}px`,
                  animationDelay: `${p.delay}s`,
                  animationDuration: `${p.duration}s`,
                  "--drift": `${p.drift}px`,
                  "--max-opacity": p.maxOpacity,
                } as CSSProperties}
              />
            ))}
          </div>
          <div className="hero-inner">
            <div className="hero-copy">
              {/* デスクトップとモバイルで分ける。バージョン番号はデスクトップ版のものなので、
                  同じ pill に iOS / Android を並べるとモバイル版も同じ番号に見えてしまう。 */}
              <div className="hero-pills">
                <p className="pill">
                  <span className="pill-dot" />
                  v{meta?.version || "—"} · Windows / macOS / Linux
                </p>
                <a className="pill pill-link" href="/mobile.html">iOS / Android</a>
              </div>
              <h1>
                5chを、<br />
                <span className="gradient-text">現代の体験</span>で。
              </h1>
              <p className="lead">
                Live5chの快適さを、今の技術スタックで作り直した専ブラ。
                一覧性、速さ、視認性 ― Emberは5ch閲覧の当たり前を取り戻します。
              </p>
              <div className="actions">
                <a className="btn primary" href={primaryDownloadUrl} target="_blank" rel="noreferrer">
                  <DownloadIcon /> ダウンロード
                </a>
                <a className="btn ghost" href={GITHUB_URL} target="_blank" rel="noreferrer">
                  <GithubIcon /> GitHub
                </a>
              </div>
              <p className="hero-sub">
                無料 · オープンソース · 広告なし
              </p>
              <a className="bmc-link hero-bmc" href={BMC_URL} target="_blank" rel="noreferrer" aria-label="Buy Me a Coffee">
                <img src={bmcButton} alt="Buy Me a Coffee" width={1024} height={287} decoding="async" />
              </a>
            </div>

            <div className="hero-visual">
              <div className="shot-frame floating">
                <button
                  type="button"
                  className="shot-button tilt"
                  data-tilt="6"
                  onClick={() => openZoom(emberWindowsLight, "Ember メイン画面")}
                  aria-label="スクリーンショットを拡大"
                >
                  <img src={emberWindowsLight} alt="Ember メイン画面" width={1468} height={932} {...{ fetchpriority: "high" }} />
                </button>
              </div>
              <button
                type="button"
                className="shot-mini shot-button floating-slow tilt"
                data-tilt="9"
                onClick={() => openZoom(emberMacDark, "Ember macOS ダーク")}
                aria-label="スクリーンショットを拡大"
              >
                <img src={emberMacDark} alt="Ember macOS ダーク" width={1401} height={902} loading="lazy" decoding="async" />
              </button>
            </div>
          </div>
        </section>

        <section className="platforms-strip">
          <span>対応プラットフォーム</span>
          <div className="platforms-list">
            <span className="platform-chip"><WindowsIcon /> Windows 11 x64</span>
            <span className="platform-chip"><AppleIcon /> macOS (Apple Silicon)</span>
            <span className="platform-chip"><LinuxIcon /> Linux x64 / AArch64</span>
            {/* 「対応プラットフォーム」と銘打った場所に iOS / Android が無いと、
                デスクトップ専用のアプリだと読まれてしまう。どちらもストアへ直接送る。 */}
            <a className="platform-chip" href={APP_STORE_URL} target="_blank" rel="noreferrer">
              <AppleIcon /> iOS
            </a>
            <a className="platform-chip" href={GOOGLE_PLAY_URL} target="_blank" rel="noreferrer">
              <AndroidIcon /> Android
            </a>
          </div>
        </section>

        <section id="features" className="section">
          <div className="section-head reveal">
            <p className="kicker">Features</p>
            <h2>専ブラに求められる要素を、<br />妥協なく。</h2>
          </div>

          <div className="feature-big reveal">
            <div className="feature-big-text">
              <h3>ライト / ダーク、どちらも美しく。</h3>
              <p>
                WindowsでもmacOSでも、手触りの良いネイティブな見た目を維持します。
              </p>
              <div className="toggle-group">
                <div className="toggle-set" role="tablist" aria-label="プラットフォーム">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={platform === "windows"}
                    className={`toggle-pill ${platform === "windows" ? "is-active" : ""}`}
                    onClick={() => setPlatform("windows")}
                  >
                    <WindowsIcon /> Windows
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={platform === "mac"}
                    className={`toggle-pill ${platform === "mac" ? "is-active" : ""}`}
                    onClick={() => setPlatform("mac")}
                  >
                    <AppleIcon /> macOS
                  </button>
                </div>
                <div className="toggle-set" role="tablist" aria-label="テーマ">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={theme === "light"}
                    className={`toggle-pill ${theme === "light" ? "is-active" : ""}`}
                    onClick={() => setTheme("light")}
                  >
                    <SunIcon /> Light
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={theme === "dark"}
                    className={`toggle-pill ${theme === "dark" ? "is-active" : ""}`}
                    onClick={() => setTheme("dark")}
                  >
                    <MoonIcon /> Dark
                  </button>
                </div>
              </div>
            </div>
            <div className="feature-big-shot">
              <button
                type="button"
                className="shot-button tilt"
                data-tilt="5"
                onClick={() => openZoom(showcaseShot.src, showcaseAlt)}
                aria-label="スクリーンショットを拡大"
              >
                <img src={showcaseShot.src} alt={showcaseAlt} width={showcaseShot.width} height={showcaseShot.height} loading="lazy" decoding="async" />
              </button>
            </div>
          </div>

          <div className="feature-big reveal">
            <div className="feature-big-text">
              <h3>ガラス効果で、洗練された質感。</h3>
              <p>
                半透明のフロスト感あるガラス効果を、<b>オフ / ウルトラ軽量 / 軽量 / フル</b>の4段階で切替できます。
                ライト/ダークどちらのテーマでも、背景のグラデーションが透けて、デスクトップに馴染む上品な見た目に。
                軽量モードは描画負荷を約半分に抑え、ウルトラ軽量モードは大面積の要素のみに blur を適用して GPU 負荷をさらに削減します。
              </p>
              <p className="glass-preview-link-row">
                <a
                  className="glass-preview-link"
                  href="/glass-preview.html"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  ガラス効果のデザインバリアントをブラウザで見る →
                </a>
              </p>
              <div className="toggle-group">
                <div className="toggle-set" role="tablist" aria-label="ガラス効果">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={glass === "on"}
                    className={`toggle-pill ${glass === "on" ? "is-active" : ""}`}
                    onClick={() => setGlass("on")}
                  >
                    <SparkleIcon /> Glass On
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={glass === "off"}
                    className={`toggle-pill ${glass === "off" ? "is-active" : ""}`}
                    onClick={() => setGlass("off")}
                  >
                    <SquareIcon /> Glass Off
                  </button>
                </div>
                <div className="toggle-set" role="tablist" aria-label="テーマ">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={glassTheme === "light"}
                    className={`toggle-pill ${glassTheme === "light" ? "is-active" : ""}`}
                    onClick={() => setGlassTheme("light")}
                  >
                    <SunIcon /> Light
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={glassTheme === "dark"}
                    className={`toggle-pill ${glassTheme === "dark" ? "is-active" : ""}`}
                    onClick={() => setGlassTheme("dark")}
                  >
                    <MoonIcon /> Dark
                  </button>
                </div>
              </div>
            </div>
            <div className="feature-big-shot">
              <button
                type="button"
                className="shot-button"
                onClick={() => openZoom(glassShot.src, glassAlt)}
                aria-label="スクリーンショットを拡大"
              >
                <img src={glassShot.src} alt={glassAlt} width={glassShot.width} height={glassShot.height} loading="lazy" decoding="async" />
              </button>
            </div>
          </div>

          <div className="feature-big reveal">
            <div className="feature-big-text">
              <p className="kicker">AI</p>
              <h3>ローカル LLM で、要約・対話・翻訳。</h3>
              <p>
                スレッドの要約・チャット・翻訳を <b>完全ローカルの LLM</b> で実行。
                クラウドにデータを送らないので、プライバシーを保ったまま長いスレッドを素早く把握できます。
                Gemma3 / Qwen3 など複数モデルから選択可能、初回ダウンロード後はオフラインでも利用できます。
              </p>
              <p>
                翻訳は専用モデル <b>Hy-MT2</b> (Tencent 製・1.8B・33 言語) を使い、外国語レスを日本語で読んだり、
                自分の書き込みを英・中・韓へ翻訳できます。
              </p>
              <p>
                Apple Silicon は Metal、Windows / Linux は Vulkan で GPU 推論。
                推論バックエンドは自動 / GPU / CPU から選択でき、環境に合わせて柔軟に切替えられます。
              </p>
              <p>
                さらに「政治の話題で他人を罵倒している」のような<b>自然文のルールでレスを隠す「曖昧NG」</b>も。
                文字列では書けない条件を扱えます。<a className="inline-link" href="/ai-ng.html">曖昧NG の使い方と仕組み →</a>
              </p>
              <div className="toggle-group">
                <div className="toggle-set" role="tablist" aria-label="AI 機能">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={aiTab === "settings"}
                    className={`toggle-pill ${aiTab === "settings" ? "is-active" : ""}`}
                    onClick={() => setAiTab("settings")}
                  >
                    モデル管理
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={aiTab === "summarize"}
                    className={`toggle-pill ${aiTab === "summarize" ? "is-active" : ""}`}
                    onClick={() => setAiTab("summarize")}
                  >
                    スレッド要約
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={aiTab === "chat"}
                    className={`toggle-pill ${aiTab === "chat" ? "is-active" : ""}`}
                    onClick={() => setAiTab("chat")}
                  >
                    チャット
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={aiTab === "assist"}
                    className={`toggle-pill ${aiTab === "assist" ? "is-active" : ""}`}
                    onClick={() => setAiTab("assist")}
                  >
                    レス支援
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={aiTab === "translate"}
                    className={`toggle-pill ${aiTab === "translate" ? "is-active" : ""}`}
                    onClick={() => setAiTab("translate")}
                  >
                    翻訳
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={aiTab === "status"}
                    className={`toggle-pill ${aiTab === "status" ? "is-active" : ""}`}
                    onClick={() => setAiTab("status")}
                  >
                    ステータス
                  </button>
                </div>
              </div>
              <p className="ai-caption">{aiShowcase[aiTab].caption}</p>
              <p className="note">
                ※ GPU 推論には Vulkan 1.2+ 対応 GPU (macOS は Metal) を使用します。CPU 推論への切替も可能です。動作環境は<a href="#install">インストール手順</a>を参照。
              </p>
            </div>
            <div className="feature-big-shot">
              <button
                type="button"
                className="shot-button tilt"
                data-tilt="5"
                onClick={() => openZoom(aiShowcase[aiTab].src, aiShowcase[aiTab].alt)}
                aria-label="スクリーンショットを拡大"
              >
                <img src={aiShowcase[aiTab].src} alt={aiShowcase[aiTab].alt} width={aiShowcase[aiTab].width} height={aiShowcase[aiTab].height} loading="lazy" decoding="async" />
              </button>
            </div>
          </div>

          <div className="feature-grid">
            <article className="card feature-card reveal" data-delay="1">
              <div className="feature-icon"><LayoutIcon /></div>
              <h3>リバー型レイアウト</h3>
              <p>
                板・スレ・本文を縦横に配置可能。画面幅を無駄なく使い切る、好みのレイアウトを。
              </p>
              <button
                type="button"
                className="shot-button feature-shot"
                onClick={() => openZoom(emberRiberLayout2, "リバー型レイアウト")}
                aria-label="スクリーンショットを拡大"
              >
                <img src={emberRiberLayout2} alt="リバー型レイアウト" width={2270} height={1439} loading="lazy" decoding="async" />
              </button>
            </article>

            <article className="card feature-card reveal" data-delay="2">
              <div className="feature-icon"><ImageIcon /></div>
              <h3>画像プレビュー</h3>
              <p>
                スレ内の画像をサイドペインに一覧表示。
                ホバーで拡大、アンカーからのジャンプもスムーズ。
              </p>
              <button
                type="button"
                className="shot-button feature-shot"
                onClick={() => openZoom(emberImagePane, "画像ペイン")}
                aria-label="スクリーンショットを拡大"
              >
                <img src={emberImagePane} alt="画像ペイン" width={1415} height={932} loading="lazy" decoding="async" />
              </button>
            </article>

            <article className="card feature-card reveal" data-delay="3">
              <div className="feature-icon"><SearchIcon /></div>
              <h3>NG / 検索 / お気に入り</h3>
              <p>
                ワード・ID・名前NG、スレ検索、板・スレのお気に入り管理。
                定番機能は一通り揃っています。
              </p>
              <button
                type="button"
                className="shot-button feature-shot"
                onClick={() => openZoom(emberRiberLayout1, "NGフィルタ / 検索")}
                aria-label="スクリーンショットを拡大"
              >
                <img src={emberRiberLayout1} alt="NGフィルタ / 検索" width={2303} height={1439} loading="lazy" decoding="async" />
              </button>
            </article>

            <article className="card feature-card reveal" data-delay="4">
              <div className="feature-icon"><ZapIcon /></div>
              <h3>Rust製の軽さ</h3>
              <p>
                Tauri v2 + Rust で構築。Electron製より軽量・高速で、
                起動もスクロールも快適です。
              </p>
              <button
                type="button"
                className="shot-button feature-shot"
                onClick={() => openZoom(emberWindowsImagePane, "Windowsで動作するEmber")}
                aria-label="スクリーンショットを拡大"
              >
                <img src={emberWindowsImagePane} alt="Windowsで動作するEmber" width={1468} height={932} loading="lazy" decoding="async" />
              </button>
            </article>

            <article className="card feature-card reveal" data-delay="5">
              <div className="feature-icon"><BellIcon /></div>
              <h3>自分宛のレスを、Discord へ通知</h3>
              <p>
                自分が書き込んだスレを巡回し、自分のレスにアンカーが付いたら通知。
                スマホの Discord アプリで受け取れるので、PC の前を離れていても気づけます。
              </p>
              <button
                type="button"
                className="shot-button feature-shot"
                onClick={() => openZoom(discordNotification, "Discord への通知")}
                aria-label="スクリーンショットを拡大"
              >
                <img src={discordNotification} alt="Discord への通知" width={1260} height={753} loading="lazy" decoding="async" />
              </button>
            </article>

            <article className="card feature-card reveal" data-delay="6">
              <div className="feature-icon"><SearchIcon /></div>
              <h3>全板からスレタイを検索</h3>
              <p>
                スレ一覧の検索欄に入力した語で、全板のスレタイを横断検索。
                AND / OR / 除外 / "フレーズ" / @板名 で絞り込めるので、板を知らなくても目的のスレにたどり着けます。
              </p>
              <button
                type="button"
                className="shot-button feature-shot"
                onClick={() => openZoom(searchAllBoards, "全板からスレタイを検索")}
                aria-label="スクリーンショットを拡大"
              >
                <img src={searchAllBoards} alt="全板からスレタイを検索" width={1630} height={919} loading="lazy" decoding="async" />
              </button>
            </article>
          </div>

          <div className="features-cta reveal">
            <p className="features-cta-text">
              ここに載っているのは代表的なものだけです。NG / ハイライト / マウスジェスチャ / オートスクロール / 画像 NG / YouTube PiP / Discord 通知 / 全板スレタイ検索 / データフォルダ共有など、全 80+ 機能の一覧は README をご覧ください。
            </p>
            <a
              className="features-cta-link"
              href={`${GITHUB_URL}#%E4%B8%BB%E3%81%AA%E6%A9%9F%E8%83%BD`}
              target="_blank"
              rel="noopener noreferrer"
            >
              全機能一覧を README で見る →
            </a>
          </div>
        </section>

        <section id="install" className="section">
          <div className="section-head reveal">
            <p className="kicker">Install</p>
            <h2>インストール方法</h2>
          </div>

          <div className="install-grid">
            <article className="card install-card reveal" data-delay="1">
              <div className="install-head">
                <WindowsIcon />
                <h3>Windows 11 (x64)</h3>
              </div>
              <ol className="install-steps">
                <li><code>ember-win-x64.zip</code> をダウンロード</li>
                <li>ZIPを<strong>書き込みできる場所</strong>（ドキュメント・デスクトップなど）に展開して <code>ember.exe</code> を実行</li>
                <li>板一覧を取得して利用開始</li>
              </ol>
              <p className="note">
                設定・お気に入り・既読・ウィンドウ位置は <code>ember.exe</code> と同じ場所の <code>data</code> フォルダに保存します。
                <code>C:\Program Files</code> など書き込み権限のない場所に置いた場合はユーザーフォルダへ自動的に退避しますが、
                最初から書き込みできる場所へ展開するのが確実です（管理者として実行する必要はありません）。
              </p>
              <p className="note">
                新しいバージョンがあるときは、「ヘルプ」→「バージョン情報」の「更新する」ボタンから更新できます。
                ボタンのないバージョンでは、アプリを終了してから同じフォルダの <code>updater.exe</code> を実行してください（同梱されていない古いバージョンからは手動更新になります）。
                最新版の確認からダウンロード・入れ替えまで行い、旧バージョンは <code>update-backup-</code> で始まるフォルダに残します。
                手動で更新する場合は、アプリ終了後に ZIP の中身を元のフォルダへ上書きしてください。
                設定や既読の入った <code>data</code> フォルダは、どちらの方法でもそのまま残ります。
              </p>
              <details className="install-warning">
                <summary>
                  Defenderに削除された場合の復元手順
                  <span className="install-warning-hint">クリックで展開</span>
                </summary>
                <p className="note">
                  未署名のため Microsoft Defender の機械学習判定
                  (<code>Trojan:Script/Wacatac.B!ml</code> など) で誤検知され、
                  ダウンロード直後に自動削除されることがあります。次の手順で復元できます:
                </p>
                <ol className="install-steps">
                  <li>スタート →「<strong>設定</strong>」</li>
                  <li>「<strong>プライバシーとセキュリティ</strong>」→「<strong>Windows セキュリティ</strong>」</li>
                  <li>「<strong>Windows セキュリティを開く</strong>」をクリック</li>
                  <li>「<strong>ウイルスと脅威の防止</strong>」→「<strong>保護の履歴</strong>」</li>
                  <li>「<strong>脅威が検出されました</strong>」など該当エントリを開く</li>
                  <li>「<strong>アクション</strong>」→「<strong>許可</strong>」または「<strong>復元</strong>」を選択</li>
                  <li>再度ダウンロードして展開 (今後は同じファイルが削除されなくなります)</li>
                </ol>
              </details>
              <details className="install-warning">
                <summary>
                  AI 機能の動作環境 (要約・チャット利用時)
                  <span className="install-warning-hint">クリックで展開</span>
                </summary>
                <p className="note">
                  AI 機能 (スレッド要約・チャット) は GPU の <strong>Vulkan</strong> ドライバを利用します。
                  比較的新しい GPU が必要です:
                </p>
                <ul className="install-steps">
                  <li><strong>推奨:</strong> NVIDIA GeForce 900 シリーズ以降 / AMD Radeon (GCN 2.0 以降) / Intel HD Graphics 500 シリーズ以降</li>
                  <li><strong>非対応:</strong> NVIDIA GeForce 700 シリーズ以前 (Kepler 世代、ドライバサポートが 2024 年 10 月に終了)</li>
                </ul>
                <p className="note">
                  非対応 GPU 環境では、AI 機能を起動した時点 (要約開始・モデルロード・AI ステータスタブ表示など) でアプリがクラッシュすることが確認されています。
                  恐れ入りますが当該環境では AI 機能のご利用はお控えください。
                  通常のスレッドビューア機能 (板一覧・スレッド表示・画像プレビュー・NG / 検索 / お気に入りなど) はそのままお使いいただけます。
                </p>
              </details>
            </article>

            <article className="card install-card reveal" data-delay="2">
              <div className="install-head">
                <AppleIcon />
                <h3>macOS</h3>
              </div>
              <ol className="install-steps">
                <li><code>ember-mac-arm64.zip</code> をダウンロード</li>
                <li>ZIPを展開して <code>.dmg</code> を開く</li>
                <li>アプリをApplicationsへ移動して起動</li>
              </ol>
              <p className="note">「壊れているため開けません」と表示される場合は下記コマンドを実行:</p>
              <div className="cmd-block">
                <code>xattr -dr com.apple.quarantine /Applications/Ember.app</code>
                <button
                  className="cmd-copy"
                  onClick={(e) => {
                    void navigator.clipboard.writeText("xattr -dr com.apple.quarantine /Applications/Ember.app");
                    const btn = e.currentTarget;
                    btn.textContent = "Copied";
                    setTimeout(() => { btn.textContent = "Copy"; }, 2000);
                  }}
                >
                  Copy
                </button>
              </div>
              <p className="note">
                更新時はアプリの「ヘルプ」→「バージョン情報」→<strong>アップデートを確認</strong>から行えます
                （同梱されていない古いバージョンからは手動更新になります）。
                最新版の確認からダウンロード・入れ替えまで行い、Ember を一度終了してから更新後に起動し直します。
                この方法ではブラウザを経由しないため、上の <code>xattr</code> のコマンドは不要です。
                手動で更新する場合は、アプリ終了後に新しい <code>.dmg</code> の中身を Applications へ上書きしてください。
                設定や既読は <code>~/Library/Application Support/Ember</code> に保存されるので、どちらの方法でもそのまま残ります。
              </p>
            </article>

            <article className="card install-card reveal" data-delay="3">
              <div className="install-head">
                <LinuxIcon />
                <h3>Linux (x64 / AArch64)</h3>
              </div>
              <ol className="install-steps">
                <li><a href={`${REPO_RELEASES_URL}/latest`} target="_blank" rel="noreferrer">最新リリース</a>から AppImage / deb / rpm を取得</li>
                <li>AppImage: <code>chmod +x</code> して実行<br />deb: <code>sudo dpkg -i</code> / rpm: <code>sudo rpm -i</code></li>
                <li>板一覧を取得して利用開始</li>
              </ol>
              <p className="note">
                Raspberry Pi (AArch64) で描画に問題がある場合、
                <code>LIBGL_ALWAYS_SOFTWARE=1</code> を設定してください。
              </p>
            </article>
          </div>
        </section>

        <section id="sync" className="section">
          <div className="section-head reveal">
            <p className="kicker">Sync</p>
            <h2>複数PCでデータを共有</h2>
          </div>

          <div className="install-grid">
            <article className="card install-card reveal" data-delay="1" style={{ gridColumn: "1 / -1" }}>
              <p className="note">
                データフォルダの保存先を任意の場所に変更できます。
                <strong>OneDrive / iCloud Drive / Google Drive</strong> などのクラウド同期フォルダを指定すれば、
                自宅と外出先など複数のPCで<strong>お気に入り・NG設定・既読・認証設定</strong>を共有できます。
              </p>
              <ol className="install-steps">
                <li>メニューの「<strong>ファイル</strong>」→「<strong>設定</strong>」を開く</li>
                <li>「<strong>データフォルダ</strong>」の「<strong>フォルダを変更…</strong>」で同期フォルダを選択</li>
                <li>アプリを<strong>再起動</strong>すると反映されます</li>
                <li>共有したい各PCで同じ同期フォルダを指定します（この設定自体は同期されないため、PCごとに行ってください）</li>
              </ol>
              <details className="install-warning">
                <summary>
                  Windows / Mac / Linux で同期する手順（例）
                  <span className="install-warning-hint">クリックで展開</span>
                </summary>
                <p className="note">
                  3つのOSで共有する場合は、まず<strong>3OSすべてに対応した同期サービス</strong>を選びます。
                  <strong>Dropbox</strong> と <strong>Syncthing</strong>（クラウド不要のP2P同期）は Windows / Mac / Linux 公式対応で確実です。
                  OneDrive / iCloud Drive / Google Drive は Linux 公式クライアントが無いため、Linux を含める場合は避けるのが無難です。
                </p>
                <ol className="install-steps">
                  <li>同期サービスのフォルダ内に、共有用フォルダ（例: <code>Ember</code>）を1つ作成</li>
                  <li>
                    （初回のみ）今データがあるPCの「現在の保存先」の中身を、作成した <code>Ember</code> フォルダに手動コピー
                    （保存先変更時に自動コピーはされません）
                  </li>
                  <li>
                    各PCで「設定 → データフォルダ → フォルダを変更…」からその <code>Ember</code> フォルダを選択して再起動。
                    パスはOSごとに異なってOKです:
                    <br />Windows: <code>C:\Users\…\Dropbox\Ember</code>
                    <br />macOS: <code>~/Dropbox/Ember</code>
                    <br />Linux: <code>~/Dropbox/Ember</code>
                  </li>
                  <li>以降は<strong>必ず1台ずつ</strong>起動・終了し、同期の完了を待ってから別のPCを使う</li>
                </ol>
                <p className="note">
                  クラウドに置きたくない場合は <strong>Syncthing</strong> が便利です（端末間で直接同期。容量制限なし）。
                </p>
              </details>
              <details className="install-warning">
                <summary>
                  ご利用上の注意（必ずお読みください）
                  <span className="install-warning-hint">クリックで展開</span>
                </summary>
                <ul className="install-steps">
                  <li>
                    <strong>2台以上で同時に起動しないでください。</strong>
                    同期の競合により、お気に入りなどのデータが壊れたり巻き戻ったりする恐れがあります。
                    必ず1台ずつ起動・終了してください。
                  </li>
                  <li>
                    フォルダを変更しても、<strong>これまでのデータは自動的にコピーされません。</strong>
                    必要な場合は、変更前の保存先から手動でコピーしてください。
                  </li>
                  <li>
                    <strong>AIモデル</strong>（数GB）は、データフォルダの変更にかかわらず常に各PCのローカルに保存されます（クラウドには同期されません）。各PCで個別にダウンロードしてください。
                  </li>
                  <li>
                    スレッドのキャッシュ（<code>cache.db</code>）は、万一壊れても再取得で復旧する一時データです。
                  </li>
                  <li>
                    クラウドがオフライン・未同期の場合、指定フォルダにアクセスできず一時的にデフォルトの保存先で起動することがあります。
                  </li>
                  <li>
                    お気に入り（スレ・板）は同期されます。一方で<strong>スレの読みかけ位置・開いているタブ・検索履歴・自分の書き込み記録は同期されません</strong>（端末ごとの保存）。
                  </li>
                </ul>
              </details>
            </article>
          </div>
        </section>

        <section id="download" className="section">
          <div className="section-head reveal">
            <p className="kicker">Download</p>
            <h2>最新リリース</h2>
          </div>
          <div className="card download-card reveal">
            <div className="download-meta">
              <div>
                <p className="mono muted">status</p>
                <p className="mono">{metaStatus}</p>
              </div>
              <div>
                <p className="mono muted">version</p>
                <p className="mono strong">{meta?.version || "-"}</p>
              </div>
              <div>
                <p className="mono muted">released_at</p>
                <p className="mono">{meta?.released_at || "-"}</p>
              </div>
              <a className="btn ghost small" href="/latest.json" target="_blank" rel="noreferrer">
                latest.json
              </a>
            </div>
            <ul className="asset-list">
              <li>
                <span className="asset-label"><WindowsIcon /> Windows x64</span>
                <strong>
                  {windowsAsset ? (
                    <a href={buildAssetUrl(primaryDownloadUrl, windowsAsset.filename)} target="_blank" rel="noreferrer">
                      {windowsAsset.filename}
                    </a>
                  ) : (
                    "-"
                  )}
                </strong>
                <em>{windowsAsset ? formatBytes(windowsAsset.size) : "-"}</em>
              </li>
              <li>
                <span className="asset-label"><AppleIcon /> macOS ARM64</span>
                <strong>
                  {macAsset ? (
                    <a href={buildAssetUrl(primaryDownloadUrl, macAsset.filename)} target="_blank" rel="noreferrer">
                      {macAsset.filename}
                    </a>
                  ) : (
                    "-"
                  )}
                </strong>
                <em>{macAsset ? formatBytes(macAsset.size) : "-"}</em>
              </li>
              <li>
                <span className="asset-label"><LinuxIcon /> Linux (x64 / AArch64)</span>
                <strong>
                  <a href={`${REPO_RELEASES_URL}/latest`} target="_blank" rel="noreferrer">GitHub Releases</a>
                </strong>
                <em>AppImage / deb / rpm</em>
              </li>
            </ul>
          </div>
        </section>

        {/* モバイル版の告知。トップからの導線がナビとフッタの裸のリンクだけで、
            何があるのか分からなかったので置いた。 */}
        <section className="section">
          <article className="card mobile-teaser reveal">
            <div className="mobile-teaser-text">
              <p className="kicker">iOS / Android</p>
              <h3>モバイル版、iOS / Android で配信中です</h3>
              <p className="lead">
                アンカーをカードで重ねて辿り、画像も動画もその場で。要約や翻訳は端末の中の AI で動きます。
                デスクトップ版と同じく無料・広告なし・オープンソースです。
              </p>
              <div className="store-badges">
                <a className="store-badge" href={APP_STORE_URL} target="_blank" rel="noreferrer">
                  <img src={badgeAppStore} alt="App Store で入手" />
                </a>
                <a className="store-badge" href={GOOGLE_PLAY_URL} target="_blank" rel="noreferrer">
                  <img src={badgeGooglePlay} alt="Google Play で入手" />
                </a>
              </div>
              <div className="actions">
                <a className="btn ghost" href="/mobile.html">モバイル版の機能を見る</a>
              </div>
            </div>
            <a className="mobile-teaser-shot" href="/mobile.html" aria-label="モバイル版のページを見る">
              <img
                src={mobileAnchorCards}
                alt="Ember モバイル版でアンカーをカードで重ねて表示した画面"
                width={760}
                height={1652}
                loading="lazy"
                decoding="async"
              />
            </a>
          </article>
        </section>

        <section className="section">
          <div className="card support-card reveal">
            <div>
              <h3>フィードバック</h3>
              <p className="lead">
                不具合報告・要望は <a href={ISSUES_URL} target="_blank" rel="noreferrer">GitHub Issues</a> へお願いします。
              </p>
              <p className="lead">
                開発記録は <a href={BLOG_URL} target="_blank" rel="noreferrer">開発ブログ (capsaicin.site)</a> で更新中。
              </p>
            </div>
          </div>
        </section>

        <section className="reveal stats-section">
          <h2>自動更新チェック数</h2>
          <p className="muted small">
            Ember クライアントが <code>/latest.json</code> を取得した回数（日本時間）。
          </p>
          {statsStatus === "loading" ? (
            <p className="muted small">読み込み中…</p>
          ) : statsStatus === "error" || statsRecentTotal === null ? (
            <p className="muted small">統計を取得できませんでした。</p>
          ) : (
            <div className="stats-table-wrap">
              <table className="stats-table">
                <thead>
                  <tr>
                    <th>日付 (JST)</th>
                    <th>件数</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="stats-totals-row">
                    <th scope="row">直近5日合計</th>
                    <td>{statsRecentTotal.toLocaleString()}</td>
                  </tr>
                  {showDailyStats && (
                    statsRows.length === 0 ? (
                      <tr>
                        <td colSpan={2} className="muted small">まだ日次データがありません。</td>
                      </tr>
                    ) : (
                      statsRows.map((row) => (
                        <tr
                          key={row.date}
                          className="stats-day-row"
                          style={{
                            "--bar": statsMax > 0 ? `${Math.max(2, Math.round((row.count / statsMax) * 100))}%` : "0%",
                          } as CSSProperties}
                        >
                          <th scope="row">{row.date}</th>
                          <td>{row.count.toLocaleString()}</td>
                        </tr>
                      ))
                    )
                  )}
                </tbody>
              </table>
              <button
                type="button"
                className="stats-toggle"
                onClick={() => setShowDailyStats((v) => !v)}
                aria-expanded={showDailyStats}
              >
                {showDailyStats
                  ? "日別を隠す"
                  : `日別を表示${statsRows.length > 0 ? ` (直近 ${statsRows.length} 日)` : ""}`}
              </button>
            </div>
          )}
        </section>

        <footer className="site-footer">
          <div className="footer-left">
            <img src={appIcon} alt="" className="footer-logo" />
            <div>
              <p className="strong">Ember</p>
              <p className="muted small">5ch.io 専用ブラウザ · Tauri v2 + React</p>
            </div>
          </div>
          <div className="footer-links">
            <a href="/mobile.html">モバイル版</a>
            <a href={GITHUB_URL} target="_blank" rel="noreferrer">GitHub</a>
            <a href={X_URL} target="_blank" rel="noreferrer">X</a>
            <a href={BLOG_URL} target="_blank" rel="noreferrer">Blog</a>
            <a href={ISSUES_URL} target="_blank" rel="noreferrer">Issues</a>
            <a href="/latest.json" target="_blank" rel="noreferrer">latest.json</a>
          </div>
        </footer>
      </main>

      {zoomedImage ? (
        <div
          className="image-zoom-overlay"
          onClick={() => setZoomedImage(null)}
          role="dialog"
          aria-modal="true"
          aria-label={zoomedImage.alt}
        >
          <button
            type="button"
            ref={zoomCloseRef}
            className="image-zoom-close"
            onClick={() => setZoomedImage(null)}
            aria-label="拡大表示を閉じる"
          >
            <CloseIcon />
          </button>
          <img
            className="image-zoom-content"
            src={zoomedImage.src}
            alt={zoomedImage.alt}
          />
        </div>
      ) : null}
    </>
  );
}

function DownloadIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" /><path d="m6 11 6 6 6-6" /><path d="M5 21h14" />
    </svg>
  );
}

function GithubIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.11.79-.25.79-.56v-2c-3.2.69-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.95.1-.74.4-1.25.73-1.54-2.55-.29-5.23-1.28-5.23-5.69 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.04 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.79 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.58.23 2.75.11 3.04.74.81 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.68.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

function WindowsIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M3 5.5 11 4v7.5H3V5.5Zm0 13V13h8v7.5L3 18.5Zm10-14.5L22 2v9.5h-9V4Zm0 16.5V13h9v9l-9-1.5Z" />
    </svg>
  );
}

function AppleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M17.6 12.3c0-2.7 2.2-4 2.3-4.1-1.3-1.8-3.2-2.1-3.9-2.1-1.7-.2-3.2.9-4.1.9-.9 0-2.2-.9-3.6-.9-1.8 0-3.5 1.1-4.5 2.7-1.9 3.4-.5 8.3 1.4 11 .9 1.3 2 2.8 3.4 2.7 1.4-.1 1.9-.9 3.5-.9 1.6 0 2.1.9 3.5.9 1.5 0 2.4-1.3 3.3-2.6 1-1.5 1.5-3 1.5-3.1-.1 0-2.8-1.1-2.8-4.5ZM14.8 4.4c.7-.9 1.3-2.1 1.1-3.3-1.1.1-2.4.8-3.2 1.7-.7.8-1.3 2-1.1 3.2 1.2.1 2.5-.7 3.2-1.6Z" />
    </svg>
  );
}

function LinuxIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2c-2.8 0-4 2.5-4 5 0 1.3.4 2.4 1 3.3-1.5 1.6-3 4.2-3 6.9 0 2 .6 3.7 1.7 4.3.5.3 1.1.3 1.6 0 .4-.3.6-.7.8-1.1.2 1.1 1.1 2 2.9 2 1.7 0 2.5-.8 2.8-1.9.2.4.4.8.8 1 .5.3 1.1.3 1.6 0 1.1-.6 1.7-2.3 1.7-4.3 0-2.8-1.5-5.4-3-7 .7-.9 1.1-2 1.1-3.2 0-2.5-1.2-5-4-5Zm-1.5 5.5c.4 0 .7.4.7.9s-.3.9-.7.9-.8-.4-.8-.9.3-.9.8-.9Zm3 0c.5 0 .8.4.8.9s-.3.9-.8.9-.7-.4-.7-.9.3-.9.7-.9Zm-1.5 2.7c1.5 0 2.5.9 2.5 1.7 0 .7-1 1.1-2.5 1.1s-2.5-.4-2.5-1.1c0-.8 1-1.7 2.5-1.7Z" />
    </svg>
  );
}

function AndroidIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      {/* 目は fillRule="evenodd" で頭から抜く */}
      <path
        fillRule="evenodd"
        d="M12 4.2c-3.1 0-5.6 2.4-5.6 5.4h11.2c0-3-2.5-5.4-5.6-5.4Zm-2.3 2.6a.8.8 0 1 0 0 1.6.8.8 0 1 0 0-1.6Zm4.6 0a.8.8 0 1 0 0 1.6.8.8 0 1 0 0-1.6Z"
      />
      <path d="M7.45 2.6a.65.65 0 0 1 .9-.18l1.9 1.27a.65.65 0 0 1-.72 1.08L7.63 3.5a.65.65 0 0 1-.18-.9Zm9.1 0a.65.65 0 0 1-.18.9l-1.9 1.27a.65.65 0 0 1-.72-1.08l1.9-1.27a.65.65 0 0 1 .9.18Z" />
      <path d="M6.4 10.6h11.2v6.6c0 .88-.72 1.6-1.6 1.6h-.7v2.05a1.25 1.25 0 0 1-2.5 0V18.8h-1.6v2.05a1.25 1.25 0 0 1-2.5 0V18.8H8c-.88 0-1.6-.72-1.6-1.6v-6.6Z" />
      <path d="M3.95 10.5a1.25 1.25 0 0 1 1.25 1.25v4.4a1.25 1.25 0 0 1-2.5 0v-4.4a1.25 1.25 0 0 1 1.25-1.25Zm16.1 0a1.25 1.25 0 0 1 1.25 1.25v4.4a1.25 1.25 0 0 1-2.5 0v-4.4a1.25 1.25 0 0 1 1.25-1.25Z" />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
    </svg>
  );
}

function LayoutIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2.5" />
      <path d="M3 9h18M9 9v12" />
    </svg>
  );
}

function ImageIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2.5" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 16-5-5L6 21" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}

function ZapIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 2 3 14h7l-1 8 10-12h-7l1-8Z" />
    </svg>
  );
}

function BellIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </svg>
  );
}

function SparkleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

function SquareIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="4" width="16" height="16" rx="2.5" />
    </svg>
  );
}
