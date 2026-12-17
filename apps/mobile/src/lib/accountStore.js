/**
 * ログイン情報の保管。パスワードは Keychain / Keystore だけに置く（§9-7、同期もしない）。
 * Redux にも AsyncStorage にも入れない。
 */

import * as SecureStore from 'expo-secure-store'
import RCTNetworking from 'react-native/Libraries/Network/RCTNetworking'

const keyOf = (provider) => `ember.account.${provider}`

/** ログインできた情報を保管する。ログアウト中の印は外れる。 */
export async function saveAccount(provider, { email, password }) {
  await SecureStore.setItemAsync(
    keyOf(provider),
    JSON.stringify({ email, password }),
  )
}

/**
 * ログアウト中の印を付ける。情報は残すので、次はボタン 1 つで入り直せる。
 * 印があるあいだは起動時などに自動でログインしない。
 */
export async function markLoggedOut(provider) {
  const saved = await loadAccount(provider)
  if (!saved) return
  await SecureStore.setItemAsync(
    keyOf(provider),
    JSON.stringify({
      email: saved.email,
      password: saved.password,
      loggedOut: true,
    }),
  )
}

/** @returns {Promise<{email: string, password: string, loggedOut?: boolean}|null>} */
export async function loadAccount(provider) {
  try {
    const raw = await SecureStore.getItemAsync(keyOf(provider))
    return raw ? JSON.parse(raw) : null
  } catch (e) {
    console.warn(`[account] 読み込みに失敗: ${e?.name || 'error'}`)
    return null
  }
}

export async function removeAccount(provider) {
  await SecureStore.deleteItemAsync(keyOf(provider))
}

/** OS が持つ Cookie を消す。5ch のものだけを選んで消す手段が無いので全部消える。 */
export function clearCookies() {
  return new Promise((resolve) => {
    RCTNetworking.clearCookies(resolve)
  })
}
