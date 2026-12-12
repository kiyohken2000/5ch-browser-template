/**
 * ホームに並べるスレの一覧（§7）。お気に入り / 最近開いた / 最近書き込んだ。
 * どれもスレを開くのに要る情報だけを持つ。
 */

export const MAX_RECENT_OPENED = 100
/** デスクトップ版の書き込み履歴と同じ件数。 */
export const MAX_MY_POSTS = 50

export function threadRef({
  threadId,
  threadUrl,
  boardUrl,
  boardName,
  title,
  totalCount,
}) {
  return {
    threadId,
    threadUrl,
    boardUrl: boardUrl || '',
    boardName: boardName || '',
    title: title || '',
    totalCount: totalCount ?? 0,
  }
}

/** 先頭へ入れる。既にあれば移す。無い値で前の情報を消さない。 */
export function pushRecentThread(list, entry, max = MAX_RECENT_OPENED) {
  const items = list || []
  const prev = items.find((t) => t.threadId === entry.threadId)
  const next = threadRef(entry)
  const merged = prev
    ? {
        ...prev,
        ...next,
        title: next.title || prev.title,
        boardName: next.boardName || prev.boardName,
        boardUrl: next.boardUrl || prev.boardUrl,
        totalCount: entry.totalCount ?? prev.totalCount,
      }
    : next
  return [merged, ...items.filter((t) => t.threadId !== entry.threadId)].slice(
    0,
    max,
  )
}

/** 前回の一覧を覚えておく板の数。古く開いた板から捨てる。 */
export const MAX_KNOWN_BOARDS = 50

/**
 * 前回の一覧に無かったスレを求める。初めて開いた板では、全部が新着にならないよう空を返す。
 *
 * @param {object} known 板の URL → スレのキーの配列
 * @returns {{newKeys: Set<string>, known: object}} 新しいスレと、次回のために覚える内容
 */
export function diffKnownThreads(known, boardUrl, threads) {
  const prev = known?.[boardUrl]
  const keys = threads.map((t) => t.threadKey)
  const newKeys = new Set()
  if (Array.isArray(prev)) {
    const seen = new Set(prev)
    for (const key of keys) {
      if (!seen.has(key)) newKeys.add(key)
    }
  }
  const rest = { ...known }
  delete rest[boardUrl]
  const boards = Object.keys(rest)
  for (const board of boards.slice(
    0,
    Math.max(0, boards.length - MAX_KNOWN_BOARDS + 1),
  )) {
    delete rest[board]
  }
  return { newKeys, known: { ...rest, [boardUrl]: keys } }
}

/** お気に入りの登録と解除。新しいものを先頭に置く。 */
export function toggleThread(list, entry) {
  const items = list || []
  if (items.some((t) => t.threadId === entry.threadId)) {
    return items.filter((t) => t.threadId !== entry.threadId)
  }
  return [threadRef(entry), ...items]
}

export function removeThread(list, threadId) {
  return (list || []).filter((t) => t.threadId !== threadId)
}

/** 自分の書き込みを新しい順に足す。 */
export function pushMyPost(posts, post, max = MAX_MY_POSTS) {
  return [post, ...(posts || [])].slice(0, max)
}

/** 手動でマークした記録の本文の上限（デスクトップ版の MY_POST_BODY_MAX_LEN と同じ）。 */
export const MY_POST_MESSAGE_MAX = 2000

/**
 * 「自分のレスとしてマーク」。他の端末から書いたレスは照合に掛からないので、レス番号を付けて足す。
 * 時刻はレスの投稿時刻にして、書き込み履歴の並び（新しい順）の該当する位置へ入れる。
 * 同じレスの印が既にあれば置き換える。
 */
export function markMyPost(posts, post, max = MAX_MY_POSTS) {
  const entry = {
    ...threadRef(post),
    no: post.no,
    message: (post.message || '').slice(0, MY_POST_MESSAGE_MAX),
    at: post.at,
  }
  const rest = (posts || []).filter(
    (p) => !(p.threadId === entry.threadId && p.no === entry.no),
  )
  const at = rest.findIndex((p) => !(p.at > entry.at))
  const next =
    at < 0 ? [...rest, entry] : [...rest.slice(0, at), entry, ...rest.slice(at)]
  // 上限を超えたら古いものから捨てる。付けたばかりの印は捨てない（押しても付かないことになる）
  while (next.length > max) {
    const drop =
      next.lastIndexOf(entry) === next.length - 1
        ? next.length - 2
        : next.length - 1
    next.splice(drop, 1)
  }
  return next
}

/** 「自分のレスから外す」。そのレスに対応した記録（`matchMyPosts` の結果）を消す。 */
export function unmarkMyPost(posts, { threadId, at, no }) {
  return (posts || []).filter(
    (p) =>
      !(
        p.threadId === threadId &&
        p.at === at &&
        (p.no ?? null) === (no ?? null)
      ),
  )
}

/** 書き込み履歴を、最後に書いた順のスレ一覧にする。 */
export function postedThreads(posts) {
  const seen = new Set()
  const out = []
  for (const post of posts || []) {
    if (!seen.has(post.threadId)) {
      seen.add(post.threadId)
      out.push(post)
    }
  }
  return out
}

/** そのスレの書き込みを履歴から消す。 */
export function removePosts(posts, threadId) {
  return (posts || []).filter((p) => p.threadId !== threadId)
}

/**
 * dat 落ちで、手元のキャッシュから読めるスレ。複数の一覧にあっても 1 つにまとめる。
 * @param {Array<Array<object>>} lists
 * @param {Set<string>} cachedIds
 */
export function droppedThreads(lists, cachedIds) {
  const seen = new Set()
  const out = []
  for (const list of lists) {
    for (const t of list || []) {
      if (t.datDropped && cachedIds.has(t.threadId) && !seen.has(t.threadId)) {
        seen.add(t.threadId)
        out.push(t)
      }
    }
  }
  return out
}

/**
 * 指定の順に並べ替える。指定に無いスレは後ろに残す（並べ替えの間に増えても失わない）。
 */
export function orderByIds(list, ids) {
  const byId = new Map(list.map((t) => [t.threadId, t]))
  const ordered = []
  for (const id of ids) {
    const t = byId.get(id)
    if (t) {
      ordered.push(t)
      byId.delete(id)
    }
  }
  return [...ordered, ...byId.values()]
}

/**
 * 監視しているスレ。監視を付けた新しい順（同時刻は控えの順）。
 * @param {Array<object>} watchList
 */
export function watchedThreads(watchList) {
  return watchList
    .filter((t) => t.watched)
    .map((t, i) => [t, i])
    .sort(
      (a, b) => (b[0].watchedAt || 0) - (a[0].watchedAt || 0) || a[1] - b[1],
    )
    .map(([t]) => t)
}

/**
 * 新着のあるスレを上に寄せる。新着のあるもの同士・無いもの同士は元の順を保つ。
 * @param {Array<object>} list
 * @param {(entry: object) => number} countOf 新着数を返す関数
 */
export function unreadFirst(list, countOf) {
  const unread = []
  const rest = []
  for (const t of list) {
    if (countOf(t) > 0) unread.push(t)
    else rest.push(t)
  }
  return unread.length === 0 ? list : [...unread, ...rest]
}

/** 監視できるスレの数（§9-8）。通知の巡回の量を抑えるため。dat 落ちは数えない。 */
export const MAX_WATCHED = 50

/** 上限に数える監視中のスレの数。dat 落ちは巡回しないので数えない。 */
export function aliveWatchedCount(watchList) {
  return (watchList || []).filter((t) => t.watched && !t.datDropped).length
}

/**
 * このスレに監視を付けられるか。既に監視中なら（外す操作なので）常に true。
 * @param {object[]} watchList
 * @param {string} threadId
 */
export function canAddWatch(watchList, threadId) {
  const entry = (watchList || []).find((t) => t.threadId === threadId)
  if (entry?.watched) return true
  return aliveWatchedCount(watchList) < MAX_WATCHED
}

/** 上限に達したときのトースト。 */
export const WATCH_LIMIT_TOAST = {
  title: `監視は ${MAX_WATCHED} 本までです`,
  body: 'dat 落ちしたスレは数えません',
}

/**
 * dat 落ちを下にまとめる。それぞれの中は渡された順（お気に入りの「手動」の並び）。
 * @param {object[]} list
 */
export function droppedLast(list) {
  const alive = []
  const dropped = []
  for (const t of list) (t.datDropped ? dropped : alive).push(t)
  return dropped.length === 0 ? list : [...alive, ...dropped]
}

/**
 * 「監視」の列の並び。新着あり → 新着なし → dat 落ち。それぞれの中は渡された順。
 * @param {object[]} list
 * @param {(t: object) => number} countOf
 */
export function watchOrder(list, countOf) {
  const unread = []
  const rest = []
  const dropped = []
  for (const t of list) {
    if (t.datDropped) dropped.push(t)
    else if (countOf(t) > 0) unread.push(t)
    else rest.push(t)
  }
  return [...unread, ...rest, ...dropped]
}

/**
 * 一覧の 1 行に出す値。監視リストにあれば、そちらのレス数と新着数を使う。
 * タイトルは監視リストの値を控えとして使う。
 */
export function withWatchInfo(entry, watchEntry) {
  if (!watchEntry) return entry
  return {
    ...entry,
    title: entry.title || watchEntry.title,
    boardName: entry.boardName || watchEntry.boardName,
    totalCount: watchEntry.totalCount,
    lastSeenCount: watchEntry.lastSeenCount,
    datDropped: watchEntry.datDropped ?? entry.datDropped,
  }
}

/**
 * 「ここまで読んだ」は利用者が自分で付ける印。スクロールで自動に進めていた頃の
 * 記録（`manualAt` が無い）は印として扱わない。
 */
export function manualReadMarkers(markers) {
  if (!markers || typeof markers !== 'object') return {}
  return Object.fromEntries(
    Object.entries(markers).filter(([, marker]) => marker?.manualAt),
  )
}

/**
 * スレタイの末尾の BE 番号 `[123456789]` を分ける。一覧では上の段に出す。
 * @returns {{title: string, tag: string}} 無ければ tag は空
 */
export function splitTitleTag(title) {
  const m = String(title || '').match(/^(.*\S)\s*\[(\d{6,12})\]\s*$/)
  return m ? { title: m[1], tag: m[2] } : { title: title || '', tag: '' }
}

/** 勢いの表示。「3,862/日」。 */
export function formatPerDay(perDay) {
  const n = Math.round(Number.isFinite(perDay) ? perDay : 0)
  return `${String(n).replace(/\B(?=(\d{3})+$)/g, ',')}/日`
}

/**
 * スレの履歴を丸ごと消す（スレ一覧の長押しの「履歴から削除」）。
 * 控え（監視・新着の基準）、最近、お気に入り、書き込み、「ここまで読んだ」の
 * どれからも消す。変わったものだけを返す（保存するものを絞るため）。
 *
 * @returns {{watchList?, recentOpened?, favorites?, myPosts?, readMarkers?}}
 */
export function forgetThreadRecords(state, threadId) {
  const out = {}
  for (const key of ['watchList', 'recentOpened', 'favorites', 'myPosts']) {
    const list = state[key] || []
    if (list.some((t) => t.threadId === threadId)) {
      out[key] = list.filter((t) => t.threadId !== threadId)
    }
  }
  if (state.readMarkers && state.readMarkers[threadId]) {
    const markers = { ...state.readMarkers }
    delete markers[threadId]
    out.readMarkers = markers
  }
  return out
}

/** スレ画面の「次の未読スレ」に持たせる候補の上限。 */
export const MAX_NEXT_UNREAD = 50

/**
 * 開いた行より後ろにある、新着のあるスレ（スレ画面の一番下の「次の未読スレ」）。
 * 開いた元の一覧の並び順のまま。dat 落ちは入れない。
 *
 * @param {object[]} rows 一覧に出している行（表示順）
 * @param {string} threadId 開いたスレ
 * @param {(t: object) => number} countOf 新着数を返す関数
 * @param {(t: object) => object} toRef 行をスレ画面へ渡す形にする関数
 *   （`threadId`, `threadUrl`, `boardUrl`, `boardName`, `title`, `totalCount`）
 */
export function unreadAfter(
  rows,
  threadId,
  countOf,
  toRef,
  max = MAX_NEXT_UNREAD,
) {
  const list = rows || []
  const at = list.findIndex((t) => t.threadId === threadId)
  if (at < 0) return []
  const out = []
  for (let i = at + 1; i < list.length && out.length < max; i += 1) {
    const t = list[i]
    if (t.datDropped || countOf(t) <= 0) continue
    out.push(toRef(t))
  }
  return out
}

/**
 * 候補のうち、いまも新着の残っている先頭のスレ。途中で読んだスレは飛ばす。
 * 新着数は、一覧で見た数と控え（監視リスト）の新しいほうから読んだ数を引く。
 *
 * @param {object[]} queue `unreadAfter` の結果
 * @param {object[]} watchList 控え
 * @returns {{ next: object, count: number, rest: object[] } | null}
 */
export function nextUnreadThread(queue, watchList) {
  const byId = new Map((watchList || []).map((w) => [w.threadId, w]))
  const list = queue || []
  for (let i = 0; i < list.length; i += 1) {
    const t = list[i]
    const seen = byId.get(t.threadId)
    if (!seen) continue
    const total = Math.max(t.totalCount || 0, seen.totalCount || 0)
    const count = total - (seen.lastSeenCount ?? seen.totalCount ?? 0)
    if (count > 0) return { next: t, count, rest: list.slice(i + 1) }
  }
  return null
}
