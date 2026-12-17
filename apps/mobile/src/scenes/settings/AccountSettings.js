/**
 * アカウント（§7, §11-4）。BE と UPLIFT にログインすると、書き込みに反映される。
 * パスワードは端末の安全な保管場所にだけ置き、次回の起動で自動的にログインし直す。
 */

import React, { useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { useDispatch, useSelector } from 'react-redux'

import SettingsSection from 'components/SettingsSection'
import { loadAccount, removeAccount } from 'lib/accountStore'
import { ACCOUNTS } from 'lib/auth'
import { loginAccount, logoutAccount } from 'slices/account.slice'
import { useEmberTheme } from 'theme/ember'

function AccountCard({ provider }) {
  const theme = useEmberTheme()
  const dispatch = useDispatch()
  const { status, message } = useSelector((state) => state.account[provider])
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  // 保管した情報があるか（ログアウトしても残る）。削除ボタンを出すかに使う
  const [hasSaved, setHasSaved] = useState(false)
  // 'idle' → 'confirm'（もう一度押すと消す）
  const [removePhase, setRemovePhase] = useState('idle')
  const { label, userLabel } = ACCOUNTS[provider]
  const editable = status === 'out'
  const canLogin = editable && email.trim() && password
  const canRemove = editable && hasSaved

  const prevStatus = useRef(null)

  // 保管した情報を入力欄に入れておく。ログイン中は何で入っているかを見せ、
  // ログアウト中はボタン 1 つで入り直せるようにする。入れるのは画面を開いたとき、
  // ログインできたとき、ログアウトした直後だけ。ログインに失敗したあとは、
  // 打ち込んだ内容を上書きしない
  useEffect(() => {
    const prev = prevStatus.current
    prevStatus.current = status
    if (status === 'busy') return undefined
    const fill = prev === null || status === 'in' || prev === 'in'
    let alive = true
    loadAccount(provider).then((saved) => {
      if (!alive) return
      setHasSaved(!!saved)
      setRemovePhase('idle')
      if (saved && fill) {
        setEmail(saved.email || '')
        setPassword(saved.password || '')
      }
    })
    return () => {
      alive = false
    }
  }, [provider, status])

  const login = () => {
    if (!canLogin) return
    dispatch(loginAccount({ provider, email, password }))
  }

  const removeSaved = async () => {
    if (!canRemove) return
    if (removePhase !== 'confirm') {
      setRemovePhase('confirm')
      return
    }
    try {
      await removeAccount(provider)
      setHasSaved(false)
      setEmail('')
      setPassword('')
    } catch (e) {
      console.warn(`[account] 保存した情報を削除できない: ${e?.name}`)
    }
    setRemovePhase('idle')
  }

  // 状態が変わっても行の数は変えない（画面が動かないように）。変わるのは文字とボタンだけ
  const inputColor = editable ? theme.text : theme.textDim
  let statusText = message || ''
  let statusColor = theme.danger
  if (status === 'in') {
    statusText = 'ログイン中'
    statusColor = theme.text
  }

  let action
  if (status === 'busy') {
    action = <ActivityIndicator color={theme.accent} />
  } else if (status === 'in') {
    action = (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label} からログアウト`}
        hitSlop={8}
        onPress={() => dispatch(logoutAccount({ provider }))}
      >
        <Text style={{ color: theme.danger }}>ログアウト</Text>
      </Pressable>
    )
  } else {
    action = (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label} にログイン`}
        accessibilityState={{ disabled: !canLogin }}
        disabled={!canLogin}
        hitSlop={8}
        onPress={login}
      >
        <Text
          style={{
            color: canLogin ? theme.accent : theme.textFaint,
            fontWeight: '600',
          }}
        >
          ログイン
        </Text>
      </Pressable>
    )
  }

  return (
    <SettingsSection title={label} theme={theme}>
      <View style={[styles.field, { borderColor: theme.border }]}>
        <TextInput
          accessibilityLabel={`${label} の${userLabel}`}
          value={email}
          onChangeText={setEmail}
          editable={editable}
          placeholder={userLabel}
          placeholderTextColor={theme.textFaint}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          textContentType="username"
          autoComplete="username"
          style={[styles.input, { color: inputColor }]}
        />
      </View>
      <View style={[styles.field, { borderColor: theme.border }]}>
        <TextInput
          accessibilityLabel={`${label} のパスワード`}
          value={password}
          onChangeText={setPassword}
          editable={editable}
          placeholder="パスワード"
          placeholderTextColor={theme.textFaint}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          textContentType="password"
          autoComplete="password"
          onSubmitEditing={login}
          style={[styles.input, { color: inputColor }]}
        />
      </View>
      <View style={[styles.row, { borderColor: theme.border }]}>
        <Text style={[styles.message, { color: statusColor }]}>
          {statusText}
        </Text>
        {action}
      </View>
      <View style={[styles.row, { borderColor: theme.border }]}>
        <Text style={[styles.message, { color: theme.textDim }]}>
          {removePhase === 'confirm' && canRemove
            ? 'もう一度押すと削除します'
            : ''}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${label} の保存した情報を削除`}
          accessibilityState={{ disabled: !canRemove }}
          disabled={!canRemove}
          hitSlop={8}
          onPress={removeSaved}
        >
          <Text style={{ color: canRemove ? theme.danger : theme.textFaint }}>
            保存した情報を削除
          </Text>
        </Pressable>
      </View>
    </SettingsSection>
  )
}

export default function AccountSettings() {
  const theme = useEmberTheme()
  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: theme.bg }]}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      {Object.keys(ACCOUNTS).map((provider) => (
        <AccountCard key={provider} provider={provider} />
      ))}
      <Text style={[styles.note, { color: theme.textDim }]}>
        ログイン情報はこの端末の安全な保管場所にだけ保存します。次回の起動から自動でログインします。ログアウトしても情報は残るので、「ログイン」を押すだけで戻れます。BE
        でログインすると、書き込みに BE の情報が表示されます。
      </Text>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingVertical: 16, gap: 20 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 12,
    // ボタンとぐるぐるの高さの違いで行が伸び縮みしないように
    minHeight: 48,
  },
  field: {
    paddingHorizontal: 20,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  input: { fontSize: 15, paddingVertical: 6 },
  message: { flex: 1, fontSize: 12 },
  note: { fontSize: 12, lineHeight: 18, paddingHorizontal: 20 },
})
