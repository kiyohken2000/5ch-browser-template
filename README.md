# Ember

5ch.io 専用ブラウザ。デスクトップ版（Tauri + React）と、iOS / Android のモバイル版（React Native + Expo）があります。

## ダウンロード

### デスクトップ版

[GitHub Releases](https://github.com/kiyohken2000/5ch-browser-template/releases) から最新版のZIPをダウンロードして展開するだけで使えます。

- **Windows**: `ember-win-x64.zip`
- **macOS**: `ember-mac-arm64.zip`
- **Linux**: AppImage / deb / rpm（x86_64 / AArch64）

### モバイル版

- **iOS**: [App Store](https://apps.apple.com/jp/app/id6831091040)
- **Android**: [Google Play](https://play.google.com/store/apps/details?id=net.votepurchase.ember)

モバイル版の紹介: https://ember-5ch.pages.dev/mobile.html

公式サイト: https://ember-5ch.pages.dev

## 主な機能

### 閲覧

- 板一覧（カテゴリツリー / 検索フィルタ / Boards・Fav タブ切替）
- 板ボタンバー（お気に入り板をワンクリック、ドラッグ並べ替え、「お気に入り」ボタンからお気に入りスレの新着をまとめてタブで開く）
- スレ一覧（ソート / 検索 / 検索履歴 / NG / 未読管理 / 新着数 / 勢いバー / 経過時間色分け / dat 番号カラム / 新着スレ ★ マーク / カラム表示・順序切替）
- スレ一覧のソートを板ごとに記憶（板 / お気に入り / 最近開いたスレごとに最後の並び順で開く、ON/OFF）
- スレ一覧でタイトルが切れている行はマウスを置くと全文ポップアップ
- 全板スレタイ検索（スレ一覧の検索欄から全板のスレタイを横断検索、Ctrl+Enter で実行、AND / OR / 除外 / "フレーズ" / @板名 で絞り込み）
- レスビューア（ブロック表示 / アンカーポップアップ / ID 色分け / 被参照表示 / 新着マーカー / 自分のレス強調 / 自分への返信ハイライト / AA レス自動最適化）
- アンカー解析（`>>N` / `>>N-M` 範囲 / `>>N,M` カンマ区切り / ID 連鎖ホバー / ポップアップ内アンカークリックでジャンプ / ID ポップアップに被返信数バッジ / ポップアップ内のレス番号から「ここにレス」）
- 本文中の ID にマウスを置くとその ID の書き込みをポップアップ表示、クリックでコピー / NGID 追加メニュー（ID 色はライト / ダークそれぞれ専用）
- ← / → で選択中のレスの参照先・被参照レスをポップアップ表示、Escape でまとめて閉じる（無効化可）
- 長いレスの折りたたみ（行数・文字数のしきい値、折りたたみ後の表示文字数、「続きを読む」で全文展開）
- レス絞り込み「人気レス」（しきい値以上の `>>N` を受けたレスだけ表示、しきい値以上の ▼N を赤表示）
- OGP カード（本文中リンクをタイトル・画像付きカードで表示、ホバーで説明文全文・リンク先 URL 表示、トグル・既定 OFF）
- X（Twitter）ポストカード（本文中の X リンクを投稿者アイコン・本文・画像付きで表示、動画つきポストはカード内でインライン再生、トグル・既定 OFF、取得不可時は OGP カードにフォールバック）
- レス分類（キーワード単位でレス本文をハイライト / 絞込 / ヒット数表示、ドラッグ移動可能なパネル）
- スレ本文フィルタ（自分のレスのみ抽出 など）
- タブ式スレ閲覧（ドラッグ並べ替え / 右クリックメニュー / レス数バッジ / Ctrl+Shift+T で閉じたタブ復元 / ホイールクリックで閉じる / 右側・左側・他・すべてのタブを閉じる / タブをロックして誤操作で閉じない / タブバー右端のボタンから開いているタブの一覧で切替。一覧は板ごとにまとまり、見出しに板名・開いている本数・新着数を表示）
- 全タブ更新（開いているスレタブをまとめて更新、新着があったタブはタイトルが赤くなり増えたレス数を表示）
- 過去ログ倉庫スレ対応（read.cgi HTML フォールバック / Shift_JIS 自動デコード）
- 「ここまで読んだ」マーカー（区切り線 + 続きへジャンプ / ここまで読んだ位置からスレを開く設定 / レスのダブルクリックに割当可）
- 次スレ検索（950 レス超えで同板から類似タイトル新スレを検索、結果バナーまで自動スクロール）
- 最近開いたスレ / 最近書き込んだスレ / お気に入りスレ / dat 落ちキャッシュ表示モード（履歴は個別削除・見出しのゴミ箱から一括削除も可）
- お気に入りスレの新着数を自動確認、dat 落ちスレはグレーアウト
- 一括巡回（お気に入り・最近読んだ・最近書き込んだスレをまとめて新着チェック、更新ありスレを太赤字表示・更新件数バッジ）
- 起動時に前回のタブと板を自動復元（ON/OFF）/ シングルインスタンス起動（2 つ目は元のウィンドウを前面に出す）
- 自動更新（60 秒間隔・スレ一覧サイレントリフレッシュ・間隔は設定で変更可、更新のないスレは差分取得で通信量を抑える）
- オートスクロール（速度調整 5–500px/秒、A キーで切替、新着取得で追従）
- ID / ワッチョイ / BE クリックメニュー（コピー、レス抽出、NG / ハイライト登録、BE はスレ抽出・スレ立て履歴を外部サイトで確認）
- レス右クリックメニュー（レス URL / ID コピー、スレ全体コピー、整形済みドラッグ選択コピー、画像を保存、翻訳、レス支援、ハイライト、NG 追加 など）

### 画像 / 動画

- スレ内画像の自動サムネイル / ライトボックス / Ctrl+ホバー等倍プレビュー
- 画像ホバープレビュー（遅延時間設定、即時〜2000ms）
- プレビュー画像をウィンドウ内に収める（既定 OFF。OFF のままなら原寸表示 + Ctrl+ホイールで拡縮）
- サムネイルサイズ・画像サイズ制限 (KB) 設定
- サムネイルを自動で読み込まない設定（本文も画像一覧もプレースホルダのまま、クリック時だけ読み込み。YouTube サムネイルと動画の先読みも停止）
- 画像サイドペイン（一覧表示、アンカーからのジャンプ、レス番号ホバーでレスポップアップ）
- サムネイルマスク（強度をパーセント指定、ホバーで表示、起動時強制有効化、タイトルバーから即時切替）
- 画像 NG（知覚ハッシュで類似画像を自動ブロック、アイテムごとの閾値）
- 画像一括ダウンロード（スレ全体・レス単位）
- 画像アップロード（tadaup.jp、アップロード履歴）
- YouTube サムネイル表示（ON/OFF）/ サムネイル右クリックから動画 URL コピー・動画を開く
- YouTube PiP（別ウィンドウで再生、ドラッグ移動、サイズ・位置記憶、右クリックから閉じる・読み直し。Mac は既定ブラウザで開く）
- X（Twitter）動画つきポストのカード内インライン再生（GIF は無音ループ再生）
- 本文中の `video.twimg.com` 動画直リンクをサムネイル付きでインライン再生（URL リンクは従来どおり保持）

### 書き込み

- 引用 / プレビュー / sage トグル / 文字数カウンタ
- sage は書き込みごとの指定（開いたときの初期状態は設定で変更、メール欄の sage もチェックに反映）
- 絵文字ピッカー（投稿・スレ立てフォームからフローティング別ウィンドウで起動、ドラッグ移動可）
- 名前 / メール / フォントサイズ永続化、書き込み履歴 50 件
- 書き込み履歴パネル（ツールメニューから開く、行クリックでそのレスへ移動、絞り込み、全件 / 絞り込み分の一括削除、「書き込み履歴を残さない」設定）
- 送信ショートカット（Shift+Enter / Ctrl+Enter から選択）
- 投稿後も書き込み欄を閉じない設定
- BE / UPLIFT (Ronin) / どんぐり認証（ステータスバーから切替、起動時自動ログイン、ログアウト時 Cookie クリア）
- 投稿エラー詳細表示（curl 終了コード解釈、レスポンスボディ表示）
- ドラッグでウィンドウリサイズ可能、コンパクトレイアウト
- スレ全体をコピー（レス / タブメニューから）
- 投稿後の自動レスペインフォーカス
- 入力コンボ演出（連続入力で COMBO とランク、節目で花火、入力欄の赤熱と揺れ、「ｗ」連打で草、`>>番号` で該当レスが光る、書き込み成功でロケット打ち上げ、7 コンボごとの 777 スロットと上乗せチャンス。設定で ON/OFF）

### 通知

- 自分宛のレス（自分の書き込みへの `>>` アンカー）を検出して Discord に通知
- 自分が書き込んだスレのみを定期巡回（巡回間隔は 1〜180 分で設定）
- 通知にはスレタイ / レス番号 / 本文 / 名前 / 日付 / ID を含み、該当レスへ直接リンク
- Discord ユーザー ID を設定するとメンション付きで送信（サーバーの通知設定が「@メンションのみ」でもスマホにプッシュが届く）
- 独立した通知設定パネル（ファイル → 通知設定）、テスト送信ボタン付き、入力は自動保存
- Ember の起動中のみ動作（PC のスリープ中・終了中は通知されない）

### NG / ハイライト / お気に入り

- NG フィルタ（ワード / ID / 名前 / スレタイ、正規表現対応、`>>1` 除外、一括登録、アイテムごと ON/OFF、ダブルクリックでその場で語句を編集）
- アイテムごとの「ID 連鎖」（一致したレスと同じ ID・ワッチョイのレスもまとめて NG）
- NG レスへの返信を連鎖（あぼーん / 非表示を選択、既定 OFF）
- 連投 ID を自動 NG（何レス以上を対象にするか、非表示 / あぼーんを選択。開いているスレの中だけで効き、NG リストには溜まらない）
- 曖昧 NG（自然文のルールでレスを隠す。判定は端末内のローカル LLM だけで行い外部送信なし。隠れたレスは 1 行に畳まれクリックで復帰。隠したいレスの例からルール候補を生成）
- ワッチョイ NG（前半 / 後半を個別登録）
- スレタイ NG（別ウィンドウ管理）
- 画像 NG（前述）
- 強調表示（ワード / ID / 名前を 6 色プリセットでハイライト、本文・名前・ID をインライン表示）
- お気に入り（板 / スレ、ドラッグ並べ替え）

### マウスジェスチャ

- 各ジェスチャ（←→↑↓ や 2 方向の組合せ 12 パターン）に好きな動作を割当
- 割当可能 16 種: 前 / 次のタブ・タブを閉じる・他 / 右側 / 左側 / すべてのタブを閉じる・スレッド更新・全タブ更新・スレッド一覧を更新・キャッシュから削除・先頭 / 末尾へスクロール・ダークモード切替・設定を開く・サムネイルマスク切替
- マウスの戻るボタンでスレ一覧に戻る（「スレ一覧を自動で開閉する」と併用、スレッド窓も一緒に畳む）

### レイアウト / 外観

- 2 ペインレイアウト（板 | スレ・レス上下分割、ドラッグリサイズ）
- 狭い幅では板一覧・スレ一覧を上に縦積み（分割線の上下ドラッグで高さを変更、ダブルクリックで元の配分に戻す）
- リバー型レイアウト（板・スレ・本文を縦横に配置可能）
- 板一覧 / スレ一覧ペインの表示・非表示トグル（個別、状態保存）
- ツールバー / レスナビバー / ステータスバーの表示切替（Ctrl+1 / 2 / 3）/ スレタブバーの表示切替（Ctrl+4）
- 板ボタンバーの表示切替
- ツールバーの「スレッド窓を隠す」（レスペインを畳んでスレ一覧を全画面。一時的に畳む / 押したまま固定の 2 通り）
- UI サイズ（大 〜 最小）/ タブ幅（標準 〜 狭い）/ スレタブの文字サイズ
- タブの多段表示（タブバーを折り返して 1〜8 段、下端のドラッグで段数変更）
- タブ幅を揃える（スレタイの長さによらずタブ幅を固定し、多段タブでも右端を縦に揃える）
- ペインごとのフォントサイズ設定（板 / スレ / レス、10〜32px）
- 「文字を太くする」（オフ / 少し太く / しっかり太くの 3 段階）
- ID の色分けの ON/OFF（オフにすると ID を 20 色で塗らず控えめな灰色にする。手動でハイライトした ID の色は残る）
- フォント選択（MS ゴシック / MS Pゴシック / メイリオ / Yu Gothic UI / BIZ UDゴシック / Noto Sans JP / 等幅。選択肢は OS ごとに切替）
- ライト / ダークテーマ（タイトルバー連動、ツールバーから即時切替）
- ガラス効果（オフ / ウルトラ軽量 / 軽量 / フルの 4 段階、macOS タイトルバー連動）
- 入力時コンフェティ / 削除時パーティクルエフェクト（ON/OFF）

### ローカル LLM (AI)

- スレッド要約 / チャット / レス支援（投稿前 AI チェック）/ 翻訳 / 曖昧 NG の判定
- 完全ローカル推論で外部 API 不要、初回 DL 後はオフラインでも動作
- 翻訳は専用モデル Hy-MT2（Tencent 製・1.8B・33 言語、英 / 中簡 / 中繁 / 韓 などへ双方向）
- 曖昧 NG はゼロショット NLI 分類器、判定結果は SQLite にキャッシュ
- 複数モデル対応（Gemma 3 / Gemma 4 / Qwen3 など、AI 設定からワンクリック DL・有効化、リモートカタログ追従）
- Apple Silicon は Metal、Windows / Linux は Vulkan で GPU 推論
- 推論バックエンドを自動 / GPU / CPU から選択可能、推論キャンセル即時対応

### データ / 共有

- データフォルダの保存先変更（OneDrive / iCloud Drive / Google Drive 等を指定して複数 PC でお気に入り・NG・既読・認証・各種設定を共有）
- お気に入り / NG / 既読 / 認証は JSON、スレッドキャッシュと曖昧 NG の判定結果は SQLite で永続化

### その他

- 設定パネル 6 タブ（外観 / 画面・操作 / スレ一覧・レス / 画像・リンク / 書き込み / アカウント・データ）
- 設定をインストール直後の状態に戻すボタン
- メニューバー（ファイル / 表示 / ツール / ヘルプ）
- キーボードショートカット（Ctrl+W / Tab / R / Shift+Tab / Ctrl+1/2/3/4 / Ctrl+Shift+T / Ctrl+F / Ctrl+Shift+↑↓ / F5 / A / ↑↓ / ←→ / Escape / Enter 等）
- 検索フォーカス切替（Ctrl+F で最後に操作したペインに応じてスレタイ / レス本文検索を切替）
- スレ一覧の更新時にソート順を維持（ON/OFF）
- スレタイクリックでスレ一覧を更新（ON/OFF）
- レス選択時に該当レスへ自動スクロール（ON/OFF）
- レス本文の末尾に空行を追加（ON/OFF）
- 起動時に新バージョンを検出するとバージョン情報ダイアログを自動表示（バージョン毎に 1 回）
- ウィンドウ位置・サイズ・最大化状態の復元（Windows）
- 常に最前面トグル
- `5ch.net` → `5ch.io` 自動リダイレクト
- EXおろちつねる（bbspink.org/ex0ch）対応（5ch 互換プロトコル、bbsmenu 自動マージ、閲覧 + 書き込み、設定で表示/非表示切替）
- kenmo.org / 00c.org 対応（5ch 互換プロトコル、閲覧 + 書き込み + スレ立て、既定は非表示、板によっては初回のみブラウザでの認証が必要）
- エッヂ掲示板（bbs.eddibb.cc）対応（5ch 互換プロトコル、閲覧 + 書き込み、既定は非表示、初回のみブラウザでの認証が必要）
- URL 欄に貼り付けたスレッド URL から直接スレを開く（5ch / bbspink / EXおろちつねる、末尾 `l50` 付きも可）
- アプリ内更新チェック（latest.json 経由）
- Windows は `updater.exe` を同梱（バージョン情報の「更新する」から開くか、Ember を終了してから実行すると最新版に入れ替わる）
- macOS は「ヘルプ → バージョン情報」から最新版の確認・ダウンロード・入れ替え・再起動までまとめて実行

## 構成

```
5ch-browser-template/
├── apps/
│   ├── desktop/          # Tauri + React デスクトップアプリ
│   ├── mobile/           # モバイル版 (React Native + Expo、iOS / Android)
│   └── landing/          # 公式サイト (Cloudflare Pages)
├── crates/
│   ├── core-ai/          # ローカル LLM 推論 (llama-cpp-2) / モデル管理
│   ├── core-auth/        # BE / UPLIFT / どんぐり認証
│   ├── core-fetch/       # HTTP取得・投稿フロー
│   ├── core-parse/       # dat / subject.txt / bbsmenu パーサ
│   └── core-store/       # JSON永続化 / SQLiteキャッシュ
├── docs/                 # ドキュメント
└── scripts/              # ユーティリティスクリプト
```

## 開発

### 前提条件

- Rust stable
- Node.js v22+
- Tauri CLI（devDependencies に含まれる）
- **LLVM (libclang) + CMake** — `core-ai` の `llama-cpp-2` ビルドに必要
  - Windows: `winget install LLVM.LLVM Kitware.CMake` + `LIBCLANG_PATH=C:/Program Files/LLVM/bin`
  - macOS: `brew install llvm cmake` + `LIBCLANG_PATH=/opt/homebrew/opt/llvm/lib`
  - Linux: `apt install libclang-dev cmake`
- **Vulkan SDK** (Windows / Linux のみ) — GPU 推論用バックエンドのビルドに必要
  - Windows: `winget install KhronosGroup.VulkanSDK` (~600 MB) + Long Path 有効化が必要
    - 必要に応じて `CARGO_TARGET_DIR=C:\t` で MAX_PATH 超え回避
  - Linux: `apt install libvulkan-dev glslang-tools glslc spirv-headers`
  - macOS: Metal は CMake が自動検出 — 追加導入不要

> **利用者側 (ビルドしない場合)**: 上記は開発者向け。ZIP 展開で配布する exe には Vulkan ローダ (`vulkan-1.dll`) が同梱されており、ユーザーが追加で何かをインストールする必要はありません。ただし AI 機能を使うには **Vulkan 1.2+ 対応 GPU** が必要 (Apple Silicon は Metal で自動対応)。NVIDIA Kepler (GeForce 600/700 系) 等の Vulkan 非対応 / 破損 ICD 環境では AI 機能を有効化するとクラッシュします。

### セットアップ

```bash
cd apps/desktop
npm install

# 開発モード起動
npx tauri dev

# 本番ビルド
npx tauri build
```

### テスト

```bash
cd apps/desktop
npm run build && npm run test:smoke-ui   # UIスモークテスト
npm run test:e2e                          # E2Eテスト（Tauri必須）
```

### Linux

#### インストール

**deb (Debian):**  

```bash
sudo apt install ./ember-linux-{amd64|aarch64}.deb
```

**rpm (Fedora / RHEL):**  

```bash
sudo dnf install ./ember-linux-{amd64|aarch64}.rpm
```

**AppImage:**  

```bash
chmod +x ember-linux-{amd64|aarch64}.AppImage
./ember-linux-{amd64|aarch64}.AppImage
```

> **Linux版の既知の不具合**
>
> Tauri v2のLinux向けビルドには以下の既知の問題があります。  
>
> - **AppImageでWebKitクラッシュが発生する場合がある**  
>   一部の環境でAppImage起動時にWebKitGTKがクラッシュします。  
>   rpm/debパッケージの使用 または 自身でソースからビルドしたもの (`/<プロジェクトルート>/target/release/ember`) を使用することを推奨します。  
>   詳細: [tauri-apps/tauri#11988](https://github.com/tauri-apps/tauri/issues/11988)  
>
> - **NVIDIAプロプライエタリドライバ環境などで黒画面になる場合がある**  
>   WebKitGTK 2.40+のDMA-BUFレンダラーがNVIDIAドライバや一部の仮想GPU (KVM等) 環境で正しく動作せず、ウィンドウが真っ黒のまま表示されないことがあります。  
>   (コンソールにエラーは出ません)  
>   その場合は環境変数 `WEBKIT_DISABLE_DMABUF_RENDERER=1` を付けて起動してください。  
>
>     ```bash
>     # 一時的に試す
>     WEBKIT_DISABLE_DMABUF_RENDERER=1 ember
>
>     # 永続化する場合 (~/.bashrc または ~/.profile などに追記)
>     export WEBKIT_DISABLE_DMABUF_RENDERER=1
>
>     # .desktopファイルから起動する場合は Exec= 行を以下のように変更
>     # Exec=env WEBKIT_DISABLE_DMABUF_RENDERER=1 ember %U
>     ```

#### ビルド向け

**Debian:**  

```bash
sudo apt install build-essential libwebkit2gtk-4.1-dev libgtk-3-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf
```

**Fedora / RHEL:**  

```bash
sudo dnf group install "c-development"
sudo dnf install webkit2gtk4.1-devel gtk3-devel openssl-devel libxdo-devel libappindicator-gtk3-devel librsvg2-devel patchelf
```

## ドキュメント

| ファイル | 内容 |
|---------|------|
| [docs/DEVELOPER_GUIDE.md](docs/DEVELOPER_GUIDE.md) | 技術仕様・アーキテクチャ・開発手順 |
| [docs/DEPLOYMENT_RUNBOOK.md](docs/DEPLOYMENT_RUNBOOK.md) | リリース・デプロイ手順 |
| [docs/PROGRESS_TRACKER.md](docs/PROGRESS_TRACKER.md) | 実装進捗・未実装タスク |
| [docs/MOBILE_FEASIBILITY_STUDY.md](docs/MOBILE_FEASIBILITY_STUDY.md) | モバイル版の実装計画・画面仕様 |
| [docs/MOBILE_FEATURE_PARITY.md](docs/MOBILE_FEATURE_PARITY.md) | 上の機能一覧をモバイル版へどう運ぶかの対応表 |
| [docs/STORE_METADATA.md](docs/STORE_METADATA.md) | モバイル版のストア掲載文面・審査の記録 |
| [docs/BRUSHUP_PLAN.md](docs/BRUSHUP_PLAN.md) | 改善案の採否の記録 |
| [docs/SYNC_IMPLEMENTATION.md](docs/SYNC_IMPLEMENTATION.md) | モバイル版とのデータ同期の実装仕様（経緯は [docs/SYNC_PLAN.md](docs/SYNC_PLAN.md)） |

## 既定方針

- ZIP 展開で即実行（インストーラーなし）
- 5ch ドメインは `5ch.io` 正規化
- BE / UPLIFT は必須

## サードパーティライセンス

Windows 配布 ZIP には以下のサードパーティ製バイナリが同梱されています。

| 同梱物 | ライセンス | 出所 | 同梱ライセンスファイル |
|--------|----------|------|---------------------|
| `vulkan-1.dll` (Vulkan Loader) | Apache License 2.0 | [KhronosGroup/Vulkan-Loader](https://github.com/KhronosGroup/Vulkan-Loader) | `VULKAN-LOADER-LICENSE.txt` / `VULKAN-LOADER-ATTRIBUTION.txt` |

ライセンス本文と attribution は ZIP 内の exe と同階層に配置されています。
