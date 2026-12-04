/**
 * ナビゲーション（§7）。
 *
 * ボイラープレートはログインの有無で分岐する作りだったが、**Ember に
 * アプリレベルのログインは無い。** 5ch の認証（Ronin / BE / どんぐり）は
 * 投稿のときだけ要るもので、読むだけなら不要なので M2 で投稿画面側に付ける。
 *
 *   BottomTabs
 *   ├─ ホーム    監視リスト
 *   ├─ 板        カテゴリツリー → スレ一覧
 *   ├─ 検索      スレ横断検索
 *   ├─ 通知      出した通知の履歴（通知がオンのときだけ出す）
 *   └─ 設定      表示設定 + NG 管理
 *   タブの最上位の画面にヘッダーは置かない。どの画面かはタブバーで分かるので、
 *   その高さを中身に回す。戻る操作が要るスレ一覧とスレビューには残す。
 *   スレビューはタブの外のルートスタックに push する（§7）。**同時に開くスレは
 *   1 つだけ**で、タブバーは隠れて本文が広くなる。スレ間の移動はホームから
 *
 * `ember://` で外部からスレと板を開ける（§8-1）。URL は開く先の画面で
 * `parseBoardLocation` を通るので、対応ホスト以外は取得前に止まる。
 *   ember://thread?threadUrl=<スレ URL>
 *   ember://board?boardUrl=<板 URL>&boardName=<板名>
 *   ember://search / ember://settings / ember://notifications
 * 通知をタップすると、そのスレ（まとめた通知なら通知タブ）を開いて既読にする。
 * 書き込み画面はスレビューから全画面モーダルで開く。リンクからは開けない。
 */

import * as Notifications from 'expo-notifications'
import { useShareIntent } from 'expo-share-intent'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  NavigationContainer,
  useNavigationContainerRef,
  DefaultTheme,
  DarkTheme,
} from '@react-navigation/native'
import { createStackNavigator } from '@react-navigation/stack'
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs'
import { AppState, Platform, StatusBar, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Toast from 'react-native-toast-message'
import { useSelector } from 'react-redux'

import Icon from 'components/Icon'
import { makeToastConfig } from 'components/toastConfig'
import {
  badgeLabel,
  markThreadHistoryRead,
  unreadCount,
} from 'lib/notifyHistory'
import { sharedUrl, shareTarget } from 'lib/shareTarget'
import useIdExpiry from 'utils/useIdExpiry'
import useNotifyHistory from 'utils/useNotifyHistory'
import Boards from 'scenes/boards/Boards'
import Home from 'scenes/home/Home'
import NotificationList from 'scenes/notifications/Notifications'
import Post from 'scenes/post/Post'
import Search from 'scenes/search/Search'
import AccountSettings from 'scenes/settings/AccountSettings'
import ComposeSettings from 'scenes/settings/ComposeSettings'
import DataSettings from 'scenes/settings/DataSettings'
import DisplaySettings from 'scenes/settings/DisplaySettings'
import FavoritesOrder from 'scenes/home/FavoritesOrder'
import FontSettings from 'scenes/settings/FontSettings'
import HighlightSettings from 'scenes/settings/HighlightSettings'
import AiBenchmark from 'scenes/settings/AiBenchmark'
import AiSettings from 'scenes/settings/AiSettings'
import ImageNgSettings from 'scenes/settings/ImageNgSettings'
import MediaSettings from 'scenes/settings/MediaSettings'
import NetworkSettings from 'scenes/settings/NetworkSettings'
import NgSettings from 'scenes/settings/NgSettings'
import NotificationSettings from 'scenes/settings/NotificationSettings'
import UploadHistory from 'scenes/settings/UploadHistory'
import PostHistory from 'scenes/settings/PostHistory'
import ReadingSettings from 'scenes/settings/ReadingSettings'
import Terms from 'scenes/settings/Terms'
import Settings from 'scenes/settings/Settings'
import ThreadAlertEdit from 'scenes/settings/ThreadAlertEdit'
import ThreadListSettings from 'scenes/settings/ThreadListSettings'
import HomeSettings from 'scenes/settings/HomeSettings'
import Thread from 'scenes/thread/Thread'
import Threads from 'scenes/threads/Threads'
import { useEmberTheme } from 'theme/ember'

const Tab = createBottomTabNavigator()
const Stack = createStackNavigator()
const RootStack = createStackNavigator()

const linking = {
  prefixes: ['ember://'],
  config: {
    // リンクから起動しても、スレの下にタブを置いて戻れるようにする
    initialRouteName: 'Tabs',
    screens: {
      Tabs: {
        screens: {
          HomeTab: { screens: { Watch: 'home' } },
          BoardTab: {
            initialRouteName: 'Boards',
            screens: { Boards: 'boards', Threads: 'board' },
          },
          SearchTab: { screens: { SearchTop: 'search' } },
          NotifyTab: { screens: { NotifyTop: 'notifications' } },
          SettingsTab: { screens: { SettingsTop: 'settings' } },
        },
      },
      Thread: 'thread',
    },
  },
}

/** トーストがヘッダーに隠れないよう、ヘッダーの下まで下げる量。 */
const TOAST_HEADER_CLEARANCE = (Platform.OS === 'ios' ? 44 : 56) + 8

/**
 * ヘッダーを外した画面の上端をステータスバーの下に揃える。
 * 上端の色は、画面の最上部がバーならバーの色に、そうでなければ背景色に合わせる。
 */
function belowStatusBar(Scene, { bar = false } = {}) {
  return function TabTopScene(props) {
    const theme = useEmberTheme()
    const insets = useSafeAreaInsets()
    return (
      <View
        style={{
          flex: 1,
          paddingTop: insets.top,
          backgroundColor: bar ? theme.surface : theme.bg,
        }}
      >
        <Scene {...props} />
      </View>
    )
  }
}

/**
 * スレが変わったら画面を作り直す。リンクや共有で別のスレを開くと同じ画面が
 * 使い回され、前のスレの本文が残ったまま新しいスレとして扱われてしまうため。
 */
function ThreadForUrl(props) {
  const { route } = props
  return <Thread key={route.params?.threadUrl} {...props} />
}

const HomeTop = belowStatusBar(Home)
const BoardsTop = belowStatusBar(Boards, { bar: true })
const SearchTop = belowStatusBar(Search, { bar: true })
const SettingsTop = belowStatusBar(Settings)
const NotifyTop = belowStatusBar(NotificationList, { bar: true })
const NO_HEADER = { headerShown: false }

const tabIcon =
  (name) =>
  ({ color, size }) =>
    <Icon name={name} color={color} size={size} />

function stackScreens(theme) {
  return {
    headerStyle: { backgroundColor: theme.surface },
    headerTintColor: theme.text,
    headerTitleStyle: { fontSize: 16 },
    headerBackButtonDisplayMode: 'minimal',
    cardStyle: { backgroundColor: theme.bg },
  }
}

function HomeStack() {
  const theme = useEmberTheme()
  return (
    <Stack.Navigator screenOptions={stackScreens(theme)}>
      <Stack.Screen name="Watch" component={HomeTop} options={NO_HEADER} />
      <Stack.Screen
        name="FavoritesOrder"
        component={FavoritesOrder}
        options={{
          title: 'お気に入りの並べ替え',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
    </Stack.Navigator>
  )
}

function BoardStack() {
  const theme = useEmberTheme()
  return (
    <Stack.Navigator screenOptions={stackScreens(theme)}>
      <Stack.Screen name="Boards" component={BoardsTop} options={NO_HEADER} />
      <Stack.Screen
        name="Threads"
        component={Threads}
        options={{ headerBackAccessibilityLabel: '戻る' }}
      />
    </Stack.Navigator>
  )
}

function SearchStack() {
  const theme = useEmberTheme()
  return (
    <Stack.Navigator screenOptions={stackScreens(theme)}>
      <Stack.Screen
        name="SearchTop"
        component={SearchTop}
        options={NO_HEADER}
      />
    </Stack.Navigator>
  )
}

function NotifyStack() {
  const theme = useEmberTheme()
  return (
    <Stack.Navigator screenOptions={stackScreens(theme)}>
      <Stack.Screen
        name="NotifyTop"
        component={NotifyTop}
        options={NO_HEADER}
      />
    </Stack.Navigator>
  )
}

function SettingsStack() {
  const theme = useEmberTheme()
  return (
    <Stack.Navigator screenOptions={stackScreens(theme)}>
      <Stack.Screen
        name="SettingsTop"
        component={SettingsTop}
        options={NO_HEADER}
      />
      {[
        ['DisplaySettings', DisplaySettings, '表示'],
        ['ReadingSettings', ReadingSettings, 'スレを読む'],
        ['HomeSettings', HomeSettings, 'ホーム'],
        ['ThreadListSettings', ThreadListSettings, 'スレ一覧'],
        ['MediaSettings', MediaSettings, '画像とリンク'],
        ['ComposeSettings', ComposeSettings, '書き込み'],
        ['DataSettings', DataSettings, '履歴とキャッシュ'],
        ['NetworkSettings', NetworkSettings, '通信'],
        ['NotificationSettings', NotificationSettings, '通知'],
      ].map(([name, component, title]) => (
        <Stack.Screen
          key={name}
          name={name}
          component={component}
          options={{ title, headerBackAccessibilityLabel: '戻る' }}
        />
      ))}
      <Stack.Screen
        name="AccountSettings"
        component={AccountSettings}
        options={{
          title: 'アカウント',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
      <Stack.Screen
        name="PostHistory"
        component={PostHistory}
        options={{
          title: '書き込み履歴',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
      <Stack.Screen
        name="Terms"
        component={Terms}
        options={{
          title: '利用条件',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
      <Stack.Screen
        name="NgSettings"
        component={NgSettings}
        options={{
          title: 'NG 管理',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
      <Stack.Screen
        name="AiSettings"
        component={AiSettings}
        options={{
          title: 'AI',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
      <Stack.Screen
        name="AiBenchmark"
        component={AiBenchmark}
        options={{
          title: 'AI ベンチマーク',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
      <Stack.Screen
        name="ImageNgSettings"
        component={ImageNgSettings}
        options={{
          title: '画像 NG',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
      <Stack.Screen
        name="UploadHistory"
        component={UploadHistory}
        options={{
          title: 'アップロード履歴',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
      <Stack.Screen
        name="FontSettings"
        component={FontSettings}
        options={({ route }) => ({
          title: route.params.title,
          headerBackAccessibilityLabel: '戻る',
        })}
      />
      <Stack.Screen
        name="HighlightSettings"
        component={HighlightSettings}
        options={{
          title: '強調表示',
          headerBackAccessibilityLabel: '戻る',
        }}
      />
    </Stack.Navigator>
  )
}

function Tabs() {
  const theme = useEmberTheme()
  const notifyEnabled = useSelector((state) => !!state.settings.notifyEnabled)
  const history = useNotifyHistory()
  return (
    <Tab.Navigator
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: theme.accent,
        tabBarInactiveTintColor: theme.textFaint,
        tabBarStyle: {
          backgroundColor: theme.surface,
          borderTopColor: theme.border,
        },
      }}
    >
      <Tab.Screen
        name="HomeTab"
        component={HomeStack}
        options={{ title: 'ホーム', tabBarIcon: tabIcon('home') }}
      />
      <Tab.Screen
        name="BoardTab"
        component={BoardStack}
        options={{ title: '板', tabBarIcon: tabIcon('boards') }}
      />
      <Tab.Screen
        name="SearchTab"
        component={SearchStack}
        options={{ title: '検索', tabBarIcon: tabIcon('search') }}
      />
      {notifyEnabled ? (
        <Tab.Screen
          name="NotifyTab"
          component={NotifyStack}
          options={{
            title: '通知',
            tabBarIcon: tabIcon('bell'),
            tabBarBadge: badgeLabel(unreadCount(history)),
            tabBarBadgeStyle: {
              backgroundColor: theme.badge,
              color: theme.badgeText,
              fontSize: 11,
            },
          }}
        />
      ) : null}
      <Tab.Screen
        name="SettingsTab"
        component={SettingsStack}
        options={{ title: '設定', tabBarIcon: tabIcon('settings') }}
      />
    </Tab.Navigator>
  )
}

export default function Navigation() {
  const theme = useEmberTheme()
  const insets = useSafeAreaInsets()
  // トーストもダークモードに合わせる
  const toastConfig = useMemo(() => makeToastConfig(theme), [theme])
  const navRef = useNavigationContainerRef()
  const [navReady, setNavReady] = useState(false)
  useIdExpiry()
  const { hasShareIntent, shareIntent, resetShareIntent, error } =
    useShareIntent()

  useEffect(() => {
    if (error) console.warn(`[share] 共有を受け取れない: ${error}`)
  }, [error])

  // 通知のタップ。そのスレ（まとめた通知なら通知タブ）を開き、履歴を既読にする。
  // アプリが閉じていたときのタップは起動後に getLastNotificationResponseAsync で拾う
  const notifyEnabled = useSelector((state) => !!state.settings.notifyEnabled)
  const handledTaps = useRef(new Set())
  useEffect(() => {
    if (!navReady) return undefined
    const handle = (response) => {
      const request = response?.notification?.request
      const id = request?.identifier
      if (!request || (id && handledTaps.current.has(id))) return
      if (id) handledTaps.current.add(id)
      const data = request.content?.data || {}
      if (Array.isArray(data.historyIds) && data.historyIds.length > 0) {
        markThreadHistoryRead(data.historyIds).catch((e) =>
          console.warn(`[notify] 既読にできない: ${e?.message || e}`),
        )
      }
      const { open } = data
      if (open?.threadUrl) {
        navRef.navigate('Thread', {
          threadUrl: open.threadUrl,
          boardUrl: open.boardUrl,
          boardName: open.boardName,
          title: open.title,
        })
      } else if (open?.tab === 'notify' && notifyEnabled) {
        navRef.navigate('Tabs', { screen: 'NotifyTab' })
      }
    }
    const sub = Notifications.addNotificationResponseReceivedListener(handle)
    Notifications.getLastNotificationResponseAsync()
      .then(async (response) => {
        if (!response) return
        handle(response)
        await Notifications.clearLastNotificationResponseAsync()
      })
      .catch((e) =>
        console.warn(
          `[notify] 起動のきっかけの通知を読めない: ${e?.message || e}`,
        ),
      )
    return () => sub.remove()
  }, [navReady, navRef, notifyEnabled])

  // 時計やバッテリーの色を、前面に戻ったときと画面を移ったときに送り直す。
  // <StatusBar> は値が変わったときしか iOS に送らないため、共有シートやカメラなど
  // iOS の画面を閉じたあとに白文字のまま残ることがある。
  const barStyle = theme.dark ? 'light-content' : 'dark-content'
  const reapplyBarStyle = useCallback(() => {
    StatusBar.setBarStyle(barStyle, false)
  }, [barStyle])
  // テーマが変わったときも必ず送る（裏にいる間の切り替えで送り損ねることがある）
  useEffect(() => {
    reapplyBarStyle()
  }, [reapplyBarStyle])
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') reapplyBarStyle()
    })
    return () => sub.remove()
  }, [reapplyBarStyle])

  // 共有シートから来た 5ch の URL を開く（§6-3）
  useEffect(() => {
    if (!hasShareIntent || !navReady) return
    const target = shareTarget(sharedUrl(shareIntent))
    if (target) {
      navRef.navigate(target.name, target.params)
    } else {
      Toast.show({ type: 'info', text1: '5ch の URL ではありません' })
    }
    resetShareIntent()
  }, [hasShareIntent, shareIntent, navReady, navRef, resetShareIntent])

  const navTheme = {
    ...(theme.dark ? DarkTheme : DefaultTheme),
    colors: {
      ...(theme.dark ? DarkTheme : DefaultTheme).colors,
      background: theme.bg,
      card: theme.surface,
      text: theme.text,
      border: theme.border,
      primary: theme.accent,
    },
  }

  return (
    <>
      <StatusBar barStyle={barStyle} />
      <NavigationContainer
        ref={navRef}
        onStateChange={reapplyBarStyle}
        theme={navTheme}
        linking={linking}
        onReady={() => setNavReady(true)}
      >
        <RootStack.Navigator screenOptions={stackScreens(theme)}>
          <RootStack.Screen
            name="Tabs"
            component={Tabs}
            options={{ headerShown: false }}
          />
          <RootStack.Screen
            name="Thread"
            component={ThreadForUrl}
            // 「次の未読スレ」で入れ替えるときは動かさない。JS スタックの replace を
            // アニメーション付きで続けると react-native-screens が落ちる（iOS）
            options={({ route }) => ({
              headerBackAccessibilityLabel: '戻る',
              ...(route.params?.replaced ? { animation: 'none' } : null),
            })}
          />
          <RootStack.Screen
            name="ThreadAlertEdit"
            component={ThreadAlertEdit}
            options={({ route }) => ({
              title: route.params?.id
                ? 'スレ立て通知の編集'
                : 'スレ立て通知の追加',
              headerBackAccessibilityLabel: '戻る',
            })}
          />
          <RootStack.Screen
            name="Post"
            component={Post}
            options={{
              presentation: 'modal',
              headerBackAccessibilityLabel: '閉じる',
            }}
          />
        </RootStack.Navigator>
      </NavigationContainer>
      <Toast
        config={toastConfig}
        topOffset={insets.top + TOAST_HEADER_CLEARANCE}
      />
    </>
  )
}
