import {
  Fragment,
  startTransition,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type KeyboardEventHandler,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEventHandler,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import { flushSync } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import EmojiPicker, {
  Theme as EmojiPickerTheme,
  EmojiStyle as EmojiPickerStyle,
  Categories as EmojiPickerCategories,
  type EmojiClickData,
  type CategoryIcons as EmojiPickerCategoryIcons,
} from "emoji-picker-react";
// 日本語データを直接読み込む (英語のままだとカテゴリ名・検索ワードも英語になるため)
// EmojiData 型は index.d.ts で再エクスポートされていないため、unknown 経由で渡す。
import emojiJaDataRaw from "emoji-picker-react/src/data/emojis-ja.json";
const EMOJI_JA_DATA = emojiJaDataRaw as unknown as never;

const EMOJI_CATEGORY_ICONS: EmojiPickerCategoryIcons = {
  [EmojiPickerCategories.SUGGESTED]: <span className="emoji-cat-icon">🕐</span>,
  [EmojiPickerCategories.SMILEYS_PEOPLE]: <span className="emoji-cat-icon">😀</span>,
  [EmojiPickerCategories.ANIMALS_NATURE]: <span className="emoji-cat-icon">🐶</span>,
  [EmojiPickerCategories.FOOD_DRINK]: <span className="emoji-cat-icon">🍔</span>,
  [EmojiPickerCategories.TRAVEL_PLACES]: <span className="emoji-cat-icon">✈️</span>,
  [EmojiPickerCategories.ACTIVITIES]: <span className="emoji-cat-icon">⚽</span>,
  [EmojiPickerCategories.OBJECTS]: <span className="emoji-cat-icon">💡</span>,
  [EmojiPickerCategories.SYMBOLS]: <span className="emoji-cat-icon">❤️</span>,
  [EmojiPickerCategories.FLAGS]: <span className="emoji-cat-icon">🏳️</span>,
};

type AiModelEntry = {
  id: string;
  name: string;
  description: string;
  sizeBytes: number;
  quantization: string;
  url: string;
  sha256: string;
  contextLength: number;
  promptTemplate: string;
  languages: string[];
  recommendedFor: string[];
  // kind を持たないエントリはチャット用 (判定器を足す前のカタログとの互換)。
  kind?: "chat" | "classifier";
  classifierLabels?: string[];
};
type AiCatalog = { version: number; models: AiModelEntry[] };
type AiInstalled = {
  id: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  downloadedAt: string;
};
type AiStatus = {
  activeModelId: string | null;
  installed: AiInstalled[];
  totalSizeBytes: number;
  modelsDir: string;
  engineVersion: string;
  compiledBackend: string;
};

type AiInferenceBackend = "auto" | "gpu" | "cpu";

type AiBackendDevice = {
  index: number;
  name: string;
  description: string;
  backend: string;
  deviceType: string; // "Cpu" | "Gpu" | "IntegratedGpu" | "Accelerator" | "Unknown"
  memoryTotal: number;
  memoryFree: number;
};

type AiCacheState = {
  loaded: boolean;
  modelId: string | null;
  backendKind: AiInferenceBackend | null;
};

const AI_PREFS_KEY = "desktop.aiPrefs.v1";
function loadAiPrefs(): { inferenceBackend: AiInferenceBackend; translationEnabled: boolean } {
  try {
    const raw = localStorage.getItem(AI_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const backend: AiInferenceBackend =
        parsed?.inferenceBackend === "auto" || parsed?.inferenceBackend === "gpu" || parsed?.inferenceBackend === "cpu"
          ? parsed.inferenceBackend
          : "auto";
      const translationEnabled = parsed?.translationEnabled === true;
      return { inferenceBackend: backend, translationEnabled };
    }
  } catch (e) {
    console.warn("desktop.aiPrefs.v1 load failed", e);
  }
  return { inferenceBackend: "auto", translationEnabled: false };
}
function loadAiInferenceBackend(): AiInferenceBackend {
  return loadAiPrefs().inferenceBackend;
}
function loadTranslationEnabled(): boolean {
  return loadAiPrefs().translationEnabled;
}

function formatAiBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${n} B`;
}

// Best-effort prompt template for a model that is installed but absent from the
// catalog — a retired entry, or a remote catalog fetch that failed. Catalog ids
// are family-prefixed (e.g. "qwen35-9b-q4km", "gemma4-e4b-it-q4km"), so the
// prefix identifies the turn format. Order matters: "gemma4" must be tested
// before "gemma", and the hy-mt2 translation model maps to hunyuan.
function aiTemplateFromModelId(id: string): string {
  if (id.startsWith("hy-mt2")) return "hunyuan";
  if (id.startsWith("gemma4")) return "gemma4";
  if (id.startsWith("gemma")) return "gemma";
  if (id.startsWith("qwen")) return "qwen";
  if (id.startsWith("lfm2")) return "lfm2";
  return "gemma";
}

function aiWrapTurn(template: string, role: "user" | "assistant", content: string): string {
  if (template === "qwen" || template === "chatml" || template === "lfm2") {
    return `<|im_start|>${role}\n${content}<|im_end|>\n`;
  }
  if (template === "gemma4") {
    const r = role === "user" ? "user" : "model";
    return `<|turn>${r}\n${content}<turn|>\n`;
  }
  if (template === "hunyuan") {
    // No newline / role token after — Hunyuan glues content directly after the role tag.
    return role === "user" ? `<｜hy_User｜>${content}` : `<｜hy_Assistant｜>${content}`;
  }
  // default: gemma (Gemma 3)
  const r = role === "user" ? "user" : "model";
  return `<start_of_turn>${r}\n${content}<end_of_turn>\n`;
}

// Invisible prefill appended after the assistant turn opens. Two purposes:
// (1) Seed Japanese so the model doesn't drift into English — LLMs bias toward
//     the language of the most recent tokens far more strongly than they obey
//     system-prompt rules.
// (2) For Qwen3 chat templates, close the implicit <think> block so the model
//     emits content directly instead of leaking "</think>" into the answer.
// The streaming handler strips this prefix from the visible output
// (see aiPrefillRemainingRef).
const AI_LANG_ANCHOR = "[日本語で回答]\n";
const AI_QWEN_THINK_SKIP = "<think>\n\n</think>\n\n";

function aiPrefillFor(template: string): string {
  // Hunyuan is a translation-only model — the target language is encoded in
  // the prompt itself, so the JA anchor would actively harm output direction.
  if (template === "hunyuan") return "";
  if (template === "qwen" || template === "chatml") {
    return AI_QWEN_THINK_SKIP + AI_LANG_ANCHOR;
  }
  // LFM2 uses ChatML wrapping but has no <think> mechanism — injecting the
  // qwen think-skip tokens would leak as literal text and derail the model.
  if (template === "lfm2") return AI_LANG_ANCHOR;
  return AI_LANG_ANCHOR;
}

// Emit a dedicated system turn for templates where the model benefits from
// role separation. Small LFM2 1.2B mis-attributes "(最重要)" labels inside a
// user turn as the actual question, so its system instructions go here instead.
// Returns empty string for templates where the existing user-turn-only flow works.
function aiSystemTurn(template: string, content: string): string {
  if (template === "lfm2") {
    return `<|im_start|>system\n${content}<|im_end|>\n`;
  }
  return "";
}

function aiOpenAssistantTurn(template: string): string {
  let opener: string;
  if (template === "qwen" || template === "chatml" || template === "lfm2") {
    opener = `<|im_start|>assistant\n`;
  } else if (template === "gemma4") {
    // The jinja "empty thought" trick (`<|channel>thought\n<channel|>`) is
    // ignored by Gemma 4 4B — it keeps writing into the channel and then
    // closes it itself. Skipping it makes the model emit content directly.
    opener = `<|turn>model\n`;
  } else if (template === "hunyuan") {
    opener = `<｜hy_Assistant｜>`;
  } else {
    opener = `<start_of_turn>model\n`;
  }
  return opener + aiPrefillFor(template);
}

// Translation feature — uses a dedicated model (Hy-MT2) that is loaded
// independently of the summary/chat model. The translation feature is gated
// on this model being installed.
//   - Response translation: always JA (the user wants to *read* foreign-language
//     posts in Japanese; the source language is whatever the post happens to be).
//   - Compose translation: user picks the target so they can post in a foreign
//     language; the source is their Japanese draft.
const TRANSLATION_MODEL_ID = "hy-mt2-1.8b-q4km";
// 曖昧 NG (AI ルール) の判定器。チャット用モデルとは別枠で導入・削除する。
const NG_CLASSIFIER_MODEL_ID = "bge-m3-zeroshot-v2-q4km";
type TranslationLang = { code: string; label: string; nativeName: string };
const RESPONSE_TRANSLATION_LANG: TranslationLang = { code: "ja", label: "日本語", nativeName: "Japanese" };
const COMPOSE_TRANSLATION_LANGS: TranslationLang[] = [
  { code: "en", label: "English", nativeName: "English" },
  { code: "zh", label: "中文（簡体）", nativeName: "Chinese (Simplified)" },
  { code: "zh-Hant", label: "中文（繁體）", nativeName: "Chinese (Traditional)" },
  { code: "ko", label: "한국어", nativeName: "Korean" },
];
function translationLangLabel(code: string): string {
  if (code === RESPONSE_TRANSLATION_LANG.code) return RESPONSE_TRANSLATION_LANG.label;
  return COMPOSE_TRANSLATION_LANGS.find((l) => l.code === code)?.label ?? code;
}
function translationLangNativeName(code: string): string | null {
  if (code === RESPONSE_TRANSLATION_LANG.code) return RESPONSE_TRANSLATION_LANG.nativeName;
  return COMPOSE_TRANSLATION_LANGS.find((l) => l.code === code)?.nativeName ?? null;
}
function buildTranslationPrompt(text: string, targetLangNativeName: string): string {
  const inst = `Translate the following text into ${targetLangNativeName}. Note that you should only output the translated result without any additional explanation:\n\n${text}`;
  return `<｜hy_User｜>${inst}<｜hy_Assistant｜>`;
}
import {
  ClipboardList, RefreshCw, Pencil, FilePenLine, Save,
  Star, X, ChevronLeft, ChevronRight, ChevronDown, ChevronUp, Ban, Search,
  Image, ImageOff, Images, Film, ExternalLink, Upload, History, Copy, Trash2, Pin, Download, EyeOff, Columns3, RotateCcw, Play, Pause, Sun, Moon, Sparkles, BrainCircuit, FolderOpen, PanelLeft, PanelTop, PanelBottom, User, Smile, Tag, Eraser, Flame, LayersPlus, Lock, Undo2,
} from "lucide-react";

type AuthEnvStatus = {
  beEmailSet: boolean;
  bePasswordSet: boolean;
  upliftEmailSet: boolean;
  upliftPasswordSet: boolean;
};
type LoginOutcome = {
  provider: "Be" | "Uplift" | "Donguri";
  success: boolean;
  status: number;
  location: string | null;
  cookieNames: string[];
  note: string;
};
type PostCookieReport = { targetUrl: string; cookieNames: string[] };
type PostFormTokens = {
  threadUrl: string;
  postUrl: string;
  bbs: string;
  key: string;
  time: string;
  oekakiThread1: string | null;
  fromIndex: string | null;
  hasMessageTextarea: boolean;
};
type PostConfirmResult = {
  postUrl: string;
  status: number;
  contentType: string | null;
  containsConfirm: boolean;
  containsError: boolean;
  bodyPreview: string;
};
type PostFinalizePreview = { actionUrl: string; fieldNames: string[]; fieldCount: number };
type PostSubmitResult = {
  actionUrl: string;
  status: number;
  contentType: string | null;
  containsError: boolean;
  bodyPreview: string;
};
type UpdateCheckResult = {
  metadataUrl: string;
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releasedAt: string | null;
  downloadPageUrl: string | null;
  currentPlatformKey: string;
  currentPlatformAsset:
    | { key: string; sha256: string; size: number; filename: string }
    | null;
};
type PostFlowTrace = {
  threadUrl: string;
  allowRealSubmit: boolean;
  tokenSummary: string | null;
  confirmSummary: string | null;
  finalizeSummary: string | null;
  submitSummary: string | null;
  // 掲示板が返した人向けの文言 (「あと6秒お待ちください」など)。失敗の理由はこれが一番分かりやすい
  serverMessage: string | null;
  // 「書き込みには認証が必要です」のときに開く URL (Cloudflare Turnstile のページ)
  authUrl: string | null;
  blocked: boolean;
};
type ThreadListItem = {
  threadKey: string;
  title: string;
  responseCount: number;
  threadUrl: string;
};
// 全板スレタイ検索 (ff5ch) の1件。createdAt は UNIX 秒。
type ThreadSearchItem = {
  title: string;
  responseCount: number;
  createdAt: number;
  boardId: string;
  boardTitle: string | null;
  threadUrl: string;
};
type ThreadSearchResult = { query: string; total: number; items: ThreadSearchItem[] };
type ThreadResponseItem = {
  responseNo: number;
  name: string;
  mail: string;
  dateAndId: string;
  body: string;
};
// 通知設定。webhookUrl は実質シークレットなので localStorage には置かず、
// core-store の notify_config.json にだけ保存する (認証設定と同じ扱い)。
type NotifyConfig = { enabled: boolean; webhookUrl: string; discordUserId: string; intervalMin: number };
type NotifyItem = {
  threadTitle: string;
  threadUrl: string;
  responseNo: number;
  name: string;
  dateAndId: string;
  body: string;
};
type BoardEntry = { boardName: string; url: string };
type BoardCategory = { categoryName: string; boards: BoardEntry[] };
type FavoriteBoard = { boardName: string; url: string };
type FavoriteThread = { threadUrl: string; title: string; boardUrl: string };
type RecentThread = FavoriteThread & { updatedAt: number };
type FavoritesData = { boards: FavoriteBoard[]; threads: FavoriteThread[] };
// 自分が書き込んだレス 1 件。自分宛マーカーのために元々レス番号だけを持っていたが、
// 書き込み履歴の一覧に使うので日時・スレタイ・本文も一緒に残す。
// 以前は number[] だったので、読み込み時に normalizeMyPosts で揃える
// (移行した分は at=0 / title="" / body="" になり、一覧では日時不明として末尾に並ぶ。
//  本文は backfillMyPostBodies がスレキャッシュから埋め直す)。
type MyPostEntry = { no: number; at: number; title: string; body: string };
type MyPostsMap = Record<string, MyPostEntry[]>;
// レスの日付欄 ("2026/11/30(月) 04:33:24.94" など) から投稿日時を取る。読めなければ null。
function parseResponsePostedAt(time: string): number | null {
  const m = /(\d{4})\/(\d{1,2})\/(\d{1,2})\D+?(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(time);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
  const t = d.getTime();
  return Number.isFinite(t) ? t : null;
}
// 保存する本文の上限。5ch の 1 レスに収まらない長さまでは要らないが、
// 改行ごと残したいので行数ぶんの余裕は取る。
const MY_POST_BODY_MAX_LEN = 2000;
// 本文の埋め直しで 1 回に読むスレ数の上限。履歴が多いときに IPC が並ばないようにする。
const MY_POST_BACKFILL_MAX_THREADS = 50;
const normalizeMyPosts = (raw: unknown): MyPostsMap => {
  const out: MyPostsMap = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [url, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const list: MyPostEntry[] = [];
    for (const item of value) {
      if (typeof item === "number") {
        list.push({ no: item, at: 0, title: "", body: "" });
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const o = item as Partial<MyPostEntry> & { bodyHead?: unknown };
      if (typeof o.no !== "number") continue;
      // bodyHead は本文を 120 文字に切っていた頃の名前。
      const body = typeof o.body === "string" ? o.body : typeof o.bodyHead === "string" ? o.bodyHead : "";
      list.push({
        no: o.no,
        at: typeof o.at === "number" ? o.at : 0,
        title: typeof o.title === "string" ? o.title : "",
        body,
      });
    }
    if (list.length > 0) out[url] = list;
  }
  return out;
};
// NG の適用方法。hide = レスごと消す / hide-images = 画像だけ消す /
// abone = レス番と枠は残して中身を「あぼーん」に置き換える (レス番が飛ばない)
type NgMode = "hide" | "hide-images" | "abone";
// chainId (ワードのみ): 一致したレスの ID / ワッチョイを持つレスも同じスレ内でまとめて NG にする
type NgEntry = { value: string; mode: NgMode; disabled?: boolean; excludeNo1?: boolean; match?: "partial" | "exact"; addedAt?: number; chainId?: boolean; includeOwn?: boolean };
type NgFilters = { words: (string | NgEntry)[]; ids: (string | NgEntry)[]; names: (string | NgEntry)[]; thread_words: (string | NgEntry)[] };
// 曖昧 NG (AI ルール)。predicates は「この書き込みは政治の話題である。」のような
// 平叙文で、複数書くと AND (実測で複合 1 文より適合率が高い。docs/BRUSHUP_PLAN.md [N23])。
type NgAiRule = { id: string; predicates: string[]; threshold: number; disabled?: boolean; addedAt: number };
const NG_AI_MAX_PREDICATES = 3;
const NG_AI_DEFAULT_THRESHOLD = 0.8;
// 判定 1 件あたり述語ごとに 1 パス走るので、一度に投げる件数を抑えて中断できるようにする。
// 10 件 × 述語 2 本で 1 往復およそ 1.2 秒。これくらい細かいと中止と進捗がすぐ効く。
const NG_AI_JUDGE_CHUNK = 10;
const normalizeNgAiRules = (raw: unknown): NgAiRule[] => {
  if (!Array.isArray(raw)) return [];
  const out: NgAiRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Partial<NgAiRule>;
    const predicates = Array.isArray(o.predicates)
      ? o.predicates.filter((p): p is string => typeof p === "string" && p.trim() !== "").slice(0, NG_AI_MAX_PREDICATES)
      : [];
    if (predicates.length === 0) continue;
    const threshold = typeof o.threshold === "number" && o.threshold > 0 && o.threshold <= 1 ? o.threshold : NG_AI_DEFAULT_THRESHOLD;
    out.push({
      id: typeof o.id === "string" && o.id ? o.id : `r${Date.now()}${out.length}`,
      predicates,
      threshold,
      disabled: o.disabled === true ? true : undefined,
      addedAt: typeof o.addedAt === "number" ? o.addedAt : 0,
    });
  }
  return out;
};
// 強調フィルタ (NGの逆): 指定ワード/ID/名前を強調表示
// titleOff: スレ一覧のタイトルには適用しない (ワードのみ意味を持つ)
// addedAt: 登録日時 (ms)。ID の自動削除に使う。導入前のエントリは持たない (= 対象外)
type HlEntry = { value: string; color?: string; disabled?: boolean; titleOff?: boolean; addedAt?: number };
type HighlightFilters = { words: (string | HlEntry)[]; ids: (string | HlEntry)[]; names: (string | HlEntry)[] };
type NgImageEntry = { hash: string; thumbnail: string; sourceUrl: string; addedAt: number; disabled?: boolean; threshold?: number };
type NgImageFilter = { entries: NgImageEntry[]; threshold: number };
const hammingDistanceB64 = (a: string, b: string): number => {
  if (!a || !b) return 999;
  try {
    const ba = atob(a);
    const bb = atob(b);
    if (ba.length !== bb.length) return 999;
    let dist = 0;
    for (let i = 0; i < ba.length; i++) {
      let xor = ba.charCodeAt(i) ^ bb.charCodeAt(i);
      while (xor) {
        dist += xor & 1;
        xor >>>= 1;
      }
    }
    return dist;
  } catch {
    return 999;
  }
};
const isImageHashBlocked = (hash: string, filter: NgImageFilter): boolean => {
  if (!hash) return false;
  for (const entry of filter.entries) {
    if (entry.disabled) continue;
    const threshold = entry.threshold ?? filter.threshold;
    if (hammingDistanceB64(hash, entry.hash) <= threshold) return true;
  }
  return false;
};
const ngVal = (e: string | NgEntry): string => typeof e === "string" ? e : e.value;
const ngEntryMode = (e: string | NgEntry): NgMode => typeof e === "string" ? "hide" : e.mode;
// NG バッジのクリックで回す順番と、その表示
const NG_MODE_CYCLE: NgMode[] = ["hide", "hide-images", "abone"];
const NG_MODE_LABELS: Record<NgMode, string> = { hide: "非表示", "hide-images": "画像", abone: "あぼーん" };
const NG_MODE_CLASSES: Record<NgMode, string> = { hide: "ng-mode-hide", "hide-images": "ng-mode-img", abone: "ng-mode-abone" };
const NG_MODE_HINTS: Record<NgMode, string> = {
  hide: "非表示 (レスごと消す)",
  "hide-images": "画像NG (画像だけ消す)",
  abone: "あぼーん (レス番を残して中身だけ消す)",
};
// あぼーんしたレスの本文・名前・日時の代わりに出す文字列
const ABONE_TEXT = "あぼーん";
// あぼーんを開いたときに出す「隠した理由」の NG 項目。長い正規表現は 1 行に収まるよう切る
const ngReasonValue = (value: string): string => {
  const chars = Array.from(value);
  return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : value;
};
const ngEntryExcludeNo1 = (e: string | NgEntry): boolean => typeof e === "string" ? false : (e.excludeNo1 ?? false);
const ngEntryDisabled = (e: string | NgEntry): boolean => typeof e === "string" ? false : (e.disabled ?? false);
const ngEntryMatch = (e: string | NgEntry): "partial" | "exact" => typeof e === "string" ? "partial" : (e.match ?? "partial");
const ngEntryChainId = (e: string | NgEntry): boolean => typeof e === "string" ? false : (e.chainId ?? false);
// 自分の書き込み (書き込み履歴にあるレス) にも効かせるか。既定は効かせない (「自分除外ON」)。
// 既定を「項目なし = 除外」にしたので、この機能より前に登録した NG も自分のレスには効かない。
const ngEntryIncludeOwn = (e: string | NgEntry): boolean => typeof e === "string" ? false : (e.includeOwn ?? false);
// 登録日時。NG ID 自動削除の導入より前に登録されたエントリは持たないので null を返す
// (= 自動削除の対象外。既存の登録を後付けの基準で消さないため)。
// 導入バージョンは docs/BRUSHUP_PLAN.md の [N17] 参照。
const ngEntryAddedAt = (e: string | NgEntry): number | null =>
  typeof e === "string" || typeof e.addedAt !== "number" ? null : e.addedAt;
// 強調フィルタの色プリセット (キーは CSS クラス .hl-c-<key> と対応)
const HIGHLIGHT_COLORS: { key: string; label: string }[] = [
  { key: "yellow", label: "黄" },
  { key: "orange", label: "橙" },
  { key: "green", label: "緑" },
  { key: "blue", label: "青" },
  { key: "pink", label: "桃" },
  { key: "purple", label: "紫" },
];
const HIGHLIGHT_COLOR_KEYS = new Set(HIGHLIGHT_COLORS.map((c) => c.key));
const hlVal = (e: string | HlEntry): string => typeof e === "string" ? e : e.value;
const hlColor = (e: string | HlEntry): string => {
  const c = typeof e === "string" ? undefined : e.color;
  return c && HIGHLIGHT_COLOR_KEYS.has(c) ? c : "yellow";
};
const hlDisabled = (e: string | HlEntry): boolean => typeof e === "string" ? false : (e.disabled ?? false);
const hlTitleOff = (e: string | HlEntry): boolean => typeof e === "string" ? false : (e.titleOff ?? false);
// 文字列形式 (旧データ) も含めて必ずオブジェクト形式に揃える (フラグを落とさず更新するため)
const hlAddedAt = (e: string | HlEntry): number | null => typeof e === "string" || typeof e.addedAt !== "number" ? null : e.addedAt;
const hlObj = (e: string | HlEntry): HlEntry => {
  const addedAt = hlAddedAt(e);
  return { value: hlVal(e), color: hlColor(e), disabled: hlDisabled(e), titleOff: hlTitleOff(e), ...(addedAt !== null ? { addedAt } : {}) };
};
const expiredHlIdValues = (ids: (string | HlEntry)[], days: number, now: number): string[] =>
  expiredIdValues(ids, days, now, hlAddedAt, hlVal);
type AuthConfig = {
  upliftEmail: string;
  upliftPassword: string;
  beEmail: string;
  bePassword: string;
  autoLoginBe: boolean;
  autoLoginUplift: boolean;
};
type ThreadTab = {
  threadUrl: string;
  title: string;
  // ロック中のタブは閉じる操作をすべて拒否し、セッション復元の設定に関係なく起動時に戻す
  locked?: boolean;
  // dat落ち (取得が 404)。タブのタイトルを灰色にするための印。タブと一緒に保存される
  // ので再起動しても灰色のままになり、取得が通ったら外れる (過去ログとして読めた場合も)。
  datOchi?: boolean;
};

// dat落ちの判定は 404 のときだけに絞る。core-fetch の FetchError::HttpStatus は
// "unexpected status: 404 Not Found" を返す。reqwest のエラー文には URL が入ることが
// あり、スレッドキー (unix 秒) に "404" を含む URL があるので、エラー文の単純な部分
// 一致だと一時的な通信エラーを dat落ちと誤判定してしまう。
const isNotFoundError = (msg: string): boolean => /unexpected status:\s*404\b/.test(msg);

// 文字参照は &#20994; のような数値のものも文字に直す。5ch は Shift_JIS に無い文字 (「刂」や
// 絵文字など) を数値の文字参照にして保存するので、直さないと書き込み後の自分のレスの照合で
// 送った本文と一致せず、[自分] の印が付かない。
const stripHtmlForMatch = (html: string): string =>
  decodeHtmlEntities(html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

// 5ch は Be ログイン中の書き込みに Be アイコン (sssp://img.5ch.io/ico/xxx.gif) を
// 本文の先頭へ差し込む。送信した本文側には無いので、自分のレスの照合ではこれを
// 落とした形でも比較する。
const stripBeIconPrefix = (text: string): string =>
  text.replace(/^sssp:\/\/\S+\.(?:gif|png|jpe?g)\s*/i, "");

// 書き込み後に自分のレスを本文で照合するときの部分一致ガード。完全一致が取れない
// 場合だけ使うフォールバックなので、短い文字列の包含 (他人の短文レスが自分の本文に
// 含まれるケース) は弾き、長さが十分あって かつ 近いものだけ自分のレスとみなす。
const MY_POST_MIN_PARTIAL_LEN = 8;
const MY_POST_MIN_PARTIAL_RATIO = 0.8;

// タップで開いた画像プレビューが、同じタップの click で閉じないようにする猶予。
const HOVER_PREVIEW_TAP_GRACE_MS = 400;
// レイアウト設定の保存で、IPC の応答をどこまで待つか。最小化中に投げた呼び出しは
// 応答が返らないことがあり、待ち続けると以降の保存がすべて止まってしまう。
const SAVE_LAYOUT_PREFS_TIMEOUT_MS = 5000;
const MIN_BOARD_PANE_PX = 160;
const MIN_THREAD_PANE_PX = 120;
const MIN_RESPONSE_PANE_PX = 360;
const MIN_RESPONSE_BODY_PX = 180;
const SPLITTER_PX = 6;
// 縦積み (narrow-layout) で分割線をドラッグしたときに、各ペインに残す最低の高さ。
// 横幅用の MIN_*_PANE_PX は軸が違って使えない。ヘッダ 1 行と項目が 2〜3 行
// 見える程度にして、残り (レス本文) にも同じだけ残す。
const MIN_NARROW_PANE_PX = 72;
// 本文の下に固定した書き込み欄の高さ (px)。固定時は名前欄やボタン類を本文の右の列に
// 置くので、最小値はその右の列が一通り収まる高さ。
const COMPOSE_RESULT_TRANSIENT_MS = 4000;
const MIN_COMPOSE_DOCK_PX = 160;
const DEFAULT_COMPOSE_DOCK_PX = 200;
const DEFAULT_BOARD_PANE_PX = 220;
const DEFAULT_THREAD_PANE_PX = 420;
const DEFAULT_RESPONSE_TOP_RATIO = 42;
const LAYOUT_PREFS_KEY = "desktop.layoutPrefs.v1";
const MIN_COL_WIDTH = 16;
const DEFAULT_COL_WIDTHS: Record<string, number> = {
  fetched: 18,
  id: 36,
  datNumber: 80,
  res: 42,
  read: 36,
  unread: 36,
  lastFetch: 120,
  speed: 54,
  since: 104,
};
const COL_RESIZE_HANDLE_PX = 5;
type ThreadColKey = "fetched" | "id" | "datNumber" | "title" | "res" | "read" | "unread" | "lastFetch" | "speed" | "since";
type ToggleableThreadColKey = "fetched" | "id" | "datNumber" | "title" | "res" | "read" | "unread" | "lastFetch" | "speed" | "since";
const DEFAULT_THREAD_COL_ORDER: ThreadColKey[] = ["fetched", "id", "title", "res", "read", "unread", "lastFetch", "speed", "since", "datNumber"];
const THREAD_COL_LABELS: Record<ThreadColKey, string> = {
  fetched: "!",
  id: "番号",
  datNumber: "dat番号",
  title: "タイトル",
  res: "レス",
  read: "既読",
  unread: "新着",
  lastFetch: "最終取得",
  speed: "勢い",
  since: "作成日時",
};
const DEFAULT_COL_VISIBLE: Record<ToggleableThreadColKey, boolean> = { fetched: true, id: true, datNumber: true, title: true, res: true, read: true, unread: true, lastFetch: true, speed: true, since: true };
type GestureActionId =
  | "none"
  | "prevTab"
  | "nextTab"
  | "closeTab"
  | "reloadThread"
  | "reloadAllTabs"
  | "reloadThreadList"
  | "purgeCache"
  | "scrollTop"
  | "scrollBottom"
  | "toggleDark"
  | "openSettings"
  | "toggleThumbMask"
  | "closeOtherTabs"
  | "closeTabsRight"
  | "closeTabsLeft"
  | "closeAllTabs";
const GESTURE_ACTIONS: { id: GestureActionId; label: string }[] = [
  { id: "none", label: "なし" },
  { id: "prevTab", label: "前のタブ" },
  { id: "nextTab", label: "次のタブ" },
  { id: "closeTab", label: "タブを閉じる" },
  { id: "closeOtherTabs", label: "他のタブを閉じる" },
  { id: "closeTabsRight", label: "右側のタブを閉じる" },
  { id: "closeTabsLeft", label: "左側のタブを閉じる" },
  { id: "closeAllTabs", label: "すべてのタブを閉じる" },
  { id: "reloadThread", label: "スレッド更新" },
  { id: "reloadAllTabs", label: "全タブ更新" },
  { id: "reloadThreadList", label: "スレッド一覧を更新" },
  { id: "purgeCache", label: "キャッシュから削除" },
  { id: "scrollTop", label: "先頭へスクロール" },
  { id: "scrollBottom", label: "末尾へスクロール" },
  { id: "toggleDark", label: "ダークモード切替" },
  { id: "openSettings", label: "設定を開く" },
  { id: "toggleThumbMask", label: "サムネイルをマスク切替" },
];
const GESTURE_PATTERNS: { key: string; label: string }[] = [
  { key: "left", label: "←" },
  { key: "right", label: "→" },
  { key: "up", label: "↑" },
  { key: "down", label: "↓" },
  { key: "up,down", label: "↑↓" },
  { key: "down,up", label: "↓↑" },
  { key: "left,right", label: "←→" },
  { key: "right,left", label: "→←" },
  { key: "down,right", label: "↓→" },
  { key: "down,left", label: "↓←" },
  { key: "up,right", label: "↑→" },
  { key: "up,left", label: "↑←" },
];
const DEFAULT_GESTURE_BINDINGS: Record<string, GestureActionId> = {
  left: "prevTab",
  right: "nextTab",
  down: "reloadThread",
  up: "scrollTop",
  "up,down": "scrollBottom",
  "down,right": "closeTab",
  "down,left": "reloadThreadList",
};
// ON/OFF を切り替えられるショートカット。修飾キー無しで発火して通常操作 (単語選択のダブルクリックなど)
// と衝突しうるものだけを対象にする。Ctrl 系は誤爆しにくいので固定。
type ToggleableShortcutId = "dblclick-quote" | "key-r-quote" | "key-f-search" | "key-g-websearch" | "key-n-ng" | "key-h-highlight" | "key-a-autoscroll" | "key-arrow-refs" | "key-delete-back";
const TOGGLEABLE_SHORTCUT_IDS: ToggleableShortcutId[] = ["dblclick-quote", "key-r-quote", "key-f-search", "key-g-websearch", "key-n-ng", "key-h-highlight", "key-a-autoscroll", "key-arrow-refs", "key-delete-back"];
// レス行のダブルクリックに割り当てる動作。既定は従来どおり引用して書き込み。
type DblClickAction = "quote" | "read-marker";
const DBL_CLICK_ACTIONS: DblClickAction[] = ["quote", "read-marker"];
const COMPOSE_PREFS_KEY = "desktop.composePrefs.v1";
const NAME_HISTORY_KEY = "desktop.nameHistory.v1";
const BOARD_NAMES_KEY = "desktop.boardNames.v1";
const BOOKMARK_KEY = "desktop.bookmarks.v1";
const BOARD_CACHE_KEY = "desktop.boardCategories.v1";
const EXPANDED_CATS_KEY = "desktop.expandedCategories.v1";
const EX0CH_ENABLED_KEY = "desktop.ex0chEnabled.v1";
const KENMO_ENABLED_KEY = "desktop.kenmoEnabled.v1";
const EDDIBB_ENABLED_KEY = "desktop.eddibbEnabled.v1";
const LANDING_PAGE_URL = "https://ember-5ch.pages.dev";
const BUY_ME_A_COFFEE_URL = "https://buymeacoffee.com/votepurchase";
const BOARD_TREE_SCROLL_KEY = "desktop.boardTreeScrollTop.v1";
const BOARD_PANE_TAB_KEY = "desktop.boardPaneTab.v1";
const FAV_RECENT_EXPANDED_KEY = "desktop.favRecentExpanded.v1";
const FAV_RECENT_POSTED_EXPANDED_KEY = "desktop.favRecentPostedExpanded.v1";
const FAV_THREADS_SCROLL_KEY = "desktop.favThreadsScrollTop.v1";
const SCROLL_POS_KEY = "desktop.scrollPositions.v1";
const NEW_THREAD_SIZE_KEY = "desktop.newThreadDialogSize.v1";
const NEW_THREAD_POS_KEY = "desktop.newThreadDialogPos.v1";
const NEW_THREAD_DEFAULT_SIZE = { w: 520, h: 420 };
const THREAD_FETCH_TIMES_KEY = "desktop.threadFetchTimes.v1";
const WINDOW_STATE_KEY = "desktop.windowState.v1";
const SEARCH_HISTORY_KEY = "desktop.searchHistory.v1";
const MY_POSTS_KEY = "desktop.myPosts.v1";
// 書き込み履歴を残さない (既定オフ = 残す)。オンの間は新しい書き込みを記録しないので、
// そのレスには [自分] マーカーも付かなくなる。既に溜まっている分はそのまま残る。
const MY_POST_RECORD_DISABLED_KEY = "desktop.myPostRecordDisabled.v1";
// 通知の「ここまで確認済み」境界。スレURL -> レス番号。単調増加なので、これだけで
// 重複通知を防げる (通知済みレスの集合を持たなくてよい)。
const NOTIFY_STATE_KEY = "desktop.notifyState.v1";
const THREAD_TABS_KEY = "desktop.threadTabs.v1";
const RECENT_OPENED_THREADS_KEY = "desktop.recentOpenedThreads.v1";
const RECENT_POSTED_THREADS_KEY = "desktop.recentPostedThreads.v1";
const THREAD_SORT_PERSIST_KEY = "desktop.threadSortPersistEnabled.v1";
const THREAD_SORT_PREFS_KEY = "desktop.threadSortPrefs.v1";
// スレ一覧のソートは「今どの一覧を見ているか」(scope) ごとに覚える。板は同名・別URLが
// あるので板名ではなく URL、お気に入りなどのフィルタは "@" 始まりの固定名を鍵にする。
// fallback は板ごとに覚えるようになる前の、全体で 1 つだったソート。まだ記憶のない
// 一覧の初期値としてそのまま引き継ぐ。
type ThreadSortKey = "fetched" | "id" | "datNumber" | "title" | "res" | "got" | "new" | "lastFetch" | "speed" | "since";
type ThreadSortPref = { key: ThreadSortKey; asc: boolean };
type ThreadSortStore = { fallback: ThreadSortPref | null; scopes: Record<string, ThreadSortPref & { at: number }> };
const THREAD_SORT_KEYS: readonly ThreadSortKey[] = ["fetched", "id", "datNumber", "title", "res", "got", "new", "lastFetch", "speed", "since"];
const DEFAULT_THREAD_SORT: ThreadSortPref = { key: "id", asc: true };
// 板を開くたびに 1 件増えるので上限を決めておく。超えたら使っていない順に捨てる。
const THREAD_SORT_SCOPE_LIMIT = 50;

const isThreadSortKey = (v: unknown): v is ThreadSortKey =>
  typeof v === "string" && (THREAD_SORT_KEYS as readonly string[]).includes(v);

const readThreadSortStore = (): ThreadSortStore => {
  const empty: ThreadSortStore = { fallback: null, scopes: {} };
  try {
    const raw = localStorage.getItem(THREAD_SORT_PREFS_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as {
      key?: unknown;
      asc?: unknown;
      fallback?: { key?: unknown; asc?: unknown } | null;
      scopes?: Record<string, { key?: unknown; asc?: unknown; at?: unknown } | null>;
    };
    // 旧形式 (全体で 1 つ) は fallback として読む
    if (!parsed.scopes && isThreadSortKey(parsed.key)) {
      return { fallback: { key: parsed.key, asc: parsed.asc !== false }, scopes: {} };
    }
    const store: ThreadSortStore = {
      fallback:
        parsed.fallback && isThreadSortKey(parsed.fallback.key)
          ? { key: parsed.fallback.key, asc: parsed.fallback.asc !== false }
          : null,
      scopes: {},
    };
    for (const [scope, pref] of Object.entries(parsed.scopes ?? {})) {
      if (!scope || !pref || !isThreadSortKey(pref.key)) continue;
      store.scopes[scope] = { key: pref.key, asc: pref.asc !== false, at: typeof pref.at === "number" ? pref.at : 0 };
    }
    return store;
  } catch (e) {
    console.warn("desktop.threadSortPrefs.v1 read failed", e);
    return empty;
  }
};

const saveThreadSortPref = (scope: string, pref: ThreadSortPref) => {
  if (!scope) return;
  try {
    const store = readThreadSortStore();
    store.scopes[scope] = { ...pref, at: Date.now() };
    const kept = Object.entries(store.scopes)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, THREAD_SORT_SCOPE_LIMIT);
    localStorage.setItem(
      THREAD_SORT_PREFS_KEY,
      JSON.stringify({ fallback: store.fallback, scopes: Object.fromEntries(kept) }),
    );
  } catch (e) {
    console.warn("desktop.threadSortPrefs.v1 save failed", e);
  }
};
const AUTO_REFRESH_PERSIST_KEY = "desktop.autoRefreshPersistEnabled.v1";
const AUTO_REFRESH_ENABLED_KEY = "desktop.autoRefreshEnabled.v1";
const POST_LOG_PREFS_KEY = "desktop.postLogPrefs.v1";
const THREAD_CATEGORIES_KEY = "desktop.threadCategories.v2";
const DISMISSED_UPDATE_VERSION_KEY = "desktop.dismissedUpdateVersion.v1";
const NG_ID_EXPIRE_DAYS_KEY = "desktop.ngIdExpireDays.v1";
// NG になったレスへ安価を打ったレスも連鎖して NG にする (既定オフ) と、そのモード。
// 以前はあぼーん固定だったので、既定値はあぼーんのまま互換を保つ。
const NG_CHAIN_REPLIES_KEY = "desktop.ngChainReplies.v1";
const NG_CHAIN_REPLIES_MODE_KEY = "desktop.ngChainRepliesMode.v1";
// NG を登録するときの既定の動作。NG パネルの選択欄の初期値で、レス番号メニューや
// 選択中の N キーなど、選択欄を通らない登録もこれで登録する。
const NG_DEFAULT_MODE_KEY = "desktop.ngDefaultMode.v1";
// 選択中の N / H キーで登録する文字列の上限。うっかり段落ごと選んだまま押したときに
// 長い NG ワードが入らないようにする。
const SELECTION_REGISTER_MAX_LEN = 100;
// スレ内で N レス以上書いた ID を自動 NG にする閾値 (0 = 無効) と、そのモード。
// 5ch の ID は日替わりなので NG リストには入れず、開いているスレの中だけで効かせる。
const NG_ID_POST_COUNT_KEY = "desktop.ngIdPostCount.v1";
// NG フィルタの「ワード」をスレ一覧のスレタイにも当てるか。以前は常に当てていたので既定オン。
const NG_WORDS_IN_THREAD_LIST_KEY = "desktop.ngWordsInThreadList.v1";
const NG_ID_POST_COUNT_MODE_KEY = "desktop.ngIdPostCountMode.v1";
// 同じ本文の連投 (ID を変えて同じ文を貼る荒らし) を自動 NG にするか。"" = 無効 (既定)。
// ID 連投と同じく NG リストには入れず、開いているスレの中だけで効かせる。
const NG_DUP_BODY_MODE_KEY = "desktop.ngDupBodyMode.v1";
// 曖昧 NG (AI ルール) の定義
const NG_AI_RULES_KEY = "desktop.ngAiRules.v1";
// 判定器が導入済みかを覚えておく。起動直後に Tauri へ問い合わせるまでの間タブが
// 出たり消えたりしないように、前回の結果を同期的に読めるところへ置く。
const NG_AI_READY_KEY = "desktop.ngAiReady.v1";
// スレを開いたときに自動で判定するか (既定オフ。1000 レスで 2 分かかるので勝手に走らせない)
const NG_AI_AUTO_KEY = "desktop.ngAiAuto.v1";
// 強調 ID の自動削除日数 (NG ID と同じ選択肢・同じ判定)。
const HL_ID_EXPIRE_DAYS_KEY = "desktop.hlIdExpireDays.v1";
// UI 全体の表示倍率。WebView 自体のズームなので px 指定のままでも全部が拡大され、
// ペインのドラッグなどの座標計算もずれない。タッチ端末では指に対して UI が
// 小さすぎるという要望への対応で、機種ごとに適正値が違うため段階から選ばせる。
const UI_ZOOM_KEY = "desktop.uiZoom.v1";
// 3 ペインを縦に積む閾値 (px)。UI サイズを上げると CSS ピクセル上の幅が縮むので、
// window.innerWidth をそのまま比べると画面が狭くなくても縦積みになってしまう。
// 倍率を掛け戻すと倍率 1 のときの幅に戻るので、それで判定する。
const NARROW_LAYOUT_MAX_WIDTH = 980;
// 川型は自分で選ぶレイアウトなので、3 列が収まる幅 (各ペインの最小幅の合計 約652px) が
// あるうちは縦積みにしない。OS の拡大率が高い環境では、最大化しても 980px を下回る。
const NARROW_LAYOUT_MAX_WIDTH_RIVER = 700;
const UI_ZOOM_OPTIONS: { value: number; label: string }[] = [
  { value: 0.8, label: "最小" },
  { value: 0.9, label: "小" },
  { value: 1, label: "標準" },
  { value: 1.25, label: "大" },
  { value: 1.5, label: "特大" },
];
// タブの幅。文字サイズ設定 (板 / スレ / レス) はタブには効かないので別に持つ。
// "narrow" は max-width と padding と文字サイズをまとめて詰めるので、
// 「フォントを小さく」「枠を狭く」のどちらの要望もこれ一つで足りる。
// タブ一覧の幅。開く位置の計算と CSS で同じ値を使う。
const TAB_LIST_WIDTH = 280;
const TAB_WIDTH_KEY = "desktop.tabWidth.v1";
type TabWidthPref = "normal" | "narrow";
const TAB_WIDTH_OPTIONS: { value: TabWidthPref; label: string }[] = [
  { value: "normal", label: "標準" },
  { value: "narrow", label: "狭い" },
];
// タブの多段表示。オンにするとタブバーを折り返して複数段に並べる。既定はオフ
// (従来どおりの 1 段横スクロール)。段数は CSS 側で 3 段までに抑えて、それ以上は
// タブバーの中を縦スクロールにしている — 無制限にするとタブが増えたときに
// タブバーだけでレス欄を押し潰してしまう。
const TAB_MULTI_ROW_KEY = "desktop.tabMultiRow.v1";
// タブ幅を揃える。既定ではタブの幅はスレタイの長さで決まるので、プロポーショナル
// フォント (MS P ゴシックなど) では段ごとに切れ目の位置がずれて、多段表示だと
// 右端が揃わない。オンにすると幅を固定して縦に揃える。等幅フォント (MS ゴシック)
// でも、スレタイの文字数が違えば幅は揃わないので、フォントに関係なく効かせる。
const TAB_UNIFORM_WIDTH_KEY = "desktop.tabUniformWidth.v1";
// 多段タブの段数。タブバーの下端をドラッグして変えられる。1 段を下回ると多段の
// 意味がなく、増やしすぎるとタブバーだけでレス欄を押し潰すので上下に止めを置く。
const MIN_TAB_ROWS = 1;
const MAX_TAB_ROWS = 8;
const DEFAULT_TAB_ROWS = 3;
// タッチ操作モード。タブレットにはカーソルが無いので、タップで合成される
// mouseover の直後に mouseout が来て、ポップアップが開いた瞬間に閉じる。
// on にするとホバー由来の開閉を止め、タップで開いてタップで閉じる形になる。
const TOUCH_MODE_KEY = "desktop.touchMode.v1";
type TouchModePref = "auto" | "on" | "off";
const TOUCH_MODE_OPTIONS: { value: TouchModePref; label: string }[] = [
  { value: "auto", label: "自動" },
  { value: "on", label: "常にオン" },
  { value: "off", label: "常にオフ" },
];
// 自動判定でマウス操作へ戻す条件。タップの直後には合成マウスイベントが来るので、
// 直前のタッチからの経過時間と、実際にカーソルが動いたかの両方を見て往復を防ぐ。
const MOUSE_TAKEOVER_QUIET_MS = 2000;
const MOUSE_TAKEOVER_MOVES = 3;
const MOUSE_TAKEOVER_DISTANCE = 24;
// スレ一覧フィルタ (お気に入り / 最近開いた / 最近書き込んだ) の選択状態。
// "" は「フィルタなし = 板のスレ一覧」。dat落ちキャッシュは板依存で起動時に
// 再取得が要るため対象外。
const THREAD_FILTER_MODE_KEY = "desktop.threadFilterMode.v1";
const RESPONSE_SEARCH_MODE_KEY = "desktop.responseSearchMode.v1";
// localStorage に置いていた UI 状態のうち、ユーザーが手で開いて書き換えたり
// 消したりしたくなるものは data/<file>.json を実体にする。localStorage 側は
// 同期的に読める副本として残し (Tauri なしのスモークテストもこれで動く)、
// 起動時に bootstrapUiJson() がファイルの内容を流し込む。
const UI_JSON_FILES: Record<string, string> = {
  [BOARD_NAMES_KEY]: "board_names",
  [NAME_HISTORY_KEY]: "name_history",
  [COMPOSE_PREFS_KEY]: "compose_prefs",
  [BOOKMARK_KEY]: "bookmarks",
  [MY_POSTS_KEY]: "my_posts",
  [NOTIFY_STATE_KEY]: "notify_state",
  [THREAD_CATEGORIES_KEY]: "thread_categories",
  [SEARCH_HISTORY_KEY]: "search_history",
  [RECENT_OPENED_THREADS_KEY]: "recent_opened_threads",
  [RECENT_POSTED_THREADS_KEY]: "recent_posted_threads",
  [THREAD_TABS_KEY]: "thread_tabs",
  [NG_AI_RULES_KEY]: "ng_ai_rules",
};
// 旧バージョンの localStorage から data/*.json へ移し終えたかどうか。移行前は
// ファイルが無くても localStorage を残すが、移行後にファイルが無ければ
// 「ユーザーが消した」とみなして副本も落とす。
const UI_JSON_MIGRATED_KEY = "desktop.uiJsonMigrated.v1";
// 1 項目ずつファイルにするほどでもない設定は data/settings.json にまとめる。
// フィールド名 -> localStorage キー。localStorage 側は文字列だが、ファイル側は
// 真偽値・数値・オブジェクトとして書き出すので、そのまま読んで書き換えられる。
const UI_JSON_SETTINGS_FILE = "settings";
const UI_JSON_SETTINGS_FIELDS: Record<string, string> = {
  threadSortPersistEnabled: THREAD_SORT_PERSIST_KEY,
  autoRefreshPersistEnabled: AUTO_REFRESH_PERSIST_KEY,
  postLogPrefs: POST_LOG_PREFS_KEY,
  myPostRecordDisabled: MY_POST_RECORD_DISABLED_KEY,
  ngIdExpireDays: NG_ID_EXPIRE_DAYS_KEY,
  ngChainReplies: NG_CHAIN_REPLIES_KEY,
  ngChainRepliesMode: NG_CHAIN_REPLIES_MODE_KEY,
  ngDefaultMode: NG_DEFAULT_MODE_KEY,
  ngIdPostCount: NG_ID_POST_COUNT_KEY,
  ngWordsInThreadList: NG_WORDS_IN_THREAD_LIST_KEY,
  ngIdPostCountMode: NG_ID_POST_COUNT_MODE_KEY,
  ngDupBodyMode: NG_DUP_BODY_MODE_KEY,
  hlIdExpireDays: HL_ID_EXPIRE_DAYS_KEY,
  ex0chEnabled: EX0CH_ENABLED_KEY,
  kenmoEnabled: KENMO_ENABLED_KEY,
  eddibbEnabled: EDDIBB_ENABLED_KEY,
  aiPrefs: AI_PREFS_KEY,
  uiZoom: UI_ZOOM_KEY,
  tabWidth: TAB_WIDTH_KEY,
  tabUniformWidth: TAB_UNIFORM_WIDTH_KEY,
  tabMultiRow: TAB_MULTI_ROW_KEY,
  touchMode: TOUCH_MODE_KEY,
};
// settings.json は core-store が空の {} を作るので、UI_JSON_MIGRATED_KEY とは
// 別の印が要る。これが無い間はファイルにフィールドが無くても localStorage を消さない。
const UI_JSON_SETTINGS_MIGRATED_KEY = "desktop.uiJsonSettingsMigrated.v1";
// layout_prefs.json へ書き出し終えたかどうか。これが立っている状態でファイルが
// 無ければ「ユーザーが data フォルダごと消した」とみなし、localStorage の副本も
// 落とす (消したのにツールバーの表示状態が戻らない、という報告があった)。
const LAYOUT_PREFS_MIGRATED_KEY = "desktop.layoutPrefsMigrated.v1";
// NG ID 自動削除の選択肢 (日数)。0 = 無効 (既定)。5ch の ID は日替わりなので
// NG ID だけが際限なく溜まる。ワード / 名前は恒久的なものなので対象外。
const NG_ID_EXPIRE_DAY_OPTIONS = [0, 1, 3, 7, 30];
// 連投 ID 自動 NG のレス数しきい値 (0 = 無効)。「以上」判定。
const NG_ID_POST_COUNT_OPTIONS = [0, 3, 5, 10, 20, 30, 50];
const NG_DAY_MS = 86400000;
// 残り時間の表示。1 日未満は時間表示にする (1日設定だと「残り1日」のまま
// 変化せず、あとどれくらいで消えるか分からないため)。
// 切り上げなので実際の残り時間を下回らない = 「消えるまで最大このくらい」と読める。
const formatNgExpiresIn = (remainingMs: number): string => {
  if (remainingMs <= 0) return "期限切れ";
  if (remainingMs < 3600000) return "残り1時間未満";
  if (remainingMs < NG_DAY_MS) return `残り${Math.ceil(remainingMs / 3600000)}時間`;
  return `残り${Math.ceil(remainingMs / NG_DAY_MS)}日`;
};
const formatNgAddedAt = (ts: number): string => {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
// 期限切れの NG ID の value 一覧。addedAt を持たない (= 旧バージョンで登録された)
// エントリは対象外。
// 強調 ID も同じ判定を使う (エントリ型が違うので addedAt / value の取り出しを差し替える)。
const expiredIdValues = <T,>(ids: T[], days: number, now: number, addedAtOf: (e: T) => number | null, valOf: (e: T) => string): string[] => {
  if (days <= 0) return [];
  const cutoff = now - days * NG_DAY_MS;
  return ids
    .filter((e) => {
      const added = addedAtOf(e);
      return added !== null && added <= cutoff;
    })
    .map(valOf);
};
const expiredNgIdValues = (ids: (string | NgEntry)[], days: number, now: number): string[] =>
  expiredIdValues(ids, days, now, ngEntryAddedAt, ngVal);

type ThreadCategory = {
  keyword: string;
  color: string;
  enabled: boolean;
};

const sanitizeThreadCategoryColor = (c: unknown): string => {
  if (typeof c === "string" && HIGHLIGHT_COLOR_KEYS.has(c)) return c;
  return "yellow";
};

const sanitizeThreadCategoryList = (raw: unknown): ThreadCategory[] => {
  if (!Array.isArray(raw)) return [];
  const out: ThreadCategory[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const keyword = typeof rec.keyword === "string" ? rec.keyword.trim() : "";
    if (!keyword || seen.has(keyword)) continue;
    out.push({
      keyword,
      color: sanitizeThreadCategoryColor(rec.color),
      enabled: rec.enabled === false ? false : true,
    });
    seen.add(keyword);
  }
  return out;
};

// keyword は `/regex/flags` 形式なら正規表現、それ以外は部分一致 (大文字小文字無視)
const buildThreadCategoryMatcher = (keyword: string): ((title: string) => boolean) | null => {
  const trimmed = keyword.trim();
  if (!trimmed) return null;
  const regexMatch = trimmed.match(/^\/(.+)\/([a-z]*)$/i);
  if (regexMatch) {
    try {
      const flags = regexMatch[2].includes("i") ? regexMatch[2] : regexMatch[2] + "i";
      const re = new RegExp(regexMatch[1], flags);
      return (title: string) => re.test(title);
    } catch (e) {
      console.warn("threadCategory: invalid regex", trimmed, e);
      return null;
    }
  }
  const lower = trimmed.toLowerCase();
  return (title: string) => title.toLowerCase().includes(lower);
};
const MAX_SEARCH_HISTORY = 20;
const MAX_RECENT_THREADS = 100;
const MENU_EDGE_PADDING = 8;

type ResizeDragState =
  | { mode: "board-thread"; startX: number; startBoardPx: number; startThreadPx: number }
  | { mode: "thread-response"; startX: number; startBoardPx: number; startThreadPx: number }
  | { mode: "response-rows"; startY: number; startThreadPx: number; responseLayoutHeight: number }
  // 縦積みのときの板一覧 / スレ一覧の高さ。startHeightPx は保存値ではなく実測値
  // (未調整なら CSS の 30vh / 40vh が出ている) を起点にする。
  | { mode: "narrow-board"; startY: number; startHeightPx: number; maxHeightPx: number }
  | { mode: "narrow-thread"; startY: number; startHeightPx: number; maxHeightPx: number }
  | { mode: "compose-dock"; startY: number; startHeightPx: number; maxHeightPx: number }
  | { mode: "tab-rows"; startY: number; startRows: number; rowHeightPx: number }
  | { mode: "col-resize"; colKey: string; startX: number; startWidth: number; reverse: boolean };
type PaneLayoutMode = "classic" | "river";
// ヘッダのドラッグで移動できるパネル (NGフィルタ / スレ一覧NGワード / 画像NG / レス分類 / AIルール)
type DraggablePanelKey = "ng" | "threadNg" | "ngImage" | "threadCategory" | "ngAi";

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

// 板 / スレ / レスの文字サイズ。既定は 12px で、ペインに乗せた --fs-delta
// (この値 - 12px) を CSS 側の calc(Npx + var(--fs-delta)) が受ける加算方式。
// MIN / MAX は「スピナーの ▲▼」と「右クリックの文字サイズ拡大 / 縮小」が
// 止まる位置。数値入力への打ち込みは昔から上限なしで通っていて、それを使って
// いる人がいるかもしれないので、打ち込みの上限は設けない (従来どおり)。
const PANE_FONT_SIZE_MIN = 8;
const PANE_FONT_SIZE_MAX = 32;
// 打ち込みで壊れる入力だけ受け止める。箱を空にすると Number("") が 0 になり
// --fs-delta が -12px、一番小さい calc(8px + var(--fs-delta)) が負の
// font-size になって宣言ごと無効化され、ペインの文字が親から継いだ大きさへ
// 飛ぶ。空欄と NaN は既定へ戻し、残りは一番小さい指定が負にならない 5px で
// 下支えする (タブの文字サイズが `|| 11` で同じことをしている)。
const sanitizePaneFontSize = (raw: string) => {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 12;
  return Math.max(n, 5);
};
const upsertRecentThread = (list: RecentThread[], entry: RecentThread): RecentThread[] =>
  [entry, ...list.filter((item) => item.threadUrl !== entry.threadUrl)].slice(0, MAX_RECENT_THREADS);
// 最近開いた / 書き込んだスレをスレ一覧に表示している間の記録。押した行が先頭へ飛んで
// 見ていた位置を見失わないよう、記録済みのスレは位置を変えずに日時だけ進める。
// 新しい順への並べ直しは、次に一覧を開いたときと更新したときに sortRecentThreads で行う。
// 履歴に無いスレは先頭に足し、溢れたら一番古いものを落とす (末尾が一番古いとは限らない)。
const touchRecentThreadInPlace = (list: RecentThread[], entry: RecentThread): RecentThread[] => {
  const idx = list.findIndex((item) => item.threadUrl === entry.threadUrl);
  if (idx >= 0) return list.map((item, i) => (i === idx ? entry : item));
  let rest = list;
  if (rest.length >= MAX_RECENT_THREADS) {
    let oldest = 0;
    rest.forEach((item, i) => { if (item.updatedAt < rest[oldest].updatedAt) oldest = i; });
    rest = rest.filter((_, i) => i !== oldest);
  }
  return [entry, ...rest].slice(0, MAX_RECENT_THREADS);
};
// 新しい順 (安定ソートなので同時刻は今の並びのまま)。
const sortRecentThreads = (list: RecentThread[]): RecentThread[] =>
  [...list].sort((a, b) => b.updatedAt - a.updatedAt);
const sameThreadOrder = (a: RecentThread[], b: RecentThread[]) =>
  a.length === b.length && a.every((t, i) => t.threadUrl === b[i].threadUrl);
const clampMenuPosition = (x: number, y: number, width: number, height: number) => ({
  x: clamp(x, MENU_EDGE_PADDING, Math.max(MENU_EDGE_PADDING, window.innerWidth - width - MENU_EDGE_PADDING)),
  y: clamp(y, MENU_EDGE_PADDING, Math.max(MENU_EDGE_PADDING, window.innerHeight - height - MENU_EDGE_PADDING)),
});
const clampFloatingPosition = (x: number, y: number, w: number, h: number) => ({
  x: clamp(x, 0, Math.max(0, window.innerWidth - w)),
  y: clamp(y, 0, Math.max(0, window.innerHeight - h)),
});
// メニューを実測サイズで再クランプ — clampMenuPosition に渡す推定サイズより実際が
// 大きいと下端・右端が画面外に出て見切れるため、マウント直後に実寸で測り直して寄せる。
function useMenuReclamp<T extends { x: number; y: number }>(
  menu: T | null,
  setMenu: Dispatch<SetStateAction<T | null>>,
  ref: { current: HTMLElement | null },
) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!menu || !el) return;
    const maxTop = Math.max(MENU_EDGE_PADDING, window.innerHeight - el.offsetHeight - MENU_EDGE_PADDING);
    const maxLeft = Math.max(MENU_EDGE_PADDING, window.innerWidth - el.offsetWidth - MENU_EDGE_PADDING);
    if (menu.y <= maxTop && menu.x <= maxLeft) return;
    setMenu((m) => (m ? { ...m, x: Math.min(m.x, maxLeft), y: Math.min(m.y, maxTop) } : m));
  }, [menu, setMenu, ref]);
}
const isTauriRuntime = () =>
  typeof window !== "undefined" && Boolean((globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

// 名前欄のように 1 打鍵ごとに変わる状態があるので、ファイル書き込みはキー単位で
// まとめる。読書位置の保存と同じ間隔にし、離脱時は flushUiJson() で取りこぼさない。
const UI_JSON_WRITE_DELAY_MS = 300;
const uiJsonPending = new Map<string, string>();
const uiJsonTimers = new Map<string, number>();

const cancelUiJsonWrite = (file: string) => {
  const timer = uiJsonTimers.get(file);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    uiJsonTimers.delete(file);
  }
  uiJsonPending.delete(file);
};

// 保留中の書き込みを実行する。file を省略すると全件。
const flushUiJson = (file?: string) => {
  for (const target of file ? [file] : [...uiJsonPending.keys()]) {
    const payload = uiJsonPending.get(target);
    cancelUiJsonWrite(target);
    if (payload === undefined) continue;
    void invoke("save_ui_json", { name: target, json: payload }).catch((e) => {
      console.warn(`save_ui_json ${target} failed`, e);
    });
  }
};

// 設定の初期化で localStorage と data/*.json を消したあと、リロードまでの間に
// 保留中の書き込みが走ると設定が書き戻ってしまう。初期化を始めたら以降は捨てる。
let uiJsonSuspended = false;
const suspendUiJsonWrites = () => {
  uiJsonSuspended = true;
  for (const file of [...uiJsonTimers.keys()]) cancelUiJsonWrite(file);
  uiJsonPending.clear();
};

const scheduleUiJsonWrite = (file: string, payload: string) => {
  if (uiJsonSuspended) return;
  cancelUiJsonWrite(file);
  uiJsonPending.set(file, payload);
  uiJsonTimers.set(file, window.setTimeout(() => flushUiJson(file), UI_JSON_WRITE_DELAY_MS));
};

// UI 状態を localStorage と data/<file>.json の両方へ書く。ファイル側は非同期かつ
// デバウンスされるので、同期的に読む既存コードのために localStorage も必ず更新する。
const saveUiJson = (key: string, payload: string) => {
  try {
    localStorage.setItem(key, payload);
  } catch (e) {
    console.warn(`failed to save ${key}`, e);
  }
  const file = UI_JSON_FILES[key];
  if (!file || !isTauriRuntime()) return;
  scheduleUiJsonWrite(file, payload);
};

// data/settings.json に入る設定を 1 項目書き換える。ファイルは全項目まとめて
// 書き直すので、localStorage を更新してから全フィールドを集め直す。
const saveUiSetting = (key: string, payload: string) => {
  try {
    localStorage.setItem(key, payload);
  } catch (e) {
    console.warn(`failed to save ${key}`, e);
  }
  if (!isTauriRuntime()) return;
  const merged: Record<string, unknown> = {};
  for (const [field, storageKey] of Object.entries(UI_JSON_SETTINGS_FIELDS)) {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(storageKey);
    } catch (e) {
      console.warn(`failed to read ${storageKey}`, e);
    }
    if (raw === null) continue;
    try {
      merged[field] = JSON.parse(raw);
    } catch {
      // 真偽値でも数値でもない素の文字列。そのまま持たせる。
      merged[field] = raw;
    }
  }
  scheduleUiJsonWrite(UI_JSON_SETTINGS_FILE, JSON.stringify(merged));
};

// UI 状態を localStorage と data/<file>.json の両方から消す。
const removeUiJson = (key: string) => {
  try {
    localStorage.removeItem(key);
  } catch (e) {
    console.warn(`failed to remove ${key}`, e);
  }
  const file = UI_JSON_FILES[key];
  if (!file || !isTauriRuntime()) return;
  cancelUiJsonWrite(file);
  void invoke("delete_ui_json", { name: file }).catch((e) => {
    console.warn(`delete_ui_json ${file} failed`, e);
  });
};

// data/<file>.json の内容を localStorage へ流し込む。App を描画する前に
// main.tsx から呼ぶので、以降は既存の同期的な localStorage 読み出しが
// そのままファイルの内容を見ることになる。
export async function bootstrapUiJson(): Promise<void> {
  if (!isTauriRuntime()) return;
  // WebView の再読み込みやアプリ終了でデバウンス待ちの書き込みを落とさない。
  window.addEventListener("pagehide", () => flushUiJson());
  window.addEventListener("beforeunload", () => flushUiJson());
  let migrated = false;
  try {
    migrated = localStorage.getItem(UI_JSON_MIGRATED_KEY) === "1";
  } catch (e) {
    console.warn("failed to read the ui json migration flag", e);
  }
  for (const [key, file] of Object.entries(UI_JSON_FILES)) {
    try {
      const raw = await invoke<string>("load_ui_json", { name: file });
      if (raw) {
        localStorage.setItem(key, raw);
      } else if (!migrated) {
        // 旧バージョンからの初回起動。localStorage 側をファイルへ書き出す。
        const legacy = localStorage.getItem(key);
        if (legacy) await invoke("save_ui_json", { name: file, json: legacy });
      } else {
        // 移行済みなのにファイルが無い = ユーザーが消した。副本も落とす。
        localStorage.removeItem(key);
      }
    } catch (e) {
      // 読めなかっただけかもしれないので localStorage 側はそのまま残す。
      console.warn(`bootstrapUiJson ${file} failed`, e);
    }
  }
  try {
    localStorage.setItem(UI_JSON_MIGRATED_KEY, "1");
  } catch (e) {
    console.warn("failed to save the ui json migration flag", e);
  }
  // layout_prefs は専用のコマンド (save_layout_prefs / load_layout_prefs) で書いて
  // いるので UI_JSON_FILES には入っていない。ただし起動時の復元は localStorage の
  // 同期読みが本番で、ファイルからの読み込みはタブ復元に間に合わない。localStorage
  // だけ失われた環境で restoreSession などが既定値に戻ってしまうので、ここで先に
  // 流し込む。書き込み経路は従来どおりなので、ファイル側が正となる。
  try {
    // 空文字はファイルが無いことを表す (読み取りの失敗は例外で来る)。
    const raw = await invoke<string>("load_layout_prefs");
    if (raw) {
      localStorage.setItem(LAYOUT_PREFS_KEY, raw);
      localStorage.setItem(LAYOUT_PREFS_MIGRATED_KEY, "1");
    } else if (localStorage.getItem(LAYOUT_PREFS_MIGRATED_KEY) === "1") {
      // 書き出し済みなのにファイルが無い = ユーザーが消した。副本も落とす。
      localStorage.removeItem(LAYOUT_PREFS_KEY);
    } else {
      // 旧バージョンからの初回起動。localStorage 側をファイルへ書き出す。印は
      // 書けたときだけ立てる。書けない環境 (権限・容量) で先に立ててしまうと、
      // ファイルが無いのを「消された」と誤認して毎回設定が初期化されてしまう。
      const legacy = localStorage.getItem(LAYOUT_PREFS_KEY);
      if (legacy) {
        await invoke("save_layout_prefs", { prefs: legacy });
        localStorage.setItem(LAYOUT_PREFS_MIGRATED_KEY, "1");
      }
    }
  } catch (e) {
    console.warn("bootstrapUiJson layout_prefs failed", e);
  }
  await bootstrapUiSettings();
}

// data/settings.json の各フィールドを localStorage へ配る。1 ファイルに複数の
// 設定が入っているので、ファイル単位ではなくフィールド単位で有無を判定する。
async function bootstrapUiSettings(): Promise<void> {
  let migrated = false;
  try {
    migrated = localStorage.getItem(UI_JSON_SETTINGS_MIGRATED_KEY) === "1";
  } catch (e) {
    console.warn("failed to read the ui settings migration flag", e);
  }
  let stored: Record<string, unknown> = {};
  try {
    const raw = await invoke<string>("load_ui_json", { name: UI_JSON_SETTINGS_FILE });
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      stored = parsed as Record<string, unknown>;
    }
  } catch (e) {
    // 読めなかっただけかもしれないので localStorage 側はそのまま残す。
    console.warn("bootstrapUiSettings load failed", e);
    return;
  }
  const merged: Record<string, unknown> = {};
  for (const [field, key] of Object.entries(UI_JSON_SETTINGS_FIELDS)) {
    try {
      if (Object.prototype.hasOwnProperty.call(stored, field)) {
        const value = stored[field];
        localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
        merged[field] = value;
      } else if (!migrated) {
        // 旧バージョンからの初回起動。localStorage 側をファイルへ書き出す。
        const legacy = localStorage.getItem(key);
        if (legacy === null) continue;
        try {
          merged[field] = JSON.parse(legacy);
        } catch {
          merged[field] = legacy;
        }
      } else {
        // 移行済みなのにフィールドが無い = ユーザーが消した。副本も落とす。
        localStorage.removeItem(key);
      }
    } catch (e) {
      console.warn(`bootstrapUiSettings ${field} failed`, e);
    }
  }
  try {
    await invoke("save_ui_json", { name: UI_JSON_SETTINGS_FILE, json: JSON.stringify(merged) });
    localStorage.setItem(UI_JSON_SETTINGS_MIGRATED_KEY, "1");
  } catch (e) {
    console.warn("bootstrapUiSettings save failed", e);
  }
}
const isTypingTarget = (target: EventTarget | null) => {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return target.isContentEditable || tag === "input" || tag === "textarea" || tag === "select";
};

const ENTITY_MAP: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#44;": ",",
  "&nbsp;": "\u00A0",
};
const decodeHtmlEntities = (s: string) =>
  s
    .replace(/&(?:amp|lt|gt|quot|nbsp|#39|#44);/g, (m) => ENTITY_MAP[m] ?? m)
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : _m;
    });
// 同じ本文の連投 NG の判定。決まりは次の 2 つ (モバイルの src/lib/dupBody.js と同じ)。
// - 同じスレで、同じ本文が DUP_BODY_MIN_COUNT 回以上。比べる前に行頭のアンカー (>>12 など) と
//   空白を除く (同じ文を別のレスへ向けて貼るため)。DUP_BODY_MIN_LENGTH 文字未満は数えない
//   (実況の「うおおお」「草」は別の人が同じ短文を書くので荒らしではない)
// - REPEAT_BODY_MIN_LENGTH 文字以上で、4 文字ずつ切った並びのうち違うものが
//   REPEAT_BODY_RATIO 未満 (同じ文字の並びの繰り返しばかり)
const DUP_BODY_MIN_COUNT = 3;
const DUP_BODY_MIN_LENGTH = 60;
const REPEAT_BODY_MIN_LENGTH = 100;
const REPEAT_BODY_RATIO = 0.25;
const DUP_BODY_LEADING_ANCHORS = /^\s*(?:(?:>>?|＞＞?)[0-9０-９,，、\-－]+\s*)+/;
const normalizeDupBody = (html: string): string =>
  decodeHtmlEntities(html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""))
    .split("\n")
    .map((line) => line.replace(DUP_BODY_LEADING_ANCHORS, ""))
    .join("")
    .replace(/\s+/g, "");
const distinctQuadRatio = (chars: string[]): number => {
  if (chars.length < 4) return 1;
  const seen = new Set<string>();
  for (let i = 0; i + 4 <= chars.length; i++) seen.add(chars.slice(i, i + 4).join(""));
  return seen.size / (chars.length - 3);
};
// 当たったレス番号の集合。>>1 はスレの説明が入るので対象にしない (数には入れる)。
const findDupBodyResponses = (items: { id: number; text: string }[]): Set<number> => {
  const norms = items.map((r) => normalizeDupBody(r.text));
  const lengths = norms.map((t) => Array.from(t).length);
  const counts = new Map<string, number>();
  norms.forEach((t, i) => {
    if (lengths[i] >= DUP_BODY_MIN_LENGTH) counts.set(t, (counts.get(t) ?? 0) + 1);
  });
  const hits = new Set<number>();
  items.forEach((r, i) => {
    if (r.id === 1 || lengths[i] === 0) return;
    if ((counts.get(norms[i]) ?? 0) >= DUP_BODY_MIN_COUNT) {
      hits.add(r.id);
      return;
    }
    if (lengths[i] >= REPEAT_BODY_MIN_LENGTH && distinctQuadRatio(Array.from(norms[i])) < REPEAT_BODY_RATIO) hits.add(r.id);
  });
  return hits;
};
const escapeHtml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
// NG の値が /.../ で囲まれた正規表現か
const isNgRegex = (pattern: string): boolean =>
  pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2;
// 正規表現 NG の件数プレビューと AI 候補の確認で、スレに当てる前に弾く条件。
// JS の正規表現は途中で止められないので、固まりやすい形 (繰り返しの中の繰り返し) と
// 長すぎるものは実行しない。登録そのものは止めない (照合側は従来どおり)。
const NG_REGEX_MAX_LENGTH = 200;
const NG_REGEX_NESTED_QUANTIFIER = /[+*}]\)(?:[+*]|\{\d+,\d*\})/;
type NgRegexCheck = { ok: true; re: RegExp } | { ok: false; reason: string };
// body は /.../ の中身。フラグは照合側 (ngMatch) と同じ im。
const checkNgRegex = (body: string): NgRegexCheck => {
  if (body.length > NG_REGEX_MAX_LENGTH) {
    return { ok: false, reason: `長すぎるので件数を数えません (${NG_REGEX_MAX_LENGTH}文字まで)` };
  }
  if (NG_REGEX_NESTED_QUANTIFIER.test(body)) {
    return { ok: false, reason: "繰り返しの中に繰り返しがあり、固まるおそれがあるので件数を数えません" };
  }
  try {
    return { ok: true, re: new RegExp(body, "im") };
  } catch {
    return { ok: false, reason: "正規表現の書き方が正しくありません" };
  }
};
const responseHtmlToPlainText = (html: string): string => {
  return decodeHtmlEntities(
    html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
  )
    .split("\n")
    .map((l) => {
      let s = l;
      if (s.startsWith(" ")) s = s.slice(1);
      if (s.endsWith(" ")) s = s.slice(0, -1);
      return s;
    })
    .join("\n");
};
// 長文レスの折りたたみ (ChMate の「長文の表示省略」相当)。
// 行数しきい値を 0 にして文字数だけで判定するとき、折りたたみ時に見せる行数。
const COLLAPSE_PREVIEW_LINES_DEFAULT = 10;
// 本文の「見た目」の行数と文字数。NG ワードの照合対象は dat の生ボディで
// <a> アンカーやエンティティが残っているため文字数が膨らむが、折りたたみは
// 表示テキストを基準に数えて見た目とずれないようにする。
const measureResponseBody = (html: string): { lines: number; chars: number } => {
  const plain = responseHtmlToPlainText(html);
  return { lines: plain.split("\n").length, chars: plain.replace(/\n/g, "").length };
};
// 閉じタグを持たない要素。切り詰めで「閉じ直す」対象から外す。
const HTML_VOID_TAGS = new Set(["br", "img", "hr", "input", "wbr", "source", "area", "col"]);
// エンティティ 1 つ・サロゲートペア 1 つをそれぞれ 1 文字として数えるためのトークン分割。
// `&amp;` を 5 文字と数えたり絵文字を半分で切ったりしないようにする。
const HTML_TEXT_CHAR_RE = /&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);|[\s\S]/gu;
// 折りたたみ時に見せる本文を文字数で切り詰める。サニタイズ済み HTML をタグ境界で
// 分割してテキストノードだけ数えるので、タグや属性の途中では切れない。切った時点で
// 開いたままのタグは閉じ直す (innerHTML にそのまま入るため、閉じ忘れると後続の
// レスまで巻き込んでレイアウトが崩れる)。
const truncateResponseHtml = (html: string, maxChars: number): string => {
  if (maxChars <= 0) return html;
  const open: string[] = [];
  // 見たばかりのタグは保留し、後ろに文字が続いたときだけ出力する。切った位置の先に
  // ある <img> を「0 文字だから」と通してしまうと、省略したのに高さが減らない。
  let pending: string[] = [];
  let out = "";
  let used = 0;
  let dropped = false;
  const flushTags = () => {
    for (const tag of pending) {
      const m = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag);
      if (m) {
        const name = m[2].toLowerCase();
        if (m[1] === "/") {
          const at = open.lastIndexOf(name);
          if (at >= 0) open.splice(at, 1);
        } else if (!HTML_VOID_TAGS.has(name) && !tag.endsWith("/>")) {
          open.push(name);
        }
      }
      out += tag;
    }
    pending = [];
  };
  for (const part of html.split(/(<[^>]+>)/g)) {
    if (!part) continue;
    if (part.startsWith("<")) {
      pending.push(part);
      continue;
    }
    const tokens = part.match(HTML_TEXT_CHAR_RE);
    if (!tokens) continue;
    if (used + tokens.length <= maxChars) {
      flushTags();
      used += tokens.length;
      out += part;
      continue;
    }
    const take = maxChars - used;
    if (take > 0) {
      flushTags();
      out += tokens.slice(0, take).join("");
    }
    dropped = true;
    break;
  }
  // しきい値に届かなければ元の HTML をそのまま返す (余計な「…」を足さない)
  if (!dropped) return html;
  out += "…";
  for (let i = open.length - 1; i >= 0; i--) out += `</${open[i]}>`;
  return out;
};
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const highlightHtmlPreservingTags = (html: string, query: string) => {
  const q = query.trim();
  if (!q) return html;
  const re = new RegExp(escapeRegExp(q), "gi");
  return html
    .split(/(<[^>]+>)/g)
    .map((part) => (part.startsWith("<") ? part : part.replace(re, (m) => `<mark class="search-hit">${m}</mark>`)))
    .join("");
};
const renderHighlightedPlainText = (text: string, query: string): { __html: string } =>
  ({ __html: highlightHtmlPreservingTags(escapeHtml(decodeHtmlEntities(text)), query) });
// 強調エントリ (NGの逆): 値ごとの色でタグを壊さずに <mark class="highlight-word hl-c-<color>"> で囲む
// 同じ色のエントリをまとめて1パスで処理 (色ごとにループ)
const highlightEntriesPreservingTags = (html: string, entries: { value: string; color: string }[]): string => {
  const clean = entries.map((e) => ({ value: e.value.trim(), color: e.color })).filter((e) => e.value);
  if (clean.length === 0) return html;
  const byColor = new Map<string, string[]>();
  for (const e of clean) {
    const arr = byColor.get(e.color) ?? [];
    arr.push(e.value);
    byColor.set(e.color, arr);
  }
  let out = html;
  for (const [color, values] of byColor) {
    let re: RegExp;
    try {
      re = new RegExp(values.map(escapeRegExp).join("|"), "gi");
    } catch {
      continue;
    }
    out = out
      .split(/(<[^>]+>)/g)
      .map((part) => (part.startsWith("<") ? part : part.replace(re, (m) => `<mark class="highlight-word hl-c-${color}">${m}</mark>`)))
      .join("");
  }
  return out;
};
// エッヂ掲示板 (eddist) はブラウザ向けのスレ URL が `/<板>/<キー>` の短い形で、
// read.cgi はそこへリダイレクトするだけ。短い形のままだと板 URL と見分けが付かず、
// 貼ってもスレが開かないので、5ch と同じ read.cgi の形に直してから扱う。
const EDDIST_HOSTS = ["bbs.eddibb.cc"];
const rewriteEddistThreadUrl = (url: string): string => {
  try {
    const u = new URL(url);
    if (!EDDIST_HOSTS.includes(u.hostname.toLowerCase())) return url;
    const m = u.pathname.match(/^\/([A-Za-z0-9_-]+)\/(\d{9,11})(?:\/.*)?$/);
    if (!m || m[1] === "test") return url;
    return `${u.origin}/test/read.cgi/${m[1]}/${m[2]}/`;
  } catch {
    return url;
  }
};
const rewrite5chNet = (url: string): string => rewriteEddistThreadUrl(url.replace(/\.5ch\.net\b/gi, ".5ch.io"));
// マウントパス対応: 5ch.io 系は `/test/read.cgi/<board>/<key>/`, bbspink.org/ex0ch/ は
// `/ex0ch/test/read.cgi/<board>/<key>/` のように `test/read.cgi` がパスの途中に
// 出現することがある。パス先頭固定で判定すると ex0ch のスレ URL が誤判定され、
// 既読状態の保存キーがずれて消える。
const parseThreadPath = (url: string): { board: string; key: string; mountPath: string } | null => {
  try {
    const u = new URL(rewrite5chNet(url));
    const parts = u.pathname.split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === "test" && parts[i + 1] === "read.cgi" && parts[i + 2] && parts[i + 3]) {
        const mountPath = i === 0 ? "/" : `/${parts.slice(0, i).join("/")}/`;
        return { board: parts[i + 2], key: parts[i + 3], mountPath };
      }
    }
  } catch {
    // ignore
  }
  return null;
};
// スレ URL の末尾に付いたレス番号 (`.../<key>/26`, `/26-30`, `/26-`, `/26n`) を取り出す。
// 押したリンクのレスへ飛ばすのに使う。`l50` (最新 50 件) や番号の無い URL は null。
const parseThreadResponseNo = (url: string): number | null => {
  try {
    const u = new URL(rewrite5chNet(url));
    const parts = u.pathname.split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === "test" && parts[i + 1] === "read.cgi" && parts[i + 2] && parts[i + 3]) {
        const m = (parts[i + 4] ?? "").match(/^(\d+)(?:-\d*)?n?$/);
        if (!m) return null;
        const no = Number(m[1]);
        return Number.isFinite(no) && no >= 1 ? no : null;
      }
    }
  } catch {
    // ignore
  }
  return null;
};
// レス本文のリンクをアプリ内のタブで開く掲示板。ここに無いホストのスレ URL は外部ブラウザで開く。
// 末尾一致はドット区切りで見る (evil5ch.io を通さない)。板一覧の表示切り替えとは関係なく、
// 利用者がリンクを押したときだけ開く。
const IN_APP_THREAD_HOSTS = ["5ch.io", "5ch.net", "bbspink.com", "bbspink.org", "kenmo.org", "00c.org", ...EDDIST_HOSTS];
const inAppThreadUrl = (url: string): string | null => {
  let host: string;
  try {
    const u = new URL(rewrite5chNet(url));
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    host = u.hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!IN_APP_THREAD_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return null;
  if (!parseThreadPath(url)) return null;
  return normalizeThreadUrl(url);
};
const normalizeThreadUrl = (url: string): string => {
  try {
    const u = new URL(rewrite5chNet(url));
    const parsed = parseThreadPath(u.toString());
    if (parsed) {
      return `${u.origin}${parsed.mountPath}test/read.cgi/${parsed.board}/${parsed.key}/`;
    }
    return u.toString();
  } catch {
    return rewrite5chNet(url);
  }
};
// 板 URL の表記ゆれ (5ch.net 表記・末尾スラッシュ無し・ホストの大文字) を吸収して
// 突き合わせる。bbsmenu 由来の板 URL と、スレ URL から組み直した板 URL は形が揃って
// いないので、素のキーで引くと板名が出ない。
const normalizeBoardUrlKey = (url: string): string => {
  try {
    const u = new URL(rewrite5chNet(url));
    const path = u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`;
    return `${u.origin.toLowerCase()}${path}`;
  } catch {
    return url.trim().toLowerCase();
  }
};
// スレ立ての成功画面からスレの URL が取れなかったときの予備。読み直した一覧から、
// 同じスレタイで送信の少し前以降に立ったスレ (キー = 立った時刻の UNIX 秒) を探し、
// いちばん新しいものを返す。PC の時計のずれを見込んで幅を持たせる。
const NEW_THREAD_KEY_SLACK_SEC = 600;
// subject.txt に新しいスレが載るまで少し掛かることがあるので、見つからなければ 1 回だけ待って読み直す。
const NEW_THREAD_RETRY_MS = 3000;
function findCreatedThread(rows: ThreadListItem[], subject: string, submittedAtSec: number): ThreadListItem | null {
  const norm = (v: string) => decodeHtmlEntities(v).replace(/\s+/g, " ").trim();
  const want = norm(subject);
  if (!want) return null;
  let best: ThreadListItem | null = null;
  for (const r of rows) {
    const key = Number(r.threadKey);
    if (!Number.isFinite(key) || key < submittedAtSec - NEW_THREAD_KEY_SLACK_SEC) continue;
    // 板によっては末尾に印が付くので、前方一致も許す (時刻で絞っているので取り違えにくい)。
    const title = norm(r.title);
    if (title !== want && !title.startsWith(want)) continue;
    if (!best || key > Number(best.threadKey)) best = r;
  }
  return best;
}

const getThreadKeyFromThreadUrl = (url: string): string => {
  const parsed = parseThreadPath(url);
  if (parsed) return parsed.key;
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? "";
  } catch {
    return "";
  }
};

const normalizeThreadColOrder = (order?: string[]): ThreadColKey[] => {
  const next: ThreadColKey[] = [];
  for (const key of order ?? []) {
    if (DEFAULT_THREAD_COL_ORDER.includes(key as ThreadColKey) && !next.includes(key as ThreadColKey)) {
      next.push(key as ThreadColKey);
    }
  }
  for (const key of DEFAULT_THREAD_COL_ORDER) {
    if (!next.includes(key)) next.push(key);
  }
  return next;
};

type SavedThreadFilterMode = "favorites" | "recent-opened" | "recent-posted";
// 前回終了時のスレ一覧フィルタ。復元するかどうかは設定
// 「起動時に前回のタブ・板・スレ一覧フィルタを復元」(layoutPrefs の restoreSession)
// に相乗りする。restoreSession は起動直後の同期的な復元処理で使われるので、
// ここでも layoutPrefs を直接読む。
const readRestoredThreadFilterMode = (): SavedThreadFilterMode | null => {
  try {
    const rawPrefs = localStorage.getItem(LAYOUT_PREFS_KEY);
    if (!rawPrefs) return null;
    const prefs = JSON.parse(rawPrefs) as { restoreSession?: boolean };
    if (prefs.restoreSession !== true) return null;
    const mode = localStorage.getItem(THREAD_FILTER_MODE_KEY);
    return mode === "favorites" || mode === "recent-opened" || mode === "recent-posted" ? mode : null;
  } catch {
    return null;
  }
};

// スレ作成日時 (いわゆる Since)。dat 番号がスレ作成時刻の UNIX 秒なので、
// 一覧の取得結果から算出済みの createdAt をそのまま表示するだけで済む。
// 一覧の列幅に収めるため年は下2桁。秒までの表示はツールチップ側に回す。
const formatSince = (ts: number): string => {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getFullYear() % 100)}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const formatSinceFull = (ts: number): string => {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} に作成`;
};

const normalizeThreadTitleForSearch = (title: string): string => {
  let t = (title || "").trim();
  t = t.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  t = t.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  for (let i = 0; i < 3; i++) {
    const before = t;
    t = t
      .replace(/\s*[【\[(](?:part|パート)\s*\d+\s*[)\]】]\s*$/i, "")
      .replace(/\s*(?:part|パート)\s*\.?\s*\d+\s*$/i, "")
      .replace(/\s*その\s*\d+\s*$/i, "")
      .replace(/\s*vol\s*\.?\s*\d+\s*$/i, "")
      .replace(/\s*no\.?\s*\d+\s*$/i, "")
      .replace(/\s*[★☆#＃]\s*\d+\s*$/, "")
      .replace(/\s*\(\s*\d+\s*\)\s*$/, "")
      .replace(/\s*\d+\s*スレ目\s*$/, "")
      .replace(/\s*第\s*\d+\s*スレ\s*$/, "")
      .replace(/\s+\d+\s*$/, "")
      .trim();
    if (t === before) break;
  }
  return t.replace(/\s+/g, " ").toLowerCase();
};

const commonPrefixLength = (a: string, b: string): number => {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
};

const threadAgeColor = (createdAt: number): string | undefined => {
  const h = (Date.now() - createdAt) / 3600000;
  if (h < 1) return "#e65100";
  if (h < 6) return "#bf8c00";
  if (h < 24) return "#a09000";
  return undefined;
};

// 返信ツリー (▼N のクリック / レスメニュー)。親をさかのぼった列 → 起点 → 返信すべてを、
// 深さ優先で字下げ付きの 1 本の列にする。モバイル版の lib/replyTree.js と同じ規則。
const REPLY_TREE_MAX_DEPTH = 5;
const REPLY_TREE_MAX_ROWS = 200;
const REPLY_TREE_MAX_ANCESTORS = 30;
type ReplyTreeRow = { no: number; depth: number; focus: boolean };
const buildReplyTree = (
  focusNo: number,
  parentOf: (no: number) => number | undefined,
  repliesOf: (no: number) => number[],
  isHidden: (no: number) => boolean,
): { rows: ReplyTreeRow[]; truncated: boolean } => {
  const rows: ReplyTreeRow[] = [];
  let truncated = false;
  // 親は必ず自分より前のレスなので、さかのぼりは循環しない
  const ancestors: number[] = [];
  let parent = parentOf(focusNo);
  while (parent !== undefined && ancestors.length < REPLY_TREE_MAX_ANCESTORS) {
    ancestors.unshift(parent);
    parent = parentOf(parent);
  }
  const seen = new Set<number>([...ancestors, focusNo]);
  // NG で隠れたレスは行にせず、その先の返信は段を詰めて残す
  const add = (no: number, depth: number, focus: boolean): number => {
    if (isHidden(no)) return depth;
    rows.push({ no, depth: Math.min(depth, REPLY_TREE_MAX_DEPTH), focus });
    return depth + 1;
  };
  const addReplies = (no: number, depth: number) => {
    for (const child of repliesOf(no)) {
      if (truncated) return;
      if (child <= no || seen.has(child)) continue;
      if (rows.length >= REPLY_TREE_MAX_ROWS) { truncated = true; return; }
      seen.add(child);
      addReplies(child, add(child, depth, false));
    }
  };
  let depth = 0;
  for (const no of ancestors) depth = add(no, depth, false);
  addReplies(focusNo, add(focusNo, depth, true));
  return { rows, truncated };
};

const getAnchorIds = (el: HTMLElement): number[] => {
  const anchors = el.dataset.anchors;
  if (anchors) return anchors.split(",").map(Number).filter((n) => n > 0);
  const start = Number(el.dataset.anchor);
  const end = Number(el.dataset.anchorEnd);
  if (end > start) {
    const ids: number[] = [];
    for (let i = start; i <= end && i - start < 1000; i++) ids.push(i);
    return ids;
  }
  return start > 0 ? [start] : [];
};
const normalizeExternalUrl = (raw: string): string | null => {
  const v = raw.replace(/&amp;/g, "&");
  let result: string | null = null;
  if (/^https?:\/\//i.test(v)) result = v;
  else if (/^ttps:\/\//i.test(v)) result = `h${v}`;
  else if (/^ttp:\/\//i.test(v)) result = `h${v}`;
  else if (/^ps:\/\//i.test(v)) result = `htt${v}`;
  else if (/^s:\/\//i.test(v)) result = `http${v}`;
  else if (/^:\/\//i.test(v)) result = `https${v}`;
  // Bare domain with path (https:// 抜き)
  else if (/^[a-zA-Z0-9][-a-zA-Z0-9]*(?:\.[a-zA-Z0-9][-a-zA-Z0-9]*)*\.[a-zA-Z]{2,}[/]/.test(v)) result = `https://${v}`;
  return result ? rewrite5chNet(result) : null;
};

// i.imgur.com/<ID> のように拡張子を省いた Imgur の直リンクと、imgur.com/<ID> の
// 閲覧ページの URL。そのまま <img> に渡すと HTML ページになるので、拡張子を補った
// 直リンクに置き換える。Imgur は拡張子と実際の形式が違っても画像本体を返すので
// .jpeg で固定してよい。imgur.com/a/... や imgur.com/gallery/... (アルバム) は
// 中の画像を resolve_imgur_album で調べる必要があるので、下の imgurAlbumKey で別に扱う。
const BARE_IMGUR_TEXT_RE = /(?:(?:https?:\/\/|ttps?:\/\/|ps:\/\/|s:\/\/|(?<![a-zA-Z]):\/\/)|(?<!\S))(?:i\.|www\.|m\.)?imgur\.com\/[A-Za-z0-9]{5,10}(?![A-Za-z0-9.\/?#_-])/gi;
const bareImgurImageUrl = (url: string): string | null => {
  const m = url.match(/^https?:\/\/(i\.|www\.|m\.)?imgur\.com\/([A-Za-z0-9]{5,10})$/i);
  if (!m) return null;
  const id = m[2];
  // imgur.com/upload のような Imgur 自身のページを画像と取り違えないよう、
  // 閲覧ページの URL は ID に数字か大文字を含むものだけを画像として扱う
  if (m[1]?.toLowerCase() !== "i." && !/[0-9A-Z]/.test(id)) return null;
  return `https://i.imgur.com/${id}.jpeg`;
};
// 本文中の文字列 (スキーム省略形を含む) から、画像として扱う Imgur の URL を得る
const bareImgurImageUrlFromText = (text: string): string | null => {
  const href = normalizeExternalUrl(text);
  return href ? bareImgurImageUrl(href) : null;
};
// Imgur のアルバム (imgur.com/a/<ID>) と投稿 (imgur.com/gallery/<ID>)。1 つの URL に
// 複数の画像が入っていることがあり、URL からは中身が分からないので、Rust 側の
// resolve_imgur_album で画像の直リンクの一覧に解決してからサムネイルを並べる。
// 「a/<ID>」の形のキーを返す。タイトル付きの「a/<タイトル>-<ID>」も末尾の ID を拾う。
const IMGUR_ALBUM_URL_RE = /^https?:\/\/(?:www\.|m\.)?imgur\.com\/(a|gallery)\/(?:[^/?#\s]*-)?([A-Za-z0-9]{5,10})\/?(?:[?#][^\s]*)?$/i;
const imgurAlbumKey = (url: string): string | null => {
  const m = url.match(IMGUR_ALBUM_URL_RE);
  return m ? `${m[1].toLowerCase()}/${m[2]}` : null;
};
// 本文の 1 行からアルバムの URL らしき部分を拾う (スキーム省略形を含む)。判定は imgurAlbumKeyFromText で行う。
const IMGUR_ALBUM_TEXT_RE = /(?:(?:https?:\/\/|ttps?:\/\/|ps:\/\/|s:\/\/|(?<![a-zA-Z]):\/\/)|(?<!\S))(?:www\.|m\.)?imgur\.com\/(?:a|gallery)\/[^\s<>&"\u0080-\uFFFF]+/gi;
const imgurAlbumKeyFromText = (text: string): string | null => {
  const href = normalizeExternalUrl(text);
  return href ? imgurAlbumKey(href) : null;
};
// 解決済みのアルバム。null は解決できなかったもの (リンクのまま表示する)。
type ImgurAlbumEntry = { images: string[]; unlisted: number } | null;
// 1 つのアルバムから並べるサムネイルの上限。残りは「+N枚」でアルバムへのリンクにする。
const IMGUR_ALBUM_MAX_THUMBS = 20;
// 読み込めなかったサムネイルの代わりに出すアイコン (lucide の ImageOff と同じ図形)。
// サムネイルは HTML 文字列で組み立てているので、React 部品ではなく SVG を直接埋め込む。
const BROKEN_THUMB_ICON_HTML = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="2" x2="22" y1="2" y2="22"/><path d="M10.41 10.41a2 2 0 1 1-2.83-2.83"/><line x1="13.5" x2="6" y1="13.5" y2="21"/><line x1="18" x2="21" y1="12" y2="15"/><path d="M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59"/><path d="M21 15V5a2 2 0 0 0-2-2H9"/></svg>';

const isTextLikeInput = (el: HTMLInputElement | HTMLTextAreaElement): boolean => {
  if (el instanceof HTMLTextAreaElement) return true;
  const t = (el.type || "text").toLowerCase();
  return t === "text" || t === "search" || t === "url" || t === "email" || t === "tel" || t === "password";
};

const getCaretClientPoint = (el: HTMLInputElement | HTMLTextAreaElement): { x: number; y: number } | null => {
  if (!isTextLikeInput(el)) return null;
  const selectionStart = el.selectionStart;
  if (selectionStart == null) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const style = window.getComputedStyle(el);
  const mirror = document.createElement("div");
  mirror.style.position = "fixed";
  mirror.style.left = `${rect.left}px`;
  mirror.style.top = `${rect.top}px`;
  mirror.style.width = `${rect.width}px`;
  mirror.style.height = `${rect.height}px`;
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.whiteSpace = el instanceof HTMLTextAreaElement ? "pre-wrap" : "pre";
  mirror.style.overflow = "hidden";
  mirror.style.boxSizing = style.boxSizing;
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.fontStyle = style.fontStyle;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.textTransform = style.textTransform;
  mirror.style.textAlign = style.textAlign as "left" | "right" | "center" | "justify";
  mirror.style.textIndent = style.textIndent;
  mirror.style.padding = style.padding;
  mirror.style.border = style.border;
  mirror.style.tabSize = style.tabSize;

  const before = el.value.slice(0, selectionStart);
  mirror.textContent = before;
  const marker = document.createElement("span");
  marker.textContent = "\u200b";
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  mirror.scrollTop = el.scrollTop;
  mirror.scrollLeft = el.scrollLeft;
  const markerRect = marker.getBoundingClientRect();
  mirror.remove();
  return {
    x: clamp(markerRect.left, rect.left + 4, rect.right - 4),
    y: clamp(markerRect.top, rect.top + 4, rect.bottom - 4),
  };
};

const emitTypingConfetti = (x: number, y: number, count = 3) => {
  for (let i = 0; i < count; i += 1) {
    const piece = document.createElement("span");
    piece.className = "typing-confetti-piece";
    const tx = (Math.random() - 0.5) * 42;
    const ty = -(18 + Math.random() * 30);
    const rot = `${Math.round((Math.random() - 0.5) * 240)}deg`;
    const hue = String(Math.floor(360 * Math.random()));
    const dur = `${420 + Math.floor(Math.random() * 220)}ms`;
    piece.style.setProperty("--x", `${x}px`);
    piece.style.setProperty("--y", `${y}px`);
    piece.style.setProperty("--tx", `${tx.toFixed(1)}px`);
    piece.style.setProperty("--ty", `${ty.toFixed(1)}px`);
    piece.style.setProperty("--rot", rot);
    piece.style.setProperty("--h", hue);
    piece.style.setProperty("--dur", dur);
    document.body.appendChild(piece);
    piece.addEventListener("animationend", () => piece.remove(), { once: true });
  }
};

const emitDeleteExplosion = (x: number, y: number, count = 4) => {
  for (let i = 0; i < count; i += 1) {
    const piece = document.createElement("span");
    piece.className = "delete-explosion-piece";
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.6;
    const dist = 18 + Math.random() * 28;
    const tx = Math.cos(angle) * dist;
    const ty = Math.sin(angle) * dist;
    const dur = `${300 + Math.floor(Math.random() * 200)}ms`;
    piece.style.setProperty("--x", `${x}px`);
    piece.style.setProperty("--y", `${y}px`);
    piece.style.setProperty("--tx", `${tx.toFixed(1)}px`);
    piece.style.setProperty("--ty", `${ty.toFixed(1)}px`);
    piece.style.setProperty("--dur", dur);
    document.body.appendChild(piece);
    piece.addEventListener("animationend", () => piece.remove(), { once: true });
  }
};

// --- 入力コンボ演出 (設定 > 書き込み > 入力コンボ演出) ------------------------------
// 入力時コンフェティと同じく React の外で DOM を足し、animationend で捨てる。連打しても
// 要素が積み上がらないよう同時表示数に上限を設け、animationend が来ない場合に備えて
// タイマーでも必ず回収する (回収漏れは要素が残り続けてカウンタが詰まる)。
const COMBO_RESET_MS = 1200;
const COMBO_MAX_PIECES = 900;
let comboLivePieces = 0;

const spawnComboPiece = (className: string, vars: Record<string, string>, text?: string) => {
  if (comboLivePieces >= COMBO_MAX_PIECES) return null;
  const piece = document.createElement("span");
  piece.className = className;
  if (text) piece.textContent = text;
  for (const [key, value] of Object.entries(vars)) piece.style.setProperty(key, value);
  comboLivePieces += 1;
  document.body.appendChild(piece);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    comboLivePieces -= 1;
    piece.remove();
  };
  piece.addEventListener("animationend", release, { once: true });
  window.setTimeout(release, 9000);
  return piece;
};

const comboRankOf = (combo: number): string | null =>
  combo >= 40 ? "S" : combo >= 30 ? "A" : combo >= 20 ? "B" : combo >= 10 ? "C" : null;

// COMBO 表示は打鍵ごとに作り直すと重いので、1 個を使い回して文字だけ差し替える。
let comboBadgeEl: HTMLDivElement | null = null;
let comboBadgeTimer: number | null = null;
const hideComboBadge = () => {
  if (comboBadgeTimer !== null) {
    window.clearTimeout(comboBadgeTimer);
    comboBadgeTimer = null;
  }
  comboBadgeEl?.remove();
  comboBadgeEl = null;
};
const showComboBadge = (combo: number, x: number, y: number) => {
  if (combo < 2) return;
  if (!comboBadgeEl) {
    comboBadgeEl = document.createElement("div");
    comboBadgeEl.className = "typing-combo-badge";
    document.body.appendChild(comboBadgeEl);
  }
  const rank = comboRankOf(combo);
  comboBadgeEl.textContent = rank ? `${combo} COMBO ${rank}` : `${combo} COMBO`;
  comboBadgeEl.dataset.rank = rank ?? "";
  // キャレットの右上に出す。画面外へはみ出さないように寄せる
  comboBadgeEl.style.setProperty("--x", `${clamp(x + 20, 8, Math.max(8, window.innerWidth - 190))}px`);
  comboBadgeEl.style.setProperty("--y", `${clamp(y - 34, 8, Math.max(8, window.innerHeight - 44))}px`);
  // 打鍵ごとに跳ねさせる (アニメーションを巻き戻して再生する)
  comboBadgeEl.classList.remove("pop");
  void comboBadgeEl.offsetWidth;
  comboBadgeEl.classList.add("pop");
  if (comboBadgeTimer !== null) window.clearTimeout(comboBadgeTimer);
  comboBadgeTimer = window.setTimeout(hideComboBadge, COMBO_RESET_MS);
};

type ComboBannerVariant = "fire" | "mega" | "shipped" | "jackpot";
const COMBO_BANNER_MARKS: Record<ComboBannerVariant, string[]> = {
  fire: ["🔥", "✨"],
  mega: ["💥", "✨", "⭐"],
  shipped: ["🚀", "✨", "🎉"],
  jackpot: ["7️⃣", "💰", "✨", "🎰"],
};
const COMBO_BANNER_FIREWORKS: Record<ComboBannerVariant, number> = {
  fire: 8,
  mega: 11,
  shipped: 13,
  jackpot: 22,
};
const emitComboBanner = (text: string, variant: ComboBannerVariant, extraClass?: string) => {
  const cx = window.innerWidth / 2;
  const cy = window.innerHeight / 2;
  const addCentered = (className: string, text2?: string) => {
    const el = document.createElement("div");
    el.className = `${className} ${variant}${extraClass ? ` ${extraClass}` : ""}`;
    if (text2) el.textContent = text2;
    el.style.setProperty("--x", `${cx}px`);
    el.style.setProperty("--y", `${cy}px`);
    document.body.appendChild(el);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      el.remove();
    };
    el.addEventListener("animationend", release, { once: true });
    window.setTimeout(release, 2500);
  };
  addCentered("typing-combo-ring");
  addCentered("typing-combo-banner", text);
  const marks = COMBO_BANNER_MARKS[variant];
  const sparks = 40;
  for (let i = 0; i < sparks; i += 1) {
    const angle = (Math.PI * 2 * i) / sparks + (Math.random() - 0.5) * 0.4;
    const dist = 140 + Math.random() * 320;
    spawnComboPiece(
      "typing-combo-spark",
      {
        "--x": `${cx}px`,
        "--y": `${cy}px`,
        "--tx": `${(Math.cos(angle) * dist).toFixed(1)}px`,
        "--ty": `${(Math.sin(angle) * dist).toFixed(1)}px`,
        "--rot": `${Math.round((Math.random() - 0.5) * 240)}deg`,
        "--sc": (0.8 + Math.random() * 1.1).toFixed(2),
        "--dur": `${700 + Math.floor(Math.random() * 600)}ms`,
        "--delay": `${Math.floor(Math.random() * 180)}ms`,
      },
      marks[i % marks.length],
    );
  }
  // 節目は花火も上げる。JACKPOT が一番多く
  launchFireworks(COMBO_BANNER_FIREWORKS[variant]);
};

// --- 花火 -------------------------------------------------------------------
// 画面下から上がって、頂点で弾けて降る。玉は animationend で弾けさせるので、
// 上がりきる前に消えた場合 (安全タイマーでの回収) は弾けないだけで漏れはしない。
const FIREWORK_HUES = [0, 20, 45, 120, 190, 280, 320];
const FIREWORK_MARKS = ["✨", "💖", "⭐", "🎉", "💫", "🔥", "🎊", "🌟"];

const burstRing = (x: number, y: number, hue: number, petals: number, spread: number, delayBase: number) => {
  for (let i = 0; i < petals; i += 1) {
    const angle = (Math.PI * 2 * i) / petals + (Math.random() - 0.5) * 0.25;
    const dist = spread * (0.55 + Math.random() * 0.75);
    const emoji = Math.random() < 0.3;
    spawnComboPiece(
      emoji ? "typing-firework-mark" : "typing-firework-petal",
      {
        "--x": `${x}px`,
        "--y": `${y}px`,
        "--tx": `${(Math.cos(angle) * dist).toFixed(1)}px`,
        "--ty": `${(Math.sin(angle) * dist).toFixed(1)}px`,
        "--h": String(hue),
        "--sc": (0.8 + Math.random() * 1.0).toFixed(2),
        "--rot": `${Math.round((Math.random() - 0.5) * 300)}deg`,
        "--dur": `${1700 + Math.floor(Math.random() * 900)}ms`,
        "--delay": `${delayBase + Math.floor(Math.random() * 140)}ms`,
      },
      emoji ? FIREWORK_MARKS[Math.floor(Math.random() * FIREWORK_MARKS.length)] : undefined,
    );
  }
};

// 外側の大きな輪 → 少し遅れて内側の小さな輪。二重咲きにして見えている時間を伸ばす
const burstFirework = (x: number, y: number, hue: number) => {
  burstRing(x, y, hue, 40, 300, 0);
  burstRing(x, y, (hue + 40) % 360, 22, 150, 260);
};

const launchFireworks = (count: number) => {
  const w = window.innerWidth;
  const h = window.innerHeight;
  for (let i = 0; i < count; i += 1) {
    const x = w * (0.08 + Math.random() * 0.84);
    const apexY = h * (0.08 + Math.random() * 0.4);
    const hue = FIREWORK_HUES[Math.floor(Math.random() * FIREWORK_HUES.length)];
    const rise = `${900 + Math.floor(Math.random() * 600)}ms`;
    const delay = `${i * 230 + Math.floor(Math.random() * 160)}ms`;
    const rocket = spawnComboPiece("typing-firework-rocket", {
      "--x": `${x}px`,
      "--y": `${h}px`,
      "--ty": `${(apexY - h).toFixed(1)}px`,
      "--h": String(hue),
      "--dur": rise,
      "--delay": delay,
    });
    rocket?.addEventListener("animationend", () => burstFirework(x, apexY, hue), { once: true });
  }
};

const COMBO_MILESTONES: { at: number; label: (combo: number) => string; variant: ComboBannerVariant }[] = [
  { at: 30, label: (n) => `ON FIRE x${n}`, variant: "fire" },
  { at: 50, label: () => "MEGA HIT", variant: "mega" },
  { at: 100, label: (n) => `UNSTOPPABLE x${n}`, variant: "mega" },
];
// 節目の表を使い切ったあとは静かになってしまうので、以降は一定間隔で出し続ける
// (ランクも 40 の S で打ち止めなので、ここを切らすと花火が上がらなくなる)
const COMBO_MILESTONE_REPEAT_FROM = 100;
const COMBO_MILESTONE_REPEAT_EVERY = 50;

// キャレット直前の文字列に反応する語。打ち終えた瞬間に 1 回だけ出す
const KEYWORD_EFFECTS: { id: string; re: RegExp; marks: string[] }[] = [
  { id: "love", re: /(好きだよ|好き|すき|スキ)$/, marks: ["💕", "😍", "🥰", "💖", "💗"] },
  // 「ｗ」の連打は草が生える演出 (emitGrassGrow) に回すので、ここでは拾わない
  { id: "kusa", re: /(草|わろた|笑笑)$/, marks: ["🌱", "🌿", "☘️"] },
  { id: "otsu", re: /(乙|おつ|おつかれ|お疲れ)$/, marks: ["✨", "🫡", "⭐"] },
  { id: "thanks", re: /(ありがとう|ありがと|サンキュ|thx)$/i, marks: ["🙏", "✨", "💫"] },
  { id: "congrats", re: /(おめでとう|おめ|祝)$/, marks: ["🎉", "🎊", "🥳"] },
  { id: "kami", re: /(神|神様|かみさま)$/, marks: ["👑", "✨", "🙏", "🌟"] },
  { id: "naita", re: /(泣いた|泣ける|涙)$/, marks: ["😭", "💧", "🥲"] },
  { id: "kowai", re: /(怖い|こわい|恐怖|ゾッと)$/, marks: ["👻", "💀", "😱"] },
  { id: "umasou", re: /(うまそう|美味そう|美味しそう|うまい|美味い)$/, marks: ["🍜", "🍖", "🤤", "🍺"] },
  { id: "samui", re: /(寒い|さむい|寒すぎ)$/, marks: ["🥶", "❄️", "🧊"] },
  { id: "atsui", re: /(暑い|あつい|猛暑|暑すぎ)$/, marks: ["🔥", "🌡️", "☀️", "💦"] },
  { id: "morning", re: /(おはよう|おはよ|おは)$/, marks: ["☀️", "🌅", "🐓"] },
  { id: "night", re: /(おやすみ|おやす|眠い|ねむい|寝る)$/, marks: ["🌙", "💤", "⭐", "😴"] },
];
const matchKeywordEffect = (beforeCaret: string) => {
  const tail = beforeCaret.slice(-12);
  return KEYWORD_EFFECTS.find((k) => k.re.test(tail)) ?? null;
};
const emitKeywordBurst = (x: number, y: number, marks: string[]) => {
  // まず全方位に弾けさせ、そのあと上へ舞い上がらせる
  const petals = 20;
  for (let i = 0; i < petals; i += 1) {
    const angle = (Math.PI * 2 * i) / petals + (Math.random() - 0.5) * 0.3;
    const dist = 70 + Math.random() * 150;
    spawnComboPiece(
      "typing-keyword-mark",
      {
        "--x": `${x}px`,
        "--y": `${y}px`,
        "--tx": `${(Math.cos(angle) * dist).toFixed(1)}px`,
        "--ty": `${(Math.sin(angle) * dist).toFixed(1)}px`,
        "--rot": `${Math.round((Math.random() - 0.5) * 200)}deg`,
        "--sc": (0.8 + Math.random() * 1.0).toFixed(2),
        "--dur": `${800 + Math.floor(Math.random() * 400)}ms`,
        "--delay": `${Math.floor(Math.random() * 100)}ms`,
      },
      marks[i % marks.length],
    );
  }
  for (let i = 0; i < 14; i += 1) {
    spawnComboPiece(
      "typing-keyword-mark",
      {
        "--x": `${x}px`,
        "--y": `${y}px`,
        "--tx": `${((Math.random() - 0.5) * 300).toFixed(1)}px`,
        "--ty": `${(-(80 + Math.random() * 260)).toFixed(1)}px`,
        "--rot": `${Math.round((Math.random() - 0.5) * 160)}deg`,
        "--sc": (0.9 + Math.random() * 1.1).toFixed(2),
        "--dur": `${1000 + Math.floor(Math.random() * 600)}ms`,
        "--delay": `${120 + Math.floor(Math.random() * 300)}ms`,
      },
      marks[i % marks.length],
    );
  }
};

// --- 777 スロット演出 ------------------------------------------------------
// コンボの 7 / 77 / 777 と書き込み成功で回す。止まる絵柄は回し始めに抽選して
// 決め打ちにするので、リールの停止位置と当たり判定が食い違うことはない。
const SLOT_SYMBOLS = ["7️⃣", "🍒", "🔔", "⭐", "🍉", "🍋"];
const SLOT_COIN_MARKS = ["💰", "🪙", "✨", "💎"];
const SLOT_PUFF_MARKS = ["💨", "💭", "☁️"];
const SLOT_CELL_PX = 48;
const SLOT_REEL_LOOPS = 6;
// スロットを回すコンボ数。7 と、22 以降の「下 2 桁がゾロ目またはキリ番」
// (22, 33 … 99, 100, 111 … 200, 211 …)。11 を外しているのは 7 の 4 打鍵あとに来てしまい、
// 前の演出が終わっていないので emitComboSlot の単一インスタンス制御に必ず弾かれるため。
// 11 刻みは演出の尺 (2.9〜6.5 秒) より短いので以降もおよそ半分は弾かれるが、これは仕様 —
// 待ち行列に積んで後から回すと、数字と演出がずれる。
const shouldSpinSlot = (combo: number) => combo === 7 || (combo >= 22 && (combo % 100) % 11 === 0);
// 「惜しい」の 3 本目はここで指定したコマ数だけ残して止め、1 コマずつ落とす
const SLOT_NEAR_STEPS = 3;
// ゾロ目のあとの上乗せチャンス。赤/黒のカードをめくり、当たりが続く限り段位が上がる。
// 何も賭けていない (外れても取り上げない) ので、ゾロ目の SLOT HIT! はそのまま残る —
// 当たりの回数自体は今までと変わらず、上に乗るだけ。
// 継続はリールの停止位置と同じく回し始めにまとめて抽選する。途中で引くと演出の尺が
// 決まらず、後片付けのタイマーを一本で組めなくなるため。
// 777 / フリーズは最レアなので対象外 (最上位を演出で取り上げない)。
const SLOT_BONUS_CHANCE = 0.5;
const SLOT_BONUS_MAX = 3;
const SLOT_BONUS_ROUND_MS = 900;
// 最後のカードを読む間。これを置かないと 3 枚目が表になった直後にバナーが被さる
const SLOT_BONUS_FINALE_MS = 400;
// 段位の差はコインや花火の枚数では付けられない。JACKPOT の時点で同時表示が
// COMBO_MAX_PIECES (900) の近くまで行っており、増やした分は spawnComboPiece が
// null を返して黙って捨てる。なので色・画面フラッシュ・文字で差を付ける。
const SLOT_BONUS_TIERS: { tag: string; banner: string; coins: string[] }[] = [
  { tag: "777", banner: "777 JACKPOT!!", coins: SLOT_COIN_MARKS },
  { tag: "MEGA", banner: "MEGA 777!!", coins: ["💎", "👑", "💰", "✨"] },
  { tag: "GOD", banner: "GOD 777!!!", coins: ["👑", "💎", "🌟", "💰"] },
];
const rollSlotBonusTiers = (): number => {
  let tiers = 0;
  while (tiers < SLOT_BONUS_MAX && Math.random() < SLOT_BONUS_CHANCE) tiers += 1;
  return tiers;
};
type SlotOutcome = "freeze" | "jackpot" | "triple" | "near" | "miss";

// 当たり / おしい / ハズレ を 1/3 ずつ。当たりの中の内訳がフリーズ 3% と 777 8%
const rollSlotOutcome = (): SlotOutcome => {
  const r = Math.random();
  if (r < 0.03) return "freeze";
  if (r < 0.11) return "jackpot";
  if (r < 1 / 3) return "triple";
  if (r < 2 / 3) return "near";
  return "miss";
};

// 「惜しい」は 7 7 から外れる形。ハズレはゾロ目にも 7 7 にもならない組み合わせ
const slotReelsFor = (outcome: SlotOutcome): number[] => {
  const other = () => 1 + Math.floor(Math.random() * (SLOT_SYMBOLS.length - 1));
  // フリーズは長回しのあと 777 で確定
  if (outcome === "freeze" || outcome === "jackpot") return [0, 0, 0];
  if (outcome === "triple") {
    const s = other();
    return [s, s, s];
  }
  if (outcome === "near") return [0, 0, other()];
  for (let i = 0; i < 20; i += 1) {
    const a = Math.floor(Math.random() * SLOT_SYMBOLS.length);
    const b = Math.floor(Math.random() * SLOT_SYMBOLS.length);
    const c = Math.floor(Math.random() * SLOT_SYMBOLS.length);
    if (a === b && b === c) continue;
    if (a === 0 && b === 0) continue;
    return [a, b, c];
  }
  return [1, 2, 3];
};

// ハズレはリールの上から煙が上がる。負けた感を出したいので小さく短く
const showSlotPuffs = (root: HTMLElement, count: number) => {
  const rect = root.getBoundingClientRect();
  for (let i = 0; i < count; i += 1) {
    spawnComboPiece(
      "typing-slot-puff",
      {
        "--x": `${Math.round(rect.left + rect.width * (0.15 + Math.random() * 0.7))}px`,
        "--y": `${Math.round(rect.top + rect.height * 0.3)}px`,
        "--tx": `${Math.round((Math.random() - 0.5) * 90)}px`,
        "--ty": `${-(40 + Math.round(Math.random() * 70))}px`,
        "--rot": `${Math.round((Math.random() - 0.5) * 120)}deg`,
        "--sc": (0.7 + Math.random() * 0.7).toFixed(2),
        "--dur": `${700 + Math.floor(Math.random() * 400)}ms`,
        "--delay": `${Math.floor(Math.random() * 180)}ms`,
      },
      SLOT_PUFF_MARKS[i % SLOT_PUFF_MARKS.length],
    );
  }
};

const showSlotLabel = (root: HTMLElement, text: string, near: boolean) => {
  const label = document.createElement("span");
  label.className = near ? "typing-slot-label near" : "typing-slot-label";
  label.textContent = text;
  root.appendChild(label);
};

const showSlotCoins = (marks: string[] = SLOT_COIN_MARKS) => {
  const h = window.innerHeight;
  for (let i = 0; i < 46; i += 1) {
    spawnComboPiece(
      "typing-slot-coin",
      {
        "--x": `${Math.round(Math.random() * window.innerWidth)}px`,
        "--y": `${-40 - Math.floor(Math.random() * 140)}px`,
        "--ty": `${h + 160}px`,
        "--tx": `${Math.round((Math.random() - 0.5) * 120)}px`,
        "--rot": `${Math.round((Math.random() - 0.5) * 720)}deg`,
        "--sc": (0.8 + Math.random() * 1.0).toFixed(2),
        "--dur": `${1100 + Math.floor(Math.random() * 800)}ms`,
        "--delay": `${Math.floor(Math.random() * 500)}ms`,
      },
      marks[i % marks.length],
    );
  }
};

// 最上位の段位だけ画面全体を一瞬白く飛ばす。要素 1 個で済むので上限を食わない
const flashScreen = () => {
  const el = document.createElement("div");
  el.className = "typing-slot-flash";
  document.body.appendChild(el);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    el.remove();
  };
  el.addEventListener("animationend", release, { once: true });
  window.setTimeout(release, 2000);
};

// リールは 1 組しか出さない。演出中の要素はタイマーで必ず回收する
let slotEl: HTMLDivElement | null = null;
let slotTimers: number[] = [];
const hideComboSlot = () => {
  for (const timer of slotTimers) window.clearTimeout(timer);
  slotTimers = [];
  slotEl?.remove();
  slotEl = null;
};

// 上乗せチャンス。カードを 1 枚ずつめくり、当たっている間だけ段位を上げる。
// 段位ごとにバナーを出すと画面中央 (54px / 1400ms) で重なるので、道中は枠の色と
// 枠内のタグだけで見せて、バナーは到達した段位のぶんを最後に 1 回だけ出す。
const runSlotBonus = (root: HTMLElement, tiers: number, rounds: number) => {
  // カードは消さずに横へ並べていく。1 枚ずつ入れ替えると表になっている時間が
  // 一瞬しかなく何が出たのか追えないうえ、並べておけば連勝の経過がそのまま残る
  const cards = document.createElement("div");
  cards.className = "typing-slot-cards";
  root.appendChild(cards);
  for (let i = 0; i < rounds; i += 1) {
    const won = i < tiers;
    slotTimers.push(
      window.setTimeout(() => {
        const card = document.createElement("div");
        card.className = "typing-slot-card";
        card.textContent = "?";
        cards.appendChild(card);
        // 裏返っている間 (rotateY 90deg) に表を差し替える
        slotTimers.push(
          window.setTimeout(() => {
            card.classList.add(won ? "hit" : "out");
            card.textContent = won ? "7️⃣" : "✖";
          }, SLOT_BONUS_ROUND_MS / 2),
        );
        if (!won) return;
        root.dataset.tier = String(i + 1);
        let tag = root.querySelector<HTMLElement>(".typing-slot-tier");
        if (!tag) {
          tag = document.createElement("span");
          tag.className = "typing-slot-tier";
          root.appendChild(tag);
        }
        tag.textContent = SLOT_BONUS_TIERS[i].tag;
        tag.classList.remove("pop");
        void tag.offsetWidth;
        tag.classList.add("pop");
      }, i * SLOT_BONUS_ROUND_MS),
    );
  }
  if (tiers <= 0) return;
  const top = SLOT_BONUS_TIERS[tiers - 1];
  slotTimers.push(
    window.setTimeout(() => {
      // バナーと並んだカードが重なって読みにくいので、ここでカードは引き上げる
      cards.classList.add("done");
      emitComboBanner(top.banner, "jackpot", `tier${tiers}`);
      showSlotCoins(top.coins);
      if (tiers >= SLOT_BONUS_MAX) flashScreen();
    }, rounds * SLOT_BONUS_ROUND_MS + SLOT_BONUS_FINALE_MS),
  );
};

const emitComboSlot = (x: number, y: number) => {
  if (slotEl) return;
  const outcome = rollSlotOutcome();
  const frozen = outcome === "freeze";
  const won = frozen || outcome === "jackpot" || outcome === "triple";
  const stops = slotReelsFor(outcome);
  // 外れたラウンドも 1 枚めくって見せるので、カードの枚数は継続数 + 1 (上限 3)
  const bonusTiers = outcome === "triple" ? rollSlotBonusTiers() : 0;
  const bonusRounds = outcome === "triple" ? Math.min(bonusTiers + 1, SLOT_BONUS_MAX) : 0;
  const bonusMs = bonusRounds * SLOT_BONUS_ROUND_MS + (bonusTiers > 0 ? SLOT_BONUS_FINALE_MS : 0);
  const root = document.createElement("div");
  root.className = "typing-slot";
  root.dataset.outcome = outcome;
  const width = SLOT_CELL_PX * 3 + 30;
  root.style.setProperty("--x", `${clamp(x - width / 2, 8, Math.max(8, window.innerWidth - width - 8))}px`);
  root.style.setProperty(
    "--y",
    `${clamp(y - SLOT_CELL_PX - 76, 8, Math.max(8, window.innerHeight - SLOT_CELL_PX - 40))}px`,
  );
  let settleMs = 0;
  for (let r = 0; r < 3; r += 1) {
    const reel = document.createElement("div");
    reel.className = "typing-slot-reel";
    const strip = document.createElement("div");
    strip.className = "typing-slot-strip";
    // ループ分を並べた最後に停止絵柄を置き、そこまで一気に送る。フリーズは
    // 長く回す分だけコマ数も増やさないと、同じ距離を間延びして送るだけになる
    const cells: string[] = [];
    const loops = frozen ? SLOT_REEL_LOOPS * 3 : SLOT_REEL_LOOPS;
    for (let loop = 0; loop < loops; loop += 1) {
      for (const symbol of SLOT_SYMBOLS) cells.push(symbol);
    }
    cells.push(SLOT_SYMBOLS[stops[r]]);
    for (const symbol of cells) {
      const cell = document.createElement("span");
      cell.className = "typing-slot-cell";
      cell.textContent = symbol;
      strip.appendChild(cell);
    }
    // 惜しいときは 3 本目をコマ送りで落とすので、その分だけ手前で止める
    const stepped = outcome === "near" && r === 2;
    const endIndex = cells.length - 1 - (stepped ? SLOT_NEAR_STEPS : 0);
    // フリーズは全リールが止まらずに回り続ける
    const dur = frozen ? 2800 + r * 280 : 900 + r * 260;
    strip.style.setProperty("--end", `${-endIndex * SLOT_CELL_PX}px`);
    strip.style.setProperty("--dur", `${dur}ms`);
    reel.appendChild(strip);
    root.appendChild(reel);
    if (stepped) {
      // CSS アニメーションから引き継ぐので、切るのと同時に今の位置を inline に焼く
      slotTimers.push(
        window.setTimeout(() => {
          strip.style.animation = "none";
          strip.style.transform = `translateY(${-endIndex * SLOT_CELL_PX}px)`;
          strip.classList.add("stepping");
        }, dur),
      );
      for (let step = 1; step <= SLOT_NEAR_STEPS; step += 1) {
        const at = dur + 260 + step * 340;
        slotTimers.push(
          window.setTimeout(() => {
            strip.style.transform = `translateY(${-(endIndex + step) * SLOT_CELL_PX}px)`;
            if (step === SLOT_NEAR_STEPS) reel.classList.add("stopped");
          }, at),
        );
        settleMs = Math.max(settleMs, at);
      }
    } else {
      settleMs = Math.max(settleMs, dur);
      slotTimers.push(window.setTimeout(() => reel.classList.add("stopped"), dur));
    }
  }
  if (frozen) {
    // frozen はリールの回り方 (等速で長回し) を決めるので最後まで外さない。
    // 枠の光りだけを別クラスにして、当たりの演出に移るときに外す
    root.classList.add("frozen", "frozen-glow");
    slotTimers.push(
      window.setTimeout(() => {
        const tag = document.createElement("span");
        tag.className = "typing-slot-freeze";
        tag.textContent = "FREEZE!!";
        root.appendChild(tag);
      }, 420),
    );
  }
  document.body.appendChild(root);
  slotEl = root;
  slotTimers.push(
    window.setTimeout(() => {
      if (frozen || outcome === "jackpot") {
        root.classList.remove("frozen-glow");
        root.querySelector(".typing-slot-freeze")?.remove();
        root.classList.add("win");
        emitComboBanner(frozen ? "FREEZE 777!!" : "777 JACKPOT!!", "jackpot");
        showSlotCoins();
      } else if (outcome === "triple") {
        // SLOT HIT! は従来どおり必ず出す。上乗せが外れてもこれは消さない
        root.classList.add("win");
        emitComboBanner("SLOT HIT!", "fire");
        runSlotBonus(root, bonusTiers, bonusRounds);
      } else if (outcome === "near") {
        root.classList.add("lose", "near");
        showSlotLabel(root, "おしい！", true);
        showSlotPuffs(root, 8);
      } else {
        root.classList.add("lose");
        showSlotLabel(root, "ハズレ", false);
        showSlotPuffs(root, 4);
      }
    }, settleMs + 220),
  );
  slotTimers.push(window.setTimeout(hideComboSlot, settleMs + bonusMs + (won ? 1800 : 1500)));
};

// --- 草 / アンカー / 入力欄の熱 / 打鍵速度 ----------------------------------
// どれも「入力コンボ演出」のトグルに相乗りする (設定項目は増やさない)。

// 「ｗ」を連打した分だけ画面の下から草が伸びる。連打が長いほど背が高くなる
const GRASS_MARKS = ["🌱", "🌿", "☘️", "🍀"];
const WARA_TAIL_RE = /[wWｗＷ]+$/;
const GRASS_MIN_RUN = 3;
const countTrailingWara = (beforeCaret: string): number => {
  const matched = WARA_TAIL_RE.exec(beforeCaret);
  return matched ? matched[0].length : 0;
};
const emitGrassGrow = (run: number) => {
  const grow = Math.min(run, 30);
  const blades = 2 + Math.floor(grow / 6);
  for (let i = 0; i < blades; i += 1) {
    spawnComboPiece(
      "typing-grass",
      {
        "--x": `${Math.round(Math.random() * window.innerWidth)}px`,
        "--y": `${window.innerHeight}px`,
        "--h": `${Math.round(24 + grow * 2.4 + Math.random() * 16)}px`,
        "--rot": `${Math.round((Math.random() - 0.5) * 36)}deg`,
        "--dur": `${1400 + Math.floor(Math.random() * 700)}ms`,
        "--delay": `${Math.floor(Math.random() * 90)}ms`,
      },
      GRASS_MARKS[Math.floor(Math.random() * GRASS_MARKS.length)],
    );
  }
};

// >>123 を打ち終えたら、その番号のレスが開いていれば光らせる
const ANCHOR_TAIL_RE = /(?:>>|＞＞|&gt;&gt;)\s?(\d{1,4})$/;
let anchorFlashEl: HTMLElement | null = null;
let anchorFlashTimer: number | null = null;
const hideAnchorFlash = () => {
  if (anchorFlashTimer !== null) {
    window.clearTimeout(anchorFlashTimer);
    anchorFlashTimer = null;
  }
  anchorFlashEl?.classList.remove("typing-anchor-flash");
  anchorFlashEl = null;
};
const flashAnchorTarget = (container: HTMLElement | null, no: number) => {
  if (!container) return;
  const target = container.querySelector<HTMLElement>(`[data-response-no="${no}"]`);
  if (!target) return;
  hideAnchorFlash();
  target.classList.add("typing-anchor-flash");
  anchorFlashEl = target;
  anchorFlashTimer = window.setTimeout(hideAnchorFlash, 1400);
};

// 入力欄そのものがコンボ数に応じて赤熱し、最高段では炎が上がる。
// 属性は React が管理していないので、消すときは必ずこちらで落とす。
const INPUT_HEAT_STEPS = [10, 20, 30, 40];
const HEAT_FLAME_MARKS = ["🔥", "💥", "✨"];
let heatedInputEl: HTMLElement | null = null;
const clearInputHeat = () => {
  if (!heatedInputEl) return;
  heatedInputEl.classList.remove("typing-heat-shake");
  delete heatedInputEl.dataset.comboHeat;
  heatedInputEl = null;
};
const emitHeatFlames = (el: HTMLElement) => {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) return;
  for (let i = 0; i < 3; i += 1) {
    spawnComboPiece(
      "typing-heat-flame",
      {
        "--x": `${Math.round(rect.left + rect.width * Math.random())}px`,
        "--y": `${Math.round(rect.top + 4)}px`,
        "--tx": `${Math.round((Math.random() - 0.5) * 50)}px`,
        "--ty": `${-(30 + Math.round(Math.random() * 54))}px`,
        "--rot": `${Math.round((Math.random() - 0.5) * 80)}deg`,
        "--sc": (0.7 + Math.random() * 0.6).toFixed(2),
        "--dur": `${600 + Math.floor(Math.random() * 400)}ms`,
        "--delay": `${Math.floor(Math.random() * 120)}ms`,
      },
      HEAT_FLAME_MARKS[i % HEAT_FLAME_MARKS.length],
    );
  }
};
const applyInputHeat = (el: HTMLElement, combo: number) => {
  let level = 0;
  for (let i = 0; i < INPUT_HEAT_STEPS.length; i += 1) {
    if (combo >= INPUT_HEAT_STEPS[i]) level = i + 1;
  }
  if (level === 0) {
    clearInputHeat();
    return;
  }
  if (heatedInputEl && heatedInputEl !== el) clearInputHeat();
  heatedInputEl = el;
  el.dataset.comboHeat = String(level);
  // 揺れは入力欄だけ。打鍵ごとに巻き戻して掛け直す (画面全体は揺らさない)
  if (level >= 3) {
    el.classList.remove("typing-heat-shake");
    void el.offsetWidth;
    el.classList.add("typing-heat-shake");
  }
  if (level >= 4 && combo % 4 === 0) emitHeatFlames(el);
};

// --- 送信中の演出 -----------------------------------------------------------
// 送信ボタンを押してから結果が返るまで、画面下でロケットが待機する。成功なら
// 打ち上げ、失敗は短く墜落させる (エラー表示を隠さないよう小さく短く)。
let sendPadEl: HTMLDivElement | null = null;
let sendPadTimers: number[] = [];
const hideSendPad = () => {
  for (const timer of sendPadTimers) window.clearTimeout(timer);
  sendPadTimers = [];
  sendPadEl?.remove();
  sendPadEl = null;
};
const showSendPad = () => {
  hideSendPad();
  const root = document.createElement("div");
  root.className = "typing-send-pad";
  const rocket = document.createElement("span");
  rocket.className = "typing-send-rocket";
  rocket.textContent = "🚀";
  const charge = document.createElement("span");
  charge.className = "typing-send-charge";
  const label = document.createElement("span");
  label.className = "typing-send-label";
  label.textContent = "送信中…";
  root.append(rocket, charge, label);
  document.body.appendChild(root);
  sendPadEl = root;
};
const finishSendPad = (ok: boolean) => {
  const root = sendPadEl;
  if (!root) return;
  for (const timer of sendPadTimers) window.clearTimeout(timer);
  sendPadTimers = [];
  const label = root.querySelector<HTMLElement>(".typing-send-label");
  if (label) label.textContent = ok ? "発射！" : "失敗";
  root.classList.add(ok ? "launch" : "crash");
  sendPadTimers.push(window.setTimeout(hideSendPad, ok ? 900 : 700));
};

// ID ごとの文字色。ライト用とダーク用で 2 本持つ。
// 以前は白背景前提の濃い 20 色 1 本だけだったので、ダーク背景 (#252526) では
// 20 色中 19 色がコントラスト 4.5:1 を切っていた (最悪 #5f0d8a の 1.39:1 =
// ほぼ読めない)。色はインライン style で当たるため CSS 側からは直せず
// (.dark .response-id-cell の color 指定がずっと効いていなかったのはこのため)、
// パレットごと切り替えるしかない。
// 色相は 20 等分し、9 飛ばしの順に並べてある — 連番で割り当てられる色同士が
// 似ないようにするため (割り当ては出現順なので、隣のレスと混ざると困る)。
// ライトは白に対して 7:1 以上、ダークは #252526 に対して 5.5:1 以上を満たす中で
// 一番クロマが高い色を選んだ。実測の最小値はライト 6.99:1 / ダーク 5.52:1。
const ID_COLORS = [
  "#b40808", "#056649", "#ab076a", "#04670e", "#9208b5",
  "#336204", "#390af5", "#625904", "#0851bf", "#9d3407",
  "#046262", "#b0073a", "#04672c", "#a20792", "#186704",
  "#780ae6", "#4e6006", "#0a22f5", "#7f4e06", "#065e84",
];
const ID_COLORS_DARK = [
  "#f97171", "#0adb9d", "#f967be", "#09dc1e", "#dd6cf9",
  "#73d90d", "#a18bf9", "#d7c30f", "#5e9cf7", "#f77740",
  "#10d5d5", "#f96c96", "#09dc5e", "#f859e8", "#33dc09",
  "#bd80fa", "#aacf17", "#8995fa", "#f5970a", "#0aaef5",
];
// ID -> パレットの添字。色そのものではなく添字を覚えるので、ライト / ダークを
// 切り替えても「同じ人は同じ色相」のままになる。
const idColorMap = new Map<string, number>();
const getIdColor = (id: string, dark = false): string => {
  if (!id) return "inherit";
  let idx = idColorMap.get(id);
  if (idx === undefined) {
    idx = idColorMap.size % ID_COLORS.length;
    idColorMap.set(id, idx);
  }
  return (dark ? ID_COLORS_DARK : ID_COLORS)[idx];
};

/** Detect whether a post body is likely ASCII Art */
const isAsciiArt = (html: string): boolean => {
  const plain = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"');
  const lines = plain.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length < 3) return false;
  // Count lines with AA-characteristic patterns:
  // - 2+ consecutive fullwidth spaces (used for AA alignment)
  // - box-drawing / structural chars common in AA
  // Symbols also common in plain text (●◎★ etc.) count only when 3+ appear in one line,
  // so a sentence like 「途中から●になる」 is not mistaken for AA.
  const aaChars = /[─━│┃┌┐└┘├┤┬┴┼╋▓░▒█┏┓┗┛┠┨┯┷┿╂┣┫┳┻╀]/;
  const commonSymbols = /[▀▄■□◆◇○●◎△▽☆★♪♂♀]/g;
  const fullwidthSpaces = /\u3000{2,}/;
  // Consecutive halfwidth katakana / special symbols often in AA
  const structuralPattern = /[|/\\＿＼／｜()（）{}＜＞]{3,}/;
  let aaLineCount = 0;
  for (const line of lines) {
    if (
      fullwidthSpaces.test(line) ||
      aaChars.test(line) ||
      structuralPattern.test(line) ||
      (line.match(commonSymbols)?.length ?? 0) >= 3
    ) {
      aaLineCount++;
    }
  }
  return aaLineCount / lines.length >= 0.4;
};

const YOUTUBE_VIDEO_ID_RE = /(?:youtu\.be\/|youtube\.com\/(?:embed\/|shorts\/|watch\?[^"]*v=))([A-Za-z0-9_-]{11})/i;
const extractYoutubeVideoId = (url: string): string | null => {
  const m = url.match(YOUTUBE_VIDEO_ID_RE);
  return m ? m[1] : null;
};
// X (Twitter) のポスト URL から status ID を取り出す (Rust 側 extract_tweet_id と同じ判定)。
const TWEET_STATUS_RE = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]+|i\/web)\/status(?:es)?\/(\d+)/i;
const extractTweetId = (url: string): string | null => {
  const m = url.match(TWEET_STATUS_RE);
  return m ? m[1] : null;
};
const isMacPlatform =
  typeof navigator !== "undefined" && /Macintosh|Mac OS X/.test(navigator.userAgent);
const isLinuxPlatform =
  typeof navigator !== "undefined" &&
  /Linux|X11/.test(navigator.userAgent) &&
  !/Android/.test(navigator.userAgent);

// 設定のフォント候補。OS によって入っているフォントが違うので、選んでも効かない項目を
// 並べないよう標準搭載のものだけを出す。Noto Sans JP はどの OS でも標準ではないが、
// どこでも自由に導入でき :root のフォールバックにも入れてあるので全 OS で残す。
const FONT_OPTIONS: { value: string; label: string }[] = isMacPlatform
  ? [
      { value: "'Hiragino Sans', 'Hiragino Kaku Gothic ProN', sans-serif", label: "ヒラギノ角ゴ" },
      { value: "'Hiragino Maru Gothic ProN', sans-serif", label: "ヒラギノ丸ゴ" },
      { value: "'YuGothic', sans-serif", label: "游ゴシック体" },
      { value: "'Osaka', sans-serif", label: "Osaka" },
      { value: "'Osaka-Mono', monospace", label: "Osaka−等幅" },
      { value: "'Noto Sans JP', sans-serif", label: "Noto Sans JP" },
      { value: "monospace", label: "等幅" },
    ]
  : isLinuxPlatform
    ? [
        { value: "'Noto Sans CJK JP', sans-serif", label: "Noto Sans CJK JP" },
        { value: "'IPAGothic', sans-serif", label: "IPAゴシック" },
        { value: "'IPAPGothic', sans-serif", label: "IPA Pゴシック" },
        { value: "'VL Gothic', sans-serif", label: "VL ゴシック" },
        { value: "'Noto Sans JP', sans-serif", label: "Noto Sans JP" },
        { value: "monospace", label: "等幅" },
      ]
    : [
        { value: "'MS Gothic', monospace", label: "MS ゴシック" },
        { value: "'MS PGothic', sans-serif", label: "MS Pゴシック" },
        { value: "'Meiryo', sans-serif", label: "メイリオ" },
        { value: "'Yu Gothic UI', sans-serif", label: "Yu Gothic UI" },
        { value: "'BIZ UDGothic', sans-serif", label: "BIZ UDゴシック" },
        { value: "'Noto Sans JP', sans-serif", label: "Noto Sans JP" },
        { value: "monospace", label: "等幅" },
      ];
const launchYoutubePip = (videoId: string, fallbackUrl: string): void => {
  if (isMacPlatform) {
    // Mac (WKWebView) では YouTube embed が動かないため標準ブラウザで開く
    if (isTauriRuntime()) {
      void invoke("open_external_url", { url: fallbackUrl }).catch(() => window.open(fallbackUrl, "_blank"));
    } else {
      window.open(fallbackUrl, "_blank");
    }
    return;
  }
  if (isTauriRuntime()) {
    void invoke("open_youtube_pip", { videoId }).catch((err) => {
      console.warn("open_youtube_pip failed", err);
      window.open(fallbackUrl, "_blank");
    });
  } else {
    window.open(fallbackUrl, "_blank");
  }
};

// OGP ドメイン許可/ブロック判定。ホスト名のサフィックス一致・大小無視。
const ogpHostOfUrl = (url: string): string => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
};
const ogpHostMatchesList = (host: string, list: string[]): boolean => {
  if (!host) return false;
  return list.some((d) => {
    const dom = d.trim().toLowerCase().replace(/^www\./, "");
    if (!dom) return false;
    return host === dom || host.endsWith("." + dom);
  });
};
// block は常に除外、allow は空なら全許可・登録ありならそのドメインのみ許可。
const ogpDomainAllowed = (url: string, allow: string[], block: string[]): boolean => {
  const host = ogpHostOfUrl(url);
  if (!host) return false;
  if (ogpHostMatchesList(host, block)) return false;
  if (allow.length > 0 && !ogpHostMatchesList(host, allow)) return false;
  return true;
};

const renderResponseBody = (html: string, opts?: { hideImages?: boolean; imageSizeLimitKb?: number; thumbAutoLoad?: boolean; youtubeThumbs?: boolean; ogpCards?: boolean; tweetCards?: boolean; ogpAllow?: string[]; ogpBlock?: string[]; knownIds?: { has: (id: string) => boolean }; idColor?: boolean; darkMode?: boolean; imgurAlbums?: Record<string, ImgurAlbumEntry>; imgurAlbumsRevealed?: { has: (key: string) => boolean } }): { __html: string } => {
  let safe = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<a\s[^>]*>(.*?)<\/a>/gi, "$1")
    .replace(/<[^>]+>/g, "");
  safe = decodeHtmlEntities(safe);
  safe = safe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  if (opts?.hideImages) {
    // Remove image URL lines entirely
    safe = safe.split("\n").filter((line) => !/(?:https?:\/\/|ttps?:\/\/|ps:\/\/|s:\/\/|(?<![a-zA-Z]):\/\/|(?<!\S)(?:[a-zA-Z0-9][-a-zA-Z0-9]*\.)+[a-zA-Z]{2,}\/)[^\s<>&"\u0080-\uFFFF]+\.(?:jpg|jpeg|png|gif|webp)/i.test(line) && !(line.match(BARE_IMGUR_TEXT_RE) ?? []).some((m) => bareImgurImageUrlFromText(m)) && !(line.match(IMGUR_ALBUM_TEXT_RE) ?? []).some((m) => imgurAlbumKeyFromText(m))).join("\n");
  }
  safe = safe.replace(/\n/g, "<br>");
  const collectedThumbs: string[] = [];
  // サムネイルの自動読み込みを切っているときは <img> を作らず、プレースホルダだけ置く。
  // クリックで実体に差し替える処理はサイズ制限のゲートと同じものを使い回す。
  const manualThumbs = opts?.thumbAutoLoad === false;
  const sizeGated = opts?.imageSizeLimitKb && opts.imageSizeLimitKb > 0;
  // force は「クリックでアルバムを表示」を押したあとのアルバム画像。押した時点で
  // 読み込みに同意しているので、1 枚ずつのプレースホルダには戻さない。
  const pushImageThumb = (href: string, force = false) => {
    if (manualThumbs && !force) {
      collectedThumbs.push(`<span class="thumb-link thumb-size-gate" data-lightbox-src="${href}"><span class="thumb-gate-blocked thumb-gate-manual" data-reveal-src="${href}">クリックで表示</span></span>`);
    } else if (sizeGated) {
      collectedThumbs.push(`<span class="thumb-link thumb-size-gate" data-lightbox-src="${href}" data-gate-src="${href}" data-size-limit="${opts.imageSizeLimitKb}"><span class="thumb-gate-loading">画像を確認中…</span></span>`);
    } else {
      collectedThumbs.push(`<span class="thumb-link" data-lightbox-src="${href}"><img class="response-thumb" src="${href}" loading="lazy" referrerpolicy="no-referrer" alt="" /></span>`);
    }
  };
  // Imgur のアルバム。解決前は「確認中」の枠を置き、App 側が画面に入った枠から
  // resolve_imgur_album を呼んで imgurAlbums に結果を入れると、次の描画で画像が並ぶ。
  // サムネの自動読み込みを切っているときは、押されるまで Imgur へ問い合わせない。
  const seenAlbumKeys = new Set<string>();
  const pushImgurAlbumThumbs = (key: string, href: string) => {
    if (seenAlbumKeys.has(key)) return;
    seenAlbumKeys.add(key);
    const entry = opts?.imgurAlbums?.[key];
    const revealed = opts?.imgurAlbumsRevealed?.has(key) ?? false;
    if (entry === undefined) {
      if (manualThumbs && !revealed) {
        collectedThumbs.push(`<span class="thumb-link thumb-size-gate imgur-album-gate"><span class="thumb-gate-blocked thumb-gate-manual" data-reveal-imgur-album="${key}" data-album-url="${href}">クリックでアルバムを表示</span></span>`);
      } else {
        collectedThumbs.push(`<span class="thumb-link imgur-album-slot" data-imgur-album="${key}" data-album-url="${href}"><span class="thumb-gate-loading">アルバムを確認中…</span></span>`);
      }
      return;
    }
    if (entry === null) return;
    const shown = entry.images.slice(0, IMGUR_ALBUM_MAX_THUMBS);
    for (const src of shown) pushImageThumb(src, revealed);
    const more = entry.images.length - shown.length + entry.unlisted;
    if (more > 0) {
      collectedThumbs.push(`<a class="body-link imgur-album-more" href="${href}" target="_blank" rel="noopener" title="アルバムの残りを開く">+${more}枚</a>`);
    }
  };
  if (!opts?.hideImages) {
    safe = safe.replace(
      /((?:https?:\/\/|ttps?:\/\/|ps:\/\/|s:\/\/|(?<![a-zA-Z]):\/\/)[^\s<>&"\u0080-\uFFFF]+\.(?:jpg|jpeg|png|gif|webp)(?:\?[^\s<>&"\u0080-\uFFFF]*(?:&amp;[^\s<>&"\u0080-\uFFFF]*)*)?|(?<!\S)(?:[a-zA-Z0-9][-a-zA-Z0-9]*\.)+[a-zA-Z]{2,}\/[^\s<>&"\u0080-\uFFFF]*\.(?:jpg|jpeg|png|gif|webp)(?:\?[^\s<>&"\u0080-\uFFFF]*(?:&amp;[^\s<>&"\u0080-\uFFFF]*)*)?)/gi,
      (match) => {
        const href = normalizeExternalUrl(match);
        if (!href) return match;
        pushImageThumb(href);
        return `<a class="body-link body-link-image" href="${href}" target="_blank" rel="noopener">${match}</a>`;
      }
    );
  }
  // 動画ファイルへの直リンク (.mp4 / .webm / .mov) はサムネ行にプレイヤーを置く。
  // 直リンク画像と同じく URL 自体はリンクとして残す。
  // <video> は referrerpolicy を持てないが、ページ全体を no-referrer にしてあるので
  // twimg の referer 403 を回避できる。直リンクにはポスター画像が無いため、#t=0.1 の
  // メディアフラグメントで先頭フレームをサムネ代わりに表示する (preload="metadata")。
  // twimg は開いた時点で先頭フレームを読む。それ以外のサーバーは本文を開いただけで
  // 知らない相手へ通信させないよう、「クリックで動画を表示」から始める
  // (画像のサイズ制限は動画には効かないため)。
  if (!opts?.hideImages) {
    safe = safe.replace(
      /((?:https?:\/\/|ttps?:\/\/|ps:\/\/|s:\/\/|(?<![a-zA-Z]):\/\/)[^\s<>&"\u0080-\uFFFF]+\.(?:mp4|webm|mov)(?:\?[^\s<>&"\u0080-\uFFFF]*(?:&amp;[^\s<>&"\u0080-\uFFFF]*)*)?|(?<!\S)(?:[a-zA-Z0-9][-a-zA-Z0-9]*\.)+[a-zA-Z]{2,}\/[^\s<>&"\u0080-\uFFFF]*\.(?:mp4|webm|mov)(?:\?[^\s<>&"\u0080-\uFFFF]*(?:&amp;[^\s<>&"\u0080-\uFFFF]*)*)?)(?![^\s<>&"\u0080-\uFFFF])/gi,
      (match) => {
        const href = normalizeExternalUrl(match);
        if (!href) return match;
        if (/^https?:\/\/video\.twimg\.com\//i.test(href)) {
          // 自動読み込みを切っているときは先頭フレームの取得もしない (preload="none")。
          collectedThumbs.push(`<video class="inline-video" src="${href}#t=0.1" controls preload="${manualThumbs ? "none" : "metadata"}" playsinline></video>`);
        } else {
          collectedThumbs.push(`<span class="thumb-link thumb-size-gate video-gate"><span class="thumb-gate-blocked thumb-gate-manual" data-reveal-video="${href}">▶ クリックで動画を表示</span></span>`);
        }
        return `<a class="body-link" href="${href}" target="_blank" rel="noopener">${match}</a>`;
      }
    );
  }
  // Linkify non-image URLs (must run after image thumb replacement)
  safe = safe.replace(
    /((?:https?:\/\/|ttps?:\/\/|ps:\/\/|s:\/\/|(?<![a-zA-Z]):\/\/)[^\s<>&"\u0080-\uFFFF]+(?:&amp;[^\s<>&"\u0080-\uFFFF]*)*|(?<!\S)(?:[a-zA-Z0-9][-a-zA-Z0-9]*\.)+[a-zA-Z]{2,}\/[^\s<>&"\u0080-\uFFFF]+(?:&amp;[^\s<>&"\u0080-\uFFFF]*)*)/gi,
    (match) => {
      // Skip if already inside a thumb-link or img tag
      if (match.match(/\.(jpg|jpeg|png|gif|webp)(\?|$)/i)) return match;
      // 動画の直リンクは上でリンク化済みなので二重リンク化しない
      // (hideImages 時は変換していないので通常リンクとして処理する)
      if (!opts?.hideImages && /\.(?:mp4|webm|mov)(?:\?|$)/i.test(match)) return match;
      const href = normalizeExternalUrl(match);
      if (!href) return match;
      // 拡張子なしの Imgur 直リンクは補った URL で画像として扱う (表示文字列は投稿のまま)。
      // リンク先も補った URL にして、ホバープレビューの拡張子判定に乗せる。
      const albumKey = opts?.hideImages ? null : imgurAlbumKey(href);
      if (albumKey) {
        pushImgurAlbumThumbs(albumKey, href);
        return `<a class="body-link body-link-imgur-album" href="${href}" target="_blank" rel="noopener">${match}</a>`;
      }
      const imgurHref = opts?.hideImages ? null : bareImgurImageUrl(href);
      if (imgurHref) {
        pushImageThumb(imgurHref);
        return `<a class="body-link body-link-image" href="${imgurHref}" target="_blank" rel="noopener">${match}</a>`;
      }
      return `<a class="body-link" href="${href}" target="_blank" rel="noopener">${match}</a>`;
    }
  );
  // >> range (>>2-10)
  safe = safe.replace(
    /&gt;&gt;(\d+)-(\d+)/g,
    (_m, s: string, e: string) => `<span class="anchor-ref" data-anchor="${s}" data-anchor-end="${e}" role="link" tabindex="0">&gt;&gt;${s}-${e}</span>`
  );
  // >> comma (>>2,3) — keep original display
  safe = safe.replace(
    /&gt;&gt;(\d+(?:[,、]\d+)+)/g,
    (_m, nums: string) => {
      const first = nums.split(/[,、]/)[0];
      return `<span class="anchor-ref" data-anchor="${first}" data-anchors="${nums.replace(/、/g, ",")}" role="link" tabindex="0">&gt;&gt;${nums}</span>`;
    }
  );
  // >> single (>>2)
  safe = safe.replace(
    /&gt;&gt;(\d+)/g,
    '<span class="anchor-ref" data-anchor="$1" role="link" tabindex="0">&gt;&gt;$1</span>'
  );
  // > range (>2-10)
  safe = safe.replace(
    /&gt;(\d+)-(\d+)/g,
    (_m, s: string, e: string) => `<span class="anchor-ref" data-anchor="${s}" data-anchor-end="${e}" role="link" tabindex="0">&gt;${s}-${e}</span>`
  );
  // > comma (>2,3) — keep original display
  safe = safe.replace(
    /&gt;(\d+(?:[,、]\d+)+)/g,
    (_m, nums: string) => {
      const first = nums.split(/[,、]/)[0];
      return `<span class="anchor-ref" data-anchor="${first}" data-anchors="${nums.replace(/、/g, ",")}" role="link" tabindex="0">&gt;${nums}</span>`;
    }
  );
  // > single (>2)
  safe = safe.replace(
    /&gt;(\d+)/g,
    '<span class="anchor-ref" data-anchor="$1" role="link" tabindex="0">&gt;$1</span>'
  );
  // 本文に書かれた ID (「ID:rkx/KRLd0」のように誰かを指して引用したもの) を、レス
  // ヘッダの ID セルと同じホバーポップアップのトリガーにする。装飾するのは
  // opts.knownIds に入っている「このスレに実在する ID」だけ。他スレや過去ログから
  // 貼られた ID まで装飾すると、下線は出るのにポップアップが空という一番分かりにくい
  // 状態になる。色もヘッダと同じ getIdColor を使うので、同じ人だと一目で分かる。
  // タグの中は触らない (highlightHtmlPreservingTags と同じ split のイディオム)。
  // href や data-* の中に span を差し込むと属性ごと壊れる。本文の大半は ID: を
  // 含まないので、先に includes で安く弾く。
  if (opts?.knownIds && safe.includes("ID:")) {
    const known = opts.knownIds;
    safe = safe
      .split(/(<[^>]+>)/g)
      .map((part) =>
        part.startsWith("<")
          ? part
          // 直前が英数字なら拾わない (GUID: などの末尾一致を避ける)。5ch の ID は
          // base64 の文字種なので、日本語や句読点のところで自然に切れる。文字種を
          // この範囲に限っているので、引用符が混ざって属性が壊れることはない。
          : part.replace(/(?<![A-Za-z0-9])ID:([A-Za-z0-9+\/]{4,24})/g, (m, id: string) =>
              known.has(id)
                ? opts?.idColor === false
                  // 色分けオフ。色を一切付けないと本文と見分けが付かず、ポップアップが
                  // 出ることに気付けないので、ヘッダの ID セルと同じ灰色に揃える。
                  ? `<span class="body-id-ref body-id-ref-plain popup-id-trigger" data-popup-id="${id}">${m}</span>`
                  : `<span class="body-id-ref popup-id-trigger" data-popup-id="${id}" style="color:${getIdColor(id, opts?.darkMode)}">${m}</span>`
                : m,
            ),
      )
      .join("");
  }
  // Convert sssp:// BE icons to https:// img preview
  safe = safe.replace(
    /sssp:\/\/(img\.5ch\.net\/[^\s<>&]+|img\.5ch\.io\/[^\s<>&]+)/gi,
    (_match, path) => `<img class="be-icon" src="https://${(path as string).replace("img.5ch.net", "img.5ch.io")}" loading="lazy" alt="BE" />`
  );
  if (opts?.youtubeThumbs) {
    const seenIds = new Set<string>();
    const linkRe = /<a class="body-link" href="([^"]+)"/g;
    let lm: RegExpExecArray | null;
    while ((lm = linkRe.exec(safe)) !== null) {
      const href = lm[1];
      const videoId = extractYoutubeVideoId(href);
      if (!videoId) continue;
      if (seenIds.has(videoId)) continue;
      seenIds.add(videoId);
      const thumbUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      if (manualThumbs) {
        // ▶ はサムネに重ねる作りなので、読み込む前は出さない。クリックしてサムネが
        // 出れば ▶ も一緒に現れる。
        collectedThumbs.push(`<span class="thumb-link youtube-thumb thumb-size-gate" data-lightbox-src="${href}"><span class="thumb-gate-blocked thumb-gate-manual" data-reveal-src="${thumbUrl}">クリックで表示</span></span>`);
      } else {
        collectedThumbs.push(`<span class="thumb-link youtube-thumb" data-lightbox-src="${href}"><img class="response-thumb youtube-thumb-img" src="${thumbUrl}" loading="lazy" referrerpolicy="no-referrer" alt="YouTube" /><span class="youtube-play-icon" aria-hidden="true">▶</span></span>`);
      }
    }
  }
  if (collectedThumbs.length > 0) {
    safe += `<div class="response-thumbs-row">${collectedThumbs.join("")}</div>`;
  }
  // OGP カード用プレースホルダ。実データは非同期取得後に IntersectionObserver で
  // 埋め込む (App 内の ogp fill エフェクト)。YouTube はサムネ、5ch 内部リンク・画像は対象外。
  if (opts?.ogpCards || opts?.tweetCards) {
    const ogpSlots: string[] = [];
    const seenUrls = new Set<string>();
    const linkRe = /<a class="body-link" href="([^"]+)"/g;
    let om: RegExpExecArray | null;
    while ((om = linkRe.exec(safe)) !== null) {
      const href = om[1];
      if (seenUrls.has(href)) continue;
      if (extractYoutubeVideoId(href)) continue;
      if (/^https?:\/\/[^/]*\.5ch\.(net|io)\//i.test(href)) continue;
      if (!ogpDomainAllowed(href, opts.ogpAllow ?? [], opts.ogpBlock ?? [])) continue;
      // X のポストは syndication API から取れるので専用のポストカードにする。
      // ポストカードが OFF のときは通常の OGP カードのスロットとして扱う (フォールバック)。
      const tweetId = opts.tweetCards ? extractTweetId(href) : null;
      if (tweetId) {
        seenUrls.add(href);
        ogpSlots.push(`<div class="ogp-card-slot tweet-card-slot" data-ogp-url="${href}" data-tweet-id="${tweetId}"></div>`);
      } else {
        if (!opts.ogpCards) continue;
        seenUrls.add(href);
        ogpSlots.push(`<div class="ogp-card-slot" data-ogp-url="${href}"></div>`);
      }
      if (ogpSlots.length >= 4) break;
    }
    if (ogpSlots.length > 0) {
      safe += `<div class="ogp-cards">${ogpSlots.join("")}</div>`;
    }
  }
  return { __html: safe };
};
const renderResponseBodyHighlighted = (html: string, query: string, highlightWords: { value: string; color: string }[], opts?: { hideImages?: boolean; imageSizeLimitKb?: number; thumbAutoLoad?: boolean; youtubeThumbs?: boolean; ogpCards?: boolean; tweetCards?: boolean; ogpAllow?: string[]; ogpBlock?: string[]; knownIds?: { has: (id: string) => boolean }; idColor?: boolean; darkMode?: boolean; imgurAlbums?: Record<string, ImgurAlbumEntry>; imgurAlbumsRevealed?: { has: (key: string) => boolean } }): { __html: string } => {
  let out = renderResponseBody(html, opts).__html;
  out = highlightEntriesPreservingTags(out, highlightWords);
  out = highlightHtmlPreservingTags(out, query);
  return { __html: out };
};

// OGP カード (fetch_ogp_card コマンドの返却型)
type OgpCardData = {
  url: string;
  title?: string | null;
  description?: string | null;
  image?: string | null;
  siteName?: string | null;
};

// OGP ドメイン許可/ブロックリスト (ogp_domain_filters.json)
type OgpDomainFilters = { allow: string[]; block: string[] };
const escapeOgpText = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// OGP カードを描画すべきか (タイトルか画像が無ければ素っ気ないカードになるので出さない)
const ogpCardHasContent = (card: OgpCardData): boolean =>
  Boolean((card.title && card.title.trim()) || (card.image && /^https?:\/\//i.test(card.image)));
// カードの innerHTML を生成。クリックは既存の a.body-link 委譲で外部ブラウザに開く。
const buildOgpCardHtml = (card: OgpCardData): string => {
  const title = card.title ? escapeOgpText(card.title.trim()) : "";
  const desc = card.description ? escapeOgpText(card.description.trim()) : "";
  let host = "";
  try { host = new URL(card.url).hostname.replace(/^www\./, ""); } catch { host = ""; }
  const site = card.siteName ? escapeOgpText(card.siteName.trim()) : escapeOgpText(host);
  const img = card.image && /^https?:\/\//i.test(card.image)
    ? `<span class="ogp-card-thumb"><img src="${escapeOgpText(card.image)}" loading="lazy" referrerpolicy="no-referrer" alt="" /></span>`
    : "";
  // マウスオーバー時に説明文の全文 (カード内では2行にクランプ) とリンク先 URL を
  // カード下部にオーバーレイ表示し、リンクを開くかどうかの判断材料にする。
  const url = escapeOgpText(card.url);
  const hover = `<span class="ogp-card-hover" aria-hidden="true">`
    + (desc ? `<span class="ogp-card-hover-desc">${desc}</span>` : "")
    + `<span class="ogp-card-hover-url">${url}</span>`
    + `</span>`;
  return `<a class="body-link ogp-card" href="${url}" target="_blank" rel="noopener">`
    + img
    + `<span class="ogp-card-main">`
    + (title ? `<span class="ogp-card-title">${title}</span>` : "")
    + (desc ? `<span class="ogp-card-desc">${desc}</span>` : "")
    + (site ? `<span class="ogp-card-site">${site}</span>` : "")
    + `</span>`
    + hover
    + `</a>`;
};

// X ポストカード (fetch_tweet_card コマンドの返却型)
type TweetPhotoData = { url: string; width: number; height: number };
type TweetCardData = {
  url: string;
  id: string;
  text: string;
  authorName: string;
  authorHandle: string;
  authorAvatar?: string | null;
  isVerified: boolean;
  createdAt?: string | null;
  favoriteCount?: number | null;
  replyCount?: number | null;
  photos: TweetPhotoData[];
  hasVideo: boolean;
  videoUrl?: string | null;
  videoPoster?: string | null;
  isGif?: boolean;
  quotedAuthor?: string | null;
  quotedText?: string | null;
};

// 1.2万 -> "1.2万" のように日本語圏で読みやすい桁に丸める
const formatTweetCount = (n: number): string => {
  if (n >= 100000000) return `${(n / 100000000).toFixed(1).replace(/\.0$/, "")}億`;
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, "")}万`;
  return String(n);
};
const formatTweetDate = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
};
// 本文中の URL / @メンション / #ハッシュタグ をリンク風に装飾する。
// 実際の遷移はカード全体のクリック委譲に任せるので、内側は span のままにしてネストした
// アンカーを作らない (a の中に a は不正で、クリック判定も壊れる)。
const decorateTweetText = (text: string): string =>
  escapeOgpText(text)
    .replace(/(https?:\/\/[^\s<]+)/g, '<span class="tweet-card-link">$1</span>')
    .replace(/(^|[\s(])@([A-Za-z0-9_]{1,15})/g, '$1<span class="tweet-card-link">@$2</span>')
    .replace(/(^|[\s(])(#[^\s<#]+)/g, '$1<span class="tweet-card-link">$2</span>')
    .replace(/\n/g, "<br />");

// ポストカードの innerHTML を生成。OGP カードと同じく a.body-link のクリック委譲で
// 外部ブラウザに開く。画像は width/height からアスペクト比を先に確定させ、
// 遅延ロードでも高さが後から変わらないようにする (既読アンカーのズレ防止)。
const buildTweetCardHtml = (card: TweetCardData): string => {
  const url = escapeOgpText(card.url);
  const avatar = card.authorAvatar && /^https?:\/\//i.test(card.authorAvatar)
    ? `<img class="tweet-card-avatar" src="${escapeOgpText(card.authorAvatar)}" loading="lazy" referrerpolicy="no-referrer" alt="" />`
    : `<span class="tweet-card-avatar tweet-card-avatar-blank" aria-hidden="true"></span>`;
  const badge = card.isVerified ? `<span class="tweet-card-badge" title="認証済み">✓</span>` : "";
  const head = `<span class="tweet-card-head">`
    + avatar
    + `<span class="tweet-card-names">`
    + `<span class="tweet-card-name">${escapeOgpText(card.authorName)}${badge}</span>`
    + `<span class="tweet-card-handle">@${escapeOgpText(card.authorHandle)}</span>`
    + `</span>`
    + `<span class="tweet-card-logo" aria-hidden="true">𝕏</span>`
    + `</span>`;

  const body = card.text ? `<span class="tweet-card-text">${decorateTweetText(card.text)}</span>` : "";

  const quote = card.quotedText
    ? `<span class="tweet-card-quote">`
      + (card.quotedAuthor ? `<span class="tweet-card-quote-author">${escapeOgpText(card.quotedAuthor)}</span>` : "")
      + `<span class="tweet-card-quote-text">${escapeOgpText(card.quotedText)}</span>`
      + `</span>`
    : "";

  const photos = card.photos.length > 0
    ? `<span class="tweet-card-photos tweet-card-photos-${Math.min(card.photos.length, 4)}">`
      + card.photos.map((p) => {
        // width/height 属性 + aspect-ratio で読み込み前から領域を確保する
        const ratio = p.width > 0 && p.height > 0 ? ` style="aspect-ratio:${p.width}/${p.height}"` : "";
        const dim = p.width > 0 && p.height > 0 ? ` width="${p.width}" height="${p.height}"` : "";
        return `<img class="tweet-card-photo" src="${escapeOgpText(p.url)}"${dim}${ratio} loading="lazy" referrerpolicy="no-referrer" alt="" />`;
      }).join("")
      + `</span>`
    : "";

  // mp4 が取れれば <video> でその場再生。取れない動画/GIF は X で開く導線を出す。
  const playable = card.hasVideo && !!card.videoUrl && /^https?:\/\//i.test(card.videoUrl);
  const videoLabel = card.hasVideo && !playable
    ? `<span class="tweet-card-video">▶ 動画つきポスト（クリックで X を開く）</span>`
    : "";

  const metaParts: string[] = [];
  if (typeof card.replyCount === "number" && card.replyCount > 0) metaParts.push(`💬 ${formatTweetCount(card.replyCount)}`);
  if (typeof card.favoriteCount === "number" && card.favoriteCount > 0) metaParts.push(`♡ ${formatTweetCount(card.favoriteCount)}`);
  if (card.createdAt) {
    const d = formatTweetDate(card.createdAt);
    if (d) metaParts.push(d);
  }
  const meta = metaParts.length > 0
    ? `<span class="tweet-card-meta">${metaParts.map(escapeOgpText).join("<span class=\"tweet-card-dot\">·</span>")}</span>`
    : "";

  // <video> はアンカー外の兄弟にする: a.body-link の中に入れるとクリック委譲に
  // 奪われてコントロール操作 (再生/シーク) ができなくなるため。GIF は無音ループ自動再生。
  let videoEl = "";
  if (playable) {
    const src = escapeOgpText(card.videoUrl as string);
    const poster = card.videoPoster && /^https?:\/\//i.test(card.videoPoster)
      ? ` poster="${escapeOgpText(card.videoPoster)}"` : "";
    videoEl = card.isGif
      ? `<video class="tweet-card-video-el" src="${src}"${poster} autoplay loop muted playsinline preload="metadata"></video>`
      : `<video class="tweet-card-video-el" src="${src}"${poster} controls playsinline preload="none"></video>`;
  }

  const main = `<a class="body-link tweet-card-main" href="${url}" target="_blank" rel="noopener">`
    + head + body + quote + photos + videoLabel + meta
    + `</a>`;

  return `<span class="tweet-card">${main}${videoEl}</span>`;
};

// 名前 / ID 用: プレーンテキストを強調エントリ + 検索クエリでハイライト
const renderHighlightedPlainTextWithEntries = (text: string, query: string, entries: { value: string; color: string }[]): { __html: string } => {
  let out = escapeHtml(decodeHtmlEntities(text));
  out = highlightEntriesPreservingTags(out, entries);
  out = highlightHtmlPreservingTags(out, query);
  return { __html: out };
};

// 本文プレビュー (renderResponseBody) の画像検出と同じ2パターンを網羅する:
//  1. スキーム省略込みの `://i.imgur.com/...` (先頭が英字でない `://`)
//  2. スキームなしの裸ホスト `i.imgur.com/...`
// これらを取りこぼすと本文ではプレビューされるのに画像一覧サブペインに出ない。
const IMAGE_URL_RE = /(?:https?:\/\/|ttps?:\/\/|ps:\/\/|s:\/\/|(?<![a-zA-Z]):\/\/)[^\s<>&"\u0080-\uFFFF]+\.(?:jpg|jpeg|png|gif|webp)(?:\?[^\s<>&"\u0080-\uFFFF]*)?|(?<!\S)(?:[a-zA-Z0-9][-a-zA-Z0-9]*\.)+[a-zA-Z]{2,}\/[^\s<>&"\u0080-\uFFFF]*\.(?:jpg|jpeg|png|gif|webp)(?:\?[^\s<>&"\u0080-\uFFFF]*)?/gi;
const extractImageUrls = (html: string): string[] => {
  const plain = html.replace(/<[^>]+>/g, " ");
  const decoded = decodeHtmlEntities(plain);
  const matches = decoded.match(IMAGE_URL_RE) ?? [];
  // Normalize partial URLs
  const urls = matches.map((u) => {
    if (u.startsWith("http")) return u;
    return "https://" + u.replace(/^[^/]*:\/\//, "");
  });
  for (const m of decoded.match(BARE_IMGUR_TEXT_RE) ?? []) {
    const imgur = bareImgurImageUrlFromText(m);
    if (imgur) urls.push(imgur);
  }
  return [...new Set(urls)];
};

// 画像サイズ制限の表示用。本文プレビューと画像一覧サブペインで同じ文言にする
const formatImageByteSize = (size: number): string =>
  size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)}MB` : `${Math.round(size / 1024)}KB`;

const extractWatchoi = (name: string): string | null => {
  const m = name.match(/[(（]([^)）]+)[)）]\s*$/);
  if (!m) return null;
  const inner = m[1].trim();
  // Name suffix in parens with provider + space + code (e.g. "ﾜｯﾁｮｲW 0b6b-v/9N", "JP 0H7f-p4YP")
  if (/\S+\s+\S+/.test(inner)) return inner;
  return null;
};

const extractBeNumber = (...sources: string[]): string | null => {
  const patterns = [
    /BE[:：]\s*(\d+)/i,
    /javascript\s*:\s*be\((\d+)\)/i,
    /\bbe\((\d+)\)/i,
    /[?&]i=(\d+)/i,
    /\/user\/(\d+)\b/i,
  ];
  for (const source of sources) {
    if (!source) continue;
    for (const pattern of patterns) {
      const m = source.match(pattern);
      if (m?.[1]) return m[1];
    }
  }
  return null;
};

// 書き込み欄の本文入力。値を App の state (composeBody) に直結すると 1 打鍵ごとに App 全体
// (スレ一覧・全レス) が描き直されて入力が引っかかるので、表示用の値はここで持ち、App 側へは
// startTransition (低優先度・中断可) で反映する。送信ショートカットと blur の直前は flushSync で
// 親に同期してから親のハンドラを呼ぶので、打った直後に送信・クリアしても本文が欠けない。
type ComposeTextareaProps = {
  value: string;
  onChange: (value: string) => void;
  onKeyDown: KeyboardEventHandler<HTMLTextAreaElement>;
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  fontSize: number;
};
function ComposeTextarea({ value, onChange, onKeyDown, textareaRef, fontSize }: ComposeTextareaProps) {
  const [local, setLocal] = useState(value);
  // 直前に親から受け取った value (派生 state パターン。描画中に ref を書き換えると StrictMode の
  // 二重描画で 2 回目に判定が消えるので、state で持つ)。
  const [prevValue, setPrevValue] = useState(value);
  // 親へ送ってまだ反映を確認していない値 (古い順)。親から来た value がこの中にあれば自分の入力が
  // 追いついただけ。どれとも違えば外部からの変更 (クリア・絵文字挿入・引用など) なので取り込む。
  const sentRef = useRef<string[]>([]);
  // 親の最新ハンドラ。flushSync で親を描き直した直後に呼ぶので ref 経由で最新を参照する。
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;
  if (value !== prevValue) {
    setPrevValue(value);
    if (!sentRef.current.includes(value) && local !== value) setLocal(value);
  }
  useEffect(() => {
    const i = sentRef.current.lastIndexOf(value);
    sentRef.current = i >= 0 ? sentRef.current.slice(i + 1) : [];
  }, [value]);
  const flushToParent = () => {
    if (sentRef.current.length === 0) return;
    flushSync(() => onChange(local));
  };
  return (
    <textarea
      ref={textareaRef}
      className="compose-body"
      value={local}
      onChange={(e) => {
        const v = e.target.value;
        setLocal(v);
        sentRef.current.push(v);
        startTransition(() => onChange(v));
      }}
      onKeyDown={(e) => {
        // 修飾キー付き Enter (送信ショートカット) は親が本文を読むので先に同期する
        if (e.key === "Enter" && (e.shiftKey || e.ctrlKey || e.metaKey)) flushToParent();
        onKeyDownRef.current(e);
      }}
      onBlur={flushToParent}
      placeholder="本文を入力"
      autoFocus
      style={{ fontSize: `${fontSize}px` }}
    />
  );
}

export default function App() {
  const [status, setStatus] = useState("not fetched");
  const [authStatus, setAuthStatus] = useState("not checked");
  const [loginProbe, setLoginProbe] = useState("not run");
  const [postCookieProbe, setPostCookieProbe] = useState("not run");
  const [threadUrl, setThreadUrl] = useState("https://mao.5ch.io/test/read.cgi/ngt/9240230711/");
  const [locationInput, setLocationInput] = useState("https://mao.5ch.io/test/read.cgi/ngt/9240230711/");
  const [postFormProbe, setPostFormProbe] = useState("not run");
  const [postConfirmProbe, setPostConfirmProbe] = useState("not run");
  const [postFinalizePreviewProbe, setPostFinalizePreviewProbe] = useState("not run");
  const [postFinalizeSubmitProbe, setPostFinalizeSubmitProbe] = useState("not run");
  const [allowRealSubmit, setAllowRealSubmit] = useState(false);
  const [metadataUrl, setMetadataUrl] = useState("https://ember-5ch.pages.dev/latest.json");
  const [currentVersion, setCurrentVersion] = useState(typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.0.0");
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [updateProbe, setUpdateProbe] = useState("not run");
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeName, setComposeName] = useState("");
  const [nameHistory, setNameHistory] = useState<string[]>([]);
  // 板ごとに記憶した名前欄の値 (キー: 板URL)。描画には使わないので ref で保持する
  const boardNamesRef = useRef<Record<string, string>>({});
  // 名前欄をユーザーが自分で書き換えたか。書き換えた名前は板を移っても勝手に差し替えない
  const composeNameEditedRef = useRef(false);
  // ON のとき名前欄を記憶しない (開くたびに空、板ごとの名前も入力履歴も使わない)
  const [composeForgetName, setComposeForgetName] = useState(false);
  // 書き込み窓を閉じても本文を残す (既定 OFF: 開き直すたびに空にする)
  const [composeKeepDraft, setComposeKeepDraft] = useState(false);
  // 投稿に成功しても書き込み窓を閉じない (既定 OFF: 従来どおり閉じる)。
  // 本文の下に固定して使っていると、1レスごとに開き直すことになるため。
  const [composeKeepOpenAfterPost, setComposeKeepOpenAfterPost] = useState(false);
  // 「記憶した名前を削除」の確認待ち状態 (2段階クリックで誤操作を防ぐ)
  const [nameClearArmed, setNameClearArmed] = useState(false);
  // 「設定を初期状態に戻す」の確認待ち状態 (同じ 2 段階クリック)
  const [settingsResetArmed, setSettingsResetArmed] = useState(false);
  // 削除完了メッセージ。数秒で自動的に消す
  const [nameClearMsg, setNameClearMsg] = useState("");
  const [composeMail, setComposeMail] = useState("");
  // 書き込み欄を開いたときの sage の初期値。設定画面で変えるもので、これだけが保存される
  const [composeSageDefault, setComposeSageDefault] = useState(false);
  // この書き込みだけの sage。開くたびに既定値へ戻すので、1回限りのつもりで入れた
  // チェック (誤操作も含む) が全スレ・再起動後まで残り続けることがない
  const [composeSage, setComposeSage] = useState(false);
  const [composeBody, setComposeBody] = useState("");
  const [composePreview, setComposePreview] = useState(false);
  // authUrl があるときは、そこを開くボタンを結果の下に出す (kenmo.org の書き込み認証)
  // transient は書き込み成功の一言。読み終えたら要らないので数秒で消す
  // (残すと固定表示で欄の高さを食い、送信ボタンを押し出していた)。失敗や診断の結果は消さない。
  const [composeResult, setComposeResult] = useState<{ ok: boolean; message: string; authUrl?: string; transient?: boolean } | null>(null);
  useEffect(() => {
    if (!composeResult?.transient) return;
    const shown = composeResult;
    const timer = window.setTimeout(() => {
      setComposeResult((cur) => (cur === shown ? null : cur));
    }, COMPOSE_RESULT_TRANSIENT_MS);
    return () => window.clearTimeout(timer);
  }, [composeResult]);
  const [composeSubmitting, setComposeSubmitting] = useState(false);
  const [showNewThreadDialog, setShowNewThreadDialog] = useState(false);
  const [newThreadSubject, setNewThreadSubject] = useState("");
  const [newThreadName, setNewThreadName] = useState("");
  const [newThreadMail, setNewThreadMail] = useState("");
  const [newThreadBody, setNewThreadBody] = useState("");
  const [newThreadResult, setNewThreadResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [newThreadSubmitting, setNewThreadSubmitting] = useState(false);
  const [newThreadDialogSize, setNewThreadDialogSize] = useState<{ w: number; h: number }>(() => {
    try { const v = localStorage.getItem(NEW_THREAD_SIZE_KEY); if (v) return JSON.parse(v); } catch { /* ignore */ }
    return { ...NEW_THREAD_DEFAULT_SIZE };
  });
  const [newThreadDialogPos, setNewThreadDialogPos] = useState<{ x: number; y: number } | null>(() => {
    try {
      const v = localStorage.getItem(NEW_THREAD_POS_KEY);
      if (v) {
        const p = JSON.parse(v);
        if (typeof p?.x === "number" && typeof p?.y === "number") {
          return clampFloatingPosition(p.x, p.y, newThreadDialogSize.w, newThreadDialogSize.h);
        }
      }
    } catch { /* ignore */ }
    return null;
  });
  const newThreadPanelRef = useRef<HTMLDivElement>(null);
  const newThreadDragRef = useRef<{ startX: number; startY: number; startPosX: number; startPosY: number; last: { x: number; y: number } | null } | null>(null);
  const clampNewThreadPosition = (x: number, y: number, w?: number, h?: number) => {
    const el = document.querySelector<HTMLElement>(".new-thread-window");
    return clampFloatingPosition(x, y, w ?? el?.offsetWidth ?? newThreadDialogSize.w, h ?? el?.offsetHeight ?? newThreadDialogSize.h);
  };
  const newThreadNameEditedRef = useRef(false);
  const [postHistory, setPostHistory] = useState<{ time: string; threadUrl: string; body: string; ok: boolean }[]>([]);
  const [postHistoryOpen, setPostHistoryOpen] = useState(false);
  const [postHistoryQuery, setPostHistoryQuery] = useState("");
  // 本文を全部出している履歴の行 (`<スレURL>#<レス番号>`)。既定は 2 行で畳む。
  const [postHistoryExpanded, setPostHistoryExpanded] = useState<Set<string>>(new Set());
  const [myPosts, setMyPosts] = useState<MyPostsMap>(() => {
    try { const v = localStorage.getItem(MY_POSTS_KEY); if (v) return normalizeMyPosts(JSON.parse(v)); } catch { /* ignore */ }
    return {};
  });
  // 一括削除を押したあとの確認待ち。記憶した名前の削除と同じ 2 段階にする。
  const [myPostClearArmed, setMyPostClearArmed] = useState(false);
  const [myPostRecordDisabled, setMyPostRecordDisabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(MY_POST_RECORD_DISABLED_KEY) === "true";
    } catch {
      return false;
    }
  });
  // 記録するかの判定は再取得の useEffect から読むので、ref にも写しておく。
  const myPostRecordDisabledRef = useRef(myPostRecordDisabled);
  myPostRecordDisabledRef.current = myPostRecordDisabled;
  useEffect(() => {
    saveUiSetting(MY_POST_RECORD_DISABLED_KEY, String(myPostRecordDisabled));
  }, [myPostRecordDisabled]);
  const pendingMyPostRef = useRef<{ threadUrl: string; title: string; body: string; prevCount: number } | null>(null);
  // 書き込み履歴からレスを開いたときの飛び先。スレを開いてレスが載るのを待ってから飛ぶ。
  const pendingResponseJumpRef = useRef<{ threadUrl: string; no: number } | null>(null);
  // 同じスレ・同じレスを続けて開いても効くように、要求ごとにカウンタを進める。
  const [responseJumpRequest, setResponseJumpRequest] = useState(0);
  // 巡回は setInterval のクロージャから走るので、myPosts を直接読むと書き込み直後の
  // スレを取りこぼす。ref に写して常に最新を見る。
  const myPostsRef = useRef<MyPostsMap>({});
  const [notifyConfig, setNotifyConfig] = useState<NotifyConfig>({
    enabled: false, webhookUrl: "", discordUserId: "", intervalMin: 10,
  });
  const [notifyMsg, setNotifyMsg] = useState("");
  const [notifyBusy, setNotifyBusy] = useState(false);
  // 最後にディスクへ書いた内容 (JSON 文字列)。読み込み前は null。読んだ直後の
  // 値をそのまま書き戻さないため、および保存に失敗したときに次の変更で
  // 再試行させるために持つ。
  const notifySavedRef = useRef<string | null>(null);
  const notifyCheckedRef = useRef<Record<string, number>>((() => {
    try { const v = localStorage.getItem(NOTIFY_STATE_KEY); if (v) return JSON.parse(v); } catch { /* ignore */ }
    return {};
  })());
  const [postFlowTraceProbe, setPostFlowTraceProbe] = useState("not run");
  const [threadListProbe, setThreadListProbe] = useState("not run");
  const [responseListProbe, setResponseListProbe] = useState("not run");
  const [fetchedThreads, setFetchedThreads] = useState<ThreadListItem[]>([]);
  const [fetchedResponses, setFetchedResponses] = useState<ThreadResponseItem[]>([]);
  const [boardCategories, setBoardCategories] = useState<BoardCategory[]>([]);
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set());
  const [ex0chEnabled, setEx0chEnabled] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(EX0CH_ENABLED_KEY);
      if (raw === null) return true;
      return raw === "true";
    } catch {
      return true;
    }
  });
  // kenmo.org / 00c.org は 5ch 系列ではない 5ch 互換の掲示板なので、既定では
  // 板一覧に出さない。板メニューから表示に切り替える。
  const [kenmoEnabled, setKenmoEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(KENMO_ENABLED_KEY) === "true";
    } catch {
      return false;
    }
  });
  // エッヂ掲示板 (bbs.eddibb.cc) も kenmo.org と同じく既定では出さない。
  const [eddibbEnabled, setEddibbEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(EDDIBB_ENABLED_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [favorites, setFavorites] = useState<FavoritesData>({ boards: [], threads: [] });
  const [ngFilters, setNgFilters] = useState<NgFilters>({ words: [], ids: [], names: [], thread_words: [] });
  const [ngIdExpireDays, setNgIdExpireDays] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(NG_ID_EXPIRE_DAYS_KEY);
      if (raw === null) return 0;
      const n = Number(raw);
      return NG_ID_EXPIRE_DAY_OPTIONS.includes(n) ? n : 0;
    } catch {
      return 0;
    }
  });
  useEffect(() => {
    saveUiSetting(NG_ID_EXPIRE_DAYS_KEY, String(ngIdExpireDays));
  }, [ngIdExpireDays]);
  const [ngChainReplies, setNgChainReplies] = useState<boolean>(() => {
    try {
      return localStorage.getItem(NG_CHAIN_REPLIES_KEY) === "true";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    saveUiSetting(NG_CHAIN_REPLIES_KEY, String(ngChainReplies));
  }, [ngChainReplies]);
  const [ngWordsInThreadList, setNgWordsInThreadList] = useState<boolean>(() => {
    try {
      return localStorage.getItem(NG_WORDS_IN_THREAD_LIST_KEY) !== "false";
    } catch {
      return true;
    }
  });
  useEffect(() => {
    saveUiSetting(NG_WORDS_IN_THREAD_LIST_KEY, String(ngWordsInThreadList));
  }, [ngWordsInThreadList]);
  // 連鎖させるレスに当てるモード。画像 NG は返信側に当てても意味がないので 2 択。
  // 未保存のときは従来の挙動 (あぼーん) を維持する。
  const [ngChainRepliesMode, setNgChainRepliesMode] = useState<NgMode>(() => {
    try {
      return localStorage.getItem(NG_CHAIN_REPLIES_MODE_KEY) === "hide" ? "hide" : "abone";
    } catch {
      return "abone";
    }
  });
  useEffect(() => {
    saveUiSetting(NG_CHAIN_REPLIES_MODE_KEY, ngChainRepliesMode);
  }, [ngChainRepliesMode]);
  const [ngIdPostCount, setNgIdPostCount] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(NG_ID_POST_COUNT_KEY);
      if (raw === null) return 0;
      const n = Number(raw);
      return NG_ID_POST_COUNT_OPTIONS.includes(n) ? n : 0;
    } catch {
      return 0;
    }
  });
  useEffect(() => {
    saveUiSetting(NG_ID_POST_COUNT_KEY, String(ngIdPostCount));
  }, [ngIdPostCount]);
  // 連投 ID に当てるモード。画像 NG は連投対策としては意味がないので 2 択。
  const [ngIdPostCountMode, setNgIdPostCountMode] = useState<NgMode>(() => {
    try {
      return localStorage.getItem(NG_ID_POST_COUNT_MODE_KEY) === "abone" ? "abone" : "hide";
    } catch {
      return "hide";
    }
  });
  useEffect(() => {
    saveUiSetting(NG_ID_POST_COUNT_MODE_KEY, ngIdPostCountMode);
  }, [ngIdPostCountMode]);
  // 同じ本文の連投 NG のモード。null = 無効。ID 連投と同じく画像 NG は選ばせない。
  const [ngDupBodyMode, setNgDupBodyMode] = useState<NgMode | null>(() => {
    try {
      const raw = localStorage.getItem(NG_DUP_BODY_MODE_KEY);
      return raw === "hide" || raw === "abone" ? raw : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    saveUiSetting(NG_DUP_BODY_MODE_KEY, ngDupBodyMode ?? "");
  }, [ngDupBodyMode]);
  const [hlIdExpireDays, setHlIdExpireDays] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(HL_ID_EXPIRE_DAYS_KEY);
      if (raw === null) return 0;
      const n = Number(raw);
      return NG_ID_EXPIRE_DAY_OPTIONS.includes(n) ? n : 0;
    } catch {
      return 0;
    }
  });
  useEffect(() => {
    saveUiSetting(HL_ID_EXPIRE_DAYS_KEY, String(hlIdExpireDays));
  }, [hlIdExpireDays]);
  const [uiZoom, setUiZoom] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(UI_ZOOM_KEY);
      if (raw === null) return 1;
      const n = Number(raw);
      return UI_ZOOM_OPTIONS.some((o) => o.value === n) ? n : 1;
    } catch {
      return 1;
    }
  });
  // 初回にも走るので、これが起動時の倍率の復元も兼ねる (ズーム自体は WebView 側の
  // 状態で、プロセスをまたいでは残らない)。
  useEffect(() => {
    saveUiSetting(UI_ZOOM_KEY, String(uiZoom));
    if (!isTauriRuntime()) return;
    invoke("set_ui_zoom", { factor: uiZoom }).catch((e) => console.warn("set_ui_zoom failed", e));
  }, [uiZoom]);
  // 縦積みへの切り替え。倍率を掛け戻して物理的な幅で判定するので、UI サイズを
  // 上げてもレイアウトは変わらない。
  // 分割線のドラッグ軸 (横 / 縦) もこれで決まるので、CSS クラスだけでなく
  // state としても持つ。
  const [paneLayoutMode, setPaneLayoutMode] = useState<PaneLayoutMode>("classic");
  const [narrowLayout, setNarrowLayout] = useState(false);
  useEffect(() => {
    const apply = () => {
      const maxWidth = paneLayoutMode === "river" ? NARROW_LAYOUT_MAX_WIDTH_RIVER : NARROW_LAYOUT_MAX_WIDTH;
      const narrow = window.innerWidth * uiZoom <= maxWidth;
      document.documentElement.classList.toggle("narrow-layout", narrow);
      document.body.classList.toggle("narrow-layout", narrow);
      setNarrowLayout(narrow);
    };
    apply();
    window.addEventListener("resize", apply);
    return () => window.removeEventListener("resize", apply);
  }, [uiZoom, paneLayoutMode]);
  const [tabWidth, setTabWidth] = useState<TabWidthPref>(() => {
    try {
      return localStorage.getItem(TAB_WIDTH_KEY) === "narrow" ? "narrow" : "normal";
    } catch {
      return "normal";
    }
  });
  useEffect(() => {
    saveUiSetting(TAB_WIDTH_KEY, tabWidth);
  }, [tabWidth]);
  const [tabUniformWidth, setTabUniformWidth] = useState<boolean>(() => {
    try {
      return localStorage.getItem(TAB_UNIFORM_WIDTH_KEY) === "true";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    saveUiSetting(TAB_UNIFORM_WIDTH_KEY, String(tabUniformWidth));
  }, [tabUniformWidth]);
  const [tabMultiRow, setTabMultiRow] = useState<boolean>(() => {
    try {
      return localStorage.getItem(TAB_MULTI_ROW_KEY) === "true";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    saveUiSetting(TAB_MULTI_ROW_KEY, String(tabMultiRow));
  }, [tabMultiRow]);
  // 段数はドラッグで決める寸法なので、設定ファイルではなく他のペイン寸法と
  // 同じ layoutPrefs に置く。
  const [tabRows, setTabRows] = useState(DEFAULT_TAB_ROWS);
  const [touchModePref, setTouchModePref] = useState<TouchModePref>(() => {
    try {
      const raw = localStorage.getItem(TOUCH_MODE_KEY);
      return raw === "on" || raw === "off" ? raw : "auto";
    } catch {
      return "auto";
    }
  });
  const touchModePrefRef = useRef<TouchModePref>(touchModePref);
  touchModePrefRef.current = touchModePref;
  // 直前に触った入力デバイスがタッチだったか。タップ直後の合成 mouseover は
  // 再描画を待たずに届くので、ホバー抑止の判定は state ではなく ref を見る。
  const lastPointerWasTouchRef = useRef<boolean>((() => {
    try {
      return window.matchMedia("(pointer: coarse)").matches;
    } catch {
      return false;
    }
  })());
  const [touchActive, setTouchActive] = useState(lastPointerWasTouchRef.current);
  const resolveTouchMode = (pref: TouchModePref, touch: boolean) =>
    pref === "on" || (pref === "auto" && touch);
  // touchMode は描画用 (CSS の印やタッチ用ボタン)、isTouchMode() はイベント用。
  // 判定式は同じものを使う。
  const touchMode = resolveTouchMode(touchModePref, touchActive);
  const isTouchMode = () => resolveTouchMode(touchModePrefRef.current, lastPointerWasTouchRef.current);
  useEffect(() => {
    saveUiSetting(TOUCH_MODE_KEY, touchModePref);
  }, [touchModePref]);
  useEffect(() => {
    // タッチの根拠にはタッチイベントそのものを使う。pointerType は環境によっては
    // タップでも mouse で届く (合成イベント) ので、タッチ方向の判定にしか使わない。
    let lastTouchAt = 0;
    let mouseMoves = 0;
    let mouseFrom: { x: number; y: number } | null = null;
    const enterTouch = () => {
      lastTouchAt = Date.now();
      mouseMoves = 0;
      mouseFrom = null;
      if (lastPointerWasTouchRef.current) return;
      lastPointerWasTouchRef.current = true;
      setTouchActive(true);
    };
    const onTouchStart = () => enterTouch();
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "touch" || e.pointerType === "pen") enterTouch();
    };
    // マウスへ戻す側は慎重にする。モードが行き来すると再描画とタップ領域の
    // 付け替えがスクロール中に走って、指の追従が壊れる。
    const onPointerMove = (e: PointerEvent) => {
      if (!lastPointerWasTouchRef.current) return;
      if (e.pointerType && e.pointerType !== "mouse") {
        enterTouch();
        return;
      }
      if (Date.now() - lastTouchAt < MOUSE_TAKEOVER_QUIET_MS) return;
      if (!mouseFrom) {
        mouseFrom = { x: e.clientX, y: e.clientY };
        mouseMoves = 1;
        return;
      }
      mouseMoves += 1;
      const moved = Math.hypot(e.clientX - mouseFrom.x, e.clientY - mouseFrom.y);
      if (mouseMoves < MOUSE_TAKEOVER_MOVES || moved < MOUSE_TAKEOVER_DISTANCE) return;
      lastPointerWasTouchRef.current = false;
      setTouchActive(false);
    };
    // touch* は passive で登録する (スクロールを妨げないため)。
    window.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
    window.addEventListener("touchmove", onTouchStart, { capture: true, passive: true });
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointermove", onPointerMove, true);
    return () => {
      window.removeEventListener("touchstart", onTouchStart, true);
      window.removeEventListener("touchmove", onTouchStart, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointermove", onPointerMove, true);
    };
  }, []);
  // CSS 側でタップ領域を広げるための印。
  useEffect(() => {
    document.documentElement.classList.toggle("touch-mode", touchMode);
    document.body.classList.toggle("touch-mode", touchMode);
  }, [touchMode]);
  const [highlightFilters, setHighlightFilters] = useState<HighlightFilters>({ words: [], ids: [], names: [] });
  // 手動「ここまで読んだ」マーカー: board_url -> thread_key -> response_no
  const [readMarker, setReadMarker] = useState<Record<string, Record<string, number>>>({});
  const [ngImageFilter, setNgImageFilter] = useState<NgImageFilter>({ entries: [], threshold: 10 });
  const ngImageHashCacheRef = useRef(new Map<string, string | "pending" | "error">());
  const [imageContextMenu, setImageContextMenu] = useState<{ x: number; y: number; url: string } | null>(null);
  const imageContextMenuRef = useRef<HTMLDivElement>(null);
  const [youtubeContextMenu, setYoutubeContextMenu] = useState<{ x: number; y: number; url: string } | null>(null);
  const youtubeContextMenuRef = useRef<HTMLDivElement>(null);
  const [ngImagePanelOpen, setNgImagePanelOpen] = useState(false);
  const [ngDefaultMode, setNgDefaultMode] = useState<NgMode>(() => {
    try {
      const v = localStorage.getItem(NG_DEFAULT_MODE_KEY);
      return v === "abone" || v === "hide-images" ? v : "hide";
    } catch {
      return "hide";
    }
  });
  useEffect(() => {
    saveUiSetting(NG_DEFAULT_MODE_KEY, ngDefaultMode);
  }, [ngDefaultMode]);
  // NG パネルの選択欄。1 件ごとに変えられ、開き直すと既定の動作から始まる。
  const [ngAddMode, setNgAddMode] = useState<NgMode>(ngDefaultMode);
  const [threadNgOpen, setThreadNgOpen] = useState(false);
  const [threadNgInput, setThreadNgInput] = useState("");
  const [threadCategories, setThreadCategories] = useState<ThreadCategory[]>(() => {
    try {
      const raw = localStorage.getItem(THREAD_CATEGORIES_KEY);
      if (!raw) return [];
      return sanitizeThreadCategoryList(JSON.parse(raw));
    } catch (e) {
      console.warn("desktop.threadCategories.v1 load failed", e);
      return [];
    }
  });
  useEffect(() => {
    saveUiJson(THREAD_CATEGORIES_KEY, JSON.stringify(threadCategories));
  }, [threadCategories]);
  const [threadCategoryPanelOpen, setThreadCategoryPanelOpen] = useState(false);
  const [categoryAddKeyword, setCategoryAddKeyword] = useState("");
  const [categoryAddColor, setCategoryAddColor] = useState<string>("yellow");
  const [threadCategoryFilter, setThreadCategoryFilter] = useState<string | null>(null);
  const [ngPanelOpen, setNgPanelOpen] = useState(false);
  // ヘッダを掴んで動かせるパネル。書き込みウィンドウと同じ操作感にする。
  // 掴んだときの大きさも持っておき、閉じているパネルもウィンドウの縮小に合わせて寄せられるようにする
  const [panelPositions, setPanelPositions] = useState<Partial<Record<DraggablePanelKey, { x: number; y: number; w: number; h: number }>>>({});
  const panelDragRef = useRef<{ key: DraggablePanelKey; startX: number; startY: number; startPosX: number; startPosY: number; w: number; h: number } | null>(null);
  // 動かしていないパネルは CSS の既定位置 (left/bottom) のままにする
  const panelPosStyle = (key: DraggablePanelKey): CSSProperties => {
    const pos = panelPositions[key];
    return pos ? { left: pos.x, top: pos.y, right: "auto", bottom: "auto" } : {};
  };
  // ヘッダ内のボタン等を押したときはドラッグ開始しない (閉じるボタンが効かなくなるため)
  const startPanelDrag = (key: DraggablePanelKey) => (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button, input, select, textarea")) return;
    e.preventDefault();
    const rect = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
    panelDragRef.current = { key, startX: e.clientX, startY: e.clientY, startPosX: rect.left, startPosY: rect.top, w: rect.width, h: rect.height };
    setPanelPositions((prev) => ({ ...prev, [key]: { x: rect.left, y: rect.top, w: rect.width, h: rect.height } }));
    document.body.style.userSelect = "none";
    document.body.style.cursor = "move";
  };
  const [showBoardButtons, setShowBoardButtons] = useState(false);
  // 板ボタンバーの先頭に「★お気に入り」(お気に入りスレ一覧を板のように開く) を出すか
  const [favBoardButtonEnabled, setFavBoardButtonEnabled] = useState(true);
  const [toolBarVisible, setToolBarVisible] = useState(true);
  const [responseNavBarVisible, setResponseNavBarVisible] = useState(true);
  // レスナビバーを隠していると検索欄そのものが無くなるので、Ctrl+F が無反応になる。
  // そのときだけ一時的に出す。設定 (responseNavBarVisible) は書き換えないので、
  // Escape で閉じれば元の「隠す」状態に戻る。
  const [responseNavBarForced, setResponseNavBarForced] = useState(false);
  // 設定で常時表示に戻したら一時表示のフラグは要らない。残しておくと、設定を
  // オンにしてまたオフにしたときにバーが消えなくなる。
  useEffect(() => {
    if (toolBarVisible) setToolBarForced(false);
  }, [toolBarVisible]);
  useEffect(() => {
    if (responseNavBarVisible) setResponseNavBarForced(false);
  }, [responseNavBarVisible]);
  // ツールバーを隠しているとスレタイ検索欄も無くなる。メニューの「検索」や Ctrl+F で
  // 検索欄を使うときだけ一時的に出す (設定は書き換えない。Escape で元に戻る)。
  const [toolBarForced, setToolBarForced] = useState(false);
  const [statusBarVisible, setStatusBarVisible] = useState(true);
  // スレタブバー (タブ + 左右スクロール + タブ一覧の ▼ + 段数つまみ) をまとめて隠すか。
  // 隠している間はタブの右クリックメニューが出ないのでロックの掛け外しはできないが、
  // 閉じるのを拒否する判定は closeTab() 側なのでロック自体は効き続ける。
  const [tabBarVisible, setTabBarVisible] = useState(true);
  const [keepSortOnRefresh, setKeepSortOnRefresh] = useState(false);
  const keepSortOnRefreshRef = useRef(keepSortOnRefresh);
  keepSortOnRefreshRef.current = keepSortOnRefresh;
  const [postLogEnabled, setPostLogEnabled] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(POST_LOG_PREFS_KEY);
      if (raw === null) return false;
      const parsed = JSON.parse(raw);
      return parsed?.enabled === true;
    } catch {
      return false;
    }
  });
  const postLogEnabledRef = useRef(postLogEnabled);
  postLogEnabledRef.current = postLogEnabled;
  useEffect(() => {
    saveUiSetting(POST_LOG_PREFS_KEY, JSON.stringify({ enabled: postLogEnabled }));
  }, [postLogEnabled]);
  const [composeSubmitKey, setComposeSubmitKey] = useState<"shift" | "ctrl">("shift");
  const [typingConfettiEnabled, setTypingConfettiEnabled] = useState(false);
  const [typingComboEnabled, setTypingComboEnabled] = useState(false);
  const [imageSizeLimit, setImageSizeLimit] = useState(0); // KB, 0 = unlimited
  // 画像一覧サブペイン用: HEAD で調べた URL→バイト数 (null = 不明)。本文と同じサイズ制限を掛けるために使う
  const [imageSizeMap, setImageSizeMap] = useState<Record<string, number | null>>({});
  // サイズ制限で隠した画像を個別に表示する (本文の「クリックで表示」と同じ扱い)
  const [revealedGalleryImages, setRevealedGalleryImages] = useState<Set<string>>(new Set());
  const [hoverPreviewEnabled, setHoverPreviewEnabled] = useState(false);
  // ID のマウスオーバーで同一 ID のレスをポップアップするか。既定は表示する
  const [idPopupEnabled, setIdPopupEnabled] = useState(true);
  // ID を 20 色のパレットで色分けするか。既定は色分けする (従来どおり)。オフにすると
  // インライン style を付けず、styles.css の控えめな灰色 (#555 / ダークは #888) になる。
  const [idColorEnabled, setIdColorEnabled] = useState(true);
  // マウスが乗ったレスを薄く色付けするか。既定は色付けする (従来どおり)。行を跨ぐたびに
  // 背景が変わるのが目に障るという声があるので、オフにすると shell に no-response-hover
  // が付き、styles.css 側でライト/ダーク/ガラスすべての :hover 背景を透明に戻す。
  const [responseHoverHighlightEnabled, setResponseHoverHighlightEnabled] = useState(true);
  const [hoverPreviewDelay, setHoverPreviewDelay] = useState(0);
  // ホバープレビューの画像をウィンドウ内に収めるか。既定は原寸 (縦長はスクロール、Ctrl+ホイールで縮小)
  const [hoverPreviewFitEnabled, setHoverPreviewFitEnabled] = useState(false);
  // 「人気レス」抽出: これ以上の >>N を受けたレスだけを表示する。▼N を赤くするかは別途 (既定オフ)
  const [hotResponseThreshold, setHotResponseThreshold] = useState(3);
  const [hotResponseRedEnabled, setHotResponseRedEnabled] = useState(false);
  const hoverPreviewDelayRef = useRef(0);
  hoverPreviewDelayRef.current = hoverPreviewDelay;
  const hoverPreviewShowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [thumbSize, setThumbSize] = useState(200);
  const [thumbMaskEnabled, setThumbMaskEnabled] = useState(false);
  const [thumbMaskStrength, setThumbMaskStrength] = useState(80);
  const [thumbMaskForceOnStart, setThumbMaskForceOnStart] = useState(false);
  const [youtubeThumbsEnabled, setYoutubeThumbsEnabled] = useState(true);
  // サムネイルを自動で読み込むか。既定は ON (従来どおり)。OFF にすると本文・画像一覧の
  // どちらも <img> を作らず、クリックするまで画像ホストへ通信しない。
  const [thumbAutoLoadEnabled, setThumbAutoLoadEnabled] = useState(true);
  // OGP リンクカード。外部サイトへ通信が飛ぶためプライバシー配慮で既定 OFF。
  const [ogpCardsEnabled, setOgpCardsEnabled] = useState(false);
  // X ポストカード。OGP とは独立トグル (x.com は OGP を返さないので、OGP カード ON
  // だけでは X リンクは空のまま)。x.com / pbs.twimg.com へ通信が飛ぶため、
  // OGP カードと同じくプライバシー配慮で既定 OFF。
  const [tweetCardsEnabled, setTweetCardsEnabled] = useState(false);
  const tweetCacheRef = useRef<Map<string, TweetCardData | null>>(new Map());
  const tweetInflightRef = useRef<Map<string, Promise<TweetCardData | null>>>(new Map());
  // 取得済み OGP のキャッシュ (null = 取得失敗/データ無し)。再レンダー間で共有し再取得を防ぐ。
  const ogpCacheRef = useRef<Map<string, OgpCardData | null>>(new Map());
  // Imgur アルバムの解決結果 (キーは「a/<ID>」)。本文の描画に渡し、結果が入ると画像が並ぶ。
  const [imgurAlbums, setImgurAlbums] = useState<Record<string, ImgurAlbumEntry>>({});
  // サムネの自動読み込み OFF のときに「クリックでアルバムを表示」を押したアルバム。
  const [imgurAlbumsRevealed, setImgurAlbumsRevealed] = useState<Set<string>>(() => new Set());
  // 一度問い合わせたアルバムは、このセッション中は取り直さない (結果は Rust 側でもキャッシュする)。
  const imgurAlbumRequestedRef = useRef<Set<string>>(new Set());
  const imgurAlbumObserverRef = useRef<IntersectionObserver | null>(null);
  // 取得中の URL → Promise。同一 URL の並行フェッチを1本にまとめる。
  const ogpInflightRef = useRef<Map<string, Promise<OgpCardData | null>>>(new Map());
  // OGP 取得対象ドメインの許可/ブロックリスト。ブロックは常に除外、許可は空なら全許可。
  const [ogpDomainFilters, setOgpDomainFilters] = useState<OgpDomainFilters>({ allow: [], block: [] });
  const [ogpDomainPanelOpen, setOgpDomainPanelOpen] = useState(false);
  const [ogpDomainTab, setOgpDomainTab] = useState<"allow" | "block">("allow");
  const [ogpDomainInput, setOgpDomainInput] = useState("");
  const [responseBodyBottomPad, setResponseBodyBottomPad] = useState(false);
  // 長文レスを先頭だけ見せて「続きを読む」で展開する。しきい値 0 はその条件を使わない
  // (行数・文字数の両方が 0 なら折りたたみ自体が無効)。
  const [collapseLongEnabled, setCollapseLongEnabled] = useState(false);
  const [collapseLongLines, setCollapseLongLines] = useState(20);
  const [collapseLongChars, setCollapseLongChars] = useState(500);
  // 折りたたんだ状態で見せる文字数。0 なら文字数では切らず、行数ぶんの高さだけで省略する
  // (従来の挙動)。行数の高さ制限とは AND で効くので、短いほうが見た目を決める。
  const [collapsePreviewChars, setCollapsePreviewChars] = useState(0);
  // 展開済みのレス番。スレ切替でクリアする
  const [expandedLongResponses, setExpandedLongResponses] = useState<Set<number>>(new Set());
  // 日付・IDを右端ではなく名前の隣に置く。ペインが広いと右端まで視線を動かす必要があるため
  const [responseMetaInline, setResponseMetaInline] = useState(false);
  // メール欄 (sage など) を名前の右に出すか。dat には入っているが表示先が無かった。
  const [showResponseMail, setShowResponseMail] = useState(true);
  const [titleClickRefresh, setTitleClickRefresh] = useState(false);
  // レス選択時にそのレスを表示領域内へ自動スクロールするか (既定 ON = 従来動作)
  const [autoScrollToSelected, setAutoScrollToSelected] = useState(true);
  // スレ更新で新着が届いたとき最初の新着レスへ飛ぶか (既定 ON = 従来動作)。
  // 更新処理は古いクロージャから呼ばれることがあるため ref でも持つ。
  const [jumpToNewOnRefresh, setJumpToNewOnRefresh] = useState(true);
  const jumpToNewOnRefreshRef = useRef(true);
  jumpToNewOnRefreshRef.current = jumpToNewOnRefresh;
  const [autoScrollEnabled, setAutoScrollEnabled] = useState(false);
  const [autoScrollSpeed, setAutoScrollSpeed] = useState(40);
  // スレ一覧のホイールスクロールを「1ノッチ = N行」に固定するか (既定 OFF = OS任せの従来動作)。
  // OS 既定のホイール量はペイン高さと無関係な固定ピクセルなので、ペインを狭くすると
  // 1ノッチでほぼ1ページ飛んでしまう。ON にすると行単位に揃い、表示行数を超えない。
  const [wheelRowScrollEnabled, setWheelRowScrollEnabled] = useState(false);
  const [wheelScrollRows, setWheelScrollRows] = useState(3);
  const [nextThreadCandidates, setNextThreadCandidates] = useState<{ threadUrl: string; title: string; responseCount: number; threadKey: string; score: number }[]>([]);
  const [nextThreadSearching, setNextThreadSearching] = useState(false);
  const [nextThreadSearched, setNextThreadSearched] = useState(false);
  // 検索を実行したときだけ結果バナーまでスクロールするために、対象スレの URL を控える。
  // 950 超えでバナーが自動表示されただけでは動かさない。
  const nextThreadScrollPendingRef = useRef<string | null>(null);
  const [restoreSession, setRestoreSession] = useState(false);
  const restoreSessionRef = useRef(false);
  // スレを開いたとき「ここまで読んだ」の次のレスから表示する。起動時の復元は state が
  // 入る前に走るので ref も持つ (restoreSession と同じ)。
  const [openAtReadMarker, setOpenAtReadMarker] = useState(false);
  const openAtReadMarkerRef = useRef(false);
  const hoverPreviewEnabledRef = useRef(hoverPreviewEnabled);
  hoverPreviewEnabledRef.current = hoverPreviewEnabled;
  const [boardPaneTab, setBoardPaneTab] = useState<"boards" | "fav-threads">(() => {
    try {
      const v = localStorage.getItem(BOARD_PANE_TAB_KEY);
      if (v === "boards" || v === "fav-threads") return v;
    } catch { /* ignore */ }
    return "boards";
  });
  const [favRecentExpanded, setFavRecentExpanded] = useState(() => {
    try { return localStorage.getItem(FAV_RECENT_EXPANDED_KEY) === "1"; } catch { return false; }
  });
  const [favRecentPostedExpanded, setFavRecentPostedExpanded] = useState(() => {
    try { return localStorage.getItem(FAV_RECENT_POSTED_EXPANDED_KEY) === "1"; } catch { return false; }
  });
  // 前回終了時のスレ一覧フィルタ。復元しない設定なら null。
  const [restoredThreadFilter] = useState<SavedThreadFilterMode | null>(readRestoredThreadFilterMode);
  // 起動時の板一覧読み込みが終わったか (復元したフィルタの取得を待たせるために使う)
  const [startupBoardFetchDone, setStartupBoardFetchDone] = useState(false);
  const [showCachedOnly, setShowCachedOnly] = useState(false);
  const [showFavoritesOnly, setShowFavoritesOnly] = useState(restoredThreadFilter === "favorites");
  const [showRecentOpenedOnly, setShowRecentOpenedOnly] = useState(restoredThreadFilter === "recent-opened");
  const [showRecentPostedOnly, setShowRecentPostedOnly] = useState(restoredThreadFilter === "recent-posted");
  const [recentOpenedThreads, setRecentOpenedThreads] = useState<RecentThread[]>([]);
  const [recentPostedThreads, setRecentPostedThreads] = useState<RecentThread[]>([]);
  // 最近読んだ / 書き込んだは MRU なので、スレを開くとそのスレが先頭へ動く。取得の完了後
  // (非同期) に「今のリストでの位置」を引くときに描画時のクロージャを見ると並べ替え前を
  // 指してしまい、別の行の既読数を書き換えてしまうため、最新のリストを ref でも持つ。
  const recentOpenedThreadsRef = useRef<RecentThread[]>([]);
  const recentPostedThreadsRef = useRef<RecentThread[]>([]);
  useEffect(() => { recentOpenedThreadsRef.current = recentOpenedThreads; }, [recentOpenedThreads]);
  useEffect(() => { recentPostedThreadsRef.current = recentPostedThreads; }, [recentPostedThreads]);
  const [favNewCounts, setFavNewCounts] = useState<Map<string, number>>(new Map());
  const [favNewCountsFetched, setFavNewCountsFetched] = useState(false);
  // 一括巡回 (お気に入り + 最近読んだ + 最近書き込んだ スレの新着判定)。
  // メイン一覧の favNewCounts とは独立させ、URLキーで server(板一覧上のレス数) と read(既読数) を保持する。
  // server===null は板一覧に存在しない (dat落ち) を表す。
  const [patrolCounts, setPatrolCounts] = useState<Map<string, { server: number | null; read: number }>>(new Map());
  const [patrolFetched, setPatrolFetched] = useState(false);
  const [patrolLoading, setPatrolLoading] = useState(false);
  const [favSearchQuery, setFavSearchQuery] = useState("");
  // 「最近読んだスレ」「最近書き込んだスレ」の一括削除。押しただけでは消さず、
  // 見出しの下に確認行を出してからもう一度押させる (記憶した名前の削除と同じ流儀)。
  const [recentOpenedClearArmed, setRecentOpenedClearArmed] = useState(false);
  const [recentPostedClearArmed, setRecentPostedClearArmed] = useState(false);
  // お気に入り検索で絞り込んだあとの行。一覧と一括削除が同じ配列を見るようにして、
  // 「表示されている分だけ消える」を保証する。
  const favSearchNeedle = favSearchQuery.trim().toLowerCase();
  // 左ペインは常に新しい順で見せる (スレ一覧に表示中は保存側の並びを止めているため)。
  const visibleRecentOpened = useMemo(() => {
    const sorted = sortRecentThreads(recentOpenedThreads);
    return favSearchNeedle ? sorted.filter((rt) => rt.title.toLowerCase().includes(favSearchNeedle)) : sorted;
  }, [recentOpenedThreads, favSearchNeedle]);
  const visibleRecentPosted = useMemo(() => {
    const sorted = sortRecentThreads(recentPostedThreads);
    return favSearchNeedle ? sorted.filter((rt) => rt.title.toLowerCase().includes(favSearchNeedle)) : sorted;
  }, [recentPostedThreads, favSearchNeedle]);
  const [cachedThreadList, setCachedThreadList] = useState<{ threadUrl: string; title: string; resCount: number }[]>([]);
  // 保存ログ一覧 (全板) を表示中かどうか。false のときは従来どおり現在の板の dat落ちのみ。
  // showCachedOnly が false の間は参照しないので、解除時にリセットしなくてよい。
  const [cacheListAllBoards, setCacheListAllBoards] = useState(false);
  // 全板スレタイ検索 (ff5ch) の結果を表示中か。保存ログ一覧 (全板) と同じく、結果は
  // スレ一覧ペインに仮想的に流し込む (専用のタブやパネルは作らない)。
  const [showThreadSearchOnly, setShowThreadSearchOnly] = useState(false);
  const [threadSearchResult, setThreadSearchResult] = useState<ThreadSearchResult | null>(null);
  const [threadSearching, setThreadSearching] = useState(false);
  // メニュー「検索 → 全板スレタイ検索」で検索欄に入ったとき、Enter だけで全板検索する。
  // 検索欄から離れる / Escape / 検索実行で解除し、普段の Enter (板内の絞り込み) に戻す。
  const [threadSearchAllMode, setThreadSearchAllMode] = useState(false);
  const [boardSearchQuery, setBoardSearchQuery] = useState("");
  const [responsesLoading, setResponsesLoading] = useState(false);
  const [ngInput, setNgInput] = useState("");
  const [ngInputType, setNgInputType] = useState<"words" | "ids" | "names">("words");
  const [ngPanelTab, setNgPanelTab] = useState<"ng" | "highlight">("ng");
  // 曖昧 NG は「スレを判定して候補を見る」作業ビューを持つので、フィルタ一覧の
  // タブではなく独立パネルにしてある (NG パネルからはボタンで開く)。
  const [ngAiPanelOpen, setNgAiPanelOpen] = useState(false);
  const [ngAiRules, setNgAiRules] = useState<NgAiRule[]>(() => {
    try {
      const v = localStorage.getItem(NG_AI_RULES_KEY);
      if (v) return normalizeNgAiRules(JSON.parse(v));
    } catch { /* ignore */ }
    return [];
  });
  const [ngAiReady, setNgAiReady] = useState<boolean>(() => {
    try {
      return localStorage.getItem(NG_AI_READY_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [ngAiDraft, setNgAiDraft] = useState<string[]>(["", ""]);
  const [ngAiHelpOpen, setNgAiHelpOpen] = useState(false);
  const [ngAiAuto, setNgAiAuto] = useState<boolean>(() => {
    try {
      return localStorage.getItem(NG_AI_AUTO_KEY) === "true";
    } catch {
      return false;
    }
  });
  // 曖昧 NG で畳んだレスのうち、ユーザーが手で開いたもの (スレを移ると忘れる)
  const [ngAiRevealed, setNgAiRevealed] = useState<Set<number>>(new Set());
  // あぼーんのうち「表示」で手で開いたレス (スレを移ると忘れる。保存はしない)
  const [aboneRevealed, setAboneRevealed] = useState<Set<number>>(new Set());
  // 判定結果の候補。ルール ID -> (レス番号 -> 確率)。スレを移ると捨てる。
  const [ngAiCandidates, setNgAiCandidates] = useState<Map<string, Map<number, number>>>(new Map());
  const [ngAiJudging, setNgAiJudging] = useState<{ ruleId: string; done: number; total: number; index?: number; count?: number } | null>(null);
  const ngAiCancelRef = useRef(false);
  const [highlightInput, setHighlightInput] = useState("");
  const [highlightInputType, setHighlightInputType] = useState<"words" | "ids" | "names">("words");
  const [highlightAddColor, setHighlightAddColor] = useState("yellow");
  const [ngBulkOpen, setNgBulkOpen] = useState(false);
  const [ngBulkText, setNgBulkText] = useState("");
  // NG パネルでその場編集中のエントリ。text が入力中の値、value が編集前の値。
  const [ngEdit, setNgEdit] = useState<{ type: "words" | "ids" | "names" | "thread_words"; value: string; text: string } | null>(null);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [autoRefreshPersistEnabled, setAutoRefreshPersistEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_REFRESH_PERSIST_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState<boolean>(() => {
    try {
      if (localStorage.getItem(AUTO_REFRESH_PERSIST_KEY) !== "true") return false;
      return localStorage.getItem(AUTO_REFRESH_ENABLED_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [autoRefreshInterval, setAutoRefreshInterval] = useState(60);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [mouseGestureEnabled, setMouseGestureEnabled] = useState(false);
  const [gestureBindings, setGestureBindings] = useState<Record<string, GestureActionId>>(DEFAULT_GESTURE_BINDINGS);
  const [threadAgeColorEnabled, setThreadAgeColorEnabled] = useState(false);
  const [disabledShortcuts, setDisabledShortcuts] = useState<ToggleableShortcutId[]>([]);
  const disabledShortcutsRef = useRef<ToggleableShortcutId[]>([]);
  disabledShortcutsRef.current = disabledShortcuts;
  const isShortcutDisabled = (id: ToggleableShortcutId) => disabledShortcutsRef.current.includes(id);
  const [dblClickAction, setDblClickAction] = useState<DblClickAction>("quote");
  const [imageGalleryOpen, setImageGalleryOpen] = useState(false);
  const gestureRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    dirs: string[];
    lastX: number;
    lastY: number;
    points: { x: number; y: number }[];
  } | null>(null);
  const gestureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const gestureBlockContextRef = useRef(false);
  const [threadSortPersistEnabled, setThreadSortPersistEnabled] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(THREAD_SORT_PERSIST_KEY);
      if (raw === null) return false;
      return raw === "true";
    } catch {
      return false;
    }
  });
  const threadSortPersistEnabledRef = useRef(threadSortPersistEnabled);
  threadSortPersistEnabledRef.current = threadSortPersistEnabled;
  // 起動直後はまだどの一覧を開くか決まっていないので、全体の既定だけを見る。
  // 一覧が決まった時点で下の effect がその一覧のソートを呼び戻す。
  const [threadSortKey, setThreadSortKey] = useState<ThreadSortKey>(() => {
    try {
      if (localStorage.getItem(THREAD_SORT_PERSIST_KEY) !== "true") return DEFAULT_THREAD_SORT.key;
      return readThreadSortStore().fallback?.key ?? DEFAULT_THREAD_SORT.key;
    } catch {
      return DEFAULT_THREAD_SORT.key;
    }
  });
  const [threadSortAsc, setThreadSortAsc] = useState<boolean>(() => {
    try {
      if (localStorage.getItem(THREAD_SORT_PERSIST_KEY) !== "true") return DEFAULT_THREAD_SORT.asc;
      return readThreadSortStore().fallback?.asc ?? DEFAULT_THREAD_SORT.asc;
    } catch {
      return DEFAULT_THREAD_SORT.asc;
    }
  });
  const threadSortRef = useRef<ThreadSortPref>({ key: threadSortKey, asc: threadSortAsc });
  threadSortRef.current = { key: threadSortKey, asc: threadSortAsc };
  const autoUpdateCheckedRef = useRef(false);
  const cachedSortOrderRef = useRef<string[]>([]);
  const prevSortSnapshotRef = useRef({ key: "", asc: true, urls: "", favFetched: false, newUrls: 0, readToken: "" });
  const [threadTabs, setThreadTabs] = useState<ThreadTab[]>([]);
  const [activeTabIndex, setActiveTabIndex] = useState(-1);
  const tabCacheRef = useRef<Map<string, { responses: ThreadResponseItem[]; selectedResponse: number; scrollResponseNo?: number; newResponseStart?: number | null }>>(new Map());
  // 全タブ更新で増えたレス数 (スレURL -> 新着件数)。タブの表示に使うので tabCacheRef
  // (useRef) ではなく state で持つ — ref を書き換えても再描画が起きない。
  const [tabNewCounts, setTabNewCounts] = useState<Map<string, number>>(new Map());
  // 全タブ更新の進行状況。null なら実行していない。
  const [bulkRefreshProgress, setBulkRefreshProgress] = useState<{ done: number; total: number } | null>(null);
  const bulkRefreshAbortRef = useRef(false);
  // 進行中かどうかは ref でも持つ。キーボードやジェスチャの経路は古い state を掴んだ
  // クロージャから呼ばれることがあり、state だけで見ていると二重に走り出す。
  const bulkRefreshRunningRef = useRef(false);
  // スレURL -> 最後に dat を取得したときの Last-Modified。次の取得で If-Modified-Since に
  // 渡すと、更新が無いスレはサーバーが 304 を返して本文が流れない (転送量 0)。
  const tabLastModifiedRef = useRef<Map<string, string>>(new Map());
  // タブを開いたら新着の印 (太赤字と +N) を外す。スレ本文側の「ここから新着」ラインが
  // 引き継ぐので、印が消えても何件来ていたかは分かる。
  const clearTabNewCount = (url: string) => {
    setTabNewCounts((prev) => {
      if (!prev.has(url)) return prev;
      const next = new Map(prev);
      next.delete(url);
      return next;
    });
  };
  // dat落ち (404) の印を立てる / 外す。変化が無いときは state をそのまま返す —
  // 作り直すとタブの保存 effect が走って localStorage を書き直してしまう。
  const markTabDatOchi = (url: string, datOchi: boolean) => {
    setThreadTabs((prev) => {
      if (!prev.some((t) => t.threadUrl === url && !!t.datOchi !== datOchi)) return prev;
      // false のときは undefined にしておく (JSON.stringify がキーごと落とす)
      return prev.map((t) => (t.threadUrl === url ? { ...t, datOchi: datOchi ? true : undefined } : t));
    });
  };
  // タブを閉じたときに、そのスレのために持っていたものを全部捨てる
  const forgetTabState = (url: string) => {
    tabCacheRef.current.delete(url);
    tabLastModifiedRef.current.delete(url);
    clearTabNewCount(url);
  };
  const closedTabsRef = useRef<{ threadUrl: string; title: string }[]>([]);
  // 閉じたタブの履歴の末尾 (次に開き直すタブ)。ref は描画に乗らないので、
  // タブバーの「閉じたタブを開く」ボタンの押せる / 押せないと説明はこれで出す。
  const [lastClosedTab, setLastClosedTab] = useState<{ threadUrl: string; title: string } | null>(null);
  const tabsRestoredRef = useRef(false);
  // このセッションで一度でもタブを持ったか (下の保存エフェクトのコメント参照)。
  const tabsDirtyRef = useRef(false);
  const lastBoardUrlRef = useRef("");
  // 今 fetchedThreads に入っているスレ一覧を、どの URL で取ったか。
  // 既読を引き直すときに threadUrl (= 開いているスレの URL) から板を導くと、
  // スレと一覧の板が違うとき (別の板のタブを開いている / 復元した) に read_status の
  // 突き合わせが全部外れて既読が空になるため、取得時の URL をそのまま覚えておく。
  const fetchedThreadsBoardUrlRef = useRef("");
  const pendingLastBoardRef = useRef<{ boardName: string; url: string } | null>(null);
  const [selectedBoard, setSelectedBoard] = useState("Favorite");
  // ハイライト判定用。同名・別URLの板 (bbymobile と mobile の「モバイル」など) を
  // 区別するため、板名ではなく URL で選択状態を持つ。
  const [selectedBoardUrl, setSelectedBoardUrl] = useState("");
  const [selectedThread, setSelectedThread] = useState<number | null>(1);
  const [selectedResponse, setSelectedResponse] = useState<number>(1);
  const [threadReadMap, setThreadReadMap] = useState<Record<number, boolean>>({ 1: false, 2: true });
  const [threadLastReadCount, setThreadLastReadCount] = useState<Record<number, number>>({});
  // threadReadMap / threadLastReadCount を丸ごと作り直したときの「対象リスト」を表すトークン。
  // 「!」「取得」「新着」の並び替えがこれを見て並べ直す。1 行だけ既読にする更新では変えない。
  const [threadReadMapToken, setThreadReadMapToken] = useState("");
  const [threadMenu, setThreadMenu] = useState<{ x: number; y: number; threadId: number } | null>(null);
  const threadMenuRef = useRef<HTMLDivElement>(null);
  // fromPopup: アンカー / 逆参照 / ID ポップアップのレス番号から開いたメニュー。
  // その場合だけ「このレスへジャンプ」を出す (本文欄から開いたときは既に見えている)。
  const [responseMenu, setResponseMenu] = useState<{ x: number; y: number; responseId: number; fromPopup?: boolean } | null>(null);
  const responseMenuRef = useRef<HTMLDivElement>(null);
  const [aaOverrides, setAaOverrides] = useState<Map<number, boolean>>(new Map());
  const [anchorPopup, setAnchorPopup] = useState<{ x: number; y: number; anchorTop: number; responseIds: number[]; z?: number } | null>(null);
  const [nestedPopups, setNestedPopups] = useState<{ x: number; y: number; anchorTop: number; responseIds: number[]; z?: number }[]>([]);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const hoverPreviewRef = useRef<HTMLDivElement | null>(null);
  const hoverPreviewImgRef = useRef<HTMLImageElement | null>(null);
  const hoverPreviewSrcRef = useRef<string | null>(null);
  const hoverPreviewZoomRef = useRef(100);
  // タップで開いた直後は、同じタップの続きで届くクリックで閉じないようにする。
  const hoverPreviewShownAtRef = useRef(0);
  const hoverPreviewHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [boardBtnDragIndex, setBoardBtnDragIndex] = useState<number | null>(null);
  const boardBtnDragRef = useRef<{ srcIndex: number; startX: number } | null>(null);
  const boardBtnDragOverRef = useRef<number | null>(null);
  const boardBtnBarRef = useRef<HTMLDivElement>(null);
  const favDragRef = useRef<{ type: "board" | "thread"; srcIndex: number; startY: number } | null>(null);
  const [favDragState, setFavDragState] = useState<{ type: "board" | "thread"; srcIndex: number; overIndex: number | null } | null>(null);
  const [tabDragIndex, setTabDragIndex] = useState<number | null>(null);
  const tabDragRef = useRef<{ srcIndex: number; startX: number } | null>(null);
  const tabDragOverRef = useRef<number | null>(null);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; tabIndex: number } | null>(null);
  // 開いているタブの一覧。タブが多いと Ctrl+←/→ で 1 つずつ送るのが大変なので、
  // ここから目的のタブへ直接飛べるようにする。
  // タブバーの中に absolute で置くと 2 つ理由で埋もれる: ガラスモードのタブバーは
  // backdrop-filter で重ね合わせ文脈を作るので中の z-index が外に効かず、
  // .pane.responses の overflow でタブが多いときに下が切れる。他のメニューと同じく
  // シェル直下の fixed にして、座標を実測から出す。
  const [tabList, setTabList] = useState<{ x: number; y: number } | null>(null);
  // タブ一覧の絞り込み語。開くたびに空へ戻すので永続化しない
  const [tabListQuery, setTabListQuery] = useState("");
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  // 板ボタンバー「★お気に入り」の右クリックメニュー
  const [favBoardMenu, setFavBoardMenu] = useState<{ x: number; y: number } | null>(null);
  const favBoardMenuRef = useRef<HTMLDivElement>(null);
  // お気に入り一覧を表示していない状態から「新着をすべて開く」を選んだとき、レス数取得の完了を待って開く
  const openUnreadFavsAfterFetchRef = useRef(false);
  const [threadTitlePopup, setThreadTitlePopup] = useState<{ x: number; y: number; title: string } | null>(null);
  const threadTitleHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [responseReloadMenuOpen, setResponseReloadMenuOpen] = useState(false);
  const [threadFilterMenuOpen, setThreadFilterMenuOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  // サブメニューは以前 CSS の :hover だけで開いていたため、ホバーの無いタッチ環境から
  // 到達できなかった。クリックでも開けるよう開いている項目名を保持する (ホバーは従来通り)。
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null);
  useEffect(() => { setOpenSubmenu(null); }, [openMenu]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [gestureListOpen, setGestureListOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [threadColumnsOpen, setThreadColumnsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 設定の項目が 90 を超えて 1 枚では長すぎるので、面ごとに分けて出す。
  const [settingsTab, setSettingsTab] = useState<"appearance" | "layout" | "lists" | "media" | "post" | "account">("appearance");
  // 通知は「Webhook を作る → URL を貼る → テスト送信」という一度きりのセットアップで、
  // 日常的に触る他の設定とは使い方が違う。AI 設定と同じく独立したパネルに分ける。
  const [notifySettingsOpen, setNotifySettingsOpen] = useState(false);
  const [dataDirInfo, setDataDirInfo] = useState<{
    currentDir: string;
    defaultDir: string;
    pointerDir: string | null;
    isCustom: boolean;
    envOverride: boolean;
    fallbackFrom: string | null;
    writable: boolean;
    webviewDir: string | null;
  } | null>(null);
  const [dataDirMsg, setDataDirMsg] = useState<string | null>(null);
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false);
  const [aiCatalog, setAiCatalog] = useState<AiCatalog | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [aiDownloads, setAiDownloads] = useState<Record<string, { downloaded: number; total: number | null }>>({});
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiSubpaneOpen, setAiSubpaneOpen] = useState(false);
  const [aiSubpaneTab, setAiSubpaneTab] = useState<"summary" | "chat" | "status">("summary");
  const [aiBackendDevices, setAiBackendDevices] = useState<AiBackendDevice[] | null>(null);
  const [aiCacheState, setAiCacheState] = useState<AiCacheState | null>(null);
  const [aiPreloadBusy, setAiPreloadBusy] = useState(false);
  const [aiSummary, setAiSummary] = useState("");
  const [aiChatMessages, setAiChatMessages] = useState<{ role: "user" | "assistant"; content: string }[]>([]);
  const [aiChatInput, setAiChatInput] = useState("");
  const [aiReviewResult, setAiReviewResult] = useState("");
  const [aiReviewPanelOpen, setAiReviewPanelOpen] = useState(false);
  const [aiInferenceBusy, setAiInferenceBusy] = useState(false);
  const [aiInferencePhase, setAiInferencePhase] = useState<"loadingModel" | "processingPrompt" | "generating" | null>(null);
  const [aiTokenProgress, setAiTokenProgress] = useState<{ received: number; max: number } | null>(null);
  const [aiCanContinue, setAiCanContinue] = useState<"summary" | "chat" | "review" | null>(null);
  const [aiInferenceBackend, setAiInferenceBackend] = useState<AiInferenceBackend>(loadAiInferenceBackend);
  const [translationEnabled, setTranslationEnabled] = useState<boolean>(loadTranslationEnabled);
  useEffect(() => {
    saveUiSetting(AI_PREFS_KEY, JSON.stringify({ inferenceBackend: aiInferenceBackend, translationEnabled }));
  }, [aiInferenceBackend, translationEnabled]);
  useEffect(() => {
    saveUiSetting(THREAD_SORT_PERSIST_KEY, String(threadSortPersistEnabled));
  }, [threadSortPersistEnabled]);
  // 今スレ一覧に何を出しているか。板は URL、フィルタは "@" 始まりの固定名。
  // 優先順はスレ一覧ヘッダのフィルタ表示と同じ順にそろえる。
  const threadSortScope = useMemo(() => {
    if (showThreadSearchOnly) return "@search";
    if (showCachedOnly) return cacheListAllBoards ? "@cached-all" : "@cached";
    if (showFavoritesOnly) return "@favorites";
    if (showRecentOpenedOnly) return "@recent-opened";
    if (showRecentPostedOnly) return "@recent-posted";
    return selectedBoardUrl;
  }, [showThreadSearchOnly, showCachedOnly, cacheListAllBoards, showFavoritesOnly, showRecentOpenedOnly, showRecentPostedOnly, selectedBoardUrl]);
  const threadSortScopeRef = useRef<string | null>(null);
  // 見ている一覧が変わったら、その一覧で最後に使っていたソートを呼び戻す。
  // 板選択・フィルタ切替の入口は多いので、各ボタン側ではなくここ一箇所で面倒を見る
  // (入口が増えたときに取りこぼさないため)。保存は toggleThreadSort が行う。
  useEffect(() => {
    if (!threadSortPersistEnabled) {
      threadSortScopeRef.current = null;
      return;
    }
    if (!threadSortScope || threadSortScopeRef.current === threadSortScope) return;
    const firstScope = threadSortScopeRef.current === null;
    threadSortScopeRef.current = threadSortScope;
    const store = readThreadSortStore();
    const stored = store.scopes[threadSortScope];
    if (!stored && firstScope) {
      // 設定を今オンにした直後、または起動後はじめての一覧。
      // 今の並びをこの一覧のものとして覚える (勝手に並びが変わらないように)。
      saveThreadSortPref(threadSortScope, threadSortRef.current);
      return;
    }
    const pref = stored ?? store.fallback ?? DEFAULT_THREAD_SORT;
    setThreadSortKey(pref.key);
    setThreadSortAsc(pref.asc);
  }, [threadSortPersistEnabled, threadSortScope]);
  // スレ一覧フィルタの選択状態は常に保存しておく。復元するかどうかは
  // 「起動時に前回のタブと板を復元」で決まるので、設定を後から有効にしたときにも
  // 直前の状態から復元できる。
  useEffect(() => {
    const mode: SavedThreadFilterMode | "" = showFavoritesOnly
      ? "favorites"
      : showRecentOpenedOnly
      ? "recent-opened"
      : showRecentPostedOnly
      ? "recent-posted"
      : "";
    try {
      localStorage.setItem(THREAD_FILTER_MODE_KEY, mode);
    } catch (e) {
      console.warn("desktop.threadFilterMode.v1 save failed", e);
    }
  }, [showFavoritesOnly, showRecentOpenedOnly, showRecentPostedOnly]);
  // Clear the compose translation when the compose window closes. If a compose
  // translation is in flight, cancel it so late-arriving tokens don't repopulate
  // a hidden state. Order matters: drop the ref first so the token handler
  // short-circuits before any setComposeTranslation call lands.
  useEffect(() => {
    if (composeOpen) return;
    if (aiTranslationTargetRef.current?.kind === "compose") {
      aiTranslationTargetRef.current = null;
      if (isTauriRuntime()) {
        void invoke("ai_cancel_inference").catch((e) => console.warn("ai_cancel_inference failed", e));
      }
    }
    setComposeTranslation(null);
  }, [composeOpen]);
  const aiSessionIdRef = useRef<string | null>(null);
  const aiTokenTargetRef = useRef<"summary" | "chat" | "review" | "translation" | null>(null);
  const aiMaxTokensRef = useRef<number>(400);
  // Per-response and per-compose translation state. A single ref tracks the
  // currently-streaming translation target so token events know where to land.
  type ResponseTranslation = { lang: string; text: string; loading: boolean; error?: string };
  const [responseTranslations, setResponseTranslations] = useState<Record<number, ResponseTranslation>>({});
  const [composeTranslation, setComposeTranslation] = useState<ResponseTranslation | null>(null);
  type AiTranslationTarget =
    | { kind: "response"; responseId: number; lang: string }
    | { kind: "compose"; lang: string };
  const aiTranslationTargetRef = useRef<AiTranslationTarget | null>(null);
  const aiLastPromptRef = useRef<string>("");
  // Remaining bytes of the prefill (aiPrefillFor) to silently consume from the
  // streamed output. Defensive: the prefill lives in the prompt (model normally
  // never echoes it), but if a particular model does parrot it, strip it here.
  const aiPrefillRemainingRef = useRef<string>("");
  const aiChatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [boardsFontSize, setBoardsFontSize] = useState(12);
  const [threadsFontSize, setThreadsFontSize] = useState(12);
  const [responsesFontSize, setResponsesFontSize] = useState(12);
  // スレタブの文字サイズ。板 / スレ / レスの文字サイズはタブに効かないので別に持つ。
  // あちらは 12px 起点だがタブの CSS は 11px 起点なので、既定も 11 = 従来どおりの見た目。
  const [tabFontSize, setTabFontSize] = useState(11);
  type PaneName = "boards" | "threads" | "responses";
  const [focusedPane, setFocusedPane] = useState<PaneName>("responses");
  const [fontFamily, setFontFamily] = useState("");
  // 文字の太さ (輪郭に足す線の幅、px)。MacType のような GDI 向けの描画改善ソフトは
  // WebView2 (DirectWrite) に効かないので、代わりに線幅だけを稼ぐ。0 = 従来どおり。
  const [textThicken, setTextThicken] = useState(0);
  const [darkMode, setDarkMode] = useState(false);
  const [glassMode, setGlassMode] = useState(false);
  const [glassLite, setGlassLite] = useState(false);
  const [glassUltraLite, setGlassUltraLite] = useState(false);
  const [composeFontSize, setComposeFontSize] = useState(13);
  const [idPopup, setIdPopup] = useState<{ right: number; y: number; anchorTop: number; id: string; z?: number } | null>(null);
  const popupTopZRef = useRef<number>(610);
  // Escape でポップアップを畳むための開閉フラグ。キーハンドラから state を直接見ると
  // ポップアップが開閉するたびに window の keydown を張り替えることになるので ref に写す。
  const popupsOpenRef = useRef(false);
  const allocatePopupZ = (): number => {
    popupTopZRef.current += 5;
    return popupTopZRef.current;
  };
  const idPopupCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // z はポップアップと同じ採番を使う。ID ポップアップから開くとき、CSS 固定の
  // z-index ではポップアップ (インライン指定) の下に潜ってしまう。
  const [idMenu, setIdMenu] = useState<{ x: number; y: number; id: string; z: number } | null>(null);
  const idMenuRef = useRef<HTMLDivElement>(null);
  const [beMenu, setBeMenu] = useState<{ x: number; y: number; beNumber: string } | null>(null);
  const beMenuRef = useRef<HTMLDivElement>(null);
  const anchorPopupCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [backRefPopup, setBackRefPopup] = useState<{ x: number; y: number; anchorTop: number; anchorBottom: number; responseIds: number[]; z?: number } | null>(null);
  // 返信ツリー。ホバーではなくクリックで開き、マウスが離れても閉じない (Esc か外側のクリックで閉じる)。
  const [treePopup, setTreePopup] = useState<{ x: number; anchorTop: number; anchorBottom: number; focusNo: number; z: number } | null>(null);
  const treePopupScrollRef = useRef<HTMLDivElement>(null);
  // レス系ポップアップを出す側 (上/下) と、その側に収まる高さを決める。下に maxH 分の空きがなく
  // 上のほうが広ければ上に出す。どちらに出すにしても空きより高くはしない (中をスクロールさせる) ので、
  // 参照数の多いレスや小さいウィンドウでも画面外にはみ出さない。
  const fitPopupVertically = (belowTop: number, aboveBottom: number, maxH: number) => {
    const spaceBelow = window.innerHeight - belowTop - 8;
    const spaceAbove = aboveBottom - 8;
    const flipUp = spaceBelow < maxH && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(maxH, flipUp ? spaceAbove : spaceBelow));
    return { flipUp, maxHeight };
  };
  // ID ポップアップは右端をトリガーの右端に揃える (CSS の right 指定)。レスヘッダの
  // ID セルはレス行の右側に固定されているので素直に収まるが、本文に書かれた ID は
  // 行頭にも来る。そのとき right が大きくなりすぎてポップアップが画面の左へはみ出し、
  // 左側が見切れる。幅は CSS の min(520px, 100vw - 16px) と同じ式で求められるので、
  // 左端が画面内に残る位置まで right を戻す。
  const fitIdPopupRight = (rect: DOMRect) => {
    const width = Math.min(520, window.innerWidth - 16);
    const maxRight = Math.max(0, window.innerWidth - width - 8);
    return Math.min(Math.max(8, window.innerWidth - rect.right), maxRight);
  };
  // タッチ操作では「マウスが離れたら閉じる」が使えないので、まとめて閉じる手段が要る。
  const closeAllPopups = () => {
    if (anchorPopupCloseTimer.current) {
      clearTimeout(anchorPopupCloseTimer.current);
      anchorPopupCloseTimer.current = null;
    }
    if (idPopupCloseTimer.current) {
      clearTimeout(idPopupCloseTimer.current);
      idPopupCloseTimer.current = null;
    }
    setAnchorPopup(null);
    setBackRefPopup(null);
    setNestedPopups([]);
    setIdPopup(null);
    setTreePopup(null);
  };
  // ポップアップは開いた順に z を採番しているので、z の大小で親子を判定できる。
  // メイン本文から開いた最初のポップアップは z 未指定 (= 0) の根。
  const popupZOf = (el: HTMLElement | null): number | null => {
    const p = el?.closest<HTMLElement>("[data-popup-z]");
    if (!p) return null;
    return Number(p.getAttribute("data-popup-z")) || 0;
  };
  // z より上に重なっているポップアップだけ閉じる (z 以下の親は残す)。
  const closePopupsAbove = (z: number) => {
    setNestedPopups((prev) => (prev.some((np) => (np.z ?? 0) > z) ? prev.filter((np) => (np.z ?? 0) <= z) : prev));
    setAnchorPopup((prev) => (prev && (prev.z ?? 0) > z ? null : prev));
    setBackRefPopup((prev) => (prev && (prev.z ?? 0) > z ? null : prev));
    setIdPopup((prev) => (prev && (prev.z ?? 0) > z ? null : prev));
  };
  // ポップアップ内からマウスが移ったときの共通処理。移り先がポップアップなら処理して true を返す。
  //  - 子 (後から開いた = z が大きい): 何もしない
  //  - 同じポップアップ内 (アンカーから本文へ): 少し待ってから子だけ閉じる (アンカー→子へ移動中の猶予)
  //  - 親 (z が小さい): 親より上の子を即閉じる。子が親の本文を隠したままにならないように
  // 移り先がポップアップ外なら false (呼び出し側が従来通り全部閉じる)。
  const trimPopupsOnLeave = (next: HTMLElement | null, ownZ: number): boolean => {
    const nz = popupZOf(next);
    if (nz === null) return false;
    if (nz > ownZ) return true;
    if (anchorPopupCloseTimer.current) {
      clearTimeout(anchorPopupCloseTimer.current);
      anchorPopupCloseTimer.current = null;
    }
    if (nz === ownZ) {
      anchorPopupCloseTimer.current = setTimeout(() => {
        closePopupsAbove(ownZ);
        anchorPopupCloseTimer.current = null;
      }, 80);
    } else {
      closePopupsAbove(nz);
    }
    return true;
  };
  // アンカーの真下にポップアップを出す。ホバーとタップで同じ位置になるように共通化。
  const openAnchorPopupAt = (el: HTMLElement, responseIds: number[]) => {
    if (responseIds.length === 0) return;
    if (anchorPopupCloseTimer.current) {
      clearTimeout(anchorPopupCloseTimer.current);
      anchorPopupCloseTimer.current = null;
    }
    const rect = el.getBoundingClientRect();
    const popupWidth = Math.min(620, window.innerWidth - 24);
    const x = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8));
    setNestedPopups([]);
    setAnchorPopup({ x, y: rect.bottom + 1, anchorTop: rect.top, responseIds, z: allocatePopupZ() });
  };
  const [watchoiMenu, setWatchoiMenu] = useState<{ x: number; y: number; watchoi: string } | null>(null);
  const watchoiMenuRef = useRef<HTMLDivElement>(null);
  const [composePos, setComposePos] = useState<{ x: number; y: number } | null>(null);
  const [composeSize, setComposeSize] = useState<{ w: number; h: number } | null>(null);
  // 書き込み欄をレス本文の下に固定するか。オフ (既定) なら従来どおり浮かせる。
  const [composeDocked, setComposeDocked] = useState(false);
  // 固定表示のとき、起動後に最初にスレが開いた時点で書き込み欄を開いておく (既定 OFF)
  const [composeOpenOnStartup, setComposeOpenOnStartup] = useState(false);
  const composeStartupOpenPendingRef = useRef(false);
  const [composeDockPx, setComposeDockPx] = useState(DEFAULT_COMPOSE_DOCK_PX);
  const composeDragRef = useRef<{ startX: number; startY: number; startPosX: number; startPosY: number } | null>(null);
  const composeResizeRef = useRef<{ startX: number; startY: number; startW: number; startH: number; startPosX: number; startPosY: number; edge: string } | null>(null);
  const clampComposePosition = (x: number, y: number, w?: number, h?: number) => {
    const el = document.querySelector<HTMLElement>(".compose-window:not(.compose-docked)");
    return clampFloatingPosition(x, y, w ?? el?.offsetWidth ?? 560, h ?? el?.offsetHeight ?? 240);
  };
  const [boardPanePx, setBoardPanePx] = useState(DEFAULT_BOARD_PANE_PX);
  const [threadPanePx, setThreadPanePx] = useState(DEFAULT_THREAD_PANE_PX);
  const [responseTopRatio, setResponseTopRatio] = useState(DEFAULT_RESPONSE_TOP_RATIO);
  // ウィンドウが狭いときにペインを収めるための上限。上の px は利用者が決めた値として
  // そのまま持ち続け、収めるのは描画時だけにする。px 自体を切り詰めてしまうと、
  // 最小化中に幅 0 で来る resize で最小幅まで潰れ、その値が保存されて戻せなくなる。
  const [paneMaxPx, setPaneMaxPx] = useState({ board: Number.MAX_SAFE_INTEGER, thread: Number.MAX_SAFE_INTEGER });
  // 縦積み (narrow-layout) のときの板一覧 / スレ一覧の高さ。横幅用の px とは軸が
  // 違うので別に持つ。null は「未調整」で、CSS の既定 (30vh / 40vh) に任せる —
  // 画面の高さによらず妥当な初期配分になるのは vh のほうなので、触るまでは
  // 固定 px を被せない。分割線のダブルクリックでここへ戻せる。
  const [narrowBoardPanePx, setNarrowBoardPanePx] = useState<number | null>(null);
  const [narrowThreadPanePx, setNarrowThreadPanePx] = useState<number | null>(null);
  // 縦積みで分割線をドラッグしたあとの高さを被せる。横並びのときは幅を grid が
  // 決めているので何も返さない (高さを指定すると 3 カラムの配分を壊す)。
  const narrowPaneStyle = (px: number | null): React.CSSProperties =>
    narrowLayout && px !== null
      ? { flex: "0 0 auto", height: `${px}px`, maxHeight: `${px}px` }
      : {};
  const boardPaneShownPx = clamp(boardPanePx, MIN_BOARD_PANE_PX, Math.max(MIN_BOARD_PANE_PX, paneMaxPx.board));
  const threadPaneShownPx = clamp(threadPanePx, MIN_THREAD_PANE_PX, Math.max(MIN_THREAD_PANE_PX, paneMaxPx.thread));
  const [boardPaneHidden, setBoardPaneHidden] = useState(false);
  const [threadPaneHidden, setThreadPaneHidden] = useState(false);
  // レス表示ペイン (スレッド窓) を畳む。スレ一覧を全面で眺めたいとき用。
  // スレタイトルバーとスレタブバーもこのペインの中なので一緒に消える。
  // スレを開く / ドッキングした書き込み欄を開くと自動で戻す。
  const [responsePaneHidden, setResponsePaneHidden] = useState(false);
  // 板を選んだらスレ一覧を出し、スレを開いたら畳む自動開閉。既定オフ。
  const [threadPaneAutoToggle, setThreadPaneAutoToggle] = useState(false);
  // 自動開閉で畳んだスレ一覧を、マウスの「戻る」ボタンで出し直す。既定オフ。
  const [threadPaneBackRestore, setThreadPaneBackRestore] = useState(false);
  // スレ一覧とレス表示を並べるグリッド (通常は行、川型は列)。どちらかを隠している
  // ときは残ったペインに全部渡す。両方が隠れることはボタン側で防いでいる。
  const rightPaneTracks = threadPaneHidden || responsePaneHidden
    ? "1fr"
    : `${threadPaneShownPx}px ${SPLITTER_PX}px 1fr`;
  const resizeDragRef = useRef<ResizeDragState | null>(null);
  const [threadColWidths, setThreadColWidths] = useState<Record<string, number>>({ ...DEFAULT_COL_WIDTHS });
  const [threadColVisible, setThreadColVisible] = useState<Record<ToggleableThreadColKey, boolean>>({ ...DEFAULT_COL_VISIBLE });
  const [threadColOrder, setThreadColOrder] = useState<ThreadColKey[]>(() => [...DEFAULT_THREAD_COL_ORDER]);
  const [threadColOrderDraft, setThreadColOrderDraft] = useState<ThreadColKey[]>(() => [...DEFAULT_THREAD_COL_ORDER]);
  // 板URL → 最後に「明示的に」読み込んだときのスレURL集合。★ (新着スレ) はこれとの差分で付ける。
  // キーは必ず板URLに寄せる (threadUrl はスレを開いている間スレURLになるため)。
  const knownThreadUrlsRef = useRef<Map<string, Set<string>>>(new Map());
  const [newThreadUrls, setNewThreadUrls] = useState<Set<string>>(new Set());
  // 読み込んだ一覧と前回記録との差分を ★ にする。updateKnown が true (手動更新・板クリック) のときだけ
  // 記録を更新し、自動更新 (false) は記録を据え置く。自動更新のたびに記録を上書きすると ★ が
  // 次の自動更新までしか残らず、その直後の手動更新でも差分が出なくなる。
  const markNewThreads = (rawUrl: string, rows: ThreadListItem[], updateKnown: boolean) => {
    const boardUrl = parseThreadPath(rawUrl) ? getBoardUrlFromThreadUrl(rawUrl) : rawUrl;
    const currentUrls = new Set(rows.map((r) => r.threadUrl));
    const known = knownThreadUrlsRef.current.get(boardUrl);
    if (known && known.size > 0) {
      setNewThreadUrls(new Set([...currentUrls].filter((u) => !known.has(u))));
    } else {
      setNewThreadUrls(new Set());
    }
    if (updateKnown || !known) knownThreadUrlsRef.current.set(boardUrl, currentUrls);
  };
  // 読み込みが済んだ印。読み込んだ値と同じ描画で立つように state で持つ。
  // ref だと、読み込みが積んだ更新が反映される前に下の保存が走り、
  // 読み込み前の既定値で保存済みの設定を上書きしてしまう。
  const [layoutPrefsLoaded, setLayoutPrefsLoaded] = useState(false);
  // レイアウト設定のファイル保存はドラッグ中に毎 pointermove 走る。書き込みが重なると
  // 一時ファイルを奪い合って壊れるので、常に 1 本だけ流し、間の変更は最新だけ残す。
  const layoutPrefsSavingRef = useRef(false);
  const layoutPrefsPendingRef = useRef<string | null>(null);
  // 何回目の書き込みか。打ち切った後に遅れて返ってきた応答で、
  // 次の書き込みの状態を触ってしまわないようにする。
  const layoutPrefsWriteIdRef = useRef(0);
  // 設定の初期化を始めたら true。リロードまでの間にレイアウト設定を書き戻さない。
  const layoutPrefsResetRef = useRef(false);
  const threadScrollPositions = useRef<Record<string, number>>({});
  const boardTreeRef = useRef<HTMLDivElement | null>(null);
  const boardTreeScrollRestoreRef = useRef<number | null>(null);
  const favThreadsRef = useRef<HTMLDivElement | null>(null);
  const favThreadsScrollRestoreRef = useRef<number | null>(null);
  const responseLayoutRef = useRef<HTMLDivElement | null>(null);
  // レス本文側 (.response-layout)。固定した書き込み欄を伸ばせる上限を測るのに使う。
  const responseBodyRef = useRef<HTMLDivElement | null>(null);
  const threadTbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const responseScrollRef = useRef<HTMLDivElement | null>(null);
  const tabBarRef = useRef<HTMLDivElement | null>(null);
  const threadListScrollRef = useRef<HTMLDivElement | null>(null);
  const suppressThreadScrollRef = useRef(false);
  // 選択行の追従スクロールを「一覧がもう合っているスレ」では走らせないための控え。
  // 選択行のキーは「今表示しているリストでの index + 1」で、最近読んだ / 書き込んだは
  // MRU なのでスレを開くと index が振り直される (= 同じスレのまま selectedThread が
  // 変わる)。さらに一覧をクリックして開いた行はもともと見えているので寄せる必要が
  // ない。index で見ていると、並び替えた一覧がどちらでも別の位置まで飛んでいた。
  const visibleThreadUrlByIdRef = useRef<Map<number, string>>(new Map());
  const threadScrollAnchorUrlRef = useRef<string | null>(null);
  // ナビボタン(Top/New/続き/End/ジャンプ)等の明示的な移動時に立てる。
  // autoScrollToSelected が OFF でも、この操作では必ずスクロールさせるためのフラグ。
  const forceResponseScrollRef = useRef(false);
  // スレ切替・復元で scrollToResponseNo により読書位置を復元した時刻。
  // 直後の selectedResponse 変更による「選択レスへ自動スクロール」を抑制し、
  // 位置復元スクロールと二重に走ってガクガクするのを防ぐ。
  const lastRestoreScrollAtRef = useRef(0);
  const [lastFetchTime, setLastFetchTime] = useState<string | null>(null);
  const [newResponseStart, setNewResponseStart] = useState<number | null>(null);
  const threadFetchTimesRef = useRef<Record<string, string>>({});
  const [responseSearchQuery, setResponseSearchQuery] = useState("");
  // レス検索の見せ方。filter = 一致したレスだけ残す / jump = 全レスを出したまま一致へ順に飛ぶ
  // (前後の流れを追えるように)。最後に選んだ方を覚えておく。
  const [responseSearchMode, setResponseSearchMode] = useState<"filter" | "jump">(() => {
    try {
      return localStorage.getItem(RESPONSE_SEARCH_MODE_KEY) === "jump" ? "jump" : "filter";
    } catch {
      return "filter";
    }
  });
  // ジャンプモードで今いる一致レスの番号。null = まだ飛んでいない (表示位置から探す)
  const [responseSearchJumpNo, setResponseSearchJumpNo] = useState<number | null>(null);
  // 文字を選んで F を押したとき、検索語の反映後に飛ぶ起点。from = 選択を含んでいたレス番号
  const pendingSearchJumpRef = useRef<{ word: string; from: number } | null>(null);
  // レス検索 / リンク絞り込みを掛ける直前の読書位置。絞り込み中は先頭から表示し、
  // 解除したときここへ戻す (以前は scrollTop がそのまま残り、無関係な位置や先頭に飛んでいた)
  const responseFilterOriginRef = useRef<{ threadUrl: string; no: number } | null>(null);
  const responseFilterWasActiveRef = useRef(false);
  const [responseLinkFilter, setResponseLinkFilter] = useState<"" | "image" | "video" | "link" | "mine" | "hot">("");
  const threadSearchRef = useRef<HTMLInputElement | null>(null);
  const responseSearchRef = useRef<HTMLInputElement | null>(null);
  const [threadSearchHistory, setThreadSearchHistory] = useState<string[]>([]);
  const [responseSearchHistory, setResponseSearchHistory] = useState<string[]>([]);
  const lastTypingConfettiTsRef = useRef(0);
  // 入力コンボの進行状況。1 打鍵ごとに更新するので state ではなく ref で持つ (再描画させない)
  const typingComboRef = useRef({ count: 0, lastTs: 0, milestone: 0, rank: "", slot: 0 });
  const typingKeywordRef = useRef({ id: "", ts: 0 });
  const typingWaraRef = useRef(0);
  const typingAnchorRef = useRef(0);
  const [searchHistoryDropdown, setSearchHistoryDropdown] = useState<{ type: "thread" | "response" } | null>(null);
  const [searchHistoryMenu, setSearchHistoryMenu] = useState<{ x: number; y: number; type: "thread" | "response"; word: string } | null>(null);
  const searchHistoryMenuRef = useRef<HTMLDivElement>(null);
  // 左ペインの「最近読んだスレ」「最近書き込んだスレ」の行の右クリックメニュー。
  // 行末のゴミ箱は重なって出るスクロールバーに隠れる環境があるので、同じ操作をここにも置く。
  const [recentThreadMenu, setRecentThreadMenu] = useState<{ x: number; y: number; kind: "opened" | "posted"; threadUrl: string; title: string } | null>(null);
  const recentThreadMenuRef = useRef<HTMLDivElement>(null);
  const [authConfig, setAuthConfig] = useState<AuthConfig>({
    upliftEmail: "", upliftPassword: "", beEmail: "", bePassword: "", autoLoginBe: false, autoLoginUplift: false,
  });
  const [roninLoggedIn, setRoninLoggedIn] = useState(false);
  const [beLoggedIn, setBeLoggedIn] = useState(false);
  const [authSaveMsg, setAuthSaveMsg] = useState("");

  // Image upload state
  const [uploadPanelOpen, setUploadPanelOpen] = useState(false);
  const [uploadPanelTab, setUploadPanelTab] = useState<"upload" | "history">("upload");
  const [uploadingFiles, setUploadingFiles] = useState<string[]>([]);
  const [uploadResults, setUploadResults] = useState<{ fileName: string; sourceUrl?: string; thumbnail?: string; error?: string }[]>([]);
  const [uploadHistory, setUploadHistory] = useState<{ sourceUrl: string; thumbnail: string; pageUrl: string; fileName: string; uploadedAt: string }[]>([]);
  const uploadFileRef = useRef<HTMLInputElement | null>(null);

  // Emoji picker state — フローティング別ウィンドウ
  const [emojiPickerTarget, setEmojiPickerTarget] = useState<"compose" | null>(null);
  const [emojiPickerPos, setEmojiPickerPos] = useState<{ x: number; y: number } | null>(null);
  const emojiPickerDragRef = useRef<{ startX: number; startY: number; startPosX: number; startPosY: number } | null>(null);
  const composeBodyRef = useRef<HTMLTextAreaElement | null>(null);
  const clampEmojiPickerPosition = (x: number, y: number) => {
    const el = document.querySelector<HTMLElement>(".emoji-picker-window");
    return clampFloatingPosition(x, y, el?.offsetWidth ?? 360, el?.offsetHeight ?? 400);
  };

  const insertEmojiAtCursor = (
    textareaRef: RefObject<HTMLTextAreaElement>,
    currentValue: string,
    setter: (next: string) => void,
    emoji: string,
  ) => {
    const ta = textareaRef.current;
    if (!ta) {
      setter(currentValue + emoji);
      return;
    }
    const start = ta.selectionStart ?? currentValue.length;
    const end = ta.selectionEnd ?? currentValue.length;
    const next = currentValue.slice(0, start) + emoji + currentValue.slice(end);
    setter(next);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const pos = start + emoji.length;
      el.setSelectionRange(pos, pos);
    });
  };

  // Detect own post after re-fetch
  useEffect(() => {
    const pending = pendingMyPostRef.current;
    if (!pending) return;
    // 「書き込み履歴を残さない」なら、どのレスが自分のものかを照合せずに捨てる。
    if (myPostRecordDisabledRef.current) {
      pendingMyPostRef.current = null;
      return;
    }
    // 書いたスレが表示中でなければ待つ。別スレのレス一覧と照合すると、そちらのレスを
    // 自分の書き込みとして記録してしまう。戻ってきてレスが描かれたときに照合する。
    if (!isActiveThreadUrl(pending.threadUrl)) return;
    if (fetchedResponses.length <= pending.prevCount) return;
    pendingMyPostRef.current = null;
    const normalizedBody = pending.body.replace(/\s+/g, " ").trim();
    // 送信から再取得までの間に他人のレスが挟まるので、この候補列には自分以外も入る。
    // 自分のレスは必ず末尾側にあるため新しい順に見て、完全一致を最優先する。
    const candidates = fetchedResponses
      .slice(pending.prevCount)
      .map((r) => {
        const stripped = stripHtmlForMatch(r.body || "");
        // Be アイコン付きの形と外した形の両方で照合する。外した形だけにすると、
        // 本文が sssp:// で始まる書き込みを取り違える。
        return { res: r, texts: [stripped, stripBeIconPrefix(stripped)] };
      })
      .reverse();
    let matched: ThreadResponseItem | null = null;
    for (const c of candidates) {
      if (c.texts.includes(normalizedBody)) { matched = c.res; break; }
    }
    if (!matched) {
      // 5ch 側で末尾が削られる等のズレ用のフォールバック。
      for (const c of candidates) {
        for (const t of c.texts) {
          if (!t.includes(normalizedBody) && !normalizedBody.includes(t)) continue;
          const shorter = Math.min(t.length, normalizedBody.length);
          const longer = Math.max(t.length, normalizedBody.length);
          if (shorter < MY_POST_MIN_PARTIAL_LEN) continue;
          if (shorter / longer < MY_POST_MIN_PARTIAL_RATIO) continue;
          matched = c.res;
          break;
        }
        if (matched) break;
      }
    }
    if (matched) {
      const myNo = matched.responseNo;
      const entry: MyPostEntry = {
        no: myNo,
        at: Date.now(),
        title: pending.title,
        // 照合用の normalizedBody は空白を潰してあるので、履歴には書いたままを残す。
        body: pending.body.trim().slice(0, MY_POST_BODY_MAX_LEN),
      };
      setMyPosts((prev) => {
        const list = prev[pending.threadUrl] ?? [];
        // 同じレス番号が既にあるのは移行分 (日時・本文なし) の可能性があるので上書きする。
        const next = {
          ...prev,
          [pending.threadUrl]: [...list.filter((e) => e.no !== myNo), entry],
        };
        saveUiJson(MY_POSTS_KEY, JSON.stringify(next));
        return next;
      });
    }
  }, [fetchedResponses]);

  // Process size-gated image thumbnails after render
  const imageSizeCacheRef = useRef(new Map<string, Promise<number | null>>());
  useEffect(() => {
    if (imageSizeLimit <= 0) return;
    const processGates = () => {
      const gates = document.querySelectorAll<HTMLElement>(".thumb-size-gate[data-gate-src]");
      if (gates.length === 0) return;
      const limitBytes = imageSizeLimit * 1024;
      const cache = imageSizeCacheRef.current;
      gates.forEach((gate) => {
        const src = gate.dataset.gateSrc;
        if (!src) return;
        let sizePromise = cache.get(src);
        if (!sizePromise) {
          sizePromise = fetch(src, { method: "HEAD" }).then((res) => {
            const cl = res.headers.get("content-length");
            return cl ? parseInt(cl, 10) : null;
          }).catch((err) => {
            // サイズが分からないときは制限をかけずに表示する (従来どおり)
            console.warn("image size check failed", src, err);
            return null;
          });
          cache.set(src, sizePromise);
        }
        sizePromise.then((size) => {
          if (!gate.dataset.gateSrc) return;
          delete gate.dataset.gateSrc;
          delete gate.dataset.sizeLimit;
          if (size !== null && size > limitBytes) {
            gate.innerHTML = `<span class="thumb-gate-blocked" data-reveal-src="${src}">サイズ制限 (${formatImageByteSize(size)}) により非表示 — クリックで表示</span>`;
          } else {
            gate.innerHTML = `<img class="response-thumb" src="${src}" loading="lazy" referrerpolicy="no-referrer" alt="" />`;
          }
        }).catch(() => {
          if (!gate.dataset.gateSrc) return;
          delete gate.dataset.gateSrc;
          gate.innerHTML = `<img class="response-thumb" src="${src}" loading="lazy" referrerpolicy="no-referrer" alt="" />`;
        });
      });
    };
    // Use rAF to ensure DOM is updated after React render
    const raf = requestAnimationFrame(processGates);
    return () => cancelAnimationFrame(raf);
  });

  // Image NG (perceptual hash) scan
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const activeEntries = ngImageFilter.entries.filter((e) => !e.disabled);
    const scan = () => {
      const cache = ngImageHashCacheRef.current;
      const imgs = document.querySelectorAll<HTMLImageElement>("img.response-thumb, img.image-gallery-thumb");
      imgs.forEach((img) => {
        const src = img.getAttribute("src");
        if (!src || src.startsWith("data:")) return;
        const wrap = img.closest<HTMLElement>(".thumb-link, .image-gallery-thumb-wrap");
        if (activeEntries.length === 0) {
          if (wrap) wrap.classList.remove("ng-image-hidden");
          return;
        }
        const cached = cache.get(src);
        if (typeof cached === "string" && cached !== "pending" && cached !== "error") {
          const blocked = isImageHashBlocked(cached, ngImageFilter);
          if (wrap) wrap.classList.toggle("ng-image-hidden", blocked);
          return;
        }
        if (cached === "pending" || cached === "error") return;
        cache.set(src, "pending");
        invoke<string>("compute_image_hash_from_url", { url: src })
          .then((hash) => {
            cache.set(src, hash);
            const blocked = isImageHashBlocked(hash, ngImageFilter);
            if (wrap) wrap.classList.toggle("ng-image-hidden", blocked);
          })
          .catch((e) => {
            cache.set(src, "error");
            console.warn("compute_image_hash_from_url failed", src, e);
          });
      });
    };
    const raf = requestAnimationFrame(scan);
    return () => cancelAnimationFrame(raf);
  });

  // 5ch.io 本体以外の板一覧 (独自 bbsmenu を持つ 5ch 互換サイト) のうち、
  // 表示する設定になっているものの識別子を Rust 側へ渡す。トグルの直後は state が
  // まだ古いので、押した側の新しい値を override で受ける。
  const fetchBoardCategories = async (override?: { ex0ch?: boolean; kenmo?: boolean; eddibb?: boolean }) => {
    if (!isTauriRuntime()) {
      setStatus("board fetch requires tauri runtime");
      return;
    }
    setStatus("loading boards...");
    try {
      const enabledSources: string[] = [];
      if (override?.ex0ch ?? ex0chEnabled) enabledSources.push("ex0ch");
      if (override?.kenmo ?? kenmoEnabled) enabledSources.push("kenmo");
      if (override?.eddibb ?? eddibbEnabled) enabledSources.push("eddibb");
      const cats = await invoke<BoardCategory[]>("fetch_board_categories", {
        enabledSources,
      });
      setBoardCategories(cats);
      try { localStorage.setItem(BOARD_CACHE_KEY, JSON.stringify(cats)); } catch { /* ignore */ }
      setStatus(`boards loaded: ${cats.length} categories, ${cats.reduce((s, c) => s + c.boards.length, 0)} boards`);
    } catch (error) {
      setStatus(`board load error: ${String(error)}`);
    }
  };

  const toggleEx0chEnabled = () => {
    setEx0chEnabled((prev) => {
      const next = !prev;
      saveUiSetting(EX0CH_ENABLED_KEY, String(next));
      void fetchBoardCategories({ ex0ch: next });
      return next;
    });
  };

  const toggleKenmoEnabled = () => {
    setKenmoEnabled((prev) => {
      const next = !prev;
      saveUiSetting(KENMO_ENABLED_KEY, String(next));
      void fetchBoardCategories({ kenmo: next });
      return next;
    });
  };

  const toggleEddibbEnabled = () => {
    setEddibbEnabled((prev) => {
      const next = !prev;
      saveUiSetting(EDDIBB_ENABLED_KEY, String(next));
      void fetchBoardCategories({ eddibb: next });
      return next;
    });
  };

  // read_status.json への保存は load → 変更 → save の読み書きなので、複数タブの
  // 自動更新や巡回が重なると後勝ちで他スレの既読が巻き戻る。書き込みを直列化し、
  // さらに既読位置を前進のみに制限して取りこぼしを防ぐ。
  // (スレ単位の既読解除は purge_thread_cache 側で該当キーを直接削除している)
  const readStatusQueueRef = useRef<Promise<void>>(Promise.resolve());
  const persistReadStatus = (boardUrl: string, threadKey: string, lastReadNo: number): Promise<void> => {
    if (!isTauriRuntime()) return Promise.resolve();
    const next = readStatusQueueRef.current.then(async () => {
      try {
        const current = await invoke<Record<string, Record<string, number>>>("load_read_status");
        if (!current[boardUrl]) current[boardUrl] = {};
        if (lastReadNo <= (current[boardUrl][threadKey] ?? 0)) return;
        current[boardUrl][threadKey] = lastReadNo;
        await invoke("save_read_status", { status: current });
      } catch (e) {
        console.warn("save_read_status failed", e);
      }
    });
    readStatusQueueRef.current = next;
    return next;
  };

  // 1スレの既読位置を消す (キャッシュ削除時)。persistReadStatus は前進のみなので、
  // 巻き戻しはこちらで明示的に行う。同じキューに載せて読み書き競合を避ける。
  const clearReadStatus = (boardUrl: string, threadKey: string): Promise<void> => {
    if (!isTauriRuntime()) return Promise.resolve();
    const next = readStatusQueueRef.current.then(async () => {
      try {
        const current = await invoke<Record<string, Record<string, number>>>("load_read_status");
        if (!current[boardUrl] || current[boardUrl][threadKey] == null) return;
        delete current[boardUrl][threadKey];
        await invoke("save_read_status", { status: current });
      } catch (e) {
        console.warn("save_read_status failed", e);
      }
    });
    readStatusQueueRef.current = next;
    return next;
  };

  // 起動時のタブ復元は「ここまで読んだ」の位置を知る必要があるが、マーカーの読み込みは
  // 別の IPC なので state を待てない。読み込んだ中身をそのまま返して呼び出し側で使う。
  const loadReadMarkers = async (): Promise<Record<string, Record<string, number>>> => {
    if (!isTauriRuntime()) return {};
    try {
      const data = await invoke<Record<string, Record<string, number>>>("load_read_marker");
      setReadMarker(data);
      return data;
    } catch (e) {
      reportStoreLoadFailure("「ここまで読んだ」", e);
      return {};
    }
  };

  // マーカーを設定 (no) または解除 (null)。ステート更新 + 永続化
  const setReadMarkerForThread = (boardUrl: string, threadKey: string, no: number | null) => {
    if (!boardUrl || !threadKey) return;
    setReadMarker((prev) => {
      const next: Record<string, Record<string, number>> = { ...prev, [boardUrl]: { ...(prev[boardUrl] ?? {}) } };
      if (no == null) {
        delete next[boardUrl][threadKey];
        if (Object.keys(next[boardUrl]).length === 0) delete next[boardUrl];
      } else {
        next[boardUrl][threadKey] = no;
      }
      if (isTauriRuntime()) {
        invoke("save_read_marker", { markers: next }).catch((e) => console.warn("save_read_marker failed", e));
      }
      return next;
    });
  };

  const loadReadStatusForBoard = async (rawUrl: string, threads: ThreadListItem[]) => {
    if (!isTauriRuntime()) return;
    // 「スレ一覧を更新」ボタンや自動更新は、スレを開いている間は threadUrl (= スレのURL)
    // をそのまま渡してくる。read_status.json のキーは板URLなので、スレURLで引くと必ず
    // 空になり、既読の ● と既読数が一覧から消えていた。スレURLのときだけ板URLへ寄せる。
    // 板URLは無変換で通す (マウントパス付きの板URLを getBoardUrlFromThreadUrl に通すと
    // 板名が落ちるため)。
    const boardUrl = parseThreadPath(rawUrl) ? getBoardUrlFromThreadUrl(rawUrl) : rawUrl;
    try {
      const all = await invoke<Record<string, Record<string, number>>>("load_read_status");
      const boardStatus = all[boardUrl] ?? {};
      const readMap: Record<number, boolean> = {};
      const lastReadMap: Record<number, number> = {};
      threads.forEach((t, i) => {
        const id = i + 1;
        const lastRead = boardStatus[t.threadKey] ?? 0;
        readMap[id] = lastRead > 0;
        lastReadMap[id] = lastRead;
      });
      setThreadReadMap(readMap);
      setThreadLastReadCount(lastReadMap);
      setThreadReadMapToken(`board\n${boardUrl}\n${threads.map((t) => t.threadUrl).join("\n")}`);
    } catch {
      // ignore
    }
  };

  // お気に入り・NG などのファイルが「あるのに読めなかった」とき (OneDrive の同期中や
  // ウイルス対策ソフトの検査中)。ファイルが無いだけなら Rust 側が既定値を返すので
  // ここには来ない。保存は Rust 側が止めるので、利用者には再起動を促すだけにする。
  const reportStoreLoadFailure = (label: string, error: unknown) => {
    console.warn(`${label} の読み込みに失敗`, error);
    setStatus(`${label}を読み込めませんでした。消えないよう保存を止めています。アプリを再起動してください (${String(error)})`);
  };

  const loadFavorites = async () => {
    if (!isTauriRuntime()) return;
    try {
      const data = await invoke<FavoritesData>("load_favorites");
      setFavorites(data);
    } catch (e) {
      reportStoreLoadFailure("お気に入り", e);
    }
  };

  const persistFavorites = async (next: FavoritesData) => {
    // お気に入りスレ一覧を表示中にスレの並びが変わったら (解除・並べ替え)、位置で持っている
    // 既読数・●・選択行を新しい位置へ引き直す。引き直さないと解除した行より下が 1 行ずれる。
    if (showFavoritesOnly && next.threads !== favorites.threads) {
      remapSavedThreadCounts(favorites.threads, next.threads);
    }
    setFavorites(next);
    if (!isTauriRuntime()) return;
    try {
      await invoke("save_favorites", { favorites: next });
    } catch (error) {
      setStatus(`favorite save error: ${String(error)}`);
    }
  };

  const toggleFavoriteBoard = (board: BoardEntry) => {
    const exists = favorites.boards.some((b) => b.url === board.url);
    const nextBoards = exists
      ? favorites.boards.filter((b) => b.url !== board.url)
      : [...favorites.boards, { boardName: board.boardName, url: board.url }];
    void persistFavorites({ ...favorites, boards: nextBoards });
    setStatus(exists ? `unfavorited board: ${board.boardName}` : `favorited board: ${board.boardName}`);
  };

  const toggleFavoriteThread = (thread: { threadUrl: string; title: string }) => {
    const exists = favorites.threads.some((t) => t.threadUrl === thread.threadUrl);
    const nextThreads = exists
      ? favorites.threads.filter((t) => t.threadUrl !== thread.threadUrl)
      : [...favorites.threads, { threadUrl: thread.threadUrl, title: thread.title, boardUrl: threadUrl }];
    void persistFavorites({ ...favorites, threads: nextThreads });
    setStatus(exists ? `unfavorited thread` : `favorited thread`);
  };

  const favDragOverIndexRef = useRef<number | null>(null);
  const onFavItemPointerDown = (e: React.PointerEvent, type: "board" | "thread", index: number, containerSelector: string) => {
    if (e.button !== 0) return;
    favDragRef.current = { type, srcIndex: index, startY: e.clientY };
    favDragOverIndexRef.current = null;
    const onMove = (ev: MouseEvent) => {
      if (!favDragRef.current) return;
      if (Math.abs(ev.clientY - favDragRef.current.startY) < 5) return;
      ev.preventDefault();
      window.getSelection()?.removeAllRanges();
      setFavDragState((prev) => prev ?? { type: favDragRef.current!.type, srcIndex: favDragRef.current!.srcIndex, overIndex: null });
      const container = document.querySelector(containerSelector);
      if (!container) return;
      const items = container.querySelectorAll<HTMLElement>(":scope > li");
      let found = false;
      for (let j = 0; j < items.length; j++) {
        const rect = items[j].getBoundingClientRect();
        if (ev.clientY >= rect.top && ev.clientY < rect.bottom && j !== favDragRef.current.srcIndex) {
          favDragOverIndexRef.current = j;
          setFavDragState((prev) => prev ? { ...prev, overIndex: j } : null);
          found = true;
          break;
        }
      }
      if (!found) {
        favDragOverIndexRef.current = null;
        setFavDragState((prev) => prev ? { ...prev, overIndex: null } : null);
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const drag = favDragRef.current;
      const dst = favDragOverIndexRef.current;
      favDragRef.current = null;
      favDragOverIndexRef.current = null;
      setFavDragState(null);
      if (!drag || dst === null || dst === drag.srcIndex) return;
      if (drag.type === "board") {
        const arr = [...favorites.boards];
        const [moved] = arr.splice(drag.srcIndex, 1);
        arr.splice(dst, 0, moved);
        void persistFavorites({ ...favorites, boards: arr });
      } else {
        const arr = [...favorites.threads];
        const [moved] = arr.splice(drag.srcIndex, 1);
        arr.splice(dst, 0, moved);
        void persistFavorites({ ...favorites, threads: arr });
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const isFavoriteBoard = (url: string) => favorites.boards.some((b) => b.url === url);
  const isSelectedBoard = (url: string) => {
    if (!url || !selectedBoardUrl) return false;
    return url.replace(/\/+$/, "") === selectedBoardUrl.replace(/\/+$/, "");
  };

  const loadNgFilters = async () => {
    if (!isTauriRuntime()) return;
    try {
      const data = await invoke<NgFilters>("load_ng_filters");
      setNgFilters({ ...data, thread_words: data.thread_words ?? [] });
    } catch (e) {
      reportStoreLoadFailure("NG", e);
    }
  };

  const persistNgFilters = async (next: NgFilters) => {
    setNgFilters(next);
    if (!isTauriRuntime()) return;
    try {
      await invoke("save_ng_filters", { filters: next });
    } catch (error) {
      setStatus(`ng save error: ${String(error)}`);
    }
  };

  // 期限切れの NG ID を自動削除する。判定は「エントリごとの addedAt + 設定日数」
  // なので、同じ設定でも登録が古いものから順に消えていく。
  // 起動直後 (load_ng_filters の反映) / NG の追加・削除 / 設定変更 / NG パネルを
  // 開いた時に走る。削除後は対象が無くなるので 1 回で収束する。
  // アプリを起動しっぱなしで NG を一切触らない間は判定が走らないため、その場合は
  // 次に NG を操作するか NG パネルを開いた時点でまとめて削除される。
  useEffect(() => {
    const expired = expiredNgIdValues(ngFilters.ids, ngIdExpireDays, Date.now());
    if (expired.length === 0) return;
    const gone = new Set(expired);
    void persistNgFilters({ ...ngFilters, ids: ngFilters.ids.filter((e) => !gone.has(ngVal(e))) });
    // 黙って消えると「NG が効かなくなった」と誤解されるので必ず通知する
    setStatus(`期限切れのNG IDを${expired.length}件削除しました`);
  }, [ngFilters, ngIdExpireDays, ngPanelOpen]);

  // 強調 ID の自動削除。NG ID と同じタイミング・同じ判定。
  useEffect(() => {
    const expired = expiredHlIdValues(highlightFilters.ids, hlIdExpireDays, Date.now());
    if (expired.length === 0) return;
    const gone = new Set(expired);
    void persistHighlightFilters({ ...highlightFilters, ids: highlightFilters.ids.filter((e) => !gone.has(hlVal(e))) });
    setStatus(`期限切れの強調IDを${expired.length}件削除しました`);
  }, [highlightFilters, hlIdExpireDays, ngPanelOpen]);

  const loadOgpDomainFilters = async () => {
    if (!isTauriRuntime()) return;
    try {
      const data = await invoke<OgpDomainFilters>("load_ogp_domain_filters");
      setOgpDomainFilters({ allow: data.allow ?? [], block: data.block ?? [] });
    } catch (e) {
      reportStoreLoadFailure("OGP のドメイン設定", e);
    }
  };

  const persistOgpDomainFilters = async (next: OgpDomainFilters) => {
    setOgpDomainFilters(next);
    if (!isTauriRuntime()) return;
    try {
      await invoke("save_ogp_domain_filters", { filters: next });
    } catch (error) {
      console.warn("ogp domain filters save error", error);
    }
  };

  const addOgpDomain = (kind: "allow" | "block", value: string) => {
    const dom = value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
    if (!dom) return;
    if (ogpDomainFilters[kind].includes(dom)) {
      setStatus(`already in OGP ${kind}: ${dom}`);
      return;
    }
    void persistOgpDomainFilters({ ...ogpDomainFilters, [kind]: [...ogpDomainFilters[kind], dom] });
    setStatus(`added OGP ${kind}: ${dom}`);
  };

  const removeOgpDomain = (kind: "allow" | "block", value: string) => {
    void persistOgpDomainFilters({ ...ogpDomainFilters, [kind]: ogpDomainFilters[kind].filter((d) => d !== value) });
  };

  const loadHighlightFilters = async () => {
    if (!isTauriRuntime()) return;
    try {
      const data = await invoke<HighlightFilters>("load_highlight_filters");
      setHighlightFilters({ words: data.words ?? [], ids: data.ids ?? [], names: data.names ?? [] });
    } catch (e) {
      reportStoreLoadFailure("強調表示", e);
    }
  };

  const persistHighlightFilters = async (next: HighlightFilters) => {
    setHighlightFilters(next);
    if (!isTauriRuntime()) return;
    try {
      await invoke("save_highlight_filters", { filters: next });
    } catch (error) {
      setStatus(`highlight save error: ${String(error)}`);
    }
  };

  const addHighlightEntry = (type: "words" | "ids" | "names", value: string, color?: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (highlightFilters[type].some((e) => hlVal(e) === trimmed)) {
      setStatus(`already in highlight ${type}: ${trimmed}`);
      return;
    }
    const entry: HlEntry = { value: trimmed, color: color ?? highlightAddColor, addedAt: Date.now() };
    void persistHighlightFilters({ ...highlightFilters, [type]: [...highlightFilters[type], entry] });
    setStatus(`added highlight ${type}: ${trimmed}`);
  };

  // 選択中の N / H キー用。キー操作の useEffect は NG・ハイライトの一覧を依存に
  // 持たないので、古い一覧に足して保存しないよう、毎回の描画で最新の関数を写す。
  const selectionRegisterRef = useRef<(kind: "ng" | "highlight", word: string) => void>(() => {});
  selectionRegisterRef.current = (kind, word) => {
    if (kind === "ng") addNgEntry("words", word);
    else addHighlightEntry("words", word);
  };

  const removeHighlightEntry = (type: "words" | "ids" | "names", value: string) => {
    void persistHighlightFilters({ ...highlightFilters, [type]: highlightFilters[type].filter((e) => hlVal(e) !== value) });
    setStatus(`removed highlight ${type}: ${value}`);
  };

  const toggleHighlightEntry = (type: "words" | "ids" | "names", value: string) => {
    void persistHighlightFilters({
      ...highlightFilters,
      [type]: highlightFilters[type].map((e) => {
        if (hlVal(e) !== value) return e;
        return { ...hlObj(e), disabled: !hlDisabled(e) };
      }),
    });
  };

  const setHighlightEntryColor = (type: "words" | "ids" | "names", value: string, color: string) => {
    void persistHighlightFilters({
      ...highlightFilters,
      [type]: highlightFilters[type].map((e) => {
        if (hlVal(e) !== value) return e;
        return { ...hlObj(e), color };
      }),
    });
  };

  const toggleHighlightEntryTitle = (type: "words" | "ids" | "names", value: string) => {
    void persistHighlightFilters({
      ...highlightFilters,
      [type]: highlightFilters[type].map((e) => {
        if (hlVal(e) !== value) return e;
        return { ...hlObj(e), titleOff: !hlTitleOff(e) };
      }),
    });
  };

  const loadNgImageFilter = async () => {
    if (!isTauriRuntime()) return;
    try {
      const data = await invoke<NgImageFilter>("load_ng_image_filter");
      setNgImageFilter({ entries: data.entries ?? [], threshold: typeof data.threshold === "number" ? data.threshold : 10 });
    } catch (e) {
      reportStoreLoadFailure("画像 NG", e);
    }
  };

  const persistNgImageFilter = async (next: NgImageFilter) => {
    setNgImageFilter(next);
    if (!isTauriRuntime()) return;
    try {
      await invoke("save_ng_image_filter", { filter: next });
    } catch (error) {
      setStatus(`ng image save error: ${String(error)}`);
    }
  };

  const addNgImageFromUrl = async (url: string) => {
    if (!isTauriRuntime()) {
      setStatus("画像NG登録はTauri環境が必要です");
      return;
    }
    if (ngImageFilter.entries.some((e) => e.sourceUrl === url)) {
      setStatus("既に登録済みの画像です");
      return;
    }
    setStatus("画像をハッシュ化中…");
    try {
      const entry = await invoke<NgImageEntry>("build_ng_image_entry", { url });
      if (ngImageFilter.entries.some((e) => e.hash === entry.hash)) {
        setStatus("同じハッシュの画像が既に登録されています");
        return;
      }
      await persistNgImageFilter({ ...ngImageFilter, entries: [...ngImageFilter.entries, entry] });
      setStatus(`画像NGに追加: ${entry.sourceUrl}`);
    } catch (error) {
      setStatus(`画像NG登録失敗: ${String(error)}`);
    }
  };

  const removeNgImageEntry = (hash: string) => {
    void persistNgImageFilter({
      ...ngImageFilter,
      entries: ngImageFilter.entries.filter((e) => e.hash !== hash),
    });
  };

  const toggleNgImageEntry = (hash: string) => {
    void persistNgImageFilter({
      ...ngImageFilter,
      entries: ngImageFilter.entries.map((e) => e.hash === hash ? { ...e, disabled: !e.disabled } : e),
    });
  };

  const setNgImageEntryThreshold = (hash: string, threshold: number) => {
    void persistNgImageFilter({
      ...ngImageFilter,
      entries: ngImageFilter.entries.map((e) => e.hash === hash ? { ...e, threshold } : e),
    });
  };

  const addNgEntry = (type: "words" | "ids" | "names" | "thread_words", value: string, mode?: NgMode, match?: "partial" | "exact") => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (ngFilters[type].some((e) => ngVal(e) === trimmed)) {
      setStatus(`already in NG ${type}: ${trimmed}`);
      return;
    }
    const entry: string | NgEntry = type === "thread_words"
      ? trimmed
      : { value: trimmed, mode: mode ?? ngDefaultMode, ...(match === "exact" ? { match: "exact" } : {}), addedAt: Date.now() };
    void persistNgFilters({ ...ngFilters, [type]: [...ngFilters[type], entry] });
    setStatus(`added NG ${type}: ${trimmed}`);
  };

  const addNgBulk = () => {
    const lines = ngBulkText.split("\n").map(l => l.trim()).filter(l => l.length > 0);
    if (lines.length === 0) return;
    const existing = new Set(ngFilters[ngInputType].map(ngVal));
    const addedAt = Date.now();
    const newEntries: NgEntry[] = lines.filter(v => !existing.has(v)).map(v => ({ value: v, mode: ngAddMode, addedAt }));
    if (newEntries.length === 0) { setStatus("全て既登録済みです"); return; }
    void persistNgFilters({ ...ngFilters, [ngInputType]: [...ngFilters[ngInputType], ...newEntries] });
    setStatus(`${newEntries.length}件登録しました`);
    setNgBulkText("");
    setNgBulkOpen(false);
  };

  const removeNgEntry = (type: "words" | "ids" | "names" | "thread_words", value: string) => {
    void persistNgFilters({ ...ngFilters, [type]: ngFilters[type].filter((v) => ngVal(v) !== value) });
    setStatus(`removed NG ${type}: ${value}`);
  };

  // 語句だけを差し替える。削除→再登録と違い、モード・>>1除外・ID連鎖・完全一致・
  // ON/OFF・登録日時は引き継ぐ (登録日時を変えると NG ID の自動削除の期限が延びるため)。
  // 空欄と重複は確定させず、入力を残したまま理由をステータスバーに出す。
  const commitNgEdit = () => {
    if (!ngEdit) return;
    const { type, value } = ngEdit;
    const next = ngEdit.text.trim();
    if (next === value) { setNgEdit(null); return; }
    if (!next) {
      setStatus("NGの語句は空にできません (削除は × から)");
      return;
    }
    if (ngFilters[type].some((e) => ngVal(e) === next)) {
      setStatus(`すでに登録されています: ${next}`);
      return;
    }
    void persistNgFilters({
      ...ngFilters,
      [type]: ngFilters[type].map((e) => {
        if (ngVal(e) !== value) return e;
        return typeof e === "string" ? next : { ...e, value: next };
      }),
    });
    setNgEdit(null);
    setStatus(`NGを変更しました: ${value} → ${next}`);
  };

  const renderNgValue = (type: "words" | "ids" | "names" | "thread_words", value: string, title: string) => {
    if (ngEdit?.type !== type || ngEdit.value !== value) {
      return (
        <span
          className="ng-val"
          title={`${title}\nダブルクリックで編集`}
          onDoubleClick={() => setNgEdit({ type, value, text: value })}
        >{value}</span>
      );
    }
    return (
      <input
        className="ng-val-edit"
        aria-label="NGの語句を編集"
        title="Enter で確定 / Esc で取り消し"
        autoFocus
        value={ngEdit.text}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setNgEdit({ ...ngEdit, text: e.target.value })}
        onKeyDown={(e) => {
          // 変換確定の Enter で確定してしまわないように
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") { e.stopPropagation(); commitNgEdit(); }
          // 開いているポップアップ等まで一緒に閉じないように、ここで止める
          if (e.key === "Escape") { e.stopPropagation(); setNgEdit(null); }
        }}
        onBlur={(e) => {
          // 別ウィンドウへ切り替えただけなら続ける (正規表現をコピーしに行く場合など)
          if (document.activeElement === e.currentTarget) return;
          setNgEdit(null);
        }}
      />
    );
  };

  const toggleNgEntry = (type: "words" | "ids" | "names" | "thread_words", value: string) => {
    void persistNgFilters({
      ...ngFilters,
      [type]: ngFilters[type].map((e) => {
        if (ngVal(e) !== value) return e;
        const base = typeof e === "string" ? { value: e, mode: "hide" as const } : e;
        return { ...base, disabled: !ngEntryDisabled(e) };
      }),
    });
  };

  const toggleNgEntryExcludeNo1 = (type: "words" | "ids" | "names" | "thread_words", value: string) => {
    void persistNgFilters({
      ...ngFilters,
      [type]: ngFilters[type].map((e) => {
        if (ngVal(e) !== value) return e;
        const base = typeof e === "string" ? { value: e, mode: "hide" as const } : e;
        return { ...base, excludeNo1: !ngEntryExcludeNo1(e) };
      }),
    });
  };

  const toggleNgEntryIncludeOwn = (type: "words" | "ids" | "names", value: string) => {
    void persistNgFilters({
      ...ngFilters,
      [type]: ngFilters[type].map((e) => {
        if (ngVal(e) !== value) return e;
        const base = typeof e === "string" ? { value: e, mode: "hide" as const } : e;
        return { ...base, includeOwn: !ngEntryIncludeOwn(e) };
      }),
    });
  };

  const toggleNgEntryChainId = (value: string) => {
    void persistNgFilters({
      ...ngFilters,
      words: ngFilters.words.map((e) => {
        if (ngVal(e) !== value) return e;
        const base = typeof e === "string" ? { value: e, mode: "hide" as const } : e;
        return { ...base, chainId: !ngEntryChainId(e) };
      }),
    });
  };

  const toggleNgEntryMode = (type: "words" | "ids" | "names" | "thread_words", value: string) => {
    void persistNgFilters({
      ...ngFilters,
      [type]: ngFilters[type].map((e) => {
        if (ngVal(e) !== value) return e;
        const base = typeof e === "string" ? { value: e, mode: "hide" as const } : e;
        // 非表示 → 画像 → あぼーん → 非表示 … と回す
        const next = NG_MODE_CYCLE[(NG_MODE_CYCLE.indexOf(ngEntryMode(e)) + 1) % NG_MODE_CYCLE.length];
        return { ...base, mode: next };
      }),
    });
  };

  const setNgSectionDisabled = (type: "words" | "ids" | "names" | "thread_words", disabled: boolean) => {
    void persistNgFilters({
      ...ngFilters,
      [type]: ngFilters[type].map((e) => {
        const base = typeof e === "string" ? { value: e, mode: "hide" as const } : e;
        return { ...base, disabled };
      }),
    });
  };

  const toggleAllNg = (disabled: boolean) => {
    const mapList = (list: (string | NgEntry)[]) =>
      list.map((e) => { const b = typeof e === "string" ? { value: e, mode: "hide" as const } : e; return { ...b, disabled }; });
    void persistNgFilters({
      words: mapList(ngFilters.words),
      ids: mapList(ngFilters.ids),
      names: mapList(ngFilters.names),
      thread_words: mapList(ngFilters.thread_words),
    });
  };

  const ngMatch = (pattern: string, target: string, match: "partial" | "exact" = "partial"): boolean => {
    if (isNgRegex(pattern)) {
      try {
        // m: ^ と $ を各行の先頭と末尾に一致させる
        return new RegExp(pattern.slice(1, -1), "im").test(target);
      } catch {
        return false;
      }
    }
    if (match === "exact") return target.trim() === pattern.trim();
    return target.toLowerCase().includes(pattern.toLowerCase());
  };

  // 複数の NG に一致したときは強い方を採用する (hide > abone > hide-images)。
  // hide は最強なので、呼び出し側は見つけた時点で return してよい。
  const NG_MODE_RANK: Record<NgMode, number> = { "hide-images": 0, abone: 1, hide: 2 };
  const strongerNgMode = (current: NgMode | null, next: NgMode): NgMode =>
    current === null || NG_MODE_RANK[next] > NG_MODE_RANK[current] ? next : current;

  // mode: このレス自身の NG 判定。chainMode: 「ID連鎖」付きワードに一致したときのそのモード
  // (呼び出し側がこのレスの ID / ワッチョイを同スレ内の他レスへ広げる)。
  // reason: mode を決めた NG 項目 (あぼーんを開いたときに「なぜ隠れたか」として出す)。
  const evalNg = (resp: { name: string; time: string; text: string; responseNo?: number; isMine?: boolean }): { mode: NgMode | null; chainMode: NgMode | null; reason: string | null } => {
    if (ngFilters.words.length === 0 && ngFilters.ids.length === 0 && ngFilters.names.length === 0) return { mode: null, chainMode: null, reason: null };
    const isNo1 = resp.responseNo === 1;
    const isMine = resp.isMine === true;
    // raise() の中で書き換えるので、宣言時の null に絞り込まれないよう型を明示しておく
    let result = null as NgMode | null;
    let reason = null as string | null;
    let chainMode: NgMode | null = null;
    let plainBody: string | null = null;
    // 部分一致は dat の HTML に当てる (URL などタグ内の文字にも当たるよう、タグは残す)。
    // ただし &#20994; のような文字参照は表示どおりの文字に直す (「倉刂」が当たらなかった報告)
    let decodedBody: string | null = null;
    // より強いモードに上がったときだけ理由を差し替える (同じ強さなら最初に当たった項目のまま)
    const raise = (m: NgMode, why: string) => {
      const next = strongerNgMode(result, m);
      if (next !== result) reason = why;
      result = next;
    };
    for (const w of ngFilters.words) {
      if (ngEntryDisabled(w)) continue;
      if (isNo1 && ngEntryExcludeNo1(w)) continue;
      if (isMine && !ngEntryIncludeOwn(w)) continue;
      const wMatch = ngEntryMatch(w);
      // 完全一致と正規表現は表示どおりのプレーンテキストに当てる (resp.text は dat の HTML で、
      // 行頭と行末の空白・&gt;・<a> タグが残っており ^ $ \n > などが効かないため)
      const wTarget = wMatch === "exact" || isNgRegex(ngVal(w))
        ? (plainBody ??= responseHtmlToPlainText(resp.text))
        : (decodedBody ??= decodeHtmlEntities(resp.text));
      if (ngMatch(ngVal(w), wTarget, wMatch)) {
        const m = ngEntryMode(w);
        raise(m, `NGワード「${ngReasonValue(ngVal(w))}」`);
        if (ngEntryChainId(w)) chainMode = strongerNgMode(chainMode, m);
        // hide かつ連鎖も hide なら、これ以上見ても結果は変わらない
        if (result === "hide" && chainMode === "hide") break;
      }
    }
    if (result === "hide") return { mode: "hide", chainMode, reason };
    for (const n of ngFilters.names) {
      if (ngEntryDisabled(n)) continue;
      if (isNo1 && ngEntryExcludeNo1(n)) continue;
      if (isMine && !ngEntryIncludeOwn(n)) continue;
      const nVal = ngVal(n);
      if (ngMatch(nVal, isNgRegex(nVal) ? responseHtmlToPlainText(resp.name) : decodeHtmlEntities(resp.name))) {
        const m = ngEntryMode(n);
        const why = `NG名前「${ngReasonValue(nVal)}」`;
        if (m === "hide") return { mode: "hide", chainMode, reason: why };
        raise(m, why);
      }
    }
    if (ngFilters.ids.length > 0) {
      const idMatch = resp.time.match(/ID:([^\s]+)/);
      if (idMatch) {
        for (const entry of ngFilters.ids) {
          if (ngEntryDisabled(entry)) continue;
          if (isNo1 && ngEntryExcludeNo1(entry)) continue;
          if (isMine && !ngEntryIncludeOwn(entry)) continue;
          if (idMatch[1] === ngVal(entry)) {
            const m = ngEntryMode(entry);
            const why = `NG ID「${ngVal(entry)}」`;
            if (m === "hide") return { mode: "hide", chainMode, reason: why };
            raise(m, why);
          }
        }
      }
    }
    return { mode: result, chainMode, reason };
  };
  const getNgResult = (resp: { name: string; time: string; text: string; responseNo?: number; isMine?: boolean }): NgMode | null => evalNg(resp).mode;
  const isNgFiltered = (resp: { name: string; time: string; text: string }): boolean => getNgResult(resp) !== null;

  const saveBookmark = (url: string, responseNo: number) => {
    try {
      const raw = localStorage.getItem(BOOKMARK_KEY);
      const data: Record<string, number> = raw ? JSON.parse(raw) : {};
      data[url] = responseNo;
      saveUiJson(BOOKMARK_KEY, JSON.stringify(data));
    } catch { /* ignore */ }
  };

  const loadBookmark = (url: string): number | null => {
    try {
      const raw = localStorage.getItem(BOOKMARK_KEY);
      if (!raw) return null;
      const data: Record<string, number> = JSON.parse(raw);
      return data[url] ?? null;
    } catch { return null; }
  };

  // レスが空の間に読書位置を保存してしまわないための現在値参照 (state のクロージャは
  // タイマー・イベントリスナ側で古い値を掴むため ref で読む)
  const fetchedResponsesRef = useRef(fetchedResponses);
  fetchedResponsesRef.current = fetchedResponses;
  const getVisibleResponseNo = (): number => {
    const container = responseScrollRef.current;
    if (!container) return 0;
    const els = container.querySelectorAll<HTMLElement>("[data-response-no]");
    if (els.length === 0) return 0;
    // 実際に下方向へスクロールした状態 (scrollTop > 8) で最下部に到達しているときは、
    // 先頭可視レスではなく最終レスを現在位置とする。先頭可視レス方式だと
    // 「一番下まで読んで閉じた」ケースで復元位置が約1画面ぶん手前へずれるため。
    // scrollTop > 8 の条件は、レス数が少なく内容がビューポートに収まる場合や
    // タブ切替中の一時的な短縮状態 (scrollTop=0 で最下部扱いになる) を除外する。
    if (container.scrollTop > 8 && container.scrollTop + container.clientHeight >= container.scrollHeight - 4) {
      const last = els[els.length - 1];
      return Number(last.dataset.responseNo) || 0;
    }
    const containerTop = container.getBoundingClientRect().top;
    for (const el of els) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > containerTop) {
        return Number(el.dataset.responseNo) || 0;
      }
    }
    return 0;
  };
  const saveScrollPos = (url: string, responseNo?: number) => {
    const no = responseNo ?? getVisibleResponseNo();
    if (no <= 1) return;
    threadScrollPositions.current[url] = no;
    try {
      localStorage.setItem(SCROLL_POS_KEY, JSON.stringify(threadScrollPositions.current));
    } catch { /* ignore */ }
  };
  const loadScrollPos = (url: string): number => {
    if (threadScrollPositions.current[url] != null) return threadScrollPositions.current[url];
    try {
      const raw = localStorage.getItem(SCROLL_POS_KEY);
      if (raw) {
        const data: Record<string, number> = JSON.parse(raw);
        Object.assign(threadScrollPositions.current, data);
        return data[url] ?? 0;
      }
    } catch { /* ignore */ }
    return 0;
  };
  // タブを閉じる / 切り替えるときの読書位置保存。
  //  - アクティブタブは DOM から現在位置を取れる。裏タブの DOM は表示されていないため
  //    getVisibleResponseNo() はアクティブタブの位置を返してしまうので、切替時に記録した
  //    tabCache の scrollResponseNo を使う。
  //  - 栞 (bookmark) もスクロール位置と同じ値で保存する。以前は selectedResponse で
  //    上書きしていたため、レスを1つも選択せずに読んだスレはタブを閉じた時点で
  //    栞が >>1 に巻き戻り、次に開くと先頭から表示されていた。
  //  - getVisibleResponseNo() の 0 は「位置を特定できなかった」(未描画など)、1 は
  //    「先頭を表示している」。0 のときは保存済みの値を壊さないよう何もしない。
  //    1 は永続側 (scrollPos / bookmark) では 0 と区別できないので保存しないが、
  //    メモリ上のタブキャッシュには記録し、先頭に戻したタブが戻ってきたときに
  //    古い位置へ飛ばされないようにする。
  const saveTabReadPosition = (url: string, isActive: boolean) => {
    const cached = tabCacheRef.current.get(url);
    const no = isActive ? getVisibleResponseNo() : (cached?.scrollResponseNo ?? 0);
    if (isActive && cached) {
      cached.selectedResponse = selectedResponse;
      if (no > 0) cached.scrollResponseNo = no;
    }
    if (no <= 1) return;
    saveScrollPos(url, no);
    saveBookmark(url, no);
  };
  const scrollAnchorSeqRef = useRef(0);
  const scrollToResponseNo = (no: number, opts?: { fallbackForward?: boolean }) => {
    if (no <= 1) return;
    const container = responseScrollRef.current;
    if (!container) return;
    // この直後 (同一 tick) に走る selectedResponse 変更の自動スクロールを抑制する
    lastRestoreScrollAtRef.current = Date.now();
    // 画像・OGP カードは遅延ロードされ、対象レスより上の高さが後から確定する
    // (.response-scroll は overflow-anchor: none のためブラウザ側の補正が効かない)。
    // 一度だけスクロールすると、上の要素が伸びた分だけ表示位置が手前へずれる。
    // レイアウトが伸びるたびに対象レスを先頭へ再アンカーして位置ずれを補正する。
    const seq = ++scrollAnchorSeqRef.current;
    let cancelled = false;
    let cleaned = false;
    // キーからの移動 (ジャンプ入力の Enter、Ctrl+Shift+↑↓) では、この見張りを付けた直後に
    // 移動を起こしたキー自身の keydown が window まで上がってくる。実スクロールは下の
    // setTimeout まで一度も走らないので、それで中断すると一歩も動かずに終わる。
    // キーの見張りは現在のイベントを処理し終えてから始める (wheel/touchmove は自分で
    // 発火しないので即時でよい)。
    let keyArmed = false;
    const onUserInput = () => { cancelled = true; };
    const onUserKey = () => { if (keyArmed) cancelled = true; };
    const armTimer = window.setTimeout(() => { keyArmed = true; }, 0);
    // スクロールイベントはレイアウト変化でも発火するため、実入力イベントのみで中断判定する
    container.addEventListener("wheel", onUserInput, { passive: true });
    container.addEventListener("touchmove", onUserInput, { passive: true });
    window.addEventListener("keydown", onUserKey);
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      window.clearTimeout(armTimer);
      container.removeEventListener("wheel", onUserInput);
      container.removeEventListener("touchmove", onUserInput);
      window.removeEventListener("keydown", onUserKey);
    };
    const delays = [50, 200, 450, 800, 1300, 2000];
    delays.forEach((d, i) => {
      const last = i === delays.length - 1;
      setTimeout(() => {
        // 手動スクロール、または別スレッドへの切替 (seq 更新) で以後の補正を止める
        if (cancelled || scrollAnchorSeqRef.current !== seq) { cleanup(); return; }
        let el = container.querySelector<HTMLElement>(`[data-response-no="${no}"]`);
        // 「ここまで読んだ」の次のレスが NG・あぼーんで描画されていないと、対象が
        // 見つからないまま復元が不発になる。その場合はさらに後ろの最初のレスへ寄せる。
        if (!el && opts?.fallbackForward) {
          for (const cand of container.querySelectorAll<HTMLElement>("[data-response-no]")) {
            if ((Number(cand.dataset.responseNo) || 0) >= no) { el = cand; break; }
          }
        }
        if (el) {
          const delta = el.getBoundingClientRect().top - container.getBoundingClientRect().top;
          if (Math.abs(delta) > 1) container.scrollTop += delta;
        }
        if (last) cleanup();
      }, d);
    });
  };
  // 末尾へスクロールする。画像・OGP カードは遅延ロードされ、飛んだ直後は最下部が
  // まだ下へ伸びていない (.response-scroll は overflow-anchor: none)。一度だけ
  // scrollTop = scrollHeight としても本当の末尾に届かず、「一番下まで読んだ」判定
  // (getVisibleResponseNo の最下部条件) を満たせずに再開位置が末尾にならない。
  // scrollToResponseNo と同様にレイアウト確定まで数回再アンカーして末尾へ追従する。
  const scrollResponsesToBottom = () => {
    const container = responseScrollRef.current;
    if (!container) return;
    // この直後に走る selectedResponse 変更の自動スクロールを抑制する
    lastRestoreScrollAtRef.current = Date.now();
    const seq = ++scrollAnchorSeqRef.current;
    let cancelled = false;
    let cleaned = false;
    const onUserInput = () => { cancelled = true; };
    // 実際の手動スクロールでのみ中断する (レイアウト変化由来の scroll イベントは無視)
    container.addEventListener("wheel", onUserInput, { passive: true });
    container.addEventListener("touchmove", onUserInput, { passive: true });
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      container.removeEventListener("wheel", onUserInput);
      container.removeEventListener("touchmove", onUserInput);
    };
    const jump = () => { container.scrollTop = container.scrollHeight; };
    jump();
    const delays = [50, 200, 450, 800, 1300, 2000];
    delays.forEach((d, i) => {
      const last = i === delays.length - 1;
      setTimeout(() => {
        // 手動スクロール、または別スレッドへの切替 (seq 更新) で以後の補正を止める
        if (cancelled || scrollAnchorSeqRef.current !== seq) { cleanup(); return; }
        jump();
        if (last) cleanup();
      }, d);
    });
  };
  // 先頭 (>>1) へスクロールする。Top ボタン/ショートカット用。
  // scrollResponsesToBottom / scrollToResponseNo は最大 2 秒かけて末尾・対象レスへ
  // くり返し再アンカーし続けるため、その進行中に Top を押しても引き戻されてしまう。
  // seq を更新して進行中ループを打ち切り、選択が変わらないケースでも命令的に scrollTop=0
  // まで動かす (selectedResponse 変更の effect 頼みだと同値 setState で発火せず効かない)。
  const scrollResponsesToTop = (selectId: number | null) => {
    const container = responseScrollRef.current;
    if (!container) return;
    // 進行中の末尾/アンカー再スクロールループを打ち切る (別スレ切替と同じ seq 更新)
    scrollAnchorSeqRef.current++;
    // この直後に走る selectedResponse 変更の自動スクロールと二重に動かない
    lastRestoreScrollAtRef.current = Date.now();
    if (selectId != null) {
      forceResponseScrollRef.current = true;
      setSelectedResponse(selectId);
    }
    container.scrollTop = 0;
  };
  // レスを選択しつつ、autoScrollToSelected の設定に関わらず必ず表示位置までスクロールする。
  // Top/New/続き/End/ジャンプ など明示的な移動操作用。
  const selectResponseAndScroll = (id: number) => {
    // 進行中の読書位置復元・末尾追従ループを打ち切る (scrollResponsesToTop と同じ seq 更新)。
    // scrollToResponseNo は最大 2 秒かけて再アンカーし続けるので、タブに戻った直後に
    // New や「続き」を押すと、飛んだ先から元の読書位置へ引き戻されていた。
    scrollAnchorSeqRef.current++;
    // 選択の変化に頼らず自分でスクロールする。setSelectedResponse だけでは、すでに同じ
    // レスを選択していると state が変わらず selectedResponse の effect が起動せず、
    // New を 2 回目以降押しても「ここから新着」へまったく動かなかった。
    // 着地も上端合わせになる。effect の scrollIntoView({ block: "nearest" }) は対象が
    // 画面より下にあると下端合わせになるため、新着の数レス手前に着地していた。
    forceResponseScrollRef.current = false;
    setSelectedResponse(id);
    if (id <= 1) {
      const container = responseScrollRef.current;
      if (container) container.scrollTop = 0;
    } else {
      scrollToResponseNo(id);
    }
  };

  const toggleCategory = (name: string) => {
    setExpandedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      try { localStorage.setItem(EXPANDED_CATS_KEY, JSON.stringify([...next])); } catch { /* ignore */ }
      return next;
    });
  };

  // 絞り込みが「無し → 有り」になる直前に読書位置を控える
  // ジャンプモードの検索語はレスを減らさないので、絞り込みとしては数えない
  const responseSearchFilters = responseSearchQuery !== "" && responseSearchMode === "filter";
  const rememberResponseFilterOrigin = () => {
    if (responseSearchFilters || responseLinkFilter !== "") return;
    responseFilterOriginRef.current = { threadUrl, no: getVisibleResponseNo() };
  };
  const setResponseSearchQueryTracked = (q: string) => {
    if (q !== "" && responseSearchMode === "filter") rememberResponseFilterOrigin();
    setResponseSearchQuery(q);
  };
  const changeResponseSearchMode = (mode: "filter" | "jump") => {
    if (mode === responseSearchMode) return;
    // 検索語を入れたまま絞り込みへ切り替えると絞り込みが始まるので、その前の位置を控える
    if (mode === "filter" && responseSearchQuery !== "") rememberResponseFilterOrigin();
    setResponseSearchMode(mode);
    try {
      localStorage.setItem(RESPONSE_SEARCH_MODE_KEY, mode);
    } catch (e) {
      console.warn("desktop.responseSearchMode.v1 save failed", e);
    }
  };
  useEffect(() => {
    setResponseSearchJumpNo(null);
  }, [responseSearchQuery, responseSearchMode, threadUrl]);
  const toggleResponseLinkFilter = (kind: Exclude<typeof responseLinkFilter, "">) => {
    const next = responseLinkFilter === kind ? "" : kind;
    if (next !== "") rememberResponseFilterOrigin();
    setResponseLinkFilter(next);
  };
  useLayoutEffect(() => {
    const active = responseSearchFilters || responseLinkFilter !== "";
    const wasActive = responseFilterWasActiveRef.current;
    responseFilterWasActiveRef.current = active;
    if (active === wasActive) return;
    const container = responseScrollRef.current;
    if (!container) return;
    if (active) {
      // 絞り込み結果は先頭から見せる (以前は絞り込み前の scrollTop が残って無関係な位置になっていた)
      container.scrollTop = 0;
      return;
    }
    const origin = responseFilterOriginRef.current;
    responseFilterOriginRef.current = null;
    // スレ切替で検索が消えた場合は切替側が位置を復元するので触らない
    if (!origin || origin.threadUrl !== threadUrl) return;
    if (origin.no <= 1) container.scrollTop = 0;
    else scrollToResponseNo(origin.no);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [responseSearchFilters, responseLinkFilter]);

  // 設定「『ここまで読んだ』の位置から開く」が ON のときの復元先。着地点は「続き」
  // ボタンと同じ「マーカーの次のレス」に揃える。null = 設定 OFF かマーカー無しなので
  // 従来どおり保存済みのスクロール位置を使う。
  const readMarkerResumeNo = (
    url: string,
    rows: ThreadResponseItem[],
    markers: Record<string, Record<string, number>>,
  ): number | null => {
    if (!openAtReadMarkerRef.current) return null;
    const marker = markers[getBoardUrlFromThreadUrl(url)]?.[getThreadKeyFromThreadUrl(url)];
    if (marker == null) return null;
    // マーカーが末尾なら動かす先が無いので、そのスレは読み終わっている
    const next = rows.find((r) => r.responseNo > marker);
    return next ? next.responseNo : marker;
  };

  // メモリ上のタブキャッシュが無いタブへ切り替える経路。WebView の再読み込み
  // (右クリック→「最新の情報に更新」) 直後や、起動時のタブ復元後はアクティブタブ以外の
  // キャッシュが空なのでここを通る。SQLite のスレキャッシュを先に描いて栞と読書位置を
  // 戻してから更新をかけ、ネットワーク取得を待つ空白期間を作らない。
  // ignoreMarker: レス番号付きのリンクから開いたときは、そのレスへの位置を先に保存して
  // あるので、「ここまで読んだ」からの再開より優先させる。
  const activateTabFromStore = (url: string, opts?: { ignoreMarker?: boolean }) => {
    const bm = loadBookmark(url);
    const savedNo = loadScrollPos(url);
    // 選択の更新はレス差し替えと同じバッチで行う。先に選択だけ変えると前のタブのレス一覧に
    // 対して自動スクロールが走ってしまう。
    setFetchedResponses([]);
    setSelectedResponse(bm ?? 1);
    if (!isTauriRuntime()) {
      void fetchResponsesFromCurrent(url);
      return;
    }
    invoke<string | null>("load_thread_cache", { threadUrl: url }).then((json) => {
      // 読み込み中に別のタブへ移っていたら描かない (別スレのレスに [自分] が付く)。
      // 取得は下の fetchResponsesFromCurrent に任せればキャッシュだけ更新される。
      if (!isActiveThreadUrl(url)) {
        void fetchResponsesFromCurrent(url);
        return;
      }
      let restored = false;
      let markerNo: number | null = null;
      if (json) {
        try {
          const rows = JSON.parse(json) as ThreadResponseItem[];
          if (rows.length > 0) {
            markerNo = opts?.ignoreMarker ? null : readMarkerResumeNo(url, rows, readMarker);
            setFetchedResponses(rows);
            setSelectedResponse(markerNo ?? bm ?? 1);
            tabCacheRef.current.set(url, {
              responses: rows,
              selectedResponse: markerNo ?? bm ?? 1,
              scrollResponseNo: markerNo ?? (savedNo > 1 ? savedNo : undefined),
            });
            if (markerNo != null) scrollToResponseNo(markerNo, { fallbackForward: true });
            else if (savedNo > 1) scrollToResponseNo(savedNo);
            restored = true;
          }
        } catch (e) { console.warn("load_thread_cache parse failed", e); }
      }
      // この経路は以前からネットワーク取得していたので、キャッシュから描けた場合も取得は残す
      // (タブを切り替えたら新着が付く挙動を維持する)。keepSelection で復元した読書位置を
      // 保ったまま、新着があればその先頭へ寄る。マーカーから開いたときだけは、新着へ
      // 飛ばすとマーカーの手前の未読を飛ばしてしまうので寄せない (New ボタンは出る)。
      void fetchResponsesFromCurrent(url, restored ? { keepSelection: true, skipNewJump: markerNo != null || !!opts?.ignoreMarker } : undefined);
    }).catch((e) => {
      console.warn("load_thread_cache failed", e);
      void fetchResponsesFromCurrent(url);
    });
  };

  // レス番号付きのスレ URL (…/26 など) から開くときに、そのレスを読書位置・栞として
  // 先に保存する。どの開き方 (新規タブ・SQLite キャッシュからの復元・取得後の復元) も
  // 保存済みの読書位置へ戻るので、ここで書いておけば対象のレスに着地する。
  // >>1 は先頭表示にしたいので、saveScrollPos (1 以下は保存しない) を通さず直接書く。
  const storeJumpTarget = (url: string, no: number) => {
    threadScrollPositions.current[url] = no;
    try {
      localStorage.setItem(SCROLL_POS_KEY, JSON.stringify(threadScrollPositions.current));
    } catch (e) {
      console.warn("scroll position save failed", e);
    }
    saveBookmark(url, no);
  };

  const openThreadInTab = (url: string, title: string, opts?: { jumpToNo?: number | null }) => {
    const jumpNo = opts?.jumpToNo != null && opts.jumpToNo >= 1 ? opts.jumpToNo : null;
    setResponseSearchQuery("");
    // 自動開閉中はここでスレ一覧を畳むので、スレッド窓を出しておかないと両方消えて
    // 空のウィンドウになる。自動開閉を切っているときは畳んだままにして、
    // 「スレッド窓を隠す」を押しっぱなしにできるようにする
    // (「スレ一覧ペインを隠す」と同じ扱い)。
    if (threadPaneAutoToggle) {
      setResponsePaneHidden(false);
      setThreadPaneHidden(true);
      if (focusedPane === "threads") setFocusedPane("responses");
    }
    setNewThreadUrls((prev) => { if (!prev.has(url)) return prev; const next = new Set(prev); next.delete(url); return next; });
    pushRecentOpenedThread(url, title);
    const existingIndex = threadTabs.findIndex((t) => t.threadUrl === url);
    if (existingIndex >= 0) {
      if (existingIndex === activeTabIndex) {
        setThreadUrl(url);
        setLocationInput(url);
        // 今見ているスレの別のレスへのリンク。新着ジャンプで引き戻さない。
        if (jumpNo != null) selectResponseAndScroll(jumpNo);
        void fetchResponsesFromCurrent(url, { keepSelection: true, isRefresh: true, skipNewJump: jumpNo != null });
        return;
      }
      if (activeTabIndex >= 0 && activeTabIndex < threadTabs.length) {
        const curUrl = threadTabs[activeTabIndex].threadUrl;
        const cached = tabCacheRef.current.get(curUrl);
        if (cached) {
          cached.selectedResponse = selectedResponse;
          cached.scrollResponseNo = getVisibleResponseNo();
          cached.newResponseStart = newResponseStart;
          saveScrollPos(curUrl);
        }
        saveBookmark(curUrl, selectedResponse);
      }
      setActiveTabIndex(existingIndex);
      clearTabNewCount(url);
      if (jumpNo != null) storeJumpTarget(url, jumpNo);
      const cached = tabCacheRef.current.get(url);
      if (cached && cached.responses.length > 0) {
        setFetchedResponses(cached.responses);
        setNewResponseStart(cached.newResponseStart ?? null);
        if (jumpNo != null) {
          cached.scrollResponseNo = jumpNo;
          cached.selectedResponse = jumpNo;
          selectResponseAndScroll(jumpNo);
        } else {
          const bm = loadBookmark(url);
          setSelectedResponse(bm ?? cached.selectedResponse);
          scrollToResponseNo(cached.scrollResponseNo ?? loadScrollPos(url));
        }
      } else {
        activateTabFromStore(url, { ignoreMarker: jumpNo != null });
      }
      setThreadUrl(url);
      setLocationInput(url);
      return;
    }
    if (activeTabIndex >= 0 && activeTabIndex < threadTabs.length) {
      const curUrl = threadTabs[activeTabIndex].threadUrl;
      const cached = tabCacheRef.current.get(curUrl);
      if (cached) {
        cached.selectedResponse = selectedResponse;
        cached.scrollResponseNo = getVisibleResponseNo();
        cached.newResponseStart = newResponseStart;
        saveScrollPos(curUrl);
      }
      saveBookmark(curUrl, selectedResponse);
    }
    setNewResponseStart(null);
    if (jumpNo != null) storeJumpTarget(url, jumpNo);
    const newTabs = [...threadTabs, { threadUrl: url, title }];
    setThreadTabs(newTabs);
    setActiveTabIndex(newTabs.length - 1);
    setFetchedResponses([]);
    const bm = loadBookmark(url);
    setSelectedResponse(bm ?? 1);
    setThreadUrl(url);
    setLocationInput(url);
    // Try loading from SQLite cache first, then fetch from network
    if (isTauriRuntime()) {
      invoke<string | null>("load_thread_cache", { threadUrl: url }).then((json) => {
        if (json) {
          try {
            const cached = JSON.parse(json) as ThreadResponseItem[];
            if (cached.length > 0) {
              setFetchedResponses(cached);
              tabCacheRef.current.set(url, { responses: cached, selectedResponse: bm ?? 1 });
              // Don't set newResponseStart from cache — first open should have no "new" marker
              const savedNo = loadScrollPos(url);
              if (savedNo > 1) scrollToResponseNo(savedNo);
            }
          } catch { /* ignore */ }
        }
        void fetchResponsesFromCurrent(url);
      }).catch(() => {
        void fetchResponsesFromCurrent(url);
      });
    } else {
      void fetchResponsesFromCurrent(url);
    }
  };

  // ロック中のタブは閉じない。× / 中クリック / Ctrl+W / ジェスチャ / 右クリックメニューは
  // すべてこの関数を通るので、ここで止めれば経路ごとの対応漏れが出ない。キャッシュ削除
  // のように閉じないと不整合になる経路だけ force で通す。
  const closeTab = (index: number, opts?: { force?: boolean }) => {
    if (index < 0 || index >= threadTabs.length) return;
    const closing = threadTabs[index];
    if (closing.locked && !opts?.force) {
      setStatus("ロック中のタブです (右クリックから解除できます)");
      return;
    }
    rememberClosedTab(closing);
    // 裏タブ (中クリック / 非アクティブタブの ×) も保存する。以前はアクティブタブしか
    // 保存しておらず、裏タブを閉じると読書位置が失われて次回先頭から表示されていた。
    saveTabReadPosition(closing.threadUrl, index === activeTabIndex);
    forgetTabState(closing.threadUrl);
    const nextTabs = threadTabs.filter((_, i) => i !== index);
    setThreadTabs(nextTabs);
    if (nextTabs.length === 0) {
      setActiveTabIndex(-1);
      setFetchedResponses([]);
      setSelectedResponse(1);
      return;
    }
    let nextIndex: number;
    if (index === activeTabIndex) {
      nextIndex = index >= nextTabs.length ? nextTabs.length - 1 : index;
    } else if (index < activeTabIndex) {
      nextIndex = activeTabIndex - 1;
    } else {
      nextIndex = activeTabIndex;
    }
    setActiveTabIndex(nextIndex);
    const tab = nextTabs[nextIndex];
    clearTabNewCount(tab.threadUrl);
    // 裏タブを閉じただけならアクティブタブは入れ替わらない。キャッシュは「そのタブを
    // 離れたときの内容」なので、ここで描き直すと本文が古くなり読書位置も飛ぶ。
    const wasActiveUrl = activeTabIndex >= 0 && activeTabIndex < threadTabs.length
      ? threadTabs[activeTabIndex].threadUrl
      : null;
    if (tab.threadUrl === wasActiveUrl) {
      setThreadUrl(tab.threadUrl);
      setLocationInput(tab.threadUrl);
      return;
    }
    const cached = tabCacheRef.current.get(tab.threadUrl);
    if (cached) {
      setFetchedResponses(cached.responses);
      setSelectedResponse(cached.selectedResponse);
      // 「ここから新着」と New! の起点もタブごとの値へ戻す。戻さないと閉じたタブの
      // 起点が残ったままになり、隣のスレの New! が消えたり (起点 null を引き継ぐ)、
      // 逆に新着が無いスレの「閉じたスレの起点」以降すべてに New! が付いていた。
      setNewResponseStart(cached.newResponseStart ?? null);
      // メモリ上に位置が無ければ永続化した読書位置へ戻す (?? 0 だと先頭のままだった)
      scrollToResponseNo(cached.scrollResponseNo ?? loadScrollPos(tab.threadUrl));
    } else {
      // タブ復元直後などキャッシュが無い場合。SQLite から描き直して読書位置も戻す
      setNewResponseStart(null);
      activateTabFromStore(tab.threadUrl);
    }
    setThreadUrl(tab.threadUrl);
    setLocationInput(tab.threadUrl);
  };

  const onTabClick = (index: number) => {
    if (index === activeTabIndex) return;
    if (activeTabIndex >= 0 && activeTabIndex < threadTabs.length) {
      const curUrl = threadTabs[activeTabIndex].threadUrl;
      saveTabReadPosition(curUrl, true);
      // 離れるタブの「ここから新着」を覚えておく (覚えないと戻ったとき消えている)
      const leaving = tabCacheRef.current.get(curUrl);
      if (leaving) leaving.newResponseStart = newResponseStart;
    }
    setActiveTabIndex(index);
    const tab = threadTabs[index];
    // タブを開いた時点でタブ側の新着の印を外す。代わりにスレ本文の「ここから新着」
    // ラインが出るので、どこから読めばいいかは分かる。
    clearTabNewCount(tab.threadUrl);
    const cached = tabCacheRef.current.get(tab.threadUrl);
    if (cached) {
      setFetchedResponses(cached.responses);
      setSelectedResponse(cached.selectedResponse);
      setNewResponseStart(cached.newResponseStart ?? null);
      // メモリ上に位置が無ければ永続化した読書位置へ戻す (?? 0 だと先頭のままだった)
      scrollToResponseNo(cached.scrollResponseNo ?? loadScrollPos(tab.threadUrl));
    } else {
      setNewResponseStart(null);
      activateTabFromStore(tab.threadUrl);
    }
    setThreadUrl(tab.threadUrl);
    setLocationInput(tab.threadUrl);
  };

  // keep(index) が true のタブだけ残して他を閉じる。「他のタブ」「右側」「左側」の共通処理
  // 閉じたタブの履歴 (Ctrl+Shift+T / タブバーの空白の中クリックで開き直す)。最大 20 件。
  // まとめて閉じる経路 (他のタブ / 右側 / 左側 / すべて) もここを通す。
  const rememberClosedTab = (tab: { threadUrl: string; title: string }) => {
    closedTabsRef.current.push({ threadUrl: tab.threadUrl, title: tab.title });
    if (closedTabsRef.current.length > 20) closedTabsRef.current.shift();
    setLastClosedTab(closedTabsRef.current[closedTabsRef.current.length - 1] ?? null);
  };
  const reopenLastClosedTab = () => {
    const last = closedTabsRef.current.pop();
    setLastClosedTab(closedTabsRef.current[closedTabsRef.current.length - 1] ?? null);
    if (last) {
      openThreadInTab(last.threadUrl, last.title);
      return;
    }
    // 何も起きないと「壊れている」のか「履歴が空」なのか区別できないので伝える
    setStatus("開き直せる閉じたタブがありません");
  };
  // タブバーの空白 (タブの無い部分) の中クリック。
  // mousedown を止めないと中ボタンの自動スクロールが始まる。
  const isOnTab = (target: EventTarget) => Boolean((target as HTMLElement).closest(".thread-tab:not(.placeholder)"));
  const onTabBarBlankMouseDown = (e: React.MouseEvent) => {
    if (e.button === 1 && !isOnTab(e.target)) e.preventDefault();
  };
  const onTabBarBlankAuxClick = (e: React.MouseEvent) => {
    if (e.button !== 1 || isOnTab(e.target)) return;
    e.preventDefault();
    reopenLastClosedTab();
  };

  const closeTabsExcept = (keep: (index: number) => boolean) => {
    // ロック中のタブは「他のタブ」「右側」「左側」「すべて」でも残す
    const keepOrLocked = (index: number) => keep(index) || threadTabs[index].locked === true;
    const keptIndices = threadTabs.map((_, i) => i).filter(keepOrLocked);
    if (keptIndices.length === threadTabs.length) return;
    if (keptIndices.length === 0) { closeAllTabs(); return; }
    // 閉じるタブの読書位置を保存してから捨てる (以前は保存せずに破棄していた)
    threadTabs.forEach((tab, i) => {
      if (keepOrLocked(i)) return;
      rememberClosedTab(tab);
      saveTabReadPosition(tab.threadUrl, i === activeTabIndex);
      forgetTabState(tab.threadUrl);
    });
    const wasActiveUrl = activeTabIndex >= 0 && activeTabIndex < threadTabs.length
      ? threadTabs[activeTabIndex].threadUrl
      : null;
    const keptTabs = keptIndices.map((i) => threadTabs[i]);
    // アクティブタブが残るならそれを維持。閉じた場合は元の位置に最も近い右隣 (無ければ末尾) へ
    let nextIndex = keptIndices.indexOf(activeTabIndex);
    if (nextIndex < 0) {
      const after = keptIndices.findIndex((i) => i > activeTabIndex);
      nextIndex = after >= 0 ? after : keptTabs.length - 1;
    }
    const kept = keptTabs[nextIndex];
    setThreadTabs(keptTabs);
    setActiveTabIndex(nextIndex);
    const cached = tabCacheRef.current.get(kept.threadUrl);
    if (cached) {
      setFetchedResponses(cached.responses);
      setSelectedResponse(cached.selectedResponse);
      // 表示中でなかったタブを残した場合は読書位置も復元する (以前は先頭のままだった)
      if (kept.threadUrl !== wasActiveUrl) {
        scrollToResponseNo(cached.scrollResponseNo ?? loadScrollPos(kept.threadUrl));
      }
    } else if (kept.threadUrl !== wasActiveUrl) {
      activateTabFromStore(kept.threadUrl);
    }
    setThreadUrl(kept.threadUrl);
    setLocationInput(kept.threadUrl);
  };
  const closeOtherTabs = (keepIndex: number) => closeTabsExcept((i) => i === keepIndex);
  const closeTabsRight = (index: number) => closeTabsExcept((i) => i <= index);
  const closeTabsLeft = (index: number) => closeTabsExcept((i) => i >= index);

  const closeAllTabs = () => {
    // ロック中のタブが 1 つでもあれば、それだけ残して他を閉じる。closeTabsExcept から
    // こちらへ戻ってくるのは「ロックが 1 つも無い」ときだけなので、往復はしない。
    if (threadTabs.some((t) => t.locked)) { closeTabsExcept(() => false); return; }
    // 全タブぶんの読書位置を保存してから捨てる (以前は保存せずに破棄していた)
    threadTabs.forEach((tab, i) => {
      rememberClosedTab(tab);
      saveTabReadPosition(tab.threadUrl, i === activeTabIndex);
    });
    tabCacheRef.current.clear();
    tabLastModifiedRef.current.clear();
    setTabNewCounts(new Map());
    setThreadTabs([]);
    setActiveTabIndex(-1);
    setFetchedResponses([]);
    setSelectedResponse(1);
  };

  const toggleTabLock = (index: number) => {
    const tab = threadTabs[index];
    if (!tab) return;
    setThreadTabs((prev) => prev.map((t, i) => (i === index ? { ...t, locked: !t.locked } : t)));
    setStatus(tab.locked ? "タブのロックを解除しました" : "タブをロックしました");
  };

  const toggleThreadSort = (key: ThreadSortKey) => {
    const nextAsc = threadSortKey === key
      ? !threadSortAsc
      : key === "id" || key === "datNumber" || key === "title" || key === "fetched";
    setThreadSortKey(key);
    setThreadSortAsc(nextAsc);
    // 「板ごとに記憶」が有効なときは、押したその場で今見ている一覧のものとして覚える。
    if (threadSortPersistEnabled) saveThreadSortPref(threadSortScope, { key, asc: nextAsc });
  };

  const moveThreadColumnDraft = (index: number, direction: -1 | 1) => {
    setThreadColOrderDraft((prev) => {
      const nextIndex = index + direction;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(nextIndex, 0, moved);
      return next;
    });
  };

  const openThreadColumnsDialog = () => {
    setThreadColOrderDraft([...threadColOrder]);
    setThreadColumnsOpen(true);
  };

  const selectBoard = (board: BoardEntry) => {
    // 自動開閉でスレ一覧が畳まれているときに「今いる板」をもう一度クリックするのは、
    // 板の切り替えではなく一覧を出し直したい操作。そこで通常の板選択を走らせると
    // スレ一覧フィルタ (お気に入り / 最近開いた / 最近書き込んだ) が解除されるので、
    // 出すだけにして取得もフィルタ解除もしない。別の板なら従来どおり切り替える。
    if (
      threadPaneAutoToggle &&
      threadPaneHidden &&
      (showFavoritesOnly || showRecentOpenedOnly || showRecentPostedOnly) &&
      lastBoardUrlRef.current === board.url
    ) {
      setThreadPaneHidden(false);
      setFocusedPane("threads");
      setTimeout(() => {
        threadListScrollRef.current?.focus({ preventScroll: true });
      }, 60);
      return;
    }
    setSelectedBoard(board.boardName);
    setShowRecentOpenedOnly(false);
    setShowRecentPostedOnly(false);
    lastBoardUrlRef.current = board.url;
    setSelectedBoardUrl(board.url);
    setLocationInput(board.url);
    setThreadUrl(board.url);
    if (threadPaneAutoToggle) setThreadPaneHidden(false);
    setFocusedPane("threads");
    void fetchThreadListFromCurrent(board.url);
    setTimeout(() => {
      threadListScrollRef.current?.focus({ preventScroll: true });
    }, 60);
  };

  const checkAuthEnv = async () => {
    try {
      const s = await invoke<AuthEnvStatus>("check_auth_env_status");
      setAuthStatus(
        `BE(email:${s.beEmailSet}, pass:${s.bePasswordSet}) UPLIFT(email:${s.upliftEmailSet}, pass:${s.upliftPasswordSet})`
      );
    } catch (error) {
      setAuthStatus(`error: ${String(error)}`);
    }
  };

  const probeAuth = async () => {
    setLoginProbe("running...");
    try {
      const result = await invoke<LoginOutcome[]>("probe_auth_logins");
      const lines = result.map(
        (r) =>
          `${r.provider}: success=${r.success} status=${r.status} location=${r.location ?? "-"} cookies=${
            r.cookieNames.join(",") || "(none)"
          }`
      );
      setLoginProbe(lines.join("\n"));
    } catch (error) {
      setLoginProbe(`error: ${String(error)}`);
    }
  };

  const probePostCookieScope = async () => {
    setPostCookieProbe("running...");
    try {
      const r = await invoke<PostCookieReport>("probe_post_cookie_scope_simulation");
      setPostCookieProbe(`${r.targetUrl} -> ${r.cookieNames.join(",") || "(none)"}`);
    } catch (error) {
      setPostCookieProbe(`error: ${String(error)}`);
    }
  };

  const probeThreadPostForm = async () => {
    setPostFormProbe("running...");
    try {
      const r = await invoke<PostFormTokens>("probe_thread_post_form", { threadUrl });
      setPostFormProbe(
        `postUrl=${r.postUrl} bbs=${r.bbs} key=${r.key} time=${r.time} oekaki=${r.oekakiThread1 ?? "-"} MESSAGE=${
          r.hasMessageTextarea
        }`
      );
    } catch (error) {
      setPostFormProbe(`error: ${String(error)}`);
    }
  };

  const doLogin = async (target?: "be" | "uplift") => {
    if (!isTauriRuntime()) return;
    const t = target ?? "all";
    setStatus(`ログイン中... (target=${t}, be=${authConfig.beEmail.length > 0}, uplift=${authConfig.upliftEmail.length > 0})`);
    try {
      // Save current config before login attempt
      await invoke("save_auth_config", { config: authConfig });
      const results = await invoke<LoginOutcome[]>("login_with_config", {
        target: t,
        beEmail: authConfig.beEmail,
        bePassword: authConfig.bePassword,
        upliftEmail: authConfig.upliftEmail,
        upliftPassword: authConfig.upliftPassword,
      });
      for (const r of results) {
        if (r.provider === "Be" && r.success) setBeLoggedIn(true);
        if (r.provider === "Be" && !r.success) setBeLoggedIn(false);
        if ((r.provider === "Uplift" || r.provider === "Donguri") && r.success) setRoninLoggedIn(true);
      }
      const details = results.map((r) => {
        if (r.success) return `${r.provider}:OK`;
        return `${r.provider}:NG(${r.note})`;
      });
      setStatus(details.length > 0 ? details.join(" | ") : "ログイン対象なし");
    } catch (error) {
      setStatus(`login error: ${String(error)}`);
    }
  };

  const doLogout = (provider: "ronin" | "be") => {
    if (provider === "ronin") {
      setRoninLoggedIn(false);
      setStatus("Ronin: ログアウト");
    } else {
      setBeLoggedIn(false);
      setStatus("BE: ログアウト");
    }
    if (isTauriRuntime()) {
      invoke("clear_login_cookies", { provider }).catch((e) => console.warn("clear_login_cookies:", e));
    }
  };

  const paneFontSize = (pane: PaneName): [number, React.Dispatch<React.SetStateAction<number>>] => {
    switch (pane) {
      case "boards": return [boardsFontSize, setBoardsFontSize];
      case "threads": return [threadsFontSize, setThreadsFontSize];
      case "responses": return [responsesFontSize, setResponsesFontSize];
    }
  };
  const paneLabel = (pane: PaneName) => pane === "boards" ? "板" : pane === "threads" ? "スレ" : "レス";

  const applyLocationToThread = () => {
    const next = locationInput.trim();
    if (!next) return;
    setThreadUrl(next);
    setStatus(`thread target updated: ${next}`);
  };

  // keepFilter: 起動時の板復元のように「板のスレ一覧は裏で読み込むが、表示中の
  // スレ一覧フィルタは維持したい」場合に立てる。
  // 取れた一覧を返す (スレ立て後に立ったスレを探すのに使う)。取れなければ null。
  const fetchThreadListFromCurrent = async (targetThreadUrl?: string, opts?: { keepFilter?: boolean }): Promise<ThreadListItem[] | null> => {
    if (!opts?.keepFilter) setShowFavoritesOnly(false);
    // 引数なしは「スレ一覧を更新」(ボタン / Ctrl+Shift+R / メニュー)。threadUrl は
    // 開いているスレの URL なので、お気に入りなどから別の板のスレを開いていると、
    // 表示中の一覧ではなくそのスレの板を取り直してしまう。一覧を取ったときの URL を優先する。
    const url = (targetThreadUrl ?? (fetchedThreadsBoardUrlRef.current || threadUrl)).trim();
    if (!url) return null;
    if (!isTauriRuntime()) {
      setThreadListProbe("web preview mode: thread fetch requires tauri runtime");
      setStatus("thread fetch unavailable in web preview");
      return null;
    }
    setThreadListProbe("running...");
    setShowCachedOnly(false);
    setShowThreadSearchOnly(false);
    setStatus(`loading threads from: ${url}`);
    setLocationInput(url);
    try {
      const rows = await invoke<ThreadListItem[]>("fetch_thread_list", {
        threadUrl: url,
        limit: null,
      });
      await loadReadStatusForBoard(url, rows);
      setFetchedThreads(rows);
      fetchedThreadsBoardUrlRef.current = url;
      markNewThreads(url, rows, true);
      if (!keepSortOnRefreshRef.current && !threadSortPersistEnabledRef.current) {
        setThreadSortKey("id");
        setThreadSortAsc(true);
      }
      setThreadSearchQuery("");
      // Keep selection on the currently open tab's thread, or clear
      suppressThreadScrollRef.current = true;
      if (activeTabIndex >= 0 && activeTabIndex < threadTabs.length) {
        const activeUrl = threadTabs[activeTabIndex].threadUrl;
        const matchIdx = rows.findIndex((r) => r.threadUrl === activeUrl);
        setSelectedThread(matchIdx >= 0 ? matchIdx + 1 : null);
      } else {
        setSelectedThread(null);
      }
      if (threadListScrollRef.current) threadListScrollRef.current.scrollTop = 0;
      setThreadListProbe(`ok rows=${rows.length}`);
      setStatus(`threads loaded: ${rows.length}`);
      return rows;
    } catch (error) {
      const msg = String(error);
      setThreadListProbe(`error: ${msg}`);
      setStatus(`thread load error: ${msg}`);
      return null;
    }
  };

  const searchNextThread = async () => {
    if (activeTabIndex < 0 || activeTabIndex >= threadTabs.length) return;
    const tab = threadTabs[activeTabIndex];
    if (!isTauriRuntime()) {
      setStatus("next thread search unavailable in web preview");
      return;
    }
    const currentUrl = tab.threadUrl;
    const currentTitle = tab.title;
    const currentKey = getThreadKeyFromThreadUrl(currentUrl);
    const boardUrl = getBoardUrlFromThreadUrl(currentUrl);
    const normalized = normalizeThreadTitleForSearch(currentTitle);
    setNextThreadSearching(true);
    setNextThreadSearched(false);
    nextThreadScrollPendingRef.current = currentUrl;
    try {
      const rows = await invoke<ThreadListItem[]>("fetch_thread_list", {
        threadUrl: boardUrl,
        limit: null,
      });
      const currentCreated = Number(currentKey) || 0;
      const candidates: { threadUrl: string; title: string; responseCount: number; threadKey: string; score: number }[] = [];
      for (const row of rows) {
        if (row.threadKey === currentKey) continue;
        const rowCreated = Number(row.threadKey) || 0;
        if (rowCreated <= currentCreated) continue;
        if (ngWordsInThreadList && ngFilters.words.some((w) => !ngEntryDisabled(w) && ngMatch(ngVal(w), row.title))) continue;
        if (ngFilters.thread_words.some((w) => !ngEntryDisabled(w) && ngMatch(ngVal(w), row.title))) continue;
        const rowNorm = normalizeThreadTitleForSearch(row.title);
        if (!rowNorm || !normalized) continue;
        let score = 0;
        if (rowNorm === normalized) score = 1000;
        else if (rowNorm.includes(normalized)) score = 700;
        else if (normalized.includes(rowNorm)) score = 600;
        else {
          const common = commonPrefixLength(rowNorm, normalized);
          const threshold = Math.max(6, Math.floor(normalized.length * 0.6));
          if (common >= threshold) score = 400 + common;
        }
        if (score > 0) {
          candidates.push({
            threadUrl: row.threadUrl,
            title: row.title,
            responseCount: row.responseCount,
            threadKey: row.threadKey,
            score,
          });
        }
      }
      candidates.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return Number(b.threadKey) - Number(a.threadKey);
      });
      setNextThreadCandidates(candidates.slice(0, 10));
      setNextThreadSearched(true);
      setStatus(`next thread search: ${candidates.length} candidates`);
    } catch (error) {
      console.warn("next thread search failed:", error);
      setNextThreadCandidates([]);
      setNextThreadSearched(true);
      setStatus(`next thread search error: ${String(error)}`);
    } finally {
      setNextThreadSearching(false);
    }
  };

  const refreshThreadListSilently = async () => {
    // fetchThreadListFromCurrent と同じく、開いているスレではなく表示中の一覧の板を更新する
    const url = (fetchedThreadsBoardUrlRef.current || threadUrl).trim();
    if (!url || !isTauriRuntime()) return;
    try {
      const rows = await invoke<ThreadListItem[]>("fetch_thread_list", {
        threadUrl: url,
        limit: null,
      });
      setFetchedThreads(rows);
      fetchedThreadsBoardUrlRef.current = url;
      void loadReadStatusForBoard(url, rows);
      markNewThreads(url, rows, false);
    } catch {
      // silent refresh — ignore errors
    }
  };

  // スレ一覧フィルタを解除して板のスレ一覧へ戻るときに、既読の ● と既読数を引き直す。
  // threadReadMap / threadLastReadCount のキーは「今表示しているリストでの index + 1」
  // なので、フィルタ側のキーのまま板一覧を出すと数字がずれる。板URLは fetchedThreads を
  // 取ったときの URL を使う (threadUrl から導くと開いているスレの板になってしまう)。
  const reloadFetchedThreadsReadStatus = () => {
    const url = fetchedThreadsBoardUrlRef.current || threadUrl.trim();
    if (url && fetchedThreads.length > 0) void loadReadStatusForBoard(url, fetchedThreads);
  };

  const fetchSavedThreadCounts = async (
    threads: Array<Pick<FavoriteThread, "threadUrl">>,
    statusLabel: string
  ) => {
    if (!isTauriRuntime()) return;
    setFavNewCountsFetched(false);
    const boardMap = new Map<string, Array<Pick<FavoriteThread, "threadUrl">>>();
    for (const ft of threads) {
      const bUrl = getBoardUrlFromThreadUrl(ft.threadUrl);
      const arr = boardMap.get(bUrl) ?? [];
      arr.push(ft);
      boardMap.set(bUrl, arr);
    }
    const counts = new Map<string, number>();
    setStatus(`${statusLabel} new-count loading...`);
    let allReadStatus: Record<string, Record<string, number>> = {};
    try {
      allReadStatus = await invoke<Record<string, Record<string, number>>>("load_read_status");
    } catch {
      console.warn(`load_read_status failed for ${statusLabel}`);
    }
    await Promise.all(
      Array.from(boardMap.entries()).map(async ([boardUrl, threads]) => {
        try {
          const rows = await invoke<ThreadListItem[]>("fetch_thread_list", {
            threadUrl: boardUrl,
            limit: null,
          });
          const normalizedRowMap = new Map<string, number>();
          for (const row of rows) {
            normalizedRowMap.set(normalizeThreadUrl(row.threadUrl), row.responseCount);
          }
          for (const ft of threads) {
            const normalizedUrl = normalizeThreadUrl(ft.threadUrl);
            const responseCount = normalizedRowMap.get(normalizedUrl);
            if (responseCount != null) {
              counts.set(ft.threadUrl, responseCount);
              counts.set(normalizedUrl, responseCount);
            }
          }
        } catch {
          console.warn(`${statusLabel} new-count fetch failed for board: ${boardUrl}`);
        }
      })
    );
    const readMap: Record<number, boolean> = {};
    const lastReadMap: Record<number, number> = {};
    threads.forEach((ft, i) => {
      const id = i + 1;
      const bUrl = getBoardUrlFromThreadUrl(ft.threadUrl);
      const boardStatus = allReadStatus[bUrl] ?? {};
      const threadKey = getThreadKeyFromThreadUrl(ft.threadUrl);
      const lastRead = boardStatus[threadKey] ?? 0;
      readMap[id] = lastRead > 0;
      lastReadMap[id] = lastRead;
    });
    setThreadReadMap(readMap);
    setThreadLastReadCount(lastReadMap);
    setThreadReadMapToken(`saved\n${statusLabel}\n${threads.map((ft) => ft.threadUrl).join("\n")}`);
    setFavNewCounts(counts);
    setFavNewCountsFetched(true);
    setStatus(`${statusLabel} new-count loaded (${counts.size}/${threads.length})`);
  };

  // 一括巡回: お気に入り・最近読んだ・最近書き込んだの3リストをまとめて重複排除し、
  // 板ごとに fetch_thread_list を1回だけ叩いて新着(未読)を判定する。
  // メイン一覧用の state (favNewCounts 等) は触らず patrolCounts のみ更新する。
  const patrolAllSavedThreads = async () => {
    if (!isTauriRuntime() || patrolLoading) return;
    // 3リストを threadUrl(正規化) で重複排除
    const union = new Map<string, string>(); // normalizedUrl -> 元のthreadUrl
    for (const t of [...favorites.threads, ...recentOpenedThreads, ...recentPostedThreads]) {
      const norm = normalizeThreadUrl(t.threadUrl);
      if (!union.has(norm)) union.set(norm, t.threadUrl);
    }
    const targets = Array.from(union.values());
    if (targets.length === 0) {
      setStatus("巡回対象スレなし");
      return;
    }
    setPatrolLoading(true);
    setStatus(`一括巡回中... (${targets.length}件)`);
    let allReadStatus: Record<string, Record<string, number>> = {};
    try {
      allReadStatus = await invoke<Record<string, Record<string, number>>>("load_read_status");
    } catch {
      console.warn("patrol: load_read_status failed");
    }
    // 板ごとにまとめる
    const boardMap = new Map<string, string[]>();
    for (const url of targets) {
      const bUrl = getBoardUrlFromThreadUrl(url);
      const arr = boardMap.get(bUrl) ?? [];
      arr.push(url);
      boardMap.set(bUrl, arr);
    }
    const next = new Map<string, { server: number | null; read: number }>();
    await Promise.all(
      Array.from(boardMap.entries()).map(async ([boardUrl, urls]) => {
        let normalizedRowMap = new Map<string, number>();
        try {
          const rows = await invoke<ThreadListItem[]>("fetch_thread_list", {
            threadUrl: boardUrl,
            limit: null,
          });
          for (const row of rows) {
            normalizedRowMap.set(normalizeThreadUrl(row.threadUrl), row.responseCount);
          }
        } catch {
          console.warn(`patrol: fetch_thread_list failed for board: ${boardUrl}`);
          normalizedRowMap = new Map(); // 板取得失敗時は全スレ server=null 扱い
        }
        const boardStatus = allReadStatus[boardUrl] ?? {};
        for (const url of urls) {
          const norm = normalizeThreadUrl(url);
          const server = normalizedRowMap.has(norm) ? (normalizedRowMap.get(norm) as number) : null;
          const read = boardStatus[getThreadKeyFromThreadUrl(url)] ?? 0;
          const entry = { server, read };
          next.set(url, entry);
          next.set(norm, entry);
        }
      })
    );
    setPatrolCounts(next);
    setPatrolFetched(true);
    setPatrolLoading(false);
    const updated = targets.filter((url) => {
      const e = next.get(url);
      return e && e.server != null && e.server - e.read > 0;
    }).length;
    setStatus(`一括巡回完了: 更新 ${updated}件 / ${targets.length}件`);
  };

  // 巡回結果から1スレの状態を返す ("new" = 未読あり, "datOchi" = 板一覧に無し, "read" = 既読, null = 未巡回)
  const patrolThreadState = (threadUrl: string): "new" | "datOchi" | "read" | null => {
    if (!patrolFetched) return null;
    const e = patrolCounts.get(threadUrl) ?? patrolCounts.get(normalizeThreadUrl(threadUrl));
    if (!e) return null;
    if (e.server == null) return "datOchi";
    return e.server - e.read > 0 ? "new" : "read";
  };

  // 巡回で更新ありと判定されたスレ数 (バッジ用)
  const patrolUpdatedCount = useMemo(() => {
    if (!patrolFetched) return 0;
    const seen = new Set<string>();
    let n = 0;
    for (const t of [...favorites.threads, ...recentOpenedThreads, ...recentPostedThreads]) {
      const norm = normalizeThreadUrl(t.threadUrl);
      if (seen.has(norm)) continue;
      seen.add(norm);
      if (patrolThreadState(t.threadUrl) === "new") n++;
    }
    return n;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patrolFetched, patrolCounts, favorites.threads, recentOpenedThreads, recentPostedThreads]);

  const fetchFavNewCounts = async () => {
    await fetchSavedThreadCounts(favorites.threads, "favorites");
  };

  // お気に入りスレ一覧を「板」のように開く (フィルタメニューの「お気に入りスレ」と同じ)。表示中なら更新だけ
  const showFavoriteThreadList = () => {
    if (!showFavoritesOnly) {
      setShowFavoritesOnly(true);
      setShowCachedOnly(false); setShowThreadSearchOnly(false); setShowRecentOpenedOnly(false); setShowRecentPostedOnly(false);
    }
    void fetchFavNewCounts();
  };

  // お気に入りスレ一覧で新着 (●) の付いたスレをまとめてタブに追加する。中身は
  // タブを切り替えたときに従来どおり読み込まれる (ここで一斉取得はしない)
  const openAllUnreadFavorites = () => {
    const openUrls = new Set(threadTabs.map((t) => t.threadUrl));
    const targets = visibleThreadItems.filter((t) =>
      t.res >= 0 && t.res - t.got > 0 && !("datOchi" in t && t.datOchi) && !openUrls.has(t.threadUrl),
    );
    if (targets.length === 0) { setStatus("新着のあるお気に入りスレはありません"); return; }
    const added: ThreadTab[] = targets.map((t) => ({ threadUrl: t.threadUrl, title: t.title }));
    setThreadTabs((prev) => [...prev, ...added]);
    if (activeTabIndex < 0) {
      // タブが 1 つも無ければ先頭を表示する (タブ切替と同じ経路で読み込む)
      const first = added[0];
      setActiveTabIndex(0);
      setFetchedResponses([]);
      setSelectedResponse(loadBookmark(first.threadUrl) ?? 1);
      setThreadUrl(first.threadUrl);
      setLocationInput(first.threadUrl);
      void fetchResponsesFromCurrent(first.threadUrl);
    }
    setStatus(`新着のあるお気に入りスレ ${added.length} 件をタブで開きました`);
  };
  // お気に入り一覧を表示していなければ表示に切り替え、レス数の取得完了後に開く
  const openAllUnreadFavoritesFromAnywhere = () => {
    if (showFavoritesOnly && favNewCountsFetched) { openAllUnreadFavorites(); return; }
    openUnreadFavsAfterFetchRef.current = true;
    showFavoriteThreadList();
  };
  useEffect(() => {
    if (!openUnreadFavsAfterFetchRef.current) return;
    if (!showFavoritesOnly) { openUnreadFavsAfterFetchRef.current = false; return; }
    if (!favNewCountsFetched) return;
    openUnreadFavsAfterFetchRef.current = false;
    openAllUnreadFavorites();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showFavoritesOnly, favNewCountsFetched]);

  // 起動時にスレ一覧フィルタを復元した場合、対象リストの読み込みが終わってから
  // 1 回だけレス数を取得する (取得しないと「レス」「新着」列が埋まらない)。
  // メニューからフィルタを有効にしたときと同じ処理を、復元時にも一度だけ通す。
  // 既読数マップ (threadReadMap / threadLastReadCount) は板一覧と共有なので、
  // 起動時の板読み込みが終わるのを待たないと後から上書きされて数字がずれる。
  // リストが空のままなら取得するものが無いので何もしない。
  const restoredFilterFetchRef = useRef<SavedThreadFilterMode | null>(restoredThreadFilter);
  useEffect(() => {
    const mode = restoredFilterFetchRef.current;
    if (!mode) return;
    if (!startupBoardFetchDone) return;
    const list = mode === "favorites"
      ? favorites.threads
      : mode === "recent-opened"
      ? recentOpenedThreads
      : recentPostedThreads;
    if (list.length === 0) return;
    restoredFilterFetchRef.current = null;
    void fetchSavedThreadCounts(list, mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startupBoardFetchDone, favorites.threads, recentOpenedThreads, recentPostedThreads]);

  // fetch_thread_responses_command の返り値。notModified が true のときは responses が
  // 空で、サーバーが 304 を返した (= 手元のキャッシュが最新) ことを意味する。
  type FetchResponsesPayload = {
    responses: ThreadResponseItem[];
    title: string | null;
    lastModified: string | null;
    notModified: boolean;
  };

  const fetchResponsesFromCurrent = async (targetThreadUrl?: string, opts?: { keepSelection?: boolean; resetScroll?: boolean; isRefresh?: boolean; skipNewJump?: boolean }) => {
    const url = (targetThreadUrl ?? threadUrl).trim();
    if (!url) return;
    if (!/\/test\/read\.cgi\/[^/]+\/[^/]+/.test(new URL(url, "https://dummy").pathname)) {
      setResponseListProbe("スレッドを選択してください");
      return;
    }
    if (!isTauriRuntime()) {
      setResponseListProbe("web preview mode: response fetch requires tauri runtime");
      return;
    }
    setResponseListProbe("running...");
    setResponsesLoading(true);
    try {
      // 手元にキャッシュがあるときだけ差分取得する。キャッシュが空の状態で 304 を貰うと
      // 表示するものが無くなるので、その場合はフル取得にする。
      const cachedBefore = tabCacheRef.current.get(url);
      const since = (cachedBefore?.responses.length ?? 0) > 0
        ? (tabLastModifiedRef.current.get(url) ?? null)
        : null;
      const result = await invoke<FetchResponsesPayload>("fetch_thread_responses_command", {
        threadUrl: url,
        limit: null,
        ifModifiedSince: since,
      });
      if (result.lastModified) tabLastModifiedRef.current.set(url, result.lastModified);
      // 取得が通った (304 も含む) なら dat落ちではない。過去ログの HTML から読めた
      // スレもここに来るので、灰色のままにはしない。
      markTabDatOchi(url, false);
      // 取得を待つ間に別のタブへ移っていたら、画面のレス一覧には触らない。差し替えると
      // 今のタブの書き込み記録が別スレのレスに当たり、書いていないレスに [自分] が付いた。
      const isActive = isActiveThreadUrl(url);
      if (result.notModified) {
        // 304 (更新なし)。本文は流れていないので、表示は手元のキャッシュのままで正しい。
        setResponseListProbe("ok (not modified)");
        if (!isActive) return;
        setStatus(`新着なし (${cachedBefore?.responses.length ?? 0})`);
        // 新着取得の操作で 0 件だったときは、残っていたマーカーを畳む (従来と同じ扱い)
        if (opts?.isRefresh) setNewResponseStart(null);
        return;
      }
      const rows = result.responses;
      const fetchedTitle = result.title ? decodeHtmlEntities(result.title) : null;
      // Update tab title if server returned a real title (e.g. from read.cgi HTML)
      if (fetchedTitle) {
        setThreadTabs((prev) => prev.map((t) => t.threadUrl === url ? { ...t, title: fetchedTitle } : t));
        refreshRecentThreadTitle(url, fetchedTitle);
      }
      const cachedEntry = tabCacheRef.current.get(url);
      const prevCount = cachedEntry ? cachedEntry.responses.length : 0;
      // If server returned empty but we have cached data, keep cache
      if (rows.length === 0 && prevCount > 0) {
        setResponseListProbe(`ok rows=0 (kept cached ${prevCount})`);
        setStatus(`レス取得: 0件 (キャッシュ ${prevCount}件を維持)`);
        return;
      }
      if (!isActive) {
        // 裏に回ったスレはキャッシュだけ更新する。戻ったときに onTabClick がここから描き、
        // 選択・読書位置・「ここから新着」も離れたときの値のまま使う。
        tabCacheRef.current.set(url, {
          ...cachedEntry,
          responses: rows,
          selectedResponse: cachedEntry?.selectedResponse ?? (rows.length > 0 ? rows[0].responseNo : 1),
          newResponseStart: prevCount > 0 && rows.length > prevCount
            ? (cachedEntry?.newResponseStart ?? prevCount + 1)
            : cachedEntry?.newResponseStart,
        });
      } else {
        if (!opts?.keepSelection) idColorMap.clear();
        setFetchedResponses(rows);
        if (opts?.keepSelection) {
          // auto-refresh: keep current selection, don't reset
          // scroll to first new response if there are new ones
          if (prevCount > 0 && rows.length > prevCount && !opts.skipNewJump && jumpToNewOnRefreshRef.current) {
            // scrollIntoView を一度呼ぶだけだと、読書位置の復元 (scrollToResponseNo) が
            // 最大 2 秒かけて再アンカーし続けるため新着位置から引き戻されていた。
            // スレ一覧から開いているスレへ戻ると、復元と新着ジャンプが必ずこの順で重なる。
            // scrollToResponseNo は進行中の再アンカーを打ち切るので、こちらが後勝ちになる。
            scrollToResponseNo(prevCount + 1);
          }
        } else if (opts?.resetScroll) {
          setSelectedResponse(rows.length > 0 ? rows[0].responseNo : 1);
          setTimeout(() => {
            if (responseScrollRef.current) responseScrollRef.current.scrollTop = 0;
          }, 50);
        } else {
          const savedNo = loadScrollPos(url);
          const bm = loadBookmark(url);
          setSelectedResponse(bm ?? (rows.length > 0 ? rows[0].responseNo : 1));
          if (savedNo > 1) {
            scrollToResponseNo(savedNo);
          }
        }
        tabCacheRef.current.set(url, { responses: rows, selectedResponse: rows.length > 0 ? rows[0].responseNo : 1 });
      }
      // persist to SQLite
      const tabTitle = fetchedTitle
        ?? threadTabs.find((t) => t.threadUrl === url)?.title
        ?? fetchedThreads.find((t) => t.threadUrl === url)?.title
        ?? "";
      invoke("save_thread_cache", { threadUrl: url, title: tabTitle, responsesJson: JSON.stringify(rows) }).catch(() => {});
      const now = new Date();
      const timeStr = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      setLastFetchTime(timeStr);
      threadFetchTimesRef.current[url] = timeStr;
      try { localStorage.setItem(THREAD_FETCH_TIMES_KEY, JSON.stringify(threadFetchTimesRef.current)); } catch { /* ignore */ }
      // 既読位置はスレ一覧に載っているかどうかに関わらず永続化する。以前は現在読み込み中の
      // 板の一覧 (fetchedThreads) に一致する行がある場合のみ保存していたため、お気に入り・
      // 最近読んだ・セッション復元・URL 直接入力から開いたスレは最後まで読んでも
      // read_status.json が更新されず、タブを閉じると未読に戻っていた。
      const normalizedUrl = normalizeThreadUrl(url);
      const boardUrl = getBoardUrlFromThreadUrl(url);
      const threadKey = getThreadKeyFromThreadUrl(url);
      if (threadKey) void persistReadStatus(boardUrl, threadKey, rows.length);

      // Update thread list read counts and response count
      // URL は表記ゆれ (末尾スラッシュ有無・5ch.net 表記) があるので正規化して突き合わせる
      const threadListIndex = fetchedThreads.findIndex(
        (ft) => ft.threadUrl === url || normalizeThreadUrl(ft.threadUrl) === normalizedUrl
      );
      if (threadListIndex >= 0 && rows.length > fetchedThreads[threadListIndex].responseCount) {
        setFetchedThreads((prev) => prev.map((ft, i) => i === threadListIndex ? { ...ft, responseCount: rows.length } : ft));
      }
      // 一覧に表示中の行の既読数を更新する。threadReadMap / threadLastReadCount のキーは
      // 「今表示しているリストでの並び順 (index + 1)」なので、保存リスト表示中は
      // fetchedThreads ではなくそのリスト側の index を使う。
      const sameThread = (u: string) => normalizeThreadUrl(u) === normalizedUrl;
      const listIndex = showThreadSearchOnly
        ? (threadSearchResult?.items ?? []).findIndex((it) => sameThread(it.threadUrl))
        : showCachedOnly
        ? cachedThreadList.findIndex((ct) => sameThread(ct.threadUrl))
        : showRecentOpenedOnly
        ? recentOpenedThreadsRef.current.findIndex((ft) => sameThread(ft.threadUrl))
        : showRecentPostedOnly
        ? recentPostedThreadsRef.current.findIndex((ft) => sameThread(ft.threadUrl))
        : showFavoritesOnly
        ? favorites.threads.findIndex((ft) => sameThread(ft.threadUrl))
        : threadListIndex;
      if (listIndex >= 0) {
        const tid = listIndex + 1;
        setThreadReadMap((prev) => ({ ...prev, [tid]: true }));
        setThreadLastReadCount((prev) => ({ ...prev, [tid]: rows.length }));
      }
      if (!isActive) {
        // 「ここから新着」とステータスは表示中のスレのもの。裏のスレの分はキャッシュに積んだ。
      } else if (prevCount > 0 && rows.length > prevCount) {
        setNewResponseStart(prevCount + 1);
        setStatus(`新着 ${rows.length - prevCount} レス (${rows.length})`);
      } else if (opts?.keepSelection && !opts?.isRefresh) {
        // 自動更新の空振りと URL 欄からの表示だけは既存のマーカーを消さない。
        // 読んでいる最中にタイマーが一度空振りしただけで、「ここから新着」と
        // New ボタンが勝手に消えていたため。
        // レスが減った (dat の取り直し) ときだけ範囲外になるので畳む。
        // 新着取得 (isRefresh: 新着取得ボタン / タブのダブルクリック / スレ一覧からの選び直し) は
        // 0 件ならマーカーを消す — 下の else へ落とす。
        setNewResponseStart((prev) => (prev !== null && prev <= rows.length ? prev : null));
        setStatus(`responses loaded: ${rows.length}`);
      } else {
        setNewResponseStart(null);
        setStatus(`responses loaded: ${rows.length}`);
      }
      setResponseListProbe(`ok rows=${rows.length}`);
    } catch (error) {
      const msg = String(error);
      // Keep existing responses on error instead of clearing
      setResponseListProbe(`error: ${msg}`);
      const isDatOchi = msg.includes("404") || msg.includes("Not Found") || msg.includes("HttpStatus");
      setStatus(isDatOchi ? `dat落ちまたは存在しないスレです` : `response load error: ${msg}`);
      // タブを灰色にするのは 404 のときだけ。一時的な通信エラーで灰色にすると、
      // 回線が不安定なときに生きているタブまで落ちたように見えてしまう。
      if (isNotFoundError(msg)) markTabDatOchi(url, true);
    } finally {
      setResponsesLoading(false);
    }
  };

  // 開いているタブを 1 本ずつ順番に更新する。並列にすると 5ch 側へ同時接続が集中するので
  // 直列で回し、間隔も空ける (人が手で順番に更新ボタンを押すのと同じ速さ)。差分取得が
  // 効くので、更新の無いスレは 304 で本文が流れず転送量は 0 になる。
  const BULK_REFRESH_INTERVAL_MS = 500;
  const refreshAllTabs = async () => {
    // 実行中にもう一度押したら中断する (ボタンがそのまま中断ボタンになる)
    if (bulkRefreshRunningRef.current) {
      bulkRefreshAbortRef.current = true;
      setStatus("全タブ更新を中断します");
      return;
    }
    if (!isTauriRuntime()) {
      setStatus("全タブ更新はアプリ上でのみ動きます");
      return;
    }
    const targets = threadTabs.map((t) => t.threadUrl);
    if (targets.length === 0) {
      setStatus("更新するタブがありません");
      return;
    }
    const activeUrl = activeTabIndex >= 0 && activeTabIndex < threadTabs.length
      ? threadTabs[activeTabIndex].threadUrl
      : null;
    bulkRefreshAbortRef.current = false;
    bulkRefreshRunningRef.current = true;
    setBulkRefreshProgress({ done: 0, total: targets.length });
    let newThreads = 0;
    let newResponses = 0;
    let skipped = 0;
    try {
      for (let i = 0; i < targets.length; i++) {
        if (bulkRefreshAbortRef.current) break;
        if (i > 0) await new Promise((r) => setTimeout(r, BULK_REFRESH_INTERVAL_MS));
        if (bulkRefreshAbortRef.current) break;
        const url = targets[i];
        // アクティブタブは画面に出ているので通常の更新経路に通す。「ここから新着」ラインと
        // New ボタンがそのまま付くので、タブ側に印は付けない。
        if (url === activeUrl) {
          const before = tabCacheRef.current.get(url)?.responses.length ?? 0;
          await fetchResponsesFromCurrent(url, { keepSelection: true, isRefresh: true });
          const after = tabCacheRef.current.get(url)?.responses.length ?? 0;
          if (after > before) {
            newThreads++;
            newResponses += after - before;
          }
          setBulkRefreshProgress({ done: i + 1, total: targets.length });
          continue;
        }
        let cached = tabCacheRef.current.get(url);
        if (!cached) {
          // タブ復元直後は裏タブのメモリキャッシュが空なので、SQLite から前回の内容を
          // 読んでおく。読まないと取得結果の全部が「新着」に見えてしまう。
          try {
            const json = await invoke<string | null>("load_thread_cache", { threadUrl: url });
            if (json) {
              const stored = JSON.parse(json) as ThreadResponseItem[];
              if (stored.length > 0) {
                cached = { responses: stored, selectedResponse: loadBookmark(url) ?? 1 };
                tabCacheRef.current.set(url, cached);
              }
            }
          } catch (e) {
            console.warn("refreshAllTabs: load_thread_cache failed", e);
          }
        }
        const prevCount = cached?.responses.length ?? 0;
        try {
          const result = await invoke<FetchResponsesPayload>("fetch_thread_responses_command", {
            threadUrl: url,
            limit: null,
            ifModifiedSince: prevCount > 0 ? (tabLastModifiedRef.current.get(url) ?? null) : null,
            // 過去ログは dat が 404 になり read.cgi の HTML 取得に落ちる。HTML は dat より
            // 何倍も重いので、一括更新では取りに行かずスキップ扱いにする。
            allowHtmlFallback: false,
          });
          if (result.lastModified) tabLastModifiedRef.current.set(url, result.lastModified);
          // 取得が通った (304 も含む) なら dat落ちではないので灰色を外す
          markTabDatOchi(url, false);
          if (result.notModified) continue;
          const rows = result.responses;
          // 空が返ったときは手元のキャッシュを残す (取得失敗と区別できないため)
          if (rows.length === 0) continue;
          const fetchedTitle = result.title ? decodeHtmlEntities(result.title) : null;
          if (fetchedTitle) {
            setThreadTabs((prev) => prev.map((t) => (t.threadUrl === url ? { ...t, title: fetchedTitle } : t)));
            refreshRecentThreadTitle(url, fetchedTitle);
          }
          const added = prevCount > 0 ? Math.max(0, rows.length - prevCount) : 0;
          if (cached) {
            cached.responses = rows;
            // すでに未読の起点があるならそれを残す (前回の新着を読む前にまた更新した場合)
            if (added > 0 && cached.newResponseStart == null) cached.newResponseStart = prevCount + 1;
          } else {
            tabCacheRef.current.set(url, {
              responses: rows,
              selectedResponse: loadBookmark(url) ?? 1,
              newResponseStart: added > 0 ? prevCount + 1 : null,
            });
          }
          // タブ復元後に古い内容が出ないよう SQLite 側も更新しておく
          const tabTitle = fetchedTitle ?? threadTabs.find((t) => t.threadUrl === url)?.title ?? "";
          invoke("save_thread_cache", { threadUrl: url, title: tabTitle, responsesJson: JSON.stringify(rows) })
            .catch((e) => console.warn("save_thread_cache failed", e));
          if (added > 0) {
            newThreads++;
            newResponses += added;
            setTabNewCounts((prev) => {
              const next = new Map(prev);
              next.set(url, (next.get(url) ?? 0) + added);
              return next;
            });
          }
        } catch (e) {
          // dat 落ち・過去ログ・一時的なエラーはスキップして次のタブへ進む
          skipped++;
          console.warn(`refreshAllTabs: skipped ${url}`, e);
          // 404 だけはタブを灰色にする。ここは allowHtmlFallback: false で呼んで
          // いるので、過去ログ (read.cgi では読める) も 404 になる — そのタブを
          // 開けば取得が通って灰色は外れる。
          if (isNotFoundError(String(e))) markTabDatOchi(url, true);
        } finally {
          // 304 や空応答で continue したときも進行表示は進める
          setBulkRefreshProgress({ done: i + 1, total: targets.length });
        }
      }
    } finally {
      const aborted = bulkRefreshAbortRef.current;
      bulkRefreshAbortRef.current = false;
      bulkRefreshRunningRef.current = false;
      setBulkRefreshProgress(null);
      const skippedText = skipped > 0 ? ` / 取得できず ${skipped}件` : "";
      setStatus(
        newThreads > 0
          ? `${aborted ? "全タブ更新を中断: " : "全タブ更新完了: "}新着 ${newThreads}スレ ${newResponses}レス${skippedText}`
          : `${aborted ? "全タブ更新を中断: " : "全タブ更新完了: "}新着なし${skippedText}`,
      );
    }
  };

  const probePostConfirmEmpty = async () => {
    setPostConfirmProbe("running...");
    try {
      const r = await invoke<PostConfirmResult>("probe_post_confirm_empty", { threadUrl });
      setPostConfirmProbe(
        `status=${r.status} type=${r.contentType ?? "-"} confirm=${r.containsConfirm} error=${r.containsError} preview=${r.bodyPreview}`
      );
    } catch (error) {
      setPostConfirmProbe(`error: ${String(error)}`);
    }
  };

  const probePostConfirmFromCompose = async () => {
    setPostConfirmProbe("running...");
    try {
      const r = await invoke<PostConfirmResult>("probe_post_confirm", {
        threadUrl,
        from: composeName || null,
        mail: composeMailValue || null,
        message: composeBody || null,
      });
      setPostConfirmProbe(
        `status=${r.status} type=${r.contentType ?? "-"} confirm=${r.containsConfirm} error=${r.containsError} preview=${r.bodyPreview}`
      );
    } catch (error) {
      setPostConfirmProbe(`error: ${String(error)}`);
    }
  };

  const probePostFinalizePreview = async () => {
    setPostFinalizePreviewProbe("running...");
    try {
      const r = await invoke<PostFinalizePreview>("probe_post_finalize_preview", { threadUrl });
      setPostFinalizePreviewProbe(`action=${r.actionUrl} fields=${r.fieldCount} names=${r.fieldNames.join(",")}`);
    } catch (error) {
      setPostFinalizePreviewProbe(`error: ${String(error)}`);
    }
  };

  const probePostFinalizePreviewFromCompose = async () => {
    setPostFinalizePreviewProbe("running...");
    try {
      const r = await invoke<PostFinalizePreview>("probe_post_finalize_preview_from_input", {
        threadUrl,
        from: composeName || null,
        mail: composeMailValue || null,
        message: composeBody || null,
      });
      setPostFinalizePreviewProbe(`action=${r.actionUrl} fields=${r.fieldCount} names=${r.fieldNames.join(",")}`);
    } catch (error) {
      setPostFinalizePreviewProbe(`error: ${String(error)}`);
    }
  };

  const probePostFinalizeSubmitEmpty = async () => {
    setPostFinalizeSubmitProbe("running...");
    try {
      const r = await invoke<PostSubmitResult>("probe_post_finalize_submit_empty", {
        threadUrl,
        allowRealSubmit,
      });
      setPostFinalizeSubmitProbe(
        `status=${r.status} type=${r.contentType ?? "-"} error=${r.containsError} preview=${r.bodyPreview}`
      );
    } catch (error) {
      setPostFinalizeSubmitProbe(`error: ${String(error)}`);
    }
  };

  const probePostFinalizeSubmitFromCompose = async () => {
    setPostFinalizeSubmitProbe("running...");
    setComposeResult(null);
    try {
      const r = await invoke<PostSubmitResult>("probe_post_finalize_submit_from_input", {
        threadUrl,
        from: composeName || null,
        mail: composeMailValue || null,
        message: composeBody || null,
        allowRealSubmit,
      });
      setPostFinalizeSubmitProbe(
        `status=${r.status} type=${r.contentType ?? "-"} error=${r.containsError} preview=${r.bodyPreview}`
      );
      const ok = !r.containsError;
      const msg = ok ? `Post submitted (status ${r.status})` : `Post failed: ${r.bodyPreview}`;
      setComposeResult({ ok, message: msg });
      setPostHistory((prev) => [{ time: new Date().toLocaleTimeString(), threadUrl, body: composeBody.slice(0, 100), ok }, ...prev].slice(0, 50));
      if (ok) {
        const postedTitle = threadTabs.find((t) => t.threadUrl === threadUrl.trim())?.title ?? threadUrl.trim();
        pushRecentPostedThread(threadUrl.trim(), postedTitle);
        const prevCount = tabCacheRef.current.get(threadUrl.trim())?.responses.length ?? 0;
        pendingMyPostRef.current = { threadUrl: threadUrl.trim(), title: postedTitle, body: composeBody, prevCount };
        void fetchResponsesFromCurrent();
      }
    } catch (error) {
      setPostFinalizeSubmitProbe(`error: ${String(error)}`);
      setComposeResult({ ok: false, message: `Error: ${String(error)}` });
      setPostHistory((prev) => [{ time: new Date().toLocaleTimeString(), threadUrl, body: composeBody.slice(0, 100), ok: false }, ...prev].slice(0, 50));
    }
  };

  const handleUploadFiles = async (files: FileList) => {
    if (!isTauriRuntime()) return;
    const fileArray = Array.from(files).slice(0, 4);
    if (fileArray.length === 0) return;
    setUploadResults([]);
    setUploadingFiles(fileArray.map((f) => f.name));
    const results: { fileName: string; sourceUrl?: string; thumbnail?: string; error?: string }[] = [];
    const newHistoryEntries: typeof uploadHistory = [];
    for (const file of fileArray) {
      try {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = "";
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        const fileData = btoa(binary);
        const r = await invoke<{ success: boolean; sourceUrl: string; thumbnail: string; pageUrl: string }>("upload_image", { fileData, fileName: file.name });
        results.push({ fileName: file.name, sourceUrl: r.sourceUrl, thumbnail: r.thumbnail });
        newHistoryEntries.push({
          sourceUrl: r.sourceUrl,
          thumbnail: r.thumbnail,
          pageUrl: r.pageUrl,
          fileName: file.name,
          uploadedAt: new Date().toISOString(),
        });
      } catch (e) {
        results.push({ fileName: file.name, error: String(e) });
      }
    }
    setUploadResults(results);
    setUploadingFiles([]);
    if (newHistoryEntries.length > 0) {
      const updated = [...newHistoryEntries, ...uploadHistory].slice(0, 20);
      setUploadHistory(updated);
      invoke("save_upload_history", { history: { entries: updated } }).catch((e) => console.warn("save upload history:", e));
    }
  };

  const insertUploadUrl = (url: string) => {
    setComposeBody((prev) => prev ? prev + "\n" + url : url);
  };

  const deleteHistoryEntry = (index: number) => {
    const updated = uploadHistory.filter((_, i) => i !== index);
    setUploadHistory(updated);
    if (isTauriRuntime()) {
      invoke("save_upload_history", { history: { entries: updated } }).catch((e) => console.warn("save upload history:", e));
    }
  };

  const downloadImagesFromUrls = async (urls: string[]) => {
    if (!isTauriRuntime() || urls.length === 0) return;
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({ directory: true, title: "画像の保存先を選択" });
      if (!selected) return;
      const destDir = typeof selected === "string" ? selected : (selected as string[])[0];
      if (!destDir) return;
      setStatus(`${urls.length}枚の画像をダウンロード中…`);
      const result = await invoke<{ successCount: number; failCount: number }>("download_images", { urls, destDir });
      if (result.failCount > 0) {
        setStatus(`${result.successCount}枚ダウンロード完了（${result.failCount}枚失敗）`);
      } else {
        setStatus(`${result.successCount}枚ダウンロード完了`);
      }
    } catch (e) {
      console.warn("download_images error:", e);
      setStatus(`画像ダウンロードエラー: ${e}`);
    }
  };

  const downloadAllThreadImages = () => {
    const urls = fetchedResponses.flatMap((r) => extractImageUrls(r.body || ""));
    if (urls.length === 0) {
      setStatus("このスレッドに画像はありません");
      return;
    }
    void downloadImagesFromUrls(urls);
  };

  const downloadResponseImages = (responseId: number) => {
    const resp = fetchedResponses.find((r) => r.responseNo === responseId);
    if (!resp) return;
    const urls = extractImageUrls(resp.body || "");
    if (urls.length === 0) {
      setStatus("このレスに画像はありません");
      return;
    }
    void downloadImagesFromUrls(urls);
  };

  const probePostFlowTraceFromCompose = async () => {
    if (composeSubmitting) return;
    // Always post to the active tab's thread URL
    const activeTab = threadTabs[activeTabIndex];
    const postTargetUrl = activeTab?.threadUrl?.trim();
    if (!postTargetUrl || !/\/test\/read\.cgi\//.test(postTargetUrl)) {
      setComposeResult({ ok: false, message: "投稿先のスレッドが選択されていません" });
      return;
    }
    setComposeSubmitting(true);
    setPostFlowTraceProbe("running...");
    setComposeResult(null);
    // 結果が返るまで画面下でロケットが待機する (成功で打ち上げ / 失敗で墜落)
    if (typingComboEnabled) showSendPad();
    try {
      const r = await invoke<PostFlowTrace>("probe_post_flow_trace", {
        threadUrl: postTargetUrl,
        from: composeName || null,
        mail: composeMailValue || null,
        message: composeBody || null,
        allowRealSubmit: true,
        includeBe: beLoggedIn,
        includeUplift: roninLoggedIn,
      });
      setPostFlowTraceProbe(
        [
          `blocked=${r.blocked}`,
          `token=${r.tokenSummary ?? "-"}`,
          `confirm=${r.confirmSummary ?? "-"}`,
          `finalize=${r.finalizeSummary ?? "-"}`,
          `submit=${r.submitSummary ?? "-"}`,
        ].join("\n")
      );
      if (r.blocked) {
        finishSendPad(false);
        setComposeResult({ ok: false, message: "Flow blocked" });
      } else if (r.submitSummary?.includes("error=true") || r.submitSummary?.includes("err_detected=true")) {
        finishSendPad(false);
        // 掲示板が理由を返しているならそれをそのまま見せる。内部の trace を並べるより
        // 「あと6秒お待ちください」「クッキーを作成しました」の方が次の行動が分かる。
        // (trace は従来どおり設定の probe 表示に残している)
        setComposeResult({
          ok: false,
          message: r.serverMessage
            ? `書き込めませんでした: ${r.serverMessage}`
            : `Post failed: ${r.submitSummary}\nconfirm: ${r.confirmSummary ?? "-"}\nretry: ${r.finalizeSummary ?? "-"}`,
          authUrl: r.authUrl ?? undefined,
        });
        setPostHistory((prev) => [{ time: new Date().toLocaleTimeString(), threadUrl: postTargetUrl, body: composeBody.slice(0, 100), ok: false }, ...prev].slice(0, 50));
      } else if (r.submitSummary) {
        // 送信の内訳 (status=200 error=false ...) は利用者に要らない。内訳は上の
        // postFlowTraceProbe に残っている。
        setComposeResult({ ok: true, message: "書き込みました", transient: true });
        finishSendPad(true);
        if (typingComboEnabled) {
          emitComboBanner("SHIPPED!!", "shipped");
          emitComboSlot(window.innerWidth / 2, window.innerHeight - 40);
        }
        setPostHistory((prev) => [{ time: new Date().toLocaleTimeString(), threadUrl: postTargetUrl, body: composeBody.slice(0, 100), ok: true }, ...prev].slice(0, 50));
        const postedTitle = threadTabs.find((t) => t.threadUrl === postTargetUrl)?.title ?? postTargetUrl;
        pushRecentPostedThread(postTargetUrl, postedTitle);
        const postedBody = composeBody;
        void appendKakikomiLog({
          kind: "post",
          threadUrl: postTargetUrl,
          threadTitle: postedTitle,
          name: composeName,
          mail: composeMailValue,
          body: postedBody,
        });
        setComposeBody("");
        if (!composeForgetName) rememberBoardName(getBoardUrlFromThreadUrl(postTargetUrl), composeName);
        if (!composeForgetName && composeName.trim()) {
          setNameHistory((prev) => {
            const next = [composeName.trim(), ...prev.filter((n) => n !== composeName.trim())].slice(0, 20);
            saveUiJson(NAME_HISTORY_KEY, JSON.stringify(next));
            return next;
          });
        }
        // 「書き込み後も閉じない」なら開いたままにする。本文は上でクリア済みなので、
        // 続けて書くときに開き直さずに済む (固定表示で使っているときの要望)。
        if (!composeKeepOpenAfterPost) setComposeOpen(false);
        setUploadPanelOpen(false);
        setUploadResults([]);
        const prevCount = tabCacheRef.current.get(postTargetUrl)?.responses.length ?? 0;
        pendingMyPostRef.current = { threadUrl: postTargetUrl, title: postedTitle, body: postedBody, prevCount };
        // Re-fetch responses via standard path to update thread list counts, cache, and timestamps
        await fetchResponsesFromCurrent(postTargetUrl);
        // Scroll to bottom to show the new post
        setTimeout(() => {
          const items = tabCacheRef.current.get(postTargetUrl)?.responses;
          if (items && items.length > 0) {
            setSelectedResponse(items[items.length - 1].responseNo);
          }
          if (responseScrollRef.current) {
            responseScrollRef.current.scrollTop = responseScrollRef.current.scrollHeight;
          }
        }, 100);
      } else {
        // 送信の結果が読めなかったときも待機したままにはしない
        finishSendPad(false);
      }
    } catch (error) {
      finishSendPad(false);
      setPostFlowTraceProbe(`error: ${String(error)}`);
      setComposeResult({ ok: false, message: `Error: ${String(error)}` });
      setPostHistory((prev) => [{ time: new Date().toLocaleTimeString(), threadUrl: postTargetUrl, body: composeBody.slice(0, 100), ok: false }, ...prev].slice(0, 50));
    } finally {
      setComposeSubmitting(false);
    }
  };

  const getBoardUrlFromThreadUrl = (url: string): string => {
    try {
      const u = new URL(normalizeThreadUrl(url));
      const parsed = parseThreadPath(u.toString());
      if (parsed) {
        return `${u.origin}${parsed.mountPath}${parsed.board}/`;
      }
      const parts = u.pathname.split("/").filter(Boolean);
      return `${u.origin}/${parts[0] || ""}/`;
    } catch {
      return url;
    }
  };
  // 板ごとの名前欄。未登録の板は null。空文字は「名前なしで登録済み」を意味する
  const getBoardName = (boardUrl: string): string | null => {
    if (!boardUrl) return null;
    const saved = boardNamesRef.current[boardUrl];
    return typeof saved === "string" ? saved : null;
  };
  const rememberBoardName = (boardUrl: string, name: string) => {
    if (!boardUrl) return;
    const trimmed = name.trim();
    if (boardNamesRef.current[boardUrl] === trimmed) return;
    const next = { ...boardNamesRef.current, [boardUrl]: trimmed };
    boardNamesRef.current = next;
    saveUiJson(BOARD_NAMES_KEY, JSON.stringify(next));
  };
  // 設定をインストール直後の状態へ戻す。表示・操作の設定は WebView の localStorage が
  // 実体で、data フォルダを消しても残る (「消したのにツールバーが非表示のまま」という
  // 報告があった)。確実に戻せる経路をここに用意する。お気に入り・NG・既読・保存ログ・
  // ログイン情報・板一覧キャッシュには触らない。
  const resetAllSettings = async () => {
    // 消してからリロードするまでの間に保留中の書き込みが走ると設定が書き戻る。
    suspendUiJsonWrites();
    layoutPrefsResetRef.current = true;
    try {
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.startsWith("desktop.")) keys.push(key);
      }
      for (const key of keys) localStorage.removeItem(key);
    } catch (e) {
      console.warn("failed to clear the ui settings", e);
    }
    if (isTauriRuntime()) {
      // 設定の実体だけ消す。お気に入りなどの data/*.json は残す。
      for (const name of [UI_JSON_SETTINGS_FILE, "layout_prefs"]) {
        try {
          await invoke("delete_ui_json", { name });
        } catch (e) {
          console.warn(`delete_ui_json ${name} failed`, e);
        }
      }
    }
    window.location.reload();
  };

  // 記憶した名前 (板ごとの名前・入力履歴・前回の名前) をまとめて消す
  const clearRememberedNames = () => {
    boardNamesRef.current = {};
    composeNameEditedRef.current = false;
    newThreadNameEditedRef.current = false;
    setNameHistory([]);
    setComposeName("");
    setNewThreadName("");
    try {
      removeUiJson(BOARD_NAMES_KEY);
      removeUiJson(NAME_HISTORY_KEY);
    } catch (e) {
      console.warn("failed to clear remembered names", e);
    }
  };
  const normalizeThreadTitle = (title: string, url: string): string => {
    const raw = decodeHtmlEntities((title || "").trim());
    if (raw) return raw;
    try {
      const parts = new URL(url).pathname.split("/").filter(Boolean);
      return parts[parts.length - 1] || url;
    } catch {
      return url;
    }
  };
  const pushRecentOpenedThread = (url: string, title: string) => {
    const normalizedUrl = normalizeThreadUrl(url);
    const entry: RecentThread = {
      threadUrl: normalizedUrl,
      title: normalizeThreadTitle(title, normalizedUrl),
      boardUrl: getBoardUrlFromThreadUrl(normalizedUrl),
      updatedAt: Date.now(),
    };
    // 開いたスレは先頭へ移る (MRU)。ただし最近読んだスレを一覧に表示している間は、
    // 押した行が飛ばないよう位置を変えない (並べ直しは次に開いたとき / 更新したとき)。
    // 既読マップ・選択行のキーは「今表示しているリストでの index + 1」なので、
    // 表示中に行が増えたときは削除系と同じく引き直す。
    const prev = recentOpenedThreads;
    const next = showRecentOpenedOnly ? touchRecentThreadInPlace(prev, entry) : upsertRecentThread(prev, entry);
    // ref は effect を待たずここで進める。開いた直後の取得がこの tick のうちに
    // 返ってくると、effect より先に「今のリストでの位置」を引くため。
    recentOpenedThreadsRef.current = next;
    setRecentOpenedThreads(next);
    saveUiJson(RECENT_OPENED_THREADS_KEY, JSON.stringify(next));
    if (showRecentOpenedOnly) remapSavedThreadCounts(prev, next);
  };
  const pushRecentPostedThread = (url: string, title: string) => {
    const normalizedUrl = normalizeThreadUrl(url);
    const entry: RecentThread = {
      threadUrl: normalizedUrl,
      title: normalizeThreadTitle(title, normalizedUrl),
      boardUrl: getBoardUrlFromThreadUrl(normalizedUrl),
      updatedAt: Date.now(),
    };
    // 最近開いたスレと同じ。表示中は位置を変えず、行が増えたら引き直す。
    const prev = recentPostedThreads;
    const next = showRecentPostedOnly ? touchRecentThreadInPlace(prev, entry) : upsertRecentThread(prev, entry);
    recentPostedThreadsRef.current = next;
    setRecentPostedThreads(next);
    saveUiJson(RECENT_POSTED_THREADS_KEY, JSON.stringify(next));
    if (showRecentPostedOnly) remapSavedThreadCounts(prev, next);
  };
  // スレを取得してタイトルが分かったら、最近読んだ / 書き込んだ の表示名も直す。
  // スレ内のリンクや過去ログから開くと、開いた時点ではタイトルが無く URL 末尾の
  // スレ番号で記録されるため。並び順と日時は変えない。
  const refreshRecentThreadTitle = (url: string, title: string) => {
    const normalizedUrl = normalizeThreadUrl(url);
    const nextTitle = normalizeThreadTitle(title, normalizedUrl);
    const apply = (key: string) => (prev: RecentThread[]) => {
      if (!prev.some((t) => t.threadUrl === normalizedUrl && t.title !== nextTitle)) return prev;
      const next = prev.map((t) => (t.threadUrl === normalizedUrl ? { ...t, title: nextTitle } : t));
      saveUiJson(key, JSON.stringify(next));
      return next;
    };
    setRecentOpenedThreads(apply(RECENT_OPENED_THREADS_KEY));
    setRecentPostedThreads(apply(RECENT_POSTED_THREADS_KEY));
  };
  // 保存リスト (お気に入り / 最近読んだ / 最近書き込んだ) の並びが変わったときに、
  // 位置インデックスで持っている既読マップ・既読数・選択行を新しい位置へ引き直す。
  // setState は関数形で渡す — 同じ tick で先にキューされた更新 (スレ一覧の行をクリック
  // したときの「既読にする」) を描画時クロージャの古い値で踏み潰さないため。
  const remapSavedThreadCounts = (prev: Array<{ threadUrl: string }>, next: Array<{ threadUrl: string }>) => {
    const newIndexByUrl = new Map<string, number>();
    next.forEach((t, i) => newIndexByUrl.set(t.threadUrl, i));
    const remap = <T,>(cur: Record<number, T>): Record<number, T> => {
      const out: Record<number, T> = {};
      prev.forEach((t, oldIdx) => {
        const newIdx = newIndexByUrl.get(t.threadUrl);
        if (newIdx == null) return;
        const v = cur[oldIdx + 1];
        if (v != null) out[newIdx + 1] = v;
      });
      return out;
    };
    setThreadReadMap(remap);
    setThreadLastReadCount(remap);
    // 選択行も位置インデックス。引き直さないと別のスレが選択扱いになり、
    // selectedThread の effect の scrollIntoView が見当違いの行へ飛ばす。
    setSelectedThread((cur) => {
      if (cur == null) return cur;
      const url = prev[cur - 1]?.threadUrl;
      if (url == null) return null;
      const newIdx = newIndexByUrl.get(url);
      return newIdx == null ? null : newIdx + 1;
    });
  };
  const removeRecentOpenedThread = (url: string) => {
    const target = normalizeThreadUrl(url);
    const prev = recentOpenedThreads;
    const next = prev.filter((t) => t.threadUrl !== target);
    setRecentOpenedThreads(next);
    saveUiJson(RECENT_OPENED_THREADS_KEY, JSON.stringify(next));
    if (showRecentOpenedOnly) remapSavedThreadCounts(prev, next);
  };
  const removeRecentPostedThread = (url: string) => {
    const target = normalizeThreadUrl(url);
    const prev = recentPostedThreads;
    const next = prev.filter((t) => t.threadUrl !== target);
    setRecentPostedThreads(next);
    saveUiJson(RECENT_POSTED_THREADS_KEY, JSON.stringify(next));
    if (showRecentPostedOnly) remapSavedThreadCounts(prev, next);
  };
  // 見出しからの一括削除。渡した行だけ落とすので、全件でも絞り込み結果でも同じ。
  const removeRecentOpenedThreads = (targets: RecentThread[]) => {
    if (targets.length === 0) return;
    const drop = new Set(targets.map((t) => t.threadUrl));
    const prev = recentOpenedThreads;
    const next = prev.filter((t) => !drop.has(t.threadUrl));
    setRecentOpenedThreads(next);
    saveUiJson(RECENT_OPENED_THREADS_KEY, JSON.stringify(next));
    if (showRecentOpenedOnly) remapSavedThreadCounts(prev, next);
  };
  const removeRecentPostedThreads = (targets: RecentThread[]) => {
    if (targets.length === 0) return;
    const drop = new Set(targets.map((t) => t.threadUrl));
    const prev = recentPostedThreads;
    const next = prev.filter((t) => !drop.has(t.threadUrl));
    setRecentPostedThreads(next);
    saveUiJson(RECENT_POSTED_THREADS_KEY, JSON.stringify(next));
    if (showRecentPostedOnly) remapSavedThreadCounts(prev, next);
  };
  // 一覧に表示している間は止めていた並びを、新しい順に揃える (一覧を開いたとき / 更新したとき)。
  // 表示中なら位置キーの既読マップ・選択行も引き直す。揃えた後の配列を返すので、
  // 呼び出し側はそれで既読数・レス数を取り直す。
  const resortRecentOpenedThreads = (): RecentThread[] => {
    const prev = recentOpenedThreadsRef.current;
    const next = sortRecentThreads(prev);
    if (sameThreadOrder(prev, next)) return prev;
    recentOpenedThreadsRef.current = next;
    setRecentOpenedThreads(next);
    saveUiJson(RECENT_OPENED_THREADS_KEY, JSON.stringify(next));
    if (showRecentOpenedOnly) remapSavedThreadCounts(prev, next);
    return next;
  };
  const resortRecentPostedThreads = (): RecentThread[] => {
    const prev = recentPostedThreadsRef.current;
    const next = sortRecentThreads(prev);
    if (sameThreadOrder(prev, next)) return prev;
    recentPostedThreadsRef.current = next;
    setRecentPostedThreads(next);
    saveUiJson(RECENT_POSTED_THREADS_KEY, JSON.stringify(next));
    if (showRecentPostedOnly) remapSavedThreadCounts(prev, next);
    return next;
  };

  const appendKakikomiLog = async (entry: {
    kind: "post" | "new_thread";
    threadUrl: string;
    threadTitle: string;
    name: string;
    mail: string;
    body: string;
  }) => {
    if (!postLogEnabledRef.current) return;
    if (!isTauriRuntime()) return;
    try {
      await invoke("append_kakikomi_log", { entry });
    } catch (e) {
      console.warn("failed to append kakikomi log", e);
    }
  };

  const openKakikomiLog = async () => {
    if (!isTauriRuntime()) return;
    try {
      await invoke("open_kakikomi_log");
    } catch (e) {
      console.warn("failed to open kakikomi log", e);
      setStatus(`書き込みログを開けません: ${String(e)}`);
    }
  };

  const submitNewThread = async () => {
    if (!newThreadSubject.trim() || !newThreadBody.trim()) {
      setNewThreadResult({ ok: false, message: "スレタイと本文は必須です" });
      return;
    }
    setNewThreadSubmitting(true);
    setNewThreadResult(null);
    if (typingComboEnabled) showSendPad();
    const boardUrl = getBoardUrlFromThreadUrl(threadUrl);
    const submittedAtSec = Math.floor(Date.now() / 1000);
    try {
      const r = await invoke<{ status: number; containsError: boolean; bodyPreview: string; threadUrl: string | null }>("create_thread_command", {
        boardUrl,
        subject: newThreadSubject,
        from: newThreadName || null,
        mail: newThreadMail || null,
        message: newThreadBody,
      });
      if (r.containsError) {
        finishSendPad(false);
        setNewThreadResult({ ok: false, message: `エラー: ${r.bodyPreview}` });
      } else {
        setNewThreadResult({ ok: true, message: `スレ立て成功 (status=${r.status})` });
        finishSendPad(true);
        if (typingComboEnabled) {
          emitComboBanner("SHIPPED!!", "shipped");
          emitComboSlot(window.innerWidth / 2, window.innerHeight - 40);
        }
        void appendKakikomiLog({
          kind: "new_thread",
          threadUrl: r.threadUrl ?? boardUrl,
          threadTitle: newThreadSubject,
          name: newThreadName,
          mail: newThreadMail,
          body: newThreadBody,
        });
        if (!composeForgetName) rememberBoardName(boardUrl, newThreadName);
        if (!composeForgetName && newThreadName.trim()) {
          setNameHistory((prev) => {
            const next = [newThreadName.trim(), ...prev.filter((n) => n !== newThreadName.trim())].slice(0, 20);
            saveUiJson(NAME_HISTORY_KEY, JSON.stringify(next));
            return next;
          });
        }
        const newUrl = r.threadUrl;
        const sentSubject = newThreadSubject;
        setNewThreadSubject("");
        setNewThreadBody("");
        setTimeout(() => {
          setShowNewThreadDialog(false);
          setNewThreadResult(null);
          if (newUrl) {
            openThreadInTab(newUrl, sentSubject);
            void fetchThreadListFromCurrent(boardUrl);
            return;
          }
          // 成功画面にスレへのリンクが無い (板へ戻るリンクだけの) ときは、読み直した
          // 一覧から同じスレタイのスレを探して開く。
          void (async () => {
            let found = findCreatedThread((await fetchThreadListFromCurrent(boardUrl)) ?? [], sentSubject, submittedAtSec);
            if (!found) {
              await new Promise((resolve) => window.setTimeout(resolve, NEW_THREAD_RETRY_MS));
              found = findCreatedThread((await fetchThreadListFromCurrent(boardUrl)) ?? [], sentSubject, submittedAtSec);
            }
            if (found) {
              openThreadInTab(found.threadUrl, found.title);
            } else {
              setStatus("スレは立ちましたが、自動で開けませんでした。スレ一覧から開いてください");
            }
          })();
        }, 1500);
      }
    } catch (error) {
      finishSendPad(false);
      setNewThreadResult({ ok: false, message: `Error: ${String(error)}` });
    } finally {
      setNewThreadSubmitting(false);
    }
  };

  const checkForUpdates = async (opts?: { autoOpenIfNew?: boolean }) => {
    setUpdateProbe("running...");
    setUpdateResult(null);
    try {
      const r = await invoke<UpdateCheckResult>("check_for_updates", {
        metadataUrl: metadataUrl.trim() || null,
        currentVersion: currentVersion.trim() || null,
      });
      setUpdateResult(r);
      setUpdateProbe(
        `current=${r.currentVersion} latest=${r.latestVersion} hasUpdate=${r.hasUpdate} platform=${r.currentPlatformKey} asset=${r.currentPlatformAsset?.filename ?? "(none)"}`
      );
      if (r.hasUpdate) {
        setStatus(`新しいバージョンがあります: v${r.latestVersion}`);
        if (opts?.autoOpenIfNew) {
          let dismissed: string | null = null;
          try {
            dismissed = localStorage.getItem(DISMISSED_UPDATE_VERSION_KEY);
          } catch (e) {
            console.warn("desktop.dismissedUpdateVersion.v1 read failed", e);
          }
          if (dismissed !== r.latestVersion) setAboutOpen(true);
        }
      } else {
        setStatus(`最新版です (v${r.currentVersion})`);
      }
    } catch (error) {
      setUpdateProbe(`error: ${String(error)}`);
      setStatus(`更新確認に失敗しました: ${String(error)}`);
    }
  };

  useEffect(() => {
    if (autoUpdateCheckedRef.current) return;
    if (!isTauriRuntime()) return;
    autoUpdateCheckedRef.current = true;
    void checkForUpdates({ autoOpenIfNew: true });
  }, []);

  const openDownloadPage = async () => {
    if (!updateResult?.downloadPageUrl) return;
    await invoke("open_external_url", { url: updateResult.downloadPageUrl });
  };

  // 同梱のアップデータの起動 (Mac は Terminal、Windows は新しいコンソールで開く)。
  // 確認・取得・Ember の終了・差し替え・再起動はすべてアップデータ側が行うので、
  // こちらは起動して投げるだけ。
  const launchBundledUpdater = async () => {
    if (!isTauriRuntime()) return;
    try {
      await invoke<string>("launch_bundled_updater");
      setStatus(`アップデータを起動しました。${isMacPlatform ? "Terminal " : "開いた画面"}の表示に従ってください`);
      setAboutOpen(false);
    } catch (error) {
      console.warn("launch_bundled_updater failed", error);
      setStatus(`アップデータを起動できませんでした: ${String(error)}`);
    }
  };

  const closeAboutDialog = () => {
    if (updateResult?.hasUpdate && updateResult.latestVersion) {
      try {
        localStorage.setItem(DISMISSED_UPDATE_VERSION_KEY, updateResult.latestVersion);
      } catch (e) {
        console.warn("desktop.dismissedUpdateVersion.v1 save failed", e);
      }
    }
    setAboutOpen(false);
  };

  const beState = beLoggedIn ? "ON" : "OFF";
  const roninState = roninLoggedIn ? "ON" : "OFF";
  const runtimeState = isTauriRuntime() ? "TAURI" : "WEB";
  const updateState = updateResult
    ? updateResult.hasUpdate
      ? `UPDATE ${updateResult.latestVersion}`
      : "UP-TO-DATE"
    : "UPDATE N/A";

  const onComposeBodyKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = (e) => {
    if (e.key === "Enter" && ((composeSubmitKey === "shift" && e.shiftKey) || (composeSubmitKey === "ctrl" && (e.ctrlKey || e.metaKey)))) {
      e.preventDefault();
      void probePostFlowTraceFromCompose();
    }
  };

  // メール欄に手で "sage" と打つ人がいる。チェックボックスと実際に送る値がずれると
  // 「チェックは入っていないのに sage で飛ぶ」状態になるので、表示上は同じものとして扱う。
  const composeMailIsSage = composeMail.trim().toLowerCase() === "sage";
  const composeSageChecked = composeSage || composeMailIsSage;
  const composeMailValue = composeSage ? "sage" : composeMail;
  const boardItems = ["お気に入り", "ニュース", "ソフトウェア", "ネットワーク", "NGT (テスト)"];
  const fallbackThreadItems = [
    // Tauri ランタイム外 (web プレビュー / スモークテスト) のプレースホルダ。
    // スレキーは実際の 5ch と同じく作成時刻の UNIX 秒にしてあり、dat番号 / 作成日時
    // カラムが実データと同じ見え方になる。
    // 1件目はタイトル列に収まらない長さにしてある (省略表示とホバーポップアップの見本)。
    { id: 1, title: "プローブスレッド 一覧のタイトル列に収まらない長さの見本 — マウスオーバーすると全文がポップアップで出る", res: 999, got: 24, speed: 2.5, lastLoad: "14:42", lastPost: "14:44", threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/1754870400/", createdAt: 1754870400000 },
    { id: 2, title: "認証テスト", res: 120, got: 8, speed: 0.8, lastLoad: "13:08", lastPost: "13:09", threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/1755043200/", createdAt: 1755043200000 },
  ];
  const favThreadUrls = useMemo(() => new Set(favorites.threads.map((t) => t.threadUrl)), [favorites.threads]);
  const selectedSavedThreads = showRecentOpenedOnly
    ? recentOpenedThreads
    : showRecentPostedOnly
    ? recentPostedThreads
    : favorites.threads;
  const threadItems = showThreadSearchOnly
    ? (threadSearchResult?.items ?? []).map((it, i) => {
        const created = it.createdAt * 1000;
        const elapsedDays = Math.max((Date.now() - created) / 86400000, 0.01);
        const lastRead = threadLastReadCount[i + 1] ?? 0;
        return {
          id: i + 1,
          // 板をまたぐのでタイトルの頭に板名を付ける (保存ログ一覧 (全板) と同じ)
          title: `[${it.boardTitle || it.boardId}] ${it.title || "(タイトルなし)"}`,
          res: it.responseCount,
          got: lastRead > 0 ? lastRead : 0,
          speed: created > 0 ? Number((it.responseCount / elapsedDays).toFixed(1)) : 0,
          lastLoad: "-",
          lastPost: "-",
          threadUrl: it.threadUrl,
          createdAt: created,
        };
      })
    : showCachedOnly
    ? cachedThreadList.map((ct, i) => {
        const tk = getThreadKeyFromThreadUrl(ct.threadUrl);
        return {
          id: i + 1,
          title: ct.title || "(タイトルなし)",
          res: ct.resCount,
          got: ct.resCount,
          speed: 0,
          lastLoad: "-",
          lastPost: "-",
          threadUrl: ct.threadUrl,
          createdAt: tk ? Number(tk) * 1000 : 0,
        };
      })
    : (showFavoritesOnly || showRecentOpenedOnly || showRecentPostedOnly)
    ? selectedSavedThreads.map((ft, i) => {
        const id = i + 1;
        const normalizedThreadUrl = normalizeThreadUrl(ft.threadUrl);
        const serverCount = favNewCounts.get(ft.threadUrl) ?? favNewCounts.get(normalizedThreadUrl);
        const fetched = fetchedThreads.find((t) => t.threadUrl === ft.threadUrl);
        const cached = tabCacheRef.current.get(ft.threadUrl);
        const cachedCount = cached ? cached.responses.length : 0;
        const res = serverCount ?? (fetched ? fetched.responseCount : (cachedCount > 0 ? cachedCount : -1));
        const lastRead = threadLastReadCount[id] ?? 0;
        const got = lastRead > 0 ? lastRead : (cachedCount > 0 ? cachedCount : 0);
        const datOchi = favNewCountsFetched && serverCount === undefined;
        const tk = getThreadKeyFromThreadUrl(ft.threadUrl);
        const createdAt = tk ? Number(tk) * 1000 : 0;
        return {
          id,
          title: ft.title || "(タイトルなし)",
          res,
          got,
          speed: 0,
          lastLoad: "-",
          lastPost: "-",
          threadUrl: ft.threadUrl,
          datOchi,
          createdAt,
        };
      })
    : (
    fetchedThreads.length > 0
      ? fetchedThreads.map((t, i) => {
          const created = Number(t.threadKey) * 1000;
          const elapsedDays = Math.max((Date.now() - created) / 86400000, 0.01);
          const speed = Number((t.responseCount / elapsedDays).toFixed(1));
          const readCount = threadLastReadCount[i + 1] ?? 0;
          return {
            id: i + 1,
            title: decodeHtmlEntities(t.title),
            res: t.responseCount,
            got: readCount > 0 ? readCount : 0,
            speed,
            lastLoad: lastFetchTime ?? "-",
            lastPost: "-",
            threadUrl: t.threadUrl,
            createdAt: created,
          };
        })
      // アプリ本体では板を開くまで空のままにする (見本の行を実在のスレと誤解させない)
      : isTauriRuntime() ? [] : fallbackThreadItems
  );
  const normalizedThreadItems = threadItems.map((t) => ({
    ...t,
    datNumber: ("datNumber" in t && typeof t.datNumber === "string" && t.datNumber) ? t.datNumber : (getThreadKeyFromThreadUrl(t.threadUrl) || "-"),
  }));
  const filteredThreadItems = normalizedThreadItems
    .filter((t) => {
      if (ngWordsInThreadList && ngFilters.words.some((w) => !ngEntryDisabled(w) && ngMatch(ngVal(w), t.title))) return false;
      if (ngFilters.thread_words.some((w) => !ngEntryDisabled(w) && ngMatch(ngVal(w), t.title))) return false;
      // 全板検索の結果は API 側で絞り込み済み。"A -B" や "@板名" のような構文は
      // 部分一致にならないので、ここでは絞らない。
      if (threadSearchQuery.trim() && !showThreadSearchOnly) {
        return t.title.toLowerCase().includes(threadSearchQuery.trim().toLowerCase());
      }
      return true;
    });
  const currentFilteredUrls = filteredThreadItems.map((t) => t.threadUrl).join("\n");
  const sortSnapshot = prevSortSnapshotRef.current;
  const needsResort =
    sortSnapshot.key !== threadSortKey ||
    sortSnapshot.asc !== threadSortAsc ||
    sortSnapshot.urls !== currentFilteredUrls ||
    sortSnapshot.favFetched !== favNewCountsFetched ||
    sortSnapshot.newUrls !== newThreadUrls.size ||
    // 「!」「取得」「新着」の並びは既読マップに依存する。既読マップのキーは「今表示して
    // いるリストでの index + 1」なので、スレ一覧フィルタを解除して板一覧に戻るときは
    // 引き直しが必要で、それが非同期で返ってくる。URL 一覧だけ見ていると、戻った直後の
    // 古いマップで並べた順をキャッシュしたまま固まっていた (フィルタ ON 側は
    // favNewCountsFetched の false -> true で並べ直されるので、解除側にだけ出ていた)。
    // 値ではなく「どのリスト向けに作られたマップか」で見る — 値で見ると、スレを読んで
    // 既読数が増えるたびに並び替わる (v0.0.62 で直した挙動) に戻ってしまう。
    sortSnapshot.readToken !== threadReadMapToken;
  let visibleThreadItems: typeof filteredThreadItems;
  if (needsResort || cachedSortOrderRef.current.length === 0) {
    visibleThreadItems = [...filteredThreadItems].sort((a, b) => {
      let cmp = 0;
      if (threadSortKey === "fetched") {
        // 「!」列は昇順/降順ではなく、先頭に集めるものを既読 <-> 新着で切り替える (無印は常に最後)
        const score = (t: typeof a) => newThreadUrls.has(t.threadUrl)
          ? (threadSortAsc ? 1 : 0)
          : threadReadMap[t.id]
          ? (threadSortAsc ? 0 : 1)
          : 2;
        return score(a) - score(b);
      }
      else if (threadSortKey === "id") cmp = a.id - b.id;
      else if (threadSortKey === "datNumber") cmp = Number(a.datNumber || 0) - Number(b.datNumber || 0);
      else if (threadSortKey === "title") cmp = a.title.localeCompare(b.title);
      else if (threadSortKey === "res") cmp = a.res - b.res;
      else if (threadSortKey === "got") cmp = a.got - b.got;
      else if (threadSortKey === "new") cmp = (a.got > 0 && a.res > 0 ? a.res - a.got : -1) - (b.got > 0 && b.res > 0 ? b.res - b.got : -1);
      else if (threadSortKey === "lastFetch") {
        const la = threadFetchTimesRef.current[a.threadUrl] ?? "";
        const lb = threadFetchTimesRef.current[b.threadUrl] ?? "";
        cmp = la.localeCompare(lb);
      }
      else if (threadSortKey === "speed") cmp = a.speed - b.speed;
      else if (threadSortKey === "since") cmp = a.createdAt - b.createdAt;
      return threadSortAsc ? cmp : -cmp;
    });
    cachedSortOrderRef.current = visibleThreadItems.map((t) => t.threadUrl);
    prevSortSnapshotRef.current = { key: threadSortKey, asc: threadSortAsc, urls: currentFilteredUrls, favFetched: favNewCountsFetched, newUrls: newThreadUrls.size, readToken: threadReadMapToken };
  } else {
    const orderMap = new Map<string, number>();
    cachedSortOrderRef.current.forEach((url, i) => orderMap.set(url, i));
    visibleThreadItems = [...filteredThreadItems].sort((a, b) => {
      return (orderMap.get(a.threadUrl) ?? 999999) - (orderMap.get(b.threadUrl) ?? 999999);
    });
  }
  // 選択行の追従スクロールが「同じスレのまま index だけ動いた」のを見分けるための対応表
  visibleThreadUrlByIdRef.current = new Map(visibleThreadItems.map((t) => [t.id, t.threadUrl]));
  const isThreadColShown = (key: ThreadColKey): boolean => {
    return threadColVisible[key];
  };
  const orderedThreadColumns = normalizeThreadColOrder(threadColOrder).filter(isThreadColShown);
  const renderThreadHeaderCell = (colKey: ThreadColKey) => {
    if (colKey === "title") {
      return (
        <th key={colKey} className="sortable-th" onClick={() => toggleThreadSort("title")}>
          {THREAD_COL_LABELS[colKey]}{threadSortKey === "title" ? (threadSortAsc ? " ▲" : " ▼") : ""}
        </th>
      );
    }
    const isLeftResize = colKey === "res" || colKey === "read" || colKey === "unread" || colKey === "lastFetch" || colKey === "speed" || colKey === "since" || colKey === "datNumber";
    const resizeSide: "left" | "right" = isLeftResize ? "left" : "right";
    const sortKey: "fetched" | "id" | "datNumber" | "res" | "got" | "new" | "lastFetch" | "speed" | "since" = colKey === "read"
      ? "got"
      : colKey === "unread"
      ? "new"
      : colKey;
    return (
      <th
        key={colKey}
        className={`sortable-th ${isLeftResize ? "col-resizable-left" : "col-resizable"}`}
        style={{ width: (threadColWidths[colKey] ?? DEFAULT_COL_WIDTHS[colKey] ?? 60) + "px" }}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          if (resizeSide === "right" && e.clientX >= r.right - COL_RESIZE_HANDLE_PX) return;
          if (resizeSide === "left" && e.clientX <= r.left + COL_RESIZE_HANDLE_PX) return;
          toggleThreadSort(sortKey);
        }}
        onPointerDown={(e) => beginColResize(colKey, resizeSide, e)}
        onDoubleClick={(e) => resetColWidth(colKey, resizeSide, e)}
        onMouseMove={(e) => colResizeCursor(resizeSide, e)}
        title={colKey === "fetched"
          ? threadSortKey !== "fetched"
            ? "並び替え: クリックで既読が上"
            : threadSortAsc
            ? "並び替え: 既読が上（クリックで新着が上）"
            : "並び替え: 新着が上（クリックで既読が上）"
          : undefined}
      >
        {THREAD_COL_LABELS[colKey]}{threadSortKey === sortKey ? (threadSortAsc ? " ▲" : " ▼") : ""}
      </th>
    );
  };
  const renderThreadDataCell = (
    colKey: ThreadColKey,
    t: (typeof visibleThreadItems)[number],
    isSavedMode: boolean,
    hasUnread: boolean,
  ) => {
    switch (colKey) {
      case "fetched": {
        const isNewThread = newThreadUrls.has(t.threadUrl);
        const unreadMark = (showFavoritesOnly || showRecentOpenedOnly || showRecentPostedOnly) ? (hasUnread ? "●" : "") : (hasUnread || threadReadMap[t.id] ? "●" : "");
        return <td key={colKey} className={`thread-fetched-cell${isNewThread ? " thread-fetched-new" : ""}`}>{isNewThread ? "★" : unreadMark}</td>;
      }
      case "id":
        return <td key={colKey}>{t.id}</td>;
      case "datNumber":
        return <td key={colKey}>{t.datNumber}</td>;
      case "title":
        return (
          <td
            key={colKey}
            className="thread-title-cell"
            style={threadAgeColorEnabled && !hasUnread && t.createdAt > 0 ? { color: threadAgeColor(t.createdAt) } : undefined}
            onMouseEnter={(e) => onThreadTitleMouseEnter(e, t.title)}
            onMouseLeave={onThreadTitleMouseLeave}
            dangerouslySetInnerHTML={renderHighlightedPlainTextWithEntries(t.title, threadSearchQuery, hlTitleWordEntries)}
          />
        );
      case "res":
        return <td key={colKey}>{t.res >= 0 ? t.res : "-"}</td>;
      case "read":
        return <td key={colKey}>{isSavedMode ? (t.got >= 0 ? t.got : "-") : (t.got > 0 ? t.got : "-")}</td>;
      case "unread":
        return (
          <td key={colKey} className={`new-count ${hasUnread ? "has-new" : ""}`}>
            {isSavedMode ? (t.res >= 0 ? Math.max(0, t.res - t.got) : "-") : (t.got > 0 && t.res > 0 ? Math.max(0, t.res - t.got) : "-")}
          </td>
        );
      case "lastFetch":
        return <td key={colKey} className="last-fetch-cell">{threadFetchTimesRef.current[t.threadUrl] ?? "-"}</td>;
      case "speed":
        return (
          <td key={colKey} className="speed-cell">
            <span className="speed-bar" style={{
              width: `${Math.min(100, t.speed * 2)}%`,
              background: t.speed >= 20 ? "rgba(200,40,40,0.25)" : t.speed >= 5 ? "rgba(200,120,40,0.2)" : "rgba(200,80,40,0.15)",
            }} />
            <span className="speed-val">{t.speed.toFixed(1)}</span>
          </td>
        );
      case "since":
        // createdAt は dat 番号から算出するので、dat 番号を取れないスレ (フォールバック
        // 表示など) だけ 0 になる。その場合は "-" を出す。
        return (
          <td key={colKey} className="since-cell" title={t.createdAt > 0 ? formatSinceFull(t.createdAt) : undefined}>
            {t.createdAt > 0 ? formatSince(t.createdAt) : "-"}
          </td>
        );
    }
  };
  const selectedThreadItem = visibleThreadItems.find((t) => t.id === selectedThread) ?? null;
  const unreadThreadCount = visibleThreadItems.filter((t) => !threadReadMap[t.id]).length;
  const selectedThreadLabel = selectedThreadItem ? `#${selectedThreadItem.id}` : "-";
  // 派生データ (backRefMap / ngResultMap など) の useMemo が効くように、レス配列は fetchedResponses が
  // 変わったときだけ作り直す。
  const responseItems = useMemo(() => [
    ...(fetchedResponses.length > 0
      ? fetchedResponses.map((r) => {
          const rawName = r.name || "Anonymous";
          // Real dat examples include BE:123456789-2BP(...) and javascript:be(123456789)
          const beNum = extractBeNumber(r.dateAndId || "", rawName, r.body || "");
          const plainName = rawName.replace(/<[^>]+>/g, "");
          const watchoi = extractWatchoi(plainName);
          return {
            id: r.responseNo,
            name: plainName,
            nameWithoutWatchoi: watchoi ? plainName.replace(/\s*[(（][^)）]+[)）]\s*$/, "") : plainName,
            // メール欄 (sage など)。dat の2番目のフィールドで、過去ログ HTML 経由では空になる。
            mail: (r.mail || "").trim(),
            time: r.dateAndId || "-",
            text: r.body || "",
            beNumber: beNum,
            watchoi,
          };
        })
      // 実アプリではレスが空の間も空のままにする。以前はここでプレースホルダへ落ちていた
      // ため、起動直後やタブ切替でレスが一瞬 (取得待ちの間) 空になると、スモークテスト用の
      // ダミー 5 レスが本物のスレの中身として表示されていた。ダミーは >>1〜>>5 の
      // data-response-no を持つ本物の DOM なので、読書位置の保存側にも拾われうる。
      : isTauriRuntime()
      ? []
      : [
          // >>5 の「完」は文字参照 (&#23436;) で持たせ、NG ワードの部分一致が表示どおりの文字に当たるかを確かめる。
          // >>2 / >>4 / >>5 は同じ ID。スモークテストで NG ワードの ID 連鎖と、
          // 連投 ID の自動 NG (3 レス以上) を確認するため 3 件に揃えてある。
          { id: 1, name: "名無しさん", nameWithoutWatchoi: "名無しさん", mail: "", time: "2026/03/07 10:00 ID:Smoke0001", text: "投稿フロートレース準備完了", beNumber: null, watchoi: null },
          { id: 2, name: "名無しさん", nameWithoutWatchoi: "名無しさん", mail: "sage", time: "2026/03/07 10:02 ID:SmokeSame", text: "BE/UPLIFT/どんぐりログイン確認済み", beNumber: null, watchoi: null },
          { id: 3, name: "名無しさん", nameWithoutWatchoi: "名無しさん", mail: "", time: "2026/03/07 10:04 ID:Smoke0003", text: ">>1 次: subject/dat取得連携 ID:SmokeSame と ID:SmokeGhost0 を参照", beNumber: null, watchoi: null },
          { id: 4, name: "名無しさん", nameWithoutWatchoi: "名無しさん", mail: "", time: "2026/03/07 10:06 ID:SmokeSame", text: ">>3 参考 https://example.com/page を参照", beNumber: null, watchoi: null },
          { id: 5, name: "名無しさん", nameWithoutWatchoi: "名無しさん", mail: "", time: "2026/03/07 10:08 ID:SmokeSame", text: "スレ一覧とレス表示の疎通まで確認&#23436;了", beNumber: null, watchoi: null },
        ]),
  ], [fetchedResponses]);
  const extractId = (time: string) => {
    const m = time.match(/ID:(\S+)/);
    return m ? m[1] : "";
  };
  const formatResponseDate = (time: string) =>
    time
      .replace(/\s+ID:\S+/g, "")
      .replace(/\s+BE[:：]\d+[^\s]*/gi, "")
      .trim();

  // Build ID count map for highlighting frequent posters
  const { idCountMap, idSeqMap } = (() => {
    const countMap = new Map<string, number>();
    const seqMap = new Map<number, number>();
    const running = new Map<string, number>();
    for (const r of responseItems) {
      const id = extractId(r.time);
      if (id) {
        countMap.set(id, (countMap.get(id) ?? 0) + 1);
        const seq = (running.get(id) ?? 0) + 1;
        running.set(id, seq);
        seqMap.set(r.id, seq);
      }
    }
    return { idCountMap: countMap, idSeqMap: seqMap };
  })();

  const activeThreadUrl = activeTabIndex >= 0 && activeTabIndex < threadTabs.length ? threadTabs[activeTabIndex].threadUrl : threadUrl.trim();
  // 曖昧 NG の判定ループは数十秒続くので、その途中で今どのスレを見ているかを知る必要が
  // ある。state のクロージャは古い値を掴んだままなので ref で現在値を読む。
  const activeThreadUrlRef = useRef(activeThreadUrl);
  activeThreadUrlRef.current = activeThreadUrl;
  // 非同期の取得が戻った時点で、そのスレがまだ表示中かを確かめる。
  // URL は表記ゆれ (末尾スラッシュ・5ch.net 表記) があるので正規化して比べる。
  const isActiveThreadUrl = (url: string) =>
    normalizeThreadUrl(activeThreadUrlRef.current) === normalizeThreadUrl(url);
  useEffect(() => {
    setNextThreadCandidates([]);
    setNextThreadSearched(false);
    setNextThreadSearching(false);
  }, [activeThreadUrl]);

  useEffect(() => {
    saveUiJson(NG_AI_RULES_KEY, JSON.stringify(ngAiRules));
  }, [ngAiRules]);

  // 判定器の導入状況は aiStatus から取る (DL・削除の直後に refreshAiStatus が走るので
  // 自動で追従する)。結果は localStorage に残して、次回は aiStatus が届く前から
  // メニューとボタンの有無が決まるようにする。
  useEffect(() => {
    if (!aiStatus) return;
    const installed = aiStatus.installed.some((m) => m.id === NG_CLASSIFIER_MODEL_ID);
    setNgAiReady(installed);
    saveUiSetting(NG_AI_READY_KEY, String(installed));
    // 消した判定器のパネルが開いたままにならないように畳む
    if (!installed) setNgAiPanelOpen(false);
  }, [aiStatus]);

  // スレを移ったら候補は捨てる (レス番号はスレごとの意味しか持たない)
  useEffect(() => {
    setNgAiCandidates(new Map());
  }, [activeThreadUrl]);

  const ngAiRuleLabel = (rule: NgAiRule) => rule.predicates.join(" かつ ");

  const addNgAiRule = () => {
    const predicates = ngAiDraft.map((p) => p.trim()).filter((p) => p !== "");
    if (predicates.length === 0) {
      setStatus("述語を1つ以上入力してください");
      return;
    }
    const rule: NgAiRule = {
      id: `r${Date.now()}`,
      predicates,
      threshold: NG_AI_DEFAULT_THRESHOLD,
      addedAt: Date.now(),
    };
    setNgAiRules((prev) => [...prev, rule]);
    setNgAiDraft(["", ""]);
    setStatus(`AIルールを追加: ${ngAiRuleLabel(rule)}`);
  };

  const updateNgAiRule = (id: string, patch: Partial<NgAiRule>) => {
    setNgAiRules((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const removeNgAiRule = (id: string) => {
    setNgAiRules((prev) => prev.filter((r) => r.id !== id));
    setNgAiCandidates((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
    // 判定キャッシュも捨てる。残しても他のルールとは混ざらないが、消したつもりの
    // ものがディスクに残り続けるのは気持ちが悪い。
    if (isTauriRuntime()) {
      invoke("ai_forget_ng_rule", { ruleId: id }).catch((e) => console.warn("ai_forget_ng_rule failed", e));
    }
  };

  /// 開いているスレを 1 本まるごと判定して候補を集める。
  const judgeThreadWithNgAiRule = async (rule: NgAiRule, progress?: { index: number; count: number }) => {
    if (!isTauriRuntime()) {
      setStatus("判定はアプリ版でのみ動きます");
      return;
    }
    const url = normalizeThreadUrl(activeThreadUrl);
    if (!url) {
      setStatus("スレを開いてから判定してください");
      return;
    }
    const targets = responseItems.filter((r) => r.text.trim() !== "");
    if (targets.length === 0) {
      setStatus("判定するレスがありません");
      return;
    }
    if (!progress) ngAiCancelRef.current = false;
    const found = new Map<number, number>();

    // 先に保存済みの判定をまとめて受け取って即反映する。開き直しただけなら
    // ここで終わり (推論もモデル読み込みも走らない)。
    try {
      const cachedRows = await invoke<{ responseNo: number; prob: number }[]>("ai_load_ng_ai_results", {
        threadUrl: url,
        ruleId: rule.id,
        predicates: rule.predicates,
      });
      for (const s of cachedRows) found.set(s.responseNo, s.prob);
      if (found.size > 0 && normalizeThreadUrl(activeThreadUrlRef.current) === url) {
        setNgAiCandidates((prev) => {
          const next = new Map(prev);
          next.set(rule.id, new Map(found));
          return next;
        });
      }
    } catch (error) {
      console.warn("ai_load_ng_ai_results failed", error);
    }

    const pending = targets.filter((r) => !found.has(r.id));
    if (pending.length === 0) {
      const hits = [...found.values()].filter((p) => p >= rule.threshold).length;
      setStatus(`判定済み (保存された結果を使用): ${hits}件が閾値${rule.threshold.toFixed(2)}以上`);
      return;
    }

    setNgAiJudging({ ruleId: rule.id, done: 0, total: pending.length, ...progress });
    try {
      for (let i = 0; i < pending.length; i += NG_AI_JUDGE_CHUNK) {
        if (ngAiCancelRef.current) {
          setStatus(`判定を中止しました (${i}/${pending.length}件)`);
          break;
        }
        const chunk = pending.slice(i, i + NG_AI_JUDGE_CHUNK);
        const scores = await invoke<{ responseNo: number; prob: number; cached: boolean }[]>("ai_classify_responses", {
          threadUrl: url,
          ruleId: rule.id,
          predicates: rule.predicates,
          // 本文は表示用の整形前のものを渡す。安価やURLは残っていて構わない。
          responses: chunk.map((r) => ({ responseNo: r.id, body: r.text })),
        });
        // 待っている間に別のスレへ移っていたら、ここで止める。レス番号だけで
        // 突き合わせているので、前のスレのスコアを今のスレに反映すると
        // 無関係なレスが隠れてしまう。反映する前に確認する。
        if (normalizeThreadUrl(activeThreadUrlRef.current) !== url) {
          ngAiCancelRef.current = true;
          setStatus(`スレを移ったので判定を中止しました (${Math.min(i + chunk.length, pending.length)}/${pending.length}件)`);
          break;
        }
        for (const s of scores) found.set(s.responseNo, s.prob);
        setNgAiJudging({ ruleId: rule.id, done: Math.min(i + chunk.length, pending.length), total: pending.length, ...progress });
        setNgAiCandidates((prev) => {
          const next = new Map(prev);
          next.set(rule.id, new Map(found));
          return next;
        });
      }
      if (!ngAiCancelRef.current) {
        const hits = [...found.values()].filter((p) => p >= rule.threshold).length;
        setStatus(`判定完了: ${targets.length}件中 ${hits}件が閾値${rule.threshold.toFixed(2)}以上 (今回の判定 ${pending.length}件)`);
      }
    } catch (error) {
      const msg = String(error);
      setStatus(msg.includes("busy") ? "AIが他の処理中です。終わってから判定してください" : `判定エラー: ${msg}`);
    } finally {
      setNgAiJudging(null);
    }
  };

  const cancelNgAiJudge = () => {
    ngAiCancelRef.current = true;
    if (isTauriRuntime()) {
      invoke("ai_cancel_classify").catch((e) => console.warn("ai_cancel_classify failed", e));
    }
  };

  // 有効なルールを順に回す。ナビバーのボタンと自動判定の入口。
  const judgeThreadWithAllNgAiRules = async () => {
    const rules = ngAiRules.filter((r) => !r.disabled);
    if (rules.length === 0) {
      setStatus("有効なAIルールがありません");
      return;
    }
    for (let i = 0; i < rules.length; i += 1) {
      if (ngAiCancelRef.current) break;
      await judgeThreadWithNgAiRule(rules[i], { index: i + 1, count: rules.length });
    }
  };

  // 自動判定。スレと有効ルールの組み合わせごとに 1 回だけ走らせる。判定結果は
  // Rust 側でキャッシュされるので、開き直しても 2 回目は速い。
  const ngAiAutoDoneRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!ngAiAuto || !ngAiReady || !isTauriRuntime()) return;
    if (ngAiJudging) return;
    const url = normalizeThreadUrl(activeThreadUrl);
    if (!url) return;
    const rules = ngAiRules.filter((r) => !r.disabled);
    if (rules.length === 0) return;
    // 本文が届く前に走らせても意味がない
    if (responseItems.length === 0) return;
    const key = `${url}|${responseItems.length}|${rules.map((r) => `${r.id}:${JSON.stringify(r.predicates)}`).join("|")}`;
    if (ngAiAutoDoneRef.current.has(key)) return;
    ngAiAutoDoneRef.current.add(key);
    ngAiCancelRef.current = false;
    void judgeThreadWithAllNgAiRules();
  }, [ngAiAuto, ngAiReady, activeThreadUrl, responseItems.length, ngAiRules, ngAiJudging]);

  useEffect(() => {
    saveUiSetting(NG_AI_AUTO_KEY, String(ngAiAuto));
  }, [ngAiAuto]);

  // スレを移ったら「手で開いた」状態も忘れる
  useEffect(() => {
    setNgAiRevealed(new Set());
    setAboneRevealed(new Set());
  }, [activeThreadUrl]);

  // 今のスレで自分が書いたレス (書き込み履歴にあるもの)。NG の自動判定 (曖昧 NG・連投 ID・
  // 連鎖・同じ本文の連投) からは常に外し、登録した NG は項目の「自分除外」に従う。
  const myPostNos = useMemo(() => new Set((myPosts[activeThreadUrl] ?? []).map((e) => e.no)), [myPosts, activeThreadUrl]);

  // 閾値以上で、かつ有効なルールに引っかかったレス。レス番号 -> 理由。自分のレスは外す。
  const ngAiHiddenMap = useMemo(() => {
    const map = new Map<number, { ruleId: string; prob: number; label: string }>();
    for (const rule of ngAiRules) {
      if (rule.disabled) continue;
      const scores = ngAiCandidates.get(rule.id);
      if (!scores) continue;
      for (const [no, prob] of scores) {
        if (prob < rule.threshold) continue;
        if (myPostNos.has(no)) continue;
        const prev = map.get(no);
        // 複数ルールに当たったら確率の高い方を理由として見せる
        if (!prev || prob > prev.prob) map.set(no, { ruleId: rule.id, prob, label: ngAiRuleLabel(rule) });
      }
    }
    return map;
  }, [ngAiCandidates, ngAiRules, myPostNos]);

  const ngAiHiddenCount = useMemo(
    () => [...ngAiHiddenMap.keys()].filter((no) => !ngAiRevealed.has(no)).length,
    [ngAiHiddenMap, ngAiRevealed],
  );


  // --- 曖昧 NG: 例レスから述語の候補を作る -----------------------------------
  // 生成だけでは使える述語かどうか分からない (実測: 読んだ印象が良い方が 0.00、
  // 素朴な方が 0.75 だった)。候補は必ず実測値とセットで出して、ユーザーが選ぶ。
  const NG_AI_GEN_INSTRUCTION = [
    "掲示板の書き込みを隠すための「条件文」を作ります。",
    "",
    "仕組み: 条件文は 1 行ずつ独立に、1 件の書き込みに対して「当てはまるか / 当てはまらないか」を",
    "判定されます。すべての行が当てはまった書き込みだけが隠されます。",
    "だから 1 行にはひとつのことだけを書いてください。",
    "",
    "良い例 (2 行に分かれている):",
    "話題: この書き込みは政治の話題である。",
    "書き方: この書き込みは他人を罵倒している。",
    "",
    "悪い例 (1 行に 2 つ入っているので使えません):",
    "この書き込みは政治の話題で他人を罵倒している。",
    "",
    "注意:",
    "- 「感情的」「敵意がある」のような広すぎる言葉は、普通の書き込みまで当たるので避ける",
    "- 話題の行には、扱われている話題そのものを短い言葉で入れる",
    "- 書き方の行には、書き手の態度ややり方を入れる",
    "- 伏字や記号ではなく、実際に判定に使える言葉で書く",
    "- 1 行だけを出す。説明や前置きは書かない",
  ].join("\n");
  // 候補の当たり具合を見るために判定するスレのレス数。多いほど正確だが 1 件 60ms かかる。
  const NG_AI_PREVIEW_SAMPLE = 60;

  const [ngAiGenInput, setNgAiGenInput] = useState("");
  const [ngAiGenBusy, setNgAiGenBusy] = useState<string | null>(null);
  const [ngAiGenCandidates, setNgAiGenCandidates] = useState<
    { slot: string; text: string; exampleHits: number; exampleTotal: number; sampleRate: number | null }[]
  >([]);

  const generateNgAiPredicates = async () => {
    if (!isTauriRuntime()) {
      setStatus("候補の生成はアプリ版でのみ動きます");
      return;
    }
    if (!aiStatus?.activeModelId) {
      setStatus("候補の生成にはチャット用モデルの有効化が必要です");
      return;
    }
    const nos = ngAiGenInput
      .split(/[^0-9]+/)
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v) && v > 0);
    if (nos.length === 0) {
      setStatus("例にするレス番号を入力してください (例: 12 34 56)");
      return;
    }
    const byNo = new Map(responseItems.map((r) => [r.id, r]));
    const examples = nos
      .map((no) => byNo.get(no))
      .filter((r): r is NonNullable<typeof r> => !!r && r.text.trim() !== "");
    if (examples.length === 0) {
      setStatus("指定されたレスがこのスレに見つかりません");
      return;
    }

    const template = aiActiveTemplate();
    const exampleText = examples
      .map((r) => `例${r.id}: ${responseHtmlToPlainText(r.text).trim().slice(0, 200)}`)
      .join("\n");
    const content = `${NG_AI_GEN_INSTRUCTION}\n\n隠したい書き込みの例:\n${exampleText}\n`;

    setNgAiGenCandidates([]);
    const drafts: { slot: string; text: string }[] = [];
    try {
      for (const slot of ["話題", "書き方"]) {
        setNgAiGenBusy(`${slot}の候補を生成中…`);
        // 小さいモデルは指示を復唱して本題に入らないことがある。答えの書き出しを
        // 先に置いて続きだけを書かせると、形も内容も安定する。
        const prefill = "この書き込みは";
        const prompt =
          aiWrapTurn(template, "user", content) + aiOpenAssistantTurn(template) + `${slot}: ${prefill}`;
        const raw = await invoke<string>("ai_complete_once", {
          prompt,
          maxTokens: 32,
          backend: aiInferenceBackend,
        });
        const first = (raw.split("\n").find((l) => l.trim() !== "") ?? "").trim();
        if (first) drafts.push({ slot, text: `${prefill}${first}` });
      }
    } catch (error) {
      setStatus(`候補の生成に失敗しました: ${String(error)}`);
      setNgAiGenBusy(null);
      return;
    }
    if (drafts.length === 0) {
      setStatus("候補を作れませんでした");
      setNgAiGenBusy(null);
      return;
    }

    // 候補ごとに「例レスを拾えるか」と「このスレのどれくらいに当たるか」を測る。
    // ここが無いと、もっともらしいだけで 1 件も拾わない述語を選んでしまう。
    setNgAiGenBusy("候補の当たり具合を確認中…");
    const predicates = drafts.map((d) => d.text);
    const step = Math.max(1, Math.floor(responseItems.length / NG_AI_PREVIEW_SAMPLE));
    const sample = responseItems.filter((_, i) => i % step === 0).slice(0, NG_AI_PREVIEW_SAMPLE);
    const bodies = [
      ...examples.map((r) => responseHtmlToPlainText(r.text)),
      ...sample.map((r) => responseHtmlToPlainText(r.text)),
    ];
    let scored: number[][] = [];
    try {
      scored = await invoke<number[][]>("ai_preview_predicates", {
        predicates,
        bodies,
        backend: aiInferenceBackend,
      });
    } catch (error) {
      console.warn("ai_preview_predicates failed", error);
    }
    setNgAiGenBusy(null);

    setNgAiGenCandidates(
      drafts.map((d, pi) => {
        const col = scored.map((row) => row[pi] ?? 0);
        const ex = col.slice(0, examples.length);
        const sm = col.slice(examples.length);
        return {
          slot: d.slot,
          text: d.text,
          exampleHits: ex.filter((p) => p >= NG_AI_DEFAULT_THRESHOLD).length,
          exampleTotal: examples.length,
          sampleRate: sm.length > 0 ? sm.filter((p) => p >= NG_AI_DEFAULT_THRESHOLD).length / sm.length : null,
        };
      }),
    );
    setStatus(`候補を${drafts.length}件作りました`);
  };

  // 候補を述語の入力欄へ入れる。上書きではなく空いている欄から埋める。
  const useNgAiCandidate = (text: string) => {
    setNgAiDraft((prev) => {
      const next = [...prev];
      const empty = next.findIndex((v) => v.trim() === "");
      if (empty >= 0) next[empty] = text;
      else if (next.length < NG_AI_MAX_PREDICATES) next.push(text);
      else next[next.length - 1] = text;
      return next;
    });
    setStatus("述語欄に入れました。必要なら直してから追加してください");
  };

  // --- 正規表現 NG: 件数プレビューと AI 候補 ---------------------------------
  // 照合対象は evalNg と同じ: ワードは表示どおりの本文、名前はタグを除いた名前。
  // パネルを閉じている間は作らない (スレを開くたびに全レスを変換しないように)。
  const ngRegexTargets = useMemo(
    () =>
      ngPanelOpen
        ? responseItems.map((r) => ({
            no: r.id,
            body: responseHtmlToPlainText(r.text),
            name: responseHtmlToPlainText(r.name),
          }))
        : [],
    [ngPanelOpen, responseItems],
  );
  const ngRegexPreview = useMemo(() => {
    if (ngInputType === "ids") return null;
    const v = ngInput.trim();
    if (!isNgRegex(v)) return null;
    const check = checkNgRegex(v.slice(1, -1));
    if (!check.ok) return { error: check.reason, nos: [] as number[], total: 0 };
    const nos = ngRegexTargets
      .filter((t) => check.re.test(ngInputType === "names" ? t.name : t.body))
      .map((t) => t.no);
    return { error: null, nos, total: ngRegexTargets.length };
  }, [ngInput, ngInputType, ngRegexTargets]);

  // AI 候補は、例レスにすべて一致し、例以外のレスへの一致がこの割合以下のものだけ見せる。
  const NG_REGEX_GEN_MAX_RATE = 0.3;
  // 実測 (Gemma 4 E2B): 「1 行に 1 つ書く」と頼むと例を 1 件ずつ書き写すだけで、
  // 例のすべてに一致する候補は 0 件だった。答えを 1 行に絞り、共通語を拾う形と
  // 表記揺れを ( | ) で並べる形のお手本を見せると、9 例中 8 例で使える候補が出た。
  const NG_REGEX_GEN_INSTRUCTION = [
    "掲示板で、隠したい書き込みの例から、それらすべてに一致する JavaScript の正規表現を 1 つ作ります。",
    "例を 1 件ずつ書き写すのではなく、すべての例に共通して含まれる短い語句を見つけて使います。",
    "共通する語句が書き方だけ違うとき (カタカナ / ひらがな / 半角カナなど) は ( | ) で並べます。",
    "",
    "お手本:",
    "隠したい書き込みの例:",
    "例3: 激安ブランド品はこちら https://bit.ly/aaa",
    "例9: ブランド品が今だけ激安！ https://bit.ly/bbb",
    "答え: /bit\\.ly|激安/",
    "",
    "隠したい書き込みの例:",
    "例2: ﾈﾄｳﾖ乙",
    "例7: ネトウヨ必死だな",
    "例8: ねとうよがまた来た",
    "答え: /(ネトウヨ|ﾈﾄｳﾖ|ねとうよ)/",
    "",
    "答えの 1 行だけを書いてください。説明は書かない。",
  ].join("\n");

  const [ngRegexGenOpen, setNgRegexGenOpen] = useState(false);
  const [ngRegexGenInput, setNgRegexGenInput] = useState("");
  const [ngRegexGenBusy, setNgRegexGenBusy] = useState<string | null>(null);
  const [ngRegexGenCandidates, setNgRegexGenCandidates] = useState<
    { pattern: string; target: "words" | "names"; hits: number; total: number }[]
  >([]);
  const [ngRegexGenMessage, setNgRegexGenMessage] = useState<string | null>(null);
  // 例のレス番号はスレごとのものなので、スレを替えたら候補は捨てる。
  useEffect(() => {
    setNgRegexGenCandidates([]);
    setNgRegexGenMessage(null);
  }, [activeThreadUrl]);

  const generateNgRegexCandidates = async () => {
    if (!isTauriRuntime()) {
      setStatus("候補の生成はアプリ版でのみ動きます");
      return;
    }
    if (!aiStatus?.activeModelId) {
      setStatus("候補の生成にはチャット用モデルの有効化が必要です");
      return;
    }
    if (ngInputType === "ids") {
      setStatus("IDには正規表現を使えません。種類を「ワード」か「名前」にしてください");
      return;
    }
    const target = ngInputType;
    const nos = ngRegexGenInput
      .split(/[^0-9]+/)
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v) && v > 0);
    if (nos.length === 0) {
      setStatus("例にするレス番号を入力してください (例: 12 34 56)");
      return;
    }
    const exampleSet = new Set(nos);
    const examples = ngRegexTargets.filter((t) => exampleSet.has(t.no) && (target === "names" ? t.name : t.body).trim() !== "");
    if (examples.length === 0) {
      setStatus("指定されたレスがこのスレに見つかりません");
      return;
    }
    const pick = (t: { body: string; name: string }) => (target === "names" ? t.name : t.body);
    const exampleText = examples
      .map((t) => `例${t.no}: ${pick(t).trim().slice(0, 200)}`)
      .join("\n");
    const subject = target === "names" ? "名前欄" : "本文";

    const template = aiActiveTemplate();
    const drafts: string[] = [];
    setNgRegexGenCandidates([]);
    setNgRegexGenMessage(null);
    try {
      setNgRegexGenBusy("候補を生成中…");
      const content = `${NG_REGEX_GEN_INSTRUCTION}\n\n隠したい書き込みの${subject}の例:\n${exampleText}\n`;
      // お手本と同じ「答え: /」まで先に置いて、続きの正規表現だけを書かせる。
      const prompt = aiWrapTurn(template, "user", content) + aiOpenAssistantTurn(template) + "答え: /";
      const raw = await invoke<string>("ai_complete_once", {
        prompt,
        maxTokens: 64,
        backend: aiInferenceBackend,
      });
      const first = `/${raw}`.split("\n")[0].replace(/`/g, "").trim();
      const m = first.match(/^\/(.+)\/[a-z]*$/);
      if (m) drafts.push(m[1]);
    } catch (error) {
      setStatus(`候補の生成に失敗しました: ${String(error)}`);
      setNgRegexGenBusy(null);
      return;
    }
    setNgRegexGenBusy(null);

    // 生成した候補を手元で実際に当てて、条件を満たすものだけ残す。
    const others = ngRegexTargets.filter((t) => !exampleSet.has(t.no));
    const passed: { pattern: string; target: "words" | "names"; hits: number; total: number }[] = [];
    for (const pattern of drafts) {
      const check = checkNgRegex(pattern);
      if (!check.ok) continue;
      if (!examples.every((t) => check.re.test(pick(t)))) continue;
      const otherHits = others.filter((t) => check.re.test(pick(t))).length;
      if (others.length > 0 && otherHits / others.length > NG_REGEX_GEN_MAX_RATE) continue;
      passed.push({ pattern, target, hits: examples.length + otherHits, total: ngRegexTargets.length });
    }
    setNgRegexGenCandidates(passed);
    const message = passed.length > 0
      ? null
      : drafts.length > 0
      ? `AIの答え /${drafts[0]}/ は、例のすべてに一致しないか広すぎるので出していません。例を変えて試してください`
      : "候補を作れませんでした。例を変えて試してください";
    setNgRegexGenMessage(message);
    setStatus(message ?? "候補を作りました");
  };

  // 候補を入力欄へ入れる。登録はプレビューの件数を見てから「追加」で行う。
  const applyNgRegexCandidate = (c: { pattern: string; target: "words" | "names" }) => {
    setNgInputType(c.target);
    setNgInput(`/${c.pattern}/`);
    setStatus("入力欄に入れました。件数を確かめてから追加してください");
  };

  const toggleAboneRevealed = (no: number) => {
    setAboneRevealed((prev) => {
      const next = new Set(prev);
      if (next.has(no)) next.delete(no);
      else next.add(no);
      return next;
    });
  };

  const toggleNgAiRevealed = (no: number) => {
    setNgAiRevealed((prev) => {
      const next = new Set(prev);
      if (next.has(no)) next.delete(no);
      else next.add(no);
      return next;
    });
  };

  // 表示用。閾値以上のものを確率の高い順に並べる。
  const ngAiCandidateRows = useMemo(() => {
    const rows: { ruleId: string; responseNo: number; prob: number; text: string; id: string }[] = [];
    const byNo = new Map(responseItems.map((r) => [r.id, r]));
    for (const rule of ngAiRules) {
      const scores = ngAiCandidates.get(rule.id);
      if (!scores) continue;
      for (const [no, prob] of scores) {
        if (prob < rule.threshold) continue;
        const resp = byNo.get(no);
        const id = resp ? extractId(resp.time) : "";
        rows.push({ ruleId: rule.id, responseNo: no, prob, text: resp?.text ?? "", id: id && id !== "???" ? id : "" });
      }
    }
    rows.sort((a, b) => b.prob - a.prob);
    return rows;
  }, [ngAiCandidates, ngAiRules, responseItems]);
  useEffect(() => {
    popupsOpenRef.current = !!idPopup || !!anchorPopup || !!backRefPopup || !!treePopup || nestedPopups.length > 0;
    if (!popupsOpenRef.current) {
      popupTopZRef.current = 610;
    }
  }, [idPopup, anchorPopup, backRefPopup, treePopup, nestedPopups]);
  // タッチ操作中はポップアップが自分では閉じないので、外側を触ったら閉じる。
  // トリガー自体のタップは除外する (閉じてから開き直しになるのを避ける)。
  // 返信ツリーはマウス操作でも自分では閉じないので、同じ扱いにする。
  useEffect(() => {
    if (!touchMode && !treePopup) return;
    if (!idPopup && !anchorPopup && !backRefPopup && !treePopup && nestedPopups.length === 0) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t || typeof t.closest !== "function") return;
      if (t.closest(".anchor-popup, .id-popup, .hover-preview, .thread-menu")) return;
      if (touchMode && t.closest(".anchor-ref, .back-ref-trigger, .response-id-cell, .image-gallery-resno")) return;
      closeAllPopups();
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [touchMode, idPopup, anchorPopup, backRefPopup, treePopup, nestedPopups]);
  useEffect(() => { myPostsRef.current = myPosts; }, [myPosts]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    invoke<NotifyConfig>("load_notify_config")
      .then((cfg) => { notifySavedRef.current = JSON.stringify(cfg); setNotifyConfig(cfg); })
      .catch((e) => {
        console.warn("load_notify_config failed", e);
        // 読めなくても入力は保存できるようにする。この時点の state は初期値なので、
        // 利用者が何か変えるまでは保存が走らない (良いファイルを空で潰さない)。
        notifySavedRef.current = JSON.stringify(notifyConfig);
      });
  }, []);

  // 自分が書き込んだスレだけを巡回し、新着レスの中から自分宛 (>>自分のレス番号) を拾う。
  // 書き込んでいないスレに自分宛は付かないので、dat を取る対象はごく少数で済む。
  // 戻り値は実際に送った件数。
  const patrolMyReplies = async (): Promise<number> => {
    if (!isTauriRuntime()) return 0;
    const myPostsNow = myPostsRef.current;
    const targets = Object.keys(myPostsNow).filter(
      (url) => Array.isArray(myPostsNow[url]) && myPostsNow[url].length > 0,
    );
    if (targets.length === 0) return 0;

    // 板ごとに subject.txt を 1 回だけ叩く (既存の一括巡回と同じ方針)。
    const boardMap = new Map<string, string[]>();
    for (const url of targets) {
      const boardUrl = getBoardUrlFromThreadUrl(url);
      const arr = boardMap.get(boardUrl) ?? [];
      arr.push(url);
      boardMap.set(boardUrl, arr);
    }
    const serverInfo = new Map<string, { count: number; title: string }>();
    await Promise.all(
      Array.from(boardMap.entries()).map(async ([boardUrl, urls]) => {
        let rows: ThreadListItem[] = [];
        try {
          rows = await invoke<ThreadListItem[]>("fetch_thread_list", { threadUrl: boardUrl, limit: null });
        } catch (e) {
          console.warn(`notify: fetch_thread_list failed for board: ${boardUrl}`, e);
          return;
        }
        const byNorm = new Map<string, ThreadListItem>();
        for (const row of rows) byNorm.set(normalizeThreadUrl(row.threadUrl), row);
        for (const url of urls) {
          const row = byNorm.get(normalizeThreadUrl(url));
          if (row) serverInfo.set(url, { count: row.responseCount, title: decodeHtmlEntities(row.title) });
        }
      }),
    );

    const checked = notifyCheckedRef.current;
    const items: NotifyItem[] = [];
    // 送信に成功してから進める境界。失敗したら据え置いて次の巡回でやり直す。
    const pendingAdvance: Record<string, number> = {};
    // スレごとの「最後に積んだ items のインデックス」。送信先の上限で後ろが
    // 切り捨てられたとき、どのスレまで届いたかを索くのに使う。
    const lastItemIndex: Record<string, number> = {};
    let committed = false;
    for (const url of targets) {
      const info = serverInfo.get(url);
      // dat落ち・板の取得失敗はスキップ。境界を進めないので次回に持ち越す。
      if (!info) continue;
      const seen = checked[url];
      if (seen === undefined) {
        // 初回。ここより前は既に読んでいる前提にして、過去の自分宛を一気に送りつけない。
        checked[url] = info.count;
        committed = true;
        continue;
      }
      if (info.count <= seen) continue;
      const myNos = new Set((myPostsNow[url] ?? []).map((e) => e.no));
      let responses: ThreadResponseItem[] = [];
      try {
        const result = await invoke<{ responses: ThreadResponseItem[]; title: string | null }>(
          "fetch_thread_responses_command", { threadUrl: url, limit: null },
        );
        responses = result.responses;
      } catch (e) {
        console.warn(`notify: fetch_thread_responses_command failed: ${url}`, e);
        continue;
      }
      let found = 0;
      for (const r of responses) {
        if (r.responseNo <= seen) continue;
        // 自分の書き込みそのものは通知しない (自分で自分にレスした場合)
        if (myNos.has(r.responseNo)) continue;
        const plain = decodeHtmlEntities(r.body.replace(/<[^>]+>/g, " "));
        let hit = false;
        for (const m of plain.matchAll(/>>?(\d+)/g)) {
          if (myNos.has(Number(m[1]))) { hit = true; break; }
        }
        if (!hit) continue;
        found++;
        items.push({
          threadTitle: info.title,
          // 正規化した形 (末尾スラッシュ付きの read.cgi URL) で渡す。送信側はこれに
          // レス番号を足して該当レスへのリンクを作るので、形が揃っていないと外れる。
          threadUrl: normalizeThreadUrl(url),
          responseNo: r.responseNo,
          name: r.name,
          dateAndId: r.dateAndId,
          body: r.body,
        });
      }
      // 自分宛が無かったスレは送信結果を待たずに進めてよい。
      if (found === 0) { checked[url] = info.count; committed = true; }
      else { pendingAdvance[url] = info.count; lastItemIndex[url] = items.length - 1; }
    }

    if (items.length === 0) {
      if (committed) saveUiJson(NOTIFY_STATE_KEY, JSON.stringify(checked));
      return 0;
    }
    let sent = 0;
    try {
      sent = await invoke<number>("send_notify_items", { items });
      // 送信側は 1 回あたりの件数に上限があり、溢れた分は捨てられる。境界を無条件に
      // 進めると捨てられたレスが二度と通知されないので、送れたスレだけ進める。
      // 届かなかったスレは据え置いて次の巡回で拾い直す。
      for (const [url, count] of Object.entries(pendingAdvance)) {
        if (lastItemIndex[url] >= sent) continue;
        checked[url] = count;
        committed = true;
      }
    } catch (e) {
      // 境界を進めないので、次の巡回で同じレスをもう一度拾う。
      console.warn("send_notify_items failed", e);
    }
    if (committed) saveUiJson(NOTIFY_STATE_KEY, JSON.stringify(checked));
    return sent;
  };

  // 通知が有効な間だけ定期巡回する。有効化直後に 1 回走らせるのは、初回が境界の
  // 初期化だけで終わるため。間隔いっぱい待つと、その間に届いた自分宛を丸ごと
  // 初期化で飲み込んでしまう。
  useEffect(() => {
    if (!notifyConfig.enabled || !isTauriRuntime()) return;
    const minutes = Math.min(180, Math.max(1, notifyConfig.intervalMin || 10));
    const first = window.setTimeout(() => { void patrolMyReplies(); }, 15000);
    const timer = window.setInterval(() => { void patrolMyReplies(); }, minutes * 60 * 1000);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
    // patrolMyReplies は myPostsRef 経由で常に最新を読む。依存に入れると
    // 書き込みのたびにタイマーが張り直され、巡回が一度も走らなくなる。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notifyConfig.enabled, notifyConfig.intervalMin]);

  const saveNotifyConfigNow = async (): Promise<boolean> => {
    if (!isTauriRuntime()) return false;
    try {
      const serialized = JSON.stringify(notifyConfig);
      await invoke("save_notify_config", { config: notifyConfig });
      notifySavedRef.current = serialized;
      return true;
    } catch (e) {
      console.warn("save_notify_config failed", e);
      setNotifyMsg(`保存に失敗しました: ${String(e)}`);
      return false;
    }
  };

  // 保存ボタン方式だと押し忘れたままパネルを閉じられ、再起動で入力が消える。
  // 「設定したのに通知が来ない」は原因が分かりにくいので、変更を自動で書く。
  // 1 打鍵ごとに書かないようデバウンスする (Webhook URL は貼り付け1回だが、
  // ユーザーIDや巡回間隔は手入力されうる)。
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const serialized = JSON.stringify(notifyConfig);
    // 読み込み前と、読み込んだ内容そのままのときは書き戻さない。
    if (notifySavedRef.current === null || notifySavedRef.current === serialized) return;
    const timer = window.setTimeout(() => {
      invoke("save_notify_config", { config: notifyConfig })
        .then(() => { notifySavedRef.current = serialized; })
        .catch((e) => {
          // ref は進めない。次に何か変えたときにもう一度書きにいく。
          console.warn("save_notify_config failed", e);
          setNotifyMsg(`保存に失敗しました: ${String(e)}`);
        });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [notifyConfig]);

  // 貼り間違いは実際に送ってみないと気づけないので、保存してから 1 通投げる。
  const handleNotifyTest = async () => {
    setNotifyBusy(true);
    setNotifyMsg("テスト送信中...");
    try {
      if (!(await saveNotifyConfigNow())) return;
      await invoke("send_notify_test");
      setNotifyMsg("テスト送信しました。通知先を確認してください");
    } catch (e) {
      setNotifyMsg(`テスト送信に失敗しました: ${String(e)}`);
    } finally {
      setNotifyBusy(false);
    }
  };

  const handleNotifyPatrolNow = async () => {
    if (!notifyConfig.enabled) { setNotifyMsg("「自分宛のレスを通知する」を有効にしてください"); return; }
    setNotifyBusy(true);
    setNotifyMsg("巡回中...");
    try {
      if (!(await saveNotifyConfigNow())) return;
      const sent = await patrolMyReplies();
      setNotifyMsg(sent > 0 ? `自分宛 ${sent}件を通知しました` : "自分宛の新着はありませんでした");
    } catch (e) {
      setNotifyMsg(`巡回に失敗しました: ${String(e)}`);
    } finally {
      setNotifyBusy(false);
    }
  };

  const replyToMeNos = useMemo(() => {
    if (myPostNos.size === 0) return new Set<number>();
    const set = new Set<number>();
    for (const r of responseItems) {
      const plain = decodeHtmlEntities(r.text.replace(/<[^>]+>/g, " "));
      const refs = plain.matchAll(/>>?(\d+)/g);
      for (const m of refs) {
        if (myPostNos.has(Number(m[1]))) { set.add(r.id); break; }
      }
    }
    return set;
  }, [responseItems, myPostNos]);

  // 書き込み履歴の行を押したときのジャンプ。openThreadInTab は読書位置を復元するので、
  // 対象レスが実際に載ってから飛ばす (dat 落ち等で載らなければ何もしない)。
  useEffect(() => {
    const pending = pendingResponseJumpRef.current;
    if (!pending) return;
    if (normalizeThreadUrl(threadUrl) !== pending.threadUrl) return;
    if (!responseItems.some((r) => r.id === pending.no)) return;
    pendingResponseJumpRef.current = null;
    selectResponseAndScroll(pending.no);
    setStatus(`jumped to >>${pending.no}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [responseItems, threadUrl, responseJumpRequest]);

  // 書き込み履歴 (自分のレス) の一覧。スレをまたいで新しい順に並べる。
  const myPostRows = useMemo(() => {
    // 移行分はスレタイを持たないので、他で覚えているタイトルで補う (URL 直出しを避ける)。
    const titleByUrl = new Map<string, string>();
    for (const t of [...recentPostedThreads, ...recentOpenedThreads, ...favorites.threads]) {
      if (t.title && !titleByUrl.has(normalizeThreadUrl(t.threadUrl))) {
        titleByUrl.set(normalizeThreadUrl(t.threadUrl), t.title);
      }
    }
    const rows: (MyPostEntry & { threadUrl: string })[] = [];
    for (const [url, list] of Object.entries(myPosts)) {
      const fallback = titleByUrl.get(normalizeThreadUrl(url)) ?? "";
      for (const e of list) rows.push({ ...e, title: e.title || fallback, threadUrl: url });
    }
    // 移行分 (at=0) は日時が分からないので末尾へ落とし、その中はレス番号の大きい順。
    rows.sort((a, b) => (b.at - a.at) || (b.no - a.no));
    return rows;
  }, [myPosts, recentPostedThreads, recentOpenedThreads, favorites.threads]);

  // 絞り込み後の行。一括削除は「表示中のぶんだけ」を対象にするので、一覧の描画側だけ
  // でなくボタン側からも同じ結果を見られるようにしておく。
  const myPostVisibleRows = useMemo(() => {
    const q = postHistoryQuery.trim().toLowerCase();
    if (q === "") return myPostRows;
    return myPostRows.filter((r) => r.title.toLowerCase().includes(q) || r.body.toLowerCase().includes(q));
  }, [myPostRows, postHistoryQuery]);

  // 本文を持たない履歴 (旧形式からの移行分) を、SQLite のスレキャッシュから埋める。
  // キャッシュに残っていないスレはどうしようもないので、1 セッション 1 回だけ試す。
  const myPostBackfillTriedRef = useRef<Set<string>>(new Set());
  const backfillMyPostBodies = async () => {
    if (!isTauriRuntime()) return;
    const targets = new Map<string, number[]>();
    for (const [url, list] of Object.entries(myPostsRef.current)) {
      if (myPostBackfillTriedRef.current.has(url)) continue;
      const missing = list.filter((e) => e.body === "").map((e) => e.no);
      if (missing.length === 0) continue;
      targets.set(url, missing);
      if (targets.size >= MY_POST_BACKFILL_MAX_THREADS) break;
    }
    if (targets.size === 0) return;
    const filled = new Map<string, Map<number, string>>();
    for (const [url, nos] of targets) {
      myPostBackfillTriedRef.current.add(url);
      let json: string | null = null;
      try {
        json = await invoke<string | null>("load_thread_cache", { threadUrl: url });
      } catch (e) {
        console.warn("my post backfill: load_thread_cache failed", e);
        continue;
      }
      if (!json) continue;
      try {
        const rows = JSON.parse(json) as ThreadResponseItem[];
        const byNo = new Map<number, string>();
        for (const no of nos) {
          const hit = rows.find((r) => r.responseNo === no);
          if (!hit) continue;
          const text = responseHtmlToPlainText(hit.body || "").trim().slice(0, MY_POST_BODY_MAX_LEN);
          if (text !== "") byNo.set(no, text);
        }
        if (byNo.size > 0) filled.set(url, byNo);
      } catch (e) {
        console.warn("my post backfill: broken cache json", url, e);
      }
    }
    if (filled.size === 0) return;
    setMyPosts((prev) => {
      const next: MyPostsMap = { ...prev };
      let changed = false;
      for (const [url, byNo] of filled) {
        const list = next[url];
        if (!list) continue;
        next[url] = list.map((e) => {
          const text = e.body === "" ? byNo.get(e.no) : undefined;
          if (text === undefined) return e;
          changed = true;
          return { ...e, body: text };
        });
      }
      if (!changed) return prev;
      saveUiJson(MY_POSTS_KEY, JSON.stringify(next));
      return next;
    });
  };

  useEffect(() => {
    if (!postHistoryOpen) return;
    void backfillMyPostBodies();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [postHistoryOpen]);

  // 確認待ちのまま絞り込みを変えたり閉じたりすると、消す対象が変わってしまう。戻す。
  useEffect(() => {
    setMyPostClearArmed(false);
  }, [postHistoryOpen, postHistoryQuery]);

  const openMyPost = (row: { threadUrl: string; no: number; title: string }) => {
    const url = normalizeThreadUrl(row.threadUrl);
    pendingResponseJumpRef.current = { threadUrl: url, no: row.no };
    setResponseJumpRequest((v) => v + 1);
    openThreadInTab(url, row.title || url);
    setPostHistoryOpen(false);
    // dat 落ちや取得失敗でそのレスが載らないと飛び先が残り続け、後で同じスレを開いた
    // ときに勝手に飛んでしまう。待つのはやめる期限を切る。
    window.setTimeout(() => {
      const p = pendingResponseJumpRef.current;
      if (p && p.threadUrl === url && p.no === row.no) pendingResponseJumpRef.current = null;
    }, 15000);
  };

  // 手動で自分のレスにする。他の端末 (モバイル版など) から書いたレスは自動の照合に
  // 掛からないので、その分を後から足すための経路。日時はレスの投稿日時を使う
  // (書き込み履歴の並びが「印を付けた時刻」にならないように)。
  const addMyPostManually = (threadUrl: string, resp: { id: number; time: string; text: string }, title: string) => {
    const entry: MyPostEntry = {
      no: resp.id,
      at: parseResponsePostedAt(resp.time) ?? Date.now(),
      title,
      body: responseHtmlToPlainText(resp.text).trim().slice(0, MY_POST_BODY_MAX_LEN),
    };
    setMyPosts((prev) => {
      const list = prev[threadUrl] ?? [];
      const next = { ...prev, [threadUrl]: [...list.filter((e) => e.no !== entry.no), entry] };
      saveUiJson(MY_POSTS_KEY, JSON.stringify(next));
      return next;
    });
  };

  const removeMyPost = (threadUrl: string, no: number) => {
    setMyPosts((prev) => {
      const list = prev[threadUrl];
      if (!list) return prev;
      const kept = list.filter((e) => e.no !== no);
      const next = { ...prev };
      if (kept.length > 0) next[threadUrl] = kept;
      else delete next[threadUrl];
      saveUiJson(MY_POSTS_KEY, JSON.stringify(next));
      return next;
    });
  };

  // 書き込み履歴をまとめて消す。渡した行だけ落とすので、全件でも絞り込み結果でも同じ。
  const removeMyPostRows = (rows: { threadUrl: string; no: number }[]) => {
    if (rows.length === 0) return;
    const dropByUrl = new Map<string, Set<number>>();
    for (const r of rows) {
      const set = dropByUrl.get(r.threadUrl);
      if (set) set.add(r.no);
      else dropByUrl.set(r.threadUrl, new Set([r.no]));
    }
    setMyPosts((prev) => {
      const next: MyPostsMap = {};
      for (const [url, list] of Object.entries(prev)) {
        const drop = dropByUrl.get(url);
        const kept = drop ? list.filter((e) => !drop.has(e.no)) : list;
        // 全部消えたスレは丸ごと落とす (空配列を残すとファイルに溜まり続ける)。
        if (kept.length > 0) next[url] = kept;
      }
      saveUiJson(MY_POSTS_KEY, JSON.stringify(next));
      return next;
    });
  };

  const watchoiCountMap = (() => {
    const map = new Map<string, number>();
    for (const r of responseItems) {
      if (r.watchoi) map.set(r.watchoi, (map.get(r.watchoi) ?? 0) + 1);
    }
    return map;
  })();

  const compiledResponseCategories = useMemo(() => {
    const out: { keyword: string; color: string; match: (text: string) => boolean; highlightRegex: RegExp | null }[] = [];
    for (const c of threadCategories) {
      if (!c.enabled) continue;
      const matcher = buildThreadCategoryMatcher(c.keyword);
      if (!matcher) continue;
      const trimmed = c.keyword.trim();
      const reLiteral = trimmed.match(/^\/(.+)\/([a-z]*)$/i);
      let highlightRegex: RegExp | null = null;
      try {
        if (reLiteral) {
          const flagsBase = reLiteral[2];
          let flags = flagsBase;
          if (!flags.includes("g")) flags += "g";
          if (!flags.includes("i")) flags += "i";
          highlightRegex = new RegExp(reLiteral[1], flags);
        } else {
          highlightRegex = new RegExp(escapeRegExp(trimmed), "gi");
        }
      } catch (e) {
        console.warn("threadCategory: highlight regex build failed", c.keyword, e);
      }
      out.push({ keyword: c.keyword, color: c.color, match: matcher, highlightRegex });
    }
    return out;
  }, [threadCategories]);
  const responseCategoryMap = new Map<number, { keyword: string; color: string }[]>();
  const responseCategoryCounts = new Map<string, number>();
  if (compiledResponseCategories.length > 0) {
    for (const r of responseItems) {
      const plain = stripHtmlForMatch(r.text);
      const hits: { keyword: string; color: string }[] = [];
      for (const c of compiledResponseCategories) {
        if (c.match(plain)) {
          hits.push({ keyword: c.keyword, color: c.color });
          responseCategoryCounts.set(c.keyword, (responseCategoryCounts.get(c.keyword) ?? 0) + 1);
        }
      }
      if (hits.length > 0) responseCategoryMap.set(r.id, hits);
    }
  }
  const applyCategoryHighlights = (html: string, hits: { keyword: string; color: string }[] | undefined): string => {
    if (!hits || hits.length === 0) return html;
    let out = html;
    for (const hit of hits) {
      const compiled = compiledResponseCategories.find((c) => c.keyword === hit.keyword);
      if (!compiled?.highlightRegex) continue;
      const re = compiled.highlightRegex;
      const color = hit.color;
      out = out
        .split(/(<[^>]+>)/g)
        .map((part) => part.startsWith("<") ? part : part.replace(re, (m) => `<mark class="highlight-word hl-c-${color}">${m}</mark>`))
        .join("");
    }
    return out;
  };

  // 強調表示 (NGの逆): 有効なエントリを {value,color} に正規化 (本文/名前/IDをインラインで <mark>)
  const toHlActive = (list: (string | HlEntry)[]) =>
    list.filter((e) => !hlDisabled(e)).map((e) => ({ value: hlVal(e), color: hlColor(e) }));
  const hlWordEntries = toHlActive(highlightFilters.words);
  // スレ一覧のタイトル用: 各ワードの「スレタイ」トグルがオフのものは除外
  const hlTitleWordEntries = toHlActive(highlightFilters.words.filter((e) => !hlTitleOff(e)));
  const hlNameEntries = toHlActive(highlightFilters.names);
  const hlIdEntries = toHlActive(highlightFilters.ids);
  // Build back-reference map: responseNo → list of responseNos that reference it
  // ngChainRefMap は連鎖あぼーん用に範囲アンカー (>>1-100) を除いたもの。範囲を含めると
  // NG レスが 1 つ混ざるだけで広範囲に連鎖してしまう。
  const { backRefMap, ngChainRefMap } = useMemo(() => {
    const map = new Map<number, number[]>();
    const chainMap = new Map<number, number[]>();
    const addRef = (target: number, from: number, isRange = false) => {
      if (!map.has(target)) map.set(target, []);
      const arr = map.get(target)!;
      if (!arr.includes(from)) arr.push(from);
      if (isRange) return;
      if (!chainMap.has(target)) chainMap.set(target, []);
      const carr = chainMap.get(target)!;
      if (!carr.includes(from)) carr.push(from);
    };
    for (const r of responseItems) {
      // タグは空白にする。空文字で消すと「>>2<br>2万円」が >>22 に化ける
      const plain = decodeHtmlEntities(r.text.replace(/<[^>]+>/g, " "));
      // comma-separated >>N,M,... or >N,M,...
      for (const m of plain.matchAll(/>>?(\d+(?:[,、]\d+)+)/g)) {
        for (const n of m[1].split(/[,、]/)) addRef(Number(n), r.id);
      }
      // range >>N-M or >N-M
      for (const m of plain.matchAll(/>>?(\d+)-(\d+)/g)) {
        const s = Number(m[1]), e = Number(m[2]);
        for (let i = s; i <= e && i - s < 1000; i++) addRef(i, r.id, true);
      }
      // single >>N or >N
      for (const m of plain.matchAll(/>>?(\d+)(?![\d,、\-])/g)) {
        addRef(Number(m[1]), r.id);
      }
    }
    return { backRefMap: map, ngChainRefMap: chainMap };
  }, [responseItems]);

  // evalNg が見るのは ngFilters だけなので、依存はそれと各パスが読む設定で足りる。
  const { ngResultMap, ngReasonMap } = useMemo(() => {
    const map = new Map<number, NgMode>();
    // 隠した理由。あぼーんを「表示」で開いたときに 1 行で出す。モードがより強く
    // なったときだけ差し替えるので、出ている理由はいまのモードを決めたもの。
    const reasons = new Map<number, string>();
    const apply = (no: number, mode: NgMode, reason: string) => {
      const prev = map.get(no) ?? null;
      const next = strongerNgMode(prev, mode);
      if (next !== prev || !reasons.has(no)) reasons.set(no, reason);
      map.set(no, next);
    };
    // 1 パス目: エントリに直接一致したレス。「ID連鎖」付きワードに当たったレスの
    // ID / ワッチョイを集めておく (スレ内だけの一時的な連鎖で、NG リストには追加しない)。
    // 連鎖元のレス番号も持っておき、理由に「>>N と同じ ID」と出す。
    const chainIds = new Map<string, { mode: NgMode; from: number }>();
    const chainWatchois = new Map<string, { mode: NgMode; from: number }>();
    const addChain = (m: Map<string, { mode: NgMode; from: number }>, key: string, mode: NgMode, from: number) => {
      const cur = m.get(key);
      if (!cur) m.set(key, { mode, from });
      else if (strongerNgMode(cur.mode, mode) !== cur.mode) m.set(key, { mode, from });
    };
    for (const r of responseItems) {
      const { mode, chainMode, reason } = evalNg({ name: r.name, time: r.time, text: r.text, responseNo: r.id, isMine: myPostNos.has(r.id) });
      if (mode) apply(r.id, mode, reason ?? "NG");
      if (!chainMode) continue;
      const id = extractId(r.time);
      if (id && id !== "???") addChain(chainIds, id, chainMode, r.id);
      if (r.watchoi) addChain(chainWatchois, r.watchoi, chainMode, r.id);
    }
    // 2 パス目: 同じ ID / ワッチョイのレスにも同じモードを適用する (>>1 は除く)
    if (chainIds.size > 0 || chainWatchois.size > 0) {
      for (const r of responseItems) {
        if (r.id === 1 || myPostNos.has(r.id)) continue;
        const id = extractId(r.time);
        const byId = id ? chainIds.get(id) : undefined;
        const byWatchoi = r.watchoi ? chainWatchois.get(r.watchoi) : undefined;
        if (byId && byId.from !== r.id) apply(r.id, byId.mode, `ID連鎖 (>>${byId.from} と同じ ID)`);
        if (byWatchoi && byWatchoi.from !== r.id) apply(r.id, byWatchoi.mode, `ワッチョイ連鎖 (>>${byWatchoi.from} と同じワッチョイ)`);
      }
    }
    // 3 パス目: 連投 ID の自動 NG。スレ内でしきい値以上書いた ID のレスをまとめて NG に
    // する。ID は日替わりなので NG リストには登録せず、このスレの表示中だけ効かせる。
    // >>1 はスレの説明が入るので残す (ID連鎖・連鎖あぼーんと同じ扱い)。
    if (ngIdPostCount > 0) {
      const counts = new Map<string, number>();
      for (const r of responseItems) {
        const id = extractId(r.time);
        if (id && id !== "???") counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      for (const r of responseItems) {
        if (r.id === 1 || myPostNos.has(r.id)) continue;
        const id = extractId(r.time);
        if (!id || id === "???") continue;
        const count = counts.get(id) ?? 0;
        if (count < ngIdPostCount) continue;
        apply(r.id, ngIdPostCountMode, `連投ID (このスレで ${count} 回)`);
      }
    }
    // 3.5 パス目: 同じ本文の連投 (ID を変えて同じ文を貼る荒らし) と、同じ文字の繰り返しばかりの
    // 長文。ID 連投と同じく NG リストには入れず、このスレの表示中だけ効かせる。
    if (ngDupBodyMode) {
      for (const no of findDupBodyResponses(responseItems)) {
        if (myPostNos.has(no)) continue;
        apply(no, ngDupBodyMode, "同じ本文の連投・同じ文字の繰り返し");
      }
    }
    // 4 パス目: NG レスへの返信の連鎖。NG (非表示 / あぼーん) になったレスへ安価を打った
    // レスも NG にする。responseItems は昇順なので、返信の返信にも順に波及する。
    // >>1 への安価は対象外 (スレ主のレスが NG だと全レスが消えてしまうため)。
    if (ngChainReplies) {
      for (const r of responseItems) {
        if (r.id === 1) continue;
        const mode = map.get(r.id);
        if (mode !== "hide" && mode !== "abone") continue;
        for (const from of ngChainRefMap.get(r.id) ?? []) {
          if (from === r.id || from === 1 || myPostNos.has(from)) continue;
          apply(from, ngChainRepliesMode, `NGレスへの返信 (>>${r.id})`);
        }
      }
    }
    return { ngResultMap: map, ngReasonMap: reasons };
  }, [responseItems, ngFilters, ngChainReplies, ngChainRepliesMode, ngChainRefMap, ngIdPostCount, ngIdPostCountMode, ngDupBodyMode, myPostNos]);
  const ngFilteredCount = ngResultMap.size;
  // あぼーん指定で、まだ「表示」で開いていないレス。本文欄とポップアップで中身を伏せる。
  const isAboneMasked = (responseNo: number): boolean =>
    ngResultMap.get(responseNo) === "abone" && !aboneRevealed.has(responseNo);

  // スレッド窓に出ていないレス (NG 非表示 / 手で開いていない曖昧NG)。
  // あぼーんは枠が残るので「出ている」扱いで、中身だけ伏せる。
  const isResponseDisplayHidden = (responseNo: number): boolean => {
    if (ngResultMap.get(responseNo) === "hide") return true;
    return ngAiHiddenMap.has(responseNo) && !ngAiRevealed.has(responseNo);
  };
  // ▼N の数とポップアップの中身に使う逆参照。スレッド窓で見えないレスからの安価は
  // 数にも入れない。入れていたので、▼ を通すと NG にしたレスの本文が読めていた。
  // backRefMap 自体は絞らない — ngChainRefMap と同じ useMemo で作っていて
  // ngResultMap がそれに依存しているため、ここで絞ると連鎖 NG が壊れる。
  const displayBackRefMap = useMemo(() => {
    const map = new Map<number, number[]>();
    for (const [target, froms] of backRefMap) {
      const shown = froms.filter((from) => !isResponseDisplayHidden(from));
      if (shown.length > 0) map.set(target, shown);
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backRefMap, ngResultMap, ngAiHiddenMap, ngAiRevealed]);

  // 折りたたみ対象のレスと、その実測値 (「続きを読む」のラベルに出す)。
  // しきい値は「以上」。レス数が多いスレでも毎描画で数えないよう memo に閉じ込める。
  const longResponseMap = useMemo(() => {
    const map = new Map<number, { lines: number; chars: number }>();
    if (!collapseLongEnabled) return map;
    if (collapseLongLines <= 0 && collapseLongChars <= 0) return map;
    for (const r of responseItems) {
      const m = measureResponseBody(r.text);
      const byLines = collapseLongLines > 0 && m.lines >= collapseLongLines;
      const byChars = collapseLongChars > 0 && m.chars >= collapseLongChars;
      if (byLines || byChars) map.set(r.id, m);
    }
    return map;
  }, [responseItems, collapseLongEnabled, collapseLongLines, collapseLongChars]);
  const collapsePreviewLines = collapseLongLines > 0 ? collapseLongLines : COLLAPSE_PREVIEW_LINES_DEFAULT;

  // レス番はスレごとの連番なので、スレを切り替えたら展開状態を持ち越さない
  useEffect(() => {
    setExpandedLongResponses((prev) => (prev.size === 0 ? prev : new Set()));
  }, [threadUrl]);

  const toggleLongResponse = (responseNo: number) => {
    setExpandedLongResponses((prev) => {
      const next = new Set(prev);
      if (next.has(responseNo)) next.delete(responseNo);
      else next.add(responseNo);
      return next;
    });
  };

  const responseMatchesSearch = (r: (typeof responseItems)[number], query: string) => {
    const q = query.toLowerCase();
    const plainText = decodeHtmlEntities(r.text.replace(/<[^>]+>/g, "")).toLowerCase();
    return plainText.includes(q) || r.name.toLowerCase().includes(q) || r.time.toLowerCase().includes(q);
  };

  const visibleResponseItems = responseItems.filter((r) => {
    const ngResult = ngResultMap.get(r.id);
    if (ngResult === "hide") return false;
    if (threadCategoryFilter) {
      const cats = responseCategoryMap.get(r.id);
      if (!cats || !cats.some((c) => c.keyword === threadCategoryFilter)) return false;
    }
    if (responseSearchFilters) {
      if (!responseMatchesSearch(r, responseSearchQuery)) return false;
    }
    if (responseLinkFilter === "mine") {
      if (!myPostNos.has(r.id)) return false;
    } else if (responseLinkFilter === "hot") {
      if ((displayBackRefMap.get(r.id)?.length ?? 0) < hotResponseThreshold) return false;
    } else if (responseLinkFilter) {
      const plain = r.text.replace(/<[^>]+>/g, "");
      const urlRe = /(?:https?:\/\/|ttps?:\/\/|ps:\/\/|s:\/\/|(?<![a-zA-Z]):\/\/)[^\s<>&"\u0080-\uFFFF]+|(?<!\S)(?:[a-zA-Z0-9][-a-zA-Z0-9]*\.)+[a-zA-Z]{2,}\/[^\s<>&"\u0080-\uFFFF]+/gi;
      const imageRe = /\.(?:jpg|jpeg|png|gif|webp)(?:\?|$)/i;
      const videoRe = /\.(?:mp4|webm|mov)(?:\?|$)|youtu\.?be|nicovideo|nico\.ms/i;
      const urls = plain.match(urlRe) || [];
      if (responseLinkFilter === "image") {
        if (!urls.some((u) => imageRe.test(u) || bareImgurImageUrlFromText(u) || imgurAlbumKeyFromText(u))) return false;
      } else if (responseLinkFilter === "video") {
        if (!urls.some((u) => videoRe.test(u))) return false;
      } else if (responseLinkFilter === "link") {
        if (!urls.some((u) => !imageRe.test(u) && !videoRe.test(u) && !bareImgurImageUrlFromText(u) && !imgurAlbumKeyFromText(u))) return false;
      }
    }
    return true;
  });
  // ジャンプモードで飛び先になるレス番号 (表示中のレスのうち検索語に一致するもの)
  const responseSearchJumpNos = responseSearchMode === "jump" && responseSearchQuery
    ? visibleResponseItems.filter((r) => responseMatchesSearch(r, responseSearchQuery)).map((r) => r.id)
    : [];
  // 次 (+1) / 前 (-1) の一致レスへ飛ぶ。まだ飛んでいなければ今の表示位置から探し、端まで行ったら反対の端へ回る
  // `from` を渡すとそのレスの次から探す (文字を選んで F: 選んだレス自体はもう見ているので飛ばす)
  const jumpToResponseSearchMatch = (dir: 1 | -1, from?: number) => {
    const nos = responseSearchJumpNos;
    if (nos.length === 0) {
      setStatus(`「${responseSearchQuery}」に一致するレスはありません`);
      return;
    }
    let target: number | undefined;
    if (dir === 1) {
      const base = from ?? responseSearchJumpNo ?? getVisibleResponseNo() - 1;
      target = nos.find((no) => no > base) ?? nos[0];
    } else {
      const base = responseSearchJumpNo ?? getVisibleResponseNo();
      target = [...nos].reverse().find((no) => no < base) ?? nos[nos.length - 1];
    }
    setResponseSearchJumpNo(target);
    selectResponseAndScroll(target);
  };
  // keydown のハンドラは描画ごとに作り直さないので、最新の一致一覧で飛べるよう ref 越しに呼ぶ
  const jumpToResponseSearchMatchRef = useRef(jumpToResponseSearchMatch);
  jumpToResponseSearchMatchRef.current = jumpToResponseSearchMatch;
  // 文字を選んで F で検索語を入れたとき、一致一覧が新しい語で描画されてから最初の一致へ飛ぶ
  useEffect(() => {
    const pending = pendingSearchJumpRef.current;
    if (!pending || pending.word !== responseSearchQuery || responseSearchMode !== "jump") return;
    pendingSearchJumpRef.current = null;
    jumpToResponseSearchMatch(1, pending.from);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [responseSearchQuery, responseSearchMode]);
  const activeResponse = visibleResponseItems.find((r) => r.id === selectedResponse) ?? visibleResponseItems[0];
  // 現在表示中スレの「ここまで読んだ」マーカー位置
  const currentReadMarker: number | null =
    readMarker[getBoardUrlFromThreadUrl(threadUrl)]?.[getThreadKeyFromThreadUrl(threadUrl)] ?? null;
  const selectedResponseLabel = activeResponse ? `#${activeResponse.id}` : "-";
  // 区切り線 (「ここから新着」「ここまで読んだ」) を出すレス。起点のレスそのものが
  // NG 非表示・レス検索・カテゴリ絞り込みで一覧から消えると、レス番の完全一致では
  // どこにも出せず線が丸ごと消えていた (新着の先頭が NG だと「ここから新着」が
  // 出ないという報告)。New ボタンの着地 (id >= 起点の最初) と同じ基準に揃える。
  const firstNewVisibleId: number | null = newResponseStart === null
    ? null
    : (visibleResponseItems.find((r) => r.id >= newResponseStart)?.id ?? null);
  // 「ここまで読んだ」は起点のレスの後ろに出す線なので、消えているときは
  // 「マーカー以下で最後に残っているレス」の後ろに出す。
  const readMarkerAfterId: number | null = currentReadMarker === null
    ? null
    : (visibleResponseItems.reduce<number | null>(
        (acc, r) => (r.id <= currentReadMarker ? r.id : acc),
        null,
      ));
  // レス行のダブルクリック。設定で「引用して書き込み」と「ここまで読んだに設定」を切り替える。
  // マーカー側は右クリックメニューと同じトグルなので、誤爆しても同じ操作で取り消せる。
  const onResponseDoubleClick = (no: number) => {
    if (isShortcutDisabled("dblclick-quote")) return;
    if (dblClickAction === "read-marker") {
      // ダブルクリックはブラウザ既定で単語を選択する (本文の右の余白を叩くと行末の
      // 改行部分が帯状に反転して残る)。引用側は書き込み窓が前に出るので目立たないが、
      // マーカー側はその場に居続けるため、選択を消してから設定する。
      window.getSelection()?.removeAllRanges();
      const boardUrl = getBoardUrlFromThreadUrl(threadUrl);
      const threadKey = getThreadKeyFromThreadUrl(threadUrl);
      if (currentReadMarker === no) {
        setReadMarkerForThread(boardUrl, threadKey, null);
        setStatus(`「ここまで読んだ」を解除: #${no}`);
      } else {
        setReadMarkerForThread(boardUrl, threadKey, no);
        setStatus(`「ここまで読んだ」を設定: #${no}`);
      }
      return;
    }
    appendComposeQuote(`>>${no}`);
  };

  // Collect images with their response numbers for the image gallery pane
  const galleryImages = useMemo(() => {
    const items: { url: string; responseNo: number }[] = [];
    for (const r of fetchedResponses) {
      if (getNgResult({ name: r.name || "", time: r.dateAndId || "", text: r.body || "", responseNo: r.responseNo, isMine: myPostNos.has(r.responseNo) })) continue;
      for (const url of extractImageUrls(r.body || "")) {
        items.push({ url, responseNo: r.responseNo });
      }
    }
    return items;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchedResponses, ngFilters, myPostNos]);

  // 画像一覧サブペインにも本文と同じサイズ制限を掛ける。
  // HEAD の結果は本文側 (imageSizeCacheRef) と共有するので、同じ URL へ二重にリクエストしない。
  // 一覧を閉じている間や制限が 0 のとき、自動読み込みを切っているときは何も送らない。
  useEffect(() => {
    if (!imageGalleryOpen || imageSizeLimit <= 0 || !thumbAutoLoadEnabled) return;
    let cancelled = false;
    const cache = imageSizeCacheRef.current;
    for (const { url } of galleryImages) {
      let sizePromise = cache.get(url);
      if (!sizePromise) {
        sizePromise = fetch(url, { method: "HEAD" }).then((res) => {
          const cl = res.headers.get("content-length");
          return cl ? parseInt(cl, 10) : null;
        }).catch((err) => {
          console.warn("image size check failed", url, err);
          return null;
        });
        cache.set(url, sizePromise);
      }
      void sizePromise.then((size) => {
        if (cancelled) return;
        setImageSizeMap((prev) => (url in prev && prev[url] === size ? prev : { ...prev, [url]: size }));
      }).catch((e) => console.warn("image size check failed", e));
    }
    return () => { cancelled = true; };
  }, [imageGalleryOpen, imageSizeLimit, galleryImages, thumbAutoLoadEnabled]);

  // OGP リンクカードの非同期取得 & 埋め込み。トグル ON 時のみ、IntersectionObserver で
  // 画面に入ったスロットだけ取得する (スレ内の全 URL へ一斉に通信しない)。
  // 取得結果は ogpCacheRef にキャッシュし、再レンダーで作り直されたスロットは即座に再充填する。
  useEffect(() => {
    if (!ogpCardsEnabled && !tweetCardsEnabled) return;
    const container = responseScrollRef.current;
    if (!container) return;

    const fetchTweet = (url: string): Promise<TweetCardData | null> => {
      const cache = tweetCacheRef.current;
      if (cache.has(url)) return Promise.resolve(cache.get(url) ?? null);
      const inflight = tweetInflightRef.current;
      const existing = inflight.get(url);
      if (existing) return existing;
      if (!isTauriRuntime()) return Promise.resolve(null);
      const p = invoke<TweetCardData>("fetch_tweet_card", { url })
        .then((card) => {
          cache.set(url, card);
          return card;
        })
        .catch((err) => {
          // 削除済み・非公開ポストはここに来る (素リンク表示のままにする)
          console.warn("fetch_tweet_card failed", url, err);
          cache.set(url, null);
          return null;
        })
        .finally(() => {
          inflight.delete(url);
        });
      inflight.set(url, p);
      return p;
    };

    const fetchCard = (url: string): Promise<OgpCardData | null> => {
      const cache = ogpCacheRef.current;
      if (cache.has(url)) return Promise.resolve(cache.get(url) ?? null);
      const inflight = ogpInflightRef.current;
      const existing = inflight.get(url);
      if (existing) return existing;
      if (!isTauriRuntime()) return Promise.resolve(null);
      const p = invoke<OgpCardData>("fetch_ogp_card", { url })
        .then((card) => {
          cache.set(url, card);
          return card;
        })
        .catch((err) => {
          console.warn("fetch_ogp_card failed", url, err);
          cache.set(url, null);
          return null;
        })
        .finally(() => {
          inflight.delete(url);
        });
      inflight.set(url, p);
      return p;
    };

    const fillSlot = (slot: HTMLElement, card: OgpCardData | null) => {
      if (card && ogpCardHasContent(card)) {
        slot.innerHTML = buildOgpCardHtml(card);
        slot.dataset.ogpState = "done";
      } else {
        slot.dataset.ogpState = "empty";
      }
    };

    const io = new IntersectionObserver(
      (entries, obs) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const slot = entry.target as HTMLElement;
          obs.unobserve(slot);
          if (slot.dataset.ogpState) continue;
          const url = slot.dataset.ogpUrl;
          if (!url) { slot.dataset.ogpState = "empty"; continue; }
          slot.dataset.ogpState = "loading";
          if (slot.dataset.tweetId) {
            void fetchTweet(url).then((card) => {
              // 再レンダーでノードが差し替わっている可能性があるので生存確認
              if (!slot.isConnected) return;
              if (card) {
                slot.innerHTML = buildTweetCardHtml(card);
                slot.dataset.ogpState = "done";
                return;
              }
              // 削除済み・非公開・取得失敗時は通常の OGP カードにフォールバックする。
              // OGP カード自体が OFF なら素リンクのまま (スロットは非表示)。
              if (!ogpCardsEnabled) {
                slot.dataset.ogpState = "empty";
                return;
              }
              void fetchCard(url).then((ogp) => {
                if (slot.isConnected) fillSlot(slot, ogp);
              });
            });
            continue;
          }
          void fetchCard(url).then((card) => {
            // 再レンダーでノードが差し替わっている可能性があるので生存確認
            if (slot.isConnected) fillSlot(slot, card);
          });
        }
      },
      { root: container, rootMargin: "200px" }
    );

    container.querySelectorAll<HTMLElement>(".ogp-card-slot").forEach((slot) => {
      if (!slot.dataset.ogpState) io.observe(slot);
    });

    return () => io.disconnect();
  }, [ogpCardsEnabled, tweetCardsEnabled, ogpDomainFilters, visibleResponseItems, responseSearchQuery, youtubeThumbsEnabled, imageSizeLimit, threadCategoryPanelOpen]);

  const handlePopupChainOver = (ev: ReactMouseEvent, nestedLevel?: number) => {
    if (isTouchMode()) return;
    openPopupChainFrom(ev.target as HTMLElement, nestedLevel);
  };
  // ポップアップの中のアンカー / ▼N / ID をタップでもたどれるようにする。
  const handlePopupChainClick = (ev: ReactMouseEvent, nestedLevel?: number) => {
    handlePopupImageClick(ev);
    if (!isTouchMode()) {
      const b = (ev.target as HTMLElement).closest<HTMLElement>(".popup-back-ref");
      if (b) openReplyTree(Number(b.getAttribute("data-back-ref-target")), b.getBoundingClientRect());
      return;
    }
    openPopupChainFrom(ev.target as HTMLElement, nestedLevel);
  };
  const openPopupChainFrom = (t: HTMLElement, nestedLevel?: number) => {
    const pushNested = (rect: DOMRect, responseIds: number[]) => {
      if (nestedLevel === undefined) {
        setNestedPopups([{ x: rect.left, y: rect.bottom + 1, anchorTop: rect.top, responseIds, z: allocatePopupZ() }]);
      } else {
        setNestedPopups((prev) => {
          const head = prev.slice(0, nestedLevel + 1);
          const last = head[head.length - 1];
          if (last && last.responseIds.length === responseIds.length && last.responseIds.every((v, j) => v === responseIds[j])) return head;
          return [...head, { x: rect.left, y: rect.bottom + 1, anchorTop: rect.top, responseIds, z: allocatePopupZ() }];
        });
      }
    };
    const a = t.closest<HTMLElement>(".anchor-ref");
    if (a) {
      const ids = getAnchorIds(a).filter((id) => responseItems.some((r) => r.id === id));
      if (ids.length > 0) pushNested(a.getBoundingClientRect(), ids);
      return;
    }
    const b = t.closest<HTMLElement>(".popup-back-ref");
    if (b) {
      const target = Number(b.getAttribute("data-back-ref-target"));
      const refs = displayBackRefMap.get(target);
      if (refs && refs.length > 0) pushNested(b.getBoundingClientRect(), refs);
      return;
    }
    const idEl = t.closest<HTMLElement>(".popup-id-trigger");
    if (idEl) {
      if (!idPopupEnabled) return;
      if (idPopupCloseTimer.current) { clearTimeout(idPopupCloseTimer.current); idPopupCloseTimer.current = null; }
      const id = idEl.getAttribute("data-popup-id") || "";
      if (id) {
        const rect = idEl.getBoundingClientRect();
        const right = fitIdPopupRight(rect);
        setIdPopup({ right, y: rect.bottom + 2, anchorTop: rect.top, id, z: allocatePopupZ() });
      }
    }
  };

  const handlePopupChainOut = (ev: ReactMouseEvent, nestedLevel?: number) => {
    if (isTouchMode()) return;
    const t = ev.target as HTMLElement;
    const leftAnchor = !!t.closest(".anchor-ref") || !!t.closest(".popup-back-ref");
    const leftId = !!t.closest(".popup-id-trigger");
    if (!leftAnchor && !leftId) return;
    const next = ev.relatedTarget as HTMLElement | null;
    if (trimPopupsOnLeave(next, popupZOf(t) ?? 0)) return;
    if (leftAnchor) {
      if (nestedLevel === undefined) setNestedPopups([]);
      else setNestedPopups((prev) => prev.slice(0, nestedLevel + 1));
    }
    if (leftId) {
      if (idPopupCloseTimer.current) clearTimeout(idPopupCloseTimer.current);
      idPopupCloseTimer.current = setTimeout(() => setIdPopup(null), 80);
    }
  };

  // キーボード (←/→) からレスの参照関係をポップアップする。
  // マウスのホバーと違って「どのレスを起点にしたか」が画面に出ないので、起点は選択中の
  // レスに固定し、ポップアップもその行に合わせて出す。行が表示範囲の外にあると rect が
  // ペインの外を指して変な位置に出るため、先に行を上端へ寄せてから位置を取り直す。
  const popupRefsOfSelected = (dir: "incoming" | "outgoing") => {
    const container = responseScrollRef.current;
    if (!container) return;
    const row = container.querySelector<HTMLElement>(`[data-response-no="${selectedResponse}"]`);
    if (!row) return;
    const cRect = container.getBoundingClientRect();
    let rect = row.getBoundingClientRect();
    if (rect.bottom <= cRect.top || rect.top >= cRect.bottom) {
      container.scrollTop += rect.top - cRect.top;
      rect = row.getBoundingClientRect();
    }
    // 出しっぱなしのポップアップ (ホバーで開いた分も含む) を畳んでから開き直す。
    // 同じ tick なので、この後の set がそのまま新しいポップアップになる。
    closeAllPopups();
    if (dir === "incoming") {
      const refs = displayBackRefMap.get(selectedResponse);
      if (!refs || refs.length === 0) return;
      setBackRefPopup({ x: rect.left, y: rect.top - 4, anchorTop: rect.top, anchorBottom: rect.bottom, responseIds: refs, z: allocatePopupZ() });
      return;
    }
    // 順参照は backRefMap の逆引きが無いので、行の中の .anchor-ref をそのまま拾う。
    // 範囲 (>>1-5) や連番 (>>1,2) も getAnchorIds が展開してくれる。
    const ids: number[] = [];
    for (const a of row.querySelectorAll<HTMLElement>(".anchor-ref")) {
      for (const id of getAnchorIds(a)) {
        if (!ids.includes(id) && responseItems.some((r) => r.id === id)) ids.push(id);
      }
    }
    if (ids.length === 0) return;
    const popupWidth = Math.min(620, window.innerWidth - 24);
    const x = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8));
    setAnchorPopup({ x, y: rect.bottom + 1, anchorTop: rect.top, responseIds: ids, z: allocatePopupZ() });
  };

  // 複数にアンカーしているレスは、最初の相手を親とみなす。
  const replyTreeParentOf = (no: number): number | undefined => {
    const resp = responseItems.find((r) => r.id === no);
    if (!resp) return undefined;
    // <br> を空文字で消すと「>>2<br>2万円」が >>22 に化けるので、空白にする
    const plain = decodeHtmlEntities(resp.text.replace(/<[^>]+>/g, " "));
    for (const m of plain.matchAll(/>>?(\d+(?:[,、\-]\d+)*)/g)) {
      for (const n of m[1].split(/[,、-]/).map(Number)) {
        if (n < no && responseItems.some((r) => r.id === n)) return n;
      }
    }
    return undefined;
  };
  const replyTreeOf = (focusNo: number) =>
    buildReplyTree(focusNo, replyTreeParentOf, (no) => backRefMap.get(no) ?? [], isResponseDisplayHidden);
  const openReplyTree = (focusNo: number, rect: { left: number; top: number; bottom: number }) => {
    closeAllPopups();
    if (replyTreeOf(focusNo).rows.length <= 1) {
      setStatus(`>>${focusNo} には、つながりのあるレスがありません`);
      return;
    }
    setTreePopup({ x: rect.left, anchorTop: rect.top, anchorBottom: rect.bottom, focusNo, z: allocatePopupZ() });
  };
  // 開いたときに起点のレスが見えるようにする (親が長いと下に隠れる)
  useEffect(() => {
    if (!treePopup) return;
    const box = treePopupScrollRef.current;
    const row = box?.querySelector<HTMLElement>(".reply-tree-focus");
    if (!box || !row) return;
    const over = row.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom;
    if (over > 0) box.scrollTop = row.getBoundingClientRect().top - box.getBoundingClientRect().top - 24;
  }, [treePopup]);
  // 番号だけで起点を持っているので、別のスレに移ったら閉じる
  useEffect(() => { setTreePopup(null); }, [activeThreadUrl]);

  const renderPopupHeader = (resp: typeof responseItems[number]) => {
    // あぼーん指定のレスは、ポップアップでも本文欄と同じく中身を伏せる (「表示」で開いたものは出す)
    const abone = isAboneMasked(resp.id);
    const id = abone ? null : extractId(resp.time);
    const date = abone ? ABONE_TEXT : formatResponseDate(resp.time);
    const refs = displayBackRefMap.get(resp.id);
    return (
      <div className="anchor-popup-header">
        <span
          className="response-viewer-no"
          onClick={(e) => onResponseNoClick(e, resp.id, { fromPopup: true })}
        >
          {resp.id}
        </span>{" "}
        {abone ? ABONE_TEXT : resp.name}{" "}
        {!abone && showResponseMail && resp.mail !== "" ? (
          <span className="response-mail">[{resp.mail}]</span>
        ) : null}
        <time>{date}</time>
        {id ? (
          <span
            className="response-id-cell popup-id-trigger"
            data-popup-id={id}
            style={idColorEnabled ? { color: getIdColor(id, darkMode), marginLeft: 6 } : { marginLeft: 6 }}
          >
            ID:{id}
          </span>
        ) : null}
        {refs && refs.length > 0 ? (
          <span className="back-ref-trigger popup-back-ref" data-back-ref-target={resp.id}>
            ▼{refs.length}
          </span>
        ) : null}
      </div>
    );
  };

  // タッチ操作ではポップアップが自分では閉じないので、明示的な閉じる手段を出す。
  const renderPopupTouchBar = () => (
    <div className="popup-touch-bar">
      <button type="button" className="popup-touch-close" onClick={(e) => { e.stopPropagation(); closeAllPopups(); }}>
        閉じる
      </button>
    </div>
  );

  // ポップアップ (アンカー / 逆参照 / ID) の本文。あぼーん指定のレスは中身を出さず、
  // NG モードが「画像」のレスは本文欄と同じく画像だけ落とす (以前は画像が出ていた)。
  // NG 非表示と曖昧NGのレスはポップアップの一覧自体から外してある。
  const renderPopupBody = (resp: typeof responseItems[number]) =>
    isAboneMasked(resp.id)
      ? <div className="anchor-popup-body abone-body">{ABONE_TEXT}</div>
      : <div className="anchor-popup-body" dangerouslySetInnerHTML={renderResponseBody(resp.text, { hideImages: ngResultMap.get(resp.id) === "hide-images", youtubeThumbs: youtubeThumbsEnabled, thumbAutoLoad: thumbAutoLoadEnabled, knownIds: idCountMap, idColor: idColorEnabled, darkMode, imgurAlbums, imgurAlbumsRevealed })} />;

  const goFromLocationInput = () => {
    const next = rewrite5chNet(locationInput.trim());
    if (!next) return;
    if (next !== locationInput.trim()) setLocationInput(next);
    // スレ URL ならスレ一覧ではなくタブで開く。bbspink.com 系や bbspink.org/ex0ch/ は
    // ホストが 5ch.io でなく、ex0ch は test/read.cgi がパス途中に出るので、ホストと
    // パス先頭を固定した判定では外れてスレ URL が板 URL として扱われてしまう
    // (board だけ取れて板のスレ一覧が読み込まれ、スレが開かない)。マウントパス対応の
    // parseThreadPath で判定し、URL も正規化して一覧から開いたタブと同一視させる
    // (末尾の l50 や 1-100 付きの URL で別タブになるのも防げる)。
    const parsedThreadPath = parseThreadPath(next);
    if (parsedThreadPath) {
      openThreadInTab(normalizeThreadUrl(next), `${parsedThreadPath.board}/${parsedThreadPath.key}`, { jumpToNo: parseThreadResponseNo(next) });
      return;
    }
    applyLocationToThread();
    void fetchThreadListFromCurrent(next);
  };

  const refreshByLocationInput = () => {
    const raw = locationInput.trim();
    const next = rewrite5chNet(raw);
    if (!next) return;
    if (next !== raw) setLocationInput(next);

    let pathname = "";
    try {
      pathname = new URL(next, "https://dummy").pathname;
    } catch {
      return;
    }
    const isThreadUrl = /\/test\/read\.cgi\/[^/]+\/[^/]+/.test(pathname);
    if (isThreadUrl) {
      setThreadUrl(next);
      const parts = next.replace(/\/+$/, "").split("/");
      const board = parts[parts.length - 2] || "";
      const key = parts[parts.length - 1] || "";
      const title = board && key ? `${board}/${key}` : next;
      // 今のタブのスレを F5 / Ctrl+R で開き直すのは新着取得と同じ扱いにする。
      // openThreadInTab が isRefresh 付きで取得するので、ここでは重ねて取得しない。
      // 以前は isRefresh なしの取得も並べて走らせていたため、新着 0 件でも
      // 「ここから新着」が消えずに残っていた。線は取得が終わるまで出さない。
      if (threadTabs[activeTabIndex]?.threadUrl === next) {
        setNewResponseStart(null);
        openThreadInTab(next, title);
        return;
      }
      openThreadInTab(next, title);
      void fetchResponsesFromCurrent(next, { keepSelection: true });
      return;
    }
    setThreadUrl(next);
    void fetchThreadListFromCurrent(next);
  };

  const onLocationInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    goFromLocationInput();
  };

  const searchHistoryRef = useRef({ thread: threadSearchHistory, response: responseSearchHistory });
  searchHistoryRef.current = { thread: threadSearchHistory, response: responseSearchHistory };
  const persistSearchHistory = (thread: string[], response: string[]) => {
    saveUiJson(SEARCH_HISTORY_KEY, JSON.stringify({ thread, response }));
  };
  const addSearchHistory = (type: "thread" | "response", word: string) => {
    const trimmed = word.trim();
    if (!trimmed) return;
    if (type === "thread") {
      setThreadSearchHistory((prev) => {
        const next = [trimmed, ...prev.filter((w) => w !== trimmed)].slice(0, MAX_SEARCH_HISTORY);
        persistSearchHistory(next, searchHistoryRef.current.response);
        return next;
      });
    } else {
      setResponseSearchHistory((prev) => {
        const next = [trimmed, ...prev.filter((w) => w !== trimmed)].slice(0, MAX_SEARCH_HISTORY);
        persistSearchHistory(searchHistoryRef.current.thread, next);
        return next;
      });
    }
  };
  const removeSearchHistory = (type: "thread" | "response", word: string) => {
    if (type === "thread") {
      setThreadSearchHistory((prev) => {
        const next = prev.filter((w) => w !== word);
        persistSearchHistory(next, searchHistoryRef.current.response);
        return next;
      });
    } else {
      setResponseSearchHistory((prev) => {
        const next = prev.filter((w) => w !== word);
        persistSearchHistory(searchHistoryRef.current.thread, next);
        return next;
      });
    }
  };

  const onThreadContextMenu = (e: ReactMouseEvent, threadId: number) => {
    e.preventDefault();
    const p = clampMenuPosition(e.clientX, e.clientY, 180, 176);
    setThreadMenu({ x: p.x, y: p.y, threadId });
    setResponseMenu(null);
  };
  const hideThreadTitlePopup = () => {
    if (threadTitleHoverTimerRef.current) {
      clearTimeout(threadTitleHoverTimerRef.current);
      threadTitleHoverTimerRef.current = null;
    }
    setThreadTitlePopup(null);
  };
  const onThreadTitleMouseEnter = (event: ReactMouseEvent<HTMLTableCellElement>, title: string) => {
    if (isTouchMode()) return;
    const cell = event.currentTarget;
    // 「…」で切れている行だけ出す。全部見えているスレでポップアップが出ると邪魔なだけなので。
    // (.thread-title-cell は max-width:0 + ellipsis なので、溢れていれば scrollWidth が勝つ)
    if (cell.scrollWidth <= cell.clientWidth) return;
    hideThreadTitlePopup();
    const rect = cell.getBoundingClientRect();
    const popupWidth = Math.min(720, Math.max(320, Math.floor(window.innerWidth * 0.6)));
    const p = clampMenuPosition(rect.left, rect.bottom + 2, popupWidth, 100);
    threadTitleHoverTimerRef.current = setTimeout(() => {
      setThreadTitlePopup({ x: p.x, y: p.y, title: decodeHtmlEntities(title) });
      threadTitleHoverTimerRef.current = null;
    }, 200);
  };
  const onThreadTitleMouseLeave = () => {
    hideThreadTitlePopup();
  };

  const onResponseNoClick = (e: ReactMouseEvent, responseId: number, opts?: { fromPopup?: boolean }) => {
    e.stopPropagation();
    // メニュー (z-index 50) はポップアップ (59〜) より下にいるので、ポップアップ越しに
    // 開くと隠れてしまう。番号を押した時点で操作対象は決まっているので先に畳む。
    if (opts?.fromPopup) closeAllPopups();
    setSelectedResponse(responseId);
    const p = clampMenuPosition(e.clientX, e.clientY, 240, 400);
    setResponseMenu({ x: p.x, y: p.y, responseId, fromPopup: opts?.fromPopup });
    setThreadMenu(null);
  };

  // 各メニューを実測サイズで再クランプ — 項目数が多く画面外にはみ出す場合に内側へ寄せる
  useMenuReclamp(responseMenu, setResponseMenu, responseMenuRef);
  useMenuReclamp(threadMenu, setThreadMenu, threadMenuRef);
  useMenuReclamp(tabMenu, setTabMenu, tabMenuRef);
  useMenuReclamp(tabList, setTabList, tabListRef);
  useMenuReclamp(favBoardMenu, setFavBoardMenu, favBoardMenuRef);
  useMenuReclamp(watchoiMenu, setWatchoiMenu, watchoiMenuRef);
  useMenuReclamp(idMenu, setIdMenu, idMenuRef);
  useMenuReclamp(beMenu, setBeMenu, beMenuRef);
  useMenuReclamp(imageContextMenu, setImageContextMenu, imageContextMenuRef);
  useMenuReclamp(youtubeContextMenu, setYoutubeContextMenu, youtubeContextMenuRef);
  useMenuReclamp(searchHistoryMenu, setSearchHistoryMenu, searchHistoryMenuRef);
  useMenuReclamp(recentThreadMenu, setRecentThreadMenu, recentThreadMenuRef);

  const markThreadRead = (threadId: number, value: boolean) => {
    setThreadReadMap((prev) => ({ ...prev, [threadId]: value }));
    setThreadMenu(null);
  };

  const copyThreadUrl = async (threadId: number) => {
    const target = threadItems.find((t) => t.id === threadId);
    if (!target || !("threadUrl" in target) || typeof target.threadUrl !== "string") {
      setStatus(`thread url not found: #${threadId}`);
      setThreadMenu(null);
      return;
    }
    try {
      await navigator.clipboard.writeText(target.threadUrl);
      setStatus(`thread url copied: #${threadId}`);
    } catch {
      setStatus(`thread url: ${target.threadUrl}`);
    } finally {
      setThreadMenu(null);
    }
  };

  // 保存済みログ (cache.db の thread_cache) をスレ一覧ペインに出す。
  // allBoards=false: 従来の「dat落ちキャッシュ」= 今開いている板のうち、現在のスレ一覧に
  //   載っていないものだけ。allBoards=true: 板を横断した全件で、板を開いていなくても使える。
  const openCacheList = (allBoards: boolean) => {
    if (!isTauriRuntime()) return;
    const extractBoardName = (url: string): string => {
      // ex0ch (bbspink.org/ex0ch/) はマウントパス配下に test/read.cgi があるので、
      // パス先頭を仮定すると板名が "ex0ch" になり「この板の保存ログ」が絞り込めない。
      const parsed = parseThreadPath(url);
      if (parsed) return parsed.board;
      try {
        // 板 URL (末尾が板名) の形。ex0ch も最後の segment が板名になる。
        const parts = new URL(url).pathname.split("/").filter(Boolean);
        return parts[parts.length - 1] || "";
      } catch { return ""; }
    };
    invoke<[string, string, number][]>("load_all_cached_threads").then(async (list) => {
      const currentBoard = extractBoardName(threadUrl);
      const activeUrls = new Set(fetchedThreads.map((t) => t.threadUrl));
      const target = allBoards
        ? list
        : list
            .filter(([url]) => extractBoardName(url) === currentBoard)
            .filter(([url]) => !activeUrls.has(url));
      setCachedThreadList(target.map(([threadUrl, title, count]) => {
        const displayTitle = title && title.trim() !== "" ? title : (() => {
          try {
            const parts = new URL(threadUrl).pathname.split("/").filter(Boolean);
            return parts[parts.length - 1] || threadUrl;
          } catch { return threadUrl; }
        })();
        // 板をまたぐ一覧では板名が分からないと選べないので、タイトルの頭に付ける
        // (スレ一覧に板の列が無いため)
        const board = allBoards ? extractBoardName(threadUrl) : "";
        return { threadUrl, title: board ? `[${board}] ${displayTitle}` : displayTitle, resCount: count };
      }));
      // 既読の ● と既読数の表は「一覧での index + 1」がキーなので、この一覧の並びで作り直す
      // (スレタイ検索と同じ)。板のスレ一覧の表を残したままだと、キャッシュ削除で行を
      // 詰めたときに板の表のほうがずれ、板に戻ると開いていないスレに既読が付いていた。
      let allReadStatus: Record<string, Record<string, number>> = {};
      try {
        allReadStatus = await invoke<Record<string, Record<string, number>>>("load_read_status");
      } catch (e) {
        console.warn("load_read_status failed for cache list", e);
      }
      const readMap: Record<number, boolean> = {};
      const lastReadMap: Record<number, number> = {};
      target.forEach(([url], i) => {
        const id = i + 1;
        const lastRead = allReadStatus[getBoardUrlFromThreadUrl(url)]?.[getThreadKeyFromThreadUrl(url)] ?? 0;
        readMap[id] = lastRead > 0;
        lastReadMap[id] = lastRead;
      });
      setThreadReadMap(readMap);
      setThreadLastReadCount(lastReadMap);
      setThreadReadMapToken(`cache\n${target.map(([url]) => url).join("\n")}`);
      setCacheListAllBoards(allBoards);
      setShowCachedOnly(true);
      setShowThreadSearchOnly(false);
      setShowFavoritesOnly(false);
      setShowRecentOpenedOnly(false);
      setShowRecentPostedOnly(false);
      if (allBoards) setStatus(`保存ログ ${target.length}件`);
    }).catch((e) => {
      console.warn("load_all_cached_threads failed", e);
      setStatus("保存ログの一覧取得に失敗しました");
    });
  };

  // 保存ログ一覧 (dat落ちキャッシュ) を閉じて板のスレ一覧に戻る。既読の表は一覧の
  // 並びで作り直しているので、板の並びで読み直す (exitThreadSearch と同じ)。
  // 別の板を開き直す経路はそちらの取得で表が作り直されるので、これを通さなくてよい。
  const exitCacheList = () => {
    setShowCachedOnly(false);
    setCachedThreadList([]);
    reloadFetchedThreadsReadStatus();
  };

  // 全板スレタイ検索。検索欄の語をそのまま ff5ch に投げ、結果をスレ一覧に表示する。
  // 呼ぶのはボタン / Ctrl+Enter / メニューの明示操作だけで、入力中の逐次検索はしない
  // (外部の非公式サービスなので連打を避ける)。
  const runThreadSearch = async (rawQuery: string) => {
    const query = rawQuery.trim();
    if (!query) { setStatus("検索語を入力してください"); return; }
    if (!isTauriRuntime()) { setStatus("web preview mode: thread search requires tauri runtime"); return; }
    if (threadSearching) return;
    setThreadSearching(true);
    setStatus(`スレタイ検索中: ${query}`);
    try {
      const result = await invoke<ThreadSearchResult>("search_threads_ff5ch", { query });
      // 既読数マップは「一覧での index + 1」がキーなので、結果の並びで作り直す
      let allReadStatus: Record<string, Record<string, number>> = {};
      try {
        allReadStatus = await invoke<Record<string, Record<string, number>>>("load_read_status");
      } catch (e) {
        console.warn("load_read_status failed for thread search", e);
      }
      const readMap: Record<number, boolean> = {};
      const lastReadMap: Record<number, number> = {};
      result.items.forEach((it, i) => {
        const id = i + 1;
        const lastRead = allReadStatus[getBoardUrlFromThreadUrl(it.threadUrl)]?.[getThreadKeyFromThreadUrl(it.threadUrl)] ?? 0;
        readMap[id] = lastRead > 0;
        lastReadMap[id] = lastRead;
      });
      setThreadReadMap(readMap);
      setThreadLastReadCount(lastReadMap);
      setThreadSearchResult(result);
      setShowThreadSearchOnly(true);
      setShowCachedOnly(false);
      setCachedThreadList([]);
      setShowFavoritesOnly(false);
      setShowRecentOpenedOnly(false);
      setShowRecentPostedOnly(false);
      addSearchHistory("thread", query);
      setSearchHistoryDropdown(null);
      setStatus(
        result.total > result.items.length
          ? `スレタイ検索: ${result.total}件中${result.items.length}件を表示`
          : `スレタイ検索: ${result.items.length}件`,
      );
    } catch (e) {
      console.warn("search_threads_ff5ch failed", e);
      setStatus(String(e));
    } finally {
      setThreadSearching(false);
    }
  };

  // 全板スレタイ検索の表示を解除し、現在の板の既読数マップに戻す
  const exitThreadSearch = () => {
    setShowThreadSearchOnly(false);
    setThreadSearchResult(null);
    reloadFetchedThreadsReadStatus();
  };

  const purgeThreadCache = (url: string) => {
    invoke("delete_thread_cache", { threadUrl: url }).catch((e) => console.warn("delete_thread_cache failed", e));
    // close tab
    const tabIdx = threadTabs.findIndex((t) => t.threadUrl === url);
    // キャッシュを消したタブを残すと中身の無いタブになるので、ロック中でも閉じる
    if (tabIdx >= 0) closeTab(tabIdx, { force: true });
    // clear memory cache
    tabCacheRef.current.delete(url);
    // clear fetch timestamp
    delete threadFetchTimesRef.current[url];
    try { localStorage.setItem(THREAD_FETCH_TIMES_KEY, JSON.stringify(threadFetchTimesRef.current)); } catch { /* ignore */ }
    // clear read status for this thread in the thread list
    const threadId = threadItems.find((t) => "threadUrl" in t && t.threadUrl === url)?.id;
    if (threadId != null) {
      setThreadReadMap((prev) => { const next = { ...prev }; delete next[threadId]; return next; });
      setThreadLastReadCount((prev) => { const next = { ...prev }; delete next[threadId]; return next; });
    }
    // clear persisted read status
    // スレキーはパス固定 (parts[3]) ではなく getThreadKeyFromThreadUrl で取る。
    // ex0ch のようにマウントパス配下に test/read.cgi がある URL でキーがずれるため。
    const bUrl = getBoardUrlFromThreadUrl(url);
    const tKey = getThreadKeyFromThreadUrl(url);
    if (tKey) void clearReadStatus(bUrl, tKey);
    // 保存ログ一覧を見ながら消せるよう、一覧の行も即座に取り除く。
    // threadReadMap / threadLastReadCount のキーは「一覧での index + 1」なので、
    // 行を詰めたぶん後続の id をずらさないと既読マークが1行ずれる。
    const cacheIdx = cachedThreadList.findIndex((ct) => ct.threadUrl === url);
    if (cacheIdx >= 0) {
      const removedId = cacheIdx + 1;
      setCachedThreadList((prev) => prev.filter((ct) => ct.threadUrl !== url));
      const shiftIds = <T,>(m: Record<number, T>): Record<number, T> => {
        const next: Record<number, T> = {};
        for (const [k, v] of Object.entries(m)) {
          const id = Number(k);
          if (id === removedId) continue;
          next[id > removedId ? id - 1 : id] = v;
        }
        return next;
      };
      setThreadReadMap(shiftIds);
      setThreadLastReadCount(shiftIds);
      setSelectedThread((prev) => (prev != null && prev > removedId ? prev - 1 : prev));
    }
    // ログを消したら履歴にも残さない (場所ごとに消し直させないため)。どの画面から
    // 消しても両方の履歴から落とす。表示中の一覧の位置キーは各関数が引き直す。
    removeRecentOpenedThread(url);
    removeRecentPostedThread(url);
    setStatus("キャッシュから削除しました");
  };

  const clearThreadCacheOnly = (url: string) => {
    invoke("delete_thread_cache", { threadUrl: url }).catch((e) => console.warn("delete_thread_cache failed", e));
    tabCacheRef.current.delete(url);
    delete threadFetchTimesRef.current[url];
    try { localStorage.setItem(THREAD_FETCH_TIMES_KEY, JSON.stringify(threadFetchTimesRef.current)); } catch { /* ignore */ }
  };

  const runOnActiveThread = (action: (url: string) => void) => {
    const url = threadTabs[activeTabIndex]?.threadUrl;
    if (!url) return;
    setThreadUrl(url);
    setLocationInput(url);
    action(url);
  };

  const fetchNewResponses = () => {
    runOnActiveThread((url) => {
      void fetchResponsesFromCurrent(url, { keepSelection: true, isRefresh: true }).then(() => {
        setTimeout(() => {
          responseScrollRef.current?.focus({ preventScroll: true });
        }, 60);
      });
    });
  };

  const reloadResponses = () => {
    runOnActiveThread((url) => {
      void fetchResponsesFromCurrent(url, { resetScroll: true });
    });
  };

  const reloadResponsesAfterCachePurge = () => {
    runOnActiveThread((url) => {
      clearThreadCacheOnly(url);
      void fetchResponsesFromCurrent(url, { resetScroll: true });
    });
  };

  const buildResponseUrl = (responseId: number) => {
    const base = (activeTabIndex >= 0 && activeTabIndex < threadTabs.length) ? threadTabs[activeTabIndex].threadUrl : threadUrl;
    return `${base.endsWith("/") ? base : `${base}/`}${responseId}`;
  };

  // 書き込み欄を開く。投稿先の板に記憶した名前があれば名前欄に入れる (未登録の板は直近使った名前のまま)
  const openCompose = (opts?: { keepBody?: boolean }) => {
    composeNameEditedRef.current = false;
    if (composeForgetName) {
      setComposeName("");
    } else {
      const targetUrl = threadTabs[activeTabIndex]?.threadUrl ?? threadUrl;
      if (targetUrl) {
        const saved = getBoardName(getBoardUrlFromThreadUrl(targetUrl));
        if (saved !== null) setComposeName(saved);
      }
    }
    // sage を既定へ戻すのは閉→開のときだけ。開いたまま引用するときも
    // (appendComposeQuote) ここを通るので、書いている最中にチェックが外れないよう
    // 遷移を見る。本文を残す設定で下書きが残っているときも、書いたときのままにする。
    if (!composeOpen && !(composeKeepDraft && composeBody.trim().length > 0)) {
      setComposeSage(composeSageDefault);
    }
    setComposeOpen(true);
    setComposePos((p) => (p ? clampComposePosition(p.x, p.y, composeSize?.w, composeSize?.h) : p));
    // ドッキングした書き込み欄はレス表示ペインの中にあるので、畳んだままだと
    // 開いても出てこない。
    if (composeDocked) setResponsePaneHidden(false);
    if (!opts?.keepBody) {
      // 位置 (composePos) はここでリセットしない — 前回動かした位置を保持する。
      // 既定位置に戻すのはヘッダーの「サイズと位置をリセット」ボタン。
      // 本文は「閉じても本文を残す」が ON なら消さない (投稿成功時と手動クリアでだけ空になる)。
      if (!composeKeepDraft) setComposeBody("");
      setComposeResult(null);
    }
  };

  // 「起動時に書き込み欄を開いておく」: 起動後に最初にスレのタブが開いた時点で一度だけ開く。
  // 途中で固定を外したら取りやめる (浮かせる窓は起動直後に重なると邪魔なので開かない)。
  const startupComposeThreadUrl = threadTabs[activeTabIndex]?.threadUrl ?? "";
  useEffect(() => {
    if (!composeStartupOpenPendingRef.current) return;
    if (!composeDocked) { composeStartupOpenPendingRef.current = false; return; }
    if (!startupComposeThreadUrl) return;
    composeStartupOpenPendingRef.current = false;
    if (!composeOpen) openCompose();
    // openCompose は毎描画で作り直されるので依存に入れない (起動後一度だけの判定)
  }, [startupComposeThreadUrl, composeDocked, composeOpen]);

  const resetNewThreadLayout = () => {
    setNewThreadDialogPos(null);
    setNewThreadDialogSize({ ...NEW_THREAD_DEFAULT_SIZE });
    try {
      localStorage.removeItem(NEW_THREAD_POS_KEY);
      localStorage.removeItem(NEW_THREAD_SIZE_KEY);
    } catch { /* ignore */ }
  };

  const openNewThreadDialog = () => {
    newThreadNameEditedRef.current = false;
    if (composeForgetName) {
      setNewThreadName("");
    } else if (threadUrl) {
      const saved = getBoardName(getBoardUrlFromThreadUrl(threadUrl));
      if (saved !== null) setNewThreadName(saved);
    }
    setShowNewThreadDialog(true);
  };

  const appendComposeQuote = (line: string) => {
    openCompose({ keepBody: true });
    setComposeBody((prev) => (prev.trim().length === 0 ? `${line}\n` : `${prev}\n${line}\n`));
  };

  const runResponseAction = async (
    action: "jump" | "quote" | "quote-with-name" | "copy-url" | "add-ng-id" | "copy-id" | "copy-body" | "copy-full" | "add-ng-name" | "add-ng-body" | "add-hl-id" | "add-hl-name" | "toggle-aa" | "settings"
  ) => {
    if (!responseMenu) return;
    const id = responseMenu.responseId;
    const resp = responseItems.find((r) => r.id === id);
    if (!resp) {
      setResponseMenu(null);
      return;
    }

    if (action === "jump") {
      selectResponseAndScroll(id);
      setStatus(`jumped to >>${id}`);
      setResponseMenu(null);
      return;
    }
    if (action === "quote") {
      appendComposeQuote(`>>${id}`);
      setStatus(`quoted response #${id}`);
      setResponseMenu(null);
      return;
    }
    if (action === "quote-with-name") {
      appendComposeQuote(`>>${id} ${resp.name}`);
      setStatus(`quoted response #${id} with name`);
      setResponseMenu(null);
      return;
    }
    if (action === "copy-url") {
      const url = buildResponseUrl(id);
      try {
        await navigator.clipboard.writeText(url);
        setStatus(`response url copied: #${id}`);
      } catch {
        setStatus(`response url: ${url}`);
      }
      setResponseMenu(null);
      return;
    }
    if (action === "copy-id") {
      const posterId = extractId(resp.time);
      if (!posterId) {
        setStatus(`no ID found in response #${id}`);
        setResponseMenu(null);
        return;
      }
      try {
        await navigator.clipboard.writeText(posterId);
        setStatus(`ID copied: ${posterId}`);
      } catch {
        setStatus(`ID: ${posterId}`);
      }
      setResponseMenu(null);
      return;
    }
    if (action === "copy-body") {
      const plainText = responseHtmlToPlainText(resp.text);
      try {
        await navigator.clipboard.writeText(plainText);
        setStatus(`response body copied: #${id}`);
      } catch {
        setStatus(`copy failed for #${id}`);
      }
      setResponseMenu(null);
      return;
    }
    if (action === "copy-full") {
      const watchoi = resp.watchoi ? ` (${resp.watchoi})` : "";
      const headerLine = `${id} ${resp.nameWithoutWatchoi || resp.name}${watchoi} ${resp.time}`.replace(/\s+/g, " ").trim();
      const bodyText = responseHtmlToPlainText(resp.text);
      const full = `${headerLine}\n${bodyText}`;
      try {
        await navigator.clipboard.writeText(full);
        setStatus(`response copied: #${id}`);
      } catch {
        setStatus(`copy failed for #${id}`);
      }
      setResponseMenu(null);
      return;
    }
    if (action === "add-ng-id") {
      const posterId = extractId(resp.time);
      if (posterId) {
        addNgEntry("ids", posterId);
      } else {
        setStatus(`no ID found in response #${id}`);
      }
      setResponseMenu(null);
      return;
    }
    if (action === "add-ng-name") {
      if (resp.name.trim()) {
        addNgEntry("names", resp.name.trim());
      }
      setResponseMenu(null);
      return;
    }
    if (action === "add-ng-body") {
      const plainText = responseHtmlToPlainText(resp.text).trim();
      if (plainText) {
        addNgEntry("words", plainText, undefined, "exact");
      } else {
        setStatus(`本文が空です #${id}`);
      }
      setResponseMenu(null);
      return;
    }
    if (action === "add-hl-id") {
      const posterId = extractId(resp.time);
      if (posterId) {
        addHighlightEntry("ids", posterId);
      } else {
        setStatus(`no ID found in response #${id}`);
      }
      setResponseMenu(null);
      return;
    }
    if (action === "add-hl-name") {
      if (resp.name.trim()) {
        addHighlightEntry("names", resp.name.trim());
      }
      setResponseMenu(null);
      return;
    }
    if (action === "toggle-aa") {
      setAaOverrides((prev) => {
        const next = new Map(prev);
        const current = next.get(id);
        const autoDetected = isAsciiArt(resp.text);
        if (current === undefined) {
          // First toggle: flip from auto-detected state
          next.set(id, !autoDetected);
        } else {
          // Already overridden: flip the override
          next.set(id, !current);
        }
        return next;
      });
      setResponseMenu(null);
      return;
    }
    setStatus(`response settings opened for #${id} (mock)`);
    setResponseMenu(null);
  };

  const copyWholeThread = async () => {
    if (responseItems.length === 0) {
      setStatus("コピーするレスがありません");
      setResponseMenu(null);
      setTabMenu(null);
      return;
    }
    const tab = activeTabIndex >= 0 && activeTabIndex < threadTabs.length ? threadTabs[activeTabIndex] : null;
    const header = tab ? `${tab.title}\n${tab.threadUrl}\n\n` : "";
    const body = responseItems.map((r) => {
      const plain = decodeHtmlEntities(
        r.text.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
      );
      return `${r.id} ${r.name} ${r.time}\n${plain}`;
    }).join("\n\n");
    try {
      await navigator.clipboard.writeText(header + body);
      setStatus(`スレ全体をコピーしました (${responseItems.length}レス)`);
    } catch (e) {
      console.warn("copyWholeThread: clipboard write failed", e);
      setStatus("コピーに失敗しました");
    }
    setResponseMenu(null);
    setTabMenu(null);
  };

  const resetLayout = () => {
    setBoardPanePx(DEFAULT_BOARD_PANE_PX);
    setThreadPanePx(DEFAULT_THREAD_PANE_PX);
    setResponseTopRatio(DEFAULT_RESPONSE_TOP_RATIO);
    setNarrowBoardPanePx(null);
    setNarrowThreadPanePx(null);
    setPaneLayoutMode("classic");
    setBoardPaneHidden(false);
    setThreadPaneHidden(false);
    // スレを開いても戻らなくなったので、ここで出し直さないと畳んだままになる。
    setResponsePaneHidden(false);
    setThreadColWidths({ ...DEFAULT_COL_WIDTHS });
    setThreadColVisible({ ...DEFAULT_COL_VISIBLE });
    setThreadColOrder([...DEFAULT_THREAD_COL_ORDER]);
    setBoardsFontSize(12);
    setThreadsFontSize(12);
    setResponsesFontSize(12);
    localStorage.removeItem(LAYOUT_PREFS_KEY);
    setStatus("layout reset");
  };

  // 縦積みのときの分割線。板一覧 / スレ一覧の「高さ」を変えるので軸が縦になる。
  // 起点の高さは、直前の兄弟 (= その分割線の上のペイン) を実測して取る。未調整の
  // あいだは CSS の 30vh / 40vh が出ているので、そこから続けて動かせる。
  // 上限は親 (縦積みのコンテナ) の高さから、下に残すぶんと分割線を引いた値。
  const beginNarrowResize = (
    mode: "narrow-board" | "narrow-thread",
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const splitter = event.currentTarget;
    const paneEl = splitter.previousElementSibling as HTMLElement | null;
    const containerH = splitter.parentElement?.clientHeight || window.innerHeight;
    const startHeightPx = paneEl ? paneEl.getBoundingClientRect().height : MIN_NARROW_PANE_PX;
    resizeDragRef.current = {
      mode,
      startY: event.clientY,
      startHeightPx,
      maxHeightPx: Math.max(
        MIN_NARROW_PANE_PX,
        containerH - MIN_NARROW_PANE_PX - SPLITTER_PX,
      ),
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = "row-resize";
  };

  const beginHorizontalResize = (mode: "board-thread" | "thread-response", event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    resizeDragRef.current = {
      mode,
      startX: event.clientX,
      startBoardPx: boardPaneShownPx,
      startThreadPx: threadPaneShownPx,
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
  };
  const onBoardTreeScroll: UIEventHandler<HTMLDivElement> = (event) => {
    const top = event.currentTarget.scrollTop;
    try { localStorage.setItem(BOARD_TREE_SCROLL_KEY, String(top)); } catch { /* ignore */ }
  };
  const onFavThreadsScroll: UIEventHandler<HTMLDivElement> = (event) => {
    const top = event.currentTarget.scrollTop;
    try { localStorage.setItem(FAV_THREADS_SCROLL_KEY, String(top)); } catch { /* ignore */ }
  };
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onResponseScroll: UIEventHandler<HTMLDivElement> = () => {
    if (scrollSaveTimerRef.current) clearTimeout(scrollSaveTimerRef.current);
    scrollSaveTimerRef.current = setTimeout(() => {
      // 取得待ちでレスが空の間に走るスクロール (高さが縮んだときの clamp など) で
      // 読書位置と栞を上書きしない
      if (fetchedResponsesRef.current.length === 0) return;
      const url = threadUrl.trim();
      if (url) {
        saveScrollPos(url);
        const visibleNo = getVisibleResponseNo();
        // saveScrollPos と同じく 1 は保存しない。先頭に飛ばされた直後のスクロールで
        // 栞を >>1 に上書きしてしまい、読書位置が永続的に失われていた。
        if (visibleNo > 1) saveBookmark(url, visibleNo);
      }
    }, 300);
  };
  // WebView の再読み込み (右クリック→「最新の情報に更新」) やアプリ終了で離脱する直前に、
  // 300ms デバウンス待ちの読書位置を取りこぼさないよう同期的に書き出す。
  useEffect(() => {
    const flush = () => {
      if (scrollSaveTimerRef.current) {
        clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = null;
      }
      if (fetchedResponsesRef.current.length === 0) return;
      const url = threadUrl.trim();
      if (!url) return;
      const no = getVisibleResponseNo();
      if (no <= 1) return;
      saveScrollPos(url, no);
      saveBookmark(url, no);
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
    };
  }, [threadUrl]);

  const beginResponseRowResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    if (paneLayoutMode === "river") {
      resizeDragRef.current = {
        mode: "thread-response",
        startX: event.clientX,
        startBoardPx: boardPaneShownPx,
        startThreadPx: threadPaneShownPx,
      };
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      return;
    }
    // clientHeight は測れないと 0 になる。?? では拾えないので || で既定値へ倒す。
    const layoutHeight = responseLayoutRef.current?.clientHeight || 360;
    resizeDragRef.current = {
      mode: "response-rows",
      startY: event.clientY,
      startThreadPx: threadPaneShownPx,
      responseLayoutHeight: layoutHeight,
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = "row-resize";
  };

  // 多段タブの段数をドラッグで変える。px ではなく段単位でスナップさせる —
  // 中途半端な高さにすると一番下の段が半分だけ覗いて、タブが読めない帯になるため。
  const beginTabRowsResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    // 段の高さの実体は CSS の --tab-row-h。タブ幅「狭い」とタブの文字サイズで変わるので
    // 毎回読む。ただし --tab-row-h は calc() 入りのカスタムプロパティで、
    // getComputedStyle では px に解決されず calc(22px + 0px) のまま返ってくるため、
    // 実際に並んでいるタブの高さを測る。つまみは多段表示のときしか出さず、
    // 多段のタブは height: var(--tab-row-h) かつ border-box なので段の高さそのもの。
    const wrap = event.currentTarget.previousElementSibling as HTMLElement | null;
    const tabEl = wrap?.querySelector(".thread-tab") as HTMLElement | null;
    const rowH = tabEl ? tabEl.getBoundingClientRect().height : NaN;
    resizeDragRef.current = {
      mode: "tab-rows",
      startY: event.clientY,
      startRows: tabRows,
      rowHeightPx: rowH > 0 ? rowH : 22,
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = "row-resize";
  };

  // 本文の下に固定した書き込み欄の高さを、その上端のスプリッターで変える。
  // 上へドラッグすると書き込み欄が伸びるので、移動量は引き算で効かせる。
  const beginComposeDockResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    // 保存値ではなく実際の高さを起点にする。ウィンドウが狭いと CSS の max-height に
    // 抑えられていることがあり、保存値のままだと掴んだ瞬間に飛ぶ。
    const composeEl = event.currentTarget.nextElementSibling as HTMLElement | null;
    const startHeightPx = Math.round(composeEl?.getBoundingClientRect().height || composeDockPx);
    // clientHeight は測れないと 0 になる。測れない間は上限を掛けない。
    const bodyHeight = responseBodyRef.current?.clientHeight || 0;
    resizeDragRef.current = {
      mode: "compose-dock",
      startY: event.clientY,
      startHeightPx,
      // 本文側が MIN_RESPONSE_BODY_PX を割るところまでしか伸ばせない。
      maxHeightPx: bodyHeight > 0
        ? Math.max(MIN_COMPOSE_DOCK_PX, startHeightPx + bodyHeight - MIN_RESPONSE_BODY_PX)
        : Number.MAX_SAFE_INTEGER,
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = "row-resize";
  };

  const colResizeCursor = (side: "left" | "right", event: React.MouseEvent<HTMLTableCellElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const inHandle = side === "right"
      ? event.clientX >= rect.right - COL_RESIZE_HANDLE_PX
      : event.clientX <= rect.left + COL_RESIZE_HANDLE_PX;
    event.currentTarget.style.cursor = inHandle ? "col-resize" : "";
  };

  const beginColResize = (colKey: string, side: "left" | "right", event: ReactPointerEvent<HTMLTableCellElement>) => {
    if (event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (side === "right" && event.clientX < rect.right - COL_RESIZE_HANDLE_PX) return;
    if (side === "left" && event.clientX > rect.left + COL_RESIZE_HANDLE_PX) return;
    event.preventDefault();
    event.stopPropagation();
    resizeDragRef.current = {
      mode: "col-resize",
      colKey,
      startX: event.clientX,
      startWidth: threadColWidths[colKey] ?? DEFAULT_COL_WIDTHS[colKey] ?? 40,
      reverse: side === "left",
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
  };

  const resetColWidth = (colKey: string, side: "left" | "right", event: React.MouseEvent<HTMLTableCellElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (side === "right" && event.clientX < rect.right - COL_RESIZE_HANDLE_PX) return;
    if (side === "left" && event.clientX > rect.left + COL_RESIZE_HANDLE_PX) return;
    event.preventDefault();
    event.stopPropagation();
    setThreadColWidths((prev) => ({ ...prev, [colKey]: DEFAULT_COL_WIDTHS[colKey] ?? 40 }));
  };

  useEffect(() => {
    const suppressWebViewSearch = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", suppressWebViewSearch, true);
    return () => window.removeEventListener("keydown", suppressWebViewSearch, true);
  }, []);

  // 戻る (マウスの第4ボタン / Backspace・Delete キー) で、自動開閉が畳んだスレ一覧を出し直す。
  const restoreThreadPaneFromBack = () => {
    setThreadPaneHidden(false);
    // スレを開く操作の裏返しなので、スレッド窓も畳む。出したままだと板一覧と
    // 合わせて3ペインになり、スレ一覧もスレッド窓も狭くて読めない。
    // スレを開き直せば (openThreadInTab で) スレッド窓は戻る。
    setResponsePaneHidden(true);
    setFocusedPane("threads");
    threadListScrollRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (hoverPreviewSrcRef.current) {
          hideHoverPreview();
          return;
        }
        // アンカー / 逆参照 / ID のポップアップはマウスを離せば閉じるが、入れ子に
        // たどった後や ←/→ で開いた後は離すきっかけが無いまま残ることがある。
        // タッチ操作には閉じるボタンがあるので、マウス・キーボードの逃げ道をここに作る。
        if (popupsOpenRef.current) { closeAllPopups(); return; }
        if (lightboxUrl) { setLightboxUrl(null); return; }
        if (aboutOpen) { closeAboutDialog(); return; }
        if (shortcutsOpen) { setShortcutsOpen(false); return; }
        if (gestureListOpen) { setGestureListOpen(false); return; }
        if (threadColumnsOpen) { setThreadColumnsOpen(false); return; }
        if (responseReloadMenuOpen) { setResponseReloadMenuOpen(false); return; }
        if (threadFilterMenuOpen) { setThreadFilterMenuOpen(false); return; }
        if (openMenu) { setOpenMenu(null); return; }
        if (tabList) { setTabList(null); return; }
        // Ctrl+F で出した一時表示を畳む。検索語を残すと、見えないフィルタが
        // 掛かったままになって何件か消えている理由が分からなくなる。
        if (responseNavBarForced) {
          setResponseNavBarForced(false);
          setResponseSearchQueryTracked("");
          return;
        }
        if (toolBarForced) { setToolBarForced(false); return; }
      }
      const isRefreshShortcut = e.key === "F5"
        || ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "r");
      if (isRefreshShortcut) {
        e.preventDefault();
        refreshByLocationInput();
        return;
      }
      if (isTypingTarget(e.target)) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "4")) {
        e.preventDefault();
        if (e.key === "1") setToolBarVisible((v) => !v);
        else if (e.key === "2") setResponseNavBarVisible((v) => !v);
        else if (e.key === "3") setStatusBarVisible((v) => !v);
        else {
          // タブ一覧はタブバーの外に浮かせてあるので、閉じないままバーを消すと
          // 開く手段 (▼) が無い一覧だけが残る。
          setTabList(null);
          setTabBarVisible((v) => !v);
        }
        return;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        void fetchThreadListFromCurrent();
        return;
      }
      if (e.ctrlKey && e.altKey && !e.shiftKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        void refreshAllTabs();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "w") {
        e.preventDefault();
        if (activeTabIndex >= 0 && threadTabs.length > 0) {
          closeTab(activeTabIndex);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        reopenLastClosedTab();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === "/" || e.code === "Slash")) {
        e.preventDefault();
        const ids = visibleThreadItems.map((t) => t.id);
        if (ids.length === 0) return;
        const cur = selectedThread ?? ids[0];
        const idx = ids.indexOf(cur);
        const next = ids[(idx + 1 + ids.length) % ids.length];
        setSelectedThread(next);
        return;
      }
      // Tab switching: Windows Ctrl+←/→, Mac Cmd+Option+←/→
      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && threadTabs.length > 1) {
        const isWinTabSwitch = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
        const isMacTabSwitch = !e.ctrlKey && e.metaKey && e.altKey && !e.shiftKey;
        if (isWinTabSwitch || isMacTabSwitch) {
          e.preventDefault();
          const dir = e.key === "ArrowRight" ? 1 : -1;
          const next = (activeTabIndex + dir + threadTabs.length) % threadTabs.length;
          onTabClick(next);
          return;
        }
      }
      // 素の ←/→ で選択レスの参照関係をポップアップする。レスペインもスレ一覧も
      // overflow-x: hidden なので、素の ←/→ は元から何もしておらず奪っても困らない。
      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (isShortcutDisabled("key-arrow-refs")) return;
        if (activeTabIndex < 0 || threadTabs.length === 0) return;
        e.preventDefault();
        popupRefsOfSelected(e.key === "ArrowRight" ? "incoming" : "outgoing");
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key === "ArrowUp") {
        e.preventDefault();
        setResponseTopRatio((prev) => clamp(prev - 3, 24, 76));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key === "ArrowDown") {
        e.preventDefault();
        setResponseTopRatio((prev) => clamp(prev + 3, 24, 76));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const ids = visibleThreadItems.map((t) => t.id);
        if (ids.length === 0) return;
        const cur = selectedThread ?? ids[0];
        const idx = Math.max(ids.indexOf(cur), 0);
        const nextIdx = e.key === "ArrowUp" ? Math.max(0, idx - 1) : Math.min(ids.length - 1, idx + 1);
        setSelectedThread(ids[nextIdx]);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const ids = responseItems.map((r) => r.id);
        if (ids.length === 0) return;
        const cur = selectedResponse || ids[0];
        const idx = Math.max(ids.indexOf(cur), 0);
        const nextIdx = e.key === "ArrowUp" ? Math.max(0, idx - 1) : Math.min(ids.length - 1, idx + 1);
        selectResponseAndScroll(ids[nextIdx]);
        return;
      }
      if (e.key === "Tab" && (e.ctrlKey || e.metaKey) && threadTabs.length > 1) {
        e.preventDefault();
        const dir = e.shiftKey ? -1 : 1;
        const next = (activeTabIndex + dir + threadTabs.length) % threadTabs.length;
        onTabClick(next);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        if (focusedPane === "responses" && activeTabIndex >= 0 && threadTabs.length > 0) {
          // レスナビバーを隠しているときは検索欄が存在しないので、まず出す。
          // 出てから focus するので、描画を 1 フレーム待つ。
          if (!responseSearchRef.current) {
            setResponseNavBarForced(true);
            requestAnimationFrame(() => responseSearchRef.current?.focus());
            return;
          }
          responseSearchRef.current.focus();
        } else if (!threadSearchRef.current) {
          // ツールバーを隠していると検索欄が無いので、まず出す
          setToolBarForced(true);
          requestAnimationFrame(() => threadSearchRef.current?.focus());
        } else {
          threadSearchRef.current.focus();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "e") {
        e.preventDefault();
        openCompose();
        return;
      }
      if (e.key.toLowerCase() === "r" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (isShortcutDisabled("key-r-quote")) return;
        e.preventDefault();
        const sel = window.getSelection()?.toString().trim();
        if (sel) {
          appendComposeQuote(`>>${selectedResponse}\n${sel}`);
        } else {
          appendComposeQuote(`>>${selectedResponse}`);
        }
        return;
      }
      // 文字を選んだ状態の N / H。選んだ文字列を NG ワード (既定の動作) / ハイライトの
      // ワードに足す。選んでいない素の N / H は何もせず素通しする。
      if ((e.key.toLowerCase() === "n" || e.key.toLowerCase() === "h") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        const kind = e.key.toLowerCase() === "n" ? "ng" : "highlight";
        if (isShortcutDisabled(kind === "ng" ? "key-n-ng" : "key-h-highlight")) return;
        const selection = window.getSelection();
        const word = (selection?.toString() ?? "").replace(/\s+/g, " ").trim();
        if (!word) return;
        e.preventDefault();
        if (word.length > SELECTION_REGISTER_MAX_LEN) {
          setStatus(`選択が長すぎます (${SELECTION_REGISTER_MAX_LEN}文字まで)`);
          return;
        }
        selection?.removeAllRanges();
        selectionRegisterRef.current(kind, word);
        return;
      }
      // 文字を選んだ状態の F / G。右クリックメニューは WebView 標準のまま触らず、
      // 選択中だけ効くキーにする。F は選んだ語でジャンプ検索を始め、検索中は選択なしの
      // F / Shift+F で次 / 前の一致へ進む (それ以外の素の F / G は何もせず素通しする)。
      if ((e.key.toLowerCase() === "f" || e.key.toLowerCase() === "g") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const selection = window.getSelection();
        const word = (selection?.toString() ?? "").replace(/\s+/g, " ").trim();
        if (e.key.toLowerCase() === "f") {
          if (isShortcutDisabled("key-f-search")) return;
          if (activeTabIndex < 0 || threadTabs.length === 0) return;
          if (!word) {
            if (responseSearchMode !== "jump" || !responseSearchQuery) return;
            e.preventDefault();
            jumpToResponseSearchMatchRef.current(e.shiftKey ? -1 : 1);
            return;
          }
          e.preventDefault();
          // 選択を含むレスの次の一致から始める。レスの外 (スレ一覧など) で選んだときは表示位置から
          const anchorEl = selection?.anchorNode instanceof Element ? selection.anchorNode : selection?.anchorNode?.parentElement;
          const fromNo = Number(anchorEl?.closest<HTMLElement>(".response-scroll [data-response-no]")?.dataset.responseNo ?? NaN);
          const from = Number.isFinite(fromNo) ? fromNo : getVisibleResponseNo() - 1;
          selection?.removeAllRanges();
          addSearchHistory("response", word);
          // レスナビバーを隠していると検索欄が無く、件数も見えないので出す。
          // フォーカスはレス側に残す (検索欄に移すと次の F がそこへ打ち込まれる)
          if (!responseSearchRef.current) setResponseNavBarForced(true);
          if (responseSearchMode === "jump" && responseSearchQuery === word) {
            jumpToResponseSearchMatchRef.current(1, from);
            return;
          }
          pendingSearchJumpRef.current = { word, from };
          changeResponseSearchMode("jump");
          setResponseSearchQuery(word);
          return;
        }
        if (!word || e.shiftKey) return;
        if (isShortcutDisabled("key-g-websearch")) return;
        e.preventDefault();
        const url = `https://www.google.com/search?q=${encodeURIComponent(word)}`;
        if (isTauriRuntime()) {
          void invoke("open_external_url", { url }).catch((err) => {
            console.warn("open_external_url failed", err);
            window.open(url, "_blank");
          });
        } else {
          window.open(url, "_blank");
        }
        return;
      }
      if (e.key.toLowerCase() === "a" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (isShortcutDisabled("key-a-autoscroll")) return;
        e.preventDefault();
        setAutoScrollEnabled((v) => !v);
        return;
      }
      // 戻るボタンの無いマウス向けに、Backspace / Delete キーでも同じようにスレ一覧へ戻す。
      // Backspace はエクスプローラーの「戻る」と同じで、Mac の delete キーもこれになる。
      // 設定は戻るボタンと共用。入力欄の中では上の isTypingTarget で素通しになる。
      if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (!threadPaneAutoToggle || !threadPaneBackRestore) return;
        if (isShortcutDisabled("key-delete-back")) return;
        e.preventDefault();
        restoreThreadPaneFromBack();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedThread, selectedResponse, visibleThreadItems, responseItems, activeTabIndex, threadTabs, responseReloadMenuOpen, threadFilterMenuOpen, focusedPane, tabList, responseNavBarForced, toolBarForced, threadPaneAutoToggle, threadPaneBackRestore, responseSearchQuery, responseLinkFilter, responseSearchMode]);

  useEffect(() => {
    // レイアウトを切り替えると行の位置も列幅も変わるので、出しっぱなしのポップアップは畳む
    setThreadTitlePopup(null);
  }, [paneLayoutMode]);

  useEffect(() => {
    return () => {
      if (threadTitleHoverTimerRef.current) {
        clearTimeout(threadTitleHoverTimerRef.current);
        threadTitleHoverTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const applyPrefs = (raw: string | null) => {
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as {
          boardPanePx?: number;
          threadPanePx?: number;
          responseTopRatio?: number;
          narrowBoardPanePx?: number | null;
          narrowThreadPanePx?: number | null;
          paneLayoutMode?: PaneLayoutMode;
          boardPaneHidden?: boolean;
          threadPaneHidden?: boolean;
          responsePaneHidden?: boolean;
          threadPaneAutoToggle?: boolean;
          threadPaneBackRestore?: boolean;
          fontSize?: number;
          boardsFontSize?: number;
          threadsFontSize?: number;
          responsesFontSize?: number;
          tabFontSize?: number;
          darkMode?: boolean;
          glassMode?: boolean;
          glassLite?: boolean;
          glassUltraLite?: boolean;
          fontFamily?: string;
          textThicken?: number;
          threadColWidths?: Record<string, number>;
          showBoardButtons?: boolean;
          favBoardButtonEnabled?: boolean;
          toolBarVisible?: boolean;
          responseNavBarVisible?: boolean;
          statusBarVisible?: boolean;
          tabBarVisible?: boolean;
          keepSortOnRefresh?: boolean;
          composeSubmitKey?: "shift" | "ctrl";
          typingConfettiEnabled?: boolean;
          typingComboEnabled?: boolean;
          imageSizeLimit?: number;
          hoverPreviewEnabled?: boolean;
          idPopupEnabled?: boolean;
          idColorEnabled?: boolean;
          responseHoverHighlightEnabled?: boolean;
          lastBoard?: { boardName: string; url: string };
          hoverPreviewDelay?: number;
          hoverPreviewFitEnabled?: boolean;
          hotResponseThreshold?: number;
          hotResponseRedEnabled?: boolean;
          thumbSize?: number;
          thumbMaskEnabled?: boolean;
          thumbMaskStrength?: number;
          thumbMaskForceOnStart?: boolean;
          youtubeThumbsEnabled?: boolean;
          thumbAutoLoadEnabled?: boolean;
          ogpCardsEnabled?: boolean;
          tweetCardsEnabled?: boolean;
          restoreSession?: boolean;
          openAtReadMarker?: boolean;
          autoRefreshInterval?: number;
          alwaysOnTop?: boolean;
          mouseGestureEnabled?: boolean;
          gestureBindings?: Record<string, GestureActionId>;
          threadAgeColorEnabled?: boolean;
          disabledShortcuts?: string[];
          dblClickAction?: string;
          composeSize?: { w: number; h: number };
          composePos?: { x: number; y: number };
          composeDocked?: boolean;
          composeOpenOnStartup?: boolean;
          composeDockPx?: number;
          tabRows?: number;
          threadColVisible?: Record<string, boolean>;
          threadColOrder?: string[];
          responseBodyBottomPad?: boolean;
          collapseLongEnabled?: boolean;
          collapseLongLines?: number;
          collapseLongChars?: number;
          collapsePreviewChars?: number;
          responseMetaInline?: boolean;
          showResponseMail?: boolean;
          titleClickRefresh?: boolean;
          autoScrollSpeed?: number;
          autoScrollToSelected?: boolean;
          jumpToNewOnRefresh?: boolean;
          wheelRowScrollEnabled?: boolean;
          wheelScrollRows?: number;
        };
        if (typeof parsed.boardPanePx === "number") setBoardPanePx(parsed.boardPanePx);
        // 比率は px があるときも戻す。戻さないと既定値のまま保存し直され、
        // px を持たない環境へ引き継いだときに位置が飛ぶ。
        if (typeof parsed.responseTopRatio === "number") setResponseTopRatio(parsed.responseTopRatio);
        if (typeof parsed.threadPanePx === "number") {
          setThreadPanePx(parsed.threadPanePx);
        } else if (typeof parsed.responseTopRatio === "number") {
          // 起動直後はまだ測れず clientHeight が 0 になる。0 から換算するとペインが消える。
          const layoutHeight = responseLayoutRef.current?.clientHeight || Math.max(520, window.innerHeight - 180);
          setThreadPanePx((layoutHeight * parsed.responseTopRatio) / 100);
        }
        // 縦積みのときの高さ。未調整 (null / 無し) なら CSS の既定に任せるので
        // 何も入れない。保存値が壊れていても最低値で下支えして、ペインが
        // 掴めない高さ 0 にならないようにする。
        if (typeof parsed.narrowBoardPanePx === "number" && parsed.narrowBoardPanePx > 0) {
          setNarrowBoardPanePx(Math.max(MIN_NARROW_PANE_PX, Math.round(parsed.narrowBoardPanePx)));
        }
        if (typeof parsed.narrowThreadPanePx === "number" && parsed.narrowThreadPanePx > 0) {
          setNarrowThreadPanePx(Math.max(MIN_NARROW_PANE_PX, Math.round(parsed.narrowThreadPanePx)));
        }
        if (parsed.paneLayoutMode === "classic" || parsed.paneLayoutMode === "river") setPaneLayoutMode(parsed.paneLayoutMode);
        if (typeof parsed.boardPaneHidden === "boolean") setBoardPaneHidden(parsed.boardPaneHidden);
        // 自動開閉のときの「隠れている」は、スレを開いたりレスペインを触った結果の
        // 一時的な状態なので起動時には戻さない。戻すと、復元した板・スレ一覧フィルタが
        // 最初から見えないままになる (既読の ● と既読数はスレ一覧にしか出ないので、
        // 復元自体は成功しているのに既読が消えたように見える)。
        if (typeof parsed.threadPaneHidden === "boolean" && parsed.threadPaneAutoToggle !== true) {
          setThreadPaneHidden(parsed.threadPaneHidden);
        }
        // スレ一覧を隠したまま保存されている場合は、レスペインの非表示は捨てる
        // (両方隠れた空のウィンドウで起動させない)。
        if (typeof parsed.responsePaneHidden === "boolean" && parsed.threadPaneHidden !== true) {
          setResponsePaneHidden(parsed.responsePaneHidden);
        }
        if (typeof parsed.threadPaneAutoToggle === "boolean") setThreadPaneAutoToggle(parsed.threadPaneAutoToggle);
        if (typeof parsed.threadPaneBackRestore === "boolean") setThreadPaneBackRestore(parsed.threadPaneBackRestore);
        const fallbackFs = typeof parsed.fontSize === "number" ? parsed.fontSize : 12;
        setBoardsFontSize(typeof parsed.boardsFontSize === "number" ? parsed.boardsFontSize : fallbackFs);
        setThreadsFontSize(typeof parsed.threadsFontSize === "number" ? parsed.threadsFontSize : fallbackFs);
        setResponsesFontSize(typeof parsed.responsesFontSize === "number" ? parsed.responsesFontSize : fallbackFs);
        if (typeof parsed.tabFontSize === "number") setTabFontSize(clamp(Math.round(parsed.tabFontSize), 8, 20));
        if (typeof parsed.darkMode === "boolean") setDarkMode(parsed.darkMode);
        if (typeof parsed.glassMode === "boolean") setGlassMode(parsed.glassMode);
        if (typeof parsed.glassLite === "boolean") setGlassLite(parsed.glassLite);
        if (typeof parsed.glassUltraLite === "boolean") setGlassUltraLite(parsed.glassUltraLite);
        if (typeof parsed.fontFamily === "string") setFontFamily(parsed.fontFamily);
        if (typeof parsed.textThicken === "number") setTextThicken(clamp(parsed.textThicken, 0, 0.3));
        if (parsed.threadColWidths && typeof parsed.threadColWidths === "object") {
          setThreadColWidths((prev) => ({ ...prev, ...parsed.threadColWidths }));
        }
        if (typeof parsed.showBoardButtons === "boolean") setShowBoardButtons(parsed.showBoardButtons);
        if (typeof parsed.favBoardButtonEnabled === "boolean") setFavBoardButtonEnabled(parsed.favBoardButtonEnabled);
        if (typeof parsed.toolBarVisible === "boolean") setToolBarVisible(parsed.toolBarVisible);
        if (typeof parsed.responseNavBarVisible === "boolean") setResponseNavBarVisible(parsed.responseNavBarVisible);
        if (typeof parsed.statusBarVisible === "boolean") setStatusBarVisible(parsed.statusBarVisible);
        if (typeof parsed.tabBarVisible === "boolean") setTabBarVisible(parsed.tabBarVisible);
        if (typeof parsed.keepSortOnRefresh === "boolean") setKeepSortOnRefresh(parsed.keepSortOnRefresh);
        if (parsed.composeSubmitKey === "shift" || parsed.composeSubmitKey === "ctrl") setComposeSubmitKey(parsed.composeSubmitKey);
        if (typeof parsed.typingConfettiEnabled === "boolean") setTypingConfettiEnabled(parsed.typingConfettiEnabled);
        if (typeof parsed.typingComboEnabled === "boolean") setTypingComboEnabled(parsed.typingComboEnabled);
        if (typeof parsed.imageSizeLimit === "number") setImageSizeLimit(parsed.imageSizeLimit);
        if (typeof parsed.hoverPreviewEnabled === "boolean") setHoverPreviewEnabled(parsed.hoverPreviewEnabled);
        if (typeof parsed.idPopupEnabled === "boolean") setIdPopupEnabled(parsed.idPopupEnabled);
        if (typeof parsed.idColorEnabled === "boolean") setIdColorEnabled(parsed.idColorEnabled);
        if (typeof parsed.responseHoverHighlightEnabled === "boolean") setResponseHoverHighlightEnabled(parsed.responseHoverHighlightEnabled);
        if (parsed.lastBoard && typeof parsed.lastBoard.boardName === "string" && typeof parsed.lastBoard.url === "string") {
          pendingLastBoardRef.current = parsed.lastBoard;
        }
        if (typeof parsed.hoverPreviewDelay === "number") setHoverPreviewDelay(parsed.hoverPreviewDelay);
        if (typeof parsed.hoverPreviewFitEnabled === "boolean") setHoverPreviewFitEnabled(parsed.hoverPreviewFitEnabled);
        if (typeof parsed.hotResponseThreshold === "number" && parsed.hotResponseThreshold >= 1) setHotResponseThreshold(parsed.hotResponseThreshold);
        if (typeof parsed.hotResponseRedEnabled === "boolean") setHotResponseRedEnabled(parsed.hotResponseRedEnabled);
        if (typeof parsed.thumbSize === "number") setThumbSize(parsed.thumbSize);
        if (typeof parsed.thumbMaskStrength === "number") setThumbMaskStrength(parsed.thumbMaskStrength);
        if (typeof parsed.thumbMaskForceOnStart === "boolean") setThumbMaskForceOnStart(parsed.thumbMaskForceOnStart);
        if (parsed.thumbMaskForceOnStart === true) {
          setThumbMaskEnabled(true);
        } else if (typeof parsed.thumbMaskEnabled === "boolean") {
          setThumbMaskEnabled(parsed.thumbMaskEnabled);
        }
        if (typeof parsed.youtubeThumbsEnabled === "boolean") setYoutubeThumbsEnabled(parsed.youtubeThumbsEnabled);
        if (typeof parsed.thumbAutoLoadEnabled === "boolean") setThumbAutoLoadEnabled(parsed.thumbAutoLoadEnabled);
        if (typeof parsed.ogpCardsEnabled === "boolean") setOgpCardsEnabled(parsed.ogpCardsEnabled);
        if (typeof parsed.tweetCardsEnabled === "boolean") setTweetCardsEnabled(parsed.tweetCardsEnabled);
        if (typeof parsed.restoreSession === "boolean") { setRestoreSession(parsed.restoreSession); restoreSessionRef.current = parsed.restoreSession; }
        if (typeof parsed.openAtReadMarker === "boolean") { setOpenAtReadMarker(parsed.openAtReadMarker); openAtReadMarkerRef.current = parsed.openAtReadMarker; }
        if (typeof parsed.autoRefreshInterval === "number") setAutoRefreshInterval(parsed.autoRefreshInterval);
        if (typeof parsed.alwaysOnTop === "boolean") setAlwaysOnTop(parsed.alwaysOnTop);
        if (typeof parsed.mouseGestureEnabled === "boolean") setMouseGestureEnabled(parsed.mouseGestureEnabled);
        if (Array.isArray(parsed.disabledShortcuts)) {
          setDisabledShortcuts(TOGGLEABLE_SHORTCUT_IDS.filter((id) => parsed.disabledShortcuts?.includes(id)));
        }
        if (DBL_CLICK_ACTIONS.includes(parsed.dblClickAction as DblClickAction)) {
          setDblClickAction(parsed.dblClickAction as DblClickAction);
        }
        if (parsed.gestureBindings && typeof parsed.gestureBindings === "object") {
          const valid = new Set(GESTURE_ACTIONS.map((a) => a.id));
          const cleaned: Record<string, GestureActionId> = {};
          for (const [k, v] of Object.entries(parsed.gestureBindings)) {
            if (valid.has(v as GestureActionId)) cleaned[k] = v as GestureActionId;
          }
          setGestureBindings((prev) => ({ ...prev, ...cleaned }));
        }
        if (typeof parsed.threadAgeColorEnabled === "boolean") setThreadAgeColorEnabled(parsed.threadAgeColorEnabled);
        if (typeof parsed.composeDocked === "boolean") setComposeDocked(parsed.composeDocked);
        if (typeof parsed.composeOpenOnStartup === "boolean") {
          setComposeOpenOnStartup(parsed.composeOpenOnStartup);
          composeStartupOpenPendingRef.current = parsed.composeOpenOnStartup && parsed.composeDocked === true;
        }
        if (typeof parsed.composeDockPx === "number") setComposeDockPx(Math.max(MIN_COMPOSE_DOCK_PX, parsed.composeDockPx));
        if (typeof parsed.tabRows === "number") setTabRows(clamp(Math.round(parsed.tabRows), MIN_TAB_ROWS, MAX_TAB_ROWS));
        if (parsed.composeSize && typeof parsed.composeSize.w === "number" && typeof parsed.composeSize.h === "number") setComposeSize(parsed.composeSize);
        if (parsed.composePos && typeof parsed.composePos.x === "number" && typeof parsed.composePos.y === "number") {
          const cw = typeof parsed.composeSize?.w === "number" ? parsed.composeSize.w : 560;
          const ch = typeof parsed.composeSize?.h === "number" ? parsed.composeSize.h : 240;
          setComposePos(clampComposePosition(parsed.composePos.x, parsed.composePos.y, cw, ch));
        }
        if (parsed.threadColVisible && typeof parsed.threadColVisible === "object") setThreadColVisible((prev) => ({ ...prev, ...parsed.threadColVisible }));
        if (Array.isArray(parsed.threadColOrder)) setThreadColOrder(normalizeThreadColOrder(parsed.threadColOrder));
        if (typeof parsed.responseBodyBottomPad === "boolean") setResponseBodyBottomPad(parsed.responseBodyBottomPad);
        if (typeof parsed.collapseLongEnabled === "boolean") setCollapseLongEnabled(parsed.collapseLongEnabled);
        if (typeof parsed.collapseLongLines === "number" && parsed.collapseLongLines >= 0) {
          setCollapseLongLines(Math.min(999, Math.round(parsed.collapseLongLines)));
        }
        if (typeof parsed.collapseLongChars === "number" && parsed.collapseLongChars >= 0) {
          setCollapseLongChars(Math.min(99999, Math.round(parsed.collapseLongChars)));
        }
        if (typeof parsed.collapsePreviewChars === "number" && parsed.collapsePreviewChars >= 0) {
          setCollapsePreviewChars(Math.min(99999, Math.round(parsed.collapsePreviewChars)));
        }
        if (typeof parsed.responseMetaInline === "boolean") setResponseMetaInline(parsed.responseMetaInline);
        if (typeof parsed.showResponseMail === "boolean") setShowResponseMail(parsed.showResponseMail);
        if (typeof parsed.titleClickRefresh === "boolean") setTitleClickRefresh(parsed.titleClickRefresh);
        if (typeof parsed.autoScrollSpeed === "number" && parsed.autoScrollSpeed > 0) setAutoScrollSpeed(parsed.autoScrollSpeed);
        if (typeof parsed.wheelRowScrollEnabled === "boolean") setWheelRowScrollEnabled(parsed.wheelRowScrollEnabled);
        if (typeof parsed.wheelScrollRows === "number" && parsed.wheelScrollRows > 0) {
          setWheelScrollRows(Math.max(1, Math.min(20, Math.round(parsed.wheelScrollRows))));
        }
        if (typeof parsed.autoScrollToSelected === "boolean") setAutoScrollToSelected(parsed.autoScrollToSelected);
        if (typeof parsed.jumpToNewOnRefresh === "boolean") setJumpToNewOnRefresh(parsed.jumpToNewOnRefresh);
      } catch { /* ignore */ }
    };
    // Try localStorage first, then file-based persistence
    applyPrefs(localStorage.getItem(LAYOUT_PREFS_KEY));
    if (isTauriRuntime()) {
      invoke<string>("load_layout_prefs").then((raw) => {
        if (raw) applyPrefs(raw);
        setLayoutPrefsLoaded(true);
      }).catch((e) => {
        console.warn("load_layout_prefs failed", e);
        setLayoutPrefsLoaded(true);
      });
    } else {
      setLayoutPrefsLoaded(true);
    }
    try {
      const composeRaw = localStorage.getItem(COMPOSE_PREFS_KEY);
      if (composeRaw) {
        const cp = JSON.parse(composeRaw) as { name?: string; mail?: string; sage?: boolean; fontSize?: number; forgetName?: boolean; keepDraft?: boolean; keepOpenAfterPost?: boolean };
        if (typeof cp.forgetName === "boolean") setComposeForgetName(cp.forgetName);
        if (typeof cp.keepDraft === "boolean") setComposeKeepDraft(cp.keepDraft);
        if (typeof cp.keepOpenAfterPost === "boolean") setComposeKeepOpenAfterPost(cp.keepOpenAfterPost);
        if (typeof cp.name === "string" && !cp.forgetName) setComposeName(cp.name);
        if (typeof cp.fontSize === "number") setComposeFontSize(cp.fontSize);
        if (typeof cp.mail === "string") setComposeMail(cp.mail);
        // 保存されているのは既定値。起動直後に書き込み欄を開いたときの値も同じ。
        if (typeof cp.sage === "boolean") {
          setComposeSageDefault(cp.sage);
          setComposeSage(cp.sage);
        }
        try {
          const nh = localStorage.getItem(NAME_HISTORY_KEY);
          if (nh) setNameHistory(JSON.parse(nh));
        } catch { /* ignore */ }
      }
    } catch {
      // ignore
    }
    try {
      const bn = localStorage.getItem(BOARD_NAMES_KEY);
      if (bn) {
        const parsed = JSON.parse(bn) as Record<string, unknown>;
        const map: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "string") map[key] = value;
        }
        boardNamesRef.current = map;
      }
    } catch {
      // ignore
    }
    // Restore search history
    try {
      const sh = localStorage.getItem(SEARCH_HISTORY_KEY);
      if (sh) {
        const parsed = JSON.parse(sh) as { thread?: string[]; response?: string[] };
        if (Array.isArray(parsed.thread)) setThreadSearchHistory(parsed.thread);
        if (Array.isArray(parsed.response)) setResponseSearchHistory(parsed.response);
      }
    } catch { /* ignore */ }
    try {
      const raw = localStorage.getItem(RECENT_OPENED_THREADS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as RecentThread[];
        if (Array.isArray(parsed)) {
          setRecentOpenedThreads(
            sortRecentThreads(parsed
              .filter((t): t is RecentThread => Boolean(t && typeof t.threadUrl === "string" && typeof t.title === "string" && typeof t.boardUrl === "string" && typeof t.updatedAt === "number"))
              .slice(0, MAX_RECENT_THREADS))
          );
        }
      }
    } catch { /* ignore */ }
    try {
      const raw = localStorage.getItem(RECENT_POSTED_THREADS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as RecentThread[];
        if (Array.isArray(parsed)) {
          setRecentPostedThreads(
            sortRecentThreads(parsed
              .filter((t): t is RecentThread => Boolean(t && typeof t.threadUrl === "string" && typeof t.title === "string" && typeof t.boardUrl === "string" && typeof t.updatedAt === "number"))
              .slice(0, MAX_RECENT_THREADS))
          );
        }
      }
    } catch { /* ignore */ }
    // Restore board categories cache
    try {
      const boardRaw = localStorage.getItem(BOARD_CACHE_KEY);
      if (boardRaw) {
        const cached = JSON.parse(boardRaw) as BoardCategory[];
        if (Array.isArray(cached) && cached.length > 0) setBoardCategories(cached);
      }
    } catch { /* ignore */ }
    // Restore expanded categories
    try {
      const expRaw = localStorage.getItem(EXPANDED_CATS_KEY);
      if (expRaw) {
        const arr = JSON.parse(expRaw) as string[];
        if (Array.isArray(arr)) setExpandedCategories(new Set(arr));
      }
    } catch { /* ignore */ }
    try {
      const saved = localStorage.getItem(BOARD_TREE_SCROLL_KEY);
      if (saved != null) {
        const n = Number(saved);
        if (Number.isFinite(n) && n >= 0) boardTreeScrollRestoreRef.current = n;
      }
    } catch { /* ignore */ }
    try {
      const saved = localStorage.getItem(FAV_THREADS_SCROLL_KEY);
      if (saved != null) {
        const n = Number(saved);
        if (Number.isFinite(n) && n >= 0) favThreadsScrollRestoreRef.current = n;
      }
    } catch { /* ignore */ }
    // Load thread fetch times
    try {
      const ftRaw = localStorage.getItem(THREAD_FETCH_TIMES_KEY);
      if (ftRaw) threadFetchTimesRef.current = JSON.parse(ftRaw);
    } catch { /* ignore */ }
    // 「ここまで読んだ」の位置から開く設定のために、タブ復元より先に読み込みを始める
    // (state への反映はこの中で行うので、下の一括ロードからは外してある)
    const readMarkersPromise = loadReadMarkers();
    // Restore last selected board
    if (restoreSessionRef.current && pendingLastBoardRef.current) {
      const lb = pendingLastBoardRef.current;
      setSelectedBoard(lb.boardName);
      setLocationInput(lb.url);
      setThreadUrl(lb.url);
      lastBoardUrlRef.current = lb.url;
      setSelectedBoardUrl(lb.url);
      // keepFilter: スレ一覧フィルタを復元している場合に、板の読み込みで
      // フィルタが解除されないようにする (フィルタ無しなら元々 no-op)。
      // 既読数のマップは板と復元フィルタで共有なので、板の読み込みが終わってから
      // フィルタ側の取得を走らせる (下の restoredFilterFetchRef の useEffect)。
      void fetchThreadListFromCurrent(lb.url, { keepFilter: true })
        .finally(() => setStartupBoardFetchDone(true));
      pendingLastBoardRef.current = null;
    } else {
      setStartupBoardFetchDone(true);
    }
    // Restore thread tabs
    // セッション復元が OFF でも、ロック中のタブだけは必ず戻す。ロックは「このタブは
    // 勝手に消えるな」という明示なので、起動のたびに消えるなら意味が無い。
    try {
      const tabsRaw = localStorage.getItem(THREAD_TABS_KEY);
      if (tabsRaw) {
        const parsed = JSON.parse(tabsRaw) as { tabs: ThreadTab[]; activeIndex: number };
        const savedTabs = Array.isArray(parsed.tabs) ? parsed.tabs : [];
        const restoredTabs = restoreSessionRef.current ? savedTabs : savedTabs.filter((t) => t.locked);
        if (restoredTabs.length > 0) {
          setThreadTabs(restoredTabs);
          const idx = typeof parsed.activeIndex === "number" ? parsed.activeIndex : 0;
          // ロックだけ戻したときは添字がずれるので URL で貼り直す。前回のアクティブが
          // 残っていなければ先頭を選ぶ。
          const mapped = restoredTabs.findIndex((t) => t.threadUrl === savedTabs[idx]?.threadUrl);
          const safeIdx = mapped >= 0 ? mapped : Math.min(Math.max(idx, 0), restoredTabs.length - 1);
          setActiveTabIndex(safeIdx);
          const activeTab = restoredTabs[safeIdx];
          if (activeTab) {
            setThreadUrl(activeTab.threadUrl);
            setLocationInput(activeTab.threadUrl);
            if (isTauriRuntime()) {
              Promise.all([
                invoke<string | null>("load_thread_cache", { threadUrl: activeTab.threadUrl }),
                readMarkersPromise,
              ])
                .then(([json, markers]) => {
                  let restored = false;
                  if (json) {
                    const responses = JSON.parse(json) as ThreadResponseItem[];
                    const bm = loadBookmark(activeTab.threadUrl);
                    const savedNo = loadScrollPos(activeTab.threadUrl);
                    const markerNo = readMarkerResumeNo(activeTab.threadUrl, responses, markers);
                    tabCacheRef.current.set(activeTab.threadUrl, {
                      responses,
                      selectedResponse: markerNo ?? bm ?? 1,
                      scrollResponseNo: markerNo ?? (savedNo > 1 ? savedNo : undefined),
                    });
                    setFetchedResponses(responses);
                    // 画像・OGP は遅延ロードで位置がずれるため、復元は再アンカー付きの
                    // scrollToResponseNo を優先する (栞しか無いときだけ選択スクロール)
                    if (markerNo != null) {
                      setSelectedResponse(markerNo);
                      scrollToResponseNo(markerNo, { fallbackForward: true });
                    } else if (savedNo > 1) {
                      setSelectedResponse(bm ?? savedNo);
                      scrollToResponseNo(savedNo);
                    } else if (bm) {
                      selectResponseAndScroll(bm);
                    }
                    restored = responses.length > 0;
                  }
                  // 起動時はレス取得を走らせていないので、キャッシュが無いとレス欄が空のまま
                  // 止まる (以前はそこでプレースホルダのダミー 5 レスが出たままになっていた)。
                  if (!restored) void fetchResponsesFromCurrent(activeTab.threadUrl);
                })
                .catch((e) => {
                  console.warn("load_thread_cache failed", e);
                  void fetchResponsesFromCurrent(activeTab.threadUrl);
                });
            }
          }
        }
      }
    } catch { /* ignore */ }
    tabsRestoredRef.current = true;
    // Silently refresh board list from server
    void fetchBoardCategories();
    void loadFavorites();
    void loadNgFilters();
    void loadNgImageFilter();
    void loadHighlightFilters();
    void loadOgpDomainFilters();
    // Load auth config and auto-login
    if (isTauriRuntime()) {
      invoke<AuthConfig>("load_auth_config").then((cfg) => {
        setAuthConfig(cfg);
        if (cfg.autoLoginBe || cfg.autoLoginUplift) {
          const target = cfg.autoLoginBe && cfg.autoLoginUplift ? "all" : cfg.autoLoginBe ? "be" : "uplift";
          invoke<LoginOutcome[]>("login_with_config", {
            target,
            beEmail: cfg.beEmail,
            bePassword: cfg.bePassword,
            upliftEmail: cfg.upliftEmail,
            upliftPassword: cfg.upliftPassword,
          }).then((results) => {
            for (const r of results) {
              if (r.provider === "Be" && r.success) setBeLoggedIn(true);
              if ((r.provider === "Uplift" || r.provider === "Donguri") && r.success) setRoninLoggedIn(true);
            }
            setStatus(`auto-login: ${results.map((r) => `${r.provider}:${r.success ? "OK" : "NG"}`).join(", ")}`);
          }).catch(() => {});
        }
      }).catch((e) => reportStoreLoadFailure("認証設定", e));
      // Load upload history
      invoke<{ entries: { sourceUrl: string; thumbnail: string; pageUrl: string; fileName: string; uploadedAt: string }[] }>("load_upload_history").then((data) => {
        setUploadHistory(data.entries);
      }).catch((e) => console.warn("upload history load failed:", e));
    }
  }, []);

  useEffect(() => {
    if (!authSaveMsg) return;
    const timer = window.setTimeout(() => setAuthSaveMsg(""), 3000);
    return () => window.clearTimeout(timer);
  }, [authSaveMsg]);

  useEffect(() => {
    if (!nameClearMsg) return;
    const timer = window.setTimeout(() => setNameClearMsg(""), 3000);
    return () => window.clearTimeout(timer);
  }, [nameClearMsg]);

  useEffect(() => {
    if (!tabsRestoredRef.current) return;
    // 起動直後は、復元した setThreadTabs がまだ反映されていない空の状態で走る。
    // ここで書くと保存済みのタブを空で上書きしてしまう (復元しない設定のときは
    // 上書きしたまま誰も戻さないので、後から設定を ON にしても何も戻らなくなる)。
    // StrictMode では effect が 2 回走るので実行回数では数えず、「このセッションで
    // まだ一度もタブを持っていない」状態の空書き込みだけを落とす。タブを一度でも
    // 持てば以降は空も書くので、全部閉じた状態はそのまま保存される。
    if (threadTabs.length === 0 && !tabsDirtyRef.current) return;
    tabsDirtyRef.current = true;
    saveUiJson(THREAD_TABS_KEY, JSON.stringify({ tabs: threadTabs, activeIndex: activeTabIndex }));
  }, [threadTabs, activeTabIndex]);


  useEffect(() => {
    if (boardPaneTab !== "boards") return;
    if (!boardTreeRef.current) return;
    const saved = boardTreeScrollRestoreRef.current;
    if (saved == null) return;
    boardTreeRef.current.scrollTop = saved;
  }, [boardPaneTab, boardCategories]);

  useEffect(() => {
    if (boardPaneTab !== "fav-threads") return;
    if (!favThreadsRef.current) return;
    const saved = favThreadsScrollRestoreRef.current;
    if (saved == null) return;
    favThreadsRef.current.scrollTop = saved;
  }, [boardPaneTab, favorites.threads, recentOpenedThreads, recentPostedThreads, favRecentExpanded, favRecentPostedExpanded]);

  useEffect(() => {
    try { localStorage.setItem(BOARD_PANE_TAB_KEY, boardPaneTab); } catch { /* ignore */ }
  }, [boardPaneTab]);
  useEffect(() => {
    try { localStorage.setItem(FAV_RECENT_EXPANDED_KEY, favRecentExpanded ? "1" : "0"); } catch { /* ignore */ }
  }, [favRecentExpanded]);
  useEffect(() => {
    try { localStorage.setItem(FAV_RECENT_POSTED_EXPANDED_KEY, favRecentPostedExpanded ? "1" : "0"); } catch { /* ignore */ }
  }, [favRecentPostedExpanded]);

  // 「クリックで表示」(サムネの自動読み込み OFF / サイズ制限) の枠を画像に差し替える。
  // 本文とポップアップの両方から呼ぶ。ポップアップは本文ペインの外に描くので、
  // 本文側のクリック委譲では拾えない。
  // Imgur アルバムを画像の直リンクの一覧に解決して imgurAlbums に入れる。
  // 失敗や画像が 1 枚も無い (動画だけの) アルバムは null にして、リンクのままにする。
  const resolveImgurAlbum = (key: string, url: string) => {
    if (!isTauriRuntime()) return;
    const requested = imgurAlbumRequestedRef.current;
    if (requested.has(key)) return;
    requested.add(key);
    invoke<{ images: string[]; unlisted: number }>("resolve_imgur_album", { url })
      .then((album) => {
        const entry: ImgurAlbumEntry = album.images.length > 0 ? { images: album.images, unlisted: album.unlisted } : null;
        setImgurAlbums((prev) => ({ ...prev, [key]: entry }));
      })
      .catch((err) => {
        console.warn("resolve_imgur_album failed", url, err);
        setImgurAlbums((prev) => ({ ...prev, [key]: null }));
      });
  };
  const resolveImgurAlbumRef = useRef(resolveImgurAlbum);
  resolveImgurAlbumRef.current = resolveImgurAlbum;
  // 「アルバムを確認中…」の枠が画面に近づいたら解決する。本文ペインとポップアップの
  // どちらにも出るので、root を決めずにビューポート基準で見張る (祖先のスクロール
  // 領域で隠れている間は交差しない)。描画のたびに新しい枠を登録する。
  useEffect(() => {
    let io = imgurAlbumObserverRef.current;
    if (!io) {
      io = new IntersectionObserver(
        (entries, obs) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const slot = entry.target as HTMLElement;
            obs.unobserve(slot);
            const key = slot.dataset.imgurAlbum;
            const url = slot.dataset.albumUrl;
            if (key && url) resolveImgurAlbumRef.current(key, url);
          }
        },
        { rootMargin: "300px" },
      );
      imgurAlbumObserverRef.current = io;
    }
    const observer = io;
    document.querySelectorAll<HTMLElement>(".imgur-album-slot[data-imgur-album]").forEach((slot) => observer.observe(slot));
  });
  useEffect(() => () => {
    imgurAlbumObserverRef.current?.disconnect();
    imgurAlbumObserverRef.current = null;
  }, []);
  // 読み込めなかったサムネイル (リンク切れ・一時アップローダーの期限切れなど) を、
  // 枠線だけが細く残る壊れた <img> の代わりに ImageOff のアイコンにする。
  // error はバブリングしないので document でキャプチャして拾う。画像ビューアは
  // 開いても何も出ないので開かないようにし、確かめたいときは本文のリンクから開いてもらう。
  useEffect(() => {
    const onError = (ev: Event) => {
      const img = ev.target;
      if (!(img instanceof HTMLImageElement) || !img.classList.contains("response-thumb")) return;
      const link = img.closest<HTMLElement>(".thumb-link");
      if (!link) return;
      console.warn("thumbnail failed to load:", img.getAttribute("src"));
      link.classList.add("thumb-broken");
      link.removeAttribute("data-lightbox-src");
      link.title = "画像を読み込めませんでした (リンク切れ)";
      link.innerHTML = BROKEN_THUMB_ICON_HTML;
    };
    // 読み込めたサムネは下地 (読み込み前の灰色の枠) を消す。枠の大きさは前後で同じ。
    const onLoad = (ev: Event) => {
      const img = ev.target;
      if (!(img instanceof HTMLImageElement) || !img.classList.contains("response-thumb")) return;
      img.classList.add("thumb-loaded");
    };
    document.addEventListener("error", onError, true);
    document.addEventListener("load", onLoad, true);
    return () => {
      document.removeEventListener("error", onError, true);
      document.removeEventListener("load", onLoad, true);
    };
  }, []);

  const revealedGateHtmlRef = useRef(new WeakMap<HTMLElement, string>());
  const revealGatedThumb = (gateBlocked: HTMLElement) => {
    const albumKey = gateBlocked.dataset.revealImgurAlbum;
    if (albumKey) {
      const url = gateBlocked.dataset.albumUrl;
      setImgurAlbumsRevealed((prev) => new Set(prev).add(albumKey));
      if (url) resolveImgurAlbum(albumKey, url);
      return;
    }
    const videoSrc = gateBlocked.dataset.revealVideo;
    if (videoSrc) {
      const parent = gateBlocked.closest<HTMLElement>(".video-gate");
      if (!parent) return;
      // 属性は DOM API で入れる (投稿由来の URL を innerHTML に戻さない)。
      const video = document.createElement("video");
      video.className = "inline-video";
      video.controls = true;
      video.preload = "metadata";
      video.playsInline = true;
      // 再生できない (サーバーが拒否する / 形式に対応していない) ときは
      // 黒い枠を残さず、本文のリンクから開くよう案内する。
      video.addEventListener("error", () => {
        console.warn("inline video failed:", videoSrc);
        parent.innerHTML = `<span class="thumb-gate-blocked">この動画はここで再生できません — 本文のリンクから開いてください</span>`;
      }, { once: true });
      video.src = `${videoSrc}#t=0.1`;
      parent.replaceChildren(video);
      return;
    }
    const src = gateBlocked.dataset.revealSrc;
    if (!src) return;
    const parent = gateBlocked.closest<HTMLElement>(".thumb-size-gate");
    if (!parent) return;
    // 「×」で隠し直せるよう、差し替える前の枠 (自前で組んだ HTML) を覚えておく。
    const gateHtml = parent.innerHTML;
    // YouTube のサムネは ▶ の重ね表示ごと作り直す。
    parent.innerHTML = parent.classList.contains("youtube-thumb")
      ? `<img class="response-thumb youtube-thumb-img" src="${src}" loading="lazy" referrerpolicy="no-referrer" alt="YouTube" /><span class="youtube-play-icon" aria-hidden="true">▶</span>`
      : `<img class="response-thumb" src="${src}" loading="lazy" referrerpolicy="no-referrer" alt="" />`;
    const hideBtn = document.createElement("button");
    hideBtn.type = "button";
    hideBtn.className = "thumb-hide-btn";
    hideBtn.title = "画像を隠す";
    hideBtn.setAttribute("aria-label", "画像を隠す");
    hideBtn.textContent = "×";
    parent.appendChild(hideBtn);
    revealedGateHtmlRef.current.set(parent, gateHtml);
  };
  // 「クリックで表示」から出した画像を「×」で元の枠に戻す。
  const hideRevealedThumb = (btn: HTMLElement) => {
    const parent = btn.closest<HTMLElement>(".thumb-size-gate");
    if (!parent) return;
    const gateHtml = revealedGateHtmlRef.current.get(parent);
    if (gateHtml == null) return;
    revealedGateHtmlRef.current.delete(parent);
    parent.innerHTML = gateHtml;
  };
  const handlePopupImageClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const hideBtn = target.closest<HTMLElement>(".thumb-hide-btn");
    if (hideBtn) {
      e.preventDefault();
      e.stopPropagation();
      hideRevealedThumb(hideBtn);
      return;
    }
    const gateBlocked = target.closest<HTMLElement>(".thumb-gate-blocked");
    if (gateBlocked) {
      e.preventDefault();
      e.stopPropagation();
      revealGatedThumb(gateBlocked);
      return;
    }
    const anchor = target.closest<HTMLElement>(".anchor-ref");
    if (anchor) {
      e.preventDefault();
      const ids = getAnchorIds(anchor);
      const first = ids.find((id) => responseItems.some((r) => r.id === id));
      if (first) {
        selectResponseAndScroll(first);
        setAnchorPopup(null);
        setBackRefPopup(null);
        setNestedPopups([]);
        setIdPopup(null);
        setStatus(`jumped to >>${first}`);
      }
      return;
    }
    const bodyLink = target.closest<HTMLAnchorElement>("a.body-link");
    if (bodyLink) {
      e.preventDefault();
      const url = bodyLink.getAttribute("href");
      if (url && isTouchMode() && hoverPreviewEnabled && /\.(jpg|jpeg|png|gif|webp)(\?|$)/i.test(url)) {
        showHoverPreview(url);
        return;
      }
      if (url && isTauriRuntime()) {
        void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
      } else if (url) {
        window.open(url, "_blank");
      }
      return;
    }
    if (target.classList.contains("response-thumb")) {
      e.preventDefault();
      const thumbLink = target.closest<HTMLElement>("[data-lightbox-src]");
      const url = thumbLink?.dataset.lightboxSrc ?? "";
      if (isTouchMode() && hoverPreviewEnabled && !thumbLink?.classList.contains("youtube-thumb")) {
        const src = target.getAttribute("src") ?? url;
        if (src) {
          showHoverPreview(src);
          return;
        }
      }
      if (url && isTauriRuntime()) {
        void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
      } else if (url) {
        window.open(url, "_blank");
      }
    }
  };

  const hideHoverPreview = () => {
    hoverPreviewSrcRef.current = null;
    if (hoverPreviewShowTimerRef.current) {
      clearTimeout(hoverPreviewShowTimerRef.current);
      hoverPreviewShowTimerRef.current = null;
    }
    if (hoverPreviewHideTimerRef.current) {
      clearTimeout(hoverPreviewHideTimerRef.current);
      hoverPreviewHideTimerRef.current = null;
    }
    if (hoverPreviewRef.current) hoverPreviewRef.current.style.display = "none";
  };

  const zoomHoverPreview = (deltaPercent: number) => {
    const next = Math.max(10, Math.min(500, hoverPreviewZoomRef.current + deltaPercent));
    hoverPreviewZoomRef.current = next;
    if (hoverPreviewImgRef.current) hoverPreviewImgRef.current.style.transform = `scale(${next / 100})`;
  };

  const showHoverPreview = (src: string) => {
    if (hoverPreviewHideTimerRef.current) {
      clearTimeout(hoverPreviewHideTimerRef.current);
      hoverPreviewHideTimerRef.current = null;
    }
    const show = () => {
      if (src !== hoverPreviewSrcRef.current) {
        hoverPreviewSrcRef.current = src;
        hoverPreviewZoomRef.current = 100;
        if (hoverPreviewImgRef.current) {
          hoverPreviewImgRef.current.src = src;
          hoverPreviewImgRef.current.style.width = "auto";
          hoverPreviewImgRef.current.style.transform = "scale(1)";
        }
      }
      if (hoverPreviewRef.current) {
        hoverPreviewRef.current.style.display = "block";
        hoverPreviewRef.current.scrollTop = 0;
        hoverPreviewRef.current.scrollLeft = 0;
      }
      hoverPreviewShownAtRef.current = Date.now();
    };
    if (hoverPreviewShowTimerRef.current) {
      clearTimeout(hoverPreviewShowTimerRef.current);
      hoverPreviewShowTimerRef.current = null;
    }
    // タップで開いたときは待たせない。
    const delay = isTouchMode() ? 0 : hoverPreviewDelayRef.current;
    if (delay > 0 && src !== hoverPreviewSrcRef.current) {
      hoverPreviewShowTimerRef.current = setTimeout(show, delay);
    } else {
      show();
    }
  };

  const handlePopupImageHover = (e: React.MouseEvent) => {
    // タップ直後に合成される mousemove でここが走ると、指の下に出たプレビューへ
    // 同じタップの click が落ちて即座に閉じてしまう。タッチでは click 側で開く。
    if (isTouchMode()) return;
    const target = e.target as HTMLElement;
    if (!e.ctrlKey && !hoverPreviewEnabled) return;
    const thumb = target.closest<HTMLImageElement>("img.response-thumb");
    if (thumb) {
      const src = thumb.getAttribute("src");
      if (!src) return;
      showHoverPreview(src);
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a.body-link");
    const href = link?.getAttribute("href");
    if (href && /\.(jpg|jpeg|png|gif|webp)(\?|$)/i.test(href)) {
      showHoverPreview(href);
    }
  };

  useEffect(() => {
    return () => {
      if (anchorPopupCloseTimer.current) {
        clearTimeout(anchorPopupCloseTimer.current);
        anchorPopupCloseTimer.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const measurePaneBounds = () => {
      // 最小化やバックグラウンド化の途中では、WebView の幅・高さが 0 の状態で
      // resize が飛んでくる。その大きさで上限を決めると全ペインが最小幅まで潰れ、
      // 復帰しても上限が緩むだけで元の幅には戻らない。実サイズが無い間は測らない。
      if (window.innerWidth <= 0 || window.innerHeight <= 0) return;
      const apply = (board: number, thread: number) => {
        setPaneMaxPx((prev) => (prev.board === board && prev.thread === thread ? prev : { board, thread }));
      };
      if (paneLayoutMode === "river") {
        const board = Math.max(
          MIN_BOARD_PANE_PX,
          window.innerWidth - MIN_THREAD_PANE_PX - MIN_RESPONSE_PANE_PX - SPLITTER_PX * 2
        );
        apply(board, Math.max(
          MIN_THREAD_PANE_PX,
          window.innerWidth - Math.min(boardPanePx, board) - MIN_RESPONSE_PANE_PX - SPLITTER_PX * 2
        ));
        return;
      }
      const board = Math.max(
        MIN_BOARD_PANE_PX,
        window.innerWidth - MIN_RESPONSE_PANE_PX - SPLITTER_PX
      );
      // 高さがまだ測れていないときも上限を掛けない。0 を基準にすると最小値まで潰れる。
      const layoutHeight = responseLayoutRef.current?.clientHeight || 0;
      apply(board, layoutHeight > 0
        ? Math.max(MIN_THREAD_PANE_PX, layoutHeight - MIN_RESPONSE_BODY_PX - SPLITTER_PX)
        : Number.MAX_SAFE_INTEGER);
    };

    measurePaneBounds();
    window.addEventListener("resize", measurePaneBounds);
    return () => window.removeEventListener("resize", measurePaneBounds);
  }, [boardPanePx, threadPanePx, paneLayoutMode]);

  useEffect(() => {
    const closeHoverPreview = () => {
      hoverPreviewSrcRef.current = null;
      if (hoverPreviewShowTimerRef.current) {
        clearTimeout(hoverPreviewShowTimerRef.current);
        hoverPreviewShowTimerRef.current = null;
      }
      if (hoverPreviewHideTimerRef.current) {
        clearTimeout(hoverPreviewHideTimerRef.current);
        hoverPreviewHideTimerRef.current = null;
      }
      if (hoverPreviewRef.current) hoverPreviewRef.current.style.display = "none";
    };
    // mousemove / mouseup ではなく pointermove / pointerup を購読する。タッチのドラッグは
    // マウスイベントを一切合成しないため、mouse 系のままだと指では何も動かせなかった。
    // PointerEvent は MouseEvent を継承しているので clientX/clientY の扱いは従来どおり。
    const onPointerMove = (event: MouseEvent) => {
      const cdrag = composeDragRef.current;
      if (cdrag) {
        setComposePos(clampComposePosition(
          cdrag.startPosX + (event.clientX - cdrag.startX),
          cdrag.startPosY + (event.clientY - cdrag.startY),
        ));
        return;
      }
      const ntdrag = newThreadDragRef.current;
      if (ntdrag) {
        const pos = clampNewThreadPosition(
          ntdrag.startPosX + (event.clientX - ntdrag.startX),
          ntdrag.startPosY + (event.clientY - ntdrag.startY),
        );
        // mousemove ごとに localStorage へ書くと重いので、位置は覚えておいて mouseup で保存する
        ntdrag.last = pos;
        setNewThreadDialogPos(pos);
        return;
      }
      const edrag = emojiPickerDragRef.current;
      if (edrag) {
        setEmojiPickerPos(clampEmojiPickerPosition(
          edrag.startPosX + (event.clientX - edrag.startX),
          edrag.startPosY + (event.clientY - edrag.startY),
        ));
        return;
      }
      const pdrag = panelDragRef.current;
      if (pdrag) {
        const pos = clampFloatingPosition(
          pdrag.startPosX + (event.clientX - pdrag.startX),
          pdrag.startPosY + (event.clientY - pdrag.startY),
          pdrag.w,
          pdrag.h,
        );
        setPanelPositions((prev) => ({ ...prev, [pdrag.key]: { ...pos, w: pdrag.w, h: pdrag.h } }));
        return;
      }
      const cresize = composeResizeRef.current;
      if (cresize) {
        const dx = event.clientX - cresize.startX;
        const dy = event.clientY - cresize.startY;
        const minW = 420;
        const minH = 240;
        const e = cresize.edge;
        let newW = cresize.startW;
        let newH = cresize.startH;
        let newX = cresize.startPosX;
        let newY = cresize.startPosY;
        // 大きさは画面の端までで止める。位置だけを画面内へ寄せると、カーソルが
        // ウィンドウの外へ出たときに、掴んでいない反対側の端まで動いてしまう。
        if (e.includes("r")) newW = Math.max(minW, Math.min(cresize.startW + dx, window.innerWidth - cresize.startPosX));
        if (e.includes("l")) {
          newW = Math.max(minW, Math.min(cresize.startW - dx, cresize.startPosX + cresize.startW));
          newX = cresize.startPosX + (cresize.startW - newW);
        }
        if (e.includes("b")) newH = Math.max(minH, Math.min(cresize.startH + dy, window.innerHeight - cresize.startPosY));
        if (e.includes("t")) {
          newH = Math.max(minH, Math.min(cresize.startH - dy, cresize.startPosY + cresize.startH));
          newY = cresize.startPosY + (cresize.startH - newH);
        }
        setComposeSize({ w: newW, h: newH });
        setComposePos(clampComposePosition(newX, newY, newW, newH));
        return;
      }
      const drag = resizeDragRef.current;
      if (!drag) return;

      if (drag.mode === "col-resize") {
        const delta = event.clientX - drag.startX;
        const newWidth = Math.max(MIN_COL_WIDTH, drag.reverse ? drag.startWidth - delta : drag.startWidth + delta);
        setThreadColWidths((prev) => ({ ...prev, [drag.colKey]: newWidth }));
        return;
      }

      if (drag.mode === "compose-dock") {
        const deltaY = event.clientY - drag.startY;
        setComposeDockPx(clamp(drag.startHeightPx - deltaY, MIN_COMPOSE_DOCK_PX, drag.maxHeightPx));
        return;
      }

      if (drag.mode === "tab-rows") {
        const deltaRows = Math.round((event.clientY - drag.startY) / drag.rowHeightPx);
        setTabRows(clamp(drag.startRows + deltaRows, MIN_TAB_ROWS, MAX_TAB_ROWS));
        return;
      }

      if (drag.mode === "narrow-board" || drag.mode === "narrow-thread") {
        const next = clamp(
          drag.startHeightPx + (event.clientY - drag.startY),
          MIN_NARROW_PANE_PX,
          drag.maxHeightPx,
        );
        if (drag.mode === "narrow-board") setNarrowBoardPanePx(next);
        else setNarrowThreadPanePx(next);
        return;
      }

      if (drag.mode === "response-rows") {
        const deltaY = event.clientY - drag.startY;
        const maxThread = Math.max(
          MIN_THREAD_PANE_PX,
          drag.responseLayoutHeight - MIN_RESPONSE_BODY_PX - SPLITTER_PX
        );
        const nextThread = clamp(drag.startThreadPx + deltaY, MIN_THREAD_PANE_PX, maxThread);
        setThreadPanePx(nextThread);
        setResponseTopRatio((nextThread / Math.max(drag.responseLayoutHeight, 1)) * 100);
        return;
      }
      const deltaX = event.clientX - drag.startX;
      if (drag.mode === "board-thread") {
        const maxBoard = paneLayoutMode === "river"
          ? Math.max(
            MIN_BOARD_PANE_PX,
            window.innerWidth - drag.startThreadPx - MIN_RESPONSE_PANE_PX - SPLITTER_PX * 2
          )
          : Math.max(
            MIN_BOARD_PANE_PX,
            window.innerWidth - MIN_RESPONSE_PANE_PX - SPLITTER_PX
          );
        const nextBoard = clamp(drag.startBoardPx + deltaX, MIN_BOARD_PANE_PX, maxBoard);
        setBoardPanePx(nextBoard);
        return;
      }
      if (drag.mode === "thread-response" && paneLayoutMode === "river") {
        const maxThread = Math.max(
          MIN_THREAD_PANE_PX,
          window.innerWidth - drag.startBoardPx - MIN_RESPONSE_PANE_PX - SPLITTER_PX * 2
        );
        const nextThread = clamp(drag.startThreadPx + deltaX, MIN_THREAD_PANE_PX, maxThread);
        setThreadPanePx(nextThread);
      }
    };

    // pointerup に加えて pointercancel でも終了させる。タッチではブラウザがジェスチャを
    // 引き取った時点で pointercancel だけが飛び、pointerup が来ないことがある。
    const onPointerUp = () => {
      if (composeDragRef.current) {
        composeDragRef.current = null;
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        setComposePos((p) => (p ? clampComposePosition(p.x, p.y) : p));
        return;
      }
      if (newThreadDragRef.current) {
        const last = newThreadDragRef.current.last;
        newThreadDragRef.current = null;
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        if (last) {
          const p = clampNewThreadPosition(last.x, last.y);
          setNewThreadDialogPos(p);
          try { localStorage.setItem(NEW_THREAD_POS_KEY, JSON.stringify(p)); } catch { /* ignore */ }
        }
        return;
      }
      if (emojiPickerDragRef.current) {
        emojiPickerDragRef.current = null;
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        setEmojiPickerPos((p) => (p ? clampEmojiPickerPosition(p.x, p.y) : p));
        return;
      }
      if (panelDragRef.current) {
        panelDragRef.current = null;
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        return;
      }
      if (composeResizeRef.current) {
        composeResizeRef.current = null;
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        setComposePos((p) => (p ? clampComposePosition(p.x, p.y) : p));
        return;
      }
      if (!resizeDragRef.current) return;
      resizeDragRef.current = null;
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };

    const onWheel = (event: WheelEvent) => {
      if (!hoverPreviewSrcRef.current || !event.ctrlKey) return;
      event.preventDefault();
      const next = Math.max(10, Math.min(500, hoverPreviewZoomRef.current + (event.deltaY < 0 ? 20 : -20)));
      hoverPreviewZoomRef.current = next;
      if (hoverPreviewImgRef.current) hoverPreviewImgRef.current.style.transform = `scale(${next / 100})`;
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("wheel", onWheel, { passive: false });

    // Save window size on resize (debounced) — skip while maximized
    let resizeTimer: ReturnType<typeof setTimeout>;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(async () => {
        if (isTauriRuntime()) {
          try {
            const { getCurrentWindow } = await import("@tauri-apps/api/window");
            if (await getCurrentWindow().isMaximized()) return;
          } catch { /* proceed with save */ }
        }
        const width = window.innerWidth;
        const height = window.innerHeight;
        localStorage.setItem(WINDOW_STATE_KEY, JSON.stringify({ width, height }));
        if (isTauriRuntime()) {
          void invoke("save_window_size", { width, height }).catch((e: unknown) => console.warn("save_window_size failed", e));
        }
      }, 300);
    };
    window.addEventListener("resize", onResize);

    const onViewportResize = () => {
      if (window.innerWidth <= 0 || window.innerHeight <= 0) return;
      setComposePos((p) => {
        if (!p) return p;
        const c = clampComposePosition(p.x, p.y);
        return c.x === p.x && c.y === p.y ? p : c;
      });
      setNewThreadDialogPos((p) => {
        if (!p) return p;
        const c = clampNewThreadPosition(p.x, p.y);
        return c.x === p.x && c.y === p.y ? p : c;
      });
      setEmojiPickerPos((p) => {
        if (!p) return p;
        const c = clampEmojiPickerPosition(p.x, p.y);
        return c.x === p.x && c.y === p.y ? p : c;
      });
      setPanelPositions((prev) => {
        let next = prev;
        for (const key of Object.keys(prev) as DraggablePanelKey[]) {
          const p = prev[key];
          if (!p) continue;
          const c = clampFloatingPosition(p.x, p.y, p.w, p.h);
          if (c.x !== p.x || c.y !== p.y) next = { ...next, [key]: { ...p, ...c } };
        }
        return next;
      });
    };
    window.addEventListener("resize", onViewportResize);

    return () => {
      closeHoverPreview();
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("wheel", onWheel as EventListener);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("resize", onViewportResize);
      clearTimeout(resizeTimer);
    };
  }, [paneLayoutMode]);

  // Mouse gesture detection
  useEffect(() => {
    if (!mouseGestureEnabled) return;

    const THRESHOLD = 30;
    const detectDir = (dx: number, dy: number): "up" | "down" | "left" | "right" | null => {
      const ax = Math.abs(dx);
      const ay = Math.abs(dy);
      if (ax < THRESHOLD && ay < THRESHOLD) return null;
      if (ax > ay) return dx > 0 ? "right" : "left";
      return dy > 0 ? "down" : "up";
    };

    const drawTrail = (pts: { x: number; y: number }[]) => {
      const cv = gestureCanvasRef.current;
      if (!cv) return;
      const ctx = cv.getContext("2d");
      if (!ctx) return;
      cv.width = window.innerWidth;
      cv.height = window.innerHeight;
      ctx.clearRect(0, 0, cv.width, cv.height);
      if (pts.length < 2) return;
      ctx.strokeStyle = "rgba(255, 80, 80, 0.7)";
      ctx.lineWidth = 3;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    };

    const clearTrail = () => {
      const cv = gestureCanvasRef.current;
      if (!cv) return;
      const ctx = cv.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, cv.width, cv.height);
    };

    const executeGesture = (dirs: string[]) => {
      const key = dirs.join(",");
      const action = gestureBindings[key] ?? "none";
      switch (action) {
        case "prevTab": {
          const len = threadTabs.length;
          if (len > 1) onTabClick((activeTabIndex - 1 + len) % len);
          break;
        }
        case "nextTab": {
          const len = threadTabs.length;
          if (len > 1) onTabClick((activeTabIndex + 1) % len);
          break;
        }
        case "reloadThread":
          void fetchResponsesFromCurrent();
          break;
        case "reloadAllTabs":
          void refreshAllTabs();
          break;
        case "scrollTop":
          scrollResponsesToTop(null);
          break;
        case "scrollBottom":
          scrollResponsesToBottom();
          break;
        case "closeTab":
          if (activeTabIndex >= 0) closeTab(activeTabIndex);
          break;
        case "closeOtherTabs":
          if (activeTabIndex >= 0) closeOtherTabs(activeTabIndex);
          break;
        case "closeTabsRight":
          if (activeTabIndex >= 0) closeTabsRight(activeTabIndex);
          break;
        case "closeTabsLeft":
          if (activeTabIndex >= 0) closeTabsLeft(activeTabIndex);
          break;
        case "closeAllTabs":
          closeAllTabs();
          break;
        case "reloadThreadList":
          void fetchThreadListFromCurrent();
          break;
        case "purgeCache":
          // キャッシュを消すとタブの中身が無くなるので purgeThreadCache 側でタブも閉じる。
          // 確認は出さない (タブ右クリックの「キャッシュから削除」と挙動を揃える)。
          runOnActiveThread(purgeThreadCache);
          break;
        case "toggleDark":
          setDarkMode((v) => !v);
          break;
        case "openSettings":
          setSettingsOpen(true);
          break;
        case "toggleThumbMask":
          setThumbMaskEnabled((v) => !v);
          break;
        default:
          break;
      }
    };

    const onGestureMouseDown = (e: MouseEvent) => {
      if (e.button !== 2) return;
      gestureRef.current = {
        active: false,
        startX: e.clientX,
        startY: e.clientY,
        dirs: [],
        lastX: e.clientX,
        lastY: e.clientY,
        points: [{ x: e.clientX, y: e.clientY }],
      };
      gestureBlockContextRef.current = false;
    };

    const onGestureMouseMove = (e: MouseEvent) => {
      const g = gestureRef.current;
      if (!g) return;
      const dx = e.clientX - g.lastX;
      const dy = e.clientY - g.lastY;
      const dir = detectDir(dx, dy);
      if (dir) {
        if (g.dirs.length === 0 || g.dirs[g.dirs.length - 1] !== dir) {
          g.dirs.push(dir);
        }
        g.lastX = e.clientX;
        g.lastY = e.clientY;
        g.active = true;
      }
      if (g.active) {
        g.points.push({ x: e.clientX, y: e.clientY });
        drawTrail(g.points);
      }
    };

    const onGestureMouseUp = (e: MouseEvent) => {
      const g = gestureRef.current;
      if (!g) return;
      if (g.active && g.dirs.length > 0) {
        executeGesture(g.dirs);
        gestureBlockContextRef.current = true;
      }
      gestureRef.current = null;
      clearTrail();
    };

    const onGestureContextMenu = (e: MouseEvent) => {
      if (gestureBlockContextRef.current) {
        e.preventDefault();
        e.stopPropagation();
        gestureBlockContextRef.current = false;
      }
    };

    window.addEventListener("mousedown", onGestureMouseDown);
    window.addEventListener("mousemove", onGestureMouseMove);
    window.addEventListener("mouseup", onGestureMouseUp);
    window.addEventListener("contextmenu", onGestureContextMenu, true);

    return () => {
      window.removeEventListener("mousedown", onGestureMouseDown);
      window.removeEventListener("mousemove", onGestureMouseMove);
      window.removeEventListener("mouseup", onGestureMouseUp);
      window.removeEventListener("contextmenu", onGestureContextMenu, true);
      gestureRef.current = null;
      clearTrail();
    };
  }, [mouseGestureEnabled, activeTabIndex, threadTabs, gestureBindings]);

  // マウスの「戻る」(第4ボタン) で、自動開閉が畳んだスレ一覧を出し直す。
  // mousedown ではなく mouseup で見る: レスペインの onMouseDown が先に走るので、
  // 畳む処理より後に出し直さないと一瞬で畳まれ直す。
  useEffect(() => {
    if (!threadPaneAutoToggle || !threadPaneBackRestore) return;
    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 3) return;
      // 既定の「戻る」を止める。履歴は1件なので実際には何も起きないが、
      // WebView 側の実装に任せない。
      e.preventDefault();
      restoreThreadPaneFromBack();
    };
    window.addEventListener("mouseup", onMouseUp);
    return () => window.removeEventListener("mouseup", onMouseUp);
  }, [threadPaneAutoToggle, threadPaneBackRestore]);

  // 書き込み中は積んでおいて、終わってから最新の 1 件だけ書く。
  const flushLayoutPrefs = () => {
    if (layoutPrefsResetRef.current) return;
    if (layoutPrefsSavingRef.current) return;
    const payload = layoutPrefsPendingRef.current;
    if (payload === null) return;
    layoutPrefsPendingRef.current = null;
    layoutPrefsSavingRef.current = true;
    const writeId = ++layoutPrefsWriteIdRef.current;
    const done = () => {
      // 打ち切った後に遅れて返ってきた分。次の書き込みが既に始まっているので何もしない。
      if (layoutPrefsWriteIdRef.current !== writeId) return;
      layoutPrefsSavingRef.current = false;
      flushLayoutPrefs();
    };
    // 応答が返らないまま待ち続けると、以降の変更が一切保存されなくなる。
    // 最小化中に投げた呼び出しで実際に起きるので、一定時間で見切って次を流す。
    const timer = setTimeout(() => {
      console.warn("save_layout_prefs timed out; retrying");
      if (layoutPrefsPendingRef.current === null) layoutPrefsPendingRef.current = payload;
      done();
    }, SAVE_LAYOUT_PREFS_TIMEOUT_MS);
    void invoke("save_layout_prefs", { prefs: payload })
      .catch((e) => console.warn("save_layout_prefs failed", e))
      .finally(() => {
        clearTimeout(timer);
        done();
      });
  };

  useEffect(() => {
    if (!layoutPrefsLoaded || layoutPrefsResetRef.current) return;
    const payload = JSON.stringify({
      boardPanePx,
      threadPanePx,
      responseTopRatio,
      narrowBoardPanePx,
      narrowThreadPanePx,
      paneLayoutMode,
      boardPaneHidden,
      // 自動開閉中は畳んだ状態を持ち越さない。true のまま保存すると、あとで
      // 自動開閉を切ったときに、覚えのない「隠れたまま起動」が一度だけ起きる。
      threadPaneHidden: threadPaneAutoToggle ? false : threadPaneHidden,
      responsePaneHidden,
      threadPaneAutoToggle,
      threadPaneBackRestore,
      boardsFontSize,
      threadsFontSize,
      responsesFontSize,
      tabFontSize,
      darkMode,
      glassMode,
      glassLite,
      glassUltraLite,
      fontFamily,
      textThicken,
      threadColWidths,
      showBoardButtons,
      favBoardButtonEnabled,
      toolBarVisible,
      responseNavBarVisible,
      statusBarVisible,
      tabBarVisible,
      keepSortOnRefresh,
      composeSubmitKey,
      typingConfettiEnabled,
      typingComboEnabled,
      imageSizeLimit,
      hoverPreviewEnabled,
      idPopupEnabled,
      idColorEnabled,
      responseHoverHighlightEnabled,
      lastBoard: lastBoardUrlRef.current ? { boardName: selectedBoard, url: lastBoardUrlRef.current } : undefined,
      hoverPreviewDelay,
      hoverPreviewFitEnabled,
      hotResponseThreshold,
      hotResponseRedEnabled,
      thumbSize,
      thumbMaskEnabled,
      thumbMaskStrength,
      thumbMaskForceOnStart,
      youtubeThumbsEnabled,
      thumbAutoLoadEnabled,
      ogpCardsEnabled,
      tweetCardsEnabled,
      restoreSession,
      openAtReadMarker,
      autoRefreshInterval,
      alwaysOnTop,
      mouseGestureEnabled,
      gestureBindings,
      threadAgeColorEnabled,
      disabledShortcuts,
      dblClickAction,
      composeSize: composeSize ?? undefined,
      composePos: composePos ?? undefined,
      composeDocked,
      composeOpenOnStartup,
      composeDockPx,
      tabRows,
      threadColVisible,
      threadColOrder,
      responseBodyBottomPad,
      collapseLongEnabled,
      collapseLongLines,
      collapseLongChars,
      collapsePreviewChars,
      responseMetaInline,
      showResponseMail,
      titleClickRefresh,
      autoScrollSpeed,
      autoScrollToSelected,
      jumpToNewOnRefresh,
      wheelRowScrollEnabled,
      wheelScrollRows,
    });
    localStorage.setItem(LAYOUT_PREFS_KEY, payload);
    if (isTauriRuntime()) {
      layoutPrefsPendingRef.current = payload;
      flushLayoutPrefs();
    }
  }, [layoutPrefsLoaded, boardPanePx, threadPanePx, responseTopRatio, narrowBoardPanePx, narrowThreadPanePx, paneLayoutMode, boardPaneHidden, threadPaneHidden, responsePaneHidden, threadPaneAutoToggle, threadPaneBackRestore, boardsFontSize, threadsFontSize, responsesFontSize, tabFontSize, darkMode, glassMode, glassLite, glassUltraLite, fontFamily, textThicken, threadColWidths, showBoardButtons, favBoardButtonEnabled, toolBarVisible, responseNavBarVisible, statusBarVisible, tabBarVisible, keepSortOnRefresh, composeSubmitKey, typingConfettiEnabled, typingComboEnabled, imageSizeLimit, hoverPreviewEnabled, idPopupEnabled, idColorEnabled, responseHoverHighlightEnabled, selectedBoard, hoverPreviewDelay, hoverPreviewFitEnabled, hotResponseThreshold, hotResponseRedEnabled, thumbSize, thumbMaskEnabled, thumbMaskStrength, thumbMaskForceOnStart, youtubeThumbsEnabled, thumbAutoLoadEnabled, restoreSession, openAtReadMarker, autoRefreshInterval, alwaysOnTop, mouseGestureEnabled, gestureBindings, threadAgeColorEnabled, disabledShortcuts, dblClickAction, composeSize, composePos, composeDocked, composeOpenOnStartup, composeDockPx, tabRows, threadColVisible, threadColOrder, responseBodyBottomPad, collapseLongEnabled, collapseLongLines, collapseLongChars, collapsePreviewChars, responseMetaInline, showResponseMail, titleClickRefresh, autoScrollSpeed, autoScrollToSelected, jumpToNewOnRefresh, wheelRowScrollEnabled, wheelScrollRows]);

  useEffect(() => {
    if (!typingConfettiEnabled && !typingComboEnabled) return;
    const onInput = (ev: Event) => {
      const target = ev.target;
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
      if (target.readOnly || target.disabled) return;
      if (!isTextLikeInput(target)) return;
      const inputEv = ev as InputEvent;
      const isDelete = inputEv.inputType && (inputEv.inputType.startsWith("delete") || inputEv.inputType === "historyUndo");
      const isInsert = inputEv.inputType && inputEv.inputType.startsWith("insert");
      if (!isDelete && !isInsert) return;
      const now = performance.now();
      if (now - lastTypingConfettiTsRef.current < 50) return;
      const point = getCaretClientPoint(target);
      if (!point) return;
      lastTypingConfettiTsRef.current = now;
      if (typingConfettiEnabled) {
        if (isDelete) {
          emitDeleteExplosion(point.x, point.y);
        } else {
          emitTypingConfetti(point.x, point.y);
        }
      }
      if (!typingComboEnabled) return;
      const combo = typingComboRef.current;
      if (isDelete) {
        // 消したらコンボは途切れる
        combo.count = 0;
        combo.milestone = 0;
        combo.rank = "";
        combo.slot = 0;
        typingWaraRef.current = 0;
        hideComboBadge();
        clearInputHeat();
        return;
      }
      // しばらく手が止まっていたら仕切り直し
      if (now - combo.lastTs > COMBO_RESET_MS) {
        combo.count = 0;
        combo.milestone = 0;
        combo.rank = "";
        combo.slot = 0;
        clearInputHeat();
      }
      combo.lastTs = now;
      combo.count += 1;
      showComboBadge(combo.count, point.x, point.y);
      applyInputHeat(target, combo.count);
      // ランクが上がった瞬間にも花火を 1 発
      const rank = comboRankOf(combo.count) ?? "";
      if (rank !== combo.rank) {
        combo.rank = rank;
        if (rank) launchFireworks(5);
      }
      // 1 打鍵で 1 ずつ増えるので、またぐ節目は多くても 1 つ
      for (const milestone of COMBO_MILESTONES) {
        if (combo.count >= milestone.at && combo.milestone < milestone.at) {
          combo.milestone = milestone.at;
          emitComboBanner(milestone.label(combo.count), milestone.variant);
          break;
        }
      }
      // 表の最後 (100) を越えてからは 50 コンボごとに出し続ける
      if (
        combo.count > COMBO_MILESTONE_REPEAT_FROM &&
        combo.count % COMBO_MILESTONE_REPEAT_EVERY === 0 &&
        combo.milestone < combo.count
      ) {
        combo.milestone = combo.count;
        emitComboBanner(`UNSTOPPABLE x${combo.count}`, "mega");
      }
      // キリ番 / 下 2 桁ゾロ目でスロットを回す (節目のバナーと数字が被らない)
      if (combo.slot < combo.count && shouldSpinSlot(combo.count)) {
        combo.slot = combo.count;
        emitComboSlot(point.x, point.y);
      }
      const beforeCaret = target.value.slice(0, target.selectionStart ?? 0);
      const keyword = matchKeywordEffect(beforeCaret);
      if (keyword) {
        // 同じ語を打ち続けている間は連発させない
        const last = typingKeywordRef.current;
        if (last.id !== keyword.id || now - last.ts > 2000) {
          typingKeywordRef.current = { id: keyword.id, ts: now };
          emitKeywordBurst(point.x, point.y, keyword.marks);
        }
      }
      // 「ｗ」は打った分だけ草を生やす。伸びたときだけ足すので連打が止まれば止まる
      const wara = countTrailingWara(beforeCaret);
      if (wara >= GRASS_MIN_RUN && wara > typingWaraRef.current) emitGrassGrow(wara);
      typingWaraRef.current = wara;
      // >>123 を打ち終えたら、その番号のレスが開いていれば光らせる
      const anchor = ANCHOR_TAIL_RE.exec(beforeCaret);
      const anchorNo = anchor ? Number(anchor[1]) : 0;
      if (anchorNo > 0 && anchorNo !== typingAnchorRef.current) {
        typingAnchorRef.current = anchorNo;
        flashAnchorTarget(responseScrollRef.current, anchorNo);
      } else if (anchorNo === 0) {
        typingAnchorRef.current = 0;
      }
    };
    window.addEventListener("input", onInput, true);
    return () => {
      window.removeEventListener("input", onInput, true);
      typingComboRef.current = { count: 0, lastTs: 0, milestone: 0, rank: "", slot: 0 };
      typingWaraRef.current = 0;
      typingAnchorRef.current = 0;
      hideComboBadge();
      hideComboSlot();
      clearInputHeat();
      hideAnchorFlash();
      hideSendPad();
    };
  }, [typingConfettiEnabled, typingComboEnabled]);

  useEffect(() => {
    if (isTauriRuntime()) {
      invoke("set_window_theme", { dark: darkMode }).catch(() => {});
    }
  }, [darkMode]);

  useEffect(() => {
    document.documentElement.classList.toggle("glass", glassMode);
    document.body.classList.toggle("glass", glassMode);
    const ultra = glassMode && glassUltraLite;
    const lite = glassMode && !glassUltraLite && glassLite;
    document.documentElement.classList.toggle("glass-ultra-lite", ultra);
    document.body.classList.toggle("glass-ultra-lite", ultra);
    document.documentElement.classList.toggle("glass-lite", lite);
    document.body.classList.toggle("glass-lite", lite);
  }, [glassMode, glassLite, glassUltraLite]);

  useEffect(() => {
    if (isTauriRuntime()) {
      invoke("set_always_on_top", { onTop: alwaysOnTop }).catch(() => {});
    }
  }, [alwaysOnTop]);

  // 書き込み欄の投稿先は常にアクティブタブなので、開いたままタブを切り替えると板が変わる
  const composeTargetBoardUrl = useMemo(() => {
    const targetUrl = threadTabs[activeTabIndex]?.threadUrl ?? threadUrl;
    return targetUrl ? getBoardUrlFromThreadUrl(targetUrl) : "";
  }, [threadTabs, activeTabIndex, threadUrl]);

  // 板が変わったら名前欄もその板の名前に差し替える。ただし手入力した名前は消さない
  useEffect(() => {
    if (!composeOpen || !composeTargetBoardUrl) return;
    if (composeForgetName) return;
    if (composeNameEditedRef.current) return;
    const saved = getBoardName(composeTargetBoardUrl);
    if (saved === null || saved === composeName) return;
    setComposeName(saved);
  }, [composeOpen, composeTargetBoardUrl, composeName, composeForgetName]);

  // スレ立ての投稿先は「今表示している板」なので、開いたまま板を切り替えると投稿先も変わる
  const newThreadTargetBoardUrl = useMemo(
    () => (threadUrl ? getBoardUrlFromThreadUrl(threadUrl) : ""),
    [threadUrl],
  );

  // 板名の引き当て表。bbsmenu のキャッシュとお気に入りから作る。表示用の板名を
  // 持っているのはこの 2 つだけで、getBoardName() が返すのは投稿時の名前欄なので
  // ここでは使えない。
  const boardTitleByUrl = useMemo(() => {
    const map = new Map<string, string>();
    const put = (url: string, name: string) => {
      const key = normalizeBoardUrlKey(url);
      const label = name.trim();
      if (!key || !label || map.has(key)) return;
      map.set(key, label);
    };
    boardCategories.forEach((cat) => cat.boards.forEach((b) => put(b.url, b.boardName)));
    favorites.boards.forEach((b) => put(b.url, b.boardName));
    return map;
  }, [boardCategories, favorites.boards]);
  // スレタイ欄のツールチップ。横幅で切れたスレタイの全文と、どの板のスレかを出す
  const activeThreadTooltip = useMemo(() => {
    const tab = threadTabs[activeTabIndex];
    if (!tab) return "";
    const boardUrl = getBoardUrlFromThreadUrl(tab.threadUrl);
    const board = boardTitleByUrl.get(normalizeBoardUrlKey(boardUrl))
      ?? (boardUrl.split("/").filter(Boolean).pop() || "");
    return board ? `（${board}）${tab.title}` : tab.title;
  }, [threadTabs, activeTabIndex, boardTitleByUrl]);
  // ステータスバー左端に出す「今スレ一覧に出しているもの」の名前。板一覧を隠していても
  // 何の板を見ているか分かるようにする。フィルタ表示中はフィルタ名を出す
  const statusBoardLabel = useMemo(() => {
    if (showThreadSearchOnly) return "スレタイ検索";
    if (showCachedOnly) return cacheListAllBoards ? "保存ログ" : "dat落ちキャッシュ";
    if (showFavoritesOnly) return "お気に入りスレ";
    if (showRecentOpenedOnly) return "最近開いたスレ";
    if (showRecentPostedOnly) return "最近書き込んだスレ";
    if (!selectedBoardUrl) return "";
    return boardTitleByUrl.get(normalizeBoardUrlKey(selectedBoardUrl))
      ?? (selectedBoardUrl.split("/").filter(Boolean).pop() || "");
  }, [showThreadSearchOnly, showCachedOnly, cacheListAllBoards, showFavoritesOnly, showRecentOpenedOnly, showRecentPostedOnly, selectedBoardUrl, boardTitleByUrl]);

  // タブ一覧を板ごとにまとめ、絞り込み語で間引く。板をまたいで 30〜50 スレ開く
  // 使い方だと平らな一覧では探せないため。並びはタブバーと同じ (板の初出順 ->
  // タブ順) にして、一覧とバーで見え方が食い違わないようにする。絞り込みは板名にも
  // 掛けるので、板名を打てばその板のタブだけ残る。板が 1 つしか無いときの見出しは
  // 情報にならないので showHeads で落とす。
  const tabListGroups = useMemo(() => {
    type TabListGroup = {
      boardUrl: string;
      label: string;
      items: { tab: ThreadTab; index: number }[];
      newCount: number;
    };
    const query = tabListQuery.trim().toLowerCase();
    const order: string[] = [];
    const byUrl = new Map<string, TabListGroup>();
    threadTabs.forEach((tab, index) => {
      const boardUrl = getBoardUrlFromThreadUrl(tab.threadUrl);
      let group = byUrl.get(boardUrl);
      if (!group) {
        const label = boardTitleByUrl.get(normalizeBoardUrlKey(boardUrl))
          || parseThreadPath(tab.threadUrl)?.board
          || boardUrl;
        group = { boardUrl, label, items: [], newCount: 0 };
        byUrl.set(boardUrl, group);
        order.push(boardUrl);
      }
      const title = tab.title || tab.threadUrl;
      if (query && !title.toLowerCase().includes(query) && !group.label.toLowerCase().includes(query)) return;
      group.items.push({ tab, index });
      group.newCount += tabNewCounts.get(tab.threadUrl) ?? 0;
    });
    const all = order.map((url) => byUrl.get(url) as TabListGroup);
    return { groups: all.filter((g) => g.items.length > 0), showHeads: all.length > 1 };
  }, [threadTabs, tabListQuery, boardTitleByUrl, tabNewCounts]);

  // タブ一覧から飛んだら一覧を閉じ、絞り込み語も捨ててレス欄へフォーカスを返す。
  // 語を残すと次に開いたときに前回の絞り込みが掛かったままになり、タブが消えた
  // ように見える。
  const jumpToTabFromList = (index: number) => {
    setTabList(null);
    setTabListQuery("");
    onTabClick(index);
    setTimeout(() => {
      responseScrollRef.current?.focus({ preventScroll: true });
    }, 60);
  };

  // 板が変わったら名前欄もその板の名前に差し替える。ただし手入力した名前は消さない
  useEffect(() => {
    if (!showNewThreadDialog || !newThreadTargetBoardUrl) return;
    if (composeForgetName) return;
    if (newThreadNameEditedRef.current) return;
    const saved = getBoardName(newThreadTargetBoardUrl);
    if (saved === null || saved === newThreadName) return;
    setNewThreadName(saved);
  }, [showNewThreadDialog, newThreadTargetBoardUrl, newThreadName, composeForgetName]);

  // 設定を閉じたら「記憶した名前を削除」「設定を初期状態に戻す」の確認待ちは取り消す
  useEffect(() => {
    if (!settingsOpen) {
      setNameClearArmed(false);
      setSettingsResetArmed(false);
    }
  }, [settingsOpen]);

  useEffect(() => {
    saveUiJson(COMPOSE_PREFS_KEY, JSON.stringify({ name: composeForgetName ? "" : composeName, mail: composeMail, sage: composeSageDefault, fontSize: composeFontSize, forgetName: composeForgetName, keepDraft: composeKeepDraft, keepOpenAfterPost: composeKeepOpenAfterPost }));
  }, [composeName, composeMail, composeSageDefault, composeFontSize, composeForgetName, composeKeepDraft, composeKeepOpenAfterPost]);

  useEffect(() => {
    const url = selectedThread == null ? null : (visibleThreadUrlByIdRef.current.get(selectedThread) ?? null);
    if (suppressThreadScrollRef.current) {
      suppressThreadScrollRef.current = false;
      threadScrollAnchorUrlRef.current = url;
      return;
    }
    if (selectedThread == null || !threadTbodyRef.current) {
      threadScrollAnchorUrlRef.current = null;
      return;
    }
    // 選択スレ自体は変わっていないのに index が振り直されただけ (最近読んだ / 書き込んだ
    // スレを開くと MRU で先頭へ動く) のときはスクロールしない。クリックした行はもともと
    // 見えているので、ここで寄せると並び替え中の一覧が全然違う位置まで飛んでいた。
    if (url !== null && url === threadScrollAnchorUrlRef.current) return;
    threadScrollAnchorUrlRef.current = url;
    const row = threadTbodyRef.current.querySelector<HTMLTableRowElement>(".selected-row");
    row?.scrollIntoView({ block: "nearest" });
  }, [selectedThread]);

  useEffect(() => {
    // 明示的な移動操作 (Top/New/続き/End/ジャンプ) は autoScrollToSelected の設定に関わらず必ずスクロールする。
    const force = forceResponseScrollRef.current;
    forceResponseScrollRef.current = false;
    // スレ切替・復元直後 (scrollToResponseNo が読書位置を復元する) は自動スクロールしない。
    // 位置復元と二重に走ってガクガクするのを防ぐ (明示移動は force で従来どおり)。
    if (!force && Date.now() - lastRestoreScrollAtRef.current < 300) return;
    if (!autoScrollToSelected && !force) return;
    if (!responseScrollRef.current) return;
    const block = responseScrollRef.current.querySelector<HTMLDivElement>(".response-block.selected");
    block?.scrollIntoView({ block: "nearest" });
  }, [selectedResponse, autoScrollToSelected]);

  useEffect(() => {
    if (activeTabIndex < 0 || !tabBarRef.current) return;
    const tab = tabBarRef.current.children[activeTabIndex] as HTMLElement | undefined;
    tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabIndex]);

  // 次スレ検索の結果 (候補一覧 / 見つからなかった表示) はレス本文の末尾のバナーに出る。
  // スレ途中を見たまま更新メニューから検索すると、押しても何も起きないように見えるので
  // 結果が描画されてから末尾へ寄せる。バナーは .response-scroll の最後の要素なので
  // 末尾 = バナーの位置。画像・OGP カードの遅延ロードで末尾は後から伸びるため、
  // 一度の scrollIntoView ではなく再アンカーし続ける scrollResponsesToBottom を使う。
  useEffect(() => {
    const target = nextThreadScrollPendingRef.current;
    if (!target) return;
    if (nextThreadSearching || !nextThreadSearched) return;
    nextThreadScrollPendingRef.current = null;
    // 検索中にタブを切り替えていたら、関係ないスレを末尾へ飛ばさない
    if (target !== activeThreadUrl) return;
    scrollResponsesToBottom();
  }, [nextThreadSearching, nextThreadSearched, nextThreadCandidates, activeThreadUrl]);

  useEffect(() => {
    if (!autoRefreshEnabled || !isTauriRuntime()) return;
    const id = setInterval(() => {
      void fetchResponsesFromCurrent(undefined, { keepSelection: true });
      void refreshThreadListSilently();
    }, autoRefreshInterval * 1000);
    return () => clearInterval(id);
  }, [autoRefreshEnabled, autoRefreshInterval, threadUrl]);

  useEffect(() => {
    saveUiSetting(AUTO_REFRESH_PERSIST_KEY, autoRefreshPersistEnabled ? "true" : "false");
    if (autoRefreshPersistEnabled) return;
    try {
      localStorage.removeItem(AUTO_REFRESH_ENABLED_KEY);
    } catch (e) {
      console.warn("desktop.autoRefreshEnabled.v1 remove failed", e);
    }
  }, [autoRefreshPersistEnabled]);

  useEffect(() => {
    if (!autoRefreshPersistEnabled) return;
    try {
      localStorage.setItem(AUTO_REFRESH_ENABLED_KEY, autoRefreshEnabled ? "true" : "false");
    } catch (e) {
      console.warn("desktop.autoRefreshEnabled.v1 save failed", e);
    }
  }, [autoRefreshEnabled, autoRefreshPersistEnabled]);

  const fetchedResponsesCountRef = useRef(0);
  fetchedResponsesCountRef.current = fetchedResponses.length;
  useEffect(() => {
    if (!autoScrollEnabled) return;
    const container = responseScrollRef.current;
    if (!container) return;
    let rafId = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = now - last;
      last = now;
      if (fetchedResponsesCountRef.current >= 1000) {
        setAutoScrollEnabled(false);
        return;
      }
      const step = (autoScrollSpeed * dt) / 1000;
      const max = container.scrollHeight - container.clientHeight;
      const target = Math.min(container.scrollTop + step, max);
      container.scrollTop = target;
      rafId = requestAnimationFrame(tick);
    };
    const onWheel = () => setAutoScrollEnabled(false);
    container.addEventListener("wheel", onWheel, { passive: true });
    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      container.removeEventListener("wheel", onWheel);
    };
  }, [autoScrollEnabled, autoScrollSpeed, activeTabIndex]);

  // 浮動パネル (.ng-panel: NGフィルタ / スレ一覧NG / AIルールなど) の上のホイールを
  // 裏のペインへ流さない。パネルの中に、その向きへまだ動ける欄があればそちらに任せ、
  // 無ければ (端に着いた・動く欄が無い) 既定のスクロールを止める。直前まで裏のペインを
  // スクロールしていると、パネルへ移ってもそのペインに吸い付いたまま動くことがある。
  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaY === 0) return;
      const target = event.target instanceof Element ? event.target : null;
      const panel = target?.closest(".ng-panel");
      if (!target || !panel) return;
      for (let el: Element | null = target; el; el = el === panel ? null : el.parentElement) {
        if (el.scrollHeight <= el.clientHeight + 1) continue;
        if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY)) continue;
        const canUp = el.scrollTop > 0;
        const canDown = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
        if ((event.deltaY < 0 && canUp) || (event.deltaY > 0 && canDown)) return;
      }
      event.preventDefault();
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, []);

  // スレ一覧のホイールスクロールを行単位に揃える (設定 OFF のときは何もせず OS 既定のまま)。
  // OS 既定のホイール量は「Windowsのスクロール行数 x 固定px」でペイン高さと無関係なため、
  // スレ一覧を狭くすると1ノッチでほぼ1ページ分飛んでしまう。ON のときは 1ノッチ =
  // wheelScrollRows 行に固定し、さらに表示領域を超えないようクランプする。
  useEffect(() => {
    if (!wheelRowScrollEnabled) return;
    const container = threadListScrollRef.current;
    if (!container) return;
    const onWheel = (event: WheelEvent) => {
      // 拡大縮小 (Ctrl) や横スクロール操作には手を出さない
      if (event.ctrlKey || event.shiftKey || event.altKey) return;
      if (event.deltaY === 0) return;
      // タッチパッドの慣性スクロールは細かい delta の連続で来る。これを1ノッチ扱いすると
      // 逆に飛びすぎるので、ホイール1段相当 (>=40px) か行/ページ単位の入力だけを対象にする。
      if (event.deltaMode === 0 && Math.abs(event.deltaY) < 40) return;
      const max = container.scrollHeight - container.clientHeight;
      if (max <= 0) return;
      // 文字サイズ設定で行高が変わるので実 DOM から取得する
      const row = container.querySelector("tbody tr") as HTMLElement | null;
      const rowHeight = row && row.offsetHeight > 0 ? row.offsetHeight : 22;
      // 表示行数を超えて飛ばない (狭いペインで1ページ飛ぶのを防ぐ) ように上限を掛ける。
      // ヘッダは sticky で常に居座るので、その分は表示領域から除く
      const head = container.querySelector("thead") as HTMLElement | null;
      const viewport = container.clientHeight - (head?.offsetHeight ?? 0);
      const limit = Math.max(rowHeight, viewport - rowHeight);
      const step = Math.min(rowHeight * wheelScrollRows, limit);
      const next = Math.max(0, Math.min(max, container.scrollTop + (event.deltaY > 0 ? step : -step)));
      if (next === container.scrollTop) return;
      event.preventDefault();
      container.scrollTop = next;
    };
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      container.removeEventListener("wheel", onWheel);
    };
  }, [wheelRowScrollEnabled, wheelScrollRows]);

  // --- AI: catalog / status loading -------------------------------------
  const refreshAiStatus = async () => {
    if (!isTauriRuntime()) return;
    try {
      const st = await invoke<AiStatus>("ai_status");
      setAiStatus(st);
    } catch (e) {
      console.warn("ai_status failed", e);
    }
  };

  const refreshAiCacheState = async () => {
    if (!isTauriRuntime()) return;
    try {
      const s = await invoke<AiCacheState>("ai_cache_state");
      setAiCacheState(s);
    } catch (e) {
      console.warn("ai_cache_state failed", e);
    }
  };

  const refreshAiBackendDevices = async () => {
    if (!isTauriRuntime()) return;
    try {
      const devs = await invoke<AiBackendDevice[]>("ai_list_backend_devices");
      setAiBackendDevices(devs);
    } catch (e) {
      console.warn("ai_list_backend_devices failed", e);
    }
  };

  const aiPreloadActiveModel = async () => {
    if (!isTauriRuntime() || aiPreloadBusy) return;
    setAiPreloadBusy(true);
    try {
      await invoke("ai_preload_model", { backend: aiInferenceBackend });
      await refreshAiCacheState();
    } catch (e) {
      console.warn("ai_preload_model failed", e);
      setAiError(`モデルロード失敗: ${String(e)}`);
    } finally {
      setAiPreloadBusy(false);
    }
  };

  const aiUnloadCachedModel = async () => {
    if (!isTauriRuntime()) return;
    try {
      await invoke("ai_unload_model");
      await refreshAiCacheState();
      await refreshAiBackendDevices();
    } catch (e) {
      console.warn("ai_unload_model failed", e);
    }
  };

  useEffect(() => {
    if (!aiSettingsOpen || !isTauriRuntime()) return;
    void (async () => {
      try {
        const cat = await invoke<AiCatalog>("ai_list_models");
        setAiCatalog(cat);
      } catch (e) {
        console.warn("ai_list_models failed", e);
      }
      await refreshAiStatus();
    })();
  }, [aiSettingsOpen]);

  const refreshDataDirInfo = async () => {
    if (!isTauriRuntime()) return;
    try {
      const info = await invoke<{
        currentDir: string;
        defaultDir: string;
        pointerDir: string | null;
        isCustom: boolean;
        envOverride: boolean;
        fallbackFrom: string | null;
        writable: boolean;
        webviewDir: string | null;
      }>("get_data_dir_info");
      setDataDirInfo(info);
    } catch (e) {
      console.warn("get_data_dir_info failed", e);
    }
  };

  useEffect(() => {
    if (!settingsOpen) return;
    setDataDirMsg(null);
    void refreshDataDirInfo();
  }, [settingsOpen]);

  const changeDataDir = async () => {
    if (!isTauriRuntime()) return;
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({ directory: true, title: "データフォルダを選択" });
      if (!selected) return;
      const dir = typeof selected === "string" ? selected : (selected as string[])[0];
      if (!dir) return;
      await invoke("set_data_dir", { path: dir });
      await refreshDataDirInfo();
      setDataDirMsg("変更しました。アプリを再起動すると反映されます。これまでのデータは自動コピーされません。");
    } catch (e) {
      console.warn("set_data_dir failed", e);
      setDataDirMsg(`変更できません: ${String(e)}`);
    }
  };

  const resetDataDir = async () => {
    if (!isTauriRuntime()) return;
    try {
      await invoke("clear_data_dir");
      await refreshDataDirInfo();
      setDataDirMsg("デフォルトに戻しました。アプリを再起動すると反映されます。");
    } catch (e) {
      console.warn("clear_data_dir failed", e);
      setDataDirMsg(`戻せません: ${String(e)}`);
    }
  };

  // Undo a not-yet-applied change so the after-restart path matches the path
  // currently in use. If this session is already on the default dir, clearing
  // the pointer restores it; otherwise re-point at the current dir.
  const cancelDataDirChange = async () => {
    if (!isTauriRuntime() || !dataDirInfo) return;
    try {
      if (dataDirInfo.currentDir === dataDirInfo.defaultDir) {
        await invoke("clear_data_dir");
      } else {
        await invoke("set_data_dir", { path: dataDirInfo.currentDir });
      }
      await refreshDataDirInfo();
      setDataDirMsg("変更を取り消しました。現在の保存先のまま継続します。");
    } catch (e) {
      console.warn("cancel data dir change failed", e);
      setDataDirMsg(`取り消せません: ${String(e)}`);
    }
  };

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    let u1: UnlistenFn | null = null;
    let u2: UnlistenFn | null = null;
    void (async () => {
      try {
        const v1 = await listen<{ modelId: string; downloaded: number; total: number | null }>(
          "ai-download-progress",
          (e) => {
            setAiDownloads((prev) => ({
              ...prev,
              [e.payload.modelId]: { downloaded: e.payload.downloaded, total: e.payload.total },
            }));
          },
        );
        if (cancelled) { v1(); return; }
        u1 = v1;
        const v2 = await listen<{ modelId: string; ok: boolean; error: string | null }>(
          "ai-download-finished",
          (e) => {
            setAiDownloads((prev) => {
              const next = { ...prev };
              delete next[e.payload.modelId];
              return next;
            });
            if (!e.payload.ok && e.payload.error) {
              setAiError(`ダウンロード失敗 (${e.payload.modelId}): ${e.payload.error}`);
            }
            void refreshAiStatus();
          },
        );
        if (cancelled) { v2(); return; }
        u2 = v2;
      } catch (e) {
        console.warn("ai event listen failed", e);
      }
    })();
    return () => {
      cancelled = true;
      try { u1?.(); } catch { /* ignore */ }
      try { u2?.(); } catch { /* ignore */ }
    };
  }, []);

  const aiDownloadModel = async (id: string) => {
    setAiError(null);
    setAiDownloads((prev) => ({ ...prev, [id]: { downloaded: 0, total: null } }));
    try {
      await invoke("ai_download_model", { modelId: id });
    } catch (e) {
      // The Tauri command may reject before the download even starts (e.g.
      // model not in catalog). In that case ai-download-finished never fires,
      // so we need to clear the optimistic "downloading" state ourselves —
      // otherwise the row hangs at 0% with an unresponsive Cancel button.
      console.warn("ai_download_model rejected", e);
      setAiDownloads((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setAiError(`ダウンロード開始失敗: ${e}`);
    }
  };
  const aiCancelDownload = async (id: string) => {
    try { await invoke("ai_cancel_download", { modelId: id }); }
    catch (e) { console.warn("ai_cancel_download failed", e); }
  };
  const aiDeleteModel = async (id: string) => {
    try {
      await invoke("ai_delete_model", { modelId: id });
      await refreshAiStatus();
    } catch (e) {
      setAiError(`削除失敗: ${String(e)}`);
    }
  };
  const aiActivateModel = async (id: string) => {
    try {
      await invoke("ai_activate_model", { modelId: id });
      await refreshAiStatus();
    } catch (e) {
      setAiError(`有効化失敗: ${String(e)}`);
    }
  };
  const aiDeactivateModel = async () => {
    try {
      await invoke("ai_deactivate_model");
      await refreshAiStatus();
    } catch (e) {
      setAiError(`無効化失敗: ${String(e)}`);
    }
  };

  // --- AI sub-pane: streaming inference --------------------------------
  // Reset per-thread AI state on thread change. Also cancel any in-flight
  // inference, otherwise the backend keeps running for tokens the user can no
  // longer see (sessionId mismatch makes them silently ignored).
  // Covers tab switch and active-tab close (both change currentAiThreadUrl).
  const currentAiThreadUrl = threadTabs[activeTabIndex]?.threadUrl;
  useEffect(() => {
    if (isTauriRuntime()) {
      void invoke("ai_cancel_inference").catch((e) => console.warn("ai_cancel_inference failed", e));
    }
    setAiSummary("");
    setAiChatMessages([]);
    setAiChatInput("");
    setAiReviewResult("");
    setAiReviewPanelOpen(false);
    setAiInferenceBusy(false);
    setAiInferencePhase(null);
    setAiTokenProgress(null);
    setAiCanContinue(null);
    aiSessionIdRef.current = null;
    aiTokenTargetRef.current = null;
    aiLastPromptRef.current = "";
    aiPrefillRemainingRef.current = "";
  }, [currentAiThreadUrl]);

  // Auto-close subpane when no model is active.
  useEffect(() => {
    if (!aiStatus?.activeModelId) {
      if (aiInferenceBusy && isTauriRuntime()) {
        void invoke("ai_cancel_inference").catch((e) => console.warn("ai_cancel_inference failed", e));
      }
      setAiSubpaneOpen(false);
    }
  }, [aiStatus?.activeModelId]);

  // Status is loaded when AI settings dialog opens; also fetch once at startup
  // so the toggle button can reflect activation state immediately.
  //
  // refreshAiBackendDevices is intentionally NOT called here: it triggers
  // LlamaBackend::init() which probes the Vulkan loader, and on machines with
  // unsupported GPUs (e.g. NVIDIA Kepler / GeForce 700 — driver support
  // dropped Oct 2024) the ICD enumeration crashes the whole app a few seconds
  // after window display. Status tab opens already call it on demand.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void refreshAiStatus();
    void refreshAiCacheState();
  }, []);

  // Streaming token events.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    let u1: UnlistenFn | null = null;
    let u2: UnlistenFn | null = null;
    let u3: UnlistenFn | null = null;
    void (async () => {
      try {
        const v1 = await listen<{ sessionId: string; token: string }>(
          "ai-inference-token",
          (e) => {
            if (e.payload.sessionId !== aiSessionIdRef.current) return;
            const target = aiTokenTargetRef.current;
            // Strip echoed prefill, if any. Normally the prefill is prompt-only
            // and never appears in output, but a few models do parrot it back.
            let tok = e.payload.token;
            const remaining = aiPrefillRemainingRef.current;
            if (remaining.length > 0 && tok.length > 0) {
              if (tok === remaining) {
                aiPrefillRemainingRef.current = "";
                tok = "";
              } else if (remaining.startsWith(tok)) {
                aiPrefillRemainingRef.current = remaining.slice(tok.length);
                tok = "";
              } else if (tok.startsWith(remaining)) {
                tok = tok.slice(remaining.length);
                aiPrefillRemainingRef.current = "";
              } else {
                // Model didn't echo the prefill — done stripping, pass tokens through.
                aiPrefillRemainingRef.current = "";
              }
            }
            if (tok.length === 0) {
              setAiTokenProgress((prev) => {
                const max = aiMaxTokensRef.current;
                const received = (prev?.received ?? 0) + 1;
                return { received, max };
              });
              return;
            }
            if (target === "summary") {
              setAiSummary((prev) => prev + tok);
            } else if (target === "chat") {
              setAiChatMessages((prev) => {
                if (prev.length === 0) return prev;
                const last = prev[prev.length - 1];
                if (last.role !== "assistant") return prev;
                const next = prev.slice(0, -1);
                next.push({ role: "assistant", content: last.content + tok });
                return next;
              });
            } else if (target === "review") {
              setAiReviewResult((prev) => prev + tok);
            } else if (target === "translation") {
              const tt = aiTranslationTargetRef.current;
              if (!tt) return;
              if (tt.kind === "response") {
                const rid = tt.responseId;
                setResponseTranslations((prev) => {
                  const existing = prev[rid] ?? { lang: tt.lang, text: "", loading: true };
                  return { ...prev, [rid]: { ...existing, text: existing.text + tok } };
                });
              } else {
                setComposeTranslation((prev) =>
                  prev ? { ...prev, text: prev.text + tok } : { lang: tt.lang, text: tok, loading: true }
                );
              }
            }
            setAiTokenProgress((prev) => {
              const max = aiMaxTokensRef.current;
              const received = (prev?.received ?? 0) + 1;
              return { received, max };
            });
          },
        );
        if (cancelled) { v1(); return; }
        u1 = v1;
        const v2 = await listen<{ sessionId: string; ok: boolean; error: string | null; truncated: boolean }>(
          "ai-inference-finished",
          (e) => {
            if (e.payload.sessionId !== aiSessionIdRef.current) return;
            const target = aiTokenTargetRef.current;
            const trTarget = aiTranslationTargetRef.current;
            setAiInferenceBusy(false);
            setAiInferencePhase(null);
            setAiTokenProgress(null);
            aiSessionIdRef.current = null;
            aiTokenTargetRef.current = null;
            aiTranslationTargetRef.current = null;
            if (target === "translation" && trTarget) {
              const errMsg = !e.payload.ok ? (e.payload.error ?? "推論失敗") : undefined;
              if (trTarget.kind === "response") {
                setResponseTranslations((prev) => {
                  const existing = prev[trTarget.responseId];
                  if (!existing) return prev;
                  return { ...prev, [trTarget.responseId]: { ...existing, loading: false, error: errMsg } };
                });
              } else {
                setComposeTranslation((prev) => prev ? { ...prev, loading: false, error: errMsg } : null);
              }
              setAiCanContinue(null);
              void refreshAiCacheState();
              return;
            }
            if (!e.payload.ok && e.payload.error) {
              setAiError(`推論失敗: ${e.payload.error}`);
              setAiCanContinue(null);
            } else if (e.payload.truncated && target && target !== "translation") {
              setAiCanContinue(target);
            } else {
              setAiCanContinue(null);
            }
            // Inference may have populated the model cache; refresh so the
            // status tab reflects the new loaded state.
            void refreshAiCacheState();
          },
        );
        if (cancelled) { v2(); return; }
        u2 = v2;
        const v3 = await listen<{ sessionId: string; phase: "loadingModel" | "processingPrompt" | "generating" }>(
          "ai-inference-phase",
          (e) => {
            if (e.payload.sessionId !== aiSessionIdRef.current) return;
            setAiInferencePhase(e.payload.phase);
          },
        );
        if (cancelled) { v3(); return; }
        u3 = v3;
      } catch (e) {
        console.warn("ai inference listen failed", e);
      }
    })();
    return () => {
      cancelled = true;
      try { u1?.(); } catch { /* ignore */ }
      try { u2?.(); } catch { /* ignore */ }
      try { u3?.(); } catch { /* ignore */ }
    };
  }, []);

  // Format thread responses for the model prompt, truncating to fit context.
  // When focusIds is provided, those responses (+ neighbors ±2) are always
  // included so the model can answer questions like ">>500 はどう?" even on
  // long threads where the head-of-list truncation would otherwise drop them.
  const buildThreadContext = (maxChars: number, focusIds?: number[]): string => {
    const title = threadTabs[activeTabIndex]?.title ?? "";
    const header = `タイトル: ${title}`;
    const formatRes = (r: typeof responseItems[number]): string => {
      const plain = stripHtmlForMatch(r.text);
      return `>>${r.id} ${r.name} ${r.time}\n${plain}\n`;
    };

    const maxId = responseItems.length;
    const mustIds = new Set<number>();
    if (focusIds && focusIds.length > 0) {
      for (const id of focusIds) {
        if (id < 1 || id > maxId) continue;
        for (let off = -2; off <= 2; off++) {
          const t = id + off;
          if (t >= 1 && t <= maxId) mustIds.add(t);
        }
      }
    }

    const included = new Set<number>();
    let used = header.length + 2;
    for (const r of responseItems) {
      if (!mustIds.has(r.id)) continue;
      included.add(r.id);
      used += formatRes(r).length;
    }
    for (const r of responseItems) {
      if (included.has(r.id)) continue;
      const line = formatRes(r);
      if (used + line.length > maxChars) break;
      included.add(r.id);
      used += line.length;
    }

    const sorted = responseItems.filter((r) => included.has(r.id));
    const parts: string[] = [header, ""];
    let prevId = 0;
    for (const r of sorted) {
      if (prevId > 0 && r.id - prevId > 1) {
        parts.push(`...(>>${prevId + 1}〜>>${r.id - 1} 省略)...`);
        parts.push("");
      }
      parts.push(formatRes(r));
      prevId = r.id;
    }
    if (sorted.length > 0 && prevId < maxId) {
      parts.push(`...(>>${prevId + 1}〜>>${maxId} 省略)...`);
    }
    return parts.join("\n");
  };

  // Extract response numbers from user text. Supports `>>123`, `>>123-125`,
  // `>>123,130`, `123番`, `レス123`, `123のレス`, etc. Bare digits ("2024年")
  // are intentionally ignored — too many false positives.
  const extractResNumbers = (text: string): number[] => {
    const nums = new Set<number>();
    const anchorRe = />+\s*(\d+(?:\s*[-–~,、]\s*\d+)*)/g;
    let m: RegExpExecArray | null;
    while ((m = anchorRe.exec(text)) !== null) {
      const group = m[1];
      let consumed = false;
      const rangeRe = /(\d+)\s*[-–~]\s*(\d+)/g;
      let rm: RegExpExecArray | null;
      while ((rm = rangeRe.exec(group)) !== null) {
        consumed = true;
        const start = parseInt(rm[1], 10);
        const end = parseInt(rm[2], 10);
        if (end >= start && end - start <= 20) {
          for (let i = start; i <= end; i++) nums.add(i);
        } else {
          nums.add(start);
          nums.add(end);
        }
      }
      if (!consumed) {
        const numRe = /\d+/g;
        let nm: RegExpExecArray | null;
        while ((nm = numRe.exec(group)) !== null) nums.add(parseInt(nm[0], 10));
      }
    }
    const jaSuffixRe = /(\d+)\s*(?:番|のレス|レス目|の発言|の書き込み|の人)/g;
    while ((m = jaSuffixRe.exec(text)) !== null) nums.add(parseInt(m[1], 10));
    const jaPrefixRe = /レス\s*(\d+)/g;
    while ((m = jaPrefixRe.exec(text)) !== null) nums.add(parseInt(m[1], 10));
    return [...nums];
  };

  // Escape `>` so ReactMarkdown does not turn `>>15` at line start into a
  // nested blockquote. Applied to all LLM-generated text before rendering.
  const escapeMdAnchors = (text: string): string => text.replace(/>/g, "\\>");

  // Replace `>>NNN` / `>>NNN-MMM` inside markdown-rendered text children with
  // .anchor-ref spans so AI output can trigger the existing response popup.
  const renderWithAnchors = (children: React.ReactNode): React.ReactNode => {
    const arr: React.ReactNode[] = Array.isArray(children) ? children : [children];
    const out: React.ReactNode[] = [];
    let kctr = 0;
    for (let i = 0; i < arr.length; i++) {
      const child = arr[i];
      if (typeof child !== "string") {
        out.push(child);
        continue;
      }
      const re = />>(\d+)(?:-(\d+))?/g;
      let m: RegExpExecArray | null;
      let last = 0;
      let found = false;
      while ((m = re.exec(child)) !== null) {
        found = true;
        if (m.index > last) out.push(child.slice(last, m.index));
        const attrs: Record<string, unknown> = {
          className: "anchor-ref",
          "data-anchor": m[1],
          role: "link",
          tabIndex: 0,
        };
        if (m[2]) attrs["data-anchor-end"] = m[2];
        out.push(<span key={`anc${i}-${kctr++}`} {...attrs}>{m[0]}</span>);
        last = m.index + m[0].length;
      }
      if (!found) out.push(child);
      else if (last < child.length) out.push(child.slice(last));
    }
    return out;
  };

  const aiMdComponents = {
    p: ({ children }: { children?: React.ReactNode }) => <p>{renderWithAnchors(children)}</p>,
    li: ({ children }: { children?: React.ReactNode }) => <li>{renderWithAnchors(children)}</li>,
    strong: ({ children }: { children?: React.ReactNode }) => <strong>{renderWithAnchors(children)}</strong>,
    em: ({ children }: { children?: React.ReactNode }) => <em>{renderWithAnchors(children)}</em>,
    h1: ({ children }: { children?: React.ReactNode }) => <h1>{renderWithAnchors(children)}</h1>,
    h2: ({ children }: { children?: React.ReactNode }) => <h2>{renderWithAnchors(children)}</h2>,
    h3: ({ children }: { children?: React.ReactNode }) => <h3>{renderWithAnchors(children)}</h3>,
    h4: ({ children }: { children?: React.ReactNode }) => <h4>{renderWithAnchors(children)}</h4>,
  };

  const aiActiveTemplate = (): string => {
    const id = aiStatus?.activeModelId;
    if (!id) return "gemma";
    const fromCatalog = aiCatalog?.models.find((m) => m.id === id)?.promptTemplate;
    if (fromCatalog) return fromCatalog;
    // The model is installed but no longer in the catalog (retired entry, or
    // the remote catalog failed to load). Falling back to "gemma" would feed
    // Gemma turn tokens to a Qwen/LFM2 model and wreck its output, so derive
    // the family from the model id instead — ids are prefixed by family.
    return aiTemplateFromModelId(id);
  };

  const aiStartSummary = () => {
    if (aiInferenceBusy || !aiStatus?.activeModelId || responseItems.length === 0) return;
    const ctx = buildThreadContext(8000);
    const template = aiActiveTemplate();
    const userMsg = [
      "以下の5ちゃんねるスレッドを **日本語で** 要約してください。",
      "言語ルール: 出力は必ず日本語のみ。英語の単語・文章は一切使わない。Reply in Japanese only — do not use English.",
      "",
      "形式:",
      "- 冒頭1行で全体テーマを述べる",
      "- 主な論点や流れを箇条書き (3〜6項目)",
      "- 盛り上がったレスや特徴的な発言があれば >>N の形で言及",
      "- 推測や創作はしない。スレッド内の発言だけを根拠にする",
      "",
      "【スレッド】",
      ctx,
      "",
      "上記スレッドを日本語で要約してください (英語禁止)。",
    ].join("\n");
    const prompt = aiWrapTurn(template, "user", userMsg) + aiOpenAssistantTurn(template);
    const sid = `sum-${Date.now()}`;
    const maxTokens = 400;
    aiSessionIdRef.current = sid;
    aiTokenTargetRef.current = "summary";
    aiMaxTokensRef.current = maxTokens;
    aiLastPromptRef.current = prompt;
    aiPrefillRemainingRef.current = aiPrefillFor(template);
    setAiSummary("");
    setAiInferenceBusy(true);
    setAiInferencePhase(null);
    setAiTokenProgress({ received: 0, max: maxTokens });
    setAiCanContinue(null);
    setAiError(null);
    void invoke("ai_run_inference", { sessionId: sid, prompt, maxTokens, backend: aiInferenceBackend }).catch((e) => {
      console.warn("ai_run_inference failed", e);
    });
  };

  const aiSendChat = () => {
    if (aiInferenceBusy || !aiStatus?.activeModelId) return;
    const message = aiChatInput.trim();
    if (!message) return;
    const newMessages: { role: "user" | "assistant"; content: string }[] = [
      ...aiChatMessages,
      { role: "user", content: message },
      { role: "assistant", content: "" },
    ];
    setAiChatMessages(newMessages);
    setAiChatInput("");

    const focusIds = extractResNumbers(message);
    const ctx = buildThreadContext(6000, focusIds);
    const template = aiActiveTemplate();
    const systemInstructions = [
      "あなたは5ちゃんねるのスレッドを読み解くアシスタントです。以下のスレッドを踏まえて、ユーザーの質問に答えてください。",
      "",
      "言語ルール (最重要): 出力は必ず日本語のみ。英語の単語・文章は一切使わない。Reply in Japanese only — do not use English.",
      "",
      "回答ルール:",
      "- 基本2〜4文で簡潔に。冗長な前置きや締めくくりは不要。",
      "- レス番号 (>>15 など) を聞かれたら、そのレスの本文を実際に読んで、何を言っているかを直接答える。",
      "- 必要なら関連レス番号を >>N の形式で引用する。",
      "- スレッドに書かれていないことは「スレッドに記載なし」と答える。",
      "- スレッド全体を要約しない。聞かれたことだけに答える。",
    ].join("\n");
    // Small models (LFM2 1.2B) struggle to locate the referenced response
    // inside a long thread context. Re-quote the target response(s) just
    // before the question so the model doesn't have to hunt for them.
    // Name field is omitted because 5ch default names like "番組の途中ですが
    // アフィサイトへの転載は禁止です" get misread as the poster's statement.
    let focusBlock = "";
    if (template === "lfm2" && focusIds.length > 0) {
      const focusBodies: string[] = [];
      for (const id of focusIds) {
        const r = responseItems.find((x) => x.id === id);
        if (!r) continue;
        const plain = stripHtmlForMatch(r.text);
        focusBodies.push(`>>${r.id} (${r.time}):\n${plain}`);
      }
      if (focusBodies.length > 0) {
        focusBlock = `\n\n【質問対象のレス】\n${focusBodies.join("\n\n")}`;
      }
    }
    const completeMessages = newMessages.slice(0, -1); // omit the empty assistant placeholder
    const sysTurn = aiSystemTurn(template, systemInstructions);
    let prompt = sysTurn;
    completeMessages.forEach((m, i) => {
      if (m.role === "user") {
        const body = i === 0
          ? (sysTurn
              ? `【スレッド】\n${ctx}${focusBlock}\n\n【ユーザーの質問】\n${m.content}`
              : `${systemInstructions}\n\n【スレッド】\n${ctx}${focusBlock}\n\n【ユーザーの質問】\n${m.content}`)
          : m.content;
        prompt += aiWrapTurn(template, "user", body);
      } else {
        prompt += aiWrapTurn(template, "assistant", m.content);
      }
    });
    prompt += aiOpenAssistantTurn(template);
    const sid = `chat-${Date.now()}`;
    const maxTokens = 400;
    aiSessionIdRef.current = sid;
    aiTokenTargetRef.current = "chat";
    aiMaxTokensRef.current = maxTokens;
    aiLastPromptRef.current = prompt;
    aiPrefillRemainingRef.current = aiPrefillFor(template);
    setAiInferenceBusy(true);
    setAiInferencePhase(null);
    setAiTokenProgress({ received: 0, max: maxTokens });
    setAiCanContinue(null);
    setAiError(null);
    void invoke("ai_run_inference", { sessionId: sid, prompt, maxTokens, backend: aiInferenceBackend }).catch((e) => {
      console.warn("ai_run_inference failed", e);
    });
  };

  const aiStartReviewPost = () => {
    if (aiInferenceBusy || !aiStatus?.activeModelId) return;
    const body = composeBody.trim();
    // Skip trivially short posts (草, ほんこれ, etc.). At under 15 chars the
    // model just produces noise indistinguishable from real issues.
    if (body.length < 15) return;
    // Pull thread context plus the specific responses the draft anchors to, so
    // the model can judge whether the reply lands in-context (and whether
    // claims invite easy "揚げ足".)
    const focusIds = extractResNumbers(body);
    const ctx = buildThreadContext(6000, focusIds);
    const template = aiActiveTemplate();
    const systemInstructions = [
      "あなたは5ちゃんねるに書き込もうとしている文をチェックするアシスタントです。スレッドの流れを踏まえ、以下の3観点で投稿予定の文をレビューしてください。",
      "",
      "言語ルール (最重要): 出力は必ず日本語のみ。英語の単語・文章は一切使わない。Reply in Japanese only — do not use English.",
      "",
      "チェック観点:",
      "1. 【誤字】明らかな誤字・誤変換・タイポ",
      "2. 【揚げ足】論理の穴・曖昧な主張・相手に揚げ足を取られそうな箇所 (スレの流れと矛盾していないかも含めて判定する)",
      "3. 【平易】回りくどい・読みづらい表現があれば具体的に",
      "",
      "厳守すべき出力ルール (違反は禁止):",
      "- 観点ラベルだけ書いて中身を書かないのは禁止。【観点】の後には必ず30字以上の具体的な指摘を書く (どの語のどこが問題か、なぜ問題かを明示)",
      "- 誤字 (タイポ、誤変換、おかしな送り仮名) は必ず【観点】誤字 として独立に指摘する。【観点】平易 や 修正案で「こっそり直す」のは違反。誤字と平易を混同しない",
      "- 修正案を出すときは、誤字だけ直すのは違反。指摘した揚げ足ポイント・平易ポイントも修正案で実際に書き直すこと。自分で「煽りすぎ」と指摘した表現を修正案にそのまま残すのは禁止",
      "- 修正案は元文の改行構造を保つ (元が複数行なら修正案も複数行で出す)",
      "- 問題が全くなければ「問題なし」とだけ書いて出力を終える",
      "- 指摘がある観点について、その観点が無いのに書かないこと。逆に該当する観点はすべて出すこと (3観点全部に該当することもある)",
      "",
      "5ch トーンの保持:",
      "- 5ちゃんねる特有の口調・煽り・スラング・「w」「草」「〜だわ」等のノリは保つ。丁寧語・敬語に書き直さない",
      "- スレの空気と元文の温度感を尊重する。中立化・無毒化はしない",
      "- 投稿内容そのものの是非 (政治的立場や倫理判断) には踏み込まない。文章としての品質だけ見る",
      "",
      "--- 出力例 (この粒度・形式で出力すること) ---",
      "",
      "【投稿予定の本文の例】",
      ">>15 そんな事してる奴は絶対バカだろ",
      "常識的に考えてありえないんだから議論するよちもない",
      "そもそもこの話題はかれこれずっと言われてきた事だわ",
      "",
      "【出力例】",
      "【観点】誤字: 「議論するよち」は「議論する余地」の誤変換。「よち」では意味が通らない",
      "【観点】揚げ足: 「絶対バカ」「議論する余地もない」が強すぎる断定。反論を呼び込みやすいので「俺はバカだと思う」程度にトーンを下げると揚げ足取られにくい",
      "【観点】揚げ足: 「常識的に考えて」は「お前の常識を押し付けるな」と返される定番フレーズ。具体的な根拠を1つ添える方が強い",
      "【観点】平易: 「かれこれずっと言われてきた事」がやや回りくどい。「前からずっと言われてた事」で短くなる",
      "",
      "修正案 (元文の改行を保つこと):",
      ">>15 そんな事してる奴バカだろ",
      "〇〇って点で破綻してるから議論にもならん",
      "そもそも前からずっと言われてた事だわ",
      "",
      "--- 例ここまで。以下を同じ粒度でチェックしてください ---",
    ].join("\n");
    const prompt = aiWrapTurn(template, "user", [
      systemInstructions,
      "",
      "【スレッド】",
      ctx,
      "",
      "【投稿予定の本文】",
      body,
      "",
      "上記の本文をチェックしてください。観点ラベルだけ書いて中身を書かない出力は禁止です。",
    ].join("\n")) + aiOpenAssistantTurn(template);
    const sid = `review-${Date.now()}`;
    const maxTokens = 400;
    aiSessionIdRef.current = sid;
    aiTokenTargetRef.current = "review";
    aiMaxTokensRef.current = maxTokens;
    aiLastPromptRef.current = prompt;
    aiPrefillRemainingRef.current = aiPrefillFor(template);
    setAiReviewResult("");
    setAiReviewPanelOpen(true);
    setAiInferenceBusy(true);
    setAiInferencePhase(null);
    setAiTokenProgress({ received: 0, max: maxTokens });
    setAiCanContinue(null);
    setAiError(null);
    void invoke("ai_run_inference", { sessionId: sid, prompt, maxTokens, backend: aiInferenceBackend }).catch((e) => {
      console.warn("ai_run_inference failed", e);
    });
  };

  const aiCancelInference = () => {
    void invoke("ai_cancel_inference").catch((e) => console.warn("ai_cancel_inference failed", e));
  };

  const isTranslationModelInstalled = (): boolean =>
    !!aiStatus?.installed.some((m) => m.id === TRANSLATION_MODEL_ID);

  const startTranslation = (target: AiTranslationTarget, sourceText: string) => {
    if (!isTauriRuntime()) return;
    const trimmed = sourceText.trim();
    if (trimmed.length === 0) {
      setStatus("翻訳対象が空です");
      return;
    }
    if (aiInferenceBusy) {
      setStatus("AI が他のタスクで稼働中です。完了を待つかキャンセルしてください。");
      return;
    }
    if (!isTranslationModelInstalled()) {
      setStatus("翻訳機能には Hy-MT2-1.8B のダウンロードが必要です。AI 設定を開いて導入してください。");
      setAiSettingsOpen(true);
      return;
    }
    const nativeName = translationLangNativeName(target.lang);
    if (!nativeName) return;
    const prompt = buildTranslationPrompt(trimmed, nativeName);
    const sid = `translate-${Date.now()}`;
    aiSessionIdRef.current = sid;
    aiTokenTargetRef.current = "translation";
    aiTranslationTargetRef.current = target;
    aiPrefillRemainingRef.current = "";
    aiMaxTokensRef.current = 512;
    setAiInferenceBusy(true);
    setAiInferencePhase("loadingModel");
    setAiTokenProgress({ received: 0, max: 512 });

    if (target.kind === "response") {
      setResponseTranslations((prev) => ({
        ...prev,
        [target.responseId]: { lang: target.lang, text: "", loading: true },
      }));
    } else {
      setComposeTranslation({ lang: target.lang, text: "", loading: true });
    }

    void invoke("ai_run_inference", {
      sessionId: sid,
      prompt,
      maxTokens: 512,
      backend: aiInferenceBackend,
      modelId: TRANSLATION_MODEL_ID,
    }).catch((e) => {
      console.warn("ai_run_inference (translate) failed", e);
      const msg = String(e);
      setAiInferenceBusy(false);
      setAiInferencePhase(null);
      setAiTokenProgress(null);
      aiSessionIdRef.current = null;
      aiTokenTargetRef.current = null;
      aiTranslationTargetRef.current = null;
      if (target.kind === "response") {
        setResponseTranslations((prev) => ({
          ...prev,
          [target.responseId]: { lang: target.lang, text: "", loading: false, error: msg },
        }));
      } else {
        setComposeTranslation({ lang: target.lang, text: "", loading: false, error: msg });
      }
    });
  };

  const closeResponseTranslation = (responseId: number) => {
    setResponseTranslations((prev) => {
      if (!(responseId in prev)) return prev;
      const next = { ...prev };
      delete next[responseId];
      return next;
    });
  };

  const aiPhaseLabel = (phase: typeof aiInferencePhase): string => {
    switch (phase) {
      case "loadingModel": return "モデル読み込み中...";
      case "processingPrompt": return "プロンプト処理中...";
      case "generating": return "生成中...";
      default: return "準備中...";
    }
  };
  // During load/prompt phases the cancel flag is set but won't take effect
  // until the current uninterruptible step finishes. We still keep the button
  // clickable so the user can request the cancel; we just message the delay.
  const aiCancelHint = (phase: typeof aiInferencePhase): string | undefined => {
    if (phase === "loadingModel") return "モデル読み込み完了後に停止します";
    if (phase === "processingPrompt") return "プロンプト処理のチャンク完了後に停止します";
    return undefined;
  };

  const aiContinueGenerate = () => {
    if (aiInferenceBusy || !aiCanContinue || !aiLastPromptRef.current) return;
    const target = aiCanContinue;
    let generatedSoFar = "";
    if (target === "summary") {
      generatedSoFar = aiSummary;
    } else if (target === "review") {
      generatedSoFar = aiReviewResult;
    } else {
      const last = aiChatMessages[aiChatMessages.length - 1];
      if (last?.role === "assistant") generatedSoFar = last.content;
    }
    const newPrompt = aiLastPromptRef.current + generatedSoFar;
    const sid = `cont-${Date.now()}`;
    const maxTokens = 400;
    aiSessionIdRef.current = sid;
    aiTokenTargetRef.current = target;
    aiMaxTokensRef.current = maxTokens;
    aiLastPromptRef.current = newPrompt;
    // Continuation: prefill was already consumed by the first pass — model
    // emits raw continuation tokens, nothing to strip.
    aiPrefillRemainingRef.current = "";
    setAiInferenceBusy(true);
    setAiInferencePhase(null);
    setAiTokenProgress({ received: 0, max: maxTokens });
    setAiCanContinue(null);
    setAiError(null);
    void invoke("ai_run_inference", { sessionId: sid, prompt: newPrompt, maxTokens, backend: aiInferenceBackend }).catch((e) => {
      console.warn("ai_run_inference (continue) failed", e);
    });
  };

  // 書き込み欄。浮かせる (既定) と本文の下に固定する (composeDocked) の 2 通りの置き場があり、
  // どちらも同じ要素を使う。JSX を変数に持っておき、描画先だけを切り替える。
  const composePanel = composeOpen ? (
  <section
    className={`compose-window${composeDocked ? " compose-docked" : ""}`}
    role="dialog"
    aria-label="書き込み"
    style={composeDocked
      ? { height: composeDockPx }
      : {
        ...(composePos ? { right: "auto", bottom: "auto", left: composePos.x, top: composePos.y } : {}),
        ...(composeSize ? { width: composeSize.w, height: composeSize.h } : {}),
      }}
  >
    {/* ヘッダ〜ボタン列をまとめる箱。浮かせているときは display: contents で素通りさせ、
        今までどおり縦に積む。固定しているときはこれを 2 列のグリッドにして、本文を左に、
        名前・メール・ボタン類を右の列に寄せる (本文の外に段を作らず、レス欄を狭めない)。 */}
    <div className="compose-main">
    <header
      className="compose-header"
      onPointerDown={(e) => {
        if (composeDocked) return;
        if (e.button !== 0) return;
        if ((e.target as HTMLElement).closest("button")) return;
        e.preventDefault();
        // ヘッダの親は .compose-main (display: contents で箱を持たない) なので、窓そのものを測る。
        const win = e.currentTarget.closest(".compose-window");
        if (!win) return;
        const rect = win.getBoundingClientRect();
        composeDragRef.current = {
          startX: e.clientX,
          startY: e.clientY,
          startPosX: rect.left,
          startPosY: rect.top,
        };
        if (!composePos) setComposePos({ x: rect.left, y: rect.top });
        document.body.style.userSelect = "none";
        document.body.style.cursor = "move";
      }}
    >
      <strong>書き込み</strong>
      {/* 固定しているときは投稿先がすぐ上に見えているので、スレタイは出さない。
          ここに行を食わせないことでヘッダを 1 行分薄くできる。 */}
      {composeDocked ? null : (
        <span className="compose-target" title={threadTabs[activeTabIndex]?.threadUrl ?? threadUrl}>
          {threadTabs[activeTabIndex]?.title ?? threadUrl}
        </span>
      )}
      <button
        className={`compose-header-icon${composeDocked ? " active-toggle" : ""}`}
        aria-pressed={composeDocked}
        title={composeDocked ? "固定を解除して浮かせる" : "レス本文の下に固定する"}
        onClick={() => { if (!composeDocked) setResponsePaneHidden(false); setComposeDocked((v) => !v); }}
      ><PanelBottom size={14} /></button>
      {composeDocked ? (
        <button className="compose-header-icon" title="高さをリセット" onClick={() => setComposeDockPx(DEFAULT_COMPOSE_DOCK_PX)}><RotateCcw size={14} /></button>
      ) : (
        <button className="compose-header-icon" title="サイズと位置をリセット" onClick={() => { setComposeSize(null); setComposePos(null); }}><RotateCcw size={14} /></button>
      )}
      {/* 固定時のヘッダ高さを決めていたのはこのボタン (素の button は padding 6px /
          文字 12px)。アイコンに替えると他のヘッダアイコンと同じ高さに収まる。 */}
      <button
        className={composeDocked ? "compose-header-icon" : undefined}
        title={composeDocked ? "書き込み欄を閉じる" : undefined}
        onClick={() => { setComposeOpen(false); setComposeResult(null); setUploadPanelOpen(false); setUploadResults([]); setEmojiPickerTarget((t) => (t === "compose" ? null : t)); }}
      >{composeDocked ? <X size={14} /> : "閉じる"}</button>
    </header>
    <div className="compose-grid">
      <label>
        名前
        <input value={composeName} onChange={(e) => { composeNameEditedRef.current = true; setComposeName(e.target.value); }} list="name-history-list" />
        <datalist id="name-history-list">
          {nameHistory.map((n) => <option key={n} value={n} />)}
        </datalist>
      </label>
      <label>
        メール
        <input value={composeMailValue} onChange={(e) => setComposeMail(e.target.value)} disabled={composeSage} />
      </label>
      <label className="check" title="この書き込みだけ sage にする (開いたときの初期状態は設定で変えられる)">
        <input
          type="checkbox"
          checked={composeSageChecked}
          onChange={(e) => {
            setComposeSage(e.target.checked);
            // メール欄に残った "sage" も一緒に外す。残しておくとチェックを
            // 外したのに sage で飛ぶ、という食い違いがそのまま続く。
            if (!e.target.checked && composeMailIsSage) setComposeMail("");
          }}
        />
        sage
      </label>
    </div>
    <ComposeTextarea
      textareaRef={composeBodyRef}
      value={composeBody}
      onChange={setComposeBody}
      onKeyDown={onComposeBodyKeyDown}
      fontSize={composeFontSize}
    />
    {composePreview && (
      <div className="compose-preview" dangerouslySetInnerHTML={renderResponseBody(composeBody || "(空)", { youtubeThumbs: youtubeThumbsEnabled, thumbAutoLoad: thumbAutoLoadEnabled, imgurAlbums, imgurAlbumsRevealed })} />
    )}
    <div className="compose-actions">
      <span className="compose-meta">{composeBody.length}文字 / {composeBody.split("\n").length}行</span>
      {composeKeepDraft && (
        <button onClick={() => setComposeBody("")} disabled={composeBody.length === 0} title="本文をクリア"><Eraser size={14} /></button>
      )}
      <button
        className="compose-ai-check-btn"
        onClick={aiStartReviewPost}
        disabled={aiInferenceBusy || !aiStatus?.activeModelId || composeBody.trim().length < 15}
        title={
          !aiStatus?.activeModelId ? "AI モデルが有効化されていません"
          : composeBody.trim().length < 15 ? `本文が短すぎます (15文字以上で有効。現在 ${composeBody.trim().length}文字)`
          : "AI に投稿予定の文をチェックさせる (スレ文脈込み)"
        }
      >
        <BrainCircuit size={14} /> {
          aiInferenceBusy && aiTokenTargetRef.current === "review" ? aiPhaseLabel(aiInferencePhase)
          : !aiStatus?.activeModelId ? "AI チェック (モデル未有効)"
          : composeBody.trim().length < 15 ? `AI チェック (あと ${15 - composeBody.trim().length}文字)`
          : "AI チェック"
        }
      </button>
      <button
        onClick={() => setEmojiPickerTarget((t) => (t === "compose" ? null : "compose"))}
        title="絵文字を挿入"
        className={emojiPickerTarget === "compose" ? "active-toggle" : ""}
      ><Smile size={14} /></button>
      <button onClick={() => setUploadPanelOpen((v) => { if (v) setUploadResults([]); return !v; })} title="画像アップロード"><Upload size={14} /></button>
      <button className="compose-submit-btn" onClick={probePostFlowTraceFromCompose} disabled={composeSubmitting}>{composeSubmitting ? "送信中..." : `送信 (${composeSubmitKey === "shift" ? "Shift" : "Ctrl"}+Enter)`}</button>
      <button className="compose-diag-btn" onClick={async () => {
        setComposeResult({ ok: false, message: "診断中..." });
        try {
          const r = await invoke<string>("debug_post_connectivity", { threadUrl: threadTabs[activeTabIndex]?.threadUrl ?? threadUrl });
          setComposeResult({ ok: true, message: r });
        } catch (e) {
          setComposeResult({ ok: false, message: `診断エラー: ${String(e)}` });
        }
      }} style={{ fontSize: "0.85em" }}>接続診断</button>
    </div>
    {/* 結果の欄は .compose-main の中に置く。固定表示で 2 列のときは本文の枠の下端に
        重ねて出し (CSS の grid-area: body)、欄の高さを使わない。 */}
    {composeResult && (
      <div className={`compose-result ${composeResult.ok ? "compose-result-ok" : "compose-result-err"}`} role="status">
        <button
          className="compose-result-close"
          onClick={() => setComposeResult(null)}
          title="閉じる"
          aria-label="結果を閉じる"
        ><X size={12} /></button>
        {composeResult.transient ? composeResult.message : `${composeResult.ok ? "OK" : "NG"}: ${composeResult.message}`}
        {composeResult.authUrl && (
          <button
            className="compose-auth-btn"
            onClick={() => {
              const url = composeResult.authUrl!;
              void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
            }}
            title={composeResult.authUrl}
          >
            ブラウザで認証を開く
          </button>
        )}
      </div>
    )}
    </div>
    {translationEnabled && isTranslationModelInstalled() && (
      <div className="compose-actions compose-actions-secondary">
        <span className="compose-meta">翻訳:</span>
        <select
          className="compose-translate-lang"
          value={composeTranslation?.lang ?? COMPOSE_TRANSLATION_LANGS[0].code}
          onChange={(e) => {
            const lang = e.target.value;
            if (composeTranslation && !composeTranslation.loading) {
              setComposeTranslation({ ...composeTranslation, lang });
            } else if (!composeTranslation) {
              setComposeTranslation({ lang, text: "", loading: false });
            }
          }}
          disabled={aiInferenceBusy && aiTokenTargetRef.current === "translation"}
          title="翻訳先の言語"
        >
          {COMPOSE_TRANSLATION_LANGS.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
        </select>
        <button
          onClick={() => {
            const lang = composeTranslation?.lang ?? COMPOSE_TRANSLATION_LANGS[0].code;
            startTranslation({ kind: "compose", lang }, composeBody);
          }}
          disabled={aiInferenceBusy || composeBody.trim().length === 0}
          title="本文を翻訳"
        >本文を翻訳</button>
      </div>
    )}
    {composeTranslation && (() => {
      const tr = composeTranslation;
      const langLabel = translationLangLabel(tr.lang);
      return (
        <div className="compose-translation">
          <div className="compose-translation-header">
            <span>翻訳 ({langLabel}){tr.loading ? " — 翻訳中..." : ""}</span>
            <span className="compose-translation-actions">
              {tr.text && !tr.loading && (
                <button onClick={() => { void navigator.clipboard.writeText(tr.text).then(() => setStatus("翻訳結果をコピーしました")).catch(() => setStatus("コピー失敗")); }}>コピー</button>
              )}
              {tr.text && !tr.loading && (
                <button onClick={() => { setComposeBody(tr.text); setStatus("翻訳結果を本文に反映しました"); }}>本文へ反映</button>
              )}
              <button onClick={() => setComposeTranslation(null)} title="閉じる"><X size={12} /></button>
            </span>
          </div>
          <div className="compose-translation-body">
            {tr.error ? <span className="compose-translation-error">エラー: {tr.error}</span> : (tr.text || (tr.loading ? "翻訳開始しました..." : "(空)"))}
          </div>
        </div>
      );
    })()}
    {aiReviewPanelOpen && (
      <div className="compose-ai-review">
        <div className="compose-ai-review-header">
          <span><BrainCircuit size={12} /> AI チェック結果</span>
          <span className="compose-ai-review-actions">
            {aiInferenceBusy && aiTokenTargetRef.current === "review" && (
              <button onClick={aiCancelInference} title={aiCancelHint(aiInferencePhase)}>停止</button>
            )}
            {!aiInferenceBusy && aiCanContinue === "review" && (
              <button onClick={aiContinueGenerate}>続きを生成</button>
            )}
            {aiReviewResult && !aiInferenceBusy && (
              <button onClick={() => { setAiReviewResult(""); setAiCanContinue(null); }}>クリア</button>
            )}
            <button onClick={() => { setAiReviewPanelOpen(false); }} title="閉じる"><X size={12} /></button>
          </span>
        </div>
        {aiInferenceBusy && aiTokenTargetRef.current === "review" && aiTokenProgress && (
          <div className="compose-ai-review-progress">{aiTokenProgress.received} / {aiTokenProgress.max} tok</div>
        )}
        <div className="compose-ai-review-body">
          {aiReviewResult ? (
            <ReactMarkdown remarkPlugins={[remarkBreaks]}>{escapeMdAnchors(aiReviewResult)}</ReactMarkdown>
          ) : aiInferenceBusy && aiTokenTargetRef.current === "review" ? (
            <span className="compose-ai-review-placeholder">{aiPhaseLabel(aiInferencePhase)}</span>
          ) : (
            <span className="compose-ai-review-placeholder">(結果なし)</span>
          )}
        </div>
      </div>
    )}
    {uploadPanelOpen && (
      <div className="upload-panel">
        <div className="upload-panel-tabs">
          <button className={uploadPanelTab === "upload" ? "active" : ""} onClick={() => setUploadPanelTab("upload")}><Upload size={12} /> アップロード</button>
          <button className={uploadPanelTab === "history" ? "active" : ""} onClick={() => setUploadPanelTab("history")}><History size={12} /> 履歴 ({uploadHistory.length}/20)</button>
        </div>
        {uploadPanelTab === "upload" && (
          <div className="upload-tab-content">
            <input ref={uploadFileRef} type="file" multiple accept="image/*" style={{ display: "none" }} onChange={(e) => { if (e.target.files) handleUploadFiles(e.target.files); e.target.value = ""; }} />
            <button className="upload-select-btn" onClick={() => uploadFileRef.current?.click()} disabled={uploadingFiles.length > 0}>
              {uploadingFiles.length > 0 ? `アップロード中... (${uploadingFiles.length}件)` : "ファイルを選択 (最大4枚)"}
            </button>
            {uploadingFiles.length > 0 && (
              <div className="upload-progress">
                {uploadingFiles.map((f, i) => <div key={i} className="upload-progress-item">⏳ {f}</div>)}
              </div>
            )}
            {uploadResults.length > 0 && (
              <div className="upload-results">
                {uploadResults.map((r, i) => (
                  <div key={i} className={`upload-result-item ${r.error ? "upload-err" : "upload-ok"}`}>
                    {r.thumbnail && <img src={r.thumbnail} alt="" className="upload-result-thumb" />}
                    <span className="upload-result-name">{r.fileName}</span>
                    {r.sourceUrl ? (
                      <span className="upload-result-actions">
                        <button onClick={() => insertUploadUrl(r.sourceUrl!)} title="本文に挿入"><Copy size={12} /> 挿入</button>
                        <span className="upload-result-link" onClick={() => { void invoke("open_external_url", { url: r.sourceUrl }).catch(() => window.open(r.sourceUrl, "_blank")); }} title="ブラウザで開く">{r.sourceUrl}</span>
                      </span>
                    ) : (
                      <span className="upload-result-error">{r.error}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {uploadPanelTab === "history" && (
          <div className="upload-tab-content upload-history-list">
            {uploadHistory.length === 0 && <div className="upload-empty">アップロード履歴はありません</div>}
            {uploadHistory.map((entry, i) => (
              <div key={i} className="upload-history-item">
                {entry.thumbnail && <img src={entry.thumbnail} alt="" className="upload-history-thumb" loading="lazy" />}
                <div className="upload-history-info">
                  <span className="upload-history-name">{entry.fileName}</span>
                  <span
                    className="upload-history-url"
                    onClick={() => { void invoke("open_external_url", { url: entry.sourceUrl }).catch(() => window.open(entry.sourceUrl, "_blank")); }}
                    title="ブラウザで開く"
                  >
                    {entry.sourceUrl}
                  </span>
                  <span className="upload-history-date">{new Date(entry.uploadedAt).toLocaleString()}</span>
                </div>
                <div className="upload-history-actions">
                  <button onClick={() => insertUploadUrl(entry.sourceUrl)} title="本文に挿入"><Copy size={12} /></button>
                  <button onClick={() => deleteHistoryEntry(i)} title="削除"><Trash2 size={12} /></button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    )}
    {!composeDocked && ["r", "b", "rb", "l", "t", "lt", "lb", "rt"].map((edge) => (
      <div
        key={edge}
        className={`compose-resize compose-resize-${edge}`}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          const rect = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
          composeResizeRef.current = { startX: e.clientX, startY: e.clientY, startW: rect.width, startH: rect.height, startPosX: rect.left, startPosY: rect.top, edge };
          if (!composePos) setComposePos({ x: rect.left, y: rect.top });
          if (!composeSize) setComposeSize({ w: rect.width, h: rect.height });
          document.body.style.userSelect = "none";
          const cursors: Record<string, string> = { r: "ew-resize", l: "ew-resize", t: "ns-resize", b: "ns-resize", rb: "nwse-resize", lt: "nwse-resize", rt: "nesw-resize", lb: "nesw-resize" };
          document.body.style.cursor = cursors[edge] ?? "nwse-resize";
        }}
      />
    ))}
  </section>
  ) : null;

  // メニュー「検索」から検索欄へ移る。隠れている欄は一時的に出してからフォーカスする
  // (メニューを閉じる描画の後でないとフォーカスが外れるので 1 フレーム待つ)。
  const focusThreadSearchFromMenu = (allBoards: boolean) => {
    if (!toolBarVisible) setToolBarForced(true);
    setThreadSearchAllMode(allBoards);
    requestAnimationFrame(() => {
      threadSearchRef.current?.focus();
      threadSearchRef.current?.select();
    });
  };
  const focusResponseSearchFromMenu = () => {
    if (activeTabIndex < 0 || threadTabs.length === 0) { setStatus("スレを開いてからレス検索を使ってください"); return; }
    if (responsePaneHidden) setResponsePaneHidden(false);
    if (!responseNavBarVisible) setResponseNavBarForced(true);
    setFocusedPane("responses");
    requestAnimationFrame(() => {
      responseSearchRef.current?.focus();
      responseSearchRef.current?.select();
    });
  };

  return (
    <div
      className={`shell${darkMode ? " dark" : ""}${glassMode ? " glass" : ""}${glassMode && glassUltraLite ? " glass-ultra-lite" : ""}${glassMode && !glassUltraLite && glassLite ? " glass-lite" : ""}${thumbMaskEnabled ? " thumb-masked" : ""}${responseMetaInline ? " meta-inline" : ""}${responseHoverHighlightEnabled ? "" : " no-response-hover"}`}
      style={{ fontFamily: fontFamily ? `"Backslash", ${fontFamily}` : undefined, gridTemplateRows: [
        "26px",
        (toolBarVisible || toolBarForced) ? "32px" : null,
        (showBoardButtons && (favorites.boards.length > 0 || favBoardButtonEnabled)) ? "auto" : null,
        "1fr",
        statusBarVisible ? "22px" : null,
      ].filter(Boolean).join(" "), "--text-thicken": `${textThicken}px`, "--thumb-size": `${thumbSize}px`, "--thumb-mask-blur": `${(thumbMaskStrength / 100) * 20}px`, "--thumb-mask-brightness": `${1 - (thumbMaskStrength / 100) * 0.25}` } as React.CSSProperties}
      onClick={() => {
        setThreadMenu(null);
        setResponseMenu(null);
        setTabMenu(null);
        setTabList(null);
        setFavBoardMenu(null);
        setOpenMenu(null);
        setIdPopup(null);
        setBackRefPopup(null);
        setNestedPopups([]);
        setWatchoiMenu(null);
        setIdMenu(null);
        setBeMenu(null);
        setSearchHistoryDropdown(null);
        setSearchHistoryMenu(null);
        setRecentThreadMenu(null);
        setResponseReloadMenuOpen(false);
        setThreadFilterMenuOpen(false);
        setImageContextMenu(null);
        setYoutubeContextMenu(null);
      }}
    >
      {mouseGestureEnabled && <canvas ref={gestureCanvasRef} className="gesture-trail" />}
      <header className="menu-bar">
        {[
          { label: "ファイル", items: [
            { text: "スレ取得", action: () => fetchThreadListFromCurrent() },
            { text: "レス取得", action: () => fetchResponsesFromCurrent() },
            { text: "sep" },
            { text: "書き込み", action: () => openCompose() },
            { text: "sep" },
            { text: "設定", action: () => setSettingsOpen(true) },
            { text: "AI 設定", action: () => setAiSettingsOpen(true) },
            { text: "通知設定", action: () => setNotifySettingsOpen(true) },
            { text: "マウスジェスチャ設定", action: () => setGestureListOpen(true) },
            ...(navigator.userAgent.includes("Windows") ? [
              { text: "sep" },
              { text: "終了", action: () => { if (isTauriRuntime()) { void invoke("quit_app"); } } },
            ] : []),
          ]},
          { label: "編集", items: [
            { text: "スレURLをコピー", action: () => { void navigator.clipboard.writeText(threadUrl); setStatus("copied thread url"); } },
            { text: "sep" },
            { text: "NGフィルタ", action: () => setNgPanelOpen((v) => !v) },
            { text: "画像NG", action: () => setNgImagePanelOpen((v) => !v) },
            // 判定器が入っていない環境では機能そのものを出さない
            ...(ngAiReady ? [{ text: "AIルール (曖昧NG)", action: () => setNgAiPanelOpen((v) => !v) }] : []),
          ]},
          { label: "表示", items: [
            { text: `文字サイズ (${paneLabel(focusedPane)}): ${paneFontSize(focusedPane)[0]}px`, action: () => {} },
            { text: "文字サイズ拡大", action: () => paneFontSize(focusedPane)[1]((v) => Math.min(v + 1, PANE_FONT_SIZE_MAX)) },
            { text: "文字サイズ縮小", action: () => paneFontSize(focusedPane)[1]((v) => Math.max(v - 1, PANE_FONT_SIZE_MIN)) },
            { text: "文字サイズリセット", action: () => paneFontSize(focusedPane)[1](12) },
            { text: "全ペインリセット", action: () => { setBoardsFontSize(12); setThreadsFontSize(12); setResponsesFontSize(12); } },
            { text: "sep" },
            { text: "レイアウトリセット", action: () => resetLayout() },
            { text: "sep" },
            { text: darkMode ? "ライトテーマ" : "ダークテーマ", action: () => setDarkMode((v) => !v) },
            { text: "sep" },
            { text: showBoardButtons ? "板ボタンを非表示" : "板ボタンを表示", action: () => setShowBoardButtons((v) => !v) },
            { text: "sep" },
            { text: tabBarVisible ? "スレタブを非表示" : "スレタブを表示", action: () => { setTabList(null); setTabBarVisible((v) => !v); } },
            { text: "sep" },
            { text: alwaysOnTop ? "最前面表示を解除" : "最前面に固定", action: () => setAlwaysOnTop((v) => !v) },
            { text: "sep" },
            { text: mouseGestureEnabled ? "マウスジェスチャを無効化" : "マウスジェスチャを有効化", action: () => setMouseGestureEnabled((v) => !v) },
            { text: "sep" },
            { text: "カラム", submenu: ([
              ["fetched", "!"],
              ["id", "番号"],
              ["title", "タイトル"],
              ["res", "レス"],
              ["read", "既読"],
              ["unread", "新着"],
              ["lastFetch", "最終取得"],
              ["speed", "勢い"],
              ["since", "作成日時"],
              ["datNumber", "dat番号"],
            ] as [ToggleableThreadColKey, string][]).map(([key, label]) => ({
              text: `${threadColVisible[key] ? "\u2713 " : "　"}${label}`,
              action: () => setThreadColVisible((prev) => ({ ...prev, [key]: !prev[key] })),
              keepOpen: true,
            })) },
            { text: "カラム並べ替え...", action: openThreadColumnsDialog },
          ]},
          { label: "板", items: [
            { text: "板一覧を取得", action: () => fetchBoardCategories() },
            { text: "sep" },
            { text: ex0chEnabled ? "EXおろちつねるを非表示" : "EXおろちつねるを表示", action: toggleEx0chEnabled },
            { text: kenmoEnabled ? "kenmo.org を非表示" : "kenmo.org を表示", action: toggleKenmoEnabled },
            { text: eddibbEnabled ? "エッヂ掲示板を非表示" : "エッヂ掲示板を表示", action: toggleEddibbEnabled },
            { text: "sep" },
            { text: "板一覧タブ", action: () => setBoardPaneTab("boards") },
            { text: "お気に入りタブ", action: () => setBoardPaneTab("fav-threads") },
          ]},
          { label: "スレッド", items: [
            { text: "すべてのタブを閉じる", action: closeAllTabs },
          ]},
          { label: "検索", items: [
            { text: "スレタイ検索 (この板)", action: () => focusThreadSearchFromMenu(false) },
            { text: "全板スレタイ検索", action: () => focusThreadSearchFromMenu(true) },
            { text: "レス検索", shortcut: "Ctrl+F", action: focusResponseSearchFromMenu },
            { text: "sep" },
            { text: "書き込み履歴を検索", action: () => { setPostHistoryQuery(""); setPostHistoryOpen(true); } },
          ]},
          { label: "ツール", items: [
            { text: "書き込み履歴", action: () => { setPostHistoryQuery(""); setPostHistoryOpen(true); } },
            { text: "sep" },
            { text: "認証状態", action: checkAuthEnv },
            { text: "認証テスト", action: probeAuth },
          ]},
          { label: "ヘルプ", items: [
            { text: "ショートカット一覧", action: () => setShortcutsOpen(true) },
            { text: "更新確認", action: checkForUpdates },
            { text: "sep" },
            { text: "バージョン情報", action: () => requestAnimationFrame(() => { setAboutOpen(true); void checkForUpdates(); }) },
          ]},
        ].map(({ label, items }) => (
          <div key={label} className="menu-item-wrap" onClick={(e) => e.stopPropagation()}>
            <span
              className={`menu-item ${openMenu === label ? "menu-item-active" : ""}`}
              onClick={() => setOpenMenu(openMenu === label ? null : label)}
              onMouseEnter={() => { if (openMenu) setOpenMenu(label); }}
            >
              {label}
            </span>
            {openMenu === label && (
              <div className="menu-dropdown">
                {items.map((item, i) =>
                  item.text === "sep" ? (
                    <div key={i} className="menu-sep" />
                  ) : "submenu" in item && item.submenu ? (
                    <div key={item.text} className="menu-submenu-wrap">
                      <button
                        className="menu-submenu-trigger"
                        aria-expanded={openSubmenu === item.text}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenSubmenu((prev) => (prev === item.text ? null : item.text));
                        }}
                      >{item.text} ▶</button>
                      <div className={`menu-submenu${openSubmenu === item.text ? " open" : ""}`}>
                        {(item.submenu as { text: string; action?: () => void; keepOpen?: boolean }[]).map((sub) => (
                          <button key={sub.text} onClick={(e) => { e.stopPropagation(); sub.action?.(); if (!sub.keepOpen) setOpenMenu(null); }}>{sub.text}</button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <button
                      key={item.text}
                      onClick={() => { item.action?.(); setOpenMenu(null); }}
                    >
                      {item.text}
                      {"shortcut" in item && item.shortcut && <span className="menu-shortcut">{item.shortcut}</span>}
                    </button>
                  )
                )}
              </div>
            )}
          </div>
        ))}
      </header>
      {(toolBarVisible || toolBarForced) && (
      <div className="tool-bar">
        <button
          className={`title-action-btn ${paneLayoutMode === "river" ? "active-toggle" : ""}`}
          onClick={() => {
            setPaneLayoutMode((prev) => {
              const next: PaneLayoutMode = prev === "classic" ? "river" : "classic";
              setStatus(next === "river" ? "layout: river" : "layout: classic");
              return next;
            });
          }}
          title={paneLayoutMode === "river" ? "通常レイアウトに切替" : "川型レイアウトに切替"}
          aria-label="レイアウト切替"
        >
          <Columns3 size={14} />
        </button>
        <button
          className={`title-action-btn ${boardPaneHidden ? "active-toggle" : ""}`}
          onClick={() => {
            setBoardPaneHidden((prev) => {
              const next = !prev;
              if (next && focusedPane === "boards") setFocusedPane("responses");
              setStatus(next ? "板一覧ペイン: 非表示" : "板一覧ペイン: 表示");
              return next;
            });
          }}
          title={boardPaneHidden ? "板一覧ペインを表示" : "板一覧ペインを隠す"}
          aria-label="板一覧ペイン表示切替"
        >
          <PanelLeft size={14} />
        </button>
        <button
          className={`title-action-btn ${threadPaneHidden ? "active-toggle" : ""}`}
          onClick={() => {
            setThreadPaneHidden((prev) => {
              const next = !prev;
              if (next && focusedPane === "threads") setFocusedPane("responses");
              // 両方隠すとウィンドウが空になるので、片方を隠したらもう片方は出す。
              if (next) setResponsePaneHidden(false);
              setStatus(next ? "スレ一覧ペイン: 非表示" : "スレ一覧ペイン: 表示");
              return next;
            });
          }}
          title={threadPaneHidden ? "スレ一覧ペインを表示" : "スレ一覧ペインを隠す"}
          aria-label="スレ一覧ペイン表示切替"
        >
          <PanelTop size={14} />
        </button>
        <button
          className={`title-action-btn ${responsePaneHidden ? "active-toggle" : ""}`}
          onClick={() => {
            setResponsePaneHidden((prev) => {
              const next = !prev;
              if (next) {
                if (focusedPane === "responses") setFocusedPane("threads");
                setThreadPaneHidden(false);
              }
              setStatus(next ? "スレッド窓: 非表示" : "スレッド窓: 表示");
              return next;
            });
          }}
          title={responsePaneHidden ? "スレッド窓を表示" : "スレッド窓を隠す"}
          aria-label="スレッド窓表示切替"
        >
          <PanelBottom size={14} />
        </button>
        <button
          className={`title-action-btn ${darkMode ? "active-toggle" : ""}`}
          onClick={() => {
            setDarkMode((prev) => {
              const next = !prev;
              setStatus(next ? "theme: dark" : "theme: light");
              return next;
            });
          }}
          title={darkMode ? "ライトテーマに切替" : "ダークテーマに切替"}
          aria-label="テーマ切替"
        >
          {darkMode ? <Sun size={14} /> : <Moon size={14} />}
        </button>
        <button
          className={`title-action-btn ${glassMode ? "active-toggle" : ""}`}
          onClick={() => {
            const cur: "off" | "ultra" | "lite" | "full" = !glassMode
              ? "off"
              : glassUltraLite
              ? "ultra"
              : glassLite
              ? "lite"
              : "full";
            const next: "off" | "ultra" | "lite" | "full" =
              cur === "off" ? "ultra" : cur === "ultra" ? "lite" : cur === "lite" ? "full" : "off";
            setGlassMode(next !== "off");
            setGlassUltraLite(next === "ultra");
            setGlassLite(next === "lite");
            setStatus(`glass: ${next}`);
          }}
          title={
            !glassMode
              ? "ガラス効果: オフ → ウルトラ軽量"
              : glassUltraLite
              ? "ガラス効果: ウルトラ軽量 → 軽量"
              : glassLite
              ? "ガラス効果: 軽量 → フル"
              : "ガラス効果: フル → オフ"
          }
          aria-label="ガラス効果切替"
        >
          <Sparkles size={14} />
        </button>
        <input className="address-input" value={locationInput} onChange={(e) => setLocationInput(e.target.value)} onKeyDown={onLocationInputKeyDown} onFocus={(e) => e.target.select()} />
        <button onClick={goFromLocationInput}>移動</button>
        <span className="tool-sep" />
        <label className="auto-refresh-toggle">
          <input
            type="checkbox"
            checked={autoRefreshEnabled}
            onChange={(e) => setAutoRefreshEnabled(e.target.checked)}
          />
          <span>自動更新</span>
        </label>
        <button
          className="bulk-refresh-btn"
          onClick={() => void refreshAllTabs()}
          disabled={threadTabs.length === 0 && bulkRefreshProgress === null}
          title={bulkRefreshProgress ? "クリックで中断" : "開いているタブを1つずつ順番に更新 (Ctrl+Alt+R)"}
        >
          <RefreshCw size={12} className={bulkRefreshProgress ? "patrol-spin" : undefined} />
          {bulkRefreshProgress ? `${bulkRefreshProgress.done}/${bulkRefreshProgress.total}` : "全タブ更新"}
        </button>
        <span className="tool-sep" />
        <div className="search-with-history" style={{ flex: 1 }}>
          <input
            ref={threadSearchRef}
            className={`thread-search${threadSearchAllMode ? " thread-search-all-mode" : ""}`}
            value={threadSearchQuery}
            onChange={(e) => setThreadSearchQuery(e.target.value)}
            onBlur={() => setThreadSearchAllMode(false)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey || threadSearchAllMode)) {
                e.preventDefault();
                if (threadSearchAllMode && threadSearchQuery.trim()) addSearchHistory("thread", threadSearchQuery);
                setThreadSearchAllMode(false);
                setSearchHistoryDropdown(null);
                void runThreadSearch(threadSearchQuery);
                return;
              }
              if (e.key === "Enter") { addSearchHistory("thread", threadSearchQuery); setSearchHistoryDropdown(null); }
              if (e.key === "Escape") { setSearchHistoryDropdown(null); setThreadSearchAllMode(false); }
            }}
            placeholder={threadSearchAllMode ? "全板スレタイ検索: 語を入力して Enter" : "検索 (Enter:保存 / Ctrl+Enter:全板検索)"}
          />
          <button
            className="search-history-btn"
            onClick={(e) => { e.stopPropagation(); setSearchHistoryDropdown((prev) => prev?.type === "thread" ? null : { type: "thread" }); }}
            title="検索履歴"
          ><ChevronDown size={10} /></button>
          {searchHistoryDropdown?.type === "thread" && threadSearchHistory.length > 0 && (
            <div className="search-history-dropdown" onMouseDown={(e) => e.preventDefault()}>
              {threadSearchHistory
                .filter((w) => !threadSearchQuery.trim() || w.toLowerCase().includes(threadSearchQuery.trim().toLowerCase()))
                .map((w) => (
                  <div
                    key={w}
                    className="search-history-item"
                    onClick={() => { setThreadSearchQuery(w); setSearchHistoryDropdown(null); }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const p = clampMenuPosition(e.clientX, e.clientY, 120, 30);
                      setSearchHistoryMenu({ x: p.x, y: p.y, type: "thread", word: w });
                    }}
                  >{w}</div>
                ))}
            </div>
          )}
        </div>
        {(threadSearchQuery || showThreadSearchOnly) && (
          <button
            className="title-action-btn"
            onClick={() => { setThreadSearchQuery(""); if (showThreadSearchOnly) exitThreadSearch(); }}
            title={showThreadSearchOnly ? "検索クリア (全板検索結果も解除)" : "検索クリア"}
          ><X size={14} /></button>
        )}
        <button
          className={`title-action-btn thread-search-all-btn ${showThreadSearchOnly ? "active-toggle" : ""}`}
          disabled={threadSearching}
          onClick={() => void runThreadSearch(threadSearchQuery)}
          title={"全板からスレタイを検索 (Ctrl+Enter)\nスペース=AND / OR / -語=除外 / \"フレーズ\" / @板名=板を絞る"}
          aria-label="全板スレタイ検索"
        ><Search size={14} /></button>
        <button className="title-action-btn" onClick={() => {
          if (showFavoritesOnly) {
            void fetchFavNewCounts();
          } else if (showRecentOpenedOnly) {
            void fetchSavedThreadCounts(resortRecentOpenedThreads(), "recent-opened");
          } else if (showRecentPostedOnly) {
            void fetchSavedThreadCounts(resortRecentPostedThreads(), "recent-posted");
          } else {
            void fetchThreadListFromCurrent();
          }
        }} title="スレ一覧を更新"><RefreshCw size={14} /></button>
        <button
          className="title-action-btn fav-open-unread-btn"
          onClick={openAllUnreadFavorites}
          disabled={!showFavoritesOnly}
          title={showFavoritesOnly ? "新着のあるお気に入りスレをすべてタブで開く" : "新着をすべて開く (お気に入りスレ一覧表示中のみ)"}
        ><LayersPlus size={14} /></button>
        <button className="title-action-btn" onClick={() => openNewThreadDialog()} title="スレ立て"><FilePenLine size={14} /></button>
        <div className="title-split-wrap" onClick={(e) => e.stopPropagation()}>
          <button
            className={`title-action-btn title-split-main ${(showThreadSearchOnly || showCachedOnly || showFavoritesOnly || showRecentOpenedOnly || showRecentPostedOnly) ? "active-toggle" : ""}`}
            onClick={() => {
              if (showThreadSearchOnly) { exitThreadSearch(); }
              else if (showCachedOnly) { exitCacheList(); }
              else if (showFavoritesOnly || showRecentOpenedOnly || showRecentPostedOnly) {
                setShowFavoritesOnly(false); setShowRecentOpenedOnly(false); setShowRecentPostedOnly(false);
                reloadFetchedThreadsReadStatus();
              } else {
                setThreadFilterMenuOpen((v) => !v);
              }
            }}
            title={showThreadSearchOnly ? `スレタイ検索結果: ${threadSearchResult?.query ?? ""} (${(threadSearchResult?.total ?? 0) > (threadSearchResult?.items.length ?? 0) ? `全${threadSearchResult?.total}件中${threadSearchResult?.items.length}件` : `${threadSearchResult?.items.length ?? 0}件`}, クリックで解除)` : showCachedOnly ? (cacheListAllBoards ? `保存ログ一覧表示中 (${cachedThreadList.length}件, クリックで解除)` : "dat落ちキャッシュ表示中 (クリックで解除)") : showFavoritesOnly ? "お気に入りスレ表示中 (クリックで解除)" : showRecentOpenedOnly ? `最近開いたスレ表示中 (${recentOpenedThreads.length}/${MAX_RECENT_THREADS}, クリックで解除)` : showRecentPostedOnly ? `最近書き込んだスレ表示中 (${recentPostedThreads.length}/${MAX_RECENT_THREADS}, クリックで解除)` : "スレ一覧フィルタ"}
          >{showThreadSearchOnly ? <Search size={14} /> : showCachedOnly ? <Save size={14} /> : showFavoritesOnly ? <Star size={14} /> : showRecentOpenedOnly ? <History size={14} /> : showRecentPostedOnly ? <Pencil size={14} /> : <ClipboardList size={14} />}</button>
          <button
            className="title-action-btn title-split-toggle"
            onClick={() => setThreadFilterMenuOpen((v) => !v)}
            title="スレ一覧フィルタ"
            aria-expanded={threadFilterMenuOpen}
          ><ChevronDown size={12} /></button>
          {threadFilterMenuOpen && (
            <div className="title-split-menu">
              <button onClick={() => {
                setThreadFilterMenuOpen(false);
                if (showCachedOnly && !cacheListAllBoards) { exitCacheList(); return; }
                openCacheList(false);
              }}>{showCachedOnly && !cacheListAllBoards ? "\u2713 " : ""}dat落ちキャッシュ</button>
              <button onClick={() => {
                setThreadFilterMenuOpen(false);
                if (showCachedOnly && cacheListAllBoards) { exitCacheList(); return; }
                openCacheList(true);
              }}>{showCachedOnly && cacheListAllBoards ? "\u2713 " : ""}保存ログ一覧 (全板)</button>
              <button disabled={threadSearching} onClick={() => {
                setThreadFilterMenuOpen(false);
                if (showThreadSearchOnly) { exitThreadSearch(); return; }
                void runThreadSearch(threadSearchQuery);
              }}>{(showThreadSearchOnly || threadSearching) ? "\u2713 " : ""}全板スレタイ検索{threadSearching ? " (検索中...)" : ""}</button>
              <button onClick={() => {
                setThreadFilterMenuOpen(false);
                const willEnable = !showFavoritesOnly;
                setShowFavoritesOnly((v) => !v);
                if (willEnable) {
                  setShowCachedOnly(false); setShowThreadSearchOnly(false); setShowRecentOpenedOnly(false); setShowRecentPostedOnly(false);
                  void fetchFavNewCounts();
                } else {
                  reloadFetchedThreadsReadStatus();
                }
              }}>{showFavoritesOnly ? "\u2713 " : ""}お気に入りスレ</button>
              <button onClick={() => {
                setThreadFilterMenuOpen(false);
                const willEnable = !showRecentOpenedOnly;
                setShowRecentOpenedOnly((v) => !v);
                if (willEnable) {
                  setShowCachedOnly(false); setShowThreadSearchOnly(false); setShowFavoritesOnly(false); setShowRecentPostedOnly(false);
                  void fetchSavedThreadCounts(resortRecentOpenedThreads(), "recent-opened");
                } else {
                  reloadFetchedThreadsReadStatus();
                }
              }}>{showRecentOpenedOnly ? "\u2713 " : ""}最近開いたスレ ({recentOpenedThreads.length})</button>
              <button onClick={() => {
                setThreadFilterMenuOpen(false);
                const willEnable = !showRecentPostedOnly;
                setShowRecentPostedOnly((v) => !v);
                if (willEnable) {
                  setShowCachedOnly(false); setShowThreadSearchOnly(false); setShowFavoritesOnly(false); setShowRecentOpenedOnly(false);
                  void fetchSavedThreadCounts(resortRecentPostedThreads(), "recent-posted");
                } else {
                  reloadFetchedThreadsReadStatus();
                }
              }}>{showRecentPostedOnly ? "\u2713 " : ""}最近書き込んだスレ ({recentPostedThreads.length})</button>
            </div>
          )}
        </div>
        <button
          className={`title-action-btn ${threadNgOpen ? "active-toggle" : ""}`}
          onClick={() => setThreadNgOpen(!threadNgOpen)}
          title="スレ一覧NGワード"
        ><Ban size={14} />{ngFilters.thread_words.length > 0 ? ngFilters.thread_words.length : ""}</button>
      </div>
      )}
      {showBoardButtons && (favorites.boards.length > 0 || favBoardButtonEnabled) && (
        <div className="board-button-bar" ref={boardBtnBarRef}>
          {favBoardButtonEnabled && (
            <button
              className={`board-btn board-btn-fav${showFavoritesOnly ? " selected" : ""}`}
              onClick={() => showFavoriteThreadList()}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const p = clampMenuPosition(e.clientX, e.clientY, 200, 60);
                setFavBoardMenu({ x: p.x, y: p.y });
              }}
              title={showFavoritesOnly ? "お気に入りスレ一覧を更新 (右クリックでメニュー)" : "お気に入りスレ一覧を開く (右クリックでメニュー)"}
            ><Star size={11} /> お気に入り</button>
          )}
          {favorites.boards.map((b, i) => (
            <button
              key={b.url}
              className={`board-btn${isSelectedBoard(b.url) ? " selected" : ""}${boardBtnDragIndex !== null && boardBtnDragIndex !== i ? " board-btn-drop-target" : ""}`}
              onClick={() => { if (boardBtnDragRef.current) return; selectBoard(b); }}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                boardBtnDragRef.current = { srcIndex: i, startX: e.clientX };
                boardBtnDragOverRef.current = null;
                const onMove = (ev: MouseEvent) => {
                  if (!boardBtnDragRef.current) return;
                  if (Math.abs(ev.clientX - boardBtnDragRef.current.startX) < 5) return;
                  ev.preventDefault();
                  window.getSelection()?.removeAllRanges();
                  setBoardBtnDragIndex(boardBtnDragRef.current.srcIndex);
                  const els = boardBtnBarRef.current?.querySelectorAll<HTMLElement>(".board-btn");
                  if (!els) return;
                  els.forEach((el) => el.classList.remove("board-btn-drag-over"));
                  for (let j = 0; j < els.length; j++) {
                    const rect = els[j].getBoundingClientRect();
                    if (ev.clientX >= rect.left && ev.clientX < rect.right) {
                      if (j !== boardBtnDragRef.current.srcIndex) {
                        els[j].classList.add("board-btn-drag-over");
                        boardBtnDragOverRef.current = j;
                      }
                      break;
                    }
                  }
                };
                const onUp = () => {
                  window.removeEventListener("pointermove", onMove);
                  window.removeEventListener("pointerup", onUp);
                  window.removeEventListener("pointercancel", onUp);
                  const src = boardBtnDragRef.current?.srcIndex ?? null;
                  const dst = boardBtnDragOverRef.current;
                  boardBtnDragRef.current = null;
                  boardBtnDragOverRef.current = null;
                  setBoardBtnDragIndex(null);
                  boardBtnBarRef.current?.querySelectorAll<HTMLElement>(".board-btn-drag-over").forEach((el) => el.classList.remove("board-btn-drag-over"));
                  if (src === null || dst === null || src === dst) return;
                  setFavorites((prev) => {
                    const next = [...prev.boards];
                    const [moved] = next.splice(src, 1);
                    next.splice(dst, 0, moved);
                    const updated = { ...prev, boards: next };
                    void persistFavorites(updated);
                    return updated;
                  });
                };
                window.addEventListener("pointermove", onMove);
                window.addEventListener("pointerup", onUp);
                window.addEventListener("pointercancel", onUp);
              }}
              title={b.boardName}
            >
              {b.boardName.length > 8 ? b.boardName.slice(0, 8) + "…" : b.boardName}
            </button>
          ))}
        </div>
      )}
      <main
        className="layout"
        style={{
          gridTemplateColumns: boardPaneHidden ? "1fr" : `${boardPaneShownPx}px ${SPLITTER_PX}px 1fr`,
        }}
      >
        <section className="pane boards" onMouseDown={() => setFocusedPane("boards")} style={{ '--fs-delta': `${boardsFontSize - 12}px`, display: boardPaneHidden ? "none" : undefined, ...narrowPaneStyle(narrowBoardPanePx) } as React.CSSProperties}>
          <div className="boards-header">
            <div className="board-tabs">
              <button
                className={`board-tab ${boardPaneTab === "boards" ? "active" : ""}`}
                onClick={() => setBoardPaneTab("boards")}
              >
                板一覧
              </button>
              <button
                className={`board-tab ${boardPaneTab === "fav-threads" ? "active" : ""}`}
                onClick={() => setBoardPaneTab("fav-threads")}
              >
                お気に入り ({favorites.threads.length})
              </button>
            </div>
          </div>
          {boardPaneTab === "boards" && (
            <input
              className="board-search"
              value={boardSearchQuery}
              onChange={(e) => setBoardSearchQuery(e.target.value)}
              placeholder="板を検索..."
            />
          )}
          {boardPaneTab === "boards" ? (
            boardCategories.length > 0 ? (
              <div className="board-tree" ref={boardTreeRef} onScroll={onBoardTreeScroll}>
                {favorites.boards.length > 0 && !boardSearchQuery.trim() && (
                  <div className="board-category">
                    <button
                      className="category-toggle fav-category"
                      onClick={() => toggleCategory("__favorites__")}
                    >
                      <span className="category-arrow">{expandedCategories.has("__favorites__") ? "\u25BC" : "\u25B6"}</span>
                      お気に入り ({favorites.boards.length})
                    </button>
                    {expandedCategories.has("__favorites__") && (
                      <ul className="category-boards fav-board-list">
                        {favorites.boards.map((b, i) => (
                          <li key={b.url} className={favDragState?.type === "board" && favDragState.overIndex === i ? "fav-drag-over" : ""}>
                            <button
                              className={`board-item ${isSelectedBoard(b.url) ? "selected" : ""}`}
                              onClick={() => { if (favDragRef.current) return; selectBoard(b); }}
                              onPointerDown={(e) => onFavItemPointerDown(e, "board", i, ".fav-board-list")}
                              title={b.url}
                            >
                              <span className="fav-star active" onClick={(e) => { e.stopPropagation(); toggleFavoriteBoard(b); }}><Star size={12} /></span>
                              {b.boardName}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                {boardCategories
                  .map((cat) => {
                    const q = boardSearchQuery.trim().toLowerCase();
                    const filteredBoards = q ? cat.boards.filter((b) => b.boardName.toLowerCase().includes(q)) : cat.boards;
                    if (q && filteredBoards.length === 0) return null;
                    const isExpanded = q ? true : expandedCategories.has(cat.categoryName);
                    return (
                      <div key={cat.categoryName} className="board-category">
                        <button
                          className="category-toggle"
                          onClick={() => toggleCategory(cat.categoryName)}
                        >
                          <span className="category-arrow">{isExpanded ? "\u25BC" : "\u25B6"}</span>
                          {cat.categoryName} ({filteredBoards.length})
                        </button>
                        {isExpanded && (
                          <ul className="category-boards">
                            {filteredBoards.map((b) => (
                              <li key={b.url}>
                                <button
                                  className={`board-item ${isSelectedBoard(b.url) ? "selected" : ""}`}
                                  onClick={() => selectBoard(b)}
                                  title={b.url}
                                >
                                  <span
                                    className={`fav-star ${isFavoriteBoard(b.url) ? "active" : ""}`}
                                    onClick={(e) => { e.stopPropagation(); toggleFavoriteBoard(b); }}
                                  >
                                    <Star size={12} fill={isFavoriteBoard(b.url) ? "currentColor" : "none"} />
                                  </span>
                                  {b.boardName}
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    );
                  })
                  .filter(Boolean)}
              </div>
            ) : (
              <ul>
                {boardItems.map((name) => (
                  <li key={name}>
                    <button className={`board-item ${selectedBoard === name ? "selected" : ""}`} onClick={() => setSelectedBoard(name)}>
                      {name}
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : (
            <div className="fav-threads-list" ref={favThreadsRef} onScroll={onFavThreadsScroll}>
              <div className="patrol-bar">
                <button
                  className="patrol-btn"
                  onClick={() => { void patrolAllSavedThreads(); }}
                  disabled={patrolLoading}
                  title="お気に入り・最近読んだ・最近書き込んだスレをまとめて巡回し、新着を太赤字表示"
                >
                  <RefreshCw size={13} className={patrolLoading ? "patrol-spin" : ""} />
                  {patrolLoading ? "巡回中..." : "一括巡回"}
                  {patrolFetched && !patrolLoading && patrolUpdatedCount > 0 && (
                    <span className="patrol-badge">{patrolUpdatedCount}</span>
                  )}
                </button>
              </div>
              <input
                className="fav-search"
                value={favSearchQuery}
                onChange={(e) => {
                  setFavSearchQuery(e.target.value);
                  // 絞り込みを変えると削除対象の件数も変わるので、確認待ちは解除する。
                  setRecentOpenedClearArmed(false);
                  setRecentPostedClearArmed(false);
                }}
                placeholder="お気に入り検索"
              />
              {favorites.threads.length === 0 ? (
                <span className="ng-empty">(お気に入りスレッドなし)</span>
              ) : (
                <ul className="category-boards fav-thread-list">
                  {favorites.threads.filter((ft) => !favSearchQuery.trim() || ft.title.toLowerCase().includes(favSearchQuery.trim().toLowerCase())).map((ft, i) => (
                    <li key={ft.threadUrl} className={favDragState?.type === "thread" && favDragState.overIndex === i ? "fav-drag-over" : ""}>
                      <button
                        className="board-item"
                        onClick={() => {
                          if (favDragRef.current) return;
                          openThreadInTab(ft.threadUrl, ft.title);
                          setStatus(`loading fav thread: ${ft.title}`);
                        }}
                        onPointerDown={(e) => onFavItemPointerDown(e, "thread", i, ".fav-thread-list")}
                        title={ft.threadUrl}
                      >
                        <span className="fav-star active" onClick={(e) => { e.stopPropagation(); toggleFavoriteThread(ft); }}><Star size={12} /></span>
                        <span className={`fav-thread-title ${patrolThreadState(ft.threadUrl) === "new" ? "patrol-new" : ""} ${patrolThreadState(ft.threadUrl) === "datOchi" ? "patrol-datochi" : ""}`}>{ft.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="board-category">
                <div className="recent-category-head">
                  <button
                    className="category-toggle"
                    onClick={() => { setFavRecentExpanded((v) => !v); setRecentOpenedClearArmed(false); }}
                  >
                    <span className="category-arrow">{favRecentExpanded ? "\u25BC" : "\u25B6"}</span>
                    最近読んだスレ ({recentOpenedThreads.length})
                  </button>
                  {favRecentExpanded && visibleRecentOpened.length > 0 && !recentOpenedClearArmed && (
                    <span
                      className="recent-category-clear"
                      role="button"
                      aria-label="最近読んだスレを一括削除"
                      title={favSearchNeedle ? `表示中の${visibleRecentOpened.length}件を履歴から削除` : `${visibleRecentOpened.length}件すべて履歴から削除`}
                      onClick={() => setRecentOpenedClearArmed(true)}
                    >
                      <Trash2 size={11} />
                    </span>
                  )}
                </div>
                {favRecentExpanded && recentOpenedClearArmed && visibleRecentOpened.length > 0 && (
                  <div className="recent-category-confirm">
                    <span>{favSearchNeedle ? `表示中の${visibleRecentOpened.length}件を削除？` : `${visibleRecentOpened.length}件すべて削除？`}</span>
                    <button
                      type="button"
                      className="my-post-clear-confirm"
                      onClick={() => {
                        const n = visibleRecentOpened.length;
                        removeRecentOpenedThreads(visibleRecentOpened);
                        setRecentOpenedClearArmed(false);
                        setStatus(`最近読んだスレを${n}件削除しました`);
                      }}
                    >削除する</button>
                    <button type="button" onClick={() => setRecentOpenedClearArmed(false)}>キャンセル</button>
                  </div>
                )}
                {favRecentExpanded && (
                  recentOpenedThreads.length === 0 ? (
                    <span className="ng-empty">(なし)</span>
                  ) : (
                    <ul className="category-boards">
                      {visibleRecentOpened.map((rt) => {
                        const isFav = favorites.threads.some((t) => t.threadUrl === rt.threadUrl);
                        return (
                          <li key={rt.threadUrl} className="recent-thread-item">
                            <button
                              className="board-item"
                              onClick={() => {
                                openThreadInTab(rt.threadUrl, rt.title);
                                setStatus(`loading recent thread: ${rt.title}`);
                              }}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                const p = clampMenuPosition(e.clientX, e.clientY, 160, 30);
                                setRecentThreadMenu({ x: p.x, y: p.y, kind: "opened", threadUrl: rt.threadUrl, title: rt.title });
                              }}
                              title={rt.threadUrl}
                            >
                              <span
                                className={`fav-star ${isFav ? "active" : ""}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleFavoriteThread({ threadUrl: rt.threadUrl, title: rt.title });
                                }}
                              >
                                <Star size={12} fill={isFav ? "currentColor" : "none"} />
                              </span>
                              <span className={`fav-thread-title ${patrolThreadState(rt.threadUrl) === "new" ? "patrol-new" : ""} ${patrolThreadState(rt.threadUrl) === "datOchi" ? "patrol-datochi" : ""}`}>{rt.title}</span>
                            </button>
                            <span
                              className="recent-thread-remove"
                              role="button"
                              aria-label="履歴から削除"
                              title="履歴から削除"
                              onClick={(e) => {
                                e.stopPropagation();
                                removeRecentOpenedThread(rt.threadUrl);
                                setStatus(`履歴から削除: ${rt.title}`);
                              }}
                            >
                              <Trash2 size={11} />
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )
                )}
              </div>
              <div className="board-category">
                <div className="recent-category-head">
                  <button
                    className="category-toggle"
                    onClick={() => { setFavRecentPostedExpanded((v) => !v); setRecentPostedClearArmed(false); }}
                  >
                    <span className="category-arrow">{favRecentPostedExpanded ? "\u25BC" : "\u25B6"}</span>
                    最近書き込んだスレ ({recentPostedThreads.length})
                  </button>
                  {favRecentPostedExpanded && visibleRecentPosted.length > 0 && !recentPostedClearArmed && (
                    <span
                      className="recent-category-clear"
                      role="button"
                      aria-label="最近書き込んだスレを一括削除"
                      title={favSearchNeedle ? `表示中の${visibleRecentPosted.length}件を履歴から削除` : `${visibleRecentPosted.length}件すべて履歴から削除`}
                      onClick={() => setRecentPostedClearArmed(true)}
                    >
                      <Trash2 size={11} />
                    </span>
                  )}
                </div>
                {favRecentPostedExpanded && recentPostedClearArmed && visibleRecentPosted.length > 0 && (
                  <div className="recent-category-confirm">
                    <span>{favSearchNeedle ? `表示中の${visibleRecentPosted.length}件を削除？` : `${visibleRecentPosted.length}件すべて削除？`}</span>
                    <button
                      type="button"
                      className="my-post-clear-confirm"
                      onClick={() => {
                        const n = visibleRecentPosted.length;
                        removeRecentPostedThreads(visibleRecentPosted);
                        setRecentPostedClearArmed(false);
                        setStatus(`最近書き込んだスレを${n}件削除しました`);
                      }}
                    >削除する</button>
                    <button type="button" onClick={() => setRecentPostedClearArmed(false)}>キャンセル</button>
                  </div>
                )}
                {favRecentPostedExpanded && (
                  recentPostedThreads.length === 0 ? (
                    <span className="ng-empty">(なし)</span>
                  ) : (
                    <ul className="category-boards">
                      {visibleRecentPosted.map((rt) => {
                        const isFav = favorites.threads.some((t) => t.threadUrl === rt.threadUrl);
                        return (
                          <li key={rt.threadUrl} className="recent-thread-item">
                            <button
                              className="board-item"
                              onClick={() => {
                                openThreadInTab(rt.threadUrl, rt.title);
                                setStatus(`loading recent posted thread: ${rt.title}`);
                              }}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                const p = clampMenuPosition(e.clientX, e.clientY, 160, 30);
                                setRecentThreadMenu({ x: p.x, y: p.y, kind: "posted", threadUrl: rt.threadUrl, title: rt.title });
                              }}
                              title={rt.threadUrl}
                            >
                              <span
                                className={`fav-star ${isFav ? "active" : ""}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleFavoriteThread({ threadUrl: rt.threadUrl, title: rt.title });
                                }}
                              >
                                <Star size={12} fill={isFav ? "currentColor" : "none"} />
                              </span>
                              <span className={`fav-thread-title ${patrolThreadState(rt.threadUrl) === "new" ? "patrol-new" : ""} ${patrolThreadState(rt.threadUrl) === "datOchi" ? "patrol-datochi" : ""}`}>{rt.title}</span>
                            </button>
                            <span
                              className="recent-thread-remove"
                              role="button"
                              aria-label="書き込み履歴から削除"
                              title="書き込み履歴から削除"
                              onClick={(e) => {
                                e.stopPropagation();
                                removeRecentPostedThread(rt.threadUrl);
                                setStatus(`書き込み履歴から削除: ${rt.title}`);
                              }}
                            >
                              <Trash2 size={11} />
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )
                )}
              </div>
            </div>
          )}
        </section>
        {!boardPaneHidden && (
        <div
          className="pane-splitter"
          role="separator"
          aria-orientation={narrowLayout ? "horizontal" : "vertical"}
          aria-label="Resize boards pane"
          title={narrowLayout ? "上下にドラッグで板一覧の高さを変更 (ダブルクリックで既定に戻す)" : undefined}
          onPointerDown={(e) => (narrowLayout ? beginNarrowResize("narrow-board", e) : beginHorizontalResize("board-thread", e))}
          onDoubleClick={() => { if (narrowLayout) setNarrowBoardPanePx(null); }}
          onClick={(e) => e.stopPropagation()}
        />
        )}
        <div
          ref={responseLayoutRef}
          className={`right-pane ${paneLayoutMode === "river" ? "right-pane-river" : ""} ${responsePaneHidden ? "responses-hidden" : ""}`}
          style={paneLayoutMode === "river"
            ? { gridTemplateColumns: rightPaneTracks }
            : { gridTemplateRows: rightPaneTracks }}
        >
        <section className="pane threads" onMouseDown={() => setFocusedPane("threads")} style={{ '--fs-delta': `${threadsFontSize - 12}px`, display: threadPaneHidden ? "none" : undefined, ...(responsePaneHidden ? {} : narrowPaneStyle(narrowThreadPanePx)) } as React.CSSProperties}>
          {showThreadSearchOnly && threadSearchResult && (
            <div className="thread-search-banner" role="status">
              <Search size={12} />
              <span className="thread-search-banner-text">
                全板スレタイ検索: <b>{threadSearchResult.query}</b>
                {" — "}
                {threadSearchResult.total > threadSearchResult.items.length
                  ? `全${threadSearchResult.total}件中${threadSearchResult.items.length}件を表示`
                  : `${threadSearchResult.items.length}件`}
              </span>
              <button type="button" onClick={() => { setThreadSearchQuery(""); exitThreadSearch(); }} title="検索結果を閉じて板一覧に戻る">解除</button>
            </div>
          )}
          <div className="threads-table-wrap" ref={threadListScrollRef} tabIndex={-1} onScroll={hideThreadTitlePopup}>
          <table>
            <thead>
              <tr>
                {orderedThreadColumns.map(renderThreadHeaderCell)}
              </tr>
            </thead>
            <tbody ref={threadTbodyRef}>
              {visibleThreadItems.map((t) => {
                const isSavedMode = showFavoritesOnly || showRecentOpenedOnly || showRecentPostedOnly;
                const isUnread = !threadReadMap[t.id];
                const hasUnread = isSavedMode ? (t.res >= 0 && t.res - t.got > 0) : (t.got > 0 && t.res - t.got > 0);
                return (
                  <tr
                    key={t.id}
                    className={`${selectedThread === t.id ? "selected-row" : ""} ${isUnread ? "unread-row" : ""} ${hasUnread ? "has-unread-row" : ""} ${"datOchi" in t && t.datOchi ? "dat-ochi-row" : ""}`}
                    onClick={() => {
                      const clickedUrl = "threadUrl" in t && typeof t.threadUrl === "string" ? t.threadUrl : null;
                      // アクティブタブなら openThreadInTab 自身がフェッチする。ここで重ねて
                      // フェッチすると2回目が「新着なし」と判定して新着マーカーを消してしまう。
                      const isActiveTab = clickedUrl != null && activeTabIndex >= 0 && threadTabs[activeTabIndex]?.threadUrl === clickedUrl;
                      setSelectedThread(t.id);
                      // 押した行はすでに見えているので追従スクロールで寄せ直さない。
                      // 最近読んだ / 書き込んだスレは押すと MRU で行が動くため、
                      // ここで寄せると一覧が全然違う位置まで飛んでいた。
                      if (clickedUrl != null) threadScrollAnchorUrlRef.current = clickedUrl;
                      // 今開いているスレを押し直したときは選択を >>1 に戻さない。
                      // openThreadInTab のアクティブタブ経路は keepSelection で取り直すだけで
                      // 読書位置を復元しないので、ここで戻すと自動スクロールが本文を先頭へ
                      // 飛ばしてしまう (スレ一覧へ戻ってから同じスレを押す操作で必ず起きる)。
                      // 別スレ・未オープンのスレなら openThreadInTab が同じ tick で栞から
                      // 選び直すため、この1行の有無は見た目に影響しない。
                      if (!isActiveTab) setSelectedResponse(1);
                      setThreadReadMap((prev) => ({ ...prev, [t.id]: true }));
                      setThreadLastReadCount((prev) => ({ ...prev, [t.id]: t.res }));
                      if (clickedUrl != null) {
                        const alreadyOpen = threadTabs.some((tab) => tab.threadUrl === clickedUrl);
                        openThreadInTab(clickedUrl, t.title);
                        if (alreadyOpen && !isActiveTab) {
                          // スレ一覧から選び直すのも新着取得扱いにする。
                          // 新着 0 件なら「ここから新着」と New を消す (isRefresh)。
                          // openThreadInTab はタブに覚えていた「ここから新着」を戻すが、
                          // 取得が終わると新着ありなら付け直し、なしなら消すので、
                          // 戻したままだと線が一瞬見えてから消えていた。取得までは出さない。
                          setNewResponseStart(null);
                          void fetchResponsesFromCurrent(clickedUrl, { keepSelection: true, isRefresh: true });
                        }
                        // persist read status
                        if (showFavoritesOnly || showRecentOpenedOnly || showRecentPostedOnly || showThreadSearchOnly) {
                          const boardUrl = getBoardUrlFromThreadUrl(clickedUrl);
                          const threadKey = getThreadKeyFromThreadUrl(clickedUrl);
                          if (threadKey && t.res > 0) {
                            void persistReadStatus(boardUrl, threadKey, t.res);
                          }
                        } else {
                          const ft = fetchedThreads[t.id - 1];
                          if (ft) {
                            const boardUrl = getBoardUrlFromThreadUrl(clickedUrl);
                            void persistReadStatus(boardUrl, ft.threadKey, ft.responseCount);
                          }
                        }
                      }
                    }}
                    onDoubleClick={() => {
                      if ("threadUrl" in t && typeof t.threadUrl === "string") {
                        const bm = loadBookmark(t.threadUrl);
                        if (bm) {
                          selectResponseAndScroll(bm);
                          setStatus(`栞: >>${bm}`);
                        }
                      }
                    }}
                    onContextMenu={(e) => onThreadContextMenu(e, t.id)}
                  >
                    {orderedThreadColumns.map((colKey) => renderThreadDataCell(colKey, t, isSavedMode, hasUnread))}
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </section>
        {!threadPaneHidden && !responsePaneHidden && (
        <div
          className={`row-splitter ${paneLayoutMode === "river" && !narrowLayout ? "row-splitter-river" : ""}`}
          role="separator"
          aria-orientation={paneLayoutMode === "river" && !narrowLayout ? "vertical" : "horizontal"}
          aria-label={paneLayoutMode === "river" && !narrowLayout ? "Resize threads pane" : "Resize threads and responses"}
          title={narrowLayout ? "上下にドラッグでスレ一覧の高さを変更 (ダブルクリックで既定に戻す)" : undefined}
          onPointerDown={(e) => (narrowLayout ? beginNarrowResize("narrow-thread", e) : beginResponseRowResize(e))}
          onDoubleClick={() => { if (narrowLayout) setNarrowThreadPanePx(null); }}
          onClick={(e) => e.stopPropagation()}
        />
        )}
        <section className="pane responses" onMouseDown={(e) => {
          setFocusedPane("responses");
          // 畳むのは左クリックのときだけ。右クリック (ジェスチャの開始) や
          // 戻るボタンまで拾うと、スレ一覧を出し直した直後にまた畳んでしまう。
          if (e.button !== 0 || !threadPaneAutoToggle) return;
          // スレタイトルバー (アイコン列) とスレタブバーは「読み始めた」操作ではない。
          // ここで畳むとレスペインが詰まって押そうとしたタブ・ボタンがカーソルの下から
          // 逃げ、mouseup が別要素に落ちて click が成立しない (1回目が消えて押し直しに
          // なる)。畳みはレス本文・書き込み欄を触ったときだけにする。
          if ((e.target as HTMLElement | null)?.closest(".thread-title-bar, .thread-tab-bar-wrap, .tab-rows-splitter")) return;
          setThreadPaneHidden(true);
        }} style={{ '--fs-delta': `${responsesFontSize - 12}px`, display: responsePaneHidden ? "none" : undefined } as React.CSSProperties}>
          {activeTabIndex >= 0 && activeTabIndex < threadTabs.length && (
            <div className="thread-title-bar">
              <span className="thread-title-text" title={activeThreadTooltip}>
                {titleClickRefresh ? (
                  <span
                    className="thread-title-clickable"
                    title={`${activeThreadTooltip}\nクリックでスレ一覧を更新`}
                    onClick={() => {
                      const boardUrl = getBoardUrlFromThreadUrl(threadTabs[activeTabIndex].threadUrl);
                      if (showCachedOnly) { setShowCachedOnly(false); setCachedThreadList([]); }
                      if (showThreadSearchOnly) exitThreadSearch();
                      setShowFavoritesOnly(false);
                      setShowRecentOpenedOnly(false);
                      setShowRecentPostedOnly(false);
                      setSelectedBoard(boardUrl.split("/").filter(Boolean).pop() || "");
                      lastBoardUrlRef.current = boardUrl;
                      setSelectedBoardUrl(boardUrl);
                      setLocationInput(boardUrl);
                      setThreadUrl(boardUrl);
                      if (threadPaneAutoToggle) setThreadPaneHidden(false);
                      void fetchThreadListFromCurrent(boardUrl);
                    }}
                  >
                    {threadTabs[activeTabIndex].title}
                    {" "}[{fetchedResponses.length}]
                  </span>
                ) : (
                  <>{threadTabs[activeTabIndex].title}{" "}[{fetchedResponses.length}]</>
                )}
              </span>
              <span className="thread-title-actions">
                <div className="title-split-wrap" onClick={(e) => e.stopPropagation()}>
                  <button className="title-action-btn title-split-main" onClick={fetchNewResponses} title="新着取得">
                    <RefreshCw size={14} />
                  </button>
                  <button
                    className="title-action-btn title-split-toggle"
                    onClick={() => setResponseReloadMenuOpen((v) => !v)}
                    title="更新メニュー"
                    aria-label="更新メニュー"
                    aria-expanded={responseReloadMenuOpen}
                  >
                    <ChevronDown size={12} />
                  </button>
                  {responseReloadMenuOpen && (
                    <div className="title-split-menu">
                      <button onClick={() => { setResponseReloadMenuOpen(false); reloadResponses(); }}>
                        再読み込み
                      </button>
                      <button onClick={() => { setResponseReloadMenuOpen(false); reloadResponsesAfterCachePurge(); }}>
                        キャッシュから削除して再読み込み
                      </button>
                      <button onClick={() => { setResponseReloadMenuOpen(false); void searchNextThread(); }}>
                        次スレを検索
                      </button>
                    </div>
                  )}
                </div>
                <button className="title-action-btn" onClick={() => openCompose()} title="書き込み"><Pencil size={14} /></button>
                <button className="title-action-btn" onClick={() => {
                  const tab = threadTabs[activeTabIndex];
                  if (tab) toggleFavoriteThread({ threadUrl: tab.threadUrl, title: tab.title });
                }} title="お気に入り">
                  <Star size={14} fill={favorites.threads.some((f) => f.threadUrl === threadTabs[activeTabIndex].threadUrl) ? "currentColor" : "none"} />
                </button>
                <button className="title-action-btn" onClick={downloadAllThreadImages} title="画像を一括ダウンロード"><Download size={14} /></button>
                <button className={`title-action-btn ${imageGalleryOpen ? "active-toggle" : ""}`} onClick={() => setImageGalleryOpen((v) => !v)} title="画像一覧"><Images size={14} /></button>
                <button
                  className={`title-action-btn ${thumbMaskEnabled ? "active-toggle" : ""}`}
                  onClick={() => setThumbMaskEnabled((v) => !v)}
                  title={thumbMaskEnabled ? "サムネイルマスク解除" : "サムネイルをマスク"}
                >
                  {thumbMaskEnabled ? <ImageOff size={14} /> : <Image size={14} />}
                </button>
                <button
                  className={`title-action-btn ${aiSubpaneOpen ? "active-toggle" : ""}`}
                  onClick={() => {
                    if (aiSubpaneOpen && aiInferenceBusy) aiCancelInference();
                    setAiSubpaneOpen((v) => !v);
                  }}
                  disabled={!aiStatus?.activeModelId}
                  title={aiStatus?.activeModelId ? "AI" : "AI (モデル未有効 - ファイル → AI 設定)"}
                >
                  <BrainCircuit size={14} />
                </button>
                <button
                  className={`title-action-btn ${autoScrollEnabled ? "active-toggle" : ""}`}
                  onClick={() => setAutoScrollEnabled((v) => !v)}
                  title={autoScrollEnabled ? `オートスクロール停止 (${autoScrollSpeed}px/s)` : `オートスクロール開始 (${autoScrollSpeed}px/s)`}
                >
                  {autoScrollEnabled ? <Pause size={14} /> : <Play size={14} />}
                </button>
                <button
                  className={`title-action-btn ${threadCategoryPanelOpen || threadCategoryFilter ? "active-toggle" : ""}`}
                  onClick={() => setThreadCategoryPanelOpen((v) => !v)}
                  title={threadCategoryFilter ? `レス分類 (絞込中: ${threadCategoryFilter})` : "レス分類"}
                ><Tag size={14} /></button>
                {threadCategoryFilter && (
                  <button
                    className="title-action-btn"
                    onClick={() => setThreadCategoryFilter(null)}
                    title={`分類絞込解除: ${threadCategoryFilter}`}
                  ><X size={14} /></button>
                )}
                <button className="title-action-btn" onClick={() => setNgPanelOpen((v) => !v)} title="NGフィルタ"><EyeOff size={14} /></button>
                <button className="title-action-btn" onClick={() => setNgImagePanelOpen((v) => !v)} title="画像NG"><ImageOff size={14} /></button>
              </span>
            </div>
          )}
          {/* 画面を縦に広く使いたいときはタブバーごと畳める (Ctrl+4)。左右スクロールと
              タブ一覧の ▼ もバーの中なので一緒に消える。タブの切替は Ctrl+Tab /
              Ctrl+←→ / ジェスチャで続けられるし、読んでいるスレはこの上の
              スレタイトルバーに出たままになる。 */}
          {tabBarVisible && (
          <div
            className={`thread-tab-bar-wrap${tabWidth === "narrow" ? " tabs-narrow" : ""}${tabUniformWidth ? " tabs-uniform" : ""}${tabMultiRow ? " tabs-multi-row" : ""}`}
            style={{ "--tab-rows": tabRows, "--tab-fs-delta": `${tabFontSize - 11}px` } as React.CSSProperties}
          >
          <div
            className="thread-tab-bar"
            ref={tabBarRef}
            // 空白部分の中クリックで最後に閉じたタブを開き直す (Ctrl+Shift+T と同じ)
            onMouseDown={onTabBarBlankMouseDown}
            onAuxClick={onTabBarBlankAuxClick}
          >
            {threadTabs.length === 0 && (
              <div className="thread-tab placeholder active">
                <span className="thread-tab-title">未取得</span>
              </div>
            )}
            {threadTabs.map((tab, i) => (
              <div
                key={tab.threadUrl}
                className={`thread-tab ${i === activeTabIndex ? "active" : ""} ${tabDragIndex !== null && tabDragIndex !== i ? "drag-target" : ""}`}
                onClick={() => {
                  if (tabDragRef.current) return;
                  onTabClick(i);
                  setTimeout(() => {
                    responseScrollRef.current?.focus({ preventScroll: true });
                  }, 60);
                }}
                onDoubleClick={() => {
                  void fetchResponsesFromCurrent(tab.threadUrl, { keepSelection: true, isRefresh: true }).then(() => {
                    setTimeout(() => {
                      responseScrollRef.current?.focus({ preventScroll: true });
                    }, 60);
                  });
                }}
                onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(i); } }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const p = clampMenuPosition(e.clientX, e.clientY, 160, 316);
                  setTabMenu({ x: p.x, y: p.y, tabIndex: i });
                }}
                onPointerDown={(e) => {
                  if (e.button === 1) { e.preventDefault(); return; }
                  if (e.button !== 0) return;
                  tabDragRef.current = { srcIndex: i, startX: e.clientX };
                  tabDragOverRef.current = null;
                  const onMove = (ev: MouseEvent) => {
                    if (!tabDragRef.current) return;
                    if (Math.abs(ev.clientX - tabDragRef.current.startX) < 5) return;
                    ev.preventDefault();
                    window.getSelection()?.removeAllRanges();
                    setTabDragIndex(tabDragRef.current.srcIndex);
                    const els = tabBarRef.current?.querySelectorAll<HTMLElement>(".thread-tab:not(.placeholder)");
                    if (!els) return;
                    els.forEach((el) => el.classList.remove("drag-over"));
                    // 多段表示では X だけの判定だと別の段のタブに当たってしまうので、
                    // まずポインタに一番近い段を選び、その段の中で X を見る。1 段のときは
                    // 段が 1 つしかないので従来と同じ判定になる (タブバーの外へ縦に
                    // はみ出していてもそのまま効く)。
                    const rowDistance = (rect: DOMRect) =>
                      ev.clientY < rect.top ? rect.top - ev.clientY
                        : ev.clientY > rect.bottom ? ev.clientY - rect.bottom : 0;
                    let nearestRow = Infinity;
                    for (let j = 0; j < els.length; j++) {
                      nearestRow = Math.min(nearestRow, rowDistance(els[j].getBoundingClientRect()));
                    }
                    for (let j = 0; j < els.length; j++) {
                      const rect = els[j].getBoundingClientRect();
                      if (rowDistance(rect) > nearestRow + 1) continue;
                      if (ev.clientX >= rect.left && ev.clientX < rect.right) {
                        if (j !== tabDragRef.current.srcIndex) {
                          els[j].classList.add("drag-over");
                          tabDragOverRef.current = j;
                        }
                        break;
                      }
                    }
                  };
                  const onUp = () => {
                    window.removeEventListener("pointermove", onMove);
                    window.removeEventListener("pointerup", onUp);
                    window.removeEventListener("pointercancel", onUp);
                    const src = tabDragRef.current?.srcIndex ?? null;
                    const dst = tabDragOverRef.current;
                    tabDragRef.current = null;
                    tabDragOverRef.current = null;
                    setTabDragIndex(null);
                    tabBarRef.current?.querySelectorAll<HTMLElement>(".drag-over").forEach((el) => el.classList.remove("drag-over"));
                    if (src === null || dst === null || src === dst) return;
                    setThreadTabs((prev) => {
                      const next = [...prev];
                      const [moved] = next.splice(src, 1);
                      next.splice(dst, 0, moved);
                      return next;
                    });
                    setActiveTabIndex((prev) => src === prev ? dst : src < prev && dst >= prev ? prev - 1 : src > prev && dst <= prev ? prev + 1 : prev);
                  };
                  window.addEventListener("pointermove", onMove);
                  window.addEventListener("pointerup", onUp);
                  window.addEventListener("pointercancel", onUp);
                }}
                title={`${tab.title || tab.threadUrl}${tab.datOchi ? " (dat落ち)" : ""}`}
              >
                <span className={`thread-tab-title${(tabNewCounts.get(tab.threadUrl) ?? 0) > 0 ? " has-new" : ""}${tab.datOchi ? " dat-ochi" : ""}`}>{tab.title}</span>
                {tabCacheRef.current.has(tab.threadUrl) && (
                  <span className="tab-res-count">({tabCacheRef.current.get(tab.threadUrl)!.responses.length})</span>
                )}
                {(tabNewCounts.get(tab.threadUrl) ?? 0) > 0 && (
                  <span className="tab-new-count">+{tabNewCounts.get(tab.threadUrl)}</span>
                )}
                {tab.locked ? (
                  <button
                    className="thread-tab-lock"
                    title="ロック中 (クリックで解除)"
                    onClick={(e) => { e.stopPropagation(); toggleTabLock(i); }}
                  >
                    <Lock size={tabFontSize} />
                  </button>
                ) : (
                  <button
                    className="thread-tab-close"
                    onClick={(e) => { e.stopPropagation(); closeTab(i); }}
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
          </div>
          {/* 閉じたタブを開き直す (Ctrl+Shift+T と同じ)。タブで埋まって空白が無くても押せるよう
              スクロールの外に置く。履歴が空なら押せない。 */}
          <button
            className="tab-scroll-btn tab-reopen-btn"
            onClick={reopenLastClosedTab}
            disabled={!lastClosedTab}
            title={lastClosedTab ? `閉じたタブを開く: ${lastClosedTab.title} (Ctrl+Shift+T)` : "閉じたタブはありません"}
            aria-label="閉じたタブを開く"
          ><Undo2 size={14} /></button>
          {/* 多段表示では横スクロールしないので、左右ボタンも出さない。 */}
          {!tabMultiRow && (
            <>
              <button className="tab-scroll-btn" onClick={() => { if (tabBarRef.current) tabBarRef.current.scrollLeft -= 150; }} title="左スクロール"><ChevronLeft size={14} /></button>
              <button className="tab-scroll-btn" onClick={() => { if (tabBarRef.current) tabBarRef.current.scrollLeft += 150; }} title="右スクロール"><ChevronRight size={14} /></button>
            </>
          )}
          {threadTabs.length > 0 && (
            <button
              className="tab-scroll-btn tab-list-btn"
              onClick={(e) => {
                e.stopPropagation();
                if (tabList) { setTabList(null); return; }
                // ボタンの下に右端を揃えて開く。実寸でのクランプは useMenuReclamp が行う。
                // 高さの見積もりには絞り込み欄 (28px) ぶんを足す。
                const r = e.currentTarget.getBoundingClientRect();
                setTabListQuery("");
                setTabList(clampMenuPosition(r.right - TAB_LIST_WIDTH, r.bottom, TAB_LIST_WIDTH, Math.min(320, 36 + threadTabs.length * 24)));
              }}
              title="開いているタブの一覧"
              aria-expanded={tabList !== null}
            ><ChevronDown size={14} /></button>
          )}
          </div>
          )}
          {/* 多段のときだけ段数を変えるつまみを出す。1 段では掴む意味がないうえ、
              つまみ自体が 6px ぶん縦を食うので出さない。 */}
          {tabBarVisible && tabMultiRow && (
            <div
              className="row-splitter tab-rows-splitter"
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize tab rows"
              title={`タブの段数: ${tabRows} 段 (上下にドラッグで変更、ダブルクリックで ${DEFAULT_TAB_ROWS} 段に戻す)`}
              onPointerDown={beginTabRowsResize}
              onDoubleClick={() => setTabRows(DEFAULT_TAB_ROWS)}
              onClick={(e) => e.stopPropagation()}
            />
          )}
          <div
            ref={responseBodyRef}
            className="response-layout"
          >
            <div className="response-content-row">
            <div
              className="response-scroll"
              ref={responseScrollRef}
              tabIndex={-1}
              onScroll={onResponseScroll}
              onCopy={(e) => {
                const selection = window.getSelection();
                if (!selection || selection.rangeCount === 0) return;
                const range = selection.getRangeAt(0);
                if (range.collapsed) return;
                const frag = range.cloneContents();
                const probe = document.createElement("div");
                probe.appendChild(frag);
                if (!probe.querySelector(".response-header")) return;
                const scrollEl = e.currentTarget;
                const blocks = Array.from(scrollEl.querySelectorAll<HTMLElement>(".response-block"));
                const parts: string[] = [];
                for (const block of blocks) {
                  if (!range.intersectsNode(block)) continue;
                  const header = block.querySelector<HTMLElement>(".response-header");
                  const body = block.querySelector<HTMLElement>(".response-body");
                  if (!header || !body) continue;
                  const noEl = header.querySelector<HTMLElement>(".response-no");
                  const nameEl = header.querySelector<HTMLElement>(".response-name");
                  const watchoiEl = header.querySelector<HTMLElement>(".response-watchoi");
                  const dateEl = header.querySelector<HTMLElement>(".response-date");
                  const idEl = header.querySelector<HTMLElement>(".response-id-cell");
                  const beEl = header.querySelector<HTMLElement>(".response-be-link");
                  const headerSegs: string[] = [];
                  if (noEl?.textContent) headerSegs.push(noEl.textContent.trim());
                  if (nameEl?.textContent) headerSegs.push(nameEl.textContent.trim());
                  if (watchoiEl?.textContent) headerSegs.push(watchoiEl.textContent.trim());
                  if (dateEl?.textContent) headerSegs.push(dateEl.textContent.trim());
                  if (idEl?.textContent) headerSegs.push(idEl.textContent.trim());
                  if (beEl?.textContent) headerSegs.push(beEl.textContent.trim());
                  const headerLine = headerSegs.filter(Boolean).join(" ");
                  const bodyText = responseHtmlToPlainText(body.innerHTML);
                  parts.push(`${headerLine}\n${bodyText}`);
                }
                if (parts.length === 0) return;
                e.preventDefault();
                e.clipboardData.setData("text/plain", parts.join("\n\n"));
              }}
              onContextMenu={(e) => {
                const target = e.target as HTMLElement;
                const thumbImg = target.closest<HTMLImageElement>("img.response-thumb, img.image-gallery-thumb");
                const playIcon = !thumbImg ? target.closest<HTMLElement>(".youtube-play-icon") : null;
                const wrap = (thumbImg ?? playIcon)?.closest<HTMLElement>("[data-lightbox-src]");
                if (!wrap) return;
                const url = wrap.dataset.lightboxSrc ?? thumbImg?.getAttribute("src") ?? "";
                if (!url || url.startsWith("data:")) return;
                e.preventDefault();
                e.stopPropagation();
                if (wrap.classList.contains("youtube-thumb")) {
                  const p = clampMenuPosition(e.clientX, e.clientY, 200, 80);
                  setYoutubeContextMenu({ x: p.x, y: p.y, url });
                  return;
                }
                const p = clampMenuPosition(e.clientX, e.clientY, 200, 110);
                setImageContextMenu({ x: p.x, y: p.y, url });
              }}
              onClick={(e) => {
                const target = e.target as HTMLElement;
                // 「クリックで表示」から出した画像の「×」: 元の枠に戻す (画像を開かない)
                const thumbHideBtn = target.closest<HTMLElement>(".thumb-hide-btn");
                if (thumbHideBtn) {
                  e.preventDefault();
                  e.stopPropagation();
                  hideRevealedThumb(thumbHideBtn);
                  return;
                }
                // body-link: 対応している掲示板 (5ch / bbspink / kenmo / エッヂ) のスレはタブで、
                // それ以外は外部ブラウザで開く。URL はアドレスバーと同じく正規化し、
                // l50 付きなどでも一覧から開いたタブと同じタブになるようにする
                const bodyLink = target.closest<HTMLAnchorElement>("a.body-link");
                if (bodyLink) {
                  e.preventDefault();
                  const url = bodyLink.getAttribute("href");
                  const inAppUrl = url ? inAppThreadUrl(url) : null;
                  const parsedLink = inAppUrl ? parseThreadPath(inAppUrl) : null;
                  if (inAppUrl && parsedLink) {
                    openThreadInTab(inAppUrl, `${parsedLink.board}/${parsedLink.key}`, { jumpToNo: url ? parseThreadResponseNo(url) : null });
                    return;
                  }
                  // タッチではホバーで出せないので、画像URLのタップをプレビューに割り当てる。
                  if (url && isTouchMode() && hoverPreviewEnabled && /\.(jpg|jpeg|png|gif|webp)(\?|$)/i.test(url)) {
                    showHoverPreview(url);
                    return;
                  }
                  if (url && isTauriRuntime()) {
                    void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
                  } else if (url) {
                    window.open(url, "_blank");
                  }
                  return;
                }
                // YouTube ▶ icon: launch PiP window
                if (target.classList.contains("youtube-play-icon")) {
                  e.preventDefault();
                  e.stopPropagation();
                  const wrap = target.closest<HTMLElement>(".youtube-thumb");
                  const url = wrap?.dataset.lightboxSrc ?? "";
                  const videoId = url ? extractYoutubeVideoId(url) : null;
                  if (videoId) {
                    launchYoutubePip(videoId, url);
                  }
                  return;
                }
                // thumb image click: タッチはプレビュー、マウスは外部ブラウザ
                if (target.classList.contains("response-thumb")) {
                  e.preventDefault();
                  const thumbLink = target.closest<HTMLElement>("[data-lightbox-src]");
                  const url = thumbLink?.dataset.lightboxSrc ?? "";
                  if (isTouchMode() && hoverPreviewEnabled && !thumbLink?.classList.contains("youtube-thumb")) {
                    const src = target.getAttribute("src") ?? url;
                    if (src) {
                      showHoverPreview(src);
                      return;
                    }
                  }
                  if (url && isTauriRuntime()) {
                    void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
                  } else if (url) {
                    window.open(url, "_blank");
                  }
                  return;
                }
                // Size-gated image click: reveal the image
                const gateBlocked = target.closest<HTMLElement>(".thumb-gate-blocked");
                if (gateBlocked) {
                  e.preventDefault();
                  revealGatedThumb(gateBlocked);
                  return;
                }
                // 本文に書かれた ID のクリック。ヘッダの ID セルと同じ扱いにする:
                // タッチ操作ではホバーが無いのでタップを ID ポップアップに割り当て、
                // マウスでは コピー / NGID / ハイライト のメニューを出す。マウスだと
                // このメニューはヘッダの ID セル以外から開けない (ポップアップの
                // 「メニュー」ボタンは touchMode のときだけ出る) ので、本文で見つけた
                // ID をその場で NG に入れられるようにこちらにも口を作る。
                //
                // どちらの枝でも stopPropagation が要る。本文は dangerouslySetInnerHTML
                // なので生成した span に直接ハンドラを付けられず、ペインへの委譲で拾う
                // しかない。シェル直下の onClick が「開いているものを全部閉じる」ので、
                // 止めないと出した直後に setIdMenu(null) / setIdPopup(null) で消える。
                const bodyIdClick = target.closest<HTMLElement>(".body-id-ref");
                if (bodyIdClick) {
                  const bodyIdValue = bodyIdClick.getAttribute("data-popup-id") || "";
                  if (bodyIdValue && isTouchMode() && idPopupEnabled) {
                    e.stopPropagation();
                    const rect = bodyIdClick.getBoundingClientRect();
                    setIdPopup({ right: fitIdPopupRight(rect), y: rect.bottom + 2, anchorTop: rect.top, id: bodyIdValue, z: allocatePopupZ() });
                    return;
                  }
                  // 本文は文字を選択してコピーする場所でもある。1 行をドラッグ選択して
                  // 終点が ID の上に落ちたときにメニューが出ると選択を取り上げてしまうので、
                  // 選択が空のときだけ出す。2 回目以降のクリックも外して、ダブルクリックの
                  // 動作 (返信 / ここまで読んだ) はレス行側に残す。
                  const sel = window.getSelection();
                  if (bodyIdValue && !isTouchMode() && e.detail <= 1 && (!sel || sel.isCollapsed)) {
                    e.stopPropagation();
                    if (idPopupCloseTimer.current) { clearTimeout(idPopupCloseTimer.current); idPopupCloseTimer.current = null; }
                    const p = clampMenuPosition(e.clientX, e.clientY, 160, 56);
                    setIdMenu({ x: p.x, y: p.y, id: bodyIdValue, z: allocatePopupZ() });
                    return;
                  }
                }
                const anchor = target.closest<HTMLElement>(".anchor-ref");
                if (!anchor) return;
                const ids = getAnchorIds(anchor);
                // タッチ操作ではホバーで出せないので、タップをポップアップに割り当てる。
                // ジャンプはポップアップヘッダのレス番号から行える。
                if (isTouchMode()) {
                  openAnchorPopupAt(anchor, ids.filter((id) => responseItems.some((r) => r.id === id)));
                  return;
                }
                const first = ids.find((id) => responseItems.some((r) => r.id === id));
                if (first) {
                  selectResponseAndScroll(first);
                  setAnchorPopup(null);
                  setStatus(`jumped to >>${first}`);
                }
              }}
              onMouseMove={(e) => {
                // タップ直後の合成 mousemove で開くと、指の下に出たプレビューへ
                // 同じタップの click が落ちて即座に閉じる。タッチでは click 側で開く。
                if (isTouchMode()) return;
                const target = e.target as HTMLElement;
                if (!e.ctrlKey && !hoverPreviewEnabled) return;
                const thumb = target.closest<HTMLImageElement>("img.response-thumb");
                if (thumb) {
                  const src = thumb.getAttribute("src");
                  if (!src) return;
                  showHoverPreview(src);
                  return;
                }
                const link = target.closest<HTMLAnchorElement>("a.body-link");
                const href = link?.getAttribute("href");
                if (href && /\.(jpg|jpeg|png|gif|webp)(\?|$)/i.test(href)) {
                  showHoverPreview(href);
                }
              }}
              onMouseOver={(e) => {
                if (isTouchMode()) return;
                const target = e.target as HTMLElement;
                // 本文に書かれた ID。ヘッダの ID セルと同じ ID ポップアップを出す。
                // ポップアップの中の ID は handlePopupChainOver 側が同じことをしている。
                const bodyId = target.closest<HTMLElement>(".body-id-ref");
                if (bodyId) {
                  if (!idPopupEnabled) return;
                  if (idPopupCloseTimer.current) { clearTimeout(idPopupCloseTimer.current); idPopupCloseTimer.current = null; }
                  const pid = bodyId.getAttribute("data-popup-id") || "";
                  if (pid) {
                    const rect = bodyId.getBoundingClientRect();
                    const right = fitIdPopupRight(rect);
                    setIdPopup({ right, y: rect.bottom + 2, anchorTop: rect.top, id: pid });
                  }
                  return;
                }
                const anchor = target.closest<HTMLElement>(".anchor-ref");
                if (!anchor) { return; }
                const ids = getAnchorIds(anchor).filter((id) => responseItems.some((r) => r.id === id));
                if (ids.length > 0) {
                  if (anchorPopupCloseTimer.current) {
                    clearTimeout(anchorPopupCloseTimer.current);
                    anchorPopupCloseTimer.current = null;
                  }
                  const rect = anchor.getBoundingClientRect();
                  const popupWidth = Math.min(620, window.innerWidth - 24);
                  const x = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8));
                  setAnchorPopup({ x, y: rect.bottom + 1, anchorTop: rect.top, responseIds: ids });
                }
              }}
              onMouseOut={(e) => {
                if (isTouchMode()) return;
                const target = e.target as HTMLElement;
                // Hide hover preview when mouse leaves thumb or image URL link (hover mode)
                const leftThumb = target.closest("img.response-thumb");
                const leftImageLink = (() => {
                  const link = target.closest<HTMLAnchorElement>("a.body-link");
                  const href = link?.getAttribute("href");
                  return href ? /\.(jpg|jpeg|png|gif|webp)(\?|$)/i.test(href) : false;
                })();
                if (hoverPreviewEnabled && (leftThumb || leftImageLink)) {
                  const next = e.relatedTarget as HTMLElement | null;
                  if (!next?.closest(".hover-preview")) {
                    if (hoverPreviewShowTimerRef.current) { clearTimeout(hoverPreviewShowTimerRef.current); hoverPreviewShowTimerRef.current = null; }
                    if (hoverPreviewHideTimerRef.current) clearTimeout(hoverPreviewHideTimerRef.current);
                    hoverPreviewHideTimerRef.current = setTimeout(() => {
                      hoverPreviewSrcRef.current = null;
                      hoverPreviewHideTimerRef.current = null;
                      if (hoverPreviewRef.current) hoverPreviewRef.current.style.display = "none";
                    }, 300);
                  }
                }
                // 本文 ID から離れたとき。ポップアップ本体へ入った場合は閉じない
                // (ポップアップの中のレスをクリックして飛べるようにする)。
                if (target.closest(".body-id-ref")) {
                  const toId = e.relatedTarget as HTMLElement | null;
                  if (toId?.closest(".id-popup")) return;
                  if (idPopupCloseTimer.current) clearTimeout(idPopupCloseTimer.current);
                  idPopupCloseTimer.current = setTimeout(() => setIdPopup(null), 80);
                  return;
                }
                if (!target.closest(".anchor-ref")) return;
                const next = e.relatedTarget as HTMLElement | null;
                if (next?.closest(".anchor-popup")) return;
                if (anchorPopupCloseTimer.current) clearTimeout(anchorPopupCloseTimer.current);
                anchorPopupCloseTimer.current = setTimeout(() => {
                  setAnchorPopup(null);
                  setNestedPopups([]);
                  anchorPopupCloseTimer.current = null;
                }, 80);
              }}
            >
              {responsesLoading && (
                <div className="response-loading">読み込み中...</div>
              )}
              {visibleResponseItems.map((r) => {
                const id = extractId(r.time);
                const count = id ? (idCountMap.get(id) ?? 0) : 0;
                // ID が強調エントリに一致したら id セル全体をハイライト色で着色
                const idHlColor = id ? hlIdEntries.find((e) => id.toLowerCase().includes(e.value.toLowerCase()))?.color : undefined;
                const isNew = newResponseStart !== null && r.id >= newResponseStart;
                const isFirstNew = firstNewVisibleId !== null && r.id === firstNewVisibleId;
                // 長文の折りたたみ。あぼーん・曖昧NGは本文自体を出さないので下の分岐で先に抜ける
                const longMetrics = longResponseMap.get(r.id);
                const longCollapsed = !!longMetrics && !expandedLongResponses.has(r.id);
                // あぼーん: レス番だけ残して名前・日時・ID・本文は出さない。
                // レス番が飛ばないので「>>N が抜けている」と悩まずに済む。
                // レス番クリックのメニュー (NG 追加や再表示) は通常レスと同じく使える。
                // 曖昧 NG。通常の NG / あぼーんとは別扱いで、畳んだ 1 行に置き換える。
                // ワンクリックで開けるので、消えたことに気付けないまま終わらない。
                const aiHidden = ngAiHiddenMap.get(r.id);
                if (aiHidden && !ngAiRevealed.has(r.id)) {
                  return (
                    <Fragment key={r.id}>
                      {isFirstNew && (
                        <div className="new-response-separator">
                          <span>ここから新着</span>
                        </div>
                      )}
                      <div
                        data-response-no={r.id}
                        className={`response-block ng-ai-hidden-block ${selectedResponse === r.id ? "selected" : ""}`}
                        onClick={() => setSelectedResponse(r.id)}
                      >
                        <span className="response-no" onClick={(e) => onResponseNoClick(e, r.id)}>{r.id}</span>
                        <span className="ng-ai-hidden-label" title={`${aiHidden.label} (P=${aiHidden.prob.toFixed(3)})`}>
                          曖昧NGで非表示
                        </span>
                        <span className="ng-ai-hidden-reason">{aiHidden.label}</span>
                        <button
                          className="ng-ai-hidden-toggle"
                          onClick={(e) => { e.stopPropagation(); toggleNgAiRevealed(r.id); }}
                          title="このレスを表示する"
                        >
                          表示
                        </button>
                      </div>
                      {r.id === readMarkerAfterId && (
                        <div className="read-marker-separator">
                          <span>ここまで読んだ</span>
                        </div>
                      )}
                    </Fragment>
                  );
                }
                if (isAboneMasked(r.id)) {
                  return (
                    <Fragment key={r.id}>
                      {isFirstNew && (
                        <div className="new-response-separator">
                          <span>ここから新着</span>
                        </div>
                      )}
                      <div
                        data-response-no={r.id}
                        className={`response-block abone-block ${selectedResponse === r.id ? "selected" : ""}`}
                        onClick={() => setSelectedResponse(r.id)}
                      >
                        <div className="response-header">
                          <span className="response-no" onClick={(e) => onResponseNoClick(e, r.id)}>
                            {r.id}
                          </span>
                          <span className="response-name">{ABONE_TEXT}</span>
                          {/* 誤爆の確認用。押したレスだけ中身を出し、もう一度押すと伏せる */}
                          <button
                            className="ng-ai-hidden-toggle abone-reveal-toggle"
                            onClick={(e) => { e.stopPropagation(); toggleAboneRevealed(r.id); }}
                            title={`このレスを表示する (${ngReasonMap.get(r.id) ?? "NG"})`}
                          >
                            表示
                          </button>
                          <span className="response-header-right">
                            {isNew && <span className="response-new-marker">New!</span>}
                            <span className="response-date">{ABONE_TEXT}</span>
                          </span>
                        </div>
                        {/* 「レス本文の末尾に空行を追加」は通常レスと同じく効かせる */}
                        <div className="response-body abone-body">{ABONE_TEXT}{responseBodyBottomPad ? <><br /><br /></> : null}</div>
                      </div>
                      {r.id === readMarkerAfterId && (
                        <div className="read-marker-separator">
                          <span>ここまで読んだ</span>
                        </div>
                      )}
                    </Fragment>
                  );
                }
                return (
                  <Fragment key={r.id}>
                  {isFirstNew && (
                    <div className="new-response-separator">
                      <span>ここから新着</span>
                    </div>
                  )}
                  <div
                    data-response-no={r.id}
                    className={`response-block ${selectedResponse === r.id ? "selected" : ""}${myPostNos.has(r.id) ? " my-post" : ""}${replyToMeNos.has(r.id) ? " reply-to-me" : ""}`}
                    onClick={() => setSelectedResponse(r.id)}
                    onDoubleClick={() => onResponseDoubleClick(r.id)}
                  >
                    <div className="response-header">
                      <span className="response-no" onClick={(e) => onResponseNoClick(e, r.id)}>
                        {r.id}
                      </span>
                      {myPostNos.has(r.id) && <span className="my-post-label">[自分]</span>}
                      {replyToMeNos.has(r.id) && <span className="reply-to-me-label">[自分宛]</span>}
                      {/* 曖昧 NG に引っかかったが手で開いたレス。押すと畳み直せる */}
                      {ngAiHiddenMap.has(r.id) && (
                        <button
                          className="ng-ai-revealed-label"
                          title={`曖昧NGの対象 (${ngAiHiddenMap.get(r.id)?.label} / P=${ngAiHiddenMap.get(r.id)?.prob.toFixed(3)}) — 押すと畳みます`}
                          onClick={(e) => { e.stopPropagation(); toggleNgAiRevealed(r.id); }}
                        >
                          曖昧NG / 隠す
                        </button>
                      )}
                      {/* あぼーんを手で開いたレス。隠した理由を出し、押すと伏せ直す */}
                      {aboneRevealed.has(r.id) && ngResultMap.get(r.id) === "abone" && (
                        <>
                          <button
                            className="ng-ai-revealed-label"
                            title="あぼーんの対象 — 押すと伏せます"
                            onClick={(e) => { e.stopPropagation(); toggleAboneRevealed(r.id); }}
                          >
                            あぼーん / 隠す
                          </button>
                          <span className="abone-reason">{ngReasonMap.get(r.id) ?? "NG"}</span>
                        </>
                      )}
                      <span
                        className="response-name"
                        dangerouslySetInnerHTML={renderHighlightedPlainTextWithEntries(r.nameWithoutWatchoi, responseSearchQuery, hlNameEntries)}
                      />
                      {r.watchoi && (
                        <span
                          className="response-watchoi"
                          onClick={(e) => {
                            e.stopPropagation();
                            const p = clampMenuPosition(e.clientX, e.clientY, 180, 80);
                            setWatchoiMenu({ x: p.x, y: p.y, watchoi: r.watchoi! });
                          }}
                        >
                          ({r.watchoi})
                        </span>
                      )}
                      {showResponseMail && r.mail !== "" && (
                        <span className="response-mail" title={`メール: ${r.mail}`}>
                          [{r.mail}]
                        </span>
                      )}
                      {displayBackRefMap.has(r.id) && (
                        <span
                          className={`back-ref-trigger${hotResponseRedEnabled && displayBackRefMap.get(r.id)!.length >= hotResponseThreshold ? " hot" : ""}`}
                          onClick={(e) => {
                            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                            if (!isTouchMode()) {
                              openReplyTree(r.id, rect);
                              return;
                            }
                            e.stopPropagation();
                            setBackRefPopup({ x: rect.left, y: rect.top - 4, anchorTop: rect.top, anchorBottom: rect.bottom, responseIds: displayBackRefMap.get(r.id)!, z: allocatePopupZ() });
                          }}
                          onMouseEnter={(e) => {
                            if (isTouchMode()) return;
                            if (anchorPopupCloseTimer.current) {
                              clearTimeout(anchorPopupCloseTimer.current);
                              anchorPopupCloseTimer.current = null;
                            }
                            const rect = (e.target as HTMLElement).getBoundingClientRect();
                            setBackRefPopup({ x: rect.left, y: rect.top - 4, anchorTop: rect.top, anchorBottom: rect.bottom, responseIds: displayBackRefMap.get(r.id)! });
                          }}
                          onMouseLeave={(ev) => {
                            if (isTouchMode()) return;
                            // ▼N から離れたら閉じる。これが無いと、ポップアップに入ってから出るか
                            // どこかをクリックするまでポップアップが残り続けていた。
                            const next = ev.relatedTarget as HTMLElement | null;
                            if (next?.closest?.(".anchor-popup")) return;
                            if (anchorPopupCloseTimer.current) clearTimeout(anchorPopupCloseTimer.current);
                            // ▼N とポップアップの間には数 px の隙間があるので、渡る間の猶予を取る
                            // (ポップアップ側の onMouseEnter がこのタイマーを解除する)。
                            anchorPopupCloseTimer.current = setTimeout(() => {
                              setBackRefPopup(null);
                              setNestedPopups([]);
                              anchorPopupCloseTimer.current = null;
                            }, 80);
                          }}
                        >
                          ▼{displayBackRefMap.get(r.id)!.length}
                        </span>
                      )}
                      <span className="response-header-right">
                        {isNew && <span className="response-new-marker">New!</span>}
                        <span
                          className="response-date"
                          dangerouslySetInnerHTML={renderHighlightedPlainText(formatResponseDate(r.time), responseSearchQuery)}
                        />
                        {id && (
                          <span
                            className={`response-id-cell${idHlColor ? ` highlight-word hl-c-${idHlColor}` : ""}`}
                            style={idHlColor || !idColorEnabled ? undefined : { color: getIdColor(id, darkMode) }}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (idPopupCloseTimer.current) { clearTimeout(idPopupCloseTimer.current); idPopupCloseTimer.current = null; }
                              // タッチ操作ではタップを ID ポップアップに割り当てる。
                              // ID メニュー (コピー / NGID / ハイライト) はポップアップのヘッダから開ける。
                              if (isTouchMode() && idPopupEnabled) {
                                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                                const right = fitIdPopupRight(rect);
                                setIdPopup({ right, y: rect.bottom + 2, anchorTop: rect.top, id, z: allocatePopupZ() });
                                return;
                              }
                              const p = clampMenuPosition(e.clientX, e.clientY, 160, 56);
                              setIdMenu({ x: p.x, y: p.y, id, z: allocatePopupZ() });
                            }}
                            onMouseEnter={(e) => {
                              if (isTouchMode()) return;
                              if (!idPopupEnabled) return;
                              if (idPopupCloseTimer.current) { clearTimeout(idPopupCloseTimer.current); idPopupCloseTimer.current = null; }
                              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                              const right = fitIdPopupRight(rect);
                              setIdPopup({ right, y: rect.bottom + 2, anchorTop: rect.top, id });
                            }}
                            onMouseLeave={() => {
                              if (isTouchMode()) return;
                              idPopupCloseTimer.current = setTimeout(() => setIdPopup(null), 80);
                            }}
                          >
                            ID:{id}({idSeqMap.get(r.id) ?? 1}/{count})
                          </span>
                        )}
                        {r.beNumber && (
                          <button
                            type="button"
                            className="response-be-link"
                            onClick={(e) => {
                              e.stopPropagation();
                              const p = clampMenuPosition(e.clientX, e.clientY, 220, 112);
                              setBeMenu({ x: p.x, y: p.y, beNumber: r.beNumber! });
                            }}
                          >
                            BE:{r.beNumber}
                          </button>
                        )}
                      </span>
                    </div>
                    <div className={`response-body${(aaOverrides.has(r.id) ? aaOverrides.get(r.id) : isAsciiArt(r.text)) ? " aa" : ""}${longCollapsed ? " collapsed" : ""}`} style={longCollapsed ? ({ "--collapse-lines": collapsePreviewLines } as CSSProperties) : undefined} dangerouslySetInnerHTML={{ __html: (() => {
                      const full = threadCategoryPanelOpen ? applyCategoryHighlights(renderResponseBodyHighlighted(r.text, responseSearchQuery, hlWordEntries, { hideImages: ngResultMap.get(r.id) === "hide-images", imageSizeLimitKb: imageSizeLimit, thumbAutoLoad: thumbAutoLoadEnabled, youtubeThumbs: youtubeThumbsEnabled, ogpCards: ogpCardsEnabled, tweetCards: tweetCardsEnabled, ogpAllow: ogpDomainFilters.allow, ogpBlock: ogpDomainFilters.block, knownIds: idCountMap, idColor: idColorEnabled, darkMode, imgurAlbums, imgurAlbumsRevealed }).__html, responseCategoryMap.get(r.id)) : renderResponseBodyHighlighted(r.text, responseSearchQuery, hlWordEntries, { hideImages: ngResultMap.get(r.id) === "hide-images", imageSizeLimitKb: imageSizeLimit, thumbAutoLoad: thumbAutoLoadEnabled, youtubeThumbs: youtubeThumbsEnabled, ogpCards: ogpCardsEnabled, tweetCards: tweetCardsEnabled, ogpAllow: ogpDomainFilters.allow, ogpBlock: ogpDomainFilters.block, knownIds: idCountMap, idColor: idColorEnabled, darkMode, imgurAlbums, imgurAlbumsRevealed }).__html;
                      // 折りたたみ中だけ表示文字数で切る。切り詰めは常にサニタイズ後の HTML に対して行う
                      const shown = longCollapsed && collapsePreviewChars > 0 ? truncateResponseHtml(full, collapsePreviewChars) : full;
                      return shown + (responseBodyBottomPad ? "<br><br>" : "");
                    })() }} />
                    {longMetrics && (
                      <button
                        type="button"
                        className="response-collapse-toggle"
                        onClick={(e) => { e.stopPropagation(); toggleLongResponse(r.id); }}
                      >
                        {longCollapsed ? `続きを読む (${longMetrics.lines}行 / ${longMetrics.chars}文字)` : "折りたたむ"}
                      </button>
                    )}
                    {responseTranslations[r.id] && (() => {
                      const tr = responseTranslations[r.id];
                      const langLabel = translationLangLabel(tr.lang);
                      return (
                        <div className="response-translation">
                          <div className="response-translation-header">
                            <span className="response-translation-label">翻訳 ({langLabel}){tr.loading ? " — 翻訳中..." : ""}</span>
                            <button className="response-translation-close" onClick={() => closeResponseTranslation(r.id)} title="翻訳を閉じる"><X size={11} /></button>
                          </div>
                          <div className="response-translation-body">
                            {tr.error ? <span className="response-translation-error">エラー: {tr.error}</span> : tr.text || (tr.loading ? "..." : "(空)")}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                  {r.id === readMarkerAfterId && (
                    <div className="read-marker-separator">
                      <span>ここまで読んだ</span>
                    </div>
                  )}
                  </Fragment>
                );
              })}
              {(fetchedResponses.length >= 950 || nextThreadSearching || nextThreadSearched) && !responsesLoading && (
                <div className="next-thread-banner">
                  <div className="next-thread-banner-header">
                    <span className="next-thread-banner-title">
                      {fetchedResponses.length >= 1000
                        ? "このスレは埋まりました"
                        : fetchedResponses.length >= 950
                          ? "このスレはまもなく埋まります"
                          : "次スレ検索結果"}
                    </span>
                    <button
                      type="button"
                      className="next-thread-search-btn"
                      disabled={nextThreadSearching}
                      onClick={() => void searchNextThread()}
                    >
                      {nextThreadSearching ? "検索中..." : (nextThreadSearched ? "再検索" : "次スレを検索")}
                    </button>
                  </div>
                  {nextThreadSearched && !nextThreadSearching && nextThreadCandidates.length === 0 && (
                    <div className="next-thread-empty">次スレ候補が見つかりませんでした</div>
                  )}
                  {nextThreadCandidates.length > 0 && (
                    <div className="next-thread-list">
                      {nextThreadCandidates.map((c) => (
                        <div
                          key={c.threadKey}
                          className="next-thread-item"
                          title={c.threadUrl}
                          onClick={() => openThreadInTab(c.threadUrl, c.title)}
                        >
                          <span className="next-thread-item-title">{c.title}</span>
                          <span className="next-thread-item-meta">[{c.responseCount}]</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            {imageGalleryOpen && (
              <div className="image-gallery-pane">
                <div className="image-gallery-header">
                  <span>画像一覧 ({galleryImages.length})</span>
                  <button className="title-action-btn" onClick={() => setImageGalleryOpen(false)} title="閉じる"><X size={12} /></button>
                </div>
                <div className="image-gallery-scroll">
                  {galleryImages.length === 0 && (
                    <div className="image-gallery-empty">画像なし</div>
                  )}
                  {galleryImages.map((img, i) => {
                    // 制限が有効な間はサイズが分かるまで出さない。分かってから超過判定する
                    const imgSize = imageSizeMap[img.url];
                    // 自動読み込みを切っている間は、サイズも見ずにプレースホルダのままにする
                    const manualGated = !thumbAutoLoadEnabled && !revealedGalleryImages.has(img.url);
                    const gated = !manualGated && imageSizeLimit > 0 && !revealedGalleryImages.has(img.url);
                    const sizeChecking = gated && imgSize === undefined;
                    const sizeBlocked = gated && typeof imgSize === "number" && imgSize > imageSizeLimit * 1024;
                    return (
                    <div key={`${img.responseNo}-${i}`} className="image-gallery-item">
                      <div
                        className="image-gallery-thumb-wrap"
                        onMouseMove={(e) => {
                          if (isTouchMode()) return;
                          if (manualGated || sizeChecking || sizeBlocked) return;
                          if (!e.ctrlKey && !hoverPreviewEnabled) return;
                          showHoverPreview(img.url);
                        }}
                        onMouseOut={(e) => {
                          if (isTouchMode()) return;
                          const next = (e as React.MouseEvent).relatedTarget as HTMLElement | null;
                          if (next?.closest(".hover-preview")) return;
                          if (hoverPreviewShowTimerRef.current) { clearTimeout(hoverPreviewShowTimerRef.current); hoverPreviewShowTimerRef.current = null; }
                          if (hoverPreviewHideTimerRef.current) clearTimeout(hoverPreviewHideTimerRef.current);
                          hoverPreviewHideTimerRef.current = setTimeout(() => {
                            hoverPreviewSrcRef.current = null;
                            hoverPreviewHideTimerRef.current = null;
                            if (hoverPreviewRef.current) hoverPreviewRef.current.style.display = "none";
                          }, 300);
                        }}
                        onClick={() => {
                          if (manualGated) {
                            setRevealedGalleryImages((prev) => new Set(prev).add(img.url));
                            return;
                          }
                          if (sizeChecking) return;
                          if (sizeBlocked) {
                            setRevealedGalleryImages((prev) => new Set(prev).add(img.url));
                            return;
                          }
                          if (isTouchMode() && hoverPreviewEnabled) {
                            showHoverPreview(img.url);
                            return;
                          }
                          if (isTauriRuntime()) {
                            void invoke("open_external_url", { url: img.url }).catch(() => window.open(img.url, "_blank"));
                          } else {
                            window.open(img.url, "_blank");
                          }
                        }}
                      >
                        {manualGated ? (
                          <span className="thumb-gate-blocked thumb-gate-manual">クリックで表示</span>
                        ) : sizeChecking ? (
                          <span className="thumb-gate-loading">画像を確認中…</span>
                        ) : sizeBlocked ? (
                          <span className="thumb-gate-blocked">サイズ制限 ({formatImageByteSize(imgSize as number)}) により非表示 — クリックで表示</span>
                        ) : (
                          <img className="image-gallery-thumb" src={img.url} loading="lazy" alt="" />
                        )}
                      </div>
                      <span
                        className="image-gallery-resno"
                        onClick={() => {
                          selectResponseAndScroll(img.responseNo);
                          setStatus(`>>${img.responseNo}`);
                        }}
                        onMouseEnter={(e) => {
                          if (isTouchMode()) return;
                          if (anchorPopupCloseTimer.current) { clearTimeout(anchorPopupCloseTimer.current); anchorPopupCloseTimer.current = null; }
                          const rect = e.currentTarget.getBoundingClientRect();
                          const popupWidth = Math.min(620, window.innerWidth - 24);
                          const x = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8));
                          setAnchorPopup({ x, y: rect.bottom + 1, anchorTop: rect.top, responseIds: [img.responseNo] });
                        }}
                        onMouseLeave={(e) => {
                          if (isTouchMode()) return;
                          const next = e.relatedTarget as HTMLElement | null;
                          if (next?.closest(".anchor-popup")) return;
                          if (anchorPopupCloseTimer.current) clearTimeout(anchorPopupCloseTimer.current);
                          anchorPopupCloseTimer.current = setTimeout(() => { setAnchorPopup(null); setNestedPopups([]); anchorPopupCloseTimer.current = null; }, 80);
                        }}
                      >
                        &gt;&gt;{img.responseNo}
                      </span>
                    </div>
                    );
                  })}
                </div>
              </div>
            )}
            {aiSubpaneOpen && aiStatus?.activeModelId && (
              <div className="ai-subpane">
                <div className="ai-subpane-header">
                  <div className="ai-subpane-tabs">
                    <button
                      className={`ai-subpane-tab ${aiSubpaneTab === "summary" ? "active" : ""}`}
                      onClick={() => { if (aiSubpaneTab !== "summary" && aiInferenceBusy) aiCancelInference(); setAiSubpaneTab("summary"); }}
                    >
                      要約
                    </button>
                    <button
                      className={`ai-subpane-tab ${aiSubpaneTab === "chat" ? "active" : ""}`}
                      onClick={() => { if (aiSubpaneTab !== "chat" && aiInferenceBusy) aiCancelInference(); setAiSubpaneTab("chat"); }}
                    >
                      チャット
                    </button>
                    <button
                      className={`ai-subpane-tab ${aiSubpaneTab === "status" ? "active" : ""}`}
                      onClick={() => {
                        if (aiSubpaneTab !== "status" && aiInferenceBusy) aiCancelInference();
                        setAiSubpaneTab("status");
                        void refreshAiCacheState();
                        void refreshAiBackendDevices();
                      }}
                    >
                      ステータス
                    </button>
                  </div>
                  <button className="title-action-btn" onClick={() => { if (aiInferenceBusy) aiCancelInference(); setAiSubpaneOpen(false); }} title="閉じる"><X size={12} /></button>
                </div>
                {aiSubpaneTab === "summary" ? (
                  /* SUMMARY TAB */
                  <div className="ai-subpane-body">
                    <div className="ai-subpane-toolbar">
                      <button
                        onClick={aiStartSummary}
                        disabled={aiInferenceBusy || responseItems.length === 0}
                      >
                        {aiInferenceBusy && aiTokenTargetRef.current === "summary" ? aiPhaseLabel(aiInferencePhase) : "要約する"}
                      </button>
                      {aiInferenceBusy && aiTokenTargetRef.current === "summary" && (
                        <button onClick={aiCancelInference} title={aiCancelHint(aiInferencePhase)}>停止</button>
                      )}
                      {!aiInferenceBusy && aiCanContinue === "summary" && (
                        <button onClick={aiContinueGenerate}>続きを生成</button>
                      )}
                      {aiSummary && !aiInferenceBusy && (
                        <button onClick={() => { setAiSummary(""); setAiCanContinue(null); }}>クリア</button>
                      )}
                    </div>
                    {aiInferenceBusy && aiTokenTargetRef.current === "summary" && aiTokenProgress && (
                      <div className="ai-progress">
                        <div className="ai-progress-bar" style={{ width: `${Math.min(100, (aiTokenProgress.received / aiTokenProgress.max) * 100)}%` }} />
                        <span className="ai-progress-label">
                          {aiTokenProgress.received} / {aiTokenProgress.max} トークン ({Math.round((aiTokenProgress.received / aiTokenProgress.max) * 100)}%)
                        </span>
                      </div>
                    )}
                    <div
                      className="ai-summary-content ai-markdown"
                      onMouseOver={(e) => {
                        if (isTouchMode()) return;
                        const target = e.target as HTMLElement;
                        const anchor = target.closest<HTMLElement>(".anchor-ref");
                        if (!anchor) return;
                        const ids = getAnchorIds(anchor).filter((id) => responseItems.some((r) => r.id === id));
                        if (ids.length > 0) {
                          if (anchorPopupCloseTimer.current) {
                            clearTimeout(anchorPopupCloseTimer.current);
                            anchorPopupCloseTimer.current = null;
                          }
                          const rect = anchor.getBoundingClientRect();
                          const popupWidth = Math.min(620, window.innerWidth - 24);
                          const x = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8));
                          setAnchorPopup({ x, y: rect.bottom + 1, anchorTop: rect.top, responseIds: ids });
                        }
                      }}
                      onMouseOut={(e) => {
                        if (isTouchMode()) return;
                        const target = e.target as HTMLElement;
                        if (!target.closest(".anchor-ref")) return;
                        const next = e.relatedTarget as HTMLElement | null;
                        if (next?.closest(".anchor-popup")) return;
                        if (anchorPopupCloseTimer.current) clearTimeout(anchorPopupCloseTimer.current);
                        anchorPopupCloseTimer.current = setTimeout(() => {
                          setAnchorPopup(null);
                          setNestedPopups([]);
                          anchorPopupCloseTimer.current = null;
                        }, 80);
                      }}
                      onClick={(e) => {
                        const target = e.target as HTMLElement;
                        const anchor = target.closest<HTMLElement>(".anchor-ref");
                        if (!anchor) return;
                        const ids = getAnchorIds(anchor);
                        if (isTouchMode()) {
                          openAnchorPopupAt(anchor, ids.filter((id) => responseItems.some((r) => r.id === id)));
                          return;
                        }
                        const first = ids.find((id) => responseItems.some((r) => r.id === id));
                        if (first) {
                          selectResponseAndScroll(first);
                          setAnchorPopup(null);
                          setStatus(`jumped to >>${first}`);
                        }
                      }}
                    >
                      {aiSummary ? (
                        <ReactMarkdown remarkPlugins={[remarkBreaks]} components={aiMdComponents}>{escapeMdAnchors(aiSummary)}</ReactMarkdown>
                      ) : (
                        <div className="ai-placeholder">
                          「要約する」ボタンを押すと、現在のスレを要約します。
                        </div>
                      )}
                    </div>
                  </div>
                ) : aiSubpaneTab === "chat" ? (
                  /* CHAT TAB */
                  <div className="ai-subpane-body">
                    {aiChatMessages.length > 0 && !aiInferenceBusy && (
                      <div className="ai-subpane-toolbar">
                        <button onClick={() => { setAiChatMessages([]); setAiCanContinue(null); aiLastPromptRef.current = ""; }}>
                          履歴クリア
                        </button>
                      </div>
                    )}
                    <div className="ai-chat-history">
                      {aiChatMessages.length === 0 && (
                        <div className="ai-chat-examples">
                          <div className="ai-chat-examples-title">例 (クリックで挿入)</div>
                          {[
                            "論点をまとめて",
                            "盛り上がってるレスは?",
                            ">>50 の意図は?",
                            ">>50 に対する肯定的なレスを考えて",
                          ].map((ex) => (
                            <button
                              key={ex}
                              type="button"
                              className="ai-chat-example-btn"
                              onClick={() => {
                                setAiChatInput(ex);
                                requestAnimationFrame(() => aiChatInputRef.current?.focus());
                              }}
                            >
                              {ex}
                            </button>
                          ))}
                        </div>
                      )}
                      {aiChatMessages.map((m, i) => (
                        <div key={i} className={`ai-chat-msg ai-chat-msg-${m.role}`}>
                          <div className="ai-chat-msg-role">{m.role === "user" ? "あなた" : "AI"}</div>
                          <div className={`ai-chat-msg-content ${m.role === "assistant" ? "ai-markdown" : ""}`}>
                            {m.role === "assistant" && m.content
                              ? <ReactMarkdown remarkPlugins={[remarkBreaks]}>{escapeMdAnchors(m.content)}</ReactMarkdown>
                              : m.content || (m.role === "assistant" && aiInferenceBusy ? "..." : "")}
                          </div>
                        </div>
                      ))}
                    </div>
                    {aiInferenceBusy && aiTokenTargetRef.current === "chat" && aiTokenProgress && (
                      <div className="ai-progress">
                        <div className="ai-progress-bar" style={{ width: `${Math.min(100, (aiTokenProgress.received / aiTokenProgress.max) * 100)}%` }} />
                        <span className="ai-progress-label">
                          {aiTokenProgress.received} / {aiTokenProgress.max} トークン ({Math.round((aiTokenProgress.received / aiTokenProgress.max) * 100)}%)
                        </span>
                      </div>
                    )}
                    {!aiInferenceBusy && aiCanContinue === "chat" && (
                      <div className="ai-subpane-toolbar">
                        <button onClick={aiContinueGenerate}>続きを生成</button>
                      </div>
                    )}
                    <div className="ai-chat-input-row">
                      <textarea
                        ref={aiChatInputRef}
                        className="ai-chat-input"
                        value={aiChatInput}
                        onChange={(e) => setAiChatInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (aiInferenceBusy) return;
                          const submitMatch =
                            e.key === "Enter" &&
                            ((composeSubmitKey === "shift" && e.shiftKey) ||
                              (composeSubmitKey === "ctrl" && (e.ctrlKey || e.metaKey)));
                          if (submitMatch) {
                            e.preventDefault();
                            aiSendChat();
                          }
                        }}
                        placeholder={`メッセージ (${composeSubmitKey === "shift" ? "Shift" : "Ctrl"}+Enter で送信)`}
                        rows={2}
                        disabled={aiInferenceBusy}
                      />
                      {aiInferenceBusy && aiTokenTargetRef.current === "chat" ? (
                        <button onClick={aiCancelInference} title={aiCancelHint(aiInferencePhase)}>
                          {aiInferencePhase && aiInferencePhase !== "generating" ? `停止 (${aiPhaseLabel(aiInferencePhase).replace("...", "")})` : "停止"}
                        </button>
                      ) : (
                        <button
                          onClick={aiSendChat}
                          disabled={aiInferenceBusy || !aiChatInput.trim()}
                        >
                          送信
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  /* STATUS TAB */
                  <div className="ai-subpane-body ai-status-body">
                    <div className="ai-status-section">
                      <div className="ai-status-row">
                        <span className="ai-status-label">アクティブモデル</span>
                        <span className="ai-status-value">
                          {aiStatus?.activeModelId ?? <em>(未有効)</em>}
                        </span>
                      </div>
                      <div className="ai-status-row">
                        <span className="ai-status-label">ロード状態</span>
                        <span className="ai-status-value">
                          {aiCacheState?.loaded
                            ? <>
                                <strong style={{ color: "var(--accent, #4caf50)" }}>ロード済</strong>
                                {aiCacheState.modelId && (
                                  <span style={{ opacity: 0.7, marginLeft: 6 }}>
                                    ({aiCacheState.modelId})
                                  </span>
                                )}
                              </>
                            : <span style={{ opacity: 0.7 }}>未ロード</span>}
                        </span>
                      </div>
                      <div className="ai-status-row">
                        <span className="ai-status-label">推論バックエンド (設定)</span>
                        <span className="ai-status-value">
                          {aiInferenceBackend === "auto" ? "自動" : aiInferenceBackend === "gpu" ? "GPU" : "CPU"}
                          {aiStatus?.compiledBackend && <> <span style={{ opacity: 0.6 }}>(コンパイル時: {aiStatus.compiledBackend})</span></>}
                        </span>
                      </div>
                    </div>
                    <div className="ai-subpane-toolbar">
                      {aiCacheState?.loaded ? (
                        <button onClick={() => void aiUnloadCachedModel()} disabled={aiInferenceBusy || aiPreloadBusy}>
                          モデルを解放
                        </button>
                      ) : (
                        <button
                          onClick={() => void aiPreloadActiveModel()}
                          disabled={!aiStatus?.activeModelId || aiPreloadBusy || aiInferenceBusy}
                          title={!aiStatus?.activeModelId ? "アクティブなモデルがありません" : undefined}
                        >
                          {aiPreloadBusy ? "ロード中..." : "モデルをロード"}
                        </button>
                      )}
                      <button onClick={() => { void refreshAiCacheState(); void refreshAiBackendDevices(); }} disabled={aiPreloadBusy}>
                        更新
                      </button>
                    </div>
                    <div className="ai-status-section">
                      <div className="ai-status-section-title">検出デバイス</div>
                      {aiBackendDevices === null && <div className="ai-placeholder">読み込み中...</div>}
                      {aiBackendDevices && aiBackendDevices.length === 0 && <div className="ai-placeholder">デバイスが検出されませんでした</div>}
                      {aiBackendDevices?.map((d) => (
                        <div key={d.index} className="ai-status-device">
                          <div className="ai-status-device-head">
                            <span className={`ai-status-device-kind ai-status-device-kind-${d.deviceType.toLowerCase()}`}>
                              {d.deviceType === "Cpu" ? "CPU" : d.deviceType === "Gpu" ? "GPU" : d.deviceType === "IntegratedGpu" ? "iGPU" : d.deviceType === "Accelerator" ? "ACCEL" : d.deviceType}
                            </span>
                            <span className="ai-status-device-name">{d.description || d.name || "(unknown)"}</span>
                            <span className="ai-status-device-backend">{d.backend}</span>
                          </div>
                          {d.memoryTotal > 0 && (
                            <div className="ai-status-device-mem">
                              <div className="ai-status-device-mem-bar">
                                <div
                                  className="ai-status-device-mem-fill"
                                  style={{ width: `${Math.min(100, ((d.memoryTotal - d.memoryFree) / d.memoryTotal) * 100)}%` }}
                                />
                              </div>
                              <span className="ai-status-device-mem-label">
                                使用 {formatAiBytes(d.memoryTotal - d.memoryFree)} / {formatAiBytes(d.memoryTotal)}
                                {" "}(空き {formatAiBytes(d.memoryFree)})
                              </span>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
            </div>
            {(responseNavBarVisible || responseNavBarForced) && (
            <div className="response-nav-bar">
              <span className="nav-info">
                着:{visibleResponseItems.length}{ngFilteredCount > 0 ? `(NG${ngFilteredCount})` : ""}
                {" "}サイズ:{Math.round(visibleResponseItems.reduce((s, r) => s + r.text.length, 0) / 1024)}KB
                {" "}受信日時:{lastFetchTime ?? "-"}
              </span>
              <div className="search-with-history" style={{ flex: 1 }}>
                <input
                  ref={responseSearchRef}
                  className="thread-search"
                  value={responseSearchQuery}
                  onChange={(e) => setResponseSearchQueryTracked(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Enter") {
                      addSearchHistory("response", responseSearchQuery);
                      setSearchHistoryDropdown(null);
                      if (responseSearchMode === "jump" && responseSearchQuery) {
                        e.preventDefault();
                        jumpToResponseSearchMatch(e.shiftKey ? -1 : 1);
                      }
                    }
                    if (e.key === "Escape") setSearchHistoryDropdown(null);
                  }}
                  placeholder={responseSearchMode === "jump" ? "レス検索 (Enter:次 / Shift+Enter:前)" : "レス検索 (Enter:保存 / 右クリック:削除)"}
                />
                <button
                  className="search-history-btn"
                  onClick={(e) => { e.stopPropagation(); setSearchHistoryDropdown((prev) => prev?.type === "response" ? null : { type: "response" }); }}
                  title="検索履歴"
                ><ChevronDown size={10} /></button>
                {searchHistoryDropdown?.type === "response" && responseSearchHistory.length > 0 && (
                  <div className="search-history-dropdown dropdown-up" onMouseDown={(e) => e.preventDefault()}>
                    {responseSearchHistory
                      .filter((w) => !responseSearchQuery.trim() || w.toLowerCase().includes(responseSearchQuery.trim().toLowerCase()))
                      .map((w) => (
                        <div
                          key={w}
                          className="search-history-item"
                          onClick={() => { setResponseSearchQueryTracked(w); setSearchHistoryDropdown(null); }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const p = clampMenuPosition(e.clientX, e.clientY, 120, 30);
                            setSearchHistoryMenu({ x: p.x, y: p.y, type: "response", word: w });
                          }}
                        >{w}</div>
                      ))}
                  </div>
                )}
              </div>
              {responseSearchQuery && responseSearchMode === "jump" && (
                <span className="response-search-jump">
                  <span className="response-search-jump-count">
                    {responseSearchJumpNos.length === 0
                      ? "0件"
                      : `${responseSearchJumpNo != null && responseSearchJumpNos.includes(responseSearchJumpNo) ? responseSearchJumpNos.indexOf(responseSearchJumpNo) + 1 : "-"}/${responseSearchJumpNos.length}`}
                  </span>
                  <button className="title-action-btn response-search-prev" onClick={() => jumpToResponseSearchMatch(-1)} title="前の一致 (Shift+Enter)"><ChevronUp size={14} /></button>
                  <button className="title-action-btn response-search-next" onClick={() => jumpToResponseSearchMatch(1)} title="次の一致 (Enter)"><ChevronDown size={14} /></button>
                </span>
              )}
              {responseSearchQuery && <button className="title-action-btn" onClick={() => { if (responseNavBarForced) { setResponseNavBarForced(false); setResponseSearchQueryTracked(""); } else { setResponseSearchQuery(""); } }} title="検索クリア"><X size={14} /></button>}
              <button
                className={`response-search-mode-btn${responseSearchMode === "jump" ? " active" : ""}`}
                onClick={() => changeResponseSearchMode(responseSearchMode === "jump" ? "filter" : "jump")}
                title={responseSearchMode === "jump" ? "ジャンプ: 全レスを出したまま一致へ移動 (クリックで絞り込みに切替)" : "絞り込み: 一致したレスだけ表示 (クリックでジャンプに切替)"}
              >{responseSearchMode === "jump" ? "ジャンプ" : "絞り込み"}</button>
              <span className="link-filter-buttons">
                <button className={`link-filter-btn ${responseLinkFilter === "image" ? "active" : ""}`} onClick={() => toggleResponseLinkFilter("image")} title="画像リンク"><Image size={13} /></button>
                <button className={`link-filter-btn ${responseLinkFilter === "video" ? "active" : ""}`} onClick={() => toggleResponseLinkFilter("video")} title="動画リンク"><Film size={13} /></button>
                <button className={`link-filter-btn ${responseLinkFilter === "link" ? "active" : ""}`} onClick={() => toggleResponseLinkFilter("link")} title="外部リンク"><ExternalLink size={13} /></button>
                <button className={`link-filter-btn ${responseLinkFilter === "mine" ? "active" : ""}`} onClick={() => toggleResponseLinkFilter("mine")} title="自分のレスのみ"><User size={13} /></button>
                <button className={`link-filter-btn ${responseLinkFilter === "hot" ? "active" : ""}`} onClick={() => toggleResponseLinkFilter("hot")} title={`人気レス (被参照 ${hotResponseThreshold} 件以上)`}><Flame size={13} /></button>
              </span>
              <span className="nav-buttons">
                {/* 曖昧 NG。自動判定が切れていても、ここから手で走らせられる。
                    判定中は進捗が出て中止できる (操作は止まらない) */}
                {ngAiReady && ngAiRules.some((r) => !r.disabled) && (
                  ngAiJudging ? (
                    <>
                      <span className="nav-ng-ai-progress">
                        曖昧NG {ngAiJudging.done}/{ngAiJudging.total}
                        {ngAiJudging.count && ngAiJudging.count > 1 ? ` (${ngAiJudging.index}/${ngAiJudging.count})` : ""}
                      </span>
                      <button onClick={cancelNgAiJudge} title="判定を中止する">中止</button>
                    </>
                  ) : (
                    <button
                      className={ngAiHiddenCount > 0 ? "nav-ng-ai-btn active" : "nav-ng-ai-btn"}
                      onClick={() => { ngAiCancelRef.current = false; void judgeThreadWithAllNgAiRules(); }}
                      title="有効なAIルールでこのスレを判定する"
                    >
                      曖昧NG{ngAiHiddenCount > 0 ? ` (${ngAiHiddenCount})` : ""}
                    </button>
                  )
                )}
                <button onClick={() => { if (visibleResponseItems.length > 0) scrollResponsesToTop(visibleResponseItems[0].id); }}>Top</button>
                {newResponseStart !== null && (
                  <button
                    className="nav-new-btn"
                    onClick={() => {
                      const first = visibleResponseItems.find((r) => r.id >= newResponseStart);
                      if (first) selectResponseAndScroll(first.id);
                    }}
                  >
                    New
                  </button>
                )}
                {currentReadMarker !== null && (
                  <button
                    className="nav-marker-btn"
                    title="「ここまで読んだ」の続きへ"
                    onClick={() => {
                      const next = visibleResponseItems.find((r) => r.id > currentReadMarker);
                      if (next) selectResponseAndScroll(next.id);
                      else selectResponseAndScroll(currentReadMarker);
                    }}
                  >
                    続き
                  </button>
                )}
                <button onClick={() => { if (visibleResponseItems.length > 0) { setSelectedResponse(visibleResponseItems[visibleResponseItems.length - 1].id); scrollResponsesToBottom(); } }}>End</button>
                <input
                  className="nav-jump-input"
                  placeholder=">>"
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    const val = (e.target as HTMLInputElement).value.replace(/^>>?/, "").trim();
                    const no = Number(val);
                    if (no > 0 && visibleResponseItems.some((r) => r.id === no)) {
                      selectResponseAndScroll(no);
                      (e.target as HTMLInputElement).value = "";
                      setStatus(`>>${no}`);
                    }
                  }}
                />
              </span>
            </div>
            )}
          </div>
          {composeDocked && composePanel && (
            <>
              <div
                className="row-splitter compose-dock-splitter"
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize compose pane"
                onPointerDown={beginComposeDockResize}
                onClick={(e) => e.stopPropagation()}
              />
              {composePanel}
            </>
          )}
        </section>
        </div>
      </main>
      {statusBarVisible && (
      <footer className="status-bar">
        {statusBoardLabel && (
          <>
            <span className="status-board" title={selectedBoardUrl || statusBoardLabel}>{statusBoardLabel}</span>
            <span className="status-sep">|</span>
          </>
        )}
        <span className="status-main">{status}</span>
        <span className="status-sep">|</span>
        <span>TS～{visibleThreadItems.length}</span>
        <span className="status-sep">|</span>
        <span>US～{unreadThreadCount}</span>
        <span className="status-sep">|</span>
        <span>API:ON</span>
        <span className="status-sep">|</span>
        <span
          className="status-clickable"
          onClick={(e) => { e.stopPropagation(); roninLoggedIn ? doLogout("ronin") : void doLogin("uplift"); }}
          title="クリックでログイン/ログアウト切替"
        >Ronin:{roninState}</span>
        <span className="status-sep">|</span>
        <span
          className="status-clickable"
          onClick={(e) => { e.stopPropagation(); beLoggedIn ? doLogout("be") : void doLogin("be"); }}
          title="クリックでログイン/ログアウト切替"
        >BE:{beState}</span>
        <span className="status-sep">|</span>
        <span>OK</span>
        <span className="status-sep">|</span>
        <span>Runtime:{runtimeState}</span>
      </footer>
      )}
      {emojiPickerTarget && (
        <section
          className="emoji-picker-window"
          role="dialog"
          aria-label="絵文字ピッカー"
          style={emojiPickerPos ? { left: emojiPickerPos.x, top: emojiPickerPos.y, right: "auto", bottom: "auto" } : {}}
        >
          <header
            className="emoji-picker-window-header"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              if ((e.target as HTMLElement).tagName === "BUTTON") return;
              e.preventDefault();
              const rect = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
              emojiPickerDragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                startPosX: rect.left,
                startPosY: rect.top,
              };
              if (!emojiPickerPos) setEmojiPickerPos({ x: rect.left, y: rect.top });
              document.body.style.userSelect = "none";
              document.body.style.cursor = "move";
            }}
          >
            <Smile size={12} />
            <strong>絵文字</strong>
            <span className="emoji-picker-window-target">→ 書き込み</span>
            <button
              className="emoji-picker-window-close"
              onClick={() => setEmojiPickerTarget(null)}
              title="閉じる"
            ><X size={12} /></button>
          </header>
          <EmojiPicker
            onEmojiClick={(data: EmojiClickData) => {
              if (emojiPickerTarget === "compose") {
                insertEmojiAtCursor(composeBodyRef, composeBody, setComposeBody, data.emoji);
              }
            }}
            theme={darkMode ? EmojiPickerTheme.DARK : EmojiPickerTheme.LIGHT}
            emojiStyle={EmojiPickerStyle.NATIVE}
            width="100%"
            height={340}
            autoFocusSearch={false}
            previewConfig={{ showPreview: false }}
            categoryIcons={EMOJI_CATEGORY_ICONS}
            emojiData={EMOJI_JA_DATA}
            searchPlaceHolder="検索"
            searchClearButtonLabel="クリア"
            lazyLoadEmojis
          />
        </section>
      )}
      {!composeDocked && composePanel}
      {threadCategoryPanelOpen && (
        <section
          className="ng-panel thread-cat-panel"
          role="dialog"
          aria-label="レス分類"
          style={panelPosStyle("threadCategory")}
        >
          <header className="ng-panel-header ng-panel-drag-header" onPointerDown={startPanelDrag("threadCategory")}>
            <strong>レス分類</strong>
            <span className="ng-panel-count">{threadCategories.length}語</span>
            {threadCategoryFilter && (
              <button onClick={() => setThreadCategoryFilter(null)} title="絞込解除">絞込解除: {threadCategoryFilter}</button>
            )}
            <button onClick={() => setThreadCategoryPanelOpen(false)}>閉じる</button>
          </header>
          <div className="ng-panel-add">
            <input
              value={categoryAddKeyword}
              onChange={(e) => setCategoryAddKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const kw = categoryAddKeyword.trim();
                  if (!kw) return;
                  if (threadCategories.some((c) => c.keyword === kw)) {
                    setStatus(`キーワード「${kw}」は既に登録済みです`);
                    return;
                  }
                  setThreadCategories((prev) => [...prev, { keyword: kw, color: categoryAddColor, enabled: true }]);
                  setCategoryAddKeyword("");
                }
              }}
              placeholder="キーワード (/正規表現/も可)"
            />
            <select value={categoryAddColor} onChange={(e) => setCategoryAddColor(e.target.value)} className={`hl-color-select hl-c-${categoryAddColor}`} title="タグの色">
              {HIGHLIGHT_COLORS.map((c) => (
                <option key={c.key} value={c.key}>{c.label}</option>
              ))}
            </select>
            <button onClick={() => {
              const kw = categoryAddKeyword.trim();
              if (!kw) {
                setStatus("キーワードを入力してください");
                return;
              }
              if (threadCategories.some((c) => c.keyword === kw)) {
                setStatus(`キーワード「${kw}」は既に登録済みです`);
                return;
              }
              setThreadCategories((prev) => [...prev, { keyword: kw, color: categoryAddColor, enabled: true }]);
              setCategoryAddKeyword("");
            }}>追加</button>
          </div>
          <div className="ng-panel-lists">
            {threadCategories.length === 0 ? (
              <span className="ng-empty">(なし) — キーワードを入力して追加してください</span>
            ) : (
              <ul className="ng-list thread-cat-list">
                {threadCategories.map((cat) => (
                  <li key={cat.keyword} className={`thread-cat-item ${cat.enabled ? "" : "ng-disabled"}`}>
                    <div className="thread-cat-row">
                      <button
                        className={`ng-toggle ${cat.enabled ? "ng-toggle-on" : "ng-toggle-off"}`}
                        onClick={() => setThreadCategories((prev) => prev.map((c) => c.keyword === cat.keyword ? { ...c, enabled: !c.enabled } : c))}
                      >{cat.enabled ? "ON" : "OFF"}</button>
                      <span className={`thread-cat-tag hl-c-${cat.color}`}>{cat.keyword}</span>
                      <select
                        value={cat.color}
                        onChange={(e) => setThreadCategories((prev) => prev.map((c) => c.keyword === cat.keyword ? { ...c, color: sanitizeThreadCategoryColor(e.target.value) } : c))}
                        className={`hl-color-select hl-c-${cat.color}`}
                        title="タグの色"
                      >
                        {HIGHLIGHT_COLORS.map((c) => (
                          <option key={c.key} value={c.key}>{c.label}</option>
                        ))}
                      </select>
                      <button
                        className={`ng-toggle ${threadCategoryFilter === cat.keyword ? "ng-toggle-on" : "ng-toggle-off"}`}
                        onClick={() => setThreadCategoryFilter((prev) => prev === cat.keyword ? null : cat.keyword)}
                        title={threadCategoryFilter === cat.keyword ? "クリックで絞込解除" : "クリックでこのキーワードのみ表示"}
                      >絞込</button>
                      <span className="thread-cat-hit-count" title="現スレでのヒットレス数">
                        {responseCategoryCounts.get(cat.keyword) ?? 0}
                      </span>
                      <button
                        className="ng-remove"
                        onClick={() => {
                          setThreadCategories((prev) => prev.filter((c) => c.keyword !== cat.keyword));
                          if (threadCategoryFilter === cat.keyword) setThreadCategoryFilter(null);
                        }}
                      >×</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}
      {threadNgOpen && (
        <section className="ng-panel thread-ng-panel" role="dialog" aria-label="スレ一覧NGワード" style={panelPosStyle("threadNg")}>
          <header className="ng-panel-header ng-panel-drag-header" onPointerDown={startPanelDrag("threadNg")}>
            <strong>スレ一覧NGワード</strong>
            <span className="ng-panel-count">{ngFilters.thread_words.length}語</span>
            <button onClick={() => setThreadNgOpen(false)}>閉じる</button>
          </header>
          <div className="ng-panel-add">
            <input
              value={threadNgInput}
              onChange={(e) => setThreadNgInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && threadNgInput.trim()) {
                  addNgEntry("thread_words", threadNgInput);
                  setThreadNgInput("");
                }
              }}
              placeholder="NGワード (例: BE:12345, /正規表現/も可)"
            />
            <button onClick={() => { addNgEntry("thread_words", threadNgInput); setThreadNgInput(""); }}>追加</button>
          </div>
          <div className="ng-panel-lists">
            {ngFilters.thread_words.length === 0 ? (
              <span className="ng-empty">(なし)</span>
            ) : (
              <ul className="ng-list">
                {ngFilters.thread_words.map((w) => {
                  const v = ngVal(w);
                  const off = ngEntryDisabled(w);
                  return (
                    <li key={v} className={off ? "ng-disabled" : ""}>
                      <button
                        className={`ng-toggle ${off ? "ng-toggle-off" : "ng-toggle-on"}`}
                        onClick={() => toggleNgEntry("thread_words", v)}
                        title={off ? "クリックで有効化" : "クリックで無効化"}
                      >{off ? "OFF" : "ON"}</button>
                      {renderNgValue("thread_words", v, v)}
                      <button className="ng-remove" onClick={() => removeNgEntry("thread_words", v)}>×</button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      )}
      {ngPanelOpen && (
        <section className="ng-panel ng-filter-panel" role="dialog" aria-label="NGフィルタ" style={panelPosStyle("ng")}>
          <header className="ng-panel-header ng-panel-drag-header" onPointerDown={startPanelDrag("ng")}>
            <strong>{ngPanelTab === "ng" ? "NGフィルタ" : "ハイライト"}</strong>
            <span className="ng-panel-count">
              {ngPanelTab === "ng"
                ? `${ngFilters.words.length}語 / ${ngFilters.ids.length}ID / ${ngFilters.names.length}名`
                : `${highlightFilters.words.length}語 / ${highlightFilters.ids.length}ID / ${highlightFilters.names.length}名`}
            </span>
            {ngPanelTab === "ng" && (
              <>
                <button className="ng-toggle-all" onClick={() => toggleAllNg(false)} title="全NGを有効化">全有効</button>
                <button className="ng-toggle-all" onClick={() => toggleAllNg(true)} title="全NGを無効化">全無効</button>
              </>
            )}
            <button onClick={() => setNgPanelOpen(false)}>閉じる</button>
          </header>
          <div className="ng-panel-tabs">
            <button className={ngPanelTab === "ng" ? "active-toggle" : ""} onClick={() => setNgPanelTab("ng")}>NG (非表示/あぼーん)</button>
            <button className={ngPanelTab === "highlight" ? "active-toggle" : ""} onClick={() => setNgPanelTab("highlight")}>ハイライト (強調)</button>
            {/* 曖昧 NG は独立パネル。ここには「NG の話は NG パネルにある」で探す人向けの入口だけ置く */}
            {ngAiReady && (
              <button className={ngAiPanelOpen ? "active-toggle" : ""} onClick={() => setNgAiPanelOpen((v) => !v)} title="曖昧NG (AIルール) のパネルを開く">
                AIルール
              </button>
            )}
          </div>
          {ngPanelTab === "ng" && (<>
          <div className="ng-panel-add">
            <select value={ngInputType} onChange={(e) => setNgInputType(e.target.value as "words" | "ids" | "names")}>
              <option value="words">ワード</option>
              <option value="ids">ID</option>
              <option value="names">名前</option>
            </select>
            <input
              value={ngInput}
              onChange={(e) => setNgInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  addNgEntry(ngInputType, ngInput, ngAddMode);
                  setNgInput("");
                }
              }}
              placeholder={ngInputType === "words" ? "NGワード (/正規表現/も可)" : ngInputType === "ids" ? "NG IDを入力" : "NG名前 (/正規表現/も可)"}
            />
            <select value={ngAddMode} onChange={(e) => setNgAddMode(e.target.value as NgMode)} className="ng-mode-select">
              <option value="hide">非表示</option>
              <option value="hide-images">画像NG</option>
              <option value="abone">あぼーん</option>
            </select>
            <button onClick={() => { addNgEntry(ngInputType, ngInput, ngAddMode); setNgInput(""); }}>追加</button>
            <button className={ngBulkOpen ? "active-toggle" : ""} onClick={() => setNgBulkOpen(v => !v)}>一括</button>
            {isTauriRuntime() && aiStatus?.activeModelId && (
              <button
                className={`ng-regex-gen-toggle${ngRegexGenOpen ? " active-toggle" : ""}`}
                onClick={() => setNgRegexGenOpen((v) => !v)}
                title="隠したいレスの例から、AIに正規表現の候補を作らせます"
              >AIで作る</button>
            )}
          </div>
          {ngRegexPreview && (
            <div
              className={`ng-regex-preview${
                ngRegexPreview.error || (ngRegexPreview.total >= 4 && ngRegexPreview.nos.length / ngRegexPreview.total > 0.5)
                  ? " ng-regex-preview-warn"
                  : ""
              }`}
            >
              {ngRegexPreview.error
                ? ngRegexPreview.error
                : ngRegexPreview.total === 0
                ? "スレを開くと、一致する件数を確かめられます"
                : (
                  <>
                    このスレで {ngRegexPreview.nos.length}/{ngRegexPreview.total} 件に一致
                    {ngRegexPreview.nos.length > 0 && (
                      <span className="ng-regex-preview-nos">
                        {ngRegexPreview.nos.slice(0, 5).map((n) => `>>${n}`).join(" ")}
                        {ngRegexPreview.nos.length > 5 ? " …" : ""}
                      </span>
                    )}
                    {ngRegexPreview.total >= 4 && ngRegexPreview.nos.length / ngRegexPreview.total > 0.5 && (
                      <span> — スレの半分以上に一致しています。広すぎないか確かめてください</span>
                    )}
                  </>
                )}
            </div>
          )}
          {ngRegexGenOpen && isTauriRuntime() && aiStatus?.activeModelId && (
            <div className="ng-regex-gen">
              <div className="ng-regex-gen-head">
                <span>例にするレス番号</span>
                <input
                  value={ngRegexGenInput}
                  onChange={(e) => setNgRegexGenInput(e.target.value)}
                  placeholder="12 34 56"
                  title="「こういうレスを隠したい」という例のレス番号。開いているスレから探します。上の種類が「名前」なら名前欄から作ります"
                />
                <button onClick={() => void generateNgRegexCandidates()} disabled={ngRegexGenBusy !== null || ngInputType === "ids"}>
                  候補を作る
                </button>
              </div>
              {ngInputType === "ids" && (
                <div className="ng-regex-gen-note">IDには正規表現を使えません。種類を「ワード」か「名前」にしてください</div>
              )}
              {ngRegexGenBusy && <div className="ng-regex-gen-note">{ngRegexGenBusy}</div>}
              {!ngRegexGenBusy && ngRegexGenMessage && <div className="ng-regex-gen-note ng-regex-preview-warn">{ngRegexGenMessage}</div>}
              {ngRegexGenCandidates.length > 0 && (
                <ul className="ng-regex-gen-list">
                  {ngRegexGenCandidates.map((c) => (
                    <li key={c.pattern}>
                      <code>/{c.pattern}/</code>
                      <span title="例のレスを含めて、このスレで一致したレスの数">このスレ {c.hits}/{c.total} 件</span>
                      <button onClick={() => applyNgRegexCandidate(c)}>使う</button>
                    </li>
                  ))}
                </ul>
              )}
              {ngRegexGenCandidates.length > 0 && (
                <div className="ng-regex-gen-note">
                  例のすべてに一致し、ほかのレスにはあまり一致しない候補だけを出しています。
                  「使う」で入力欄に入るので、件数を見てから追加してください。
                </div>
              )}
            </div>
          )}
          <div className="ng-panel-options">
            <label
              className="ng-default-mode-setting"
              title="NG を登録するときの既定の動作です。上の選択欄はこの値から始まり、レス番号メニュー (NGIDに追加・本文をNGに追加など) や、文字を選んで N キーで登録したときもこの動作になります。"
            >
              登録時の既定
              <select
                className="ng-mode-select ng-default-mode-select"
                value={ngDefaultMode}
                onChange={(e) => {
                  const mode = e.target.value as NgMode;
                  setNgDefaultMode(mode);
                  setNgAddMode(mode);
                }}
              >
                <option value="hide">非表示</option>
                <option value="hide-images">画像NG</option>
                <option value="abone">あぼーん</option>
              </select>
            </label>
            <label
              className="ng-chain-setting"
              title="非表示・あぼーんになったレスへ安価 (>>N) を打ったレスも NG にします。返信の返信にも波及します。>>1 への安価と範囲アンカー (>>1-100) は対象外です。"
            >
              <input type="checkbox" checked={ngChainReplies} onChange={(e) => setNgChainReplies(e.target.checked)} />
              NGレスへの返信も連鎖
              <select
                className="ng-mode-select"
                value={ngChainRepliesMode}
                disabled={!ngChainReplies}
                onChange={(e) => setNgChainRepliesMode(e.target.value as NgMode)}
              >
                <option value="hide">非表示</option>
                <option value="abone">あぼーん</option>
              </select>
            </label>
            <label
              className="ng-words-thread-list-setting"
              title="オンにすると、下の「ワード」に一致するスレタイのスレをスレ一覧でも隠します。オフにするとワードはレスにだけ効きます。スレタイだけを隠したい語は「スレ一覧NGワード」へ。"
            >
              <input type="checkbox" checked={ngWordsInThreadList} onChange={(e) => setNgWordsInThreadList(e.target.checked)} />
              ワードをスレタイにも適用
            </label>
            <label
              className="ng-postcount-setting"
              title="開いているスレで指定レス数以上書いているIDを自動でNGにします。IDは日替わりなのでNGリストには登録されず、スレを開いている間だけ効きます。>>1 は対象外です。"
            >
              連投IDを自動NG
              <select
                className="ng-mode-select ng-postcount-select"
                value={ngIdPostCount}
                onChange={(e) => setNgIdPostCount(Number(e.target.value))}
              >
                {NG_ID_POST_COUNT_OPTIONS.map((n) => (
                  <option key={n} value={n}>{n === 0 ? "無効" : `${n}レス以上`}</option>
                ))}
              </select>
              <select
                className="ng-mode-select"
                value={ngIdPostCountMode}
                disabled={ngIdPostCount === 0}
                onChange={(e) => setNgIdPostCountMode(e.target.value as NgMode)}
              >
                <option value="hide">非表示</option>
                <option value="abone">あぼーん</option>
              </select>
            </label>
            <label
              className="ng-dupbody-setting"
              title="開いているスレで、同じ本文 (60 文字以上) が 3 回以上書かれたレスと、同じ文字の並びを繰り返すだけの長文 (100 文字以上) を自動でNGにします。IDを変えて同じ文を貼る荒らし向けです。行頭のアンカーと空白は無視して比べます。NGリストには登録されず、>>1 は対象外です。"
            >
              同じ本文の連投を自動NG
              <select
                className="ng-mode-select ng-dupbody-select"
                value={ngDupBodyMode ?? ""}
                onChange={(e) => setNgDupBodyMode(e.target.value === "hide" || e.target.value === "abone" ? e.target.value : null)}
              >
                <option value="">無効</option>
                <option value="hide">非表示</option>
                <option value="abone">あぼーん</option>
              </select>
            </label>
          </div>
          {ngBulkOpen && (
            <div className="ng-panel-bulk">
              <textarea
                value={ngBulkText}
                onChange={(e) => setNgBulkText(e.target.value)}
                placeholder="改行区切りで複数入力"
                rows={5}
              />
              <div className="ng-panel-bulk-actions">
                <button onClick={addNgBulk}>登録</button>
                <button onClick={() => { setNgBulkOpen(false); setNgBulkText(""); }}>キャンセル</button>
              </div>
            </div>
          )}
          <div className="ng-panel-lists">
            {(["words", "ids", "names"] as const).map((type) => (
              <div key={type} className="ng-list-section">
                <h4 className="ng-section-header">
                  <span>{type === "words" ? "ワード" : type === "ids" ? "ID" : "名前"} ({ngFilters[type].filter(e => !ngEntryDisabled(e)).length}/{ngFilters[type].length})</span>
                  <span className="ng-section-actions">
                    {type === "ids" && (
                      <label
                        className="ng-expire-setting"
                        title="登録から指定日数が経過したNG IDを自動削除します (この機能より前に登録したものは登録日時が無いため対象外)"
                      >
                        自動削除
                        <select
                          className="ng-expire-select"
                          value={ngIdExpireDays}
                          onChange={(e) => setNgIdExpireDays(Number(e.target.value))}
                        >
                          <option value={0}>無効</option>
                          <option value={1}>1日</option>
                          <option value={3}>3日</option>
                          <option value={7}>7日</option>
                          <option value={30}>30日</option>
                        </select>
                      </label>
                    )}
                    {ngFilters[type].length > 0 && (
                      <>
                        <button className="ng-toggle-all" onClick={() => setNgSectionDisabled(type, false)}>全有効</button>
                        <button className="ng-toggle-all" onClick={() => setNgSectionDisabled(type, true)}>全無効</button>
                      </>
                    )}
                  </span>
                </h4>
                {ngFilters[type].length === 0 ? (
                  <span className="ng-empty">(なし)</span>
                ) : (
                  <ul className="ng-list">
                    {ngFilters[type].map((entry) => {
                      const v = ngVal(entry);
                      const mode = ngEntryMode(entry);
                      const off = ngEntryDisabled(entry);
                      const exNo1 = ngEntryExcludeNo1(entry);
                      const exOwn = !ngEntryIncludeOwn(entry);
                      const isExact = ngEntryMatch(entry) === "exact";
                      const chainId = ngEntryChainId(entry);
                      const addedAt = ngEntryAddedAt(entry);
                      const expiresAt = addedAt === null ? null : addedAt + ngIdExpireDays * NG_DAY_MS;
                      return (
                        <li key={v} className={off ? "ng-disabled" : ""}>
                          <button
                            className={`ng-toggle ${off ? "ng-toggle-off" : "ng-toggle-on"}`}
                            onClick={() => toggleNgEntry(type, v)}
                            title={off ? "クリックで有効化" : "クリックで無効化"}
                          >{off ? "OFF" : "ON"}</button>
                          <button
                            className={`ng-mode-label ${NG_MODE_CLASSES[mode] ?? NG_MODE_CLASSES.hide}`}
                            onClick={() => toggleNgEntryMode(type, v)}
                            title={`${NG_MODE_HINTS[mode] ?? NG_MODE_HINTS.hide} — クリックで${NG_MODE_LABELS[NG_MODE_CYCLE[(NG_MODE_CYCLE.indexOf(mode) + 1) % NG_MODE_CYCLE.length]]}に切替`}
                          >
                            {NG_MODE_LABELS[mode] ?? NG_MODE_LABELS.hide}
                          </button>
                          <button
                            className={`ng-toggle ${exNo1 ? "ng-toggle-on" : "ng-toggle-off"}`}
                            onClick={() => toggleNgEntryExcludeNo1(type, v)}
                            title={exNo1 ? ">>1を除外中 (クリックで解除)" : ">>1には適用しない (クリックで有効)"}
                          >{exNo1 ? ">>1除外ON" : ">>1除外OFF"}</button>
                          <button
                            className={`ng-toggle ng-own-toggle ${exOwn ? "ng-toggle-on" : "ng-toggle-off"}`}
                            onClick={() => toggleNgEntryIncludeOwn(type, v)}
                            title={exOwn
                              ? "自分の書き込み (書き込み履歴にあるレス) には適用しません (クリックで自分にも適用)"
                              : "自分の書き込みにも適用しています (クリックで自分を除外)"}
                          >{exOwn ? "自分除外ON" : "自分除外OFF"}</button>
                          {type === "words" && (
                            <button
                              className={`ng-toggle ng-chain-toggle ${chainId ? "ng-toggle-on" : "ng-toggle-off"}`}
                              onClick={() => toggleNgEntryChainId(v)}
                              title={chainId
                                ? "ID連鎖中: このワードに一致したレスと同じ ID / ワッチョイのレスも同じスレ内で NG にします (クリックで解除)"
                                : "一致したレスと同じ ID / ワッチョイのレスも同じスレ内で NG にする (クリックで有効)"}
                            >{chainId ? "ID連鎖ON" : "ID連鎖OFF"}</button>
                          )}
                          {isExact && <span className="ng-match-badge" title="完全一致 (本文NG)">完全</span>}
                          {type === "ids" && ngIdExpireDays > 0 && (
                            expiresAt === null
                              ? <span className="ng-expire-badge ng-expire-none" title="登録日時が記録されていないため自動削除の対象外です">期限なし</span>
                              : <span
                                  className="ng-expire-badge"
                                  title={`${formatNgAddedAt(addedAt as number)} に登録\n${formatNgAddedAt(expiresAt)} 以降に削除`}
                                >{formatNgExpiresIn(expiresAt - Date.now())}</span>
                          )}
                          {renderNgValue(type, v, addedAt === null ? v : `${v}\n${formatNgAddedAt(addedAt)} に登録`)}
                          <button className="ng-remove" onClick={() => removeNgEntry(type, v)}>×</button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ))}
          </div>
          </>)}
          {ngPanelTab === "highlight" && (<>
          <div className="ng-panel-add">
            <select value={highlightInputType} onChange={(e) => setHighlightInputType(e.target.value as "words" | "ids" | "names")}>
              <option value="words">ワード</option>
              <option value="ids">ID</option>
              <option value="names">名前</option>
            </select>
            <input
              value={highlightInput}
              onChange={(e) => setHighlightInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  addHighlightEntry(highlightInputType, highlightInput);
                  setHighlightInput("");
                }
              }}
              placeholder={highlightInputType === "words" ? "強調ワードを入力" : highlightInputType === "ids" ? "強調するIDを入力" : "強調する名前を入力"}
            />
            <select value={highlightAddColor} onChange={(e) => setHighlightAddColor(e.target.value)} className="hl-color-select" title="ハイライト色">
              {HIGHLIGHT_COLORS.map((c) => (
                <option key={c.key} value={c.key}>{c.label}</option>
              ))}
            </select>
            <button onClick={() => { addHighlightEntry(highlightInputType, highlightInput); setHighlightInput(""); }}>追加</button>
          </div>
          <div className="ng-panel-lists">
            {(["words", "ids", "names"] as const).map((type) => (
              <div key={type} className="ng-list-section">
                <h4 className="ng-section-header">
                  <span>{type === "words" ? "ワード" : type === "ids" ? "ID" : "名前"} ({highlightFilters[type].filter((e) => !hlDisabled(e)).length}/{highlightFilters[type].length})</span>
                  {type === "ids" && (
                    <span className="ng-section-actions">
                      <label
                        className="ng-expire-setting"
                        title="登録から指定日数が経過した強調IDを自動削除します (この機能より前に登録したものは登録日時が無いため対象外)"
                      >
                        自動削除
                        <select
                          className="ng-expire-select hl-expire-select"
                          value={hlIdExpireDays}
                          onChange={(e) => setHlIdExpireDays(Number(e.target.value))}
                        >
                          <option value={0}>無効</option>
                          <option value={1}>1日</option>
                          <option value={3}>3日</option>
                          <option value={7}>7日</option>
                          <option value={30}>30日</option>
                        </select>
                      </label>
                    </span>
                  )}
                </h4>
                {highlightFilters[type].length === 0 ? (
                  <span className="ng-empty">(なし)</span>
                ) : (
                  <ul className="ng-list">
                    {highlightFilters[type].map((entry) => {
                      const v = hlVal(entry);
                      const color = hlColor(entry);
                      const off = hlDisabled(entry);
                      const addedAt = hlAddedAt(entry);
                      const expiresAt = addedAt === null ? null : addedAt + hlIdExpireDays * NG_DAY_MS;
                      return (
                        <li key={v} className={off ? "ng-disabled" : ""}>
                          <button
                            className={`ng-toggle ${off ? "ng-toggle-off" : "ng-toggle-on"}`}
                            onClick={() => toggleHighlightEntry(type, v)}
                            title={off ? "クリックで有効化" : "クリックで無効化"}
                          >{off ? "OFF" : "ON"}</button>
                          {type === "words" && (
                            <button
                              className={`ng-toggle hl-title-toggle ${hlTitleOff(entry) ? "ng-toggle-off" : "ng-toggle-on"}`}
                              onClick={() => toggleHighlightEntryTitle(type, v)}
                              title={hlTitleOff(entry) ? "スレ一覧のタイトルには適用しない (クリックで適用)" : "スレ一覧のタイトルにも適用中 (クリックで解除)"}
                            >スレタイ</button>
                          )}
                          <select
                            className={`hl-color-select hl-c-${color}`}
                            value={color}
                            onChange={(e) => setHighlightEntryColor(type, v, e.target.value)}
                            title="ハイライト色"
                          >
                            {HIGHLIGHT_COLORS.map((c) => (
                              <option key={c.key} value={c.key}>{c.label}</option>
                            ))}
                          </select>
                          {type === "ids" && hlIdExpireDays > 0 && (
                            expiresAt === null
                              ? <span className="ng-expire-badge ng-expire-none" title="登録日時が記録されていないため自動削除の対象外です">期限なし</span>
                              : <span
                                  className="ng-expire-badge"
                                  title={`${formatNgAddedAt(addedAt as number)} に登録\n${formatNgAddedAt(expiresAt)} 以降に削除`}
                                >{formatNgExpiresIn(expiresAt - Date.now())}</span>
                          )}
                          <span className="ng-val" title={addedAt === null ? v : `${v}\n${formatNgAddedAt(addedAt)} に登録`}>{v}</span>
                          <button className="ng-remove" onClick={() => removeHighlightEntry(type, v)}>×</button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ))}
          </div>
          </>)}
        </section>
      )}
      {ngAiPanelOpen && (
        <section className="ng-panel ng-ai-panel" role="dialog" aria-label="AIルール" style={panelPosStyle("ngAi")}>
          <header className="ng-panel-header ng-panel-drag-header" onPointerDown={startPanelDrag("ngAi")}>
            <strong>AIルール (曖昧NG)</strong>
            <span className="ng-panel-count">
              {ngAiRules.length}ルール{ngAiHiddenCount > 0 ? ` / ${ngAiHiddenCount}件を非表示` : ""}
            </span>
            <button onClick={() => setNgAiPanelOpen(false)}>閉じる</button>
          </header>
          <div className="ng-ai-note">
            <div className="ng-ai-note-head">
              <span>
                自然文のルールでレスを判定します。<strong>条件が複数あるなら1行に詰めずに分けてください</strong>
                (すべて満たしたレスだけが候補になります)。判定はこの端末の中だけで行われ、外部には送信されません。
              </span>
              <button className={ngAiHelpOpen ? "active-toggle" : ""} onClick={() => setNgAiHelpOpen((v) => !v)}>
                書き方のコツ
              </button>
            </div>
            {ngAiHelpOpen && (
              <ul className="ng-ai-help">
                <li>
                  <strong>条件は分けて書く。</strong>
                  「政治の話題で他人を罵倒している」と1文にするより、「この書き込みは政治の話題である。」と
                  「この書き込みは他人を罵倒している。」に分けたほうが精度が上がります
                  (同じ件数を隠す条件で、誤判定がおよそ半分になりました)。
                </li>
                <li>
                  <strong>平叙文で、文末の「。」まで書く。</strong>
                  「〜である。」「〜している。」の形が一番はっきり出ます。疑問文や命令形は避けてください。
                  話題を指定するだけなら「政治の話題」のような短い書き方でも動きますが、
                  <strong>動作や状態 (罵倒している・宣伝している) は主語つきの文</strong>にしてください。
                  短く書いたり「。」を省くと判定が鈍ります (実測では拾える件数が2割ほど減りました)。
                  鈍る方向なので、余計に消えるようにはなりません。
                </li>
                <li>
                  <strong>全部を消す道具ではありません。</strong>
                  しきい値0.8では「一番ひどいもの」から順に候補になります。実スレでの計測では、
                  当てはまるレスのうち拾えたのは4分の1ほどでした。取りこぼしを減らしたいならしきい値を下げますが、
                  誤って拾う率も上がります。
                </li>
                <li>
                  <strong>誤って拾う分は残ります。</strong>
                  しきい値0.8では、隠れたレス5件のうち1件ほどは本来当てはまらないものでした。
                  あとから気付けるように、モードは「非表示」(復元可) のままにしておくのがおすすめです。
                  ルールに当てはまらない話題のスレでは、1000レスあたり1〜2件しか発火しません。
                </li>
                <li>
                  <strong>時間がかかります。</strong>
                  レス1件あたり述語1つで約60ミリ秒。1000レスのスレを述語2つで判定すると2分ほどかかります。
                  途中で中止できます。要約や翻訳を実行すると判定は中断して譲ります。
                </li>
              </ul>
            )}
          </div>
          <div className="ng-ai-options">
            <label title="スレを開いた直後に、有効なルールで自動的に判定します。1000レスで2分ほどかかります。">
              <input type="checkbox" checked={ngAiAuto} onChange={(e) => setNgAiAuto(e.target.checked)} />
              スレを開いたら自動で判定する
            </label>
            {!ngAiAuto && <span className="ng-ai-options-hint">切っている間は、レス欄下の「曖昧NG」ボタンで判定します</span>}
          </div>
          <div className="ng-ai-gen">
            <div className="ng-ai-gen-head">
              <span>例にするレス番号</span>
              <input
                value={ngAiGenInput}
                onChange={(e) => setNgAiGenInput(e.target.value)}
                placeholder="12 34 56"
                title="「こういうレスを隠したい」という例のレス番号。開いているスレから探します"
              />
              <button onClick={() => void generateNgAiPredicates()} disabled={ngAiGenBusy !== null}>
                候補を作る
              </button>
            </div>
            {ngAiGenBusy && <div className="ng-ai-gen-busy">{ngAiGenBusy}</div>}
            {ngAiGenCandidates.length > 0 && (
              <ul className="ng-ai-gen-list">
                {ngAiGenCandidates.map((c, i) => (
                  <li key={i}>
                    <div className="ng-ai-gen-text">
                      <span className="ng-ai-gen-slot">{c.slot}</span>
                      {c.text}
                    </div>
                    <div className="ng-ai-gen-stats">
                      <span title="指定した例レスのうち、この述語が拾えた数">
                        例 {c.exampleHits}/{c.exampleTotal}
                      </span>
                      {c.sampleRate !== null && (
                        <span title="このスレから等間隔に抜き出したレスのうち、この述語に当たった割合">
                          このスレ 約{Math.round(c.sampleRate * 100)}%
                        </span>
                      )}
                      <button onClick={() => useNgAiCandidate(c.text)}>使う</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {ngAiGenCandidates.length > 0 && (
              <div className="ng-ai-gen-hint">
                例を拾えていない候補や、このスレの大半に当たる候補は使わないでください。
                文面だけでは良し悪しが分からないので、数字で選んでください。
              </div>
            )}
          </div>
          <div className="ng-ai-add">
            {ngAiDraft.map((v, i) => (
              <input
                key={i}
                value={v}
                onChange={(e) => setNgAiDraft((prev) => prev.map((p, j) => (j === i ? e.target.value : p)))}
                placeholder={i === 0 ? "例: この書き込みは政治の話題である。" : "例: この書き込みは他人を罵倒している。"}
              />
            ))}
            <div className="ng-ai-add-actions">
              {ngAiDraft.length < NG_AI_MAX_PREDICATES && (
                <button onClick={() => setNgAiDraft((prev) => [...prev, ""])}>述語を追加</button>
              )}
              {ngAiDraft.length > 1 && (
                <button onClick={() => setNgAiDraft((prev) => prev.slice(0, -1))}>最後を削除</button>
              )}
              <button onClick={addNgAiRule}>ルールを追加</button>
            </div>
          </div>
          <div className="ng-ai-rules">
            {ngAiRules.length === 0 && <div className="ng-ai-empty">まだAIルールがありません</div>}
            {ngAiRules.map((rule) => {
              const judging = ngAiJudging?.ruleId === rule.id ? ngAiJudging : null;
              const scores = ngAiCandidates.get(rule.id);
              const hits = scores ? [...scores.values()].filter((p) => p >= rule.threshold).length : null;
              return (
                <div key={rule.id} className={`ng-ai-rule${rule.disabled ? " disabled" : ""}`}>
                  <div className="ng-ai-rule-head">
                    <label className="ng-ai-enable" title="このルールを使う">
                      <input
                        type="checkbox"
                        checked={!rule.disabled}
                        onChange={(e) => updateNgAiRule(rule.id, { disabled: e.target.checked ? undefined : true })}
                      />
                    </label>
                    <span className="ng-ai-rule-text">{ngAiRuleLabel(rule)}</span>
                    <button className="ng-ai-remove" onClick={() => removeNgAiRule(rule.id)} title="このルールを削除">×</button>
                  </div>
                  <div className="ng-ai-rule-controls">
                    <label title="この確率以上を候補にします。0.8 で1000レスあたり6件ほど誤って拾う程度です。">
                      閾値
                      <input
                        type="number"
                        min={0.5}
                        max={0.99}
                        step={0.05}
                        value={rule.threshold}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (Number.isFinite(v) && v > 0 && v <= 1) updateNgAiRule(rule.id, { threshold: v });
                        }}
                      />
                    </label>
                    {judging ? (
                      <>
                        <span className="ng-ai-progress">判定中 {judging.done}/{judging.total}</span>
                        <button onClick={cancelNgAiJudge}>中止</button>
                      </>
                    ) : (
                      <button onClick={() => void judgeThreadWithNgAiRule(rule)} disabled={ngAiJudging !== null}>
                        このスレを判定
                      </button>
                    )}
                    {hits !== null && !judging && <span className="ng-ai-hits">候補 {hits}件</span>}
                  </div>
                </div>
              );
            })}
          </div>
          {ngAiCandidateRows.length > 0 && (
            <div className="ng-ai-candidates">
              <div className="ng-ai-candidates-head">候補 {ngAiCandidateRows.length}件 (クリックでそのレスへ移動)</div>
              <ul>
                {ngAiCandidateRows.map((row) => (
                  <li key={`${row.ruleId}#${row.responseNo}`}>
                    <button
                      className="ng-ai-candidate"
                      onClick={() => {
                        selectResponseAndScroll(row.responseNo);
                        setStatus(`>>${row.responseNo} へ移動 (P=${row.prob.toFixed(3)})`);
                      }}
                    >
                      <span className="ng-ai-prob">{row.prob.toFixed(3)}</span>
                      <span className="ng-ai-no">&gt;&gt;{row.responseNo}</span>
                      <span className="ng-ai-body">{row.text.replace(/<[^>]*>/g, " ").slice(0, 90)}</span>
                    </button>
                    {row.id && (
                      <button
                        className="ng-ai-add-id"
                        title={`このレスのID (${row.id}) を通常のNGに追加する`}
                        onClick={() => addNgEntry("ids", row.id)}
                      >
                        IDをNG
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
      {ogpDomainPanelOpen && (
        <section className="ng-panel ogp-domain-panel" role="dialog" aria-label="OGP通信先ドメイン">
          <header className="ng-panel-header">
            <strong>OGP通信先ドメイン</strong>
            <span className="ng-panel-count">{ogpDomainFilters.allow.length}許可 / {ogpDomainFilters.block.length}ブロック</span>
            <button onClick={() => setOgpDomainPanelOpen(false)}>閉じる</button>
          </header>
          <div className="ng-panel-tabs">
            <button className={ogpDomainTab === "allow" ? "active-toggle" : ""} onClick={() => setOgpDomainTab("allow")}>許可リスト</button>
            <button className={ogpDomainTab === "block" ? "active-toggle" : ""} onClick={() => setOgpDomainTab("block")}>ブロックリスト</button>
          </div>
          <p className="ng-panel-hint">
            {ogpDomainTab === "allow"
              ? "許可リストが空なら全ドメインを取得します。1件以上登録すると、登録したドメインのみ取得します。"
              : "登録したドメインは常にOGP取得の対象外になります。"}
          </p>
          <div className="ng-panel-add">
            <input
              value={ogpDomainInput}
              onChange={(e) => setOgpDomainInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { addOgpDomain(ogpDomainTab, ogpDomainInput); setOgpDomainInput(""); } }}
              placeholder="例: example.com"
            />
            <button onClick={() => { addOgpDomain(ogpDomainTab, ogpDomainInput); setOgpDomainInput(""); }}>追加</button>
          </div>
          <div className="ng-panel-lists">
            <div className="ng-list-section">
              <h4 className="ng-section-header">
                <span>{ogpDomainTab === "allow" ? "許可ドメイン" : "ブロックドメイン"} ({ogpDomainFilters[ogpDomainTab].length})</span>
              </h4>
              {ogpDomainFilters[ogpDomainTab].length === 0 ? (
                <span className="ng-empty">(なし)</span>
              ) : (
                <ul className="ng-list">
                  {ogpDomainFilters[ogpDomainTab].map((dom) => (
                    <li key={dom}>
                      <span className="ng-val" title={dom}>{dom}</span>
                      <button className="ng-remove" onClick={() => removeOgpDomain(ogpDomainTab, dom)}>×</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      )}
      {ngImagePanelOpen && (
        <section className="ng-panel ng-image-panel" role="dialog" aria-label="画像NG" style={panelPosStyle("ngImage")}>
          <header className="ng-panel-header ng-panel-drag-header" onPointerDown={startPanelDrag("ngImage")}>
            <strong>画像NG</strong>
            <span className="ng-panel-count">
              {ngImageFilter.entries.filter((e) => !e.disabled).length}/{ngImageFilter.entries.length}
            </span>
            <button onClick={() => setNgImagePanelOpen(false)}>閉じる</button>
          </header>
          <div className="ng-image-list">
            {ngImageFilter.entries.length === 0 ? (
              <span className="ng-empty">画像を右クリックして「この画像をNG登録」から追加できます</span>
            ) : (
              ngImageFilter.entries.map((entry) => (
                <div key={entry.hash} className={`ng-image-item${entry.disabled ? " ng-disabled" : ""}`}>
                  <img className="ng-image-thumb" src={entry.thumbnail} alt="" />
                  <div className="ng-image-meta">
                    <div className="ng-image-url" title={entry.sourceUrl}>{entry.sourceUrl}</div>
                    <div className="ng-image-sub">
                      <span>追加: {new Date(entry.addedAt * 1000).toLocaleString()}</span>
                      <span className="ng-image-hash" title={entry.hash}>hash: {entry.hash.slice(0, 12)}…</span>
                    </div>
                    <div className="ng-image-threshold-row">
                      <span className="ng-image-threshold-label">閾値:</span>
                      <input
                        type="range"
                        min={0}
                        max={32}
                        step={1}
                        value={entry.threshold ?? ngImageFilter.threshold}
                        onChange={(e) => setNgImageEntryThreshold(entry.hash, Number(e.target.value))}
                      />
                      <span className="ng-image-threshold-value">{entry.threshold ?? ngImageFilter.threshold}</span>
                    </div>
                  </div>
                  <div className="ng-image-actions">
                    <button
                      className={`ng-toggle ${entry.disabled ? "ng-toggle-off" : "ng-toggle-on"}`}
                      onClick={() => toggleNgImageEntry(entry.hash)}
                    >{entry.disabled ? "OFF" : "ON"}</button>
                    <button className="ng-remove" onClick={() => removeNgImageEntry(entry.hash)}>×</button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      )}
      {threadTitlePopup && (
        <div className="thread-title-hover-popup" style={{ left: threadTitlePopup.x, top: threadTitlePopup.y }}>
          {threadTitlePopup.title}
        </div>
      )}
      {threadMenu && (
        <div ref={threadMenuRef} className="thread-menu" style={{ left: threadMenu.x, top: threadMenu.y }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => markThreadRead(threadMenu.threadId, true)}>既読にする</button>
          <button onClick={() => markThreadRead(threadMenu.threadId, false)}>未読にする</button>
          <button onClick={() => void copyThreadUrl(threadMenu.threadId)}>スレURLをコピー</button>
          <button onClick={() => {
            const t = threadItems.find((item) => item.id === threadMenu.threadId);
            if (t) { void navigator.clipboard.writeText(t.title); setStatus("スレタイをコピーしました"); }
            setThreadMenu(null);
          }}>スレタイをコピー</button>
          <button onClick={() => {
            const t = threadItems.find((item) => item.id === threadMenu.threadId);
            if (t && "threadUrl" in t && typeof t.threadUrl === "string") {
              void navigator.clipboard.writeText(`${t.title}\n${t.threadUrl}`); setStatus("スレタイとURLをコピーしました");
            }
            setThreadMenu(null);
          }}>スレタイとURLをコピー</button>
          <button onClick={() => {
            const t = threadItems.find((item) => item.id === threadMenu.threadId);
            if (t && "threadUrl" in t && typeof t.threadUrl === "string") {
              const url = t.threadUrl;
              if (isTauriRuntime()) {
                void invoke("open_external_url", { url }).catch((e) => { console.warn("open_external_url failed", e); window.open(url, "_blank"); });
              } else {
                window.open(url, "_blank");
              }
            }
            setThreadMenu(null);
          }}>ブラウザで開く</button>
          <button onClick={() => {
            const t = threadItems.find((item) => item.id === threadMenu.threadId);
            if (t) {
              addNgEntry("thread_words", t.title);
            }
            setThreadMenu(null);
          }}>スレタイNGに追加</button>
          <button onClick={() => {
            const t = threadItems.find((item) => item.id === threadMenu.threadId);
            if (t && "threadUrl" in t && typeof t.threadUrl === "string") {
              toggleFavoriteThread({ threadUrl: t.threadUrl, title: t.title });
            }
            setThreadMenu(null);
          }}>
            {(() => {
              const t = threadItems.find((item) => item.id === threadMenu.threadId);
              const isFav = t && "threadUrl" in t && favorites.threads.some((f) => f.threadUrl === t.threadUrl);
              return isFav ? "お気に入り解除" : "お気に入りに追加";
            })()}
          </button>
          <button onClick={() => {
            const t = threadItems.find((item) => item.id === threadMenu.threadId);
            if (t && "threadUrl" in t && typeof t.threadUrl === "string") {
              purgeThreadCache(t.threadUrl);
            }
            setThreadMenu(null);
          }}>キャッシュから削除</button>
          {(showRecentOpenedOnly || showRecentPostedOnly) && (
            <button onClick={() => {
              const t = threadItems.find((item) => item.id === threadMenu.threadId);
              if (t && "threadUrl" in t && typeof t.threadUrl === "string") {
                if (showRecentOpenedOnly) {
                  removeRecentOpenedThread(t.threadUrl);
                  setStatus(`履歴から削除: ${t.title}`);
                } else if (showRecentPostedOnly) {
                  removeRecentPostedThread(t.threadUrl);
                  setStatus(`書き込み履歴から削除: ${t.title}`);
                }
              }
              setThreadMenu(null);
            }}>履歴から削除</button>
          )}
        </div>
      )}
      {responseMenu && (
        <div ref={responseMenuRef} className="thread-menu response-menu" style={{ left: responseMenu.x, top: responseMenu.y }} onClick={(e) => e.stopPropagation()}>
          {responseMenu.fromPopup && (
            <button onClick={() => void runResponseAction("jump")}>このレスへジャンプ</button>
          )}
          <button onClick={() => void runResponseAction("quote")}>ここにレス</button>
          <button onClick={() => void runResponseAction("quote-with-name")}>名前付き引用</button>
          <button className="response-menu-reply-tree" onClick={() => {
            const { x, y, responseId } = responseMenu;
            setResponseMenu(null);
            openReplyTree(responseId, { left: x, top: y, bottom: y });
          }}>返信ツリーを表示</button>
          {currentReadMarker === responseMenu.responseId ? (
            <button onClick={() => {
              setReadMarkerForThread(getBoardUrlFromThreadUrl(threadUrl), getThreadKeyFromThreadUrl(threadUrl), null);
              setStatus(`「ここまで読んだ」を解除: #${responseMenu.responseId}`);
              setResponseMenu(null);
            }}>ここまで読んだを解除</button>
          ) : (
            <button onClick={() => {
              setReadMarkerForThread(getBoardUrlFromThreadUrl(threadUrl), getThreadKeyFromThreadUrl(threadUrl), responseMenu.responseId);
              setStatus(`「ここまで読んだ」を設定: #${responseMenu.responseId}`);
              setResponseMenu(null);
            }}>ここまで読んだに設定</button>
          )}
          {myPostNos.has(responseMenu.responseId) ? (
            <button className="response-menu-my-post" onClick={() => {
              removeMyPost(activeThreadUrl, responseMenu.responseId);
              setStatus(`自分のレスから外しました: #${responseMenu.responseId}`);
              setResponseMenu(null);
            }}>自分のレスから外す</button>
          ) : (
            <button className="response-menu-my-post" onClick={() => {
              const resp = responseItems.find((r) => r.id === responseMenu.responseId);
              if (resp && activeThreadUrl) {
                const title = threadTabs.find((t) => t.threadUrl === activeThreadUrl)?.title ?? activeThreadUrl;
                addMyPostManually(activeThreadUrl, resp, title);
                setStatus(`自分のレスとしてマークしました: #${responseMenu.responseId}`);
              }
              setResponseMenu(null);
            }} title="他の端末から書いたレスなどを、自分のレスとして扱う">自分のレスとしてマーク</button>
          )}
          <button onClick={() => void runResponseAction("copy-body")}>本文をコピー</button>
          <button onClick={() => void runResponseAction("copy-full")}>レス全体をコピー</button>
          <button onClick={() => void runResponseAction("copy-url")}>レスURLをコピー</button>
          <button onClick={() => void runResponseAction("copy-id")}>IDをコピー</button>
          <button onClick={() => void copyWholeThread()}>スレ全体をコピー</button>
          <button onClick={() => void runResponseAction("add-ng-id")}>NGIDに追加</button>
          <button onClick={() => void runResponseAction("add-ng-name")}>NG名前に追加</button>
          <button onClick={() => void runResponseAction("add-ng-body")}>本文をNGに追加</button>
          <button onClick={() => void runResponseAction("add-hl-id")}>IDをハイライト</button>
          <button onClick={() => void runResponseAction("add-hl-name")}>名前をハイライト</button>
          <button onClick={() => void runResponseAction("toggle-aa")}>
            {(() => {
              const rid = responseMenu.responseId;
              const override = aaOverrides.get(rid);
              const resp = responseItems.find((r) => r.id === rid);
              const auto = resp ? isAsciiArt(resp.text) : false;
              const active = override !== undefined ? override : auto;
              return active ? "AA表示: ON → OFF" : "AA表示: OFF → ON";
            })()}
          </button>
          {(() => {
            const resp = fetchedResponses.find((r) => r.responseNo === responseMenu.responseId);
            const urls = resp ? extractImageUrls(resp.body || "") : [];
            return urls.length > 0 ? (
              <button onClick={() => { downloadResponseImages(responseMenu.responseId); setResponseMenu(null); }}>
                画像を保存（{urls.length}枚）
              </button>
            ) : null;
          })()}
          {translationEnabled && isTranslationModelInstalled() && (
            <button
              disabled={aiInferenceBusy}
              title="このレスを日本語に翻訳"
              onClick={() => {
                const rid = responseMenu.responseId;
                const resp = responseItems.find((r) => r.id === rid);
                if (!resp) { setResponseMenu(null); return; }
                const plainText = responseHtmlToPlainText(resp.text);
                startTranslation({ kind: "response", responseId: rid, lang: RESPONSE_TRANSLATION_LANG.code }, plainText);
                setResponseMenu(null);
              }}
            >翻訳 (日本語に)</button>
          )}
          {translationEnabled && responseTranslations[responseMenu.responseId] && (
            <button onClick={() => { closeResponseTranslation(responseMenu.responseId); setResponseMenu(null); }}>
              翻訳を閉じる
            </button>
          )}
        </div>
      )}
      {imageContextMenu && (
        <div ref={imageContextMenuRef} className="thread-menu image-context-menu" style={{ left: imageContextMenu.x, top: imageContextMenu.y }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => { void addNgImageFromUrl(imageContextMenu.url); setImageContextMenu(null); }}>この画像をNG登録</button>
          <button onClick={() => { setNgImagePanelOpen(true); setImageContextMenu(null); }}>画像NG一覧を開く</button>
          <button onClick={() => {
            // Google レンズに画像の URL を渡して検索する (画像は Google 側が取りに行く)。
            // 公開の API ではないので、仕様が変わったらここだけ直す。
            const url = `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(imageContextMenu.url)}`;
            if (isTauriRuntime()) {
              void invoke("open_external_url", { url }).catch((err) => {
                console.warn("open_external_url failed", err);
                window.open(url, "_blank");
              });
            } else {
              window.open(url, "_blank");
            }
            setImageContextMenu(null);
          }}>Googleで画像検索</button>
        </div>
      )}
      {youtubeContextMenu && (
        <div ref={youtubeContextMenuRef} className="thread-menu image-context-menu" style={{ left: youtubeContextMenu.x, top: youtubeContextMenu.y }} onClick={(e) => e.stopPropagation()}>
          {!isMacPlatform && (
            <>
              <button onClick={() => {
                const url = youtubeContextMenu.url;
                const videoId = extractYoutubeVideoId(url);
                if (videoId) {
                  launchYoutubePip(videoId, url);
                  setStatus("PiPで再生中");
                }
                setYoutubeContextMenu(null);
              }}>PiPで再生</button>
              {/* 再生窓はタイトルバーもタスクバーも無く、閉じる手段が窓の中にしか
                  無い。中身が描画されない状態になると本体から閉じる術がなくなるので、
                  ここに外からの非常口を置く。 */}
              <button onClick={() => {
                if (isTauriRuntime()) {
                  void invoke("close_youtube_pip").catch((err) => console.warn("close_youtube_pip failed", err));
                }
                setYoutubeContextMenu(null);
                setStatus("再生窓を閉じました");
              }}>再生窓を閉じる</button>
            </>
          )}
          <button onClick={() => {
            const url = youtubeContextMenu.url;
            void navigator.clipboard.writeText(url).catch((err) => console.warn("clipboard.writeText failed", err));
            setYoutubeContextMenu(null);
            setStatus("動画URLをコピーしました");
          }}>動画URLをコピー</button>
          <button onClick={() => {
            const url = youtubeContextMenu.url;
            if (isTauriRuntime()) {
              void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
            } else {
              window.open(url, "_blank");
            }
            setYoutubeContextMenu(null);
          }}>動画を開く</button>
        </div>
      )}
      {favBoardMenu && (
        <div ref={favBoardMenuRef} className="thread-menu fav-board-menu" style={{ left: favBoardMenu.x, top: favBoardMenu.y }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => { showFavoriteThreadList(); setFavBoardMenu(null); }}>お気に入りスレ一覧を開く</button>
          <button onClick={() => { openAllUnreadFavoritesFromAnywhere(); setFavBoardMenu(null); }}>新着をすべて開く</button>
        </div>
      )}
      {tabList && threadTabs.length > 0 && (
        <div
          ref={tabListRef}
          className="tab-list-dropdown"
          style={{ left: tabList.x, top: tabList.y }}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.preventDefault()}
        >
          {/* 親で mousedown を止めているのはレス欄のフォーカスを奪わないためだが、
              それが効いたままだと絞り込み欄にキャレットが入らない。入力欄の手前で
              伝播を止めて、親の preventDefault を届かせない。 */}
          <div className="tab-list-filter" onMouseDown={(e) => e.stopPropagation()}>
            <input
              className="tab-list-filter-input"
              type="text"
              autoFocus
              value={tabListQuery}
              placeholder="スレタイ / 板名で絞り込み"
              onChange={(e) => setTabListQuery(e.target.value)}
              onKeyDown={(e) => {
                // Enter は絞り込んだ先頭へ飛ぶ。Escape は画面全体の keydown が
                // 拾って閉じるので、ここでは扱わない。
                if (e.key !== "Enter") return;
                const first = tabListGroups.groups[0]?.items[0];
                if (!first) return;
                e.preventDefault();
                jumpToTabFromList(first.index);
              }}
            />
          </div>
          <div className="tab-list-scroll">
            {tabListGroups.groups.length === 0 ? (
              <div className="tab-list-empty">該当するタブはありません</div>
            ) : tabListGroups.groups.map((group) => (
              <div key={group.boardUrl} className="tab-list-group">
                {tabListGroups.showHeads && (
                  <div className="tab-list-group-head" title={group.boardUrl}>
                    <span className="tab-list-group-name">{group.label}</span>
                    <span className="tab-list-group-count">{group.items.length}</span>
                    {group.newCount > 0 && (
                      <span className="tab-list-group-new">+{group.newCount}</span>
                    )}
                  </div>
                )}
                {group.items.map(({ tab, index }) => (
                  <div
                    key={tab.threadUrl}
                    className={`tab-list-item${index === activeTabIndex ? " active" : ""}`}
                    title={tab.title || tab.threadUrl}
                    onClick={() => jumpToTabFromList(index)}
                  >
                    {tab.locked && <Lock className="tab-list-item-lock" size={10} />}
                    <span className={`tab-list-item-title${(tabNewCounts.get(tab.threadUrl) ?? 0) > 0 ? " has-new" : ""}${tab.datOchi ? " dat-ochi" : ""}`}>{tab.title || tab.threadUrl}</span>
                    {tabCacheRef.current.has(tab.threadUrl) && (
                      <span className="tab-list-item-count">({tabCacheRef.current.get(tab.threadUrl)!.responses.length})</span>
                    )}
                    {(tabNewCounts.get(tab.threadUrl) ?? 0) > 0 && (
                      <span className="tab-list-item-new">+{tabNewCounts.get(tab.threadUrl)}</span>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
      {tabMenu && (
        <div ref={tabMenuRef} className="thread-menu tab-menu" style={{ left: tabMenu.x, top: tabMenu.y }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => { toggleTabLock(tabMenu.tabIndex); setTabMenu(null); }}>
            {threadTabs[tabMenu.tabIndex]?.locked ? "タブのロックを解除" : "タブをロック"}
          </button>
          {/* 閉じる対象が全部ロック中なら押しても何も起きないので、先に落としておく */}
          <button onClick={() => { closeTab(tabMenu.tabIndex); setTabMenu(null); }} disabled={threadTabs[tabMenu.tabIndex]?.locked === true}>
            タブを閉じる
          </button>
          <button onClick={() => { closeOtherTabs(tabMenu.tabIndex); setTabMenu(null); }} disabled={!threadTabs.some((t, i) => i !== tabMenu.tabIndex && !t.locked)}>
            他のタブを閉じる
          </button>
          <button onClick={() => { closeTabsRight(tabMenu.tabIndex); setTabMenu(null); }} disabled={!threadTabs.some((t, i) => i > tabMenu.tabIndex && !t.locked)}>
            右側のタブを閉じる
          </button>
          <button onClick={() => { closeTabsLeft(tabMenu.tabIndex); setTabMenu(null); }} disabled={!threadTabs.some((t, i) => i < tabMenu.tabIndex && !t.locked)}>
            左側のタブを閉じる
          </button>
          <button onClick={() => { closeAllTabs(); setTabMenu(null); }} disabled={!threadTabs.some((t) => !t.locked)}>すべてのタブを閉じる</button>
          <button onClick={() => {
            const tab = threadTabs[tabMenu.tabIndex];
            if (tab) { void navigator.clipboard.writeText(tab.title); setStatus("スレタイをコピーしました"); }
            setTabMenu(null);
          }}>スレタイをコピー</button>
          <button onClick={() => {
            const tab = threadTabs[tabMenu.tabIndex];
            if (tab) { void navigator.clipboard.writeText(tab.threadUrl); setStatus("スレURLをコピーしました"); }
            setTabMenu(null);
          }}>スレURLをコピー</button>
          <button onClick={() => {
            const tab = threadTabs[tabMenu.tabIndex];
            if (tab) { void navigator.clipboard.writeText(`${tab.title}\n${tab.threadUrl}`); setStatus("スレタイとURLをコピーしました"); }
            setTabMenu(null);
          }}>スレタイとURLをコピー</button>
          <button
            onClick={() => void copyWholeThread()}
            disabled={tabMenu.tabIndex !== activeTabIndex}
            title={tabMenu.tabIndex !== activeTabIndex ? "アクティブなタブのみコピー可能" : ""}
          >スレ全体をコピー</button>
          <button onClick={() => {
            const tab = threadTabs[tabMenu.tabIndex];
            if (tab) {
              const boardUrl = getBoardUrlFromThreadUrl(tab.threadUrl);
              if (showCachedOnly) { setShowCachedOnly(false); setCachedThreadList([]); }
              if (showThreadSearchOnly) exitThreadSearch();
              setShowFavoritesOnly(false);
              setShowRecentOpenedOnly(false);
              setShowRecentPostedOnly(false);
              setSelectedBoard(boardUrl.split("/").filter(Boolean).pop() || "");
              lastBoardUrlRef.current = boardUrl;
              setSelectedBoardUrl(boardUrl);
              setLocationInput(boardUrl);
              setThreadUrl(boardUrl);
              if (threadPaneAutoToggle) setThreadPaneHidden(false);
              void fetchThreadListFromCurrent(boardUrl);
            }
            setTabMenu(null);
          }}>スレ一覧を更新</button>
          <button onClick={() => {
            const tab = threadTabs[tabMenu.tabIndex];
            if (tab) purgeThreadCache(tab.threadUrl);
            setTabMenu(null);
          }}>キャッシュから削除</button>
        </div>
      )}
      {watchoiMenu && (
        <div ref={watchoiMenuRef} className="thread-menu" style={{ left: watchoiMenu.x, top: watchoiMenu.y }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => { addNgEntry("names", watchoiMenu.watchoi); setWatchoiMenu(null); }}>ワッチョイをNG</button>
          {(() => {
            // ワッチョイコードを取り出す — IP表示板 (例 "ワッチョイ bfcf-6QSn [101.128.161.32]") では
            // 末尾トークンがIPになるため、空白区切りではなく xxxx-yyyy 形式を正規表現で探す
            const codeMatch = watchoiMenu.watchoi.match(/(?:^|\s)([0-9A-Za-z]+-[0-9A-Za-z+/-]+)(?=\s|$)/);
            const code = codeMatch ? codeMatch[1] : "";
            const parts = code.split("-");
            if (parts.length >= 2) {
              const front = parts[0];
              const back = parts.slice(1).join("-");
              return (<>
                <button onClick={() => { addNgEntry("names", front); setWatchoiMenu(null); }}>ワッチョイ前半をNG（{front}）</button>
                <button onClick={() => { addNgEntry("names", back); setWatchoiMenu(null); }}>ワッチョイ後半をNG（{back}）</button>
              </>);
            }
            return null;
          })()}
          <button onClick={() => { void navigator.clipboard.writeText(watchoiMenu.watchoi); setStatus("ワッチョイをコピーしました"); setWatchoiMenu(null); }}>ワッチョイをコピー</button>
          <button onClick={() => { if (responseSearchMode !== "filter") { rememberResponseFilterOrigin(); changeResponseSearchMode("filter"); } if (!responseNavBarVisible) setResponseNavBarForced(true); setResponseSearchQueryTracked(watchoiMenu.watchoi); addSearchHistory("response", watchoiMenu.watchoi); setStatus(`ワッチョイでレス抽出: ${watchoiMenu.watchoi}`); setWatchoiMenu(null); }}>このワッチョイでレス抽出</button>
        </div>
      )}
      {idMenu && (
        <div ref={idMenuRef} className="thread-menu" style={{ left: idMenu.x, top: idMenu.y, zIndex: idMenu.z }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => { void navigator.clipboard.writeText(`ID:${idMenu.id}`); setStatus("IDをコピーしました"); setIdMenu(null); }}>このIDをコピー</button>
          <button onClick={() => { addNgEntry("ids", idMenu.id); setIdMenu(null); }}>NGIDに追加</button>
          <button onClick={() => { addHighlightEntry("ids", idMenu.id); setIdMenu(null); }}>IDをハイライト</button>
        </div>
      )}
      {beMenu && (
        <div ref={beMenuRef} className="thread-menu" style={{ left: beMenu.x, top: beMenu.y }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => {
            const url = `https://be.5ch.io/user/${beMenu.beNumber}`;
            if (isTauriRuntime()) {
              void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
            } else {
              window.open(url, "_blank");
            }
            setBeMenu(null);
          }}>ブラウザで開く</button>
          <button onClick={() => {
            const query = beMenu.beNumber;
            setThreadSearchQuery(query);
            addSearchHistory("thread", query);
            setStatus(`BEでスレ一覧抽出: ${query}`);
            setBeMenu(null);
          }}>このBEでスレ抽出</button>
          <button onClick={() => {
            addNgEntry("thread_words", beMenu.beNumber);
            setBeMenu(null);
          }}>このBEをスレタイNGに追加</button>
          <button onClick={() => {
            const url = `https://ame.hacca.jp/sasss/log-be2.cgi?i=${beMenu.beNumber}`;
            if (isTauriRuntime()) {
              void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
            } else {
              window.open(url, "_blank");
            }
            setBeMenu(null);
          }}>スレ立て履歴を表示</button>
        </div>
      )}
      {recentThreadMenu && (
        <div ref={recentThreadMenuRef} className="thread-menu recent-thread-menu" style={{ left: recentThreadMenu.x, top: recentThreadMenu.y }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => {
            if (recentThreadMenu.kind === "opened") {
              removeRecentOpenedThread(recentThreadMenu.threadUrl);
              setStatus(`履歴から削除: ${recentThreadMenu.title}`);
            } else {
              removeRecentPostedThread(recentThreadMenu.threadUrl);
              setStatus(`書き込み履歴から削除: ${recentThreadMenu.title}`);
            }
            setRecentThreadMenu(null);
          }}>{recentThreadMenu.kind === "opened" ? "履歴から削除" : "書き込み履歴から削除"}</button>
        </div>
      )}
      {searchHistoryMenu && (
        <div ref={searchHistoryMenuRef} className="thread-menu" style={{ left: searchHistoryMenu.x, top: searchHistoryMenu.y }} onClick={(e) => e.stopPropagation()}>
          <button onClick={() => { removeSearchHistory(searchHistoryMenu.type, searchHistoryMenu.word); setSearchHistoryMenu(null); }}>削除</button>
        </div>
      )}
      {anchorPopup && (() => {
        // スレッド窓で見えないレスはポップアップにも出さない (>>N で覗けていた)
        const popupResps = anchorPopup.responseIds
          .filter((id) => !isResponseDisplayHidden(id))
          .map((id) => responseItems.find((r) => r.id === id))
          .filter(Boolean) as typeof responseItems;
        if (popupResps.length === 0) return null;
        const { flipUp, maxHeight } = fitPopupVertically(anchorPopup.y, anchorPopup.anchorTop - 1, 300);
        const posStyle = flipUp
          ? { left: anchorPopup.x, bottom: window.innerHeight - anchorPopup.anchorTop + 1, maxHeight }
          : { left: anchorPopup.x, top: anchorPopup.y, maxHeight };
        return (
          <div
            className="anchor-popup"
            data-popup-z={anchorPopup.z ?? 0}
            style={{ ...posStyle, zIndex: anchorPopup.z, '--fs-delta': `${responsesFontSize - 12}px` } as unknown as React.CSSProperties}
            onMouseEnter={() => {
              if (isTouchMode()) return;
              if (anchorPopupCloseTimer.current) {
                clearTimeout(anchorPopupCloseTimer.current);
                anchorPopupCloseTimer.current = null;
              }
            }}
            onMouseLeave={(ev) => {
              if (isTouchMode()) return;
              const next = ev.relatedTarget as HTMLElement | null;
              if (trimPopupsOnLeave(next, anchorPopup.z ?? 0)) return;
              if (anchorPopupCloseTimer.current) clearTimeout(anchorPopupCloseTimer.current);
              anchorPopupCloseTimer.current = setTimeout(() => {
                setAnchorPopup(null);
                setNestedPopups([]);
                anchorPopupCloseTimer.current = null;
              }, 80);
            }}
            onMouseOver={(ev) => handlePopupChainOver(ev)}
            onMouseOut={(ev) => handlePopupChainOut(ev)}
            onClick={(ev) => handlePopupChainClick(ev)}
            onMouseMove={handlePopupImageHover}
          >
            <div className="anchor-popup-scroll">
              {touchMode && renderPopupTouchBar()}
              {popupResps.map((popupResp) => (
                <div key={popupResp.id}>
                  {renderPopupHeader(popupResp)}
                  {renderPopupBody(popupResp)}
                </div>
              ))}
            </div>
          </div>
        );
      })()}
      {backRefPopup && (() => {
        const refs = backRefPopup.responseIds.filter((id) => !isResponseDisplayHidden(id));
        if (refs.length === 0) return null;
        // 従来は常に ▼N の上に出していたが、▼N が画面上部にあると参照数ぶんの高さが上にはみ出して見えなかった。
        const { flipUp: brFlipUp, maxHeight: brMaxHeight } = fitPopupVertically(backRefPopup.anchorBottom + 1, backRefPopup.y, 360);
        const brWidth = Math.min(680, window.innerWidth - 24);
        const brLeft = Math.max(8, Math.min(backRefPopup.x, window.innerWidth - brWidth - 8));
        const brPosStyle = brFlipUp
          ? { left: brLeft, bottom: window.innerHeight - backRefPopup.y, maxHeight: brMaxHeight }
          : { left: brLeft, top: backRefPopup.anchorBottom + 1, maxHeight: brMaxHeight };
        return (
          <div
            className="anchor-popup back-ref-popup"
            data-popup-z={backRefPopup.z ?? 0}
            style={{ ...brPosStyle, zIndex: backRefPopup.z, '--fs-delta': `${responsesFontSize - 12}px` } as unknown as React.CSSProperties}
            onMouseEnter={() => {
              if (isTouchMode()) return;
              if (anchorPopupCloseTimer.current) {
                clearTimeout(anchorPopupCloseTimer.current);
                anchorPopupCloseTimer.current = null;
              }
            }}
            onMouseLeave={(ev) => {
              if (isTouchMode()) return;
              const next = ev.relatedTarget as HTMLElement | null;
              if (trimPopupsOnLeave(next, backRefPopup.z ?? 0)) return;
              setBackRefPopup(null);
              setNestedPopups([]);
            }}
            onMouseOver={(ev) => handlePopupChainOver(ev)}
            onMouseOut={(ev) => handlePopupChainOut(ev)}
            onClick={(ev) => handlePopupChainClick(ev)}
            onMouseMove={handlePopupImageHover}
          >
            <div className="anchor-popup-scroll">
              {touchMode && renderPopupTouchBar()}
              {refs.map((refNo) => {
                const refResp = responseItems.find((r) => r.id === refNo);
                if (!refResp) return null;
                return (
                  <div key={refNo} className="back-ref-popup-item">
                    {renderPopupHeader(refResp)}
                    {renderPopupBody(refResp)}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}
      {treePopup && (() => {
        const { rows, truncated } = replyTreeOf(treePopup.focusNo);
        if (rows.length === 0) return null;
        const { flipUp, maxHeight } = fitPopupVertically(treePopup.anchorBottom + 1, treePopup.anchorTop - 1, 560);
        const width = Math.min(760, window.innerWidth - 24);
        const left = Math.max(8, Math.min(treePopup.x, window.innerWidth - width - 8));
        const posStyle = flipUp
          ? { left, width, bottom: window.innerHeight - treePopup.anchorTop + 1, maxHeight }
          : { left, width, top: treePopup.anchorBottom + 1, maxHeight };
        return (
          <div
            className="anchor-popup reply-tree-popup"
            data-popup-z={treePopup.z}
            style={{ ...posStyle, zIndex: treePopup.z, '--fs-delta': `${responsesFontSize - 12}px` } as unknown as React.CSSProperties}
            onMouseEnter={(ev) => {
              if (isTouchMode()) return;
              // 本文のホバーで出たポップアップから外れてここへ入ると、本文側は「ポップアップへ
              // 移った」とみなして閉じない。残らないように、ツリー以外をここで畳む。
              if (popupZOf(ev.relatedTarget as HTMLElement | null) !== null) return;
              setAnchorPopup(null);
              setBackRefPopup(null);
              setNestedPopups([]);
              setIdPopup(null);
            }}
            onMouseOver={(ev) => handlePopupChainOver(ev)}
            onMouseOut={(ev) => handlePopupChainOut(ev)}
            onClick={(ev) => handlePopupChainClick(ev)}
            onMouseMove={handlePopupImageHover}
          >
            <div className="anchor-popup-scroll" ref={treePopupScrollRef}>
              {touchMode && renderPopupTouchBar()}
              {rows.map(({ no, depth, focus }) => {
                const resp = responseItems.find((r) => r.id === no);
                if (!resp) return null;
                return (
                  <div
                    key={no}
                    className={`reply-tree-row${depth > 0 ? " reply-tree-child" : ""}${focus ? " reply-tree-focus" : ""}`}
                    data-tree-no={no}
                    data-tree-depth={depth}
                    style={{ marginLeft: depth * 18 }}
                  >
                    {renderPopupHeader(resp)}
                    {renderPopupBody(resp)}
                  </div>
                );
              })}
              {truncated && <div className="reply-tree-note">{REPLY_TREE_MAX_ROWS}件を超えたため、残りは省略しました</div>}
            </div>
          </div>
        );
      })()}
      {nestedPopups.map((np, i) => {
        const nestedResps = np.responseIds
          .filter((id) => !isResponseDisplayHidden(id))
          .map((id) => responseItems.find((r) => r.id === id))
          .filter(Boolean) as typeof responseItems;
        if (nestedResps.length === 0) return null;
        const { flipUp: nFlipUp, maxHeight: nMaxHeight } = fitPopupVertically(np.y + i * 8, np.anchorTop - 1 - i * 8, 300);
        const nPopupWidth = Math.min(620, window.innerWidth - 24);
        const nLeft = Math.max(8, Math.min(np.x + i * 8, window.innerWidth - nPopupWidth - 8));
        const nPosStyle = nFlipUp
          ? { left: nLeft, bottom: window.innerHeight - np.anchorTop + 1 + i * 8, maxHeight: nMaxHeight }
          : { left: nLeft, top: np.y + i * 8, maxHeight: nMaxHeight };
        return (
          <div
            key={`${np.responseIds[0]}-${i}`}
            className="anchor-popup nested-popup"
            data-popup-z={np.z ?? 0}
            style={{ ...nPosStyle, zIndex: np.z, '--fs-delta': `${responsesFontSize - 12}px` } as unknown as React.CSSProperties}
            onMouseEnter={() => {
              if (isTouchMode()) return;
              if (anchorPopupCloseTimer.current) {
                clearTimeout(anchorPopupCloseTimer.current);
                anchorPopupCloseTimer.current = null;
              }
            }}
            onMouseLeave={(ev) => {
              if (isTouchMode()) return;
              const next = ev.relatedTarget as HTMLElement | null;
              if (trimPopupsOnLeave(next, np.z ?? 0)) return;
              if (anchorPopupCloseTimer.current) clearTimeout(anchorPopupCloseTimer.current);
              anchorPopupCloseTimer.current = setTimeout(() => {
                setAnchorPopup(null);
                setBackRefPopup(null);
                setNestedPopups([]);
                anchorPopupCloseTimer.current = null;
              }, 80);
            }}
            onMouseOver={(ev) => handlePopupChainOver(ev, i)}
            onMouseOut={(ev) => handlePopupChainOut(ev, i)}
            onClick={(ev) => handlePopupChainClick(ev, i)}
            onMouseMove={handlePopupImageHover}
          >
            <div className="anchor-popup-scroll">
              {touchMode && renderPopupTouchBar()}
              {nestedResps.map((nestedResp) => (
                <div key={nestedResp.id}>
                  {renderPopupHeader(nestedResp)}
                  {renderPopupBody(nestedResp)}
                </div>
              ))}
            </div>
          </div>
        );
      })}
      {idPopup && (() => {
        const idResponses = responseItems.filter((r) => extractId(r.time) === idPopup.id && !isResponseDisplayHidden(r.id));
        const { flipUp: idFlipUp, maxHeight: idMaxHeight } = fitPopupVertically(idPopup.y, idPopup.anchorTop - 2, 360);
        const idPosStyle = idFlipUp
          ? { right: idPopup.right, bottom: window.innerHeight - idPopup.anchorTop + 2, maxHeight: idMaxHeight }
          : { right: idPopup.right, top: idPopup.y, maxHeight: idMaxHeight };
        return (
          <div
            className="id-popup"
            data-popup-z={idPopup.z ?? 0}
            style={{ ...idPosStyle, zIndex: idPopup.z, '--fs-delta': `${responsesFontSize - 12}px` } as unknown as React.CSSProperties}
            onMouseEnter={() => {
              if (idPopupCloseTimer.current) { clearTimeout(idPopupCloseTimer.current); idPopupCloseTimer.current = null; }
              // 親ポップアップのアンカーから ID ポップアップ (子) へ移ってきた場合、子を閉じる猶予タイマーを止める
              if (anchorPopupCloseTimer.current) { clearTimeout(anchorPopupCloseTimer.current); anchorPopupCloseTimer.current = null; }
            }}
            onMouseLeave={(ev) => {
              if (isTouchMode()) return;
              const next = ev.relatedTarget as HTMLElement | null;
              if (trimPopupsOnLeave(next, idPopup.z ?? 0)) return;
              idPopupCloseTimer.current = setTimeout(() => setIdPopup(null), 80);
            }}
            onMouseOver={(ev) => {
              if (isTouchMode()) return;
              const t = ev.target as HTMLElement;
              const a = t.closest<HTMLElement>(".anchor-ref");
              if (!a) return;
              const ids = getAnchorIds(a).filter((id) => responseItems.some((r) => r.id === id));
              if (ids.length > 0) {
                if (anchorPopupCloseTimer.current) { clearTimeout(anchorPopupCloseTimer.current); anchorPopupCloseTimer.current = null; }
                const rect = a.getBoundingClientRect();
                const popupWidth = Math.min(620, window.innerWidth - 24);
                const x = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8));
                setAnchorPopup({ x, y: rect.bottom + 1, anchorTop: rect.top, responseIds: ids, z: allocatePopupZ() });
              }
            }}
            onMouseOut={(ev) => {
              if (isTouchMode()) return;
              const t = ev.target as HTMLElement;
              if (!t.closest(".anchor-ref")) return;
              const next = ev.relatedTarget as HTMLElement | null;
              if (trimPopupsOnLeave(next, idPopup.z ?? 0)) return;
              if (anchorPopupCloseTimer.current) clearTimeout(anchorPopupCloseTimer.current);
              anchorPopupCloseTimer.current = setTimeout(() => {
                setAnchorPopup(null);
                setNestedPopups([]);
                anchorPopupCloseTimer.current = null;
              }, 80);
            }}
            onClick={(ev) => handlePopupChainClick(ev)}
            onMouseMove={handlePopupImageHover}
          >
            <div className="id-popup-header">
              ID:{idPopup.id} ({idResponses.length}件)
              {touchMode && (
                <>
                  <button
                    type="button"
                    className="popup-touch-menu"
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      const p = clampMenuPosition(rect.left, rect.bottom, 160, 56);
                      setIdMenu({ x: p.x, y: p.y, id: idPopup.id, z: allocatePopupZ() });
                    }}
                  >
                    メニュー
                  </button>
                  <button type="button" className="popup-touch-close" onClick={(e) => { e.stopPropagation(); closeAllPopups(); }}>
                    閉じる
                  </button>
                </>
              )}
            </div>
            <div className="id-popup-list">
              {idResponses.map((r) => {
                const replyCount = displayBackRefMap.get(r.id)?.length ?? 0;
                return (
                <div
                  key={r.id}
                  className="id-popup-item"
                  onClick={() => { selectResponseAndScroll(r.id); setIdPopup(null); }}
                >
                  <span
                    className="response-viewer-no"
                    onClick={(e) => onResponseNoClick(e, r.id, { fromPopup: true })}
                  >{r.id}</span>
                  {replyCount > 0 && (
                    <span className="id-popup-reply-count" title={`${replyCount}件のレスがついています`}>▼{replyCount}</span>
                  )}
                  {isAboneMasked(r.id)
                    ? <span className="id-popup-text abone-body">{ABONE_TEXT}</span>
                    : <span className="id-popup-text" dangerouslySetInnerHTML={renderResponseBody(r.text, { youtubeThumbs: youtubeThumbsEnabled, thumbAutoLoad: thumbAutoLoadEnabled, knownIds: idCountMap, idColor: idColorEnabled, darkMode, imgurAlbums, imgurAlbumsRevealed })} />}
                </div>
                );
              })}
            </div>
          </div>
        );
      })()}
      {aboutOpen && (
        <div className="lightbox-overlay" onClick={closeAboutDialog}>
          <div className="settings-panel" onClick={(e) => e.stopPropagation()} style={{ width: 360, textAlign: "center" }}>
            <header className="settings-header">
              <strong>バージョン情報</strong>
              <button onClick={closeAboutDialog}>閉じる</button>
            </header>
            <div style={{ padding: "24px 16px", display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
              <img src="/icon.png" alt="Ember" style={{ width: 64, height: 64 }} />
              <div style={{ fontSize: "1.3em", fontWeight: "bold" }}>Ember</div>
              <div style={{ color: "var(--sub)" }}>v{currentVersion}</div>
              <div style={{ fontSize: "0.85em", color: "var(--sub)", lineHeight: 1.6 }}>
                5ch専用ブラウザ<br />
                Runtime: {runtimeState}<br />
                BE: {beState} / UPLIFT: {roninState}
              </div>
              <div style={{ fontSize: "0.85em", color: updateResult?.hasUpdate ? "#cc3300" : "var(--sub)", marginTop: 4 }}>
                {updateProbe === "running..." ? "更新確認中..." : updateResult ? (updateResult.hasUpdate ? `新しいバージョンがあります: v${updateResult.latestVersion}` : `最新版です (v${currentVersion})`) : ""}
              </div>
              {/* Windows は ZIP に同梱した updater.exe を開く。Linux 版には同梱していない */}
              {updateResult?.hasUpdate && !isMacPlatform && !isLinuxPlatform && isTauriRuntime() && (
                <button
                  className="about-updater-button"
                  onClick={() => void launchBundledUpdater()}
                  title="同梱のアップデータを開きます。確認のうえ Ember を終了し、最新版に入れ替えます"
                  style={{ marginTop: 4 }}
                >
                  更新する
                </button>
              )}
              {isMacPlatform && isTauriRuntime() && (
                <button
                  className="about-updater-button"
                  onClick={() => void launchBundledUpdater()}
                  title="同梱のアップデータを開きます。最新版があれば確認のうえ入れ替えます"
                  style={{ marginTop: 4 }}
                >
                  アップデートを確認
                </button>
              )}
              {updateResult?.hasUpdate && (
                <button onClick={openDownloadPage} style={{ marginTop: 4 }}>
                  ダウンロードページを開く
                </button>
              )}
              <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                <button
                  onClick={() => {
                    const url = LANDING_PAGE_URL;
                    if (isTauriRuntime()) {
                      void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
                    } else {
                      window.open(url, "_blank");
                    }
                  }}
                >
                  公式サイト
                </button>
                <button
                  onClick={() => {
                    const url = BUY_ME_A_COFFEE_URL;
                    if (isTauriRuntime()) {
                      void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
                    } else {
                      window.open(url, "_blank");
                    }
                  }}
                >
                  Buy me a coffee
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {shortcutsOpen && (
        <div className="lightbox-overlay" onClick={() => setShortcutsOpen(false)}>
          <div className="shortcuts-panel" onClick={(e) => e.stopPropagation()}>
            <header className="shortcuts-header">
              <strong>ショートカット一覧</strong>
              <button onClick={() => setShortcutsOpen(false)}>閉じる</button>
            </header>
            <div className="shortcuts-body">
              <p className="shortcuts-note">チェックを外すとそのショートカットを無効にできます (誤爆しやすいものだけ切替可)。ダブルクリックは動作も選べます。</p>
              {([
                ["Ctrl+W", "選択スレを閉じる"],
                ["Ctrl+Shift+T", "閉じたタブを再度開く"],
                ["Ctrl+Shift+R", "スレ一覧を再取得"],
                ["Ctrl+Alt+R", "開いているタブを1つずつ順番に更新 (全タブ更新)"],
                ["Ctrl+Alt+/", "次のスレへ切替"],
                ["Ctrl+Tab", "次のタブ"],
                ["Ctrl+Shift+Tab", "前のタブ"],
                ["Ctrl+←/→", "左右のタブへ切替"],
                ["Ctrl+↑/↓", "スレ選択の上下移動"],
                ["Ctrl+Shift+↑/↓", "レス選択の上下移動"],
                ["Ctrl+Alt+←/→", "スレペイン幅の調整"],
                ["Ctrl+Alt+↑/↓", "レス分割比の調整"],
                ["Ctrl+F", "検索欄へフォーカス (レスナビバーを隠していても出す)"],
                ["Ctrl+E", "書き込みウィンドウを開く"],
                ["Ctrl+1", "ツールバーの表示/非表示"],
                ["Ctrl+2", "レスナビバーの表示/非表示"],
                ["Ctrl+3", "ステータスバーの表示/非表示"],
                ["Ctrl+4", "スレタブバーの表示/非表示"],
                ["R", "選択レスを引用して書き込み", "key-r-quote"],
                ["F / Shift+F", "選択した文字でジャンプ検索 / 検索中は F で次の一致へ (Shift+F で前へ)", "key-f-search"],
                ["G (文字を選択中)", "選択した文字を Google で検索 (ブラウザで開く)", "key-g-websearch"],
                ["N (文字を選択中)", "選択した文字を NG ワードに追加 (NG パネルの「登録時の既定」の動作で登録)", "key-n-ng"],
                ["H (文字を選択中)", "選択した文字をハイライトのワードに追加", "key-h-highlight"],
                ["A", "オートスクロールのオン/オフ", "key-a-autoscroll"],
                ["←/→", "← 選択レスが参照しているレス / → 選択レスを参照しているレス をポップアップ", "key-arrow-refs"],
                ["Backspace / Delete", "スレ一覧に戻る (設定「マウスの戻るボタン / Backspace・Delete キーでスレ一覧に戻る」が有効なとき)", "key-delete-back"],
                ["Escape", "ポップアップ/ライトボックス/ダイアログを閉じる"],
                ["ダブルクリック (レス行)", "引用して書き込み", "dblclick-quote"],
              ] as [string, string, ToggleableShortcutId?][]).map(([key, desc, toggleId]) => (
                <div key={key} className={`shortcut-row${toggleId && disabledShortcuts.includes(toggleId) ? " shortcut-disabled" : ""}`}>
                  {toggleId ? (
                    <input
                      type="checkbox"
                      className="shortcut-toggle"
                      title="このショートカットを有効にする"
                      checked={!disabledShortcuts.includes(toggleId)}
                      onChange={(e) =>
                        setDisabledShortcuts((prev) =>
                          e.target.checked ? prev.filter((id) => id !== toggleId) : [...prev.filter((id) => id !== toggleId), toggleId]
                        )
                      }
                    />
                  ) : (
                    <span className="shortcut-toggle-spacer" />
                  )}
                  <kbd>{key}</kbd>
                  {toggleId === "dblclick-quote" ? (
                    <select
                      className="shortcut-action-select"
                      title="ダブルクリックしたときの動作"
                      value={dblClickAction}
                      disabled={disabledShortcuts.includes("dblclick-quote")}
                      onChange={(e) => setDblClickAction(e.target.value as DblClickAction)}
                    >
                      <option value="quote">引用して書き込み</option>
                      <option value="read-marker">ここまで読んだに設定</option>
                    </select>
                  ) : (
                    <span>{desc}</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {gestureListOpen && (
        <div className="lightbox-overlay gesture-config-overlay" onClick={() => setGestureListOpen(false)}>
          <div className="shortcuts-panel gesture-config-panel" onClick={(e) => e.stopPropagation()}>
            <header className="shortcuts-header">
              <strong>マウスジェスチャ設定</strong>
              <button onClick={() => setGestureListOpen(false)}>閉じる</button>
            </header>
            <div className="shortcuts-body">
              <label className="gesture-config-enable">
                <input type="checkbox" checked={mouseGestureEnabled} onChange={(e) => setMouseGestureEnabled(e.target.checked)} />
                <span>マウスジェスチャを有効にする</span>
              </label>
              <p style={{ margin: "0 0 8px", fontSize: 11, color: "var(--sub)" }}>右クリックを押しながらドラッグで発動。各ジェスチャに割り当てる動作を選べます。</p>
              {GESTURE_PATTERNS.map(({ key, label }) => (
                <div key={key} className="gesture-config-row">
                  <kbd>{label}</kbd>
                  <select
                    value={gestureBindings[key] ?? "none"}
                    onChange={(e) =>
                      setGestureBindings((prev) => ({ ...prev, [key]: e.target.value as GestureActionId }))
                    }
                  >
                    {GESTURE_ACTIONS.map((a) => (
                      <option key={a.id} value={a.id}>{a.label}</option>
                    ))}
                  </select>
                </div>
              ))}
              <div style={{ marginTop: 10, textAlign: "right" }}>
                <button onClick={() => setGestureBindings(DEFAULT_GESTURE_BINDINGS)}>デフォルトに戻す</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {threadColumnsOpen && (
        <div className="lightbox-overlay" onClick={() => setThreadColumnsOpen(false)}>
          <div className="settings-panel thread-columns-panel" onClick={(e) => e.stopPropagation()}>
            <header className="settings-header">
              <strong>カラム並べ替え</strong>
              <button onClick={() => setThreadColumnsOpen(false)}>閉じる</button>
            </header>
            <div className="thread-columns-body">
              {threadColOrderDraft.map((colKey, index) => (
                <div key={colKey} className="thread-columns-row">
                  <span className="thread-columns-handle">{index + 1}.</span>
                  <span className="thread-columns-label">{THREAD_COL_LABELS[colKey]}</span>
                  <button onClick={() => moveThreadColumnDraft(index, -1)} disabled={index === 0}>上へ</button>
                  <button onClick={() => moveThreadColumnDraft(index, 1)} disabled={index === threadColOrderDraft.length - 1}>下へ</button>
                </div>
              ))}
            </div>
            <div className="thread-columns-actions">
              <button onClick={() => setThreadColOrderDraft([...DEFAULT_THREAD_COL_ORDER])}>標準に戻す</button>
              <div style={{ flex: 1 }} />
              <button onClick={() => setThreadColumnsOpen(false)}>キャンセル</button>
              <button
                onClick={() => {
                  setThreadColOrder(normalizeThreadColOrder(threadColOrderDraft));
                  setThreadColumnsOpen(false);
                }}
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}
      {settingsOpen && (
        <div className="lightbox-overlay" onClick={() => setSettingsOpen(false)}>
          <div className="settings-panel settings-panel-tabbed" onClick={(e) => e.stopPropagation()}>
            <header className="settings-header">
              <strong>設定</strong>
              <button onClick={() => setSettingsOpen(false)}>閉じる</button>
            </header>
            <div className="settings-tabs">
              <button className={settingsTab === "appearance" ? "active-toggle" : ""} onClick={() => setSettingsTab("appearance")}>外観</button>
              <button className={settingsTab === "layout" ? "active-toggle" : ""} onClick={() => setSettingsTab("layout")}>画面・操作</button>
              <button className={settingsTab === "lists" ? "active-toggle" : ""} onClick={() => setSettingsTab("lists")}>スレ一覧・レス</button>
              <button className={settingsTab === "media" ? "active-toggle" : ""} onClick={() => setSettingsTab("media")}>画像・リンク</button>
              <button className={settingsTab === "post" ? "active-toggle" : ""} onClick={() => setSettingsTab("post")}>書き込み</button>
              <button className={settingsTab === "account" ? "active-toggle" : ""} onClick={() => setSettingsTab("account")}>アカウント・データ</button>
            </div>
            <div className="settings-body">
              {settingsTab === "appearance" && (<>
              <fieldset>
                <legend>テーマ</legend>
                <label className="settings-row">
                  <span>テーマ</span>
                  <select value={darkMode ? "dark" : "light"} onChange={(e) => setDarkMode(e.target.value === "dark")}>
                    <option value="light">ライト</option>
                    <option value="dark">ダーク</option>
                  </select>
                </label>
                <label className="settings-row">
                  <span>UI サイズ</span>
                  <select className="ui-zoom-select" value={String(uiZoom)} onChange={(e) => setUiZoom(Number(e.target.value))}>
                    {UI_ZOOM_OPTIONS.map((o) => (
                      <option key={o.value} value={String(o.value)}>{o.label}</option>
                    ))}
                  </select>
                </label>
                <label className="settings-row">
                  <span>ガラス効果</span>
                  <select
                    value={!glassMode ? "off" : glassUltraLite ? "ultra" : glassLite ? "lite" : "full"}
                    onChange={(e) => {
                      const v = e.target.value;
                      setGlassMode(v !== "off");
                      setGlassUltraLite(v === "ultra");
                      setGlassLite(v === "lite");
                    }}
                  >
                    <option value="off">オフ</option>
                    <option value="ultra">ウルトラ軽量</option>
                    <option value="lite">軽量</option>
                    <option value="full">フル</option>
                  </select>
                </label>
                <label className="settings-row">
                  <span>タブ幅</span>
                  <select
                    className="tab-width-select"
                    value={tabWidth}
                    onChange={(e) => setTabWidth(e.target.value as TabWidthPref)}
                  >
                    {TAB_WIDTH_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                  <span className="settings-hint">「狭い」はタブの文字と枠を詰めて、一度に見えるタブを増やします</span>
                </label>
                <label className="settings-row">
                  <input
                    className="tab-uniform-width-toggle"
                    type="checkbox"
                    checked={tabUniformWidth}
                    onChange={(e) => setTabUniformWidth(e.target.checked)}
                  />
                  <span title="タブの幅をスレタイの長さによらず固定します。プロポーショナルフォント (MS P ゴシックなど) でタブの切れ目がずれるのを防ぎます">タブ幅を揃える</span>
                  <span className="settings-hint">多段表示でタブの右端が縦に揃います。長いスレタイは途中で切れます</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={tabMultiRow} onChange={(e) => setTabMultiRow(e.target.checked)} />
                  <span title={`オンにするとタブバーを折り返して複数段に並べます。段数はタブバーの下端のドラッグで ${MIN_TAB_ROWS}〜${MAX_TAB_ROWS} 段に変えられます`}>タブを多段で表示する</span>
                  <span className="settings-hint">横スクロールせずに開いているタブを見渡せます。段数は下端のドラッグで変更</span>
                </label>
              </fieldset>
              <fieldset>
                <legend>文字</legend>
                <label className="settings-row">
                  <span>フォント</span>
                  <select className="font-family-select" value={fontFamily} onChange={(e) => setFontFamily(e.target.value)}>
                    <option value="">デフォルト</option>
                    {FONT_OPTIONS.map((f) => (
                      <option key={f.value} value={f.value}>{f.label}</option>
                    ))}
                    {/* 別の OS で保存した設定も選択肢として残す。消すと select が空欄になり、
                        次に何か触った拍子に設定が黙って別の値へ書き換わる。 */}
                    {fontFamily && !FONT_OPTIONS.some((f) => f.value === fontFamily) ? (
                      <option value={fontFamily}>{`その他 (${fontFamily})`}</option>
                    ) : null}
                  </select>
                </label>
                <label className="settings-row">
                  <span title="MacType のような常駐ソフトは WebView2 に効かないので、文字の輪郭を少しだけ太らせます">文字を太くする</span>
                  <select className="text-thicken-select" value={String(textThicken)} onChange={(e) => setTextThicken(Number(e.target.value))}>
                    <option value="0">オフ</option>
                    <option value="0.15">少し太く</option>
                    <option value="0.3">しっかり太く</option>
                  </select>
                </label>
                <label className="settings-row">
                  <span>文字サイズ (板)</span>
                  <input type="number" className="boards-font-size-input" value={boardsFontSize} min={PANE_FONT_SIZE_MIN} max={PANE_FONT_SIZE_MAX} onChange={(e) => setBoardsFontSize(sanitizePaneFontSize(e.target.value))} />
                </label>
                <label className="settings-row">
                  <span>文字サイズ (スレ)</span>
                  <input type="number" className="threads-font-size-input" value={threadsFontSize} min={PANE_FONT_SIZE_MIN} max={PANE_FONT_SIZE_MAX} onChange={(e) => setThreadsFontSize(sanitizePaneFontSize(e.target.value))} />
                </label>
                <label className="settings-row">
                  <span>文字サイズ (レス)</span>
                  <input type="number" className="responses-font-size-input" value={responsesFontSize} min={PANE_FONT_SIZE_MIN} max={PANE_FONT_SIZE_MAX} onChange={(e) => setResponsesFontSize(sanitizePaneFontSize(e.target.value))} />
                </label>
                <label className="settings-row">
                  <span>文字サイズ (タブ)</span>
                  <input type="number" className="tab-font-size-input" value={tabFontSize} min={8} max={20} onChange={(e) => setTabFontSize(clamp(Math.round(Number(e.target.value) || 11), 8, 20))} />
                  <span className="settings-hint">スレタブだけの文字サイズ。タブの高さと多段の段の高さも一緒に伸びます</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={idColorEnabled} onChange={(e) => setIdColorEnabled(e.target.checked)} />
                  <span title="オフにすると ID を色分けせず、控えめな灰色で表示します">ID を色分けして表示する</span>
                  <span className="settings-hint">オフにすると ID が灰色になります。自分でハイライトした ID の色は残ります</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" className="response-hover-highlight-toggle" checked={responseHoverHighlightEnabled} onChange={(e) => setResponseHoverHighlightEnabled(e.target.checked)} />
                  <span title="オフにするとマウスが乗ったレスの背景色が変わらなくなります">マウスが乗ったレスを薄く色付けする</span>
                  <span className="settings-hint">レス欄でマウスを動かすたびに背景がチカチカするのが気になるときはオフにしてください</span>
                </label>
              </fieldset>
              </>)}
              {settingsTab === "layout" && (<>
              <fieldset>
                <legend>バーの表示</legend>
                <label className="settings-row">
                  <input type="checkbox" checked={toolBarVisible} onChange={(e) => setToolBarVisible(e.target.checked)} />
                  <span>ツールバー</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={responseNavBarVisible} onChange={(e) => setResponseNavBarVisible(e.target.checked)} />
                  <span>レスナビバー</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={tabBarVisible} onChange={(e) => { setTabList(null); setTabBarVisible(e.target.checked); }} />
                  <span>スレタブバー</span>
                  <span className="settings-hint">Ctrl+4 で切替。隠している間はタブのロックを掛け外しできません</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={statusBarVisible} onChange={(e) => setStatusBarVisible(e.target.checked)} />
                  <span>ステータスバー</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={showBoardButtons} onChange={(e) => setShowBoardButtons(e.target.checked)} />
                  <span>板ボタンバー</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={favBoardButtonEnabled} onChange={(e) => setFavBoardButtonEnabled(e.target.checked)} />
                  <span>板ボタンバーに「お気に入り」を表示</span>
                  <span className="settings-hint">お気に入りスレ一覧を板のように開くボタン</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={composeDocked} onChange={(e) => { setComposeDocked(e.target.checked); if (e.target.checked) setResponsePaneHidden(false); }} />
                  <span title="オフのときは書き込み欄を独立した窓として浮かせます">書き込み欄をレス本文の下に固定</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={composeOpenOnStartup} disabled={!composeDocked} onChange={(e) => setComposeOpenOnStartup(e.target.checked)} />
                  <span>起動時に書き込み欄を開いておく</span>
                  <span className="settings-hint">固定しているときだけ。起動後に最初にスレを開いたときに開きます</span>
                </label>
              </fieldset>
              <fieldset>
                <legend>ウィンドウ・操作</legend>
                <label className="settings-row">
                  <input type="checkbox" checked={alwaysOnTop} onChange={(e) => setAlwaysOnTop(e.target.checked)} />
                  <span>ウィンドウを最前面に固定</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={threadPaneAutoToggle} onChange={(e) => setThreadPaneAutoToggle(e.target.checked)} />
                  <span title="板を選ぶとスレ一覧が出て、スレを開くかレスペインを触ると隠れます">スレ一覧を自動で開閉する</span>
                </label>
                <label className="settings-row settings-row-hint-below">
                  <input type="checkbox" checked={threadPaneBackRestore} disabled={!threadPaneAutoToggle} onChange={(e) => setThreadPaneBackRestore(e.target.checked)} />
                  <span title="自動開閉で隠れたスレ一覧を、マウスの戻るボタンか Backspace / Delete キーで出し直します。スレッド窓は畳みます">マウスの戻るボタン / Backspace・Delete キーでスレ一覧に戻る</span>
                  <span className="settings-hint">自動開閉が有効なときだけ</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={restoreSession} onChange={(e) => setRestoreSession(e.target.checked)} />
                  <span title="スレ一覧フィルタ (お気に入り / 最近開いた / 最近書き込んだ) の選択状態も復元します">起動時に前回のタブ・板・スレ一覧フィルタを復元</span>
                </label>
                <label className="settings-row">
                  <span>タッチ操作</span>
                  <select
                    className="touch-mode-select"
                    value={touchModePref}
                    onChange={(e) => setTouchModePref(e.target.value as TouchModePref)}
                  >
                    {TOUCH_MODE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={mouseGestureEnabled} onChange={(e) => setMouseGestureEnabled(e.target.checked)} />
                  <span>マウスジェスチャ</span>
                  <button type="button" className="gesture-config-open-btn" onClick={() => setGestureListOpen(true)}>ジェスチャ割り当て…</button>
                </label>
              </fieldset>
              </>)}
              {settingsTab === "lists" && (<>
              <fieldset>
                <legend>スレ一覧</legend>
                <label className="settings-row">
                  <span>自動更新間隔 (秒)</span>
                  <input type="number" value={autoRefreshInterval} min={10} max={600} onChange={(e) => setAutoRefreshInterval(Number(e.target.value))} />
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={autoRefreshPersistEnabled} onChange={(e) => setAutoRefreshPersistEnabled(e.target.checked)} />
                  <span>「自動更新」のオン/オフを再起動後も保持</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={keepSortOnRefresh} onChange={(e) => setKeepSortOnRefresh(e.target.checked)} />
                  <span>スレ一覧の更新時にソートを維持</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={threadSortPersistEnabled} onChange={(e) => setThreadSortPersistEnabled(e.target.checked)} />
                  <span>スレ一覧のソートを板ごとに記憶</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={threadAgeColorEnabled} onChange={(e) => setThreadAgeColorEnabled(e.target.checked)} />
                  <span>スレ一覧を経過時間で色分け</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={titleClickRefresh} onChange={(e) => setTitleClickRefresh(e.target.checked)} />
                  <span>スレタイクリックでスレ一覧を更新</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={wheelRowScrollEnabled} onChange={(e) => setWheelRowScrollEnabled(e.target.checked)} />
                  <span title="OFF のときは OS 既定のスクロール量。ON にするとホイール1段で指定行数だけ動き、スレ一覧を狭くしても表示行数を超えて飛びません">スレ一覧のホイールスクロールを行単位にする</span>
                </label>
                {wheelRowScrollEnabled && (
                  <label className="settings-row">
                    <span>ホイール1段あたりの行数 (スレ一覧)</span>
                    <input type="number" value={wheelScrollRows} min={1} max={20} onChange={(e) => setWheelScrollRows(Math.max(1, Math.min(20, Math.round(Number(e.target.value) || 3))))} />
                  </label>
                )}
              </fieldset>
              <fieldset>
                <legend>レスの表示</legend>
                <label className="settings-row">
                  <input type="checkbox" checked={responseMetaInline} onChange={(e) => setResponseMetaInline(e.target.checked)} />
                  <span title="オフのときはレスペインの右端に寄せます">日付・IDを名前の隣に表示</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={showResponseMail} onChange={(e) => setShowResponseMail(e.target.checked)} />
                  <span title="過去ログ表示ではメール欄を取得できないため出ません">メール欄 (sage など) を名前の隣に表示</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={responseBodyBottomPad} onChange={(e) => setResponseBodyBottomPad(e.target.checked)} />
                  <span>レス本文の末尾に空行を追加</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={collapseLongEnabled} onChange={(e) => setCollapseLongEnabled(e.target.checked)} />
                  <span title="しきい値を超えたレスは先頭だけ表示し、「続きを読む」で全文を出します">長いレスを折りたたむ</span>
                </label>
                {collapseLongEnabled && (
                  <>
                    <label className="settings-row settings-sub-row">
                      <span>折りたたむ行数</span>
                      <input type="number" value={collapseLongLines} min={0} max={999} onChange={(e) => setCollapseLongLines(Math.max(0, Math.min(999, Math.round(Number(e.target.value) || 0))))} />
                      <span className="settings-hint">0 = 行数では判定しない</span>
                    </label>
                    <label className="settings-row settings-sub-row">
                      <span>折りたたむ文字数</span>
                      <input type="number" value={collapseLongChars} min={0} max={99999} onChange={(e) => setCollapseLongChars(Math.max(0, Math.min(99999, Math.round(Number(e.target.value) || 0))))} />
                      <span className="settings-hint">0 = 文字数では判定しない</span>
                    </label>
                    <label className="settings-row settings-sub-row">
                      <span>折りたたみ後の表示文字数</span>
                      <input type="number" value={collapsePreviewChars} min={0} max={99999} onChange={(e) => setCollapsePreviewChars(Math.max(0, Math.min(99999, Math.round(Number(e.target.value) || 0))))} />
                      <span className="settings-hint">0 = 文字数では省略しない (行数ぶん表示)</span>
                    </label>
                  </>
                )}
                <label className="settings-row">
                  <span>人気レスの被参照数しきい値</span>
                  <input type="number" value={hotResponseThreshold} min={1} max={999} onChange={(e) => setHotResponseThreshold(Math.max(1, Math.min(999, Number(e.target.value) || 1)))} />
                  <span className="settings-hint">レス欄の炎ボタンで、この数以上の &gt;&gt;N を受けたレスだけ表示</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={hotResponseRedEnabled} onChange={(e) => setHotResponseRedEnabled(e.target.checked)} />
                  <span>しきい値以上の ▼N を赤く表示</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={autoScrollToSelected} onChange={(e) => setAutoScrollToSelected(e.target.checked)} />
                  <span>レス選択時に自動スクロールして表示</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={jumpToNewOnRefresh} onChange={(e) => setJumpToNewOnRefresh(e.target.checked)} />
                  <span>更新で新着が届いたら新着レスへ移動</span>
                </label>
                <label className="settings-row">
                  <span>オートスクロール速度 (px/秒)</span>
                  <input type="number" value={autoScrollSpeed} min={5} max={500} onChange={(e) => setAutoScrollSpeed(Math.max(5, Math.min(500, Number(e.target.value) || 40)))} />
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={openAtReadMarker} onChange={(e) => { setOpenAtReadMarker(e.target.checked); openAtReadMarkerRef.current = e.target.checked; }} />
                  <span title="右クリックメニューの「ここまで読んだに設定」で付けた位置の次のレスから表示します。マーカーが無いスレは前回見ていた位置から開きます">スレを開いたとき「ここまで読んだ」の位置から表示</span>
                  <span className="settings-hint">同じタブに戻るときは直前の位置</span>
                </label>
              </fieldset>
              </>)}
              {settingsTab === "media" && (<>
              <fieldset>
                <legend>画像・リンク</legend>
                <label className="settings-row">
                  <input type="checkbox" checked={thumbAutoLoadEnabled} onChange={(e) => setThumbAutoLoadEnabled(e.target.checked)} />
                  <span title="オフにすると本文と画像一覧のサムネイルを自動で取得しません。プレースホルダをクリックしたときだけ読み込みます">サムネイルを自動で読み込む</span>
                  <span className="settings-hint">オフ = クリックするまで通信しない</span>
                </label>
                <label className="settings-row">
                  <span>画像サイズ制限 (KB)</span>
                  <input type="number" value={imageSizeLimit} min={0} max={99999} onChange={(e) => setImageSizeLimit(Number(e.target.value))} />
                  <span className="settings-hint">0 = 無制限</span>
                </label>
                <label className="settings-row">
                  <span>サムネイルサイズ (px)</span>
                  <input type="number" value={thumbSize} min={50} max={600} step={10} onChange={(e) => setThumbSize(Number(e.target.value))} />
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={thumbMaskEnabled} onChange={(e) => setThumbMaskEnabled(e.target.checked)} />
                  <span>サムネイルをマスク (ホバーで表示)</span>
                </label>
                {thumbMaskEnabled && (
                  <label className="settings-row settings-sub-row">
                    <span>マスク強度</span>
                    <input type="range" value={thumbMaskStrength} min={10} max={100} step={5} onChange={(e) => setThumbMaskStrength(Number(e.target.value))} />
                    <span>{thumbMaskStrength}%</span>
                  </label>
                )}
                <label className="settings-row">
                  <input type="checkbox" checked={thumbMaskForceOnStart} onChange={(e) => setThumbMaskForceOnStart(e.target.checked)} />
                  <span>起動時に必ずマスクを有効化</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={youtubeThumbsEnabled} onChange={(e) => setYoutubeThumbsEnabled(e.target.checked)} />
                  <span>YouTubeリンクのサムネイル表示</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={ogpCardsEnabled} onChange={(e) => setOgpCardsEnabled(e.target.checked)} />
                  <span>リンクをOGPカード表示（外部サイトへ通信します）</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={tweetCardsEnabled} onChange={(e) => setTweetCardsEnabled(e.target.checked)} />
                  <span>X（Twitter）のポストをカード表示（x.comへ通信します）</span>
                </label>
                {(ogpCardsEnabled || tweetCardsEnabled) && (
                  <div className="settings-row">
                    <button className="ogp-domain-settings-btn" onClick={() => { setSettingsOpen(false); setOgpDomainPanelOpen(true); }}>
                      通信先ドメインを設定（{ogpDomainFilters.allow.length}許可 / {ogpDomainFilters.block.length}ブロック）
                    </button>
                  </div>
                )}
                <label className="settings-row">
                  <input type="checkbox" checked={idPopupEnabled} onChange={(e) => { setIdPopupEnabled(e.target.checked); if (!e.target.checked) setIdPopup(null); }} />
                  <span>IDのマウスオーバーで同一IDのレスをポップアップ</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={hoverPreviewEnabled} onChange={(e) => setHoverPreviewEnabled(e.target.checked)} />
                  <span>画像ホバープレビュー</span>
                </label>
                <label className="settings-row">
                  <span>ホバープレビュー遅延 (ms)</span>
                  <input type="number" value={hoverPreviewDelay} min={0} max={2000} step={50} onChange={(e) => setHoverPreviewDelay(Number(e.target.value))} />
                  <span className="settings-hint">0 = 即時</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={hoverPreviewFitEnabled} onChange={(e) => setHoverPreviewFitEnabled(e.target.checked)} />
                  <span>プレビュー画像をウィンドウ内に収める</span>
                  <span className="settings-hint">オフ = 原寸 (縦長はスクロール、Ctrl+ホイールで拡縮)</span>
                </label>
              </fieldset>
              </>)}
              {settingsTab === "post" && (<>
              <fieldset>
                <legend>書き込み</legend>
                <label className="settings-row">
                  <span>送信ショートカット</span>
                  <select value={composeSubmitKey} onChange={(e) => setComposeSubmitKey(e.target.value as "shift" | "ctrl")}>
                    <option value="shift">Shift+Enter</option>
                    <option value="ctrl">Ctrl+Enter</option>
                  </select>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={composeSageDefault} onChange={(e) => setComposeSageDefault(e.target.checked)} />
                  <span>sage</span>
                  <span className="settings-hint">書き込み欄を開いたときの初期状態</span>
                </label>
                <label className="settings-row">
                  <input
                    type="checkbox"
                    checked={composeForgetName}
                    onChange={(e) => {
                      setComposeForgetName(e.target.checked);
                      if (e.target.checked) { setComposeName(""); setNewThreadName(""); }
                    }}
                  />
                  <span>名前を記憶しない</span>
                  <span className="settings-hint">開くたびに名前欄を空にする</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={composeKeepDraft} onChange={(e) => setComposeKeepDraft(e.target.checked)} />
                  <span>閉じても本文を残す</span>
                  <span className="settings-hint">次に開いたとき書きかけの本文が残る。投稿するか本文をクリアすると消える</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={composeKeepOpenAfterPost} onChange={(e) => setComposeKeepOpenAfterPost(e.target.checked)} />
                  <span>書き込み後も閉じない</span>
                  <span className="settings-hint">投稿しても書き込み欄を開いたままにする。本文の下に固定しているときに開き直さずに済む</span>
                </label>
                <div className="settings-row">
                  <span>記憶した名前</span>
                  {nameClearArmed ? (
                    <>
                      <button type="button" onClick={() => { clearRememberedNames(); setNameClearArmed(false); setStatus("記憶した名前を削除しました"); setNameClearMsg("削除しました"); }}>本当に削除する</button>
                      <button type="button" onClick={() => setNameClearArmed(false)}>キャンセル</button>
                    </>
                  ) : (
                    <button type="button" onClick={() => setNameClearArmed(true)}>記憶した名前を削除</button>
                  )}
                  <span className="settings-hint">板ごとの名前・入力履歴・前回の名前をまとめて消す</span>
                </div>
                {nameClearMsg && <div className="settings-row"><span>{nameClearMsg}</span></div>}
                <label className="settings-row">
                  <span>書き込み文字サイズ</span>
                  <input type="number" value={composeFontSize} min={10} max={24} onChange={(e) => setComposeFontSize(Number(e.target.value))} />
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={typingConfettiEnabled} onChange={(e) => setTypingConfettiEnabled(e.target.checked)} />
                  <span>入力時コンフェティ</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" className="typing-combo-toggle" checked={typingComboEnabled} onChange={(e) => setTypingComboEnabled(e.target.checked)} />
                  <span>入力コンボ演出</span>
                  <span className="settings-hint">連続入力で COMBO とランク、節目で大きな演出。「好き」「草」などの語にも反応し、書き込み成功時にも出る</span>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={postLogEnabled} onChange={(e) => setPostLogEnabled(e.target.checked)} />
                  <span>書き込みログをテキストファイルに保存 (kakikomi.txt)</span>
                </label>
                <label className="settings-row">
                  <span>書き込みログ</span>
                  <button type="button" onClick={openKakikomiLog}>書き込みログを開く</button>
                </label>
                <label className="settings-row">
                  <span>書き込み履歴 ({myPostRows.length}件)</span>
                  <button
                    type="button"
                    onClick={() => { setSettingsOpen(false); setPostHistoryQuery(""); setPostHistoryOpen(true); }}
                  >自分のレス一覧を開く</button>
                </label>
                <label className="settings-row">
                  <input type="checkbox" checked={myPostRecordDisabled} onChange={(e) => setMyPostRecordDisabled(e.target.checked)} />
                  <span title="これ以降の書き込みを履歴に記録しません。溜まっている履歴は自分のレス一覧から削除できます">書き込み履歴を残さない</span>
                  <span className="settings-hint">新しい書き込みに [自分] マーカーが付かなくなります</span>
                </label>
              </fieldset>
              </>)}
              {settingsTab === "account" && (<>
              <fieldset>
                <legend>5chプレミアム Ronin/BE</legend>
                <div className="settings-row"><span>Ronin ユーザーID</span></div>
                <input
                  value={authConfig.upliftEmail}
                  onChange={(e) => setAuthConfig({ ...authConfig, upliftEmail: e.target.value })}
                  placeholder="メールアドレス"
                  style={{ marginTop: 0 }}
                />
                <div className="settings-row"><span>Ronin パスワード/秘密鍵</span></div>
                <input
                  type="password"
                  value={authConfig.upliftPassword}
                  onChange={(e) => setAuthConfig({ ...authConfig, upliftPassword: e.target.value })}
                  placeholder="パスワード"
                  style={{ marginTop: 0 }}
                />
                <div className="settings-row" style={{ marginTop: 8 }}><span>BE メールアドレス</span></div>
                <input
                  value={authConfig.beEmail}
                  onChange={(e) => setAuthConfig({ ...authConfig, beEmail: e.target.value })}
                  placeholder="メールアドレス"
                  style={{ marginTop: 0 }}
                />
                <div className="settings-row"><span>BE パスワード</span></div>
                <input
                  type="password"
                  value={authConfig.bePassword}
                  onChange={(e) => setAuthConfig({ ...authConfig, bePassword: e.target.value })}
                  placeholder="パスワード"
                  style={{ marginTop: 0 }}
                />
                <label className="settings-row" style={{ marginTop: 8 }}>
                  <input
                    type="checkbox"
                    checked={authConfig.autoLoginUplift}
                    onChange={(e) => setAuthConfig({ ...authConfig, autoLoginUplift: e.target.checked })}
                  />
                  <span>Ronin: 起動時に自動ログイン</span>
                </label>
                <label className="settings-row">
                  <input
                    type="checkbox"
                    checked={authConfig.autoLoginBe}
                    onChange={(e) => setAuthConfig({ ...authConfig, autoLoginBe: e.target.checked })}
                  />
                  <span>BE: 起動時に自動ログイン</span>
                </label>
                <div className="settings-row" style={{ marginTop: 8, gap: 4 }}>
                  <button onClick={() => {
                    if (!isTauriRuntime()) return;
                    void invoke("save_auth_config", { config: authConfig }).then(() => {
                      setStatus("認証設定を保存しました");
                      setAuthSaveMsg("保存しました");
                    }).catch((e: unknown) => { setStatus(`save error: ${String(e)}`); setAuthSaveMsg(`保存失敗: ${String(e)}`); });
                  }}>保存</button>
                  <button onClick={() => void doLogin("uplift")}>Ronin ログイン</button>
                  <button onClick={() => void doLogin("be")}>BE ログイン</button>
                </div>
                {authSaveMsg && <div className="settings-row"><span>{authSaveMsg}</span></div>}
                <div className="settings-row"><span>Ronin: {roninState}</span><span>BE: {beState}</span></div>
              </fieldset>
              <fieldset>
                  <legend>データフォルダ</legend>
                  <div className="settings-row" style={{ alignItems: "flex-start" }}>
                    <span>現在の保存先</span>
                    <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.8em", opacity: 0.75, wordBreak: "break-all", flex: "1 1 0", minWidth: 0 }}>
                      <span>{dataDirInfo?.currentDir ?? "—"}</span>
                      <button
                        type="button"
                        className="title-action-btn"
                        title="保存先フォルダを開く"
                        onClick={() => {
                          void invoke("reveal_data_dir").catch((e) => {
                            console.warn("reveal_data_dir failed", e);
                            setDataDirMsg(`フォルダを開けません: ${String(e)}`);
                          });
                        }}
                      >
                        <FolderOpen size={14} />
                      </button>
                    </span>
                  </div>
                  {dataDirInfo && !dataDirInfo.writable && (
                    <div className="settings-row" style={{ alignItems: "flex-start" }}>
                      <span className="settings-hint data-dir-warning">
                        ⚠ この保存先に書き込めません。お気に入り・NG・既読・ウィンドウ位置が保存されません。書き込みできるフォルダへ変更してください。
                      </span>
                    </div>
                  )}
                  {dataDirInfo?.fallbackFrom && (
                    <div className="settings-row" style={{ alignItems: "flex-start" }}>
                      <span className="settings-hint" style={{ lineHeight: 1.5, wordBreak: "break-all" }}>
                        {dataDirInfo.fallbackFrom} に書き込めなかったため、この場所へ自動的に切り替えました。アプリ本体を書き込みできるフォルダへ移すと、元の配置に戻ります。
                      </span>
                    </div>
                  )}
                  {dataDirInfo && !dataDirInfo.envOverride && (() => {
                    const nextDir = dataDirInfo.pointerDir ?? dataDirInfo.defaultDir;
                    if (nextDir === dataDirInfo.currentDir) return null;
                    return (
                      <div className="settings-row" style={{ alignItems: "flex-start" }}>
                        <span>再起動後の保存先</span>
                        <span style={{ fontSize: "0.8em", color: "var(--accent, #c60)", fontWeight: 600, wordBreak: "break-all" }}>
                          {nextDir}
                        </span>
                      </div>
                    );
                  })()}
                  {dataDirInfo?.envOverride ? (
                    <div className="settings-row">
                      <span className="settings-hint">
                        環境変数 EMBER_DATA_DIR が設定されているため、ここでは変更できません。
                      </span>
                    </div>
                  ) : (
                    <>
                      <div className="settings-row" style={{ gap: 4 }}>
                        <button onClick={() => void changeDataDir()}>フォルダを変更…</button>
                        {dataDirInfo && (dataDirInfo.pointerDir ?? dataDirInfo.defaultDir) !== dataDirInfo.currentDir && (
                          <button onClick={() => void cancelDataDirChange()}>取り消す</button>
                        )}
                        {dataDirInfo?.isCustom && (
                          <button onClick={() => void resetDataDir()}>デフォルトに戻す</button>
                        )}
                      </div>
                      {dataDirMsg && (
                        <div className="settings-row"><span className="settings-hint">{dataDirMsg}</span></div>
                      )}
                      <div className="settings-row" style={{ alignItems: "flex-start" }}>
                        <span className="settings-hint" style={{ lineHeight: 1.5 }}>
                          OneDrive / iCloud Drive / Google Drive 等の同期フォルダを指定すると、複数PCでお気に入り・NG・既読・認証設定を共有できます。設定は各PCで個別に行ってください（この設定自体は同期されません）。<br />
お気に入り（スレ・板）は同期されますが、スレの読みかけ位置・開いているタブ・検索履歴・自分の書き込み記録は同期されません（端末ごとの保存）。<br />
                          ⚠ 2台同時に起動しないでください（同期の競合でデータが壊れる恐れがあります）。AIモデルは保存先の変更にかかわらず常に各PCのローカルに保存され、同期されません。
                        </span>
                      </div>
                    </>
                  )}
                  {dataDirInfo?.webviewDir && (
                    <>
                      <div className="settings-row" style={{ alignItems: "flex-start" }}>
                        <span>WebView の保存先</span>
                        <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.8em", opacity: 0.75, wordBreak: "break-all", flex: "1 1 0", minWidth: 0 }}>
                          <span>{dataDirInfo.webviewDir}</span>
                          <button
                            type="button"
                            className="title-action-btn"
                            title="WebView の保存先フォルダを開く"
                            onClick={() => {
                              void invoke("reveal_webview_dir").catch((e) => {
                                console.warn("reveal_webview_dir failed", e);
                                setDataDirMsg(`フォルダを開けません: ${String(e)}`);
                              });
                            }}
                          >
                            <FolderOpen size={14} />
                          </button>
                        </span>
                      </div>
                      <div className="settings-row" style={{ alignItems: "flex-start" }}>
                        <span className="settings-hint" style={{ lineHeight: 1.5 }}>
                          ウィンドウサイズ・ペイン幅・列幅・文字サイズ・スレの最終取得時刻・読みかけ位置・板一覧キャッシュは、上のデータフォルダではなくここに保存されます。OS がアプリ識別子ごとに管理する場所で、Ember を展開したフォルダとは無関係です。<br />
                          そのため <strong>アプリのフォルダを消してもこれらの設定は残ります</strong>。完全に初期状態へ戻すときは、このフォルダも削除してください。
                        </span>
                      </div>
                    </>
                  )}
                </fieldset>
              <fieldset>
                <legend>設定の初期化</legend>
                <div className="settings-row">
                  {settingsResetArmed ? (
                    <>
                      <button type="button" className="settings-reset-confirm-btn" onClick={() => { setSettingsResetArmed(false); void resetAllSettings(); }}>本当に戻す</button>
                      <button type="button" className="settings-reset-cancel-btn" onClick={() => setSettingsResetArmed(false)}>キャンセル</button>
                    </>
                  ) : (
                    <button type="button" className="settings-reset-btn" onClick={() => setSettingsResetArmed(true)}>設定を初期状態に戻す</button>
                  )}
                </div>
                <div className="settings-row" style={{ alignItems: "flex-start" }}>
                  <span className="settings-hint" style={{ lineHeight: 1.5 }}>
                    表示・操作の設定だけを既定値へ戻し、画面を読み込み直します。お気に入り・NG・既読・保存ログ・ログイン情報・板一覧キャッシュは残ります。<br />
                    これらの設定は上の WebView の保存先にあるので、データフォルダを消しても戻りません。
                  </span>
                </div>
              </fieldset>
              <fieldset>
                <legend>情報</legend>
                <div className="settings-row"><span>バージョン</span><span>{currentVersion}</span></div>
                <div className="settings-row"><span>スモークテスト</span><span>244項目</span></div>
              </fieldset>
              </>)}
            </div>
          </div>
        </div>
      )}
      {notifySettingsOpen && (
        <div className="lightbox-overlay" onClick={() => setNotifySettingsOpen(false)}>
          <div className="settings-panel notify-settings-panel" onClick={(e) => e.stopPropagation()}>
            <header className="settings-header">
              <strong>通知設定</strong>
              <button onClick={() => setNotifySettingsOpen(false)}>閉じる</button>
            </header>
            <div className="settings-body">
              <fieldset>
                <legend>送信先 (Discord Webhook)</legend>
                <div className="settings-row"><span>Webhook URL</span></div>
                {/* 伏せ字にしない。貼り付けが1文字欠けても画面では分からず、テスト送信
                    するまで気づけないため。漏れたときの被害はこの通知先へ投稿できる
                    だけで、ウェブフックを作り直せば消えるので、認証情報とは等級が違う。 */}
                <input
                  type="text"
                  className="notify-webhook-url"
                  value={notifyConfig.webhookUrl}
                  onChange={(e) => setNotifyConfig({ ...notifyConfig, webhookUrl: e.target.value })}
                  placeholder="https://discord.com/api/webhooks/..."
                  style={{ marginTop: 0 }}
                />
                <div className="settings-row" style={{ alignItems: "flex-start" }}>
                  <span className="settings-hint" style={{ lineHeight: 1.5 }}>
                    Discord の サーバー設定 → 連携サービス → ウェブフック で作成し、URL をコピーして貼り付けます。<br />
                    ⚠ この URL を知られると誰でもその通知先へ投稿できます。他人に見せないでください。
                  </span>
                </div>
                <div className="settings-row" style={{ marginTop: 8 }}><span>Discord ユーザーID (任意)</span></div>
                <input
                  className="notify-discord-user-id"
                  value={notifyConfig.discordUserId}
                  onChange={(e) => setNotifyConfig({ ...notifyConfig, discordUserId: e.target.value })}
                  placeholder="例: 123456789012345678"
                  style={{ marginTop: 0 }}
                />
                <div className="settings-row" style={{ alignItems: "flex-start" }}>
                  <span className="settings-hint" style={{ lineHeight: 1.5 }}>
                    入力するとメンション付きで送るので、サーバーの通知設定が「@メンションのみ」でもスマホにプッシュが届きます。Discord の 設定 → 詳細設定 → 開発者モード を ON にして、自分の名前を右クリック →「ユーザーIDをコピー」。
                  </span>
                </div>
                <div className="settings-row" style={{ marginTop: 8, gap: 4 }}>
                  <button type="button" disabled={notifyBusy} onClick={() => void handleNotifyTest()}>テスト送信</button>
                </div>
              </fieldset>
              <fieldset>
                <legend>巡回</legend>
                <label className="settings-row">
                  <input
                    type="checkbox"
                    checked={notifyConfig.enabled}
                    onChange={(e) => setNotifyConfig({ ...notifyConfig, enabled: e.target.checked })}
                  />
                  <span>自分宛のレスを通知する</span>
                </label>
                <label className="settings-row">
                  <span>巡回間隔 (分)</span>
                  <input
                    type="number"
                    min={1}
                    max={180}
                    value={notifyConfig.intervalMin}
                    onChange={(e) => setNotifyConfig({ ...notifyConfig, intervalMin: Number(e.target.value) })}
                  />
                </label>
                <div className="settings-row" style={{ marginTop: 8, gap: 4 }}>
                  <button type="button" disabled={notifyBusy} onClick={() => void handleNotifyPatrolNow()}>今すぐ巡回</button>
                </div>
                <div className="settings-row" style={{ alignItems: "flex-start" }}>
                  <span className="settings-hint" style={{ lineHeight: 1.5 }}>
                    自分が書き込んだスレだけを巡回し、自分のレス番号へのアンカー (&gt;&gt;) が付いたら通知します。有効にした時点より前のレスは通知しません。<br />
                    ⚠ Ember が起動している間だけ動きます。PC のスリープ中・終了中は通知されません。
                  </span>
                </div>
              </fieldset>
              {notifyMsg && <div className="settings-row"><span>{notifyMsg}</span></div>}
              <div className="settings-row" style={{ alignItems: "flex-start" }}>
                <span className="settings-hint">変更は自動的に保存されます。</span>
              </div>
            </div>
          </div>
        </div>
      )}
      {aiSettingsOpen && (
        <div className="lightbox-overlay" onClick={() => setAiSettingsOpen(false)}>
          <div className="settings-panel ai-settings-panel" onClick={(e) => e.stopPropagation()}>
            <header className="settings-header">
              <strong>AI 設定 (ローカル LLM)</strong>
              <button onClick={() => setAiSettingsOpen(false)}>閉じる</button>
            </header>
            <div className="settings-body">
              {aiError && (
                <div className="ai-error">
                  {aiError}
                  <button className="ai-error-close" onClick={() => setAiError(null)}>×</button>
                </div>
              )}
              <fieldset>
                <legend>状態</legend>
                <div className="settings-row">
                  <span>有効モデル</span>
                  <span>
                    {aiStatus?.activeModelId
                      ? (aiCatalog?.models.find((m) => m.id === aiStatus.activeModelId)?.name ?? aiStatus.activeModelId)
                      : "なし (AI 機能は無効)"}
                  </span>
                </div>
                <div className="settings-row">
                  <span>ストレージ使用量</span>
                  <span>{aiStatus ? formatAiBytes(aiStatus.totalSizeBytes) : "—"}</span>
                </div>
                <div className="settings-row">
                  <span>エンジン</span>
                  <span>core-ai v{aiStatus?.engineVersion ?? "—"}</span>
                </div>
                {aiStatus && (
                  <div className="settings-row">
                    <span>保存先</span>
                    <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.8em", opacity: 0.7, wordBreak: "break-all" }}>
                      <span>{aiStatus.modelsDir}</span>
                      {isTauriRuntime() && (
                        <button
                          type="button"
                          className="title-action-btn"
                          title="保存先フォルダを開く"
                          onClick={() => {
                            void invoke("ai_reveal_models_dir").catch((e) => {
                              console.warn("ai_reveal_models_dir failed", e);
                              setAiError(`保存先フォルダを開けません: ${String(e)}`);
                            });
                          }}
                        >
                          <FolderOpen size={14} />
                        </button>
                      )}
                    </span>
                  </div>
                )}
              </fieldset>
              <fieldset>
                <legend>推論バックエンド</legend>
                <div className="settings-row">
                  <span>このプラットフォーム</span>
                  <span>{aiStatus?.compiledBackend === "metal" ? "Metal (Apple Silicon)" : aiStatus?.compiledBackend === "vulkan" ? "Vulkan (NVIDIA / AMD / Intel)" : aiStatus?.compiledBackend ?? "—"}</span>
                </div>
                <div className="ai-backend-options">
                  <label className="ai-backend-option">
                    <input
                      type="radio"
                      name="aiInferenceBackend"
                      value="auto"
                      checked={aiInferenceBackend === "auto"}
                      onChange={() => setAiInferenceBackend("auto")}
                    />
                    <span><strong>自動</strong> (推奨)<br /><span className="ai-backend-hint">GPU が使えれば GPU、無ければ CPU</span></span>
                  </label>
                  <label className="ai-backend-option">
                    <input
                      type="radio"
                      name="aiInferenceBackend"
                      value="gpu"
                      checked={aiInferenceBackend === "gpu"}
                      onChange={() => setAiInferenceBackend("gpu")}
                    />
                    <span><strong>GPU を使用</strong><br /><span className="ai-backend-hint">明示的に GPU を要求 (検出失敗時は CPU フォールバック)</span></span>
                  </label>
                  <label className="ai-backend-option">
                    <input
                      type="radio"
                      name="aiInferenceBackend"
                      value="cpu"
                      checked={aiInferenceBackend === "cpu"}
                      onChange={() => setAiInferenceBackend("cpu")}
                    />
                    <span><strong>CPU のみ</strong><br /><span className="ai-backend-hint">貧弱な GPU・GPU を他用途で使う場合・ドライバ不安定時など</span></span>
                  </label>
                </div>
                <div className="settings-row" style={{ fontSize: "0.8em", opacity: 0.7 }}>
                  <span>※ 設定変更は次回の推論実行から有効</span>
                </div>
              </fieldset>
              <fieldset>
                <legend>翻訳機能</legend>
                {(() => {
                  const installed = !!aiStatus?.installed.some((m) => m.id === TRANSLATION_MODEL_ID);
                  const trEntry = aiCatalog?.models.find((m) => m.id === TRANSLATION_MODEL_ID);
                  const trProgress = aiDownloads[TRANSLATION_MODEL_ID];
                  const trDownloading = !!trProgress;
                  const trPct = trProgress && trProgress.total
                    ? Math.min(100, (trProgress.downloaded / trProgress.total) * 100)
                    : 0;
                  const trVerifying = !!(trProgress && trProgress.total && trProgress.downloaded >= trProgress.total);
                  return (
                    <>
                      <div className="settings-row">
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={translationEnabled && installed}
                            disabled={!installed}
                            onChange={(e) => setTranslationEnabled(e.target.checked)}
                          />
                          <span>翻訳機能を有効化</span>
                        </label>
                        <span style={{ fontSize: "0.8em", opacity: 0.7 }}>
                          {installed ? "レス: 日本語に翻訳 / compose: 任意の言語に翻訳" : "Hy-MT2-1.8B のダウンロードが必要です"}
                        </span>
                      </div>
                      {trDownloading && (
                        <div className={`ai-download-progress${trVerifying ? " verifying" : ""}`}>
                          <div className="ai-download-progress-bar" style={{ width: `${trVerifying ? 100 : trPct}%` }} />
                          <span className="ai-download-progress-label">
                            {trVerifying
                              ? `検証中… (${formatAiBytes(trProgress.total ?? trProgress.downloaded)})`
                              : `${formatAiBytes(trProgress.downloaded)}${trProgress.total ? ` / ${formatAiBytes(trProgress.total)}` : ""}`}
                          </span>
                        </div>
                      )}
                      <div className="ai-model-actions">
                        {!installed && !trDownloading && trEntry && (
                          <button onClick={() => void aiDownloadModel(TRANSLATION_MODEL_ID)}>
                            Hy-MT2-1.8B をダウンロード ({formatAiBytes(trEntry.sizeBytes)})
                          </button>
                        )}
                        {!installed && !trDownloading && !trEntry && (
                          <button disabled>カタログ読み込み中…</button>
                        )}
                        {trDownloading && !trVerifying && (
                          <button onClick={() => void aiCancelDownload(TRANSLATION_MODEL_ID)}>キャンセル</button>
                        )}
                        {trDownloading && trVerifying && (
                          <button disabled title="ダウンロード完了後の SHA256 検証中。キャンセルできません。">検証中…</button>
                        )}
                        {installed && !trDownloading && (
                          <button onClick={() => void aiDeleteModel(TRANSLATION_MODEL_ID)}>削除</button>
                        )}
                      </div>
                      <div className="settings-row" style={{ fontSize: "0.8em", opacity: 0.7 }}>
                        <span>※ 翻訳には Hy-MT2-1.8B (1.1 GB) を使用。要約・会話とは独立して読み込まれます</span>
                      </div>
                    </>
                  );
                })()}
              </fieldset>
              <fieldset>
                <legend>曖昧NG (AIルール)</legend>
                {(() => {
                  const installed = !!aiStatus?.installed.some((m) => m.id === NG_CLASSIFIER_MODEL_ID);
                  const clsEntry = aiCatalog?.models.find((m) => m.id === NG_CLASSIFIER_MODEL_ID);
                  const clsProgress = aiDownloads[NG_CLASSIFIER_MODEL_ID];
                  const clsDownloading = !!clsProgress;
                  const clsPct = clsProgress && clsProgress.total
                    ? Math.min(100, (clsProgress.downloaded / clsProgress.total) * 100)
                    : 0;
                  const clsVerifying = !!(clsProgress && clsProgress.total && clsProgress.downloaded >= clsProgress.total);
                  return (
                    <>
                      <div className="settings-row">
                        <span>
                          {installed
                            ? "利用できます。編集メニューの「AIルール (曖昧NG)」から開きます"
                            : "「政治の話題で他人を罵倒している」のような自然文のルールでレスを判定します"}
                        </span>
                      </div>
                      {clsDownloading && (
                        <div className={`ai-download-progress${clsVerifying ? " verifying" : ""}`}>
                          <div className="ai-download-progress-bar" style={{ width: `${clsVerifying ? 100 : clsPct}%` }} />
                          <span className="ai-download-progress-label">
                            {clsVerifying
                              ? `検証中… (${formatAiBytes(clsProgress.total ?? clsProgress.downloaded)})`
                              : `${formatAiBytes(clsProgress.downloaded)}${clsProgress.total ? ` / ${formatAiBytes(clsProgress.total)}` : ""}`}
                          </span>
                        </div>
                      )}
                      <div className="ai-model-actions">
                        {!installed && !clsDownloading && clsEntry && (
                          <button onClick={() => void aiDownloadModel(NG_CLASSIFIER_MODEL_ID)}>
                            判定器をダウンロード ({formatAiBytes(clsEntry.sizeBytes)})
                          </button>
                        )}
                        {!installed && !clsDownloading && !clsEntry && (
                          <button disabled>カタログ読み込み中…</button>
                        )}
                        {clsDownloading && !clsVerifying && (
                          <button onClick={() => void aiCancelDownload(NG_CLASSIFIER_MODEL_ID)}>キャンセル</button>
                        )}
                        {clsDownloading && clsVerifying && (
                          <button disabled title="ダウンロード完了後の SHA256 検証中。キャンセルできません。">検証中…</button>
                        )}
                        {installed && !clsDownloading && (
                          <>
                            {/* AI 設定はモーダル (lightbox) なので、開いたままだと AI ルールパネルが触れない */}
                            <button onClick={() => { setNgAiPanelOpen(true); setAiSettingsOpen(false); }}>AIルールを開く</button>
                            <button onClick={() => void aiDeleteModel(NG_CLASSIFIER_MODEL_ID)}>削除</button>
                          </>
                        )}
                      </div>
                      <div className="settings-row">
                        <span className="settings-hint">
                          ※ 判定には bge-m3-zeroshot-v2.0 (0.42 GB) を使用。文章生成はしないので要約・翻訳・会話には使われません。
                          判定はこの端末の中だけで行われ、外部には送信されません。
                          消えたレスに気付けるよう、既定は「非表示」(復元可) で、しきい値は 0.8 です
                        </span>
                      </div>
                    </>
                  );
                })()}
              </fieldset>
              <fieldset>
                <legend>利用可能なモデル</legend>
                <div className="ai-models-list">
                  {!aiCatalog && <div className="ai-loading">読み込み中...</div>}
                  {aiCatalog && aiCatalog.models.length === 0 && (
                    <div className="ai-loading">利用可能なモデルがありません</div>
                  )}
                  {aiCatalog?.models.filter((m) => m.id !== TRANSLATION_MODEL_ID && m.kind !== "classifier").map((m) => {
                    const installed = aiStatus?.installed.find((i) => i.id === m.id);
                    const active = aiStatus?.activeModelId === m.id;
                    const progress = aiDownloads[m.id];
                    const downloading = !!progress;
                    const pct = progress && progress.total
                      ? Math.min(100, (progress.downloaded / progress.total) * 100)
                      : 0;
                    // After bytes hit total, the Rust side still runs SHA256
                    // verify + atomic rename synchronously without emitting
                    // any further progress event. Treat that gap as the
                    // "verifying" phase so the UI doesn't look frozen.
                    const verifying = !!(progress && progress.total && progress.downloaded >= progress.total);
                    return (
                      <div key={m.id} className={`ai-model-card${active ? " active" : ""}`}>
                        <div className="ai-model-card-header">
                          <strong>{m.name}</strong>
                          {active && <span className="ai-model-badge">● 有効</span>}
                          {installed && !active && <span className="ai-model-badge installed">DL済</span>}
                        </div>
                        <div className="ai-model-meta">
                          ファイル {formatAiBytes(m.sizeBytes)} / 実行時 ~{formatAiBytes(Math.round(m.sizeBytes * 1.3))} (RAM or VRAM) / {m.quantization} / ctx {m.contextLength.toLocaleString()}
                        </div>
                        <div className="ai-model-desc">{m.description}</div>
                        {downloading && (
                          <div className={`ai-download-progress${verifying ? " verifying" : ""}`}>
                            <div className="ai-download-progress-bar" style={{ width: `${verifying ? 100 : pct}%` }} />
                            <span className="ai-download-progress-label">
                              {verifying
                                ? `検証中… (${formatAiBytes(progress.total ?? progress.downloaded)})`
                                : `${formatAiBytes(progress.downloaded)}${progress.total ? ` / ${formatAiBytes(progress.total)}` : ""}`}
                            </span>
                          </div>
                        )}
                        <div className="ai-model-actions">
                          {!installed && !downloading && (
                            <button onClick={() => void aiDownloadModel(m.id)}>ダウンロード</button>
                          )}
                          {downloading && !verifying && (
                            <button onClick={() => void aiCancelDownload(m.id)}>キャンセル</button>
                          )}
                          {downloading && verifying && (
                            <button disabled title="ダウンロード完了後の SHA256 検証中。キャンセルできません。">検証中…</button>
                          )}
                          {installed && !active && !downloading && (
                            <>
                              <button onClick={() => void aiActivateModel(m.id)}>有効化</button>
                              <button onClick={() => void aiDeleteModel(m.id)}>削除</button>
                            </>
                          )}
                          {installed && active && !downloading && (
                            <>
                              <button onClick={() => void aiDeactivateModel()}>無効化</button>
                              <button onClick={() => void aiDeleteModel(m.id)}>削除</button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </fieldset>
            </div>
          </div>
        </div>
      )}
      {showNewThreadDialog && (
        <div
          ref={newThreadPanelRef}
          className="settings-panel new-thread-window"
          role="dialog"
          aria-label="スレ立て"
          style={{
            width: newThreadDialogSize.w,
            height: newThreadDialogSize.h,
            minWidth: 320,
            minHeight: 300,
            resize: "both",
            overflow: "auto",
            display: "flex",
            flexDirection: "column",
            ...(newThreadDialogPos ? { right: "auto", bottom: "auto", left: newThreadDialogPos.x, top: newThreadDialogPos.y } : {}),
          }}
          onMouseUp={() => {
            const el = newThreadPanelRef.current;
            if (!el) return;
            const w = el.offsetWidth, h = el.offsetHeight;
            if (w !== newThreadDialogSize.w || h !== newThreadDialogSize.h) {
              setNewThreadDialogSize({ w, h });
              setNewThreadDialogPos((p) => (p ? clampNewThreadPosition(p.x, p.y, w, h) : p));
              try { localStorage.setItem(NEW_THREAD_SIZE_KEY, JSON.stringify({ w, h })); } catch { /* ignore */ }
            }
          }}
        >
          <header
            className="settings-header new-thread-header"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              if ((e.target as HTMLElement).tagName === "BUTTON") return;
              e.preventDefault();
              const rect = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
              newThreadDragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                startPosX: rect.left,
                startPosY: rect.top,
                last: null,
              };
              if (!newThreadDialogPos) setNewThreadDialogPos({ x: rect.left, y: rect.top });
              document.body.style.userSelect = "none";
              document.body.style.cursor = "move";
            }}
          >
            <strong>スレ立て</strong>
            <button className="compose-header-icon" title="サイズと位置をリセット" onClick={resetNewThreadLayout}><RotateCcw size={14} /></button>
            <button onClick={() => { setShowNewThreadDialog(false); setNewThreadResult(null); }}>閉じる</button>
          </header>
          <div style={{ padding: "12px", display: "flex", flexDirection: "column", gap: 8, flex: 1, overflow: "hidden" }}>
            <label>
              スレタイ
              <input
                value={newThreadSubject}
                onChange={(e) => setNewThreadSubject(e.target.value)}
                placeholder="スレッドタイトル"
                style={{ width: "100%", boxSizing: "border-box" }}
              />
            </label>
            <div style={{ display: "flex", gap: 8 }}>
              <label style={{ flex: 1 }}>
                名前
                <input
                  value={newThreadName}
                  onChange={(e) => { newThreadNameEditedRef.current = true; setNewThreadName(e.target.value); }}
                  list="name-history-list-newthread"
                  style={{ width: "100%", boxSizing: "border-box" }}
                />
                <datalist id="name-history-list-newthread">
                  {nameHistory.map((n) => <option key={n} value={n} />)}
                </datalist>
              </label>
              <label style={{ flex: 1 }}>
                メール
                <input
                  value={newThreadMail}
                  onChange={(e) => setNewThreadMail(e.target.value)}
                  style={{ width: "100%", boxSizing: "border-box" }}
                />
              </label>
            </div>
            <label style={{ flex: 1, display: "flex", flexDirection: "column" }}>
              本文
              <textarea
                value={newThreadBody}
                onChange={(e) => setNewThreadBody(e.target.value)}
                placeholder="本文を入力"
                style={{ width: "100%", boxSizing: "border-box", flex: 1, minHeight: 100 }}
              />
            </label>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <button onClick={submitNewThread} disabled={newThreadSubmitting}>
                {newThreadSubmitting ? "送信中..." : "スレ立て"}
              </button>
              <span className="new-thread-target" style={{ fontSize: "0.85em", color: "var(--sub)" }}>
                板: {newThreadTargetBoardUrl}
              </span>
            </div>
            {newThreadResult && (
              <div style={{ padding: 8, background: newThreadResult.ok ? "var(--ok-bg, #e6ffe6)" : "var(--err-bg, #ffe6e6)", borderRadius: 4, fontSize: "0.9em", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
                {newThreadResult.message}
              </div>
            )}
          </div>
        </div>
      )}
      {postHistoryOpen && (
        <div className="lightbox-overlay" onClick={() => setPostHistoryOpen(false)}>
          <div className="settings-panel post-history-panel" onClick={(e) => e.stopPropagation()}>
            <header className="settings-header">
              <strong>書き込み履歴 ({myPostRows.length}件)</strong>
              <button onClick={() => setPostHistoryOpen(false)}>閉じる</button>
            </header>
            <div className="post-history-body">
              <div className="post-history-search">
                <input
                  type="text"
                  value={postHistoryQuery}
                  placeholder="スレタイ・本文で絞り込み"
                  onChange={(e) => setPostHistoryQuery(e.target.value)}
                />
                {postHistoryQuery !== "" && (
                  <button type="button" onClick={() => setPostHistoryQuery("")}>×</button>
                )}
                {myPostVisibleRows.length > 0 && (
                  myPostClearArmed ? (
                    <>
                      <button
                        type="button"
                        className="my-post-clear-confirm"
                        onClick={() => {
                          const n = myPostVisibleRows.length;
                          removeMyPostRows(myPostVisibleRows);
                          setMyPostClearArmed(false);
                          setStatus(`書き込み履歴を${n}件削除しました`);
                        }}
                      >本当に削除する</button>
                      <button type="button" onClick={() => setMyPostClearArmed(false)}>キャンセル</button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="my-post-clear"
                      title="消した履歴のレスには [自分] マーカーが付かなくなります"
                      onClick={() => setMyPostClearArmed(true)}
                    >{postHistoryQuery.trim() === "" ? `すべて削除 (${myPostVisibleRows.length}件)` : `表示中の${myPostVisibleRows.length}件を削除`}</button>
                  )
                )}
              </div>
              {(() => {
                const rows = myPostVisibleRows;
                if (myPostRows.length === 0) {
                  return <p style={{ padding: "8px", color: "var(--sub)" }}>まだ書き込みがありません</p>;
                }
                if (rows.length === 0) {
                  return <p style={{ padding: "8px", color: "var(--sub)" }}>一致する書き込みがありません</p>;
                }
                return rows.map((r) => {
                  const rowKey = `${r.threadUrl}#${r.no}`;
                  const expanded = postHistoryExpanded.has(rowKey);
                  // 畳んだ状態は 2 行までなので、それに収まらなさそうなものだけトグルを出す。
                  const foldable = r.body.includes("\n") || r.body.length > 80;
                  return (
                    <div
                      key={rowKey}
                      className="post-history-item my-post-item"
                      title={`${r.threadUrl} の >>${r.no} を開く`}
                      onClick={() => openMyPost(r)}
                    >
                      <div className="my-post-line">
                        <span className="post-history-time">{r.at > 0 ? formatSince(r.at) : "日時不明"}</span>
                        <span className="response-viewer-no">{`>>${r.no}`}</span>
                        <span className="my-post-title">{r.title || r.threadUrl}</span>
                        <button
                          type="button"
                          className="my-post-remove"
                          title="この履歴を削除 (このレスの自分宛マーカーも消えます)"
                          onClick={(e) => { e.stopPropagation(); removeMyPost(r.threadUrl, r.no); }}
                        >×</button>
                      </div>
                      {r.body === "" ? (
                        <div className="my-post-body my-post-body-missing">本文の記録がありません (このスレのログが残っていません)</div>
                      ) : (
                        <div className={`my-post-body${expanded ? " expanded" : ""}`}>{r.body}</div>
                      )}
                      {r.body !== "" && foldable && (
                        <button
                          type="button"
                          className="my-post-more"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPostHistoryExpanded((prev) => {
                              const next = new Set(prev);
                              if (next.has(rowKey)) next.delete(rowKey); else next.add(rowKey);
                              return next;
                            });
                          }}
                        >{expanded ? "畳む" : "全文"}</button>
                      )}
                    </div>
                  );
                });
              })()}
              {postHistory.length > 0 && (
                <>
                  <div className="my-post-section">今回の送信結果 ({postHistory.length}件)</div>
                  {postHistory.map((h, i) => (
                    <div key={i} className={`post-history-item ${h.ok ? "post-ok" : "post-ng"}`}>
                      <span className="post-history-time">{h.time}</span>
                      <span className={`post-history-status ${h.ok ? "" : "post-ng-status"}`}>{h.ok ? "OK" : "NG"}</span>
                      <span className="post-history-body">{h.body}</span>
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        </div>
      )}
      <div
        ref={hoverPreviewRef}
        className={`hover-preview${hoverPreviewFitEnabled ? " hover-preview-fit" : ""}`}
        style={{ display: "none" }}
        onClick={() => {
          // 開いたのと同じタップの click がここへ流れてくることがあるので、直後は無視する。
          if (isTouchMode() && Date.now() - hoverPreviewShownAtRef.current < HOVER_PREVIEW_TAP_GRACE_MS) return;
          hideHoverPreview();
        }}
        onWheel={(e) => {
          if (e.ctrlKey) {
            e.preventDefault();
            zoomHoverPreview(e.deltaY < 0 ? 20 : -20);
          }
        }}
      >
        {/* タッチでは Ctrl+ホイールのズームも外部ブラウザ起動のタップも使えないので、操作をボタンで出す */}
        {touchMode && (
          <div className="hover-preview-touch-bar" onClick={(e) => e.stopPropagation()}>
            <button type="button" aria-label="縮小" onClick={() => zoomHoverPreview(-20)}>−</button>
            <button type="button" aria-label="拡大" onClick={() => zoomHoverPreview(20)}>＋</button>
            <button
              type="button"
              onClick={() => {
                const url = hoverPreviewSrcRef.current;
                hideHoverPreview();
                if (!url) return;
                if (isTauriRuntime()) {
                  void invoke("open_external_url", { url }).catch(() => window.open(url, "_blank"));
                } else {
                  window.open(url, "_blank");
                }
              }}
            >
              ブラウザで開く
            </button>
            <button type="button" onClick={hideHoverPreview}>閉じる</button>
          </div>
        )}
        <img
          ref={hoverPreviewImgRef}
          alt=""
          onMouseLeave={() => {
            // タッチのタップ直後に来る合成イベントで閉じないようにする。
            if (isTouchMode()) return;
            hideHoverPreview();
          }}
          style={{ width: "auto", transformOrigin: "left top", transform: "scale(1)" }}
        />
      </div>
      {lightboxUrl && (
        <div className="lightbox-overlay" onClick={() => setLightboxUrl(null)}>
          <div className="lightbox-content" onClick={(e) => e.stopPropagation()}>
            <img src={lightboxUrl} alt="" />
            <div className="lightbox-actions">
              <a href={lightboxUrl} target="_blank" rel="noopener" className="lightbox-open">新しいタブで開く</a>
              <button onClick={() => setLightboxUrl(null)}>閉じる</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
