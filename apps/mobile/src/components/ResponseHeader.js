/**
 * レスの見出し。本文リストとシートで同じものを使う。
 *
 * 色と項目はデスクトップ版に揃える（番号 / 名前 / ワッチョイ / メール / ▼N、日付 / ID / BE）。
 * 画面が狭いので、名前は折り返し、ID と BE は 2 行目の右に寄せる（入らなければ 3 行目の右）。
 */

import { highlightStyle, matchColor, splitHighlights } from 'lib/highlights'
import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { POPULAR_MIN_BACKLINKS } from 'lib/extract'
import { idColor, idIcon } from 'lib/idcolor'
import { splitNameWatchoi } from 'lib/parse'

export default function ResponseHeader({
  row,
  theme,
  fontSize,
  headerFontSize,
  backlinks,
  mine,
  replyToMe,
  idSeq,
  onId,
  onBacklinks,
  onBe,
  highlights,
  isNew,
  idColors = true,
  nameColor = true,
}) {
  const { name, watchoi } = splitNameWatchoi(row.name)
  const idHighlight = matchColor(row.id, highlights?.ids)
  // ヘッダーの基準。設定が無ければ本文より 3pt 小さく（以前の見た目）
  const base = headerFontSize ?? fontSize - 3
  const small = base - 1
  // 色分けを切っても形のアイコンは残すので、同じ人かどうかは見分けられる
  const color = idColors ? idColor(row.id, theme.dark) : null

  return (
    <View style={styles.wrap}>
      <View style={styles.line}>
        <Text
          style={[styles.no, { color: theme.resNo, fontSize: base }]}
        >
          {row.no}
        </Text>
        {isNew ? (
          <Text
            style={[styles.newMark, { color: theme.accent, fontSize: small }]}
          >
            New!
          </Text>
        ) : null}
        {mine ? (
          <Text style={[styles.tag, { color: theme.mine, fontSize: small }]}>
            [自分]
          </Text>
        ) : null}
        {replyToMe ? (
          <Text style={[styles.tag, { color: theme.reply, fontSize: small }]}>
            [自分宛]
          </Text>
        ) : null}
        <Text
          style={[
            styles.name,
            {
              color: nameColor ? theme.resName : theme.text,
              fontSize: base,
            },
          ]}
        >
          {splitHighlights(name || '名無し', highlights?.names).map((part, i) =>
            part.color ? (
              <Text key={i} style={highlightStyle(part.color)}>
                {part.text}
              </Text>
            ) : (
              part.text
            ),
          )}
        </Text>
        {watchoi ? (
          // 名前の強調はワッチョイ（IP 表示スレでは IP も入る）にも当てる。
          // 名前の NG がワッチョイ込みの名前欄で照合するのと揃える
          <Text style={{ color: theme.textDim, fontSize: small }}>
            (
            {splitHighlights(watchoi, highlights?.names).map((part, i) =>
              part.color ? (
                <Text key={i} style={highlightStyle(part.color)}>
                  {part.text}
                </Text>
              ) : (
                part.text
              ),
            )}
            )
          </Text>
        ) : null}
        {row.mail ? (
          <Text style={{ color: theme.textDim, fontSize: small }}>
            [{row.mail}]
          </Text>
        ) : null}
        {backlinks && backlinks.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`レス ${row.no} への返信 ${backlinks.length} 件`}
            onPress={() => onBacklinks && onBacklinks(row.no)}
            hitSlop={8}
          >
            <Text
              style={[
                styles.backlinks,
                {
                  color:
                    backlinks.length >= POPULAR_MIN_BACKLINKS
                      ? theme.danger
                      : theme.link,
                  fontSize: base,
                },
              ]}
            >
              ▼{backlinks.length}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.line2}>
        <Text style={{ color: theme.textFaint, fontSize: small }}>
          {row.date}
        </Text>
        <View style={styles.right}>
          {row.id ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`ID:${row.id}`}
              onPress={() => onId && onId(row.id)}
              hitSlop={6}
            >
              <Text
                style={[
                  styles.id,
                  { color: color || theme.textDim, fontSize: small },
                  idHighlight ? highlightStyle(idHighlight) : null,
                ]}
              >
                {idIcon(row.id)} ID:{row.id}
                {idSeq && idSeq.count > 1
                  ? `(${idSeq.seq}/${idSeq.count})`
                  : ''}
              </Text>
            </Pressable>
          ) : null}
          {row.be ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`BE:${row.be}`}
              hitSlop={6}
              disabled={!onBe}
              onPress={() => onBe && onBe(row.be)}
            >
              <Text style={{ color: theme.be, fontSize: small }}>
                BE:{row.be}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  newMark: { fontWeight: '700' },
  wrap: { gap: 1 },
  line: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: 5,
  },
  line2: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    columnGap: 8,
  },
  // ID と BE は折り返さず横 1 列に並べる。日付の横に入らなければ、まとめて次の行の
  // 右端へ回る。枠の中で折り返すと、枠の幅が 1 行ぶんのまま残って右端に寄らず、
  // 上下に積んだ ID と BE のタップの判定も重なってしまう
  right: {
    flexDirection: 'row',
    flexWrap: 'nowrap',
    flexShrink: 1,
    alignItems: 'baseline',
    columnGap: 12,
    marginLeft: 'auto',
  },
  no: { fontWeight: '700' },
  name: { fontWeight: '700' },
  tag: { fontWeight: '700' },
  backlinks: { fontWeight: '700' },
  id: { fontWeight: '600' },
})
