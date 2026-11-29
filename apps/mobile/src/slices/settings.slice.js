/* eslint-disable no-param-reassign */
/**
 * 設定。**同期しない**（端末ごとに最適値が違う — §10-1）。
 */
import { createAsyncThunk, createSlice } from '@reduxjs/toolkit'

import { DEFAULT_GESTURES } from 'lib/gestures'
import { DEFAULT_HOME_SHOWN } from 'lib/homeSegments'
import { setCustomUserAgent } from 'lib/http'
import { DEFAULT_NEW_MARK_COLOR, DEFAULT_NEW_MARK_STYLE } from 'lib/newMark'
import { applySiteSettings, SITE_SETTING_KEYS } from 'lib/sites'
import { DEFAULT_SORT_SHOWN } from 'lib/sort'
import { KEYS, load, save } from 'lib/storage'

export const DEFAULTS = {
  /** 'auto' | 'light' | 'dark' */
  theme: 'auto',
  /** レス本文の文字サイズ（pt）。デスクトップ版は 10〜32 を許す */
  fontSize: 15,
  /** 本文の行間（文字サイズに掛ける倍率） */
  bodyLineHeight: 1.55,
  /** レスのヘッダー（番号・名前・ID・日付）の文字サイズ（pt）。null は本文より 3pt 小さく */
  headerFontSize: null,
  /** レスの上下の余白（pt） */
  rowPaddingVertical: 7,
  /** バーをすりガラスにする。iOS のみで、本文には掛けない（§9-3） */
  glass: true,
  /** サムネイルのマスク。公共の場で開くのでモバイルでは既定で入れる（§8-4） */
  thumbMask: true,
  /** レスの画像 URL をサムネイルで出す（§8-4） */
  thumbnails: true,
  /** サムネイルの一辺（pt） */
  thumbSize: 96,
  /** これより大きい画像はタップで読み込む（KB）。0 は制限なし */
  imageMaxKb: 0,
  /**
   * 画像の保存先フォルダ（Android の SAF のツリー URI）。null は端末の写真に保存する。
   * iOS は写真の保存先を選べないので使わない
   */
  imageSaveFolder: null,
  /** YouTube のサムネイル（§8-4） */
  youtubeThumbs: true,
  /** 外部リンクの OGP カード（§8-4） */
  ogpCards: true,
  /** X のポストをカードにする */
  tweetCards: true,
  /** 長文の折りたたみ。AA ブロックは対象外（§9-2） */
  collapseLongPosts: true,
  collapseLineThreshold: 15,
  /** 折りたたんだときに見せる行数 */
  collapsePreviewLines: 10,
  /** 本文の末尾に 1 行ぶんの余白を足す（タップしやすくする） */
  trailingBlankLine: false,
  /** 本文のフォント。'system' | 'serif' | 'mono' | 端末のフォントのファミリー名 */
  bodyFont: 'system',
  /** AA のフォント。本文と同じ形式 */
  aaFont: 'mono',
  /** AA を横スクロールで出す（既定。縮小はしない — §9-2） */
  aaHorizontalScroll: true,
  /** 本文中の ID をタップできるようにする（§8-4） */
  bodyIdTappable: true,
  /**
   * ID を色分けする。切ると灰色になる。形のアイコンと、自分で付けた強調の色は残す
   * （デスクトップ版の「ID を色分けして表示する」と同じ）
   */
  idColors: true,
  /** 名前を色付き（緑）で出す。切ると本文と同じ色になる。自分で付けた強調の色は残す */
  nameColor: true,
  /** 書き込みに BE / UPLIFT を使うか。ログインは保ったまま切り替える */
  postWithBe: true,
  postWithUplift: true,
  /** 書き込み画面の入力コンボ演出 */
  typingCombo: false,
  /** オートスクロールの速さ（pt/秒） */
  autoScrollSpeed: 40,
  /** スレ一覧のスレタイの文字サイズ（pt）。ホームと通知の一覧もこれに合わせる */
  threadTitleFontSize: 15,
  /** スレ一覧で増えたスレに付ける印の形（lib/newMark.js） */
  newMarkStyle: DEFAULT_NEW_MARK_STYLE,
  /** その印の色（lib/newMark.js） */
  newMarkColor: DEFAULT_NEW_MARK_COLOR,
  /** スレタイを何行まで出すか（スレ一覧・ホーム・検索）。0 は全部 */
  threadTitleLines: 2,
  /** 板一覧の板名の文字サイズ（pt）。見出しはここから小さくする */
  boardListFontSize: 15,
  /** スレ一覧の並べ替えのボタンに出すモード */
  sortModesShown: DEFAULT_SORT_SHOWN,
  /** ホームに出す切り替え。「最近」は常に出す（lib/homeSegments） */
  homeSegmentsShown: DEFAULT_HOME_SHOWN,
  /** ホームのお気に入りで、新着のあるスレを上に寄せる（一覧の上の「並び」）。切ると手で並べた順 */
  favoritesUnreadFirst: false,
  /** NG ID を登録から何日で消すか。0 は消さない */
  ngIdExpireDays: 0,
  /** 強調 ID を登録から何日で消すか。0 は消さない */
  highlightIdExpireDays: 0,
  /** スレを「ここまで読んだ」の位置から開く。印が無いスレは読んでいた位置から */
  openAtReadMarker: false,
  /** 本文の太さ。'normal' | 'medium' | 'bold' */
  bodyWeight: 'normal',
  /** 画面上部 / 下部のタップで 1 画面分スクロール（twinkle から借用） */
  tapScroll: true,
  /** ジェスチャの割り当て。読むときは normalizeGestures を通す（§9-1） */
  gestures: DEFAULT_GESTURES,
  /** 連投 ID の自動 NG のレス数しきい値。0 は無効。リストには溜めない */
  ngAutoIdCount: 0,
  ngAutoIdMode: 'hide',
  /** 同じ本文の連投（ID を変えて同じ文を貼る荒らし）の自動 NG。'off' | 'hide' | 'abone' */
  ngDupBodyMode: 'off',
  /** NG レスへの返信も NG にする */
  ngChainReplies: false,
  ngChainRepliesMode: 'abone',
  /** NG ワード（本文）をスレタイにも当てる。以前は常に当てていたので既定オン */
  ngWordsInThreadTitle: true,
  /** 書き込み画面を開いたときの sage の初期値。書き込みごとに変えられる（§8-9） */
  composeSageDefault: false,
  /** 書き込んだあとも書き込み画面を閉じない（§8-9） */
  composeKeepOpen: false,
  /** 書き込み履歴を残す。切ると「自分」の印も新しく付かない（§8-13） */
  keepPostHistory: true,
  /** セルラーでは画像を自動で読まない（§9-6） */
  cellularSaveData: true,
  /**
   * kenmo.org / 00c.org の板も扱う（決定 #15、§12-6）。既定は OFF。
   * 値は lib/sites.js にも写す（ホスト検査が Redux を参照できないため）
   */
  compatSites: false,
  /** エッヂ掲示板（bbs.eddibb.cc）の板も扱う。kenmo とは別の項目。既定は OFF */
  eddibbSites: false,
  /**
   * 5ch へ名乗る UA を手書きで差し替える。空なら既定の `Monazilla/1.00 Ember/<version>`。
   * 通常は変えない。値は lib/http.js にも写す（通信が Redux を参照できないため）
   */
  customUserAgent: '',
  /**
   * 通知（§9-8）。全体のオン・オフはホームのベルと設定の通知画面で同じ値を使う。
   * 巡回はバックグラウンドで動くので、Redux ではなく保存した値を読む（lib/notifyTask.js）
   */
  notifyEnabled: false,
  /** 自分宛てのレスを通知する */
  notifyReplies: true,
  /** 監視中のスレの新着を通知する */
  notifyWatch: true,
  /** 監視中のスレは新着がこの件数以上で通知する */
  notifyWatchThreshold: 1,
  /** スレ立て通知（指定した板にワードを含むスレが立ったら通知する） */
  notifyThreads: true,
  /**
   * スレ立て通知の条件（lib/notify.js の MAX_THREAD_ALERTS 件まで）。
   * `{id, boardUrl, boardName, words: string[], updatedAt}`。`updatedAt` より後に
   * 立ったスレだけを通知する（作り直すと起点も今に戻る）
   */
  threadAlerts: [],
}

export const loadSettings = createAsyncThunk('settings/load', async () =>
  load(KEYS.settings, {}),
)

const settingsSlice = createSlice({
  name: 'settings',
  initialState: { ...DEFAULTS, loaded: false },
  reducers: {
    setSetting: (state, { payload }) => {
      const { key, value } = payload
      if (!(key in DEFAULTS)) {
        console.warn(`[settings] 知らない設定キー: ${key}`)
        return
      }
      state[key] = value
      if (SITE_SETTING_KEYS.includes(key)) applySiteSettings(state)
      if (key === 'customUserAgent') setCustomUserAgent(value)
      const snapshot = {}
      for (const k of Object.keys(DEFAULTS)) snapshot[k] = state[k]
      save(KEYS.settings, snapshot).then((ok) => {
        if (!ok) console.warn('[settings] 設定の保存に失敗した')
      })
    },
  },
  extraReducers: (builder) => {
    builder.addCase(loadSettings.fulfilled, (state, { payload }) => {
      for (const k of Object.keys(DEFAULTS)) {
        if (payload && payload[k] !== undefined) state[k] = payload[k]
      }
      applySiteSettings(state)
      setCustomUserAgent(state.customUserAgent)
      state.loaded = true
    })
    builder.addCase(loadSettings.rejected, (state, action) => {
      console.warn(`[settings] 設定の読み込みに失敗: ${action.error?.message}`)
      state.loaded = true
    })
  },
})

export const { setSetting } = settingsSlice.actions
export default settingsSlice.reducer
