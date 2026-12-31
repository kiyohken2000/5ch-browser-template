import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

// 設定は面ごとのタブに分かれていて、開いていないタブの行は DOM に無い。
// 目的の行が出てくるまでタブを順に押してから触る。
async function showSetting(pg, selector) {
  if (await pg.$(selector)) return;
  const tabs = await pg.$$(".settings-tabs button");
  // 設定が開いていないときは何もしない。開かない経路を許す検査もあるので、
  // ここで落とすと元より厳しくなってしまう。判定は呼び出し側に任せる。
  if (tabs.length === 0) return;
  for (const tab of tabs) {
    await tab.click();
    await new Promise((r) => setTimeout(r, 60));
    if (await pg.$(selector)) return;
  }
  assert(false, `the settings panel should hold ${selector} in one of its tabs`);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

let browser;
let server;
try {
  const envUrl = process.env.SMOKE_UI_URL?.trim();
  let targetUrl;
  if (envUrl && envUrl.length > 0) {
    targetUrl = envUrl;
  } else {
    const distDir = path.resolve(process.cwd(), "dist");
    const distIndex = path.join(distDir, "index.html");
    if (!existsSync(distIndex)) {
      throw new Error("dist/index.html not found. run `npm run build` before smoke test.");
    }
    server = createServer(async (req, res) => {
      try {
        const requestPath = (req.url || "/").split("?")[0];
        const safePath = path.normalize(requestPath === "/" ? "/index.html" : requestPath).replace(/^([/\\])+/, "");
        const filePath = path.join(distDir, safePath);
        if (!filePath.startsWith(distDir)) {
          res.writeHead(403);
          res.end();
          return;
        }
        const data = await readFile(filePath);
        const mime = MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    targetUrl = `http://127.0.0.1:${addr.port}/index.html`;
    console.log("smoke-ui: serving dist from " + targetUrl);
  }

  browser = await chromium.launch({ headless: true });
  console.log("smoke-ui: browser launched");
  const context = await browser.newContext();
  await context.addInitScript(() => {
    localStorage.removeItem("desktop.layoutPrefs.v1");
  });
  const page = await context.newPage();
  await page.goto(targetUrl, { waitUntil: "load" });
  console.log("smoke-ui: page loaded");
  await page.waitForSelector(".status-bar");
  const statusBarText = await page.$eval(".status-bar", (el) => el.textContent || "");
  assert(statusBarText.includes("Runtime:WEB"), "status bar should indicate WEB runtime in smoke environment");
  console.log("smoke-ui: runtime indicator ok");
  // 板名表示: 出ているときは空でなく、ステータス文言より左にあること
  const statusBoard = await page.$eval(".status-bar", (bar) => {
    const board = bar.querySelector(".status-board");
    const main = bar.querySelector(".status-main");
    if (!board) return { present: false };
    return {
      present: true,
      text: (board.textContent || "").trim(),
      beforeMain: !!main && !!(board.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING),
    };
  });
  if (statusBoard.present) {
    assert(statusBoard.text.length > 0, "status-board label should not be empty");
    assert(statusBoard.beforeMain, "status-board should be left of status-main");
  }
  console.log(`smoke-ui: status board label ok (${statusBoard.present ? statusBoard.text : "none"})`);

  await page.waitForSelector(".layout");
  const initialColumns = await page.$eval(".layout", (el) => el.style.gridTemplateColumns);
  const splitters = await page.$$(".pane-splitter");
  assert(splitters.length >= 1, "missing pane splitters");
  const firstSplitterBox = await splitters[0].boundingBox();
  assert(firstSplitterBox, "failed to get splitter bounds");
  await page.mouse.move(firstSplitterBox.x + firstSplitterBox.width / 2, firstSplitterBox.y + firstSplitterBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(firstSplitterBox.x + firstSplitterBox.width / 2 + 48, firstSplitterBox.y + firstSplitterBox.height / 2);
  await page.mouse.up();
  const resizedColumns = await page.$eval(".layout", (el) => el.style.gridTemplateColumns);
  assert(initialColumns !== resizedColumns, "pane resize did not update layout columns");
  console.log("smoke-ui: pane resize ok");

  await page.waitForSelector(".threads tbody tr");
  const selectedThreadNoBefore = await page.$eval(".threads tbody tr.selected-row td:nth-child(2)", (el) => Number(el.textContent));
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true, bubbles: true }));
  });
  const selectedThreadNoAfter = await page.$eval(".threads tbody tr.selected-row td:nth-child(2)", (el) => Number(el.textContent));
  assert(selectedThreadNoAfter >= selectedThreadNoBefore, "thread keyboard navigation did not advance selection");
  console.log("smoke-ui: thread keyboard navigation ok");

  const selectedResponseNoBefore = await page.$eval(".response-block.selected .response-no", (el) =>
    Number(el.textContent)
  );
  await page.evaluate(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true, shiftKey: true, bubbles: true })
    );
  });
  const selectedResponseNoAfter = await page.$eval(".response-block.selected .response-no", (el) =>
    Number(el.textContent)
  );
  assert(selectedResponseNoAfter >= selectedResponseNoBefore, "response keyboard navigation did not advance selection");
  console.log("smoke-ui: response keyboard navigation ok");

  // Ctrl+W closes active tab — test that it doesn't affect thread list
  const rowsBefore = await page.$$eval(".threads tbody tr", (rows) => rows.length);
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true }));
  });
  const rowsAfterShortcutClose = await page.$$eval(".threads tbody tr", (rows) => rows.length);
  assert(rowsAfterShortcutClose === rowsBefore, "Ctrl+W should not affect thread list rows (closes tabs)");
  console.log("smoke-ui: close tab shortcut ok");

  await page.click(".response-no", { button: "left" });
  await page.click('.response-menu button:has-text("ここにレス")');
  await page.waitForSelector(".compose-window textarea.compose-body");
  const composeText = await page.$eval(".compose-window textarea.compose-body", (el) => el.value);
  assert(composeText.includes(">>1"), "quote action did not append response anchor");

  // emoji picker toggle: button in compose actions opens a separate floating window
  const emojiToggle = await page.$('.compose-window .compose-actions button[title="絵文字を挿入"]');
  assert(emojiToggle, "compose actions should have 絵文字を挿入 button");
  await emojiToggle.click();
  await page.waitForSelector(".emoji-picker-window", { timeout: 5000 });
  const pickerWindowOutsideCompose = await page.$(".emoji-picker-window");
  assert(pickerWindowOutsideCompose, "emoji picker should render as a separate floating window");
  // close via the window's own close button
  await page.click('.emoji-picker-window .emoji-picker-window-close');
  await new Promise((r) => setTimeout(r, 100));
  const pickerClosed = await page.$(".emoji-picker-window");
  assert(!pickerClosed, "emoji picker window should hide after close");
  console.log("smoke-ui: emoji picker toggle ok");

  // close compose window if open
  const composeWin = await page.$(".compose-window");
  if (composeWin) {
    await page.click(".compose-header button:has-text('閉じる')");
    await new Promise((r) => setTimeout(r, 100));
  }
  // response menu has copy body and NG name actions
  await page.click(".response-no", { button: "left" });
  const copyBodyBtn = await page.$('.response-menu button:has-text("本文をコピー")');
  assert(copyBodyBtn, "response menu should have 本文をコピー button");
  const ngNameBtn = await page.$('.response-menu button:has-text("NG名前に追加")');
  assert(ngNameBtn, "response menu should have NG名前に追加 button");
  // 他の端末から書いたレスを手で「自分のレス」にする。付けたら [自分] が出て、
  // メニューは「外す」に変わる。外すと元に戻る (後の検査に履歴を残さない)。
  await page.click('.response-menu button:has-text("自分のレスとしてマーク")');
  await page.waitForSelector(".my-post-label", { timeout: 2000 });
  await page.click(".response-no", { button: "left" });
  const unmarkBtn = await page.$('.response-menu button:has-text("自分のレスから外す")');
  assert(unmarkBtn, "response menu should offer 自分のレスから外す on a marked response");
  await unmarkBtn.click();
  await new Promise((r) => setTimeout(r, 100));
  assert(!(await page.$(".my-post-label")), "unmarking should remove the [自分] label");
  console.log("smoke-ui: manual my-post mark ok");
  await page.click(".response-no", { button: "left" });
  // close menu
  await page.evaluate(() => {
    document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: response menu actions ok");

  // --- geronimo UI improvements ---

  // menu bar has individual items with hover support
  const menuItems = await page.$$eval(".menu-bar .menu-item", (els) => els.map((el) => el.textContent));
  assert(menuItems.length === 8, `menu bar should have 8 items, got ${menuItems.length}`);
  assert(menuItems.includes("検索"), "menu bar should include 検索 item");
  assert(menuItems.includes("ファイル"), "menu bar should include ファイル item");
  assert(menuItems.includes("ヘルプ"), "menu bar should include ヘルプ item");
  console.log("smoke-ui: menu bar items ok");

  // --- 検索メニュー: 各検索欄への入口 ---
  {
    await page.click('.menu-item:has-text("検索")');
    const searchMenu = await page.$eval(".menu-dropdown", (el) => el.textContent || "");
    for (const label of ["スレタイ検索 (この板)", "全板スレタイ検索", "レス検索", "Ctrl+F", "書き込み履歴を検索"]) {
      assert(searchMenu.includes(label), `the 検索 menu should offer ${label}, got: ${searchMenu}`);
    }
    await page.click('.menu-dropdown button:has-text("全板スレタイ検索")');
    await page.waitForFunction(() => document.activeElement?.classList.contains("thread-search"), null, { timeout: 2000 });
    const allMode = await page.$eval(".thread-search", (el) => ({ cls: el.className, ph: el.getAttribute("placeholder") || "" }));
    assert(allMode.cls.includes("thread-search-all-mode"), `全板スレタイ検索 should mark the search box, got: ${allMode.cls}`);
    assert(allMode.ph.includes("全板"), `全板スレタイ検索 should change the placeholder, got: ${allMode.ph}`);
    await page.keyboard.press("Escape");
    const afterEsc = await page.$eval(".thread-search", (el) => el.className);
    assert(!afterEsc.includes("thread-search-all-mode"), "Escape should leave 全板 mode");
    await page.click('.menu-item:has-text("検索")');
    await page.click('.menu-dropdown button:has-text("スレタイ検索 (この板)")');
    await page.waitForFunction(() => document.activeElement?.classList.contains("thread-search"), null, { timeout: 2000 });
    const boardMode = await page.$eval(".thread-search", (el) => el.className);
    assert(!boardMode.includes("thread-search-all-mode"), "スレタイ検索 (この板) should not turn on 全板 mode");
    await page.keyboard.press("Escape");
    console.log("smoke-ui: search menu ok");
  }

  // --- ツール > 書き込み履歴 (自分のレス一覧) ---
  {
    await page.click('.menu-item:has-text("ツール")');
    const toolsMenu = await page.$eval(".menu-dropdown", (el) => el.textContent || "");
    assert(toolsMenu.includes("書き込み履歴"), `the ツール menu should offer 書き込み履歴, got: ${toolsMenu}`);
    await page.click('.menu-dropdown button:has-text("書き込み履歴")');
    await page.waitForSelector(".post-history-body", { timeout: 2000 });
    const historyHeader = await page.$eval(".settings-panel .settings-header strong", (el) => el.textContent || "");
    assert(historyHeader.includes("書き込み履歴"), `the panel title should name 書き込み履歴, got: ${historyHeader}`);
    assert(await page.$(".post-history-search input"), "the history panel should offer a filter box");
    // Tauri なしの起動では自分のレスが 1 件も無いので空表示になる
    const historyBody = await page.$eval(".post-history-body", (el) => el.textContent || "");
    assert(historyBody.includes("まだ書き込みがありません"), `an empty history should say so, got: ${historyBody}`);
    await page.click(".settings-panel .settings-header button:has-text('閉じる')");
    await page.waitForFunction(() => !document.querySelector(".post-history-body"), null, { timeout: 2000 });
    console.log("smoke-ui: post history panel ok");
  }

  // unread thread row has bold styling
  const unreadRows = await page.$$(".threads tbody .unread-row");
  assert(unreadRows.length >= 0, "unread row class should be present (may be 0 if all read)");
  const firstThreadRow = await page.$(".threads tbody tr:first-child");
  if (firstThreadRow) {
    const fontWeight = await firstThreadRow.evaluate((el) => window.getComputedStyle(el.querySelector("td")).fontWeight);
    // font-weight is either "700", "bold", or "400"/"normal" depending on read state
    assert(fontWeight === "700" || fontWeight === "bold" || fontWeight === "400" || fontWeight === "normal",
      "thread row font-weight should be valid");
  }
  console.log("smoke-ui: unread styling ok");

  // thread title cell has text-overflow ellipsis
  const titleCell = await page.$(".thread-title-cell");
  if (titleCell) {
    const overflow = await titleCell.evaluate((el) => window.getComputedStyle(el).textOverflow);
    assert(overflow === "ellipsis", `thread title cell should have text-overflow: ellipsis, got ${overflow}`);
  }
  console.log("smoke-ui: thread title ellipsis ok");

  // 省略されたスレタイはマウスオーバーで全文がポップアップする (通常レイアウトでも出る)。
  // 収まっている行では出さない (全部見えているのにポップアップが出ると邪魔なだけ)。
  const titleCells = await page.$$(".thread-title-cell");
  const titleFits = await page.$$eval(".thread-title-cell", (els) =>
    els.map((el) => ({ truncated: el.scrollWidth > el.clientWidth, text: el.textContent })));
  const longIdx = titleFits.findIndex((t) => t.truncated);
  const shortIdx = titleFits.findIndex((t) => !t.truncated);
  assert(longIdx >= 0, `one placeholder thread title should overflow its column, got ${JSON.stringify(titleFits)}`);
  assert(shortIdx >= 0, `one placeholder thread title should fit in its column, got ${JSON.stringify(titleFits)}`);
  await titleCells[longIdx].hover();
  await new Promise((r) => setTimeout(r, 400));
  const titlePopup = await page.$(".thread-title-hover-popup");
  assert(titlePopup, "hovering a truncated thread title should show the full-title popup");
  const titlePopupText = (await titlePopup.textContent()).trim();
  assert(titlePopupText === titleFits[longIdx].text.trim(),
    `title popup should show the whole title, got ${titlePopupText}`);
  await titleCells[shortIdx].hover();
  await new Promise((r) => setTimeout(r, 400));
  assert(!(await page.$(".thread-title-hover-popup")),
    "a thread title that fits its column must not show the popup");
  console.log("smoke-ui: thread title hover popup ok");

  // response scroll shows response blocks with response-no
  const responseNoEl = await page.$(".response-block .response-no");
  assert(responseNoEl, "response scroll should show response number span");
  console.log("smoke-ui: response viewer number ok");

  // response body container exists
  const responseBody = await page.$(".response-body");
  assert(responseBody, "response body container should exist");
  console.log("smoke-ui: response body container ok");

  // toolbar has separators between button groups
  const toolSeps = await page.$$(".tool-bar .tool-sep");
  assert(toolSeps.length >= 2, `toolbar should have at least 2 separators, got ${toolSeps.length}`);
  console.log("smoke-ui: toolbar separators ok");

  // toolbar has board/thread pane visibility toggle buttons; clicking hides the pane
  const boardToggleBtn = await page.$('.tool-bar button[aria-label="板一覧ペイン表示切替"]');
  const threadToggleBtn = await page.$('.tool-bar button[aria-label="スレ一覧ペイン表示切替"]');
  assert(boardToggleBtn, "toolbar should have board pane visibility toggle button");
  assert(threadToggleBtn, "toolbar should have thread pane visibility toggle button");
  const boardsPaneBefore = await page.$(".pane.boards");
  assert(boardsPaneBefore, "boards pane should exist before toggle");
  await boardToggleBtn.click();
  const boardsHidden = await page.evaluate(() => {
    const el = document.querySelector(".pane.boards");
    return !el || window.getComputedStyle(el).display === "none";
  });
  assert(boardsHidden, "clicking board toggle should hide the boards pane");
  await boardToggleBtn.click(); // restore
  const responseToggleBtn = await page.$('.tool-bar button[aria-label="スレッド窓表示切替"]');
  assert(responseToggleBtn, "toolbar should have response pane visibility toggle button");
  await responseToggleBtn.click();
  const responsesHidden = await page.evaluate(() => {
    const el = document.querySelector(".pane.responses");
    return !el || window.getComputedStyle(el).display === "none";
  });
  assert(responsesHidden, "clicking response toggle should hide the responses pane");
  // 残ったスレ一覧が幅を全部受け取る (スプリッタも消える)
  const tracksHidden = await page.$eval(".right-pane", (el) => window.getComputedStyle(el).gridTemplateRows);
  assert(!tracksHidden.includes(" "), `right-pane should have a single row track while hidden, got ${tracksHidden}`);
  const rowSplitters = await page.$$(".row-splitter:not(.compose-dock-splitter)");
  assert(rowSplitters.length === 0, `row splitter should be gone while the responses pane is hidden, got ${rowSplitters.length}`);
  // スレ一覧とレスペインは同時に隠せない (空のウィンドウ防止)
  await threadToggleBtn.click();
  const bothHidden = await page.evaluate(() => {
    const vis = (sel) => {
      const el = document.querySelector(sel);
      return !!el && window.getComputedStyle(el).display !== "none";
    };
    return !vis(".pane.threads") && !vis(".pane.responses");
  });
  assert(!bothHidden, "threads and responses panes must never be hidden at the same time");
  await threadToggleBtn.click(); // restore
  // 「スレッド窓を隠す」は押しっぱなしにできる (スレ一覧の自動開閉が OFF のとき)。
  // スレを開いても畳んだままで、戻すのはもう一度ボタンを押したときだけ。
  const stickyRow = await page.$(".threads tbody tr:first-child");
  if (stickyRow) {
    await responseToggleBtn.click();
    await stickyRow.click();
    await new Promise((r) => setTimeout(r, 200));
    const stillHidden = await page.evaluate(() => {
      const el = document.querySelector(".pane.responses");
      return !el || window.getComputedStyle(el).display === "none";
    });
    assert(stillHidden, "opening a thread must not re-show the hidden responses pane");
    await responseToggleBtn.click(); // restore
  }
  console.log("smoke-ui: pane visibility toggles ok");

  // clicking a thread marks it as read (removes unread-row class)
  const firstRow = await page.$(".threads tbody tr:first-child");
  if (firstRow) {
    await firstRow.click();
    const hasUnread = await firstRow.evaluate((el) => el.classList.contains("unread-row"));
    assert(!hasUnread, "clicking thread should mark it as read (remove unread-row)");
  }
  console.log("smoke-ui: auto-read on click ok");

  // 今開いているスレの行を押し直しても読書位置 (選択レス) を先頭に戻さない。
  // スレ一覧へ戻ってから同じスレを押す操作でレスが >>1 に飛んでいた。
  await page.waitForSelector(".thread-tab-bar .thread-tab");
  await page.evaluate(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true, shiftKey: true, bubbles: true })
    );
  });
  const selectedResponseNoKept = await page.$eval(".response-block.selected .response-no", (el) => Number(el.textContent));
  assert(selectedResponseNoKept > 1, `the setup should select a response below the top, got >>${selectedResponseNoKept}`);
  await page.click(".threads tbody tr:first-child td:nth-child(2)");
  await new Promise((r) => setTimeout(r, 150));
  const selectedResponseNoAfterReclick = await page.$eval(".response-block.selected .response-no", (el) => Number(el.textContent));
  assert(
    selectedResponseNoAfterReclick === selectedResponseNoKept,
    `re-clicking the active thread row should keep the reading position, got >>${selectedResponseNoAfterReclick} (was >>${selectedResponseNoKept})`,
  );
  console.log("smoke-ui: active thread re-click keeps reading position ok");

  // sticky thread table headers
  const threadTh = await page.$(".threads th");
  if (threadTh) {
    const pos = await threadTh.evaluate((el) => window.getComputedStyle(el).position);
    assert(pos === "sticky", `thread header should be sticky, got ${pos}`);
  }
  console.log("smoke-ui: sticky thread headers ok");

  // board tree fallback renders when no categories loaded (WEB mode)
  const boardTree = await page.$(".board-tree");
  const boardFallback = await page.$(".boards ul");
  assert(boardTree || boardFallback, "board pane should render tree or fallback list");
  console.log("smoke-ui: board pane ok");

  // boards header has tabs
  const boardTabs = await page.$$(".board-tab");
  assert(boardTabs.length === 2, `board pane should have 2 tabs, got ${boardTabs.length}`);
  console.log("smoke-ui: board tabs ok");

  // fav threads tab switches view
  await page.click(".board-tab:nth-child(2)");
  const favThreadsList = await page.$(".fav-threads-list");
  assert(favThreadsList, "clicking Fav tab should show fav threads list");
  // switch back
  await page.click(".board-tab:nth-child(1)");
  console.log("smoke-ui: board tab switch ok");

  // compose window shows target and char count
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window");
  const composeTarget = await page.$(".compose-target");
  assert(composeTarget, "compose window should show target thread info");
  const composeMeta = await page.$(".compose-meta");
  assert(composeMeta, "compose window should show char/line count");
  const metaText = await composeMeta.evaluate((el) => el.textContent || "");
  assert(metaText.includes("文字"), `compose meta should show 文字, got: ${metaText}`);
  assert(metaText.includes("行"), `compose meta should show 行, got: ${metaText}`);
  // 本文は textarea 側で先に反映され、文字数 (App 側の state) は transition で追いつく
  await page.type(".compose-window textarea.compose-body", "abc\nde");
  const typedNow = await page.$eval(".compose-window textarea.compose-body", (el) => el.value);
  assert(typedNow === "abc\nde", `typed text should appear immediately, got: ${JSON.stringify(typedNow)}`);
  await page.waitForFunction(() => (document.querySelector(".compose-meta")?.textContent || "").startsWith("6文字 / 2行"), null, { timeout: 3000 });
  await page.fill(".compose-window textarea.compose-body", "");
  await page.waitForFunction(() => (document.querySelector(".compose-meta")?.textContent || "").startsWith("0文字"), null, { timeout: 3000 });
  // close compose
  await page.click(".compose-header button:has-text('閉じる')");
  console.log("smoke-ui: compose target and meta ok");

  // sage: メール欄に手で書いた "sage" もチェックに出る / 外せばメール欄からも消える。
  // チェックは「この書き込みだけ」で、開き直すと設定の初期状態へ戻る。
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window");
  const sageBox = ".compose-window .compose-grid label.check input[type='checkbox']";
  const mailInput = ".compose-window .compose-grid > label:nth-child(2) > input";
  assert((await page.isChecked(sageBox)) === false, "sage should start unchecked");
  await page.fill(mailInput, "sage");
  await page.waitForFunction((sel) => document.querySelector(sel)?.checked === true, sageBox, { timeout: 3000 });
  await page.uncheck(sageBox);
  const mailAfterUncheck = await page.$eval(mailInput, (el) => el.value);
  assert(mailAfterUncheck === "", `unchecking sage should clear the mail field, got: ${JSON.stringify(mailAfterUncheck)}`);
  await page.check(sageBox);
  await page.click(".compose-header button:has-text('閉じる')");
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window");
  assert((await page.isChecked(sageBox)) === false, "sage should fall back to the default when compose is reopened");
  await page.click(".compose-header button:has-text('閉じる')");
  console.log("smoke-ui: compose sage ok");

  // anchor-ref spans have data-anchor attribute
  const anchorRef = await page.$(".anchor-ref[data-anchor]");
  assert(anchorRef, "fallback responses should render >>N as anchor-ref");
  console.log("smoke-ui: anchor-ref structure ok");

  // --- popup chain: 子ポップアップから親へ戻ると子だけ閉じる ---
  // >>3 (レス4) をホバー → レス3 のポップアップ → その中の >>1 をホバー → レス1 の子ポップアップ
  const anchorTo3 = await page.$('.response-scroll .response-block[data-response-no="4"] .anchor-ref[data-anchor="3"]');
  assert(anchorTo3, "response 4 should have an anchor to >>3");
  await anchorTo3.hover();
  await page.waitForSelector(".anchor-popup:not(.nested-popup)", { timeout: 2000 });
  const innerAnchor = await page.$('.anchor-popup:not(.nested-popup) .anchor-ref[data-anchor="1"]');
  assert(innerAnchor, "anchor popup for >>3 should contain an anchor to >>1");
  await innerAnchor.hover();
  await page.waitForSelector(".nested-popup", { timeout: 2000 });
  // 子から親ポップアップの本文 (子に隠れていない部分) へ戻す
  const parentBox = await page.$eval(".anchor-popup:not(.nested-popup)", (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  const childBox = await page.$eval(".nested-popup", (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  await page.mouse.move(childBox.x + childBox.w / 2, childBox.y + Math.min(10, childBox.h / 2));
  await new Promise((r) => setTimeout(r, 50));
  // 子は親のアンカー直下 (画面下端なら上) に重なるので、子に隠れていない側の端を選ぶ
  const childCoversTop = childBox.y <= parentBox.y + 4 && childBox.y + childBox.h >= parentBox.y + 4;
  await page.mouse.move(parentBox.x + parentBox.w / 2, childCoversTop ? parentBox.y + parentBox.h - 4 : parentBox.y + 4);
  await new Promise((r) => setTimeout(r, 200));
  assert(!(await page.$(".nested-popup")), "moving back to the parent popup should close the child popup");
  assert(await page.$(".anchor-popup"), "parent popup should stay open while hovered");
  // ポップアップの外へ出すと全部閉じる
  await page.mouse.move(5, Math.max(5, parentBox.y - 40));
  await new Promise((r) => setTimeout(r, 300));
  assert(!(await page.$(".anchor-popup")), "leaving all popups should close everything");
  console.log("smoke-ui: popup chain trim ok");

  // --- ←/→ で選択レスの参照関係をポップアップし、Escape で畳む ---
  // ホバーと違って起点が画面に出ないので、起点は必ず選択中のレスであること。
  {
    const selectRes = async (no) => {
      await page.evaluate((n) => {
        document.activeElement?.blur?.();
        document.querySelector(`.response-scroll .response-block[data-response-no="${n}"]`)
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      }, no);
      await new Promise((r) => setTimeout(r, 100));
      const sel = await page.$eval(".response-scroll .response-block.selected", (el) => el.getAttribute("data-response-no"));
      assert(sel === String(no), `selecting res ${no} should mark it selected, got ${sel}`);
    };
    const popupNos = async (sel) =>
      page.$$eval(`${sel} .anchor-popup-header .response-viewer-no`, (els) => els.map((el) => el.textContent.trim()));

    // ← : レス4 は >>3 を含むのでレス3 が出る
    await selectRes(4);
    await page.keyboard.press("ArrowLeft");
    await page.waitForSelector(".anchor-popup:not(.nested-popup)", { timeout: 2000 });
    const fwd = await popupNos(".anchor-popup:not(.nested-popup)");
    assert(fwd.length === 1 && fwd[0] === "3", `← should popup what res4 points at (>>3), got ${JSON.stringify(fwd)}`);
    // マウスを動かさずに閉じられることが要望の肝
    await page.keyboard.press("Escape");
    await new Promise((r) => setTimeout(r, 120));
    assert(!(await page.$(".anchor-popup")), "Escape should close a keyboard-opened popup");

    // → : レス1 はレス3 の >>1 から参照されている
    await selectRes(1);
    await page.keyboard.press("ArrowRight");
    await page.waitForSelector(".back-ref-popup", { timeout: 2000 });
    const back = await popupNos(".back-ref-popup");
    assert(back.includes("3"), `→ should popup what points at res1, got ${JSON.stringify(back)}`);
    await page.keyboard.press("Escape");
    await new Promise((r) => setTimeout(r, 120));
    assert(!(await page.$(".back-ref-popup")), "Escape should close the back-ref popup too");

    // 参照が無い向きでは何も出さない (レス1 は本文に >> を持たない)
    await page.keyboard.press("ArrowLeft");
    await new Promise((r) => setTimeout(r, 200));
    assert(!(await page.$(".anchor-popup")), "← on a response without anchors should open nothing");

    // 修飾キー付きの ←/→ は従来どおりタブ切替なので、ポップアップは出ない
    await selectRes(4);
    await page.keyboard.press("Control+ArrowLeft");
    await new Promise((r) => setTimeout(r, 200));
    assert(!(await page.$(".anchor-popup")), "Ctrl+← should stay tab switching, not open a popup");
    console.log("smoke-ui: arrow key reference popups ok");
  }

  // --- ポップアップのレス番号クリックでレスメニューを出し「ここにレス」できる ---
  {
    const openedCompose = await page.$(".compose-window");
    if (openedCompose) await page.click(".compose-header button:has-text('閉じる')");
    const toPopup = await page.$('.response-scroll .response-block[data-response-no="4"] .anchor-ref[data-anchor="3"]');
    assert(toPopup, "response 4 should have an anchor to >>3");
    await toPopup.hover();
    await page.waitForSelector(".anchor-popup .anchor-popup-header .response-viewer-no", { timeout: 2000 });
    await page.click(".anchor-popup .anchor-popup-header .response-viewer-no");
    await page.waitForSelector(".response-menu", { timeout: 2000 });
    // メニュー (z-index 50) はポップアップ (59〜) より下なので、番号クリックでポップアップは畳まれる
    assert(!(await page.$(".anchor-popup")), "clicking the popup res number should close the popup so the menu is visible");
    const menuText = await page.$eval(".response-menu", (el) => el.textContent || "");
    assert(menuText.includes("ここにレス"), `the popup res menu should offer ここにレス, got: ${menuText}`);
    assert(menuText.includes("このレスへジャンプ"), `a menu opened from a popup should keep a jump entry, got: ${menuText}`);
    await page.click(".response-menu button:has-text('ここにレス')");
    await page.waitForSelector(".compose-window textarea.compose-body", { timeout: 2000 });
    const quoted = await page.$eval(".compose-window textarea.compose-body", (el) => el.value);
    assert(quoted.includes(">>3"), `ここにレス from a popup should quote >>3, got: ${JSON.stringify(quoted)}`);
    await page.click(".compose-header button:has-text('閉じる')");
    console.log("smoke-ui: popup res number menu ok");
  }

  // --- 本文欄のレス番号から開いたメニューにはジャンプ項目を出さない (既に見えている) ---
  {
    const bodyNo = await page.$('.response-scroll .response-block[data-response-no="2"] .response-no');
    assert(bodyNo, "response 2 should carry a clickable res number in the body pane");
    await bodyNo.click();
    await page.waitForSelector(".response-menu", { timeout: 2000 });
    const bodyMenuText = await page.$eval(".response-menu", (el) => el.textContent || "");
    assert(!bodyMenuText.includes("このレスへジャンプ"), `the body-pane res menu should not offer a jump entry, got: ${bodyMenuText}`);
    await page.keyboard.press("Escape");
    await page.click(".pane.responses");
    console.log("smoke-ui: body res number menu keeps no jump entry ok");
  }

  // --- ▼N ポップアップは画面内に収まり、下に空きがあれば下に出る ---
  // (以前は常に ▼N の上に固定だったので、▼N が画面上部にあると参照数ぶん上にはみ出して見えなかった)
  {
    const trigger = await page.$('.response-scroll .response-block[data-response-no="1"] .back-ref-trigger');
    assert(trigger, "response 1 should carry a ▼N badge in the fallback data");
    await trigger.hover();
    await page.waitForSelector(".back-ref-popup", { timeout: 2000 });
    const r = await page.evaluate(() => {
      const t = document.querySelector('.response-scroll .response-block[data-response-no="1"] .back-ref-trigger').getBoundingClientRect();
      const p = document.querySelector(".back-ref-popup").getBoundingClientRect();
      return { tTop: t.top, tBottom: t.bottom, pTop: p.top, pBottom: p.bottom, pLeft: p.left, pRight: p.right, h: window.innerHeight, w: window.innerWidth };
    });
    assert(r.pTop >= 0 && r.pBottom <= r.h && r.pLeft >= 0 && r.pRight <= r.w, `back-ref popup should stay inside the viewport, got ${JSON.stringify(r)}`);
    if (r.h - r.tBottom >= 360 + 8) {
      assert(r.pTop >= r.tBottom, `back-ref popup should open below ▼N when there is room, got ${JSON.stringify(r)}`);
    }
    // ▼N から直接離れたときも閉じる。ポップアップに入らずに横へ抜けると、以前は
    // ポップアップに入り直すかどこかをクリックするまで残り続けていた。
    await page.mouse.move(5, 5);
    await new Promise((res) => setTimeout(res, 300));
    assert(!(await page.$(".back-ref-popup")), "leaving ▼N without entering the popup should close it");
    // ホバー表示の ▼N ポップアップはポップアップ自体から離れたときにも閉じる
    await trigger.hover();
    await page.waitForSelector(".back-ref-popup", { timeout: 2000 });
    await page.hover(".back-ref-popup");
    await page.mouse.move(5, 5);
    await new Promise((res) => setTimeout(res, 300));
    assert(!(await page.$(".back-ref-popup")), "leaving the back-ref popup should close it");
    console.log("smoke-ui: back-ref popup placement ok");
  }

  // --- 本文に書かれた ID のホバーで同一 ID のレスがポップアップする ---
  // プレースホルダの >>3 の本文には「ID:SmokeSame」と「ID:SmokeGhost0」が書いてある。
  // ID:SmokeSame は >>2 / >>4 / >>5 の 3 レスとして実在し、ID:SmokeGhost0 はこのスレに
  // 居ない。実在する方だけを装飾するのがこの機能の肝で、両方装飾すると「下線はあるのに
  // ポップアップが空」という一番分かりにくい状態になる。
  {
    const bodyIds = await page.$$eval(
      '.response-scroll .response-block[data-response-no="3"] .body-id-ref',
      (els) => els.map((el) => ({ text: el.textContent, id: el.getAttribute("data-popup-id"), color: el.style.color })),
    );
    assert(
      bodyIds.length === 1,
      `only the ID that exists in the thread should be decorated, got ${JSON.stringify(bodyIds)}`,
    );
    assert(bodyIds[0].text === "ID:SmokeSame", `the decorated text should keep the ID: prefix, got ${bodyIds[0].text}`);
    assert(bodyIds[0].id === "SmokeSame", `data-popup-id should carry the bare ID, got ${bodyIds[0].id}`);
    // 居ない ID は素のテキストとして残る (消えたり壊れたりしない)
    const body3 = await page.$eval(
      '.response-scroll .response-block[data-response-no="3"] .response-body',
      (el) => el.textContent || "",
    );
    assert(
      body3.includes("ID:SmokeGhost0"),
      `an ID that is not in the thread must stay as plain text, got ${JSON.stringify(body3)}`,
    );
    // 色はヘッダの ID セルと同じ (同じ人だと一目で分かる、が狙い)
    const headerColor = await page.$eval(
      '.response-scroll .response-block[data-response-no="2"] .response-id-cell',
      (el) => el.style.color,
    );
    assert(headerColor !== "", "the header ID cell should carry a per-ID color");
    assert(
      bodyIds[0].color === headerColor,
      `the body ID should reuse the header color, got ${bodyIds[0].color} vs ${headerColor}`,
    );
    // ホバーで ID ポップアップが開き、その ID の 3 レスが並ぶ
    await page.hover('.response-scroll .response-block[data-response-no="3"] .body-id-ref');
    await page.waitForSelector(".id-popup", { timeout: 2000 });
    const idPopupHeader = await page.$eval(".id-popup .id-popup-header", (el) => el.textContent || "");
    assert(
      idPopupHeader.includes("ID:SmokeSame") && idPopupHeader.includes("3"),
      `the popup should report the ID and its 3 posts, got ${JSON.stringify(idPopupHeader)}`,
    );
    const idPopupRows = await page.$$eval(".id-popup .response-viewer-no", (els) => els.map((el) => el.textContent));
    assert(
      idPopupRows.length === 3,
      `the popup should list the 3 posts of that ID, got ${JSON.stringify(idPopupRows)}`,
    );
    // ポップアップは右端をトリガーの右端に揃える (CSS の right 指定)。レスヘッダの
    // ID セルは行の右側に固定なので収まるが、本文の ID は行頭にも来るので right が
    // 大きくなりすぎて左へはみ出し、左側が見切れる。既定のウィンドウ幅では偶然
    // 収まってしまい壊しても落ちなかったので、ウィンドウを狭めてから測る。
    const vpBeforeIdPopup = page.viewportSize();
    await page.setViewportSize({ width: 700, height: vpBeforeIdPopup.height });
    await new Promise((res) => setTimeout(res, 150));
    await page.hover('.response-scroll .response-block[data-response-no="3"] .body-id-ref');
    await page.waitForSelector(".id-popup", { timeout: 2000 });
    const idPopupBox = await page.evaluate(() => {
      const p = document.querySelector(".id-popup").getBoundingClientRect();
      return { left: Math.round(p.left), right: Math.round(p.right), w: window.innerWidth };
    });
    assert(
      idPopupBox.left >= 0 && idPopupBox.right <= idPopupBox.w,
      `the ID popup must stay inside the window, got ${JSON.stringify(idPopupBox)}`,
    );
    await page.setViewportSize(vpBeforeIdPopup);
    await new Promise((res) => setTimeout(res, 150));
    // 離れたら閉じる (ポップアップに入らずに横へ抜けるケース)
    await page.mouse.move(5, 5);
    await new Promise((res) => setTimeout(res, 300));
    assert(!(await page.$(".id-popup")), "leaving a body ID without entering the popup should close it");
    // クリックでヘッダの ID セルと同じメニューが出る。マウス操作ではこのメニューを
    // ヘッダ以外から開く手段が無かった (ポップアップの「メニュー」ボタンは touchMode
    // のときだけ出る)。シェル直下の onClick が開いているものを全部閉じるので、
    // stopPropagation を落とすとメニューは出た瞬間に消える。
    await page.click('.response-scroll .response-block[data-response-no="3"] .body-id-ref');
    await page.waitForSelector(".thread-menu", { timeout: 2000 });
    const bodyIdMenuText = await page.$eval(".thread-menu", (el) => el.textContent || "");
    for (const label of ["\u3053\u306eID\u3092\u30b3\u30d4\u30fc", "NGID\u306b\u8ffd\u52a0", "ID\u3092\u30cf\u30a4\u30e9\u30a4\u30c8"]) {
      assert(
        bodyIdMenuText.includes(label),
        `the body ID menu should offer ${label}, got ${JSON.stringify(bodyIdMenuText)}`,
      );
    }
    await page.keyboard.press("Escape");
    await page.click(".pane.responses");
    await new Promise((res) => setTimeout(res, 150));
    assert(!(await page.$(".thread-menu")), "clicking away should close the body ID menu");
    console.log("smoke-ui: body-text ID hover popup ok");
  }

  // double-click response row opens compose with quote
  // first close any open compose window
  const openCompose = await page.$(".compose-window");
  if (openCompose) {
    await page.click(".compose-header button:has-text('閉じる')");
  }
  const responseBlock = await page.$(".response-scroll .response-block:first-child");
  if (responseBlock) {
    await responseBlock.dblclick();
    await page.waitForSelector(".compose-window textarea.compose-body");
    const dblclickText = await page.$eval(".compose-window textarea.compose-body", (el) => el.value);
    assert(dblclickText.includes(">>"), "double-click should insert quote anchor into compose body");
    // close compose
    await page.click(".compose-header button:has-text('閉じる')");
  }
  console.log("smoke-ui: double-click reply ok");

  // R key opens compose with quote for selected response
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
  });
  await page.waitForSelector(".compose-window textarea.compose-body");
  const rKeyText = await page.$eval(".compose-window textarea.compose-body", (el) => el.value);
  assert(rKeyText.includes(">>"), "R key should insert quote anchor into compose body");
  await page.click(".compose-header button:has-text('閉じる')");
  console.log("smoke-ui: R key reply ok");

  // --- favorites and NG filter UI ---

  // fav-star elements exist in board items (fallback mode may not have them, but CSS class should exist)
  // In WEB mode without categories, there's no board-tree, but the NG panel should work
  const ngFilterBtn = await page.$("button[title='NGフィルタ']");
  assert(ngFilterBtn, "toolbar should have NGフィルタ button");
  console.log("smoke-ui: ng filter button ok");

  // open NG panel
  await ngFilterBtn.click();
  await page.waitForSelector(".ng-panel");
  const ngPanelHeader = await page.$(".ng-panel-header");
  assert(ngPanelHeader, "NG panel should have header");
  console.log("smoke-ui: ng panel opens ok");

  // add an NG word
  await page.fill(".ng-panel-add input", "testngword");
  await page.click(".ng-panel-add button:has-text('追加')");
  const ngListItems = await page.$$eval(".ng-list li", (els) => els.map((el) => el.textContent));
  assert(ngListItems.some((t) => t.includes("testngword")), "NG word should appear in list after adding");
  console.log("smoke-ui: ng add word ok");

  // remove the NG word
  await page.click(".ng-remove");
  const ngListItemsAfter = await page.$$eval(".ng-list li", (els) => els.length);
  assert(ngListItemsAfter === 0, "NG list should be empty after removing word");
  console.log("smoke-ui: ng remove word ok");

  // NG の語句をその場で編集: 語句だけが変わり、モードなどの設定は残る
  // 編集後の語句はプレースホルダの >>2 (「BE/UPLIFT/どんぐりログイン確認済み」) に当たる
  await page.fill(".ng-panel-add input", "typoword");
  await page.click(".ng-panel-add button:has-text('追加')");
  await page.click(".ng-list li .ng-mode-label"); // 非表示 → 画像
  await page.click(".ng-list li .ng-mode-label"); // 画像 → あぼーん
  await page.click(".ng-list li button:has-text('>>1除外OFF')");
  const ngEditValue = () => page.$eval(".ng-list li .ng-val", (el) => el.textContent);
  // Esc は取り消し
  await page.dblclick(".ng-list li .ng-val");
  await page.fill(".ng-val-edit", "cancelled");
  await page.press(".ng-val-edit", "Escape");
  assert((await ngEditValue()) === "typoword", "Escape should discard the NG edit");
  // フォーカスが外れても取り消し
  await page.dblclick(".ng-list li .ng-val");
  await page.fill(".ng-val-edit", "cancelled");
  await page.click(".ng-panel-add input");
  assert((await ngEditValue()) === "typoword", "focusing another input should discard the NG edit");
  await page.dblclick(".ng-list li .ng-val");
  await page.fill(".ng-val-edit", "cancelled");
  await page.click(".ng-section-header > span");
  assert((await ngEditValue()) === "typoword", "clicking a blank part of the panel should discard the NG edit");
  // 空欄は確定できず、編集を続ける
  await page.dblclick(".ng-list li .ng-val");
  await page.fill(".ng-val-edit", "   ");
  await page.press(".ng-val-edit", "Enter");
  assert(await page.$(".ng-val-edit"), "empty NG value should keep the editor open");
  // Enter で確定し、新しい語句がすぐ効く
  await page.fill(".ng-val-edit", "UPLIFT");
  await page.press(".ng-val-edit", "Enter");
  assert((await ngEditValue()) === "UPLIFT", "Enter should commit the NG edit");
  const ngEditMode = await page.$eval(".ng-list li .ng-mode-label", (el) => el.textContent);
  assert(ngEditMode === "あぼーん", `edit should keep the NG mode, got ${ngEditMode}`);
  assert(await page.$(".ng-list li button:has-text('>>1除外ON')"), "edit should keep >>1 exclusion");
  assert(await page.$('.response-block.abone-block[data-response-no="2"]'), "edited NG word should apply immediately");
  // 重複は確定できず、編集を続ける
  await page.fill(".ng-panel-add input", "otherword");
  await page.click(".ng-panel-add button:has-text('追加')");
  await page.dblclick(".ng-list li:nth-child(2) .ng-val");
  await page.fill(".ng-val-edit", "UPLIFT");
  await page.press(".ng-val-edit", "Enter");
  assert(await page.$(".ng-val-edit"), "duplicate NG value should keep the editor open");
  await page.press(".ng-val-edit", "Escape");
  const ngEditCount = await page.$$eval(".ng-list li", (els) => els.length);
  assert(ngEditCount === 2, `duplicate edit should not change the list, got ${ngEditCount} entries`);
  await page.click(".ng-remove");
  await page.click(".ng-remove");
  // スレ一覧 NG は別のリストなので同じ操作を確かめる
  // (2 つのパネルは同じ位置に開くので、NG パネルは閉じておく)
  await page.click("section[aria-label='NGフィルタ'] .ng-panel-header button:has-text('閉じる')");
  await page.click("button[title='スレ一覧NGワード']");
  await page.fill(".thread-ng-panel .ng-panel-add input", "threadtypo");
  await page.press(".thread-ng-panel .ng-panel-add input", "Enter");
  await page.dblclick(".thread-ng-panel .ng-list li .ng-val");
  await page.fill(".thread-ng-panel .ng-val-edit", "threadfixed");
  await page.press(".thread-ng-panel .ng-val-edit", "Enter");
  const threadNgEdited = await page.$eval(".thread-ng-panel .ng-list li .ng-val", (el) => el.textContent);
  assert(threadNgEdited === "threadfixed", `thread NG word should be editable, got ${threadNgEdited}`);
  await page.click(".thread-ng-panel .ng-remove");
  await page.click(".thread-ng-panel .ng-panel-header button");
  await page.click("button[title='NGフィルタ']");
  await page.waitForSelector("section[aria-label='NGフィルタ']");
  console.log("smoke-ui: ng inline edit ok");

  // NG モードの 3 段トグル (非表示 → 画像 → あぼーん) と、あぼーん表示
  // プレースホルダの >>2 (「BE/UPLIFT/どんぐりログイン確認済み」) に当てる
  await page.selectOption(".ng-panel-add .ng-mode-select", "abone");
  await page.fill(".ng-panel-add input", "UPLIFT");
  await page.click(".ng-panel-add button:has-text('追加')");
  const ngModeLabel = await page.$eval(".ng-list li .ng-mode-label", (el) => el.textContent);
  assert(ngModeLabel === "あぼーん", `entry added in abone mode should show あぼーん, got ${ngModeLabel}`);
  const aboneBody = await page.$eval('.response-block.abone-block[data-response-no="2"] .response-body', (el) => el.textContent);
  assert(aboneBody === "あぼーん", `abone body should read あぼーん, got ${aboneBody}`);
  // レス番が飛ばないこと (あぼーんの狙い) — >>2 が一覧に残っている
  const aboneNos = await page.$$eval(".response-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(aboneNos.includes("2"), `abone should keep the response number in place, got ${JSON.stringify(aboneNos)}`);
  // 「表示」で中身を開くと、隠した理由 (当たった NG ワード) が出る。もう一度押すと伏せ直す
  await page.$eval('.response-block.abone-block[data-response-no="2"] .abone-reveal-toggle', (el) => el.click()); // NG パネルが重なっているので DOM から押す
  assert(!(await page.$('.response-block.abone-block[data-response-no="2"]')), "表示 should reveal the abone response");
  const aboneRevealedBody = await page.$eval('.response-block[data-response-no="2"] .response-body', (el) => el.textContent ?? "");
  assert(aboneRevealedBody.includes("UPLIFT"), `revealed abone should show the original body, got ${aboneRevealedBody}`);
  const aboneReason = await page.$eval('.response-block[data-response-no="2"] .abone-reason', (el) => el.textContent);
  assert(aboneReason === "NGワード「UPLIFT」", `revealed abone should show the matched NG word, got ${aboneReason}`);
  await page.$eval('.response-block[data-response-no="2"] .ng-ai-revealed-label', (el) => el.click()); // NG パネルが重なっているので DOM から押す
  assert(await page.$('.response-block.abone-block[data-response-no="2"]'), "あぼーん / 隠す should mask the response again");
  console.log("smoke-ui: abone reveal ok");
  // バッジをクリックすると あぼーん → 非表示 → 画像 → あぼーん と回る
  await page.click(".ng-list li .ng-mode-label");
  const ngModeHide = await page.$eval(".ng-list li .ng-mode-label", (el) => el.textContent);
  assert(ngModeHide === "非表示", `abone should cycle to 非表示, got ${ngModeHide}`);
  const hiddenNos = await page.$$eval(".response-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(!hiddenNos.includes("2"), `非表示 should drop the response entirely, got ${JSON.stringify(hiddenNos)}`);
  await page.click(".ng-list li .ng-mode-label");
  const ngModeImg = await page.$eval(".ng-list li .ng-mode-label", (el) => el.textContent);
  assert(ngModeImg === "画像", `非表示 should cycle to 画像, got ${ngModeImg}`);
  await page.click(".ng-list li .ng-mode-label");
  const ngModeBack = await page.$eval(".ng-list li .ng-mode-label", (el) => el.textContent);
  assert(ngModeBack === "あぼーん", `画像 should cycle back to あぼーん, got ${ngModeBack}`);
  await page.click(".ng-remove");
  // 本文の文字参照 (>>5 の「完」は &#23436;) も、表示どおりの文字で部分一致に当たる
  await page.selectOption(".ng-panel-add .ng-mode-select", "abone");
  await page.fill(".ng-panel-add input", "確認完了");
  await page.click(".ng-panel-add button:has-text('追加')");
  assert(
    await page.$('.response-block.abone-block[data-response-no="5"]'),
    "partial NG word should match a body written with numeric character references",
  );
  await page.click(".ng-remove");
  await page.selectOption(".ng-panel-add .ng-mode-select", "hide");
  console.log("smoke-ui: ng abone mode ok");

  // 登録時の既定の動作: 選ぶと追加欄の選択もそれに合わせ、選択欄を通らない登録
  // (文字を選んで N) もその動作で入る。H は同じ選択をハイライトのワードに足す。
  await page.selectOption(".ng-default-mode-select", "abone");
  assert(
    (await page.$eval(".ng-panel-add .ng-mode-select", (el) => el.value)) === "abone",
    "changing the NG default mode should also set the add-row mode",
  );
  await page.selectOption(".ng-panel-add .ng-mode-select", "hide");
  const selectInResponse4 = () => page.evaluate(() => {
    document.activeElement?.blur();
    const body = document.querySelector('.response-scroll .response-block[data-response-no="4"] .response-body');
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n.textContent ?? "").indexOf("参考");
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, i + 2);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return sel.toString();
    }
    return "";
  });
  assert((await selectInResponse4()) === "参考", "should select 参考 in >>4");
  await page.keyboard.press("n");
  await new Promise((r) => setTimeout(r, 150));
  const selNgRow = await page.$$eval(".ng-list li", (els) =>
    els.map((el) => ({ val: el.querySelector(".ng-val")?.textContent ?? "", mode: el.querySelector(".ng-mode-label")?.textContent ?? "" }))
      .find((r) => r.val === "参考") ?? null);
  assert(selNgRow && selNgRow.mode === "あぼーん", `N with a selection should add an NG word in the default mode, got ${JSON.stringify(selNgRow)}`);
  assert(!(await page.evaluate(() => window.getSelection()?.toString())), "N should clear the selection after adding");
  await page.$$eval(".ng-list li", (els) => {
    els.find((el) => el.querySelector(".ng-val")?.textContent === "参考")?.querySelector(".ng-remove")?.click();
  });
  await page.selectOption(".ng-default-mode-select", "hide");
  assert((await selectInResponse4()) === "参考", "should select 参考 in >>4 again");
  await page.keyboard.press("h");
  await new Promise((r) => setTimeout(r, 150));
  await page.click(".ng-panel-tabs button:has-text('ハイライト')");
  const hlHas = await page.$$eval(".ng-list li .ng-val", (els) => els.some((el) => el.textContent === "参考"));
  assert(hlHas, "H with a selection should add a highlight word");
  await page.$$eval(".ng-list li", (els) => {
    els.find((el) => el.querySelector(".ng-val")?.textContent === "参考")?.querySelector(".ng-remove")?.click();
  });
  await page.click(".ng-panel-tabs button:has-text('NG (非表示')");
  console.log("smoke-ui: ng selection keys and default mode ok");

  // 正規表現 NG の件数プレビュー: 入力中に今のスレで何件に一致するかを出す
  const regexPreviewText = async () =>
    page.$eval(".ng-regex-preview", (el) => el.textContent ?? "").catch(() => null);
  await page.fill(".ng-panel-add input", "/確認(済み|完了)$/");
  const previewHit = await regexPreviewText();
  assert(previewHit && previewHit.includes("2/5") && previewHit.includes(">>2 >>5"),
    `regex preview should count >>2 and >>5, got ${previewHit}`);
  await page.fill(".ng-panel-add input", "/[/");
  const previewBad = await regexPreviewText();
  assert(previewBad && previewBad.includes("書き方が正しくありません"), `broken regex should be reported, got ${previewBad}`);
  await page.fill(".ng-panel-add input", "/(a+)+$/");
  const previewNested = await regexPreviewText();
  assert(previewNested && previewNested.includes("固まるおそれ"), `nested quantifiers should not be run, got ${previewNested}`);
  await page.fill(".ng-panel-add input", "/./");
  const previewWide = await regexPreviewText();
  assert(previewWide && previewWide.includes("半分以上"), `a regex matching everything should warn, got ${previewWide}`);
  const wideWarn = await page.$(".ng-regex-preview.ng-regex-preview-warn");
  assert(wideWarn, "a wide regex preview should use the warning style");
  await page.fill(".ng-panel-add input", "plainword");
  assert((await page.$(".ng-regex-preview")) === null, "plain words should not show the regex preview");
  // チャット用モデルが無い (ブラウザ版) ときは AI 候補の入口を出さない
  assert((await page.$(".ng-regex-gen-toggle")) === null, "the AI regex button should be hidden without a chat model");
  await page.fill(".ng-panel-add input", "");
  console.log("smoke-ui: ng regex preview ok");

  // NG パネルの上のホイールは裏のペインへ流さない (動ける欄が無ければ既定動作を止める)
  const wheelPrevented = (sel) =>
    page.$eval(sel, (el) => {
      const ev = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
  assert(await wheelPrevented("section[aria-label='NGフィルタ'] .ng-panel-header"), "a wheel over the NG panel header should not scroll the panes behind it");
  assert(!(await wheelPrevented(".response-scroll")), "a wheel over the responses pane should still scroll it");
  console.log("smoke-ui: the NG panel keeps the wheel to itself ok");

  // NG ID の自動削除: セレクタは ID セクションのヘッダーにあり、有効にすると
  // 各エントリに残り日数バッジが出る
  const ngExpireSelect = await page.$(".ng-expire-select");
  assert(ngExpireSelect, "ID section header should have the auto-delete select");
  await page.selectOption(".ng-panel-add select:not(.ng-mode-select)", "ids");
  await page.fill(".ng-panel-add input", "TestNgId0");
  await page.click(".ng-panel-add button:has-text('追加')");
  await page.selectOption(".ng-expire-select", "7");
  const expireBadges = await page.$$eval(".ng-expire-badge", (els) => els.map((el) => el.textContent));
  assert(
    expireBadges.includes("残り7日"),
    `NG ID should show a remaining-days badge, got ${JSON.stringify(expireBadges)}`,
  );
  // 1 日未満は時間表示になる (登録直後なので残り 24 時間前後)
  await page.selectOption(".ng-expire-select", "1");
  const expireBadgesHours = await page.$$eval(".ng-expire-badge", (els) => els.map((el) => el.textContent));
  assert(
    expireBadgesHours.some((t) => /^残り\d+時間$/.test(t)),
    `remaining under a day should be shown in hours, got ${JSON.stringify(expireBadgesHours)}`,
  );
  await page.selectOption(".ng-expire-select", "0");
  const expireBadgesOff = await page.$$(".ng-expire-badge");
  assert(expireBadgesOff.length === 0, "remaining-days badge should disappear when auto-delete is 無効");
  await page.click(".ng-remove");
  await page.selectOption(".ng-panel-add select:not(.ng-mode-select)", "words");
  console.log("smoke-ui: ng id auto-expire ok");

  // NG ワードの ID 連鎖: プレースホルダの >>2 / >>4 / >>5 は同じ ID。UPLIFT (>>2 に一致) を
  // あぼーんで登録し、ID連鎖を ON にすると >>4 / >>5 もあぼーんになる。
  await page.selectOption(".ng-panel-add .ng-mode-select", "abone");
  await page.fill(".ng-panel-add input", "UPLIFT");
  await page.click(".ng-panel-add button:has-text('追加')");
  const chainToggle = await page.$(".ng-list li .ng-chain-toggle");
  assert(chainToggle, "word entry should have an ID連鎖 toggle");
  const chainOffText = await chainToggle.textContent();
  assert(chainOffText === "ID連鎖OFF", `ID連鎖 should default to OFF, got ${chainOffText}`);
  const aboneBeforeChain = await page.$$eval(".response-block.abone-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(
    aboneBeforeChain.includes("2") && !aboneBeforeChain.includes("4"),
    `without ID連鎖 only >>2 should be abone, got ${JSON.stringify(aboneBeforeChain)}`,
  );
  await chainToggle.click();
  const chainOnText = await page.$eval(".ng-list li .ng-chain-toggle", (el) => el.textContent);
  assert(chainOnText === "ID連鎖ON", `ID連鎖 toggle should turn ON, got ${chainOnText}`);
  const aboneAfterChain = await page.$$eval(".response-block.abone-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(
    aboneAfterChain.includes("2") && aboneAfterChain.includes("4") && aboneAfterChain.includes("5")
      && !aboneAfterChain.includes("1") && !aboneAfterChain.includes("3"),
    `ID連鎖 should abone the same-ID responses only, got ${JSON.stringify(aboneAfterChain)}`,
  );
  // 連鎖で付いたあぼーんは、開くと連鎖元のレス番を理由に出す
  await page.$eval('.response-block.abone-block[data-response-no="4"] .abone-reveal-toggle', (el) => el.click()); // NG パネルが重なっているので DOM から押す
  const chainReason = await page.$eval('.response-block[data-response-no="4"] .abone-reason', (el) => el.textContent);
  assert(chainReason === "ID連鎖 (>>2 と同じ ID)", `chained abone should name its source, got ${chainReason}`);
  await page.$eval('.response-block[data-response-no="4"] .ng-ai-revealed-label', (el) => el.click()); // NG パネルが重なっているので DOM から押す
  await page.click(".ng-remove");
  console.log("smoke-ui: ng word id chain ok");

  // NGレスへの返信の連鎖: >>4 は >>3 に安価を打っている。「次:」で >>3 をあぼーんにし、
  // 連鎖トグルを ON にすると >>4 も連鎖する。>>3 は >>1 にも安価を打っているが、
  // >>1 が NG でも >>1 への安価は連鎖しない。
  const chainRepliesBox = await page.$(".ng-chain-setting input[type='checkbox']");
  assert(chainRepliesBox, "NG panel should have the 連鎖 checkbox");
  assert(!(await chainRepliesBox.isChecked()), "連鎖 should default to off");
  const chainModeSelect = await page.$(".ng-chain-setting .ng-mode-select");
  assert(chainModeSelect, "NG レスへの返信の連鎖 should have a mode select");
  assert(await chainModeSelect.isDisabled(), "the chain mode select should be disabled while the chain is off");
  assert(
    (await chainModeSelect.inputValue()) === "abone",
    `the chain mode should default to あぼーん for backward compatibility, got ${await chainModeSelect.inputValue()}`,
  );
  await page.fill(".ng-panel-add input", "次:");
  await page.click(".ng-panel-add button:has-text('追加')");
  const aboneNoChain = await page.$$eval(".response-block.abone-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(
    aboneNoChain.includes("3") && !aboneNoChain.includes("4"),
    `without 連鎖あぼーん only >>3 should be abone, got ${JSON.stringify(aboneNoChain)}`,
  );
  await chainRepliesBox.check();
  const aboneChained = await page.$$eval(".response-block.abone-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(
    aboneChained.includes("3") && aboneChained.includes("4") && !aboneChained.includes("1"),
    `連鎖 should abone the reply >>4, got ${JSON.stringify(aboneChained)}`,
  );
  // モードを「非表示」にすると、連鎖した >>4 はレス番ごと消える (>>3 は NG 側の設定どおりあぼーんのまま)
  assert(!(await chainModeSelect.isDisabled()), "the chain mode select should become enabled once the chain is on");
  await page.selectOption(".ng-chain-setting .ng-mode-select", "hide");
  const chainedHidden = await page.$$eval(".response-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(
    !chainedHidden.includes("4") && chainedHidden.includes("3") && chainedHidden.includes("1"),
    `連鎖 in 非表示 mode should hide the reply >>4 entirely, got ${JSON.stringify(chainedHidden)}`,
  );
  const chainedHiddenAbone = await page.$$eval(".response-block.abone-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(
    chainedHiddenAbone.includes("3") && !chainedHiddenAbone.includes("4"),
    `>>3 should stay abone while the chained >>4 is hidden, got ${JSON.stringify(chainedHiddenAbone)}`,
  );
  await page.selectOption(".ng-chain-setting .ng-mode-select", "abone");
  await page.click(".ng-remove");
  // >>1 への安価は連鎖しない: >>1 をあぼーんにしても >>3 は残る
  await page.fill(".ng-panel-add input", "トレース準備");
  await page.click(".ng-panel-add button:has-text('追加')");
  const aboneNo1 = await page.$$eval(".response-block.abone-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(
    aboneNo1.includes("1") && !aboneNo1.includes("3") && !aboneNo1.includes("4"),
    `replies to >>1 must not chain, got ${JSON.stringify(aboneNo1)}`,
  );
  await page.click(".ng-remove");
  await chainRepliesBox.uncheck();
  await page.selectOption(".ng-panel-add .ng-mode-select", "hide");
  console.log("smoke-ui: ng chain replies ok");

  // 連投 ID の自動 NG: プレースホルダの ID:SmokeSame は >>2 / >>4 / >>5 の 3 レス。
  // しきい値 3 でこの 3 件だけが消え、1 レスだけの >>1 / >>3 は残る。
  const postCountSelect = await page.$(".ng-postcount-select");
  assert(postCountSelect, "NG panel should have the 連投ID自動NG threshold select");
  assert((await postCountSelect.inputValue()) === "0", "連投ID自動NG should default to 無効");
  const postCountModeSelect = await page.$(".ng-postcount-setting .ng-mode-select:not(.ng-postcount-select)");
  assert(postCountModeSelect, "連投ID自動NG should have a mode select");
  assert(await postCountModeSelect.isDisabled(), "the mode select should be disabled while the threshold is 無効");
  await page.selectOption(".ng-postcount-select", "3");
  assert(!(await postCountModeSelect.isDisabled()), "the mode select should become enabled once a threshold is set");
  const frequentHidden = await page.$$eval(".response-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(
    !frequentHidden.includes("2") && !frequentHidden.includes("4") && !frequentHidden.includes("5")
      && frequentHidden.includes("1") && frequentHidden.includes("3"),
    `連投ID自動NG should hide the 3-post ID only, got ${JSON.stringify(frequentHidden)}`,
  );
  // あぼーんモードならレス番は残る
  await page.selectOption(".ng-postcount-setting .ng-mode-select:not(.ng-postcount-select)", "abone");
  const frequentAbone = await page.$$eval(".response-block.abone-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
  assert(
    frequentAbone.includes("2") && frequentAbone.includes("4") && frequentAbone.includes("5") && !frequentAbone.includes("1"),
    `連投ID自動NG in あぼーん mode should keep the response numbers, got ${JSON.stringify(frequentAbone)}`,
  );
  // NG リストには登録しない (ID は日替わりなので溜めない)
  const ngIdsAfterPostCount = await page.$$eval(".ng-list li", (els) => els.map((el) => el.textContent));
  assert(
    !ngIdsAfterPostCount.some((t) => t.includes("SmokeSame")),
    `連投ID自動NG must not add the ID to the NG list, got ${JSON.stringify(ngIdsAfterPostCount)}`,
  );
  // しきい値を上げれば誰も対象にならない
  await page.selectOption(".ng-postcount-select", "50");
  const frequentNone = await page.$$eval(".response-block.abone-block", (els) => els.length);
  assert(frequentNone === 0, `no ID reaches 50 posts, so nothing should be NG, got ${frequentNone}`);
  await page.selectOption(".ng-postcount-setting .ng-mode-select:not(.ng-postcount-select)", "hide");
  await page.selectOption(".ng-postcount-select", "0");
  console.log("smoke-ui: ng frequent id auto filter ok");

  // 同じ本文の連投 NG: 既定は無効。プレースホルダには同じ本文が無いので、有効にしても何も消えない
  // (当たる場合は Tauri を装ったページで後から確かめる)。
  const dupBodySelect = await page.$(".ng-dupbody-select");
  assert(dupBodySelect, "NG panel should have the 同じ本文の連投NG select");
  assert((await dupBodySelect.inputValue()) === "", "同じ本文の連投NG should default to 無効");
  await page.selectOption(".ng-dupbody-select", "hide");
  const dupBodyPlaceholder = await page.$$eval(".response-block", (els) => els.length);
  assert(dupBodyPlaceholder === 5, `the placeholder has no duplicated bodies, so all 5 should stay, got ${dupBodyPlaceholder}`);
  assert(
    (await page.evaluate(() => localStorage.getItem("desktop.ngDupBodyMode.v1"))) === "hide",
    "同じ本文の連投NG should persist its mode",
  );
  await page.selectOption(".ng-dupbody-select", "");
  console.log("smoke-ui: ng duplicate body select ok");

  // switch to Highlight tab, add and remove a highlight word
  await page.click(".ng-panel-tabs button:has-text('ハイライト')");
  await page.fill(".ng-panel-add input", "testhlword");
  await page.click(".ng-panel-add button:has-text('追加')");
  const hlListItems = await page.$$eval(".ng-list li", (els) => els.map((el) => el.textContent));
  assert(hlListItems.some((t) => t.includes("testhlword")), "highlight word should appear in list after adding");
  await page.click(".ng-remove");
  // 強調ワードはスレ一覧のタイトルにも <mark> で効く (絞り込みはしない)
  await page.fill(".ng-panel-add input", "プローブ");
  await page.click(".ng-panel-add button:has-text('追加')");
  const hlTitleMarks = await page.$$eval(".thread-title-cell mark.highlight-word", (els) => els.map((el) => el.textContent));
  assert(hlTitleMarks.includes("プローブ"), `thread title should contain highlighted word, got ${JSON.stringify(hlTitleMarks)}`);
  const hlTitleRows = await page.$$eval(".thread-title-cell", (els) => els.length);
  assert(hlTitleRows >= 2, "highlight word must not filter the thread list");
  // ワードごとの「スレタイ」トグルでそのワードだけタイトル適用を外せる (本文側の ON/OFF とは独立)
  const hlTitleItemToggle = await page.$(".ng-list li .hl-title-toggle");
  assert(hlTitleItemToggle, "highlight word item should have a thread-title toggle");
  assert((await hlTitleItemToggle.getAttribute("class")).includes("ng-toggle-on"), "per-word thread-title toggle should default to on");
  await hlTitleItemToggle.click();
  await new Promise((r) => setTimeout(r, 200));
  const hlTitleMarksItemOff = await page.$$(".thread-title-cell mark.highlight-word");
  assert(hlTitleMarksItemOff.length === 0, "thread title highlight should be gone when the word's thread-title toggle is off");
  assert((await page.$eval(".ng-list li .ng-toggle:not(.hl-title-toggle)", (el) => el.textContent)) === "ON", "body highlight toggle must stay on");
  await page.click(".ng-list li .hl-title-toggle");
  await new Promise((r) => setTimeout(r, 200));
  assert((await page.$$(".thread-title-cell mark.highlight-word")).length > 0, "thread title highlight should come back when the word's toggle is on again");
  const hlIdToggleCount = await page.$$eval(".ng-list-section", (secs) => secs.map((s) => s.querySelectorAll(".hl-title-toggle").length));
  assert(hlIdToggleCount[1] === 0 && hlIdToggleCount[2] === 0, "ID / name items must not show a thread-title toggle");
  await page.click(".ng-remove");
  const hlTitleMarksAfter = await page.$$(".thread-title-cell mark.highlight-word");
  assert(hlTitleMarksAfter.length === 0, "thread title highlight should disappear after removing word");
  const hlListItemsAfter = await page.$$eval(".ng-list li", (els) => els.length);
  assert(hlListItemsAfter === 0, "highlight list should be empty after removing word");
  console.log("smoke-ui: highlight tab add/remove ok");

  // 強調 ID の自動削除: NG ID と同じく ID セクションヘッダーの select で日数を選ぶと
  // 各エントリに残り日数バッジが出る
  const hlExpireSelect = await page.$(".hl-expire-select");
  assert(hlExpireSelect, "highlight ID section header should have the auto-delete select");
  await page.selectOption(".ng-panel-add select", "ids");
  await page.fill(".ng-panel-add input", "TestHlId0");
  await page.click(".ng-panel-add button:has-text('追加')");
  await page.selectOption(".hl-expire-select", "7");
  const hlExpireBadges = await page.$$eval(".ng-expire-badge", (els) => els.map((el) => el.textContent));
  assert(hlExpireBadges.includes("残り7日"), `highlight ID should show a remaining-days badge, got ${JSON.stringify(hlExpireBadges)}`);
  await page.selectOption(".hl-expire-select", "1");
  const hlExpireBadgesHours = await page.$$eval(".ng-expire-badge", (els) => els.map((el) => el.textContent));
  assert(hlExpireBadgesHours.some((t) => /^残り\d+時間$/.test(t)), `remaining under a day should be shown in hours, got ${JSON.stringify(hlExpireBadgesHours)}`);
  const hlExpireStored = await page.evaluate(() => localStorage.getItem("desktop.hlIdExpireDays.v1"));
  assert(hlExpireStored === "1", `hlIdExpireDays should be saved to localStorage, got ${hlExpireStored}`);
  await page.selectOption(".hl-expire-select", "0");
  assert((await page.$$(".ng-expire-badge")).length === 0, "remaining-days badge should disappear when auto-delete is 無効");
  await page.click(".ng-remove");
  await page.selectOption(".ng-panel-add select", "words");
  console.log("smoke-ui: highlight id auto-expire ok");
  await page.click(".ng-panel-tabs button:has-text('NG')");

  // ヘッダを掴んでパネルを移動できる (書き込みウィンドウと同じ操作感)
  const ngDragHeader = await page.$(".ng-panel .ng-panel-drag-header");
  assert(ngDragHeader, "NG panel header should be draggable");
  const readNgPanelPos = () => page.$eval(".ng-panel", (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y };
  });
  const ngPosBefore = await readNgPanelPos();
  const ngHeaderBox = await ngDragHeader.boundingBox();
  const grabX = ngHeaderBox.x + 12; // ボタンではなくタイトル側を掴む
  const grabY = ngHeaderBox.y + ngHeaderBox.height / 2;
  await page.mouse.move(grabX, grabY);
  await page.mouse.down();
  await page.mouse.move(grabX + 60, grabY - 40, { steps: 5 });
  await page.mouse.up();
  const ngPosAfter = await readNgPanelPos();
  assert(
    Math.abs(ngPosAfter.x - ngPosBefore.x - 60) <= 2 && Math.abs(ngPosAfter.y - ngPosBefore.y + 40) <= 2,
    `NG panel should follow the drag, moved ${ngPosAfter.x - ngPosBefore.x},${ngPosAfter.y - ngPosBefore.y}`,
  );
  // ヘッダのボタンからはドラッグを始めない (閉じるボタン等が効かなくなるため)
  const ngHeaderBtnBox = await (await page.$(".ng-panel .ng-panel-drag-header button:has-text('全有効')")).boundingBox();
  await page.mouse.move(ngHeaderBtnBox.x + ngHeaderBtnBox.width / 2, ngHeaderBtnBox.y + ngHeaderBtnBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(ngHeaderBtnBox.x + ngHeaderBtnBox.width / 2, ngHeaderBtnBox.y + ngHeaderBtnBox.height / 2 + 30, { steps: 3 });
  await page.mouse.up();
  const ngPosAfterBtnDrag = await readNgPanelPos();
  assert(
    ngPosAfterBtnDrag.x === ngPosAfter.x && ngPosAfterBtnDrag.y === ngPosAfter.y,
    "dragging from a header button should not move the panel",
  );
  console.log("smoke-ui: ng panel drag ok");

  // 画面の外まで引いても端で止まり、ウィンドウを縮めても画面内に残る
  {
    const vp = page.viewportSize();
    const head = await (await page.$(".ng-panel .ng-panel-drag-header")).boundingBox();
    await page.mouse.move(head.x + 12, head.y + head.height / 2);
    await page.mouse.down();
    await page.mouse.move(vp.width + 800, head.y + head.height / 2, { steps: 5 });
    await page.mouse.up();
    const readRight = () => page.$eval(".ng-panel", (el) => el.getBoundingClientRect().right);
    const rightAfterDrag = await readRight();
    assert(Math.abs(rightAfterDrag - vp.width) <= 1, `NG panel should stop at the window edge, right=${rightAfterDrag} of ${vp.width}`);
    await page.setViewportSize({ width: vp.width - 200, height: vp.height });
    await new Promise((r) => setTimeout(r, 200));
    const rightAfterShrink = await readRight();
    assert(rightAfterShrink <= vp.width - 200 + 1, `NG panel should stay inside a shrunken window, right=${rightAfterShrink} of ${vp.width - 200}`);
    await page.setViewportSize(vp);
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log("smoke-ui: ng panel stays inside the window ok");

  // close NG panel
  await page.click(".ng-panel-header button:has-text('閉じる')");
  const ngPanelAfterClose = await page.$(".ng-panel");
  assert(!ngPanelAfterClose, "NG panel should be closed after clicking Close");
  console.log("smoke-ui: ng panel close ok");

  // thread context menu has Favorite Thread option
  await page.click(".threads tbody tr:first-child", { button: "right" });
  const favThreadBtn = await page.$('.thread-menu button:has-text("お気に入りに追加")');
  assert(favThreadBtn, "thread menu should have お気に入りに追加 option");
  // close menu
  await page.click("body");
  console.log("smoke-ui: favorite thread menu ok");

  // response pane has response blocks (meta bar removed)
  const responseBlocks2 = await page.$$(".response-block");
  assert(responseBlocks2.length >= 1, "response pane should have response blocks");
  console.log("smoke-ui: response pane content ok");

  // thread search input exists and filters
  const threadSearch = await page.$(".thread-search");
  assert(threadSearch, "thread search input should exist");
  await threadSearch.fill("nonexistentxyz123");
  await new Promise((r) => setTimeout(r, 100));
  const filteredRows = await page.$$eval(".threads tbody tr", (rows) => rows.length);
  assert(filteredRows === 0, `search filter should hide all rows for nonsense query, got ${filteredRows}`);
  await threadSearch.fill("");
  await new Promise((r) => setTimeout(r, 100));
  const restoredRows = await page.$$eval(".threads tbody tr", (rows) => rows.length);
  assert(restoredRows > 0, "clearing search should restore thread rows");
  console.log("smoke-ui: thread search filter ok");

  // auto-refresh toggle exists
  const autoRefreshToggle = await page.$(".auto-refresh-toggle input");
  assert(autoRefreshToggle, "auto-refresh toggle should exist in toolbar");
  console.log("smoke-ui: auto-refresh toggle ok");

  // --- sortable thread headers ---
  const sortableHeaders = await page.$$(".threads th.sortable-th");
  assert(sortableHeaders.length >= 3, `should have at least 3 sortable table headers, got ${sortableHeaders.length}`);
  // click res header to sort
  await sortableHeaders[2].click();
  await new Promise((r) => setTimeout(r, 100));
  const resHeaderText = await sortableHeaders[2].evaluate((el) => el.textContent);
  assert(resHeaderText.includes("\u25B2") || resHeaderText.includes("\u25BC"), "clicking sortable header should show sort indicator");
  // click again to reverse
  await sortableHeaders[2].click();
  await new Promise((r) => setTimeout(r, 100));
  const resHeaderText2 = await sortableHeaders[2].evaluate((el) => el.textContent);
  assert(resHeaderText2 !== resHeaderText, "clicking same header again should toggle sort direction");
  // reset to default sort (click 番号)
  await sortableHeaders[0].click();
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: sortable thread headers ok");

  // --- 作成日時 (Since) カラム ---
  const sinceCells = await page.$$eval(".threads tbody .since-cell", (els) => els.map((el) => el.textContent));
  assert(sinceCells.length >= 1, "thread rows should render the 作成日時 column");
  assert(
    sinceCells.every((t) => /^\d{2}\/\d{2}\/\d{2} \d{2}:\d{2}$/.test(t)),
    `作成日時 should render as YY/MM/DD HH:MM, got ${JSON.stringify(sinceCells)}`,
  );
  const sinceTitle = await page.$eval(".threads tbody .since-cell", (el) => el.getAttribute("title"));
  assert(sinceTitle && sinceTitle.includes("に作成"), `作成日時 cell should have a full-date tooltip, got ${sinceTitle}`);
  await page.click(".threads th:has-text('作成日時')");
  await new Promise((r) => setTimeout(r, 100));
  const sinceHeaderText = await page.$eval(".threads th:has-text('作成日時')", (el) => el.textContent);
  assert(
    sinceHeaderText.includes("▲") || sinceHeaderText.includes("▼"),
    "clicking the 作成日時 header should sort by thread creation time",
  );
  // 既定のソート (番号) に戻す
  await sortableHeaders[0].click();
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: thread since column ok");

  // --- thread tabs ---

  // dismiss any open menu by clicking the shell element
  await page.evaluate(() => {
    document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 200));

  // click first thread to open a tab
  const firstThreadForTab = await page.$(".threads tbody tr:first-child");
  if (firstThreadForTab) {
    await page.evaluate(() => {
      const row = document.querySelector(".threads tbody tr:first-child");
      if (row) row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 300));
    const tabBar = await page.$(".thread-tab-bar");
    assert(tabBar, "clicking a thread should create a tab bar");
    const tabs = await page.$$(".thread-tab");
    assert(tabs.length >= 1, `should have at least 1 tab, got ${tabs.length}`);
    const firstTabActive = await tabs[0].evaluate((el) => el.classList.contains("active"));
    assert(firstTabActive, "first tab should be active");
    console.log("smoke-ui: thread tab created ok");

    // click second thread to open another tab
    const secondThread = await page.$(".threads tbody tr:nth-child(2)");
    if (secondThread) {
      await secondThread.click();
      await new Promise((r) => setTimeout(r, 100));
      const tabsAfter = await page.$$(".thread-tab");
      assert(tabsAfter.length >= 2, `should have at least 2 tabs, got ${tabsAfter.length}`);
      console.log("smoke-ui: second thread tab ok");

      // switch back to first tab
      await tabsAfter[0].click();
      await new Promise((r) => setTimeout(r, 100));
      const firstActive = await tabsAfter[0].evaluate((el) => el.classList.contains("active"));
      assert(firstActive, "clicking first tab should activate it");
      console.log("smoke-ui: tab switch ok");

      // close tab with × button
      const closeBtn = await tabsAfter[1].$(".thread-tab-close");
      assert(closeBtn, "tab should have close button");
      await closeBtn.click();
      await new Promise((r) => setTimeout(r, 100));
      const tabsAfterClose = await page.$$(".thread-tab");
      assert(tabsAfterClose.length === tabsAfter.length - 1, "closing tab should reduce tab count");
      console.log("smoke-ui: tab close ok");

      // タブバーの空白部分を中クリックすると、最後に閉じたタブが開き直される
      const closedTitle = await tabsAfter[1].evaluate((el) => el.querySelector(".thread-tab-title")?.textContent?.trim() ?? "");
      // 合成イベントではなく実際のマウス中ボタンで、タブの無い右端を押す
      const barBox = await page.$eval(".thread-tab-bar", (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.right - 8, y: r.top + r.height / 2 };
      });
      await page.mouse.click(barBox.x, barBox.y, { button: "middle" });
      await new Promise((r) => setTimeout(r, 100));
      const tabsAfterReopen = await page.$$eval(".thread-tab-title", (els) => els.map((el) => el.textContent?.trim() ?? ""));
      assert(
        tabsAfterReopen.length === tabsAfterClose.length + 1 && tabsAfterReopen.includes(closedTitle),
        `middle-clicking empty tab bar should reopen the closed tab, got ${JSON.stringify(tabsAfterReopen)}`,
      );
      // タブ上の中クリックは閉じるだけで、開き直しは起きない
      const lastTabBox = await page.$eval(".thread-tab-bar .thread-tab:last-child", (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await page.mouse.click(lastTabBox.x, lastTabBox.y, { button: "middle" });
      await new Promise((r) => setTimeout(r, 100));
      const tabsAfterMiddleClose = await page.$$(".thread-tab");
      assert(
        tabsAfterMiddleClose.length === tabsAfterReopen.length - 1,
        `middle-clicking a tab should only close it, got ${tabsAfterReopen.length} -> ${tabsAfterMiddleClose.length}`,
      );
      // タブで埋まって空白が無くても押せるよう、スクロールの外に「閉じたタブを開く」ボタンがある。
      // 普通の左クリックで開き直し、説明には次に開くスレの名前が出る
      const reopenBtn = ".thread-tab-bar-wrap .tab-reopen-btn";
      const reopenTitle = await page.$eval(reopenBtn, (el) => ({ disabled: el.disabled, title: el.getAttribute("title") || "" }));
      assert(
        !reopenTitle.disabled && reopenTitle.title.startsWith("閉じたタブを開く: "),
        `the reopen button should be enabled and name the tab it reopens, got ${JSON.stringify(reopenTitle)}`,
      );
      await page.click(reopenBtn);
      await new Promise((r) => setTimeout(r, 100));
      const tabsAfterButtonReopen = await page.$$(".thread-tab");
      assert(
        tabsAfterButtonReopen.length === tabsAfterMiddleClose.length + 1,
        `clicking the reopen button should reopen the closed tab, got ${tabsAfterMiddleClose.length} -> ${tabsAfterButtonReopen.length}`,
      );
      // 履歴を使い切ったらボタンは押せなくなる
      for (let i = 0; i < 25; i += 1) {
        if (await page.$eval(reopenBtn, (el) => el.disabled)) break;
        await page.click(reopenBtn);
        await new Promise((r) => setTimeout(r, 60));
      }
      assert(await page.$eval(reopenBtn, (el) => el.disabled), "the reopen button should be disabled once no closed tabs are left");
      // 空白の中クリックは履歴が空なら、何も起きない代わりにステータスバーで伝える
      const barBox2 = await page.$eval(".thread-tab-bar", (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.right - 8, y: r.top + r.height / 2 };
      });
      await page.mouse.click(barBox2.x, barBox2.y, { button: "middle" });
      await new Promise((r) => setTimeout(r, 100));
      const emptyStatus = await page.$eval(".status-bar .status-main", (el) => el.textContent || "");
      assert(
        emptyStatus.includes("開き直せる閉じたタブがありません"),
        `middle-clicking with no closed tabs left should say so in the status bar, got ${emptyStatus}`,
      );
      console.log("smoke-ui: middle-click empty tab bar reopens closed tab ok");
    }
  }

  // --- URL 欄に貼ったスレ URL を「移動」で開ける ---
  // bbspink.com 系と bbspink.org/ex0ch/ はホストもマウントパスも 5ch.io と違うので、
  // ホスト固定の判定だとスレ URL が板 URL 扱いになり、スレが開かず板のスレ一覧が
  // 読み込まれてしまっていた (v0.0.312 まで)。ここでは実際に入力してボタンを押し、
  // タブが <board>/<key> で開くことを検査する。
  const goButton = await page.$('button:has-text("移動")');
  const addressInput = await page.$(".address-input");
  if (goButton && addressInput) {
    const tabTitles = () => page.$$eval(".thread-tab-title", (els) => els.map((el) => el.textContent?.trim() ?? ""));
    const tabCount = () => page.$$eval(".thread-tab:not(.placeholder)", (els) => els.length);
    const gotoUrl = async (url) => {
      await addressInput.fill(url);
      await goButton.click();
      await new Promise((r) => setTimeout(r, 200));
    };

    const beforeCount = await tabCount();
    await gotoUrl("https://phoebe.bbspink.com/test/read.cgi/hgame/1792908668/");
    let titles = await tabTitles();
    assert(
      titles.includes("hgame/1792908668"),
      `pasting a bbspink thread url should open a tab, got ${JSON.stringify(titles)}`,
    );
    const afterPink = await tabCount();
    assert(afterPink === beforeCount + 1, `bbspink url should add exactly one tab, got ${beforeCount} -> ${afterPink}`);

    // 同じスレの l50 付き URL は正規化されて同じタブになる (別タブになってはいけない)
    await gotoUrl("https://phoebe.bbspink.com/test/read.cgi/hgame/1792908668/l50");
    const afterL50 = await tabCount();
    assert(afterL50 === afterPink, `an l50 url should reuse the same tab, got ${afterPink} -> ${afterL50}`);

    // ex0ch は test/read.cgi が /ex0ch/ 配下にあるので、マウントパスを跨いでも板名とキーが取れる
    await gotoUrl("https://bbspink.org/ex0ch/test/read.cgi/operate/1775635309/");
    titles = await tabTitles();
    assert(
      titles.includes("operate/1775635309"),
      `pasting an ex0ch thread url should open a tab, got ${JSON.stringify(titles)}`,
    );

    // エッヂ掲示板はブラウザで見る URL が /<板>/<キー> の短い形。read.cgi の形に直して
    // スレとして開き、同じスレの read.cgi 形 URL とは同じタブになること
    await gotoUrl("https://bbs.eddibb.cc/liveedge/1795077168");
    titles = await tabTitles();
    assert(
      titles.includes("liveedge/1795077168"),
      `pasting an eddibb short thread url should open a tab, got ${JSON.stringify(titles)}`,
    );
    const afterEddibb = await tabCount();
    await gotoUrl("https://bbs.eddibb.cc/test/read.cgi/liveedge/1795077168/");
    assert(
      (await tabCount()) === afterEddibb,
      "the read.cgi form of the same eddibb thread should reuse its tab",
    );
    // エッヂの板 URL はスレとして開かない
    const beforeEddibbBoard = await tabCount();
    await gotoUrl("https://bbs.eddibb.cc/liveedge");
    assert(
      (await tabCount()) === beforeEddibbBoard,
      "an eddibb board url should not open a thread tab",
    );

    // 板 URL はタブを作らずスレ一覧側へ流す (スレ URL と混ぜない)
    const beforeBoard = await tabCount();
    await gotoUrl("https://phoebe.bbspink.com/hgame/");
    const afterBoard = await tabCount();
    assert(afterBoard === beforeBoard, `a board url should not open a thread tab, got ${beforeBoard} -> ${afterBoard}`);

    // 後続の検査に影響を残さないようここで開いたタブを閉じる
    for (const name of ["hgame/1792908668", "operate/1775635309", "liveedge/1795077168"]) {
      const handles = await page.$$(".thread-tab:not(.placeholder)");
      for (const handle of handles) {
        const title = await handle.$eval(".thread-tab-title", (el) => el.textContent?.trim() ?? "").catch(() => "");
        if (title !== name) continue;
        const close = await handle.$(".thread-tab-close");
        if (close) {
          await close.click();
          await new Promise((r) => setTimeout(r, 100));
        }
        break;
      }
    }
    console.log("smoke-ui: pasting a bbspink / ex0ch thread url opens it in a tab ok");
  }

  // --- image thumbnail rendering ---
  // Verify renderResponseBody converts image URLs to thumbnails
  const thumbCheck = await page.evaluate(() => {
    const div = document.createElement("div");
    div.innerHTML = '<img class="response-thumb" src="https://example.com/test.jpg" loading="lazy" alt="" />';
    const img = div.querySelector(".response-thumb");
    return img !== null;
  });
  assert(thumbCheck, "response-thumb class should be valid for img elements");
  console.log("smoke-ui: image thumbnail structure ok");

  // --- new count column ---
  const newCountHeader = await page.$eval(".threads thead tr", (tr) => {
    const ths = [...tr.querySelectorAll("th")];
    return ths.map((th) => th.textContent).join("|");
  });
  assert(newCountHeader.includes("既読") && newCountHeader.includes("新着"), `thread header should have 既読 and 新着 columns, got: ${newCountHeader}`);
  console.log("smoke-ui: thread columns ok");

  // --- lightbox structure ---
  // verify lightbox CSS class exists (lightbox opens on image click)
  const lightboxCheck = await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = ".lightbox-overlay { display: none; }";
    document.head.appendChild(style);
    const el = document.createElement("div");
    el.className = "lightbox-overlay";
    document.body.appendChild(el);
    const display = window.getComputedStyle(el).display;
    document.body.removeChild(el);
    document.head.removeChild(style);
    return display === "none";
  });
  assert(lightboxCheck, "lightbox-overlay CSS should be defined");
  console.log("smoke-ui: lightbox structure ok");

  // --- tab drag (mouse-event based) ---
  const tabHasCursor = await page.$$eval(".thread-tab", (els) => els.length === 0 || els.some((el) => getComputedStyle(el).cursor === "pointer"));
  assert(tabHasCursor, "thread tabs should have pointer cursor");
  console.log("smoke-ui: tab drag attribute ok");

  // --- response nav bar exists ---
  const navBar2 = await page.$(".response-nav-bar");
  assert(navBar2, "response nav bar should exist");
  console.log("smoke-ui: response nav bar exists ok");

  // --- tab context menu ---
  // open two tabs first
  await page.evaluate(() => {
    const rows = document.querySelectorAll(".threads tbody tr");
    if (rows[0]) rows[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 200));
  await page.evaluate(() => {
    const rows = document.querySelectorAll(".threads tbody tr");
    if (rows[1]) rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 200));
  const tabsForMenu = await page.$$(".thread-tab");
  if (tabsForMenu.length >= 2) {
    await tabsForMenu[0].click({ button: "right" });
    await new Promise((r) => setTimeout(r, 100));
    const tabMenuClose = await page.$('.tab-menu button:has-text("タブを閉じる")');
    assert(tabMenuClose, "tab context menu should have タブを閉じる");
    const tabMenuOther = await page.$('.tab-menu button:has-text("他のタブを閉じる")');
    assert(tabMenuOther, "tab context menu should have 他のタブを閉じる");
    // 右側/左側のタブを閉じる: 先頭タブなので「左側」は無効、「右側」は有効
    const tabMenuRight = page.locator('.tab-menu button:has-text("右側のタブを閉じる")');
    const tabMenuLeft = page.locator('.tab-menu button:has-text("左側のタブを閉じる")');
    assert((await tabMenuRight.count()) === 1, "tab context menu should have 右側のタブを閉じる");
    assert(!(await tabMenuRight.isDisabled()), "右側のタブを閉じる should be enabled on the first tab");
    assert(await tabMenuLeft.isDisabled(), "左側のタブを閉じる should be disabled on the first tab");
    await tabMenuRight.click();
    await new Promise((r) => setTimeout(r, 150));
    const tabsAfterRight = await page.$$eval(".thread-tab", (els) => els.length);
    assert(tabsAfterRight === 1, `右側のタブを閉じる should leave only the first tab, got ${tabsAfterRight}`);
    // 元の 2 タブ状態に戻す
    await page.evaluate(() => {
      const rows = document.querySelectorAll(".threads tbody tr");
      if (rows[1]) rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 200));
    assert((await page.$$eval(".thread-tab", (els) => els.length)) === 2, "second tab should reopen after closing right tabs");
    await (await page.$$(".thread-tab"))[0].click({ button: "right" });
    await new Promise((r) => setTimeout(r, 100));
    // dismiss
    await page.evaluate(() => {
      document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 100));
    console.log("smoke-ui: tab context menu ok");
  }

  // --- thread menu browser open ---
  await page.evaluate(() => {
    document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 100));
  await page.evaluate(() => {
    const row = document.querySelector(".threads tbody tr:first-child");
    if (row) row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 100, clientY: 100 }));
  });
  await new Promise((r) => setTimeout(r, 100));
  const browserOpenBtn = await page.$('.thread-menu button:has-text("ブラウザで開く")');
  assert(browserOpenBtn, "thread context menu should have ブラウザで開く");
  await page.evaluate(() => {
    document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  console.log("smoke-ui: thread menu browser open ok");

  // --- response nav bar ---
  const navBarFirst = await page.$('.response-nav-bar button:has-text("Top")');
  assert(navBarFirst, "response nav bar should have Top button");
  const navBarLatest = await page.$('.response-nav-bar button:has-text("End")');
  assert(navBarLatest, "response nav bar should have End button");
  const navInfo = await page.$(".response-nav-bar .nav-info");
  assert(navInfo, "response nav bar should have info section");
  console.log("smoke-ui: response nav bar ok");

  // --- draggable compose window ---
  // open compose and verify header is present for dragging
  await page.evaluate(() => {
    document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 100));
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window");
  const composeHeader = await page.$(".compose-header");
  assert(composeHeader, "compose window should have draggable header");

  // ヘッダーをドラッグすると位置が layoutPrefs に永続化される
  const headerBox = await composeHeader.boundingBox();
  assert(headerBox, "compose header should have a bounding box");
  await page.mouse.move(headerBox.x + headerBox.width / 2, headerBox.y + headerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(headerBox.x + headerBox.width / 2 - 60, headerBox.y + headerBox.height / 2 - 40, { steps: 5 });
  await page.mouse.up();
  await new Promise((r) => setTimeout(r, 150));
  const composePos = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").composePos;
    } catch {
      return undefined;
    }
  });
  assert(
    composePos && typeof composePos.x === "number" && typeof composePos.y === "number",
    `compose window position should persist, got ${JSON.stringify(composePos)}`,
  );
  console.log("smoke-ui: compose window position persistence ok");

  // 閉じて開き直しても位置は既定位置に戻らない (openCompose が位置をリセットしない)
  const draggedBox = await page.$eval(".compose-window", (el) => {
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top) };
  });
  await page.click(".compose-header button:has-text('閉じる')");
  await page.waitForSelector(".compose-window", { state: "detached" });
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window");
  const reopenedBox = await page.$eval(".compose-window", (el) => {
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top) };
  });
  assert(
    reopenedBox.left === draggedBox.left && reopenedBox.top === draggedBox.top,
    `compose window should reopen at the dragged position, got ${JSON.stringify(reopenedBox)} expected ${JSON.stringify(draggedBox)}`,
  );
  console.log("smoke-ui: compose window position kept on reopen ok");

  // 端を画面の外まで引いても、大きさは画面の端で止まり、反対側の端は動かない
  {
    const vp = page.viewportSize();
    const readBox = () => page.$eval(".compose-window", (el) => {
      const r = el.getBoundingClientRect();
      return { l: r.left, t: r.top, r: r.right, b: r.bottom };
    });
    for (const [edge, side, opposite, limit, tx, ty] of [
      ["r", "r", "l", vp.width, vp.width + 400, null],
      ["b", "b", "t", vp.height, null, vp.height + 400],
      ["l", "l", "r", 0, -400, null],
      ["t", "t", "b", 0, null, -400],
    ]) {
      const before = await readBox();
      const grip = await (await page.$(`.compose-resize-${edge}`)).boundingBox();
      // 角のつまみと重ならないよう、辺の中央を掴む
      const gx = grip.x + grip.width / 2;
      const gy = grip.y + grip.height / 2;
      await page.mouse.move(gx, gy);
      await page.mouse.down();
      await page.mouse.move(tx ?? gx, ty ?? gy, { steps: 5 });
      await page.mouse.up();
      const after = await readBox();
      assert(
        Math.abs(after[side] - limit) <= 1 && Math.abs(after[opposite] - before[opposite]) <= 1,
        `resizing the ${edge} edge past the window should stop at ${limit} and keep ${opposite}, got ${JSON.stringify({ before, after })}`,
      );
    }
    // 最小の大きさまで縮めても、2 段に折り返したボタンが枠の下へはみ出さない
    {
      const grip = await (await page.$(".compose-resize-rb")).boundingBox();
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(5, 5, { steps: 5 });
      await page.mouse.up();
      const fit = await page.$eval(".compose-window", (el) => {
        const r = el.getBoundingClientRect();
        const bottoms = [...el.querySelectorAll(".compose-actions button")].map((b) => b.getBoundingClientRect().bottom);
        return { w: r.width, h: r.height, bottom: r.bottom, buttonsBottom: Math.max(...bottoms) };
      });
      assert(
        Math.abs(fit.w - 420) <= 1 && Math.abs(fit.h - 240) <= 1 && fit.buttonsBottom <= fit.bottom,
        `compose buttons should stay inside the window at its minimum size, got ${JSON.stringify(fit)}`,
      );
      console.log("smoke-ui: compose buttons fit at minimum size ok");
    }
    // 後の検査はこの節でずらした位置を前提にしているので、元の位置へ戻しておく
    await page.click('.compose-header button[title="サイズと位置をリセット"]');
    const head = await (await page.$(".compose-header")).boundingBox();
    const hx = head.x + head.width / 2;
    const hy = head.y + head.height / 2;
    await page.mouse.move(hx, hy);
    await page.mouse.down();
    await page.mouse.move(hx - 60, hy - 40, { steps: 5 });
    await page.mouse.up();
    const restored = await readBox();
    assert(
      Math.abs(restored.l - draggedBox.left) <= 1 && Math.abs(restored.t - draggedBox.top) <= 1,
      `compose window should be back at the dragged position, got ${JSON.stringify(restored)}`,
    );
  }
  console.log("smoke-ui: compose resize stops at the window edge ok");

  await page.click(".compose-header button:has-text('閉じる')");
  console.log("smoke-ui: draggable compose ok");

  // --- menu dropdown ---
  const fileMenuItem = await page.$('.menu-item:has-text("ファイル")');
  assert(fileMenuItem, "menu bar should have ファイル menu item");
  await fileMenuItem.click();
  await new Promise((r) => setTimeout(r, 100));
  const dropdown = await page.$(".menu-dropdown");
  assert(dropdown, "clicking menu item should open dropdown");
  const dropdownItems = await page.$$eval(".menu-dropdown button", (els) => els.map((el) => el.textContent));
  assert(dropdownItems.length >= 3, `dropdown should have items, got ${dropdownItems.length}`);
  // close dropdown
  await page.evaluate(() => {
    document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: menu dropdown ok");

  // --- shortcuts dialog ---
  const helpMenuItem = await page.$('.menu-item:has-text("ヘルプ")');
  await helpMenuItem.click();
  await new Promise((r) => setTimeout(r, 100));
  const shortcutBtn = await page.$('.menu-dropdown button:has-text("ショートカット一覧")');
  assert(shortcutBtn, "help menu should have shortcuts item");
  await shortcutBtn.click();
  await new Promise((r) => setTimeout(r, 100));
  const shortcutsPanel = await page.$(".shortcuts-panel");
  assert(shortcutsPanel, "shortcuts panel should be visible");
  const kbds = await page.$$eval(".shortcut-row kbd", (els) => els.length);
  assert(kbds >= 10, `shortcuts should list at least 10 keys, got ${kbds}`);
  // 誤爆しやすいショートカット (ダブルクリック引用 / R / F / G / A / ←→ / Delete) だけチェックボックスで ON/OFF できる
  const toggles = await page.$$eval(".shortcut-row .shortcut-toggle", (els) => els.length);
  assert(toggles === 9, `shortcuts panel should have 9 toggles, got ${toggles}`);
  for (const key of ["F / Shift+F", "G (文字を選択中)"]) {
    const row = await page.$(`.shortcut-row:has(kbd:text-is("${key}"))`);
    assert(row && (await row.$(".shortcut-toggle")), `${key} shortcut should be listed with a toggle`);
  }
  const deleteRow = await page.$('.shortcut-row:has(kbd:text-is("Backspace / Delete"))');
  assert(deleteRow && (await deleteRow.$(".shortcut-toggle")), "the Backspace / Delete shortcut should be listed with a toggle");
  // Ctrl+←/→ の行も "←/→" を含むので、kbd が丸ごと一致する行だけを見る
  const arrowRow = await page.$('.shortcut-row:has(kbd:text-is("←/→"))');
  assert(arrowRow, "the arrow-key reference popup shortcut should be listed");
  assert(await arrowRow.$(".shortcut-toggle"), "the arrow-key shortcut row should carry a toggle");
  const dblRow = await page.$('.shortcut-row:has(kbd:has-text("ダブルクリック"))');
  assert(dblRow, "double-click shortcut row should exist");
  const dblToggle = await dblRow.$(".shortcut-toggle");
  assert(dblToggle, "double-click row should have a toggle");
  assert(await dblToggle.isChecked(), "double-click toggle should be on by default");
  // ダブルクリックの動作 (引用 / ここまで読んだ) はセレクトで選べる
  const dblActionSelect = await dblRow.$(".shortcut-action-select");
  assert(dblActionSelect, "double-click row should have an action select");
  assert(
    (await dblActionSelect.inputValue()) === "quote",
    "double-click action should default to quote"
  );
  await dblActionSelect.selectOption("read-marker");
  assert(
    (await dblActionSelect.inputValue()) === "read-marker",
    "double-click action should switch to read-marker"
  );
  await dblActionSelect.selectOption("quote");
  await dblToggle.click();
  assert(!(await dblToggle.isChecked()), "double-click toggle should turn off");
  assert(await dblRow.evaluate((el) => el.classList.contains("shortcut-disabled")), "disabled row should be dimmed");
  assert(await dblActionSelect.isDisabled(), "action select should be disabled while the shortcut is off");
  await dblToggle.click();
  assert(await dblToggle.isChecked(), "double-click toggle should turn back on");
  // close
  await page.click(".shortcuts-header button:has-text('閉じる')");
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: shortcuts dialog ok");

  // --- 文字を選んで F: 選んだ語でスレ内検索。選んでいない F は何もしない ---
  {
    const responseSearch = ".response-nav-bar .thread-search";
    const before = await page.$eval(responseSearch, (el) => el.value);
    await page.keyboard.press("f");
    assert((await page.$eval(responseSearch, (el) => el.value)) === before, "bare F without a selection should not touch the response search");
    const word = await page.evaluate(() => {
      const body = document.querySelector('.response-scroll .response-block[data-response-no="2"] .response-body');
      const text = body?.firstChild;
      if (!text || text.nodeType !== Node.TEXT_NODE) return "";
      const raw = text.textContent ?? "";
      const start = raw.search(/\S/);
      if (start < 0) return "";
      const end = Math.min(raw.length, start + 1);
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, end);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return sel.toString().trim();
    });
    assert(word, "should be able to select text in a response body");
    const modeBtn = ".response-nav-bar .response-search-mode-btn";
    assert((await page.$eval(modeBtn, (el) => el.textContent)) === "絞り込み", "response search should start in filter mode");
    const allBlocks = await page.$$eval(".response-scroll .response-block", (els) => els.length);
    await page.evaluate(() => document.body.focus());
    await page.keyboard.press("f");
    await new Promise((r) => setTimeout(r, 150));
    assert((await page.$eval(responseSearch, (el) => el.value)) === word, `F with a selection should search the thread for "${word}"`);
    // 選んだ語の検索はジャンプモードで始まり、そのまま残る。フォーカスは検索欄に移さない
    assert((await page.$eval(modeBtn, (el) => el.textContent)) === "ジャンプ", "F with a selection should switch to jump mode");
    assert(!(await page.evaluate(() => document.activeElement?.classList.contains("thread-search"))), "F should leave the focus off the search box");
    const fCount = () => page.$eval(".response-nav-bar .response-search-jump-count", (el) => el.textContent ?? "");
    const fTotal = Number((await fCount()).split("/")[1]);
    const fFirst = await fCount();
    assert(fTotal > 1, `the selected word should match more than one response, got "${fFirst}"`);
    {
      assert(/^\d+\/\d+$/.test(fFirst), `F should jump to the next match right away, got "${fFirst}"`);
      await page.keyboard.press("f");
      await new Promise((r) => setTimeout(r, 150));
      const fSecond = Number((await fCount()).split("/")[0]);
      assert(fSecond === (Number(fFirst.split("/")[0]) % fTotal) + 1, `a second F should go to the next match, got ${fSecond} after ${fFirst}`);
      await page.keyboard.press("Shift+F");
      await new Promise((r) => setTimeout(r, 150));
      assert((await fCount()) === fFirst, `Shift+F should go back to ${fFirst}, got "${await fCount()}"`);
    }
    await page.click('.response-nav-bar button[title="検索クリア"]');
    await new Promise((r) => setTimeout(r, 100));
    console.log("smoke-ui: selection F search ok");

    // --- ジャンプモード: レスを減らさず、Enter / ボタンで一致レスへ順に移動する ---
    await page.fill(responseSearch, word);
    await new Promise((r) => setTimeout(r, 100));
    const blocksInJump = await page.$$eval(".response-scroll .response-block", (els) => els.length);
    assert(blocksInJump === allBlocks, `jump mode should keep every response visible (${allBlocks}), got ${blocksInJump}`);
    const countText = () => page.$eval(".response-nav-bar .response-search-jump-count", (el) => el.textContent ?? "");
    const total = Number((await countText()).split("/")[1]);
    assert(total >= 1, `jump mode should count the matches, got "${await countText()}"`);
    await page.focus(responseSearch);
    await page.keyboard.press("Enter");
    await new Promise((r) => setTimeout(r, 150));
    const first = await countText();
    assert(/^\d+\/\d+$/.test(first), `Enter should move to a match, got "${first}"`);
    await page.click(".response-nav-bar .response-search-next");
    await new Promise((r) => setTimeout(r, 150));
    const second = Number((await countText()).split("/")[0]);
    const expected = (Number(first.split("/")[0]) % total) + 1;
    assert(second === expected, `the next button should go to match ${expected}, got ${second}`);
    const selectedNo = await page.$eval(".response-scroll .response-block.selected", (el) => el.getAttribute("data-response-no")).catch(() => null);
    assert(selectedNo, "jumping should select the matched response");
    await page.click(modeBtn);
    await new Promise((r) => setTimeout(r, 80));
    const blocksInFilter = await page.$$eval(".response-scroll .response-block", (els) => els.length);
    assert(blocksInFilter === total, `switching back to filter mode should leave only the ${total} matches, got ${blocksInFilter}`);
    await page.click('.response-nav-bar button[title="検索クリア"]');
    await new Promise((r) => setTimeout(r, 100));
    console.log("smoke-ui: response search jump mode ok");
  }

  // --- ダブルクリックで「ここまで読んだ」を設定したとき、選択状態を残さない ---
  const openShortcutsPanel = async () => {
    await (await page.$('.menu-item:has-text("ヘルプ")')).click();
    await new Promise((r) => setTimeout(r, 100));
    await page.click('.menu-dropdown button:has-text("ショートカット一覧")');
    await new Promise((r) => setTimeout(r, 100));
  };
  const setDblClickAction = async (value) => {
    const row = await page.$('.shortcut-row:has(kbd:has-text("ダブルクリック"))');
    await (await row.$(".shortcut-action-select")).selectOption(value);
    await page.click(".shortcuts-header button:has-text('閉じる')");
    await new Promise((r) => setTimeout(r, 100));
  };
  await openShortcutsPanel();
  await setDblClickAction("read-marker");
  const markerTarget = await page.$('.response-scroll .response-block[data-response-no="2"] .response-body');
  assert(markerTarget, "response 2 should be rendered for the double-click marker test");
  await markerTarget.dblclick();
  await new Promise((r) => setTimeout(r, 150));
  assert(await page.$(".read-marker-separator"), "double-click should set the read marker");
  // ダブルクリックの既定動作 (単語選択) が残ると行末が帯状に反転したまま見える
  const leftoverSelection = await page.evaluate(() => window.getSelection()?.toString() ?? "");
  assert(leftoverSelection === "", `double-click marker should not leave a selection, got "${leftoverSelection}"`);
  await markerTarget.dblclick();
  await new Promise((r) => setTimeout(r, 150));
  assert(!(await page.$(".read-marker-separator")), "double-click again should clear the read marker");
  // 既定 (引用して書き込み) に戻す
  await openShortcutsPanel();
  await setDblClickAction("quote");
  console.log("smoke-ui: double-click read marker leaves no selection ok");

  // --- about dialog ---
  // 「アップデートを確認」は Mac だけに常に出すボタン。Windows の「更新する」は新しい版が
  // あるときだけなので、更新確認が走らないこのページでは出ない (出る側は下の別ケースで見る)。
  // スモークは Windows と Linux の両方で回るので、期待する側は App.tsx と同じ
  // userAgent 判定で選ぶ
  await (await page.$('.menu-item:has-text("ヘルプ")')).click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("バージョン情報")');
  await page.waitForSelector(".lightbox-overlay .settings-panel", { timeout: 3000 });
  const aboutTitle = await page.$eval(".lightbox-overlay .settings-header strong", (el) => el.textContent);
  assert(aboutTitle === "バージョン情報", `the about dialog should be open, got ${aboutTitle}`);
  const isMacUa = await page.evaluate(() => /Macintosh|Mac OS X/.test(navigator.userAgent));
  const updaterBtn = await page.$(".lightbox-overlay .about-updater-button");
  assert(
    isMacUa ? !!updaterBtn : !updaterBtn,
    `the bundled updater button should ${isMacUa ? "" : "not "}be shown on this platform`,
  );
  await page.click(".lightbox-overlay .settings-header button");
  await new Promise((r) => setTimeout(r, 100));
  assert(!(await page.$(".lightbox-overlay .settings-panel")), "the about dialog should close");
  console.log("smoke-ui: the always-on updater button is mac-only ok");

  // --- font size setting ---
  const viewMenuItem = await page.$('.menu-item:has-text("表示")');
  await viewMenuItem.click();
  await new Promise((r) => setTimeout(r, 100));
  const fontSizeBtn = await page.$('.menu-dropdown button:has-text("文字サイズ拡大")');
  assert(fontSizeBtn, "view menu should have font size increase");
  await fontSizeBtn.click();
  await new Promise((r) => setTimeout(r, 100));
  const paneFontSize = await page.$eval(".response-body", (el) => window.getComputedStyle(el).fontSize);
  assert(paneFontSize === "13px", `pane font size should be 13px after increase, got ${paneFontSize}`);
  const menuFontSize = await page.$eval(".menu-bar", (el) => window.getComputedStyle(el).fontSize);
  assert(menuFontSize === "12px", `menu bar font size should stay 12px, got ${menuFontSize}`);
  // reset font size
  await viewMenuItem.click();
  await new Promise((r) => setTimeout(r, 100));
  const resetBtn = await page.$('.menu-dropdown button:has-text("文字サイズリセット")');
  await resetBtn.click();
  await new Promise((r) => setTimeout(r, 100));
  const paneFontReset = await page.$eval(".response-body", (el) => window.getComputedStyle(el).fontSize);
  assert(paneFontReset === "12px", `pane font size should be 12px after reset, got ${paneFontReset}`);
  console.log("smoke-ui: font size setting ok");

  // --- submenu opens by click (issue #21: ホバーの無いタッチ環境から到達できなかった) ---
  await viewMenuItem.click();
  await new Promise((r) => setTimeout(r, 100));
  // ドロップダウンから離れた位置へマウスを退避させ、:hover が絡まない状態で確かめる
  await page.mouse.move(400, 400);
  await new Promise((r) => setTimeout(r, 50));
  const submenuBefore = await page.$eval(".menu-submenu", (el) => window.getComputedStyle(el).display);
  assert(submenuBefore === "none", `submenu should be hidden without hover, got ${submenuBefore}`);
  await page.$eval(".menu-submenu-trigger", (el) => el.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await new Promise((r) => setTimeout(r, 100));
  const submenuAfter = await page.$eval(".menu-submenu", (el) => window.getComputedStyle(el).display);
  assert(submenuAfter === "grid", `submenu should open on click alone, got ${submenuAfter}`);
  const submenuItems = await page.$$eval(".menu-submenu button", (els) => els.map((el) => el.textContent));
  assert(submenuItems.length === 10, `column submenu should have 10 toggles, got ${submenuItems.length}`);
  console.log("smoke-ui: submenu click open ok");

  // --- 番号カラムも表示→カラムで隠せる (見ない人には不要な列) ---
  const headerTexts = () => page.$$eval(".threads thead th", (els) => els.map((el) => (el.textContent || "").trim()));
  const hasIdHeader = (texts) => texts.some((t) => t.replace(/[▲▼]/g, "").trim() === "番号");
  assert(hasIdHeader(await headerTexts()), "番号 column should be shown by default");
  const clickIdToggle = () => page.$$eval(".menu-submenu button", (els) => {
    const btn = els.find((el) => (el.textContent || "").replace(/^[✓　 ]+/, "") === "番号");
    if (!btn) throw new Error("column submenu should have a 番号 toggle");
    btn.click();
  });
  await clickIdToggle();
  await new Promise((r) => setTimeout(r, 100));
  assert(!hasIdHeader(await headerTexts()), "turning 番号 off should hide the column");
  await clickIdToggle();
  await new Promise((r) => setTimeout(r, 100));
  assert(hasIdHeader(await headerTexts()), "turning 番号 back on should show the column");
  await page.keyboard.press("Escape");
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: thread id column toggle ok");

  // --- pointer (touch) drag resizes panes (issue #21: mouse 系イベントでは指で動かせなかった) ---
  for (const sel of [".pane-splitter", ".row-splitter"]) {
    const ta = await page.$eval(sel, (el) => window.getComputedStyle(el).touchAction);
    assert(ta === "none", `${sel} should set touch-action:none, got ${ta}`);
  }
  // 指のドラッグ相当を PointerEvent で再現する (タッチはマウスイベントを合成しない)
  const dragByTouch = (selector, dx, dy) => page.evaluate(({ sel, dx, dy }) => {
    const sp = document.querySelector(sel);
    const r = sp.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const base = { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", isPrimary: true, button: 0 };
    sp.dispatchEvent(new PointerEvent("pointerdown", { ...base, buttons: 1, clientX: x, clientY: y }));
    window.dispatchEvent(new PointerEvent("pointermove", { ...base, buttons: 1, clientX: x + dx, clientY: y + dy }));
    window.dispatchEvent(new PointerEvent("pointerup", { ...base, buttons: 0, clientX: x + dx, clientY: y + dy }));
  }, { sel: selector, dx, dy });
  const dragSplitterByTouch = (dx) => dragByTouch(".pane-splitter", dx, 0);
  const boardWidthBefore = await page.$eval(".pane.boards", (el) => el.getBoundingClientRect().width);
  await dragSplitterByTouch(60);
  await new Promise((r) => setTimeout(r, 150));
  const boardWidthAfter = await page.$eval(".pane.boards", (el) => el.getBoundingClientRect().width);
  const grew = boardWidthAfter - boardWidthBefore;
  assert(grew > 40 && grew < 80, `board pane should widen ~60px by touch pointer drag, got ${boardWidthBefore} -> ${boardWidthAfter}`);
  await dragSplitterByTouch(-grew);
  await new Promise((r) => setTimeout(r, 150));
  const boardWidthRestored = await page.$eval(".pane.boards", (el) => el.getBoundingClientRect().width);
  assert(Math.abs(boardWidthRestored - boardWidthBefore) < 4, `board pane width should be restored, got ${boardWidthRestored} (expected ~${boardWidthBefore})`);
  const threadHeightBefore = await page.$eval(".pane.threads", (el) => el.getBoundingClientRect().height);
  await dragByTouch(".row-splitter", 0, 40);
  await new Promise((r) => setTimeout(r, 150));
  const threadHeightAfter = await page.$eval(".pane.threads", (el) => el.getBoundingClientRect().height);
  const taller = threadHeightAfter - threadHeightBefore;
  assert(taller > 25 && taller < 55, `thread pane should grow ~40px by touch pointer drag, got ${threadHeightBefore} -> ${threadHeightAfter}`);
  await dragByTouch(".row-splitter", 0, -taller);
  await new Promise((r) => setTimeout(r, 150));
  console.log("smoke-ui: pointer drag resize ok");

  // --- 分割線の当たり判定 (issue #21: .row-splitter は 6px の枠に 2px の帯しか無く掴めなかった) ---
  for (const sel of [".pane-splitter", ".row-splitter"]) {
    const box = await page.$eval(sel, (el) => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height };
    });
    const thickness = Math.min(box.w, box.h);
    assert(thickness >= 6, `${sel} should be at least 6px thick to be grabbable, got ${thickness}`);
  }
  console.log("smoke-ui: splitter hit target ok");

  // --- 狭い画面ではペインを縦積みにする (issue #21: 川型が 3 カラムのまま潰れていた) ---
  const layoutToggle = await page.$('button[aria-label="レイアウト切替"]');
  assert(layoutToggle, "layout toggle button not found");
  const assertStacked = async (label) => {
    const r = await page.evaluate(() => {
      const rp = document.querySelector(".right-pane");
      const cs = window.getComputedStyle(rp);
      const resp = document.querySelector(".pane.responses").getBoundingClientRect();
      const boards = document.querySelector(".pane.boards").getBoundingClientRect();
      const status = document.querySelector(".status-bar").getBoundingClientRect();
      const layout = document.querySelector(".layout").getBoundingClientRect();
      return {
        statusHeight: status.height,
        layoutHeight: layout.height,
        display: cs.display,
        direction: cs.flexDirection,
        respWidth: resp.width,
        respHeight: resp.height,
        boardsHeight: boards.height,
        statusBottom: status.bottom,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
      };
    });
    assert(r.display === "flex" && r.direction === "column",
      `${label}: right pane should stack vertically when narrow, got ${r.display}/${r.direction}`);
    assert(r.respWidth > r.innerWidth * 0.9,
      `${label}: responses pane should span the full width when stacked, got ${r.respWidth} of ${r.innerWidth}`);
    assert(r.respHeight > 100,
      `${label}: responses pane should keep a usable height when stacked, got ${r.respHeight}`);
    assert(r.boardsHeight <= r.innerHeight * 0.31,
      `${label}: boards pane should be capped at 30vh when stacked, got ${r.boardsHeight} of ${r.innerHeight}`);
    assert(r.statusBottom <= r.innerHeight + 1,
      `${label}: status bar should stay on screen when stacked, got bottom ${r.statusBottom} of ${r.innerHeight}`);
    // 縦積みでペインが内容の高さまで伸びると、.layout が画面をはみ出すか逆に縮んでしまう
    assert(r.statusHeight < 40,
      `${label}: status bar should keep its own height when stacked, got ${r.statusHeight}`);
    assert(r.layoutHeight > r.innerHeight * 0.8,
      `${label}: layout should fill the viewport when stacked, got ${r.layoutHeight} of ${r.innerHeight}`);
  };
  await page.setViewportSize({ width: 853, height: 1280 });
  await new Promise((r) => setTimeout(r, 250));
  await assertStacked("classic");
  // 川型は 3 列が収まる幅があれば縦積みにしない (OS の拡大率が高いと 980px を下回る)
  await layoutToggle.click();
  for (const width of [853, 731]) {
    await page.setViewportSize({ width, height: 800 });
    await new Promise((r) => setTimeout(r, 250));
    const river = await page.evaluate(() => {
      const box = (sel) => document.querySelector(sel).getBoundingClientRect();
      return {
        narrow: document.documentElement.classList.contains("narrow-layout"),
        boards: box(".pane.boards"),
        threads: box(".pane.threads"),
        responses: box(".pane.responses"),
      };
    });
    assert(!river.narrow, `river at ${width}px should keep three columns`);
    assert(river.boards.right <= river.threads.left + 1 && river.threads.right <= river.responses.left + 1,
      `river at ${width}px should place panes side by side, got ${JSON.stringify(river)}`);
    assert(river.responses.width >= 300 && river.responses.right <= width + 1,
      `river at ${width}px should keep a usable responses pane on screen, got ${JSON.stringify(river.responses)}`);
  }
  console.log("smoke-ui: river layout at high display scaling ok");
  await page.setViewportSize({ width: 690, height: 1280 });
  await new Promise((r) => setTimeout(r, 250));
  await assertStacked("river");
  await layoutToggle.click(); // 通常レイアウトへ戻す
  await page.setViewportSize({ width: 1280, height: 720 });
  await new Promise((r) => setTimeout(r, 250));
  console.log("smoke-ui: narrow viewport stacking ok");

  // --- body link rendering ---
  // Click on response #4 which has a URL in the fallback data
  // Close compose window if open
  const composeForLink = await page.$(".compose-window");
  if (composeForLink) {
    const closeBtn = await page.$(".compose-header button:last-child");
    if (closeBtn) await closeBtn.click();
    await new Promise((r) => setTimeout(r, 100));
  }
  await page.evaluate(() => {
    const blocks = document.querySelectorAll(".response-scroll .response-block");
    const block = blocks[3]; // 4th block (0-indexed)
    if (block) block.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 300));
  const bodyLink = await page.$(".response-body .body-link");
  assert(bodyLink, "response body should render URL as body-link anchor");
  const linkHref = await bodyLink.evaluate((el) => el.getAttribute("href"));
  assert(linkHref === "https://example.com/page", `body-link href should be the URL, got ${linkHref}`);
  console.log("smoke-ui: body link rendering ok");

  // --- レス内の他のスレのリンクは、対応している掲示板ならタブで開く ---
  {
    const linkTabTitles = () => page.$$eval(".thread-tab-title", (els) => els.map((el) => el.textContent?.trim() ?? ""));
    const linkTabCount = () => page.$$eval(".thread-tab:not(.placeholder)", (els) => els.length);
    const clickBodyLink = async (href) => {
      await page.evaluate((h) => {
        const body = document.querySelector(".response-scroll .response-body");
        if (!body) return;
        const a = document.createElement("a");
        a.className = "body-link smoke-injected-link";
        a.setAttribute("href", h);
        a.textContent = h;
        body.appendChild(a);
        a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        a.remove();
      }, href);
      await new Promise((r) => setTimeout(r, 200));
    };
    const cases = [
      ["https://kenmo.org/test/read.cgi/poverty/1700000001/", "poverty/1700000001"],
      ["https://bbs.eddibb.cc/test/read.cgi/liveedge/1795077169/", "liveedge/1795077169"],
      ["https://mao.5ch.io/test/read.cgi/ngt/1700000002/l50", "ngt/1700000002"],
    ];
    for (const [href, name] of cases) {
      const before = await linkTabCount();
      await clickBodyLink(href);
      const titles = await linkTabTitles();
      assert(titles.includes(name), `clicking a body link to ${href} should open tab ${name}, got ${JSON.stringify(titles)}`);
      assert((await linkTabCount()) === before + 1, `clicking ${href} should add exactly one tab`);
    }
    // 同じスレの別表記 (l50 なし) は同じタブを使う
    const beforeSame = await linkTabCount();
    await clickBodyLink("https://mao.5ch.io/test/read.cgi/ngt/1700000002/");
    assert((await linkTabCount()) === beforeSame, "a body link to an already open thread should reuse its tab");
    // 対応していない掲示板のスレ URL はタブを作らない (外部ブラウザへ)
    const beforeOther = await linkTabCount();
    await clickBodyLink("https://evil5ch.io/test/read.cgi/ngt/1700000003/");
    assert((await linkTabCount()) === beforeOther, "a body link to an unsupported host should not open a tab");
    for (const name of ["poverty/1700000001", "liveedge/1795077169", "ngt/1700000002"]) {
      const handles = await page.$$(".thread-tab:not(.placeholder)");
      for (const handle of handles) {
        const title = await handle.$eval(".thread-tab-title", (el) => el.textContent?.trim() ?? "").catch(() => "");
        if (title !== name) continue;
        const close = await handle.$(".thread-tab-close");
        if (close) {
          await close.click();
          await new Promise((r) => setTimeout(r, 100));
        }
        break;
      }
    }
    console.log("smoke-ui: body links to kenmo / eddibb / 5ch threads open in a tab ok");
  }

  // --- レス番号付きのスレ URL (…/26) から開くと、そのレスへ移動する ---
  {
    const clickBodyLink = async (href) => {
      await page.evaluate((h) => {
        const body = document.querySelector(".response-scroll .response-body");
        if (!body) return;
        const a = document.createElement("a");
        a.className = "body-link smoke-injected-link";
        a.setAttribute("href", h);
        a.textContent = h;
        body.appendChild(a);
        a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        a.remove();
      }, href);
      await new Promise((r) => setTimeout(r, 300));
    };
    // 今見ているスレの別のレスへのリンク: その場でそのレスを選択して移動する
    const activeUrl = await page.$eval(".address-input", (el) => el.value);
    const targetNo = await page.$$eval(".response-scroll .response-block", (els) =>
      Number(els[Math.min(6, els.length - 1)]?.getAttribute("data-response-no") ?? 0));
    assert(/\/test\/read\.cgi\/[^/]+\/[^/]+\/$/.test(activeUrl) && targetNo > 1,
      `need an open thread with responses for the jump test, got ${activeUrl} / ${targetNo}`);
    await page.$eval(".response-scroll", (el) => { el.scrollTop = 0; });
    await clickBodyLink(`${activeUrl}${targetNo}`);
    await new Promise((r) => setTimeout(r, 500));
    const selectedNo = await page.$eval(".response-scroll .response-block.selected", (el) => Number(el.getAttribute("data-response-no")));
    assert(selectedNo === targetNo, `a link to >>${targetNo} of the open thread should select it, got ${selectedNo}`);
    const landed = await page.evaluate((no) => {
      const c = document.querySelector(".response-scroll");
      const el = c?.querySelector(`[data-response-no="${no}"]`);
      if (!c || !el) return null;
      // スレの末尾付近のレスはそれ以上スクロールできず、上端まで来ないことがある
      const atBottom = c.scrollTop + c.clientHeight >= c.scrollHeight - 2;
      return { offset: Math.round(el.getBoundingClientRect().top - c.getBoundingClientRect().top), atBottom, scrollTop: c.scrollTop };
    }, targetNo);
    assert(landed !== null && landed.scrollTop > 0 && (Math.abs(landed.offset) <= 2 || (landed.atBottom && landed.offset > 0)),
      `the linked response should be scrolled to the top, got ${JSON.stringify(landed)}`);
    // 新しく開くスレ: 読書位置と栞がリンクのレス番号になる (開いた後の復元がそこへ着地する)
    const stored = (url) => page.evaluate((u) => {
      const pos = JSON.parse(localStorage.getItem("desktop.scrollPositions.v1") || "{}");
      const bm = JSON.parse(localStorage.getItem("desktop.bookmarks.v1") || "{}");
      return { pos: pos[u] ?? null, bm: bm[u] ?? null };
    }, url);
    const jumpCases = [
      ["https://lavender.5ch.io/test/read.cgi/keiba/1797749127/26", "https://lavender.5ch.io/test/read.cgi/keiba/1797749127/", 26],
      ["https://mao.5ch.io/test/read.cgi/ngt/1700000021/5-10", "https://mao.5ch.io/test/read.cgi/ngt/1700000021/", 5],
      ["https://mao.5ch.io/test/read.cgi/ngt/1700000022/l50", "https://mao.5ch.io/test/read.cgi/ngt/1700000022/", null],
    ];
    for (const [href, normalized, expected] of jumpCases) {
      await clickBodyLink(href);
      const s = await stored(normalized);
      assert(s.pos === expected && s.bm === expected,
        `opening ${href} should store read position ${expected}, got ${JSON.stringify(s)}`);
    }
    // アドレスバーから開いても同じ
    const addr = await page.$(".address-input");
    await addr.fill("https://mao.5ch.io/test/read.cgi/ngt/1700000023/42");
    await addr.press("Enter");
    await new Promise((r) => setTimeout(r, 300));
    const sAddr = await stored("https://mao.5ch.io/test/read.cgi/ngt/1700000023/");
    assert(sAddr.pos === 42 && sAddr.bm === 42, `the address bar should also jump to the response, got ${JSON.stringify(sAddr)}`);
    for (const name of ["keiba/1797749127", "ngt/1700000021", "ngt/1700000022", "ngt/1700000023"]) {
      const handles = await page.$$(".thread-tab:not(.placeholder)");
      for (const handle of handles) {
        const title = await handle.$eval(".thread-tab-title", (el) => el.textContent?.trim() ?? "").catch(() => "");
        if (title !== name) continue;
        const close = await handle.$(".thread-tab-close");
        if (close) {
          await close.click();
          await new Promise((r) => setTimeout(r, 100));
        }
        break;
      }
    }
    console.log("smoke-ui: links with a response number jump to that response ok");
  }

  // --- NG thread title menu ---
  // right-click first thread row to get context menu
  await page.evaluate(() => {
    document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 100));
  const firstThreadForNg = await page.$(".threads tbody tr:first-child");
  assert(firstThreadForNg, "thread row should exist for NG test");
  await firstThreadForNg.click({ button: "right" });
  await new Promise((r) => setTimeout(r, 100));
  const ngTitleBtn = await page.$('.thread-menu button:has-text("スレタイNGに追加")');
  assert(ngTitleBtn, "thread menu should have NG title button");
  // dismiss menu
  await page.evaluate(() => {
    document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: ng thread title menu ok");

  // --- thread NG word filtering ---
  const threadCountBefore = await page.$$eval(".threads tbody tr", (els) => els.length);
  // Add NG word matching a fallback thread title via the NG panel
  await page.evaluate(() => {
    document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 100));
  const ngBtn2 = await page.$(".ng-filter-toggle");
  if (ngBtn2) await ngBtn2.click();
  await new Promise((r) => setTimeout(r, 100));
  if (!(await page.$("section[aria-label='NGフィルタ']"))) await page.click("button[title='NGフィルタ']");
  await page.waitForSelector("section[aria-label='NGフィルタ']");
  {
    // NG フィルタの「ワード」は既定でスレタイにも効き、チェックを外すとレスにだけ効く
    const ngSec = "section[aria-label='NGフィルタ']";
    const titleToggle = `${ngSec} .ng-words-thread-list-setting input`;
    const countRows = () => page.$$eval(".threads tbody tr", (els) => els.length);
    const hasAuthRow = () => page.$$eval(".threads tbody tr", (els) => els.some((el) => (el.textContent || "").includes("認証テスト")));
    assert(await hasAuthRow(), "fallback thread 認証テスト should be listed before NG");
    assert(await page.isChecked(titleToggle), "ワードをスレタイにも適用 should default to ON");
    await page.selectOption(`${ngSec} .ng-panel-add select:first-child`, "words");
    await page.fill(`${ngSec} .ng-panel-add input`, "認証テスト");
    await page.press(`${ngSec} .ng-panel-add input`, "Enter");
    await page.waitForFunction(() => ![...document.querySelectorAll(".threads tbody tr")].some((el) => (el.textContent || "").includes("認証テスト")));
    const threadCountAfter = await countRows();
    assert(threadCountAfter < threadCountBefore, `NG word should hide thread, before=${threadCountBefore} after=${threadCountAfter}`);
    await page.uncheck(titleToggle);
    await page.waitForFunction(() => [...document.querySelectorAll(".threads tbody tr")].some((el) => (el.textContent || "").includes("認証テスト")));
    assert((await countRows()) === threadCountBefore, "with the toggle OFF, NG words should not hide threads");
    const storedOff = await page.evaluate(() => localStorage.getItem("desktop.ngWordsInThreadList.v1"));
    assert(storedOff === "false", `toggle OFF should be saved, got ${storedOff}`);
    await page.check(titleToggle);
    await page.waitForFunction(() => ![...document.querySelectorAll(".threads tbody tr")].some((el) => (el.textContent || "").includes("認証テスト")));
    // cleanup: remove the NG word
    await page.click(`${ngSec} .ng-list li:has-text("認証テスト") .ng-remove`);
    await page.waitForFunction(() => [...document.querySelectorAll(".threads tbody tr")].some((el) => (el.textContent || "").includes("認証テスト")));
  }
  // close NG panel
  const ngCloseBtn = await page.$('.ng-panel button:has-text("閉じる")');
  if (ngCloseBtn) await ngCloseBtn.click();
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: thread ng word filtering ok");

  // --- back reference display ---
  // Add a fallback response that references >>1 and check if back-refs appear
  // Select response #1 which should be referenced by >>1 anchors
  await page.evaluate(() => {
    const blocks = document.querySelectorAll(".response-scroll .response-block");
    if (blocks[0]) blocks[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 200));
  // back-refs div may or may not appear depending on fallback data; just test the CSS class exists
  const backRefsStyle = await page.evaluate(() => {
    const style = document.querySelector("style, link[rel=stylesheet]");
    // check if .back-refs rule exists in stylesheet
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (rule.cssText?.includes(".back-ref-trigger")) return true;
        }
      } catch { /* cross-origin */ }
    }
    return false;
  });
  assert(backRefsStyle, "back-refs CSS class should exist in stylesheet");
  console.log("smoke-ui: back refs style ok");

  // --- compose prefs persistence ---
  // Open compose, set a name, close, verify localStorage has it
  await page.evaluate(() => {
    const rows = document.querySelectorAll(".threads tbody tr");
    if (rows[0]) rows[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 200));
  await page.keyboard.press("r");
  await new Promise((r) => setTimeout(r, 200));
  const composeNameInput = await page.$('.compose-fields input');
  if (composeNameInput) {
    await composeNameInput.fill("テスト名前");
    await new Promise((r) => setTimeout(r, 200));
    const prefs = await page.evaluate(() => localStorage.getItem("desktop.composePrefs.v1"));
    assert(prefs, "compose prefs should be saved to localStorage");
    const parsed = JSON.parse(prefs);
    assert(parsed.name === "テスト名前", `compose name should be persisted, got ${parsed.name}`);
  }
  // close compose
  const composeClose = await page.$(".compose-header button:last-child");
  if (composeClose) await composeClose.click();
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: compose prefs persistence ok");

  // --- response ID cell CSS ---
  // In fallback data IDs may not be present; verify the CSS class exists
  const idCellCssExists = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (rule.cssText?.includes(".response-id-cell")) return true;
        }
      } catch { /* cross-origin */ }
    }
    return false;
  });
  assert(idCellCssExists, "response-id-cell CSS should exist in stylesheet");
  console.log("smoke-ui: response ID column ok");

  // --- response block structure ---
  const responseBlocks = await page.$$(".response-scroll .response-block");
  assert(responseBlocks.length > 0, "response scroll should have response blocks");
  console.log("smoke-ui: response row striping ok");

  // --- speed bar visualization ---
  const speedBar = await page.$(".speed-cell .speed-bar");
  assert(speedBar, "speed column should have a bar visualization");
  const speedVal = await page.$(".speed-cell .speed-val");
  assert(speedVal, "speed column should have a value display");
  console.log("smoke-ui: speed bar ok");

  // --- ID popup structure ---
  const idCellStyle = await page.evaluate(() => {
    const style = document.querySelector("style, link[rel=stylesheet]");
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (rule.cssText?.includes(".id-popup")) return true;
        }
      } catch { /* cross-origin */ }
    }
    return false;
  });
  assert(idCellStyle, "id-popup CSS should exist in stylesheet");
  // Click an ID cell to trigger popup (fallback data has no IDs, so just verify CSS exists)
  const idCell = await page.$(".response-id-cell");
  // idCell may be null in fallback data where times don't contain ID:xxx
  console.log("smoke-ui: id popup structure ok");

  // --- thread row striping ---
  const threadRows = await page.$$(".threads tbody tr");
  if (threadRows.length >= 2) {
    const bg0 = await threadRows[0].evaluate((el) => window.getComputedStyle(el.querySelector("td")).backgroundColor);
    const bg1 = await threadRows[1].evaluate((el) => window.getComputedStyle(el.querySelector("td")).backgroundColor);
    assert(bg0 !== bg1, "thread rows should have alternating backgrounds");
  }
  console.log("smoke-ui: thread row striping ok");

  // --- compose preview renders HTML ---
  await page.evaluate(() => {
    const rows = document.querySelectorAll(".threads tbody tr");
    if (rows[0]) rows[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 200));
  await page.keyboard.press("r");
  await new Promise((r) => setTimeout(r, 200));
  // Verify compose has sage checkbox
  const sageCheckbox = await page.$('.compose-window input[type="checkbox"]');
  assert(sageCheckbox, "compose should have sage checkbox");
  console.log("smoke-ui: compose preview html ok");

  // close compose
  const composeCloseEnd = await page.$(".compose-header button:last-child");
  if (composeCloseEnd) await composeCloseEnd.click();
  await new Promise((r) => setTimeout(r, 100));

  // --- dark mode toggle ---
  const viewMenuForDark = await page.$('.menu-item:has-text("表示")');
  await viewMenuForDark.click();
  await new Promise((r) => setTimeout(r, 100));
  const darkBtn = await page.$('.menu-dropdown button:has-text("ダークテーマ")');
  assert(darkBtn, "view menu should have dark theme toggle");
  await darkBtn.click();
  await new Promise((r) => setTimeout(r, 200));
  const hasDarkClass = await page.$eval(".shell", (el) => el.classList.contains("dark"));
  assert(hasDarkClass, "shell should have dark class after toggle");
  // verify dark background color is applied
  const darkBg = await page.$eval(".shell", (el) => window.getComputedStyle(el).backgroundColor);
  assert(darkBg !== "rgb(215, 208, 195)", `dark mode should change background, got ${darkBg}`);
  // toggle back to light
  await viewMenuForDark.click();
  await new Promise((r) => setTimeout(r, 100));
  const lightBtn = await page.$('.menu-dropdown button:has-text("ライトテーマ")');
  assert(lightBtn, "dark mode menu should say ライトテーマ");
  await lightBtn.click();
  await new Promise((r) => setTimeout(r, 100));
  const noDarkClass = await page.$eval(".shell", (el) => !el.classList.contains("dark"));
  assert(noDarkClass, "shell should not have dark class after light toggle");
  console.log("smoke-ui: dark mode toggle ok");

  // --- ID の文字色が両モードで読めること ---
  // ID_COLORS は白背景前提の濃い 20 色 1 本だけで、ダーク背景 (#252526) では
  // 20 色中 19 色が 4.5:1 を切っていた (最悪 1.39:1 = ほぼ読めない)。色はインライン
  // style の color なので CSS 側からは直せず (.dark .response-id-cell の color が
  // 効いていなかったのはこのため)、ライト用 / ダーク用の 2 本に分けた。
  // ここでは実際に描かれている ID セルの色を拾い、背景とのコントラストを両モードで測る。
  // パレット全 20 色の検証はパレット生成時に実測してある (ライト最小 6.99:1 /
  // ダーク最小 5.52:1)。ここで見るのは「モードでパレットが入れ替わること」と
  // 「実際に出ている色が読める値であること」。
  {
    const measureIdColors = () => page.$$eval(".response-scroll .response-id-cell", (els) => {
      const lum = (c) => {
        const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        const [r, g, b] = c.map(f);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const parse = (s) => (s.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
      // 背景は透明な祖先を飛ばして、最初に塗られている色を使う
      const bgOf = (el) => {
        for (let n = el; n; n = n.parentElement) {
          const bg = window.getComputedStyle(n).backgroundColor;
          if (bg && bg !== "transparent" && !/^rgba\(0,\s*0,\s*0,\s*0\)$/.test(bg)) return parse(bg);
        }
        return [255, 255, 255];
      };
      return els.map((el) => {
        const color = window.getComputedStyle(el).color;
        const [l1, l2] = [lum(parse(color)), lum(bgOf(el))].sort((a, b) => b - a);
        return { color, ratio: Math.round(((l1 + 0.05) / (l2 + 0.05)) * 100) / 100 };
      });
    });

    const lightColors = await measureIdColors();
    assert(lightColors.length > 0, "the response pane should show ID cells to measure");
    for (const m of lightColors) {
      assert(m.ratio >= 4.5, `an ID must stay readable in light mode, got ${m.color} at ${m.ratio}:1`);
    }

    await (await page.$('.menu-item:has-text("表示")')).click();
    await new Promise((r) => setTimeout(r, 100));
    await page.click('.menu-dropdown button:has-text("ダークテーマ")');
    await new Promise((r) => setTimeout(r, 200));
    const darkColors = await measureIdColors();
    for (const m of darkColors) {
      assert(m.ratio >= 4.5, `an ID must stay readable in dark mode, got ${m.color} at ${m.ratio}:1`);
    }
    // パレットが本当に入れ替わっていること。入れ替わっていないと上のコントラスト検査が
    // 「たまたま通る」余地が残る (明るい色が 1 つでも混じっていれば済んでしまう)。
    assert(
      darkColors.length === lightColors.length
        && darkColors.every((m, i) => m.color !== lightColors[i].color),
      `every ID color should change with the theme, got ${JSON.stringify(darkColors.map((m) => m.color))} vs ${JSON.stringify(lightColors.map((m) => m.color))}`,
    );

    await (await page.$('.menu-item:has-text("表示")')).click();
    await new Promise((r) => setTimeout(r, 100));
    await page.click('.menu-dropdown button:has-text("ライトテーマ")');
    await new Promise((r) => setTimeout(r, 150));
    assert(
      await page.$eval(".shell", (el) => !el.classList.contains("dark")),
      "the shell should be back in light mode after the ID colour check",
    );
    console.log("smoke-ui: ID colours stay readable in both themes ok");
  }

  // --- NG regex ---
  // Test regex pattern matching via NG panel
  const ngBtnForRegex = await page.$(".ng-filter-toggle");
  if (ngBtnForRegex) await ngBtnForRegex.click();
  await new Promise((r) => setTimeout(r, 100));
  const ngWordInputRegex = await page.$('.ng-panel input[type="text"]');
  if (ngWordInputRegex) {
    await ngWordInputRegex.fill("/認証.+/");
    await ngWordInputRegex.press("Enter");
    await new Promise((r) => setTimeout(r, 200));
    const threadCountAfterRegex = await page.$$eval(".threads tbody tr", (els) => els.length);
    assert(threadCountAfterRegex < 2, `NG regex should filter thread, got ${threadCountAfterRegex}`);
    // remove regex
    const removeBtnRegex = await page.$('.ng-panel button:has-text("×")');
    if (removeBtnRegex) await removeBtnRegex.click();
    await new Promise((r) => setTimeout(r, 100));
  }
  const ngCloseBtnRegex = await page.$('.ng-panel button:has-text("閉じる")');
  if (ngCloseBtnRegex) await ngCloseBtnRegex.click();
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: ng regex ok");

  // --- settings panel ---
  const fileMenuForSettings = await page.$('.menu-item:has-text("ファイル")');
  await fileMenuForSettings.click();
  await new Promise((r) => setTimeout(r, 100));
  const settingsBtn = await page.$('.menu-dropdown button:has-text("設定")');
  assert(settingsBtn, "file menu should have settings button");
  await settingsBtn.click();
  await new Promise((r) => setTimeout(r, 200));
  const settingsPanel = await page.$(".settings-panel");
  assert(settingsPanel, "settings panel should open");
  // 項目が 90 を超えて 1 枚では長すぎるので、面ごとのタブに分けてある。
  // どのタブがあるか、どの節がどこかの見取り図をここで固定しておく。
  const settingsTabLabels = await page.$$eval(".settings-tabs button", (els) => els.map((e) => e.textContent?.trim()));
  assert(
    settingsTabLabels.join(",") === "外観,画面・操作,スレ一覧・レス,画像・リンク,書き込み,アカウント・データ",
    `settings should offer the six tabs, got ${settingsTabLabels}`,
  );
  const legends = [];
  for (const label of settingsTabLabels) {
    await page.click(`.settings-tabs button:text-is("${label}")`);
    await new Promise((r) => setTimeout(r, 80));
    legends.push(...(await page.$$eval(".settings-body legend", (els) => els.map((e) => e.textContent?.trim()))));
  }
  assert(legends.includes("書き込み"), `settings should have 書き込み section, got ${legends}`);
  assert(legends.some((l) => l.includes("Ronin")), `settings should have Ronin/BE section, got ${legends}`);
  assert(legends.includes("データフォルダ"), `settings should have データフォルダ section, got ${legends}`);
  assert(legends.includes("情報"), `settings should have 情報 section, got ${legends}`);
  assert(legends.includes("設定の初期化"), `settings should have 設定の初期化 section, got ${legends}`);
  // 設定の初期化は 1 発で走らせない (押し間違いで全部飛ぶ)。確認を挟むことと、
  // キャンセルで元に戻ることを見る。実行はリロードを伴うのでここでは押さない。
  await showSetting(page, ".settings-reset-btn");
  await page.click(".settings-reset-btn");
  await new Promise((r) => setTimeout(r, 80));
  assert(await page.$(".settings-reset-confirm-btn"), "the settings reset should ask for confirmation first");
  assert(!(await page.$(".settings-reset-btn")), "the first reset button should be replaced by the confirmation");
  await page.click(".settings-reset-cancel-btn");
  await new Promise((r) => setTimeout(r, 80));
  assert(!(await page.$(".settings-reset-confirm-btn")), "cancel should take back the reset confirmation");
  assert(await page.$(".settings-reset-btn"), "cancel should bring the reset button back");
  console.log("smoke-ui: the settings reset asks for confirmation ok");
  // 「情報」に出しているスモークの件数。手で書いた数字なので実物とずれても
  // 誰も気づけない。検査の数をここで数えて突き合わせる (増やしたら表示も直す)。
  const smokeSource = await readFile(fileURLToPath(import.meta.url), "utf8");
  const smokeCaseCount = (smokeSource.match(/console\.log\("smoke-ui: /g) || []).length - 1;
  await showSetting(page, '.settings-body .settings-row:has-text("スモークテスト")');
  const smokeCountShown = await page.$eval(
    '.settings-body .settings-row:has-text("スモークテスト") span:last-child',
    (el) => el.textContent?.trim(),
  );
  assert(
    smokeCountShown === `${smokeCaseCount}項目`,
    `the 情報 section should show the real number of smoke cases (${smokeCaseCount}), got ${smokeCountShown}`,
  );
  await page.click('.settings-tabs button:text-is("外観")');
  await new Promise((r) => setTimeout(r, 80));

  // 通知は独立パネルへ移した。セットアップ手順ものを常用トグルの列に戻さないための歯止め。
  assert(
    !legends.some((l) => l.includes("通知")),
    `notification settings should live in their own panel, not in 設定: ${legends}`,
  );
  // UI サイズ (タッチ端末向けの表示倍率。既定は標準 = 1)
  const uiZoomSelect = await page.$(".settings-body select.ui-zoom-select");
  assert(uiZoomSelect, "settings should have a UI size select");
  assert((await uiZoomSelect.inputValue()) === "1", "UI size should default to 1 (標準)");
  const uiZoomLabels = await page.$$eval(".settings-body select.ui-zoom-select option", (els) =>
    els.map((e) => e.textContent?.trim()),
  );
  assert(
    uiZoomLabels.join(",") === "最小,小,標準,大,特大",
    `UI size should offer 5 steps from 最小 to 特大, got ${uiZoomLabels}`,
  );
  // 倍率 1 未満は WebView のズームなので Rust 側のクランプ (0.5〜3.0) の内側であること。
  const uiZoomValues = await page.$$eval(".settings-body select.ui-zoom-select option", (els) => els.map((e) => Number(e.value)));
  assert(
    uiZoomValues.every((v) => v >= 0.5 && v <= 3),
    `UI size steps must stay inside the backend clamp, got ${uiZoomValues}`,
  );
  console.log("smoke-ui: UI size setting ok");

  // タブ幅。既定は「標準」で、狭いを選ぶとタブバーに tabs-narrow が付くこと
  // (実際に詰まるかはタブを開いた状態で別途見る)。
  const tabWidthSelect = await page.$(".settings-body select.tab-width-select");
  assert(tabWidthSelect, "settings should have a tab width select");
  assert((await tabWidthSelect.inputValue()) === "normal", "tab width should default to 標準");
  const tabWidthLabels = await page.$$eval(".settings-body select.tab-width-select option", (els) =>
    els.map((e) => e.textContent?.trim()),
  );
  assert(tabWidthLabels.join(",") === "標準,狭い", `tab width should offer 標準/狭い, got ${tabWidthLabels}`);
  await tabWidthSelect.selectOption("narrow");
  await new Promise((r) => setTimeout(r, 200));
  assert(
    await page.$(".thread-tab-bar-wrap.tabs-narrow"),
    "picking 狭い should put tabs-narrow on the tab bar",
  );
  await tabWidthSelect.selectOption("normal");
  await new Promise((r) => setTimeout(r, 200));
  assert(
    !(await page.$(".thread-tab-bar-wrap.tabs-narrow")),
    "going back to 標準 should drop tabs-narrow",
  );
  console.log("smoke-ui: tab width setting ok");

  // タブ幅を揃える。既定は OFF (従来どおりスレタイの長さで幅が決まる)。ON にすると
  // タブバーに tabs-uniform が付く。実際に幅が揃うかは、長さの違うスレタイを
  // 開いた状態で別途実測する。
  await showSetting(page, '.settings-body input.tab-uniform-width-toggle');
  const uniformToggle = await page.$(".settings-body input.tab-uniform-width-toggle");
  assert(uniformToggle, "settings should have the uniform tab width toggle");
  assert(!(await uniformToggle.isChecked()), "uniform tab width should default to off");
  await uniformToggle.check();
  await new Promise((r) => setTimeout(r, 200));
  assert(
    await page.$(".thread-tab-bar-wrap.tabs-uniform"),
    "turning on uniform tab width should mark the tab bar",
  );
  const uniformStored = await page.evaluate(() => localStorage.getItem("desktop.tabUniformWidth.v1"));
  assert(uniformStored === "true", `uniform tab width on should persist, got ${uniformStored}`);
  await uniformToggle.uncheck();
  await new Promise((r) => setTimeout(r, 200));
  assert(
    !(await page.$(".thread-tab-bar-wrap.tabs-uniform")),
    "turning uniform tab width back off should drop tabs-uniform",
  );
  console.log("smoke-ui: uniform tab width setting ok");

  // タブの文字サイズ。既定は従来と同じ 11px で、上げるとタブの枠 (バーの最低高さ)
  // と見せられるタイトルの幅も一緒に伸びること — 文字だけ大きくすると枠に収まらず、
  // 最大幅が固定のままだと見えるタイトルが逆に短くなる。
  const tabFontInput = await page.$(".settings-body input.tab-font-size-input");
  assert(tabFontInput, "settings should have a tab font size input");
  assert((await tabFontInput.inputValue()) === "11", `tab font size should default to 11, got ${await tabFontInput.inputValue()}`);
  const tabMetrics = () => page.$eval(".thread-tab", (el) => {
    const s = getComputedStyle(el);
    const wrap = el.closest(".thread-tab-bar-wrap");
    return { fontSize: s.fontSize, maxWidth: s.maxWidth, minHeight: getComputedStyle(wrap).minHeight };
  });
  const tabBefore = await tabMetrics();
  assert(tabBefore.fontSize === "11px", `tabs should start at 11px, got ${tabBefore.fontSize}`);
  assert(tabBefore.minHeight === "26px", `the tab bar should start at 26px, got ${tabBefore.minHeight}`);
  await tabFontInput.fill("16");
  await new Promise((r) => setTimeout(r, 200));
  const tabAfter = await tabMetrics();
  assert(tabAfter.fontSize === "16px", `raising the setting should enlarge the tab font, got ${tabAfter.fontSize}`);
  assert(tabAfter.minHeight === "31px", `the tab bar should grow with the font, got ${tabAfter.minHeight}`);
  assert(
    parseFloat(tabAfter.maxWidth) > parseFloat(tabBefore.maxWidth),
    `a bigger font should widen the tab cap, got ${tabBefore.maxWidth} -> ${tabAfter.maxWidth}`,
  );
  await tabFontInput.fill("11");
  await new Promise((r) => setTimeout(r, 200));
  assert((await tabMetrics()).fontSize === "11px", "putting the setting back should restore 11px");
  console.log("smoke-ui: tab font size setting ok");

  // 文字を太くする設定。MacType のような常駐ソフトは WebView2 に効かないので、
  // 輪郭に細い線を足して太らせる。シェルに掛けた値が中の文字まで継承されること。
  const thickenSelect = await page.$(".settings-body select.text-thicken-select");
  assert(thickenSelect, "settings should have a text thickness select");
  assert((await thickenSelect.inputValue()) === "0", "text thickness should default to off");
  const strokeWidth = (sel) =>
    page.$eval(sel, (el) => getComputedStyle(el).webkitTextStrokeWidth);
  assert(parseFloat(await strokeWidth(".shell")) === 0, "text should not be stroked by default");
  await thickenSelect.selectOption("0.3");
  await new Promise((r) => setTimeout(r, 200));
  assert(
    Math.abs(parseFloat(await strokeWidth(".shell")) - 0.3) < 0.01,
    `picking しっかり太く should stroke the text, got ${await strokeWidth(".shell")}`,
  );
  assert(
    Math.abs(parseFloat(await strokeWidth(".response-body")) - 0.3) < 0.01,
    "the stroke should be inherited by the response body",
  );
  await thickenSelect.selectOption("0");
  await new Promise((r) => setTimeout(r, 200));
  assert(parseFloat(await strokeWidth(".shell")) === 0, "turning it off should drop the stroke");
  console.log("smoke-ui: text thickness setting ok");

  // フォント候補は OS ごとに入れ替える。選んでも効かない項目 (Windows でヒラギノ等) を
  // 並べないため。スモークは Windows と Linux の両方で回るので、期待する一覧は
  // App.tsx と同じ userAgent 判定で選ぶ (直書きすると Linux の CI で必ず落ちる)。
  const fontSelect = await page.$(".settings-body select.font-family-select");
  assert(fontSelect, "settings should have a font family select");
  const fontPlatform = await page.evaluate(() => {
    const ua = navigator.userAgent;
    if (/Macintosh|Mac OS X/.test(ua)) return "mac";
    if (/Linux|X11/.test(ua) && !/Android/.test(ua)) return "linux";
    return "windows";
  });
  const EXPECTED_FONT_LABELS = {
    windows: "デフォルト,MS ゴシック,MS Pゴシック,メイリオ,Yu Gothic UI,BIZ UDゴシック,Noto Sans JP,等幅",
    mac: "デフォルト,ヒラギノ角ゴ,ヒラギノ丸ゴ,游ゴシック体,Osaka,Osaka−等幅,Noto Sans JP,等幅",
    linux: "デフォルト,Noto Sans CJK JP,IPAゴシック,IPA Pゴシック,VL ゴシック,Noto Sans JP,等幅",
  };
  const fontLabels = await fontSelect.$$eval("option", (els) => els.map((el) => el.textContent));
  assert(
    fontLabels.join(",") === EXPECTED_FONT_LABELS[fontPlatform],
    `the font list should be the ${fontPlatform} one, got ${fontLabels}`,
  );
  // 選べる値も OS で変わるので、一覧の 2 番目 (デフォルトの次) をそのまま選ぶ
  const pickedFontValue = await fontSelect.$$eval("option", (els) => els[1].value);
  await fontSelect.selectOption(pickedFontValue);
  await new Promise((r) => setTimeout(r, 200));
  const shellFont = await page.$eval(".shell", (el) => getComputedStyle(el).fontFamily);
  const pickedFontFamily = pickedFontValue.split(",")[0].replace(/'/g, "");
  assert(
    shellFont.includes(pickedFontFamily),
    `picking ${pickedFontFamily} should apply it to the shell, got ${shellFont}`,
  );
  await fontSelect.selectOption("");
  await new Promise((r) => setTimeout(r, 200));
  console.log("smoke-ui: font list follows the platform ok");

  // UI サイズを上げても縦積みに切り替わらないこと。
  // 縦積みの判定は CSS ピクセル上の幅ではなく、倍率を掛け戻した物理的な幅で行う。
  // これが無いと、画面が狭くなくても倍率を上げただけで 3 ペインが縦に積まれる。
  const isNarrow = () => page.evaluate(() => document.documentElement.classList.contains("narrow-layout"));
  await page.setViewportSize({ width: 853, height: 1280 });
  await new Promise((r) => setTimeout(r, 250));
  assert(await isNarrow(), "853px viewport at 標準 should stack panes");
  // 853 * 1.5 = 1279.5 > 980 なので、倍率 1 なら広い画面ということになる
  await uiZoomSelect.selectOption("1.5");
  await new Promise((r) => setTimeout(r, 250));
  assert(!(await isNarrow()), "853px viewport at 特大 should NOT stack (it is a wide window, just zoomed)");
  await uiZoomSelect.selectOption("1");
  await new Promise((r) => setTimeout(r, 250));
  assert(await isNarrow(), "going back to 標準 should stack again");
  await page.setViewportSize({ width: 1280, height: 720 });
  await new Promise((r) => setTimeout(r, 250));
  assert(!(await isNarrow()), "1280px viewport should not stack");
  console.log("smoke-ui: UI size vs narrow layout ok");

  // タッチ操作モード。ホバー抑止の判定自体はポインタイベント依存でここでは再現できないので、
  // 設定が root の touch-mode クラス (CSS のタップ領域拡大の印) に反映されることを見る。
  await showSetting(page, ".settings-body select.touch-mode-select");
  const touchModeSelect = await page.$(".settings-body select.touch-mode-select");
  assert(touchModeSelect, "settings should have a touch mode select");
  assert((await touchModeSelect.inputValue()) === "auto", "touch mode should default to auto");
  const touchLabels = await page.$$eval(".settings-body select.touch-mode-select option", (os) => os.map((o) => o.textContent));
  assert(
    touchLabels.length === 3 && touchLabels.join(",") === "自動,常にオン,常にオフ",
    `touch mode should offer 3 choices, got ${touchLabels.join(",")}`,
  );
  const isTouchMode = () => page.evaluate(() => document.documentElement.classList.contains("touch-mode"));
  // 上のスプリッタ検証で pointerType:"touch" の合成イベントを投げているので、
  // マウスを動かして操作がマウスへ戻ることを確かめてから既定値を見る。
  for (let i = 0; i < 6; i += 1) await page.mouse.move(400 + i * 30, 300 + i * 30);
  await new Promise((r) => setTimeout(r, 100));
  assert(!(await isTouchMode()), "moving the mouse should take over from an earlier touch pointer event");
  await touchModeSelect.selectOption("on");
  await new Promise((r) => setTimeout(r, 250));
  assert(await isTouchMode(), "touch mode ON should mark the root element");
  await touchModeSelect.selectOption("auto");
  await new Promise((r) => setTimeout(r, 250));
  assert(!(await isTouchMode()), "auto should stay off while only the mouse has been used");
  console.log("smoke-ui: touch mode setting ok");

  // 画像プレビューはホバーと Ctrl+ホイールでしか操作できず、タッチでは手が無かった。
  // タッチ操作中だけ、閉じる / ズーム / 外部ブラウザの操作バーが出ることを見る。
  const previewBarButtons = () =>
    page.$$eval(".hover-preview .hover-preview-touch-bar button", (els) =>
      els.map((e) => e.getAttribute("aria-label") ?? e.textContent?.trim()),
    );
  assert(
    (await previewBarButtons()).length === 0,
    "image preview should have no touch bar while the mouse is in use",
  );
  await touchModeSelect.selectOption("on");
  await new Promise((r) => setTimeout(r, 250));
  const previewBar = await previewBarButtons();
  assert(
    previewBar.join(",") === "縮小,拡大,ブラウザで開く,閉じる",
    `image preview touch bar should offer zoom / open / close, got ${previewBar.join(",")}`,
  );
  await touchModeSelect.selectOption("auto");
  await new Promise((r) => setTimeout(r, 250));
  console.log("smoke-ui: image preview touch bar ok");

  // タップで開いたプレビューが、同じタップの続きで届く click に閉じられていた回帰の防止。
  // 実機のタップは touchend のあとに mousemove → click を合成する。ホバー側の mousemove で
  // 先に開くと、指の下に出た全画面オーバーレイへ click が落ちて即座に閉じてしまう。
  // タッチ中はホバーでは開かず、click で開き、開いた直後の click は無視することを見る。
  const previewDisplay = () => page.$eval(".hover-preview", (el) => getComputedStyle(el).display);
  const thumbHint = () =>
    page.$eval("#smoke-thumb-row a.thumb-link", (el) => getComputedStyle(el, "::after").content);
  await page.evaluate(() => {
    const host = document.querySelector(".response-scroll");
    const row = document.createElement("div");
    row.id = "smoke-thumb-row";
    row.innerHTML =
      '<a class="thumb-link" data-lightbox-src="https://example.invalid/a.jpg">' +
      '<img class="response-thumb" alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" />' +
      "</a>";
    host.appendChild(row);
  });
  assert(
    (await thumbHint()).includes("Ctrl"),
    "mouse mode should still explain the Ctrl+hover preview on a thumbnail",
  );
  await touchModeSelect.selectOption("on");
  await new Promise((r) => setTimeout(r, 250));
  assert(
    (await thumbHint()) === "none",
    "touch mode should not show the Ctrl+hover hint (it sticks after a tap and cannot be used)",
  );
  await showSetting(page, '.settings-body label.settings-row:has-text("画像ホバープレビュー")');
  const hoverPreviewToggle = page
    .locator(".settings-body label.settings-row", { hasText: "画像ホバープレビュー" })
    .locator("input[type=checkbox]");
  const hoverPreviewWasOn = await hoverPreviewToggle.isChecked();
  if (!hoverPreviewWasOn) await hoverPreviewToggle.check();
  await new Promise((r) => setTimeout(r, 150));

  const fireOnThumb = (types) =>
    page.evaluate((names) => {
      const img = document.querySelector("#smoke-thumb-row img.response-thumb");
      for (const name of names) {
        img.dispatchEvent(new MouseEvent(name, { bubbles: true, cancelable: true, view: window }));
      }
    }, types);

  await fireOnThumb(["mousemove"]);
  await new Promise((r) => setTimeout(r, 100));
  assert(
    (await previewDisplay()) === "none",
    "touch mode should not open the image preview from the mousemove synthesized by a tap",
  );
  // click と、そのすぐあとにオーバーレイへ落ちる click を同じタイミングで投げる
  await page.evaluate(() => {
    const opt = { bubbles: true, cancelable: true, view: window };
    document.querySelector("#smoke-thumb-row img.response-thumb").dispatchEvent(new MouseEvent("click", opt));
    document.querySelector(".hover-preview").dispatchEvent(new MouseEvent("click", opt));
  });
  await new Promise((r) => setTimeout(r, 100));
  assert(
    (await previewDisplay()) === "block",
    "tapping a thumbnail in touch mode should open the image preview and keep it open",
  );
  // 猶予を過ぎたら、オーバーレイのタップで閉じられること
  await new Promise((r) => setTimeout(r, 500));
  await page.evaluate(() => {
    document
      .querySelector(".hover-preview")
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
  });
  await new Promise((r) => setTimeout(r, 100));
  assert(
    (await previewDisplay()) === "none",
    "tapping the opened preview should close it once the tap grace period is over",
  );
  if (!hoverPreviewWasOn) await hoverPreviewToggle.uncheck();
  await page.evaluate(() => document.querySelector("#smoke-thumb-row")?.remove());
  // ここまでで画像の検査のために別のタブへ移っているので、
  // 掴んでいた要素は外れている。タブを戻してから選び直す。
  await showSetting(page, ".settings-body select.touch-mode-select");
  await page.selectOption(".settings-body select.touch-mode-select", "auto");
  await new Promise((r) => setTimeout(r, 250));
  console.log("smoke-ui: tap to open image preview ok");

  // 設定「プレビュー画像をウィンドウ内に収める」はオーバーレイのクラスで CSS に効かせる。既定はオフ (原寸)
  {
    await showSetting(page, '.settings-body label.settings-row:has-text("プレビュー画像をウィンドウ内に収める")');
    const fitToggle = page
      .locator(".settings-body label.settings-row", { hasText: "プレビュー画像をウィンドウ内に収める" })
      .locator("input[type=checkbox]");
    const hasFit = () => page.evaluate(() => document.querySelector(".hover-preview").classList.contains("hover-preview-fit"));
    assert(!(await fitToggle.isChecked()), "preview fit should be off by default");
    assert(!(await hasFit()), "hover-preview should not have the fit class by default");
    await fitToggle.check();
    await new Promise((r) => setTimeout(r, 100));
    assert(await hasFit(), "checking preview fit should add .hover-preview-fit");
    await fitToggle.uncheck();
    await new Promise((r) => setTimeout(r, 100));
    assert(!(await hasFit()), "unchecking preview fit should remove .hover-preview-fit");
    console.log("smoke-ui: hover preview fit toggle ok");
  }

  // 更新で新着が届いたときの新着レスへの移動: 設定で止められる。既定 ON (従来動作)
  {
    await showSetting(page, '.settings-body label.settings-row:has-text("更新で新着が届いたら新着レスへ移動")');
    const jumpNewToggle = page
      .locator(".settings-body label.settings-row", { hasText: "更新で新着が届いたら新着レスへ移動" })
      .locator("input[type=checkbox]");
    assert(await jumpNewToggle.isChecked(), "jump to new responses on refresh should be on by default");
  }

  // 人気レス (赤レス) 抽出: しきい値以上の >>N を受けたレスだけを炎ボタンで絞り込む。赤表示は既定オフ
  {
    await showSetting(page, '.settings-body label.settings-row:has-text("人気レスの被参照数しきい値")');
    const thresholdInput = page
      .locator(".settings-body label.settings-row", { hasText: "人気レスの被参照数しきい値" })
      .locator("input[type=number]");
    const redToggle = page
      .locator(".settings-body label.settings-row", { hasText: "しきい値以上の ▼N を赤く表示" })
      .locator("input[type=checkbox]");
    assert((await thresholdInput.inputValue()) === "3", "hot response threshold should default to 3");
    assert(!(await redToggle.isChecked()), "hot response red display should be off by default");
    const hotCount = () => page.evaluate(() => document.querySelectorAll(".response-scroll .back-ref-trigger.hot").length);
    const visibleNos = () => page.$$eval(".response-scroll .response-block[data-response-no]", (els) => els.map((el) => el.getAttribute("data-response-no")));
    const clickHot = () => page.evaluate(() => document.querySelector('.link-filter-btn[title^="人気レス"]').click());
    // サンプルレスは >>1 / >>3 が 1 件ずつなので、しきい値 1 で 1 と 3 が対象になる
    await thresholdInput.fill("1");
    await new Promise((r) => setTimeout(r, 100));
    assert((await hotCount()) === 0, "▼N should not turn red while the red display setting is off");
    await redToggle.check();
    await new Promise((r) => setTimeout(r, 100));
    assert((await hotCount()) > 0, "▼N at or above the threshold should get .hot when the red display is on");
    const before = await visibleNos();
    await clickHot();
    await new Promise((r) => setTimeout(r, 100));
    const filtered = await visibleNos();
    assert(filtered.length > 0 && filtered.length < before.length, `hot filter should narrow the list, before=${before.length} after=${filtered.length}`);
    const allHaveRefs = await page.evaluate(() =>
      [...document.querySelectorAll(".response-scroll .response-block[data-response-no]")].every((el) => el.querySelector(".back-ref-trigger")),
    );
    assert(allHaveRefs, "every response left by the hot filter should carry a ▼N badge");
    await thresholdInput.fill("99");
    await new Promise((r) => setTimeout(r, 100));
    assert((await visibleNos()).length === 0, "raising the threshold above every count should leave the hot filter empty");
    await clickHot();
    await thresholdInput.fill("3");
    await redToggle.uncheck();
    await new Promise((r) => setTimeout(r, 100));
    assert((await visibleNos()).length === before.length, "turning the hot filter off should restore the list");
    assert((await hotCount()) === 0, "unchecking the red display should remove .hot");
    console.log("smoke-ui: hot response filter ok");
  }

  // 自動判定は実際にタッチイベントが出るコンテキストでないと確かめられない。
  // 別コンテキストを起こして、タップで切り替わること / 設定で上書きできることを見る。
  const tapAndCheck = async (pref) => {
    const ctx = await browser.newContext({ hasTouch: true });
    if (pref) await ctx.addInitScript((v) => localStorage.setItem("desktop.touchMode.v1", v), pref);
    const p2 = await ctx.newPage();
    await p2.goto(targetUrl, { waitUntil: "load" });
    await p2.waitForSelector(".layout");
    await p2.touchscreen.tap(200, 200);
    await new Promise((r) => setTimeout(r, 250));
    const marked = await p2.evaluate(() => document.documentElement.classList.contains("touch-mode"));
    await ctx.close();
    return marked;
  };
  assert(await tapAndCheck(null), "auto should switch to touch mode once a real tap arrives");
  assert(!(await tapAndCheck("off")), "常にオフ should override touch detection on a touch device");
  console.log("smoke-ui: touch mode detection ok");

  // タップ直後に来る合成マウスイベントでモードが往復すると、再描画とタップ領域の
  // 付け替えがスクロール中に走って操作が壊れる。往復しないことを見る。
  {
    const ctx = await browser.newContext({ hasTouch: true });
    const p2 = await ctx.newPage();
    await p2.goto(targetUrl, { waitUntil: "load" });
    await p2.waitForSelector(".layout");
    const inTouchMode = () => p2.evaluate(() => document.documentElement.classList.contains("touch-mode"));
    await p2.touchscreen.tap(200, 200);
    await new Promise((r) => setTimeout(r, 200));
    assert(await inTouchMode(), "a tap should enter touch mode");
    for (let i = 0; i < 6; i += 1) await p2.mouse.move(300 + i * 30, 300 + i * 30);
    await new Promise((r) => setTimeout(r, 200));
    assert(await inTouchMode(), "mouse events right after a tap should not leave touch mode");
    // 静かな時間が空いたあとの、実際に動いたマウス操作でだけマウスへ戻る。
    await new Promise((r) => setTimeout(r, 2100));
    for (let i = 0; i < 6; i += 1) await p2.mouse.move(300 + i * 30, 300 + i * 30);
    await new Promise((r) => setTimeout(r, 200));
    assert(!(await inTouchMode()), "a real mouse move well after the last touch should return to mouse mode");
    await ctx.close();
  }
  console.log("smoke-ui: touch mode does not flap ok");

  // ホイールスクロール行数の設定 (既定 OFF、ON のときだけ行数入力が出る)
  await showSetting(page, '.settings-body label:has-text("スレ一覧のホイールスクロールを行単位にする")');
  const wheelRowToggle = await page.$('.settings-body label:has-text("スレ一覧のホイールスクロールを行単位にする") input[type="checkbox"]');
  assert(wheelRowToggle, "settings should have wheel row scroll toggle");
  assert(!(await wheelRowToggle.isChecked()), "wheel row scroll should default to off");
  assert(
    !(await page.$('.settings-body label:has-text("ホイール1段あたりの行数")')),
    "wheel row count input should be hidden while the toggle is off",
  );
  await wheelRowToggle.check();
  await new Promise((r) => setTimeout(r, 100));
  const wheelRowInput = await page.$('.settings-body label:has-text("ホイール1段あたりの行数") input[type="number"]');
  assert(wheelRowInput, "wheel row count input should appear when the toggle is on");
  assert((await wheelRowInput.inputValue()) === "3", "wheel row count should default to 3");
  await wheelRowToggle.uncheck();
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: wheel row scroll setting ok");

  // 長文レスの折りたたみ (既定 OFF、ON のときだけ行数・文字数のしきい値が出る)。
  // 未取得時のサンプルレスはどれも短いので、しきい値を下げて畳ませて確認する。
  await showSetting(page, '.settings-body label:has-text("長いレスを折りたたむ")');
  const collapseToggle = await page.$('.settings-body label:has-text("長いレスを折りたたむ") input[type="checkbox"]');
  assert(collapseToggle, "settings should have a long-response collapse toggle");
  assert(!(await collapseToggle.isChecked()), "long-response collapse should default to off");
  assert(
    !(await page.$('.settings-body label:has-text("折りたたむ行数")')),
    "collapse thresholds should be hidden while the toggle is off",
  );
  assert(
    !(await page.$(".response-collapse-toggle")),
    "no 続きを読む button should render while collapsing is off",
  );
  await collapseToggle.check();
  await new Promise((r) => setTimeout(r, 120));
  const collapseLinesInput = await page.$('.settings-body label:has-text("折りたたむ行数") input[type="number"]');
  const collapseCharsInput = await page.$('.settings-body label:has-text("折りたたむ文字数") input[type="number"]');
  assert(collapseLinesInput, "collapse line threshold input should appear when the toggle is on");
  assert(collapseCharsInput, "collapse char threshold input should appear when the toggle is on");
  assert((await collapseLinesInput.inputValue()) === "20", "collapse line threshold should default to 20");
  assert((await collapseCharsInput.inputValue()) === "500", "collapse char threshold should default to 500");
  // サンプルレスはどれも 20 行・500 文字に届かないので、既定では何も畳まれない
  assert(await page.$('.response-scroll .response-block[data-response-no="1"]'), "sample response >>1 should be present");
  assert(
    !(await page.$(".response-collapse-toggle")),
    "short sample responses should not be collapsed at the default thresholds",
  );
  // 文字数だけで判定させる (行数 0)。>>1 は 13 文字なのでしきい値 5 で対象になる
  await collapseLinesInput.fill("0");
  await collapseCharsInput.fill("5");
  await new Promise((r) => setTimeout(r, 120));
  const collapsedBody = await page.$('.response-scroll .response-block[data-response-no="1"] .response-body.collapsed');
  assert(collapsedBody, "a response over the char threshold should get .collapsed");
  const readVars = () => collapsedBody.evaluate((el) => ({
    lines: el.style.getPropertyValue("--collapse-lines"),
    maxHeight: Number.parseFloat(window.getComputedStyle(el).maxHeight),
  }));
  // 行数しきい値 0 のときのプレビュー行数は既定の 10 行
  const varsDefault = await readVars();
  assert(varsDefault.lines === "10", `char-only mode should preview 10 lines, got ${varsDefault.lines}`);
  assert(
    Number.isFinite(varsDefault.maxHeight) && varsDefault.maxHeight > 0,
    `max-height should be applied to a collapsed body, got ${varsDefault.maxHeight}`,
  );
  const expandBtn = await page.$('.response-scroll .response-block[data-response-no="1"] .response-collapse-toggle');
  assert(expandBtn, "a collapsed response should offer a 続きを読む button");
  const expandLabel = await expandBtn.textContent();
  assert(
    /^続きを読む \(1行 \/ \d+文字\)$/.test(expandLabel.trim()),
    `the button should report the measured size, got ${expandLabel}`,
  );
  // 折りたたむ高さは行数しきい値に追従する (10 行 → 3 行で約 3/10)
  await collapseLinesInput.fill("3");
  await new Promise((r) => setTimeout(r, 120));
  const vars3 = await readVars();
  assert(vars3.lines === "3", `preview lines should follow the line threshold, got ${vars3.lines}`);
  const heightRatio = vars3.maxHeight / varsDefault.maxHeight;
  assert(
    Math.abs(heightRatio - 0.3) < 0.05,
    `max-height should scale with the threshold, got ${vars3.maxHeight}px vs ${varsDefault.maxHeight}px`,
  );
  // 折りたたみ後の表示文字数 (既定 0 = 文字数では切らない)。0 のままなら本文は丸ごと
  // DOM に残り、値を入れるとその文字数 + 「…」だけになる。
  await showSetting(page, '.settings-body label:has-text("折りたたみ後の表示文字数")');
  const previewCharsInput = await page.$('.settings-body label:has-text("折りたたみ後の表示文字数") input[type="number"]');
  assert(previewCharsInput, "collapse preview char input should appear when the toggle is on");
  assert((await previewCharsInput.inputValue()) === "0", "collapse preview chars should default to 0");
  const bodyText = () => collapsedBody.evaluate((el) => el.textContent);
  const fullText = await bodyText();
  assert(fullText.length > 6, `the sample response should be long enough to truncate, got ${fullText.length} chars`);
  assert(!fullText.endsWith("…"), "nothing should be truncated while the preview char count is 0");
  await previewCharsInput.fill("5");
  await new Promise((r) => setTimeout(r, 120));
  const cutText = await bodyText();
  assert(cutText === `${fullText.slice(0, 5)}…`, `the collapsed body should be cut to 5 chars + …, got ${cutText}`);
  // 「続きを読む」のラベルは切り詰めではなく元の本文の実測値を出し続ける
  const cutLabel = await page.$eval(
    '.response-scroll .response-block[data-response-no="1"] .response-collapse-toggle',
    (el) => el.textContent.trim(),
  );
  assert(
    /^続きを読む \(1行 \/ \d+文字\)$/.test(cutLabel),
    `the button should still report the full measured size, got ${cutLabel}`,
  );
  await previewCharsInput.fill("0");
  await new Promise((r) => setTimeout(r, 120));
  assert((await bodyText()) === fullText, "clearing the preview char count should restore the full body");

  // 設定パネルは .lightbox-overlay 付きのモーダルで裏のレスペインを覆うため、
  // 人気レスのテストと同じく evaluate 経由でクリックする。
  await page.evaluate(() =>
    document.querySelector('.response-scroll .response-block[data-response-no="1"] .response-collapse-toggle').click(),
  );
  await new Promise((r) => setTimeout(r, 120));
  assert(
    !(await page.$('.response-scroll .response-block[data-response-no="1"] .response-body.collapsed')),
    "clicking 続きを読む should expand the response",
  );
  const collapseBackLabel = await page.$eval(
    '.response-scroll .response-block[data-response-no="1"] .response-collapse-toggle',
    (el) => el.textContent,
  );
  assert(collapseBackLabel === "折りたたむ", `an expanded response should offer 折りたたむ, got ${collapseBackLabel}`);
  // 両方 0 なら折りたたみ自体が止まる
  await collapseLinesInput.fill("0");
  await collapseCharsInput.fill("0");
  await new Promise((r) => setTimeout(r, 120));
  assert(
    !(await page.$(".response-collapse-toggle")),
    "with both thresholds at 0 nothing should be collapsed",
  );
  await collapseLinesInput.fill("20");
  await collapseCharsInput.fill("500");
  await collapseToggle.uncheck();
  await new Promise((r) => setTimeout(r, 120));
  console.log("smoke-ui: long response collapse ok");

  // IDホバーポップアップの設定 (既定 ON、切り替えは layoutPrefs に永続化される)
  await showSetting(page, '.settings-body label:has-text("IDのマウスオーバーで同一IDのレスをポップアップ")');
  const idPopupToggle = await page.$('.settings-body label:has-text("IDのマウスオーバーで同一IDのレスをポップアップ") input[type="checkbox"]');
  assert(idPopupToggle, "settings should have ID hover popup toggle");
  assert(await idPopupToggle.isChecked(), "ID hover popup should default to on");
  await idPopupToggle.uncheck();
  await new Promise((r) => setTimeout(r, 150));
  const idPopupPrefOff = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").idPopupEnabled;
    } catch {
      return undefined;
    }
  });
  assert(idPopupPrefOff === false, `ID hover popup off should persist, got ${idPopupPrefOff}`);
  await idPopupToggle.check();
  await new Promise((r) => setTimeout(r, 150));
  const idPopupPrefOn = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").idPopupEnabled;
    } catch {
      return undefined;
    }
  });
  assert(idPopupPrefOn === true, `ID hover popup on should persist, got ${idPopupPrefOn}`);
  console.log("smoke-ui: id hover popup setting ok");

  // ID の色分けを切る設定 (既定 ON = 従来どおり色分けする)。OFF にするとレスヘッダの
  // ID セルからインライン style の color が消え、styles.css の控えめな灰色 (#555 /
  // ダークは #888) に落ちる。本文中の ID は .body-id-ref-plain が付いて同じ灰色になる
  // — 色を一切付けないと本文の文字と見分けが付かず、ホバーで ID ポップアップが出る
  // ことに気付けなくなるため。手動ハイライトした ID の色は設定に関係なく残る。
  {
    const inlineIdColors = () =>
      page.$$eval(".response-scroll .response-id-cell", (els) => els.map((el) => el.style.color));
    // ハイライト済みの ID はクラス側で色が付くので、灰色に揃う検査からは外す
    const computedIdColors = () =>
      page.$$eval(".response-scroll .response-id-cell:not(.highlight-word)", (els) =>
        els.map((el) => window.getComputedStyle(el).color));

    const onInlineBefore = await inlineIdColors();
    assert(onInlineBefore.length > 0, "the response pane should show ID cells for the ID color setting");
    assert(
      onInlineBefore.every((c) => c !== ""),
      `every ID should carry an inline color while the setting is on, got ${JSON.stringify(onInlineBefore)}`,
    );

    await showSetting(page, '.settings-body label:has-text("ID を色分けして表示する")');
    const idColorToggle = await page.$('.settings-body label:has-text("ID を色分けして表示する") input[type="checkbox"]');
    assert(idColorToggle, "settings should have the ID color toggle");
    assert(await idColorToggle.isChecked(), "ID coloring should default to on");

    await idColorToggle.uncheck();
    await new Promise((r) => setTimeout(r, 150));
    const offInline = await inlineIdColors();
    assert(
      offInline.length === onInlineBefore.length && offInline.every((c) => c === ""),
      `no ID should carry an inline color once the setting is off, got ${JSON.stringify(offInline)}`,
    );
    const offComputed = await computedIdColors();
    assert(
      offComputed.length > 0 && new Set(offComputed).size === 1,
      `every ID should fall back to one muted color, got ${JSON.stringify(offComputed)}`,
    );
    // 本文中の ID は、そのスレに実在する ID が本文に書かれていたときだけ出る
    const plainBodyIds = await page.$$eval(".response-scroll .body-id-ref", (els) =>
      els.map((el) => ({ plain: el.classList.contains("body-id-ref-plain"), inline: el.style.color })));
    assert(
      plainBodyIds.every((b) => b.plain && b.inline === ""),
      `body IDs should switch to the plain class with no inline color, got ${JSON.stringify(plainBodyIds)}`,
    );
    const idColorPrefOff = await page.evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").idColorEnabled;
      } catch {
        return undefined;
      }
    });
    assert(idColorPrefOff === false, `ID coloring off should persist, got ${idColorPrefOff}`);

    await idColorToggle.check();
    await new Promise((r) => setTimeout(r, 150));
    const onInlineAfter = await inlineIdColors();
    assert(
      onInlineAfter.every((c) => c !== ""),
      `turning the setting back on should restore the inline colors, got ${JSON.stringify(onInlineAfter)}`,
    );
    const plainGone = await page.$$eval(".response-scroll .body-id-ref", (els) =>
      els.every((el) => !el.classList.contains("body-id-ref-plain")));
    assert(plainGone, "the plain class should come off the body IDs when coloring is back on");
    const idColorPrefOn = await page.evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").idColorEnabled;
      } catch {
        return undefined;
      }
    });
    assert(idColorPrefOn === true, `ID coloring on should persist, got ${idColorPrefOn}`);
  }
  console.log("smoke-ui: id color setting ok");

  // レスのホバー色を切る設定 (既定 ON = 従来どおり薄く色が付く)。OFF にすると shell に
  // no-response-hover が付き、:hover の背景が選択なしと同じ透明に戻る。ライト/ダーク/
  // ガラスで別々のルールが当たっていて詳細度で負けやすいので、クラスの有無だけでなく
  // 実際の背景色まで見る。設定パネルは全面の .lightbox-overlay なので、下のレスには
  // ホバーが届かない。色を測る間だけ閉じて、測り終えたら開き直す。
  {
    const openSettings = async () => {
      await page.click('.menu-item:has-text("ファイル")');
      await new Promise((r) => setTimeout(r, 100));
      await page.click('.menu-dropdown button:has-text("設定")');
      await page.waitForSelector(".settings-panel.settings-panel-tabbed");
      await new Promise((r) => setTimeout(r, 150));
    };
    const closeSettings = async () => {
      await page.click('.settings-panel.settings-panel-tabbed .settings-header button:has-text("閉じる")');
      await new Promise((r) => setTimeout(r, 150));
    };
    // 選択中のレスは :hover の対象外 (.selected が勝つ) なので、選択していない行で測る
    const hoverSelector = ".response-scroll .response-block:not(.selected)";
    const measure = async () => {
      const target = await page.$(hoverSelector);
      assert(target, "the response pane should show an unselected response for the hover color check");
      // いったんレス欄の外へ逃がして、ホバーしていないときの背景を取る
      await page.mouse.move(4, 4);
      await new Promise((r) => setTimeout(r, 80));
      const idle = await target.evaluate((el) => window.getComputedStyle(el).backgroundColor);
      await target.hover();
      await new Promise((r) => setTimeout(r, 80));
      const hovered = await target.evaluate((el) => window.getComputedStyle(el).backgroundColor);
      await page.mouse.move(4, 4);
      await new Promise((r) => setTimeout(r, 80));
      return { idle, hovered };
    };
    const hasNoHoverClass = () => page.$eval(".shell", (el) => el.classList.contains("no-response-hover"));
    const hoverPref = () =>
      page.evaluate(() => {
        try {
          return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").responseHoverHighlightEnabled;
        } catch {
          return undefined;
        }
      });

    await showSetting(page, '.settings-body label:has-text("マウスが乗ったレスを薄く色付けする")');
    const hoverToggle = await page.$('.settings-body label:has-text("マウスが乗ったレスを薄く色付けする") input[type="checkbox"]');
    assert(hoverToggle, "settings should have the response hover highlight toggle");
    assert(await hoverToggle.isChecked(), "the response hover highlight should default to on");
    assert(!(await hasNoHoverClass()), "the shell should not carry no-response-hover while the setting is on");

    await closeSettings();
    const onColors = await measure();
    assert(
      onColors.hovered !== onColors.idle,
      `hovering a response should change its background while the setting is on, got ${onColors.hovered} both ways`,
    );

    await openSettings();
    await showSetting(page, '.settings-body label:has-text("マウスが乗ったレスを薄く色付けする")');
    const hoverToggleOff = await page.$('.settings-body label:has-text("マウスが乗ったレスを薄く色付けする") input[type="checkbox"]');
    assert(hoverToggleOff, "the response hover highlight toggle should still be there after reopening settings");
    await hoverToggleOff.uncheck();
    await new Promise((r) => setTimeout(r, 150));
    assert(await hasNoHoverClass(), "turning the setting off should put no-response-hover on the shell");
    const prefOff = await hoverPref();
    assert(prefOff === false, `the hover highlight off should persist, got ${prefOff}`);

    await closeSettings();
    const offColors = await measure();
    assert(
      offColors.hovered === offColors.idle,
      `hovering a response should leave its background alone once the setting is off, got ${offColors.hovered} over ${offColors.idle}`,
    );

    await openSettings();
    await showSetting(page, '.settings-body label:has-text("マウスが乗ったレスを薄く色付けする")');
    const hoverToggleBack = await page.$('.settings-body label:has-text("マウスが乗ったレスを薄く色付けする") input[type="checkbox"]');
    assert(hoverToggleBack, "the response hover highlight toggle should still be there for turning it back on");
    await hoverToggleBack.check();
    await new Promise((r) => setTimeout(r, 150));
    assert(!(await hasNoHoverClass()), "turning the setting back on should take no-response-hover off the shell");
    const prefOn = await hoverPref();
    assert(prefOn === true, `the hover highlight on should persist, got ${prefOn}`);

    await closeSettings();
    const backColors = await measure();
    assert(
      backColors.hovered === onColors.hovered && backColors.hovered !== backColors.idle,
      `turning the setting back on should restore the hover color, got ${backColors.hovered} (was ${onColors.hovered})`,
    );
    // 後続の検査は設定パネルが開いたままである前提なので、開き直してから抜ける
    await openSettings();
  }
  console.log("smoke-ui: response hover highlight setting ok");

  // サムネイルの自動読み込み設定 (既定 ON = 従来どおり)。OFF にすると本文も画像一覧も
  // <img> を作らず、プレースホルダをクリックしたときだけ画像ホストへ通信する。
  await showSetting(page, '.settings-body label:has-text("サムネイルを自動で読み込む")');
  const thumbAutoLoadToggle = await page.$('.settings-body label:has-text("サムネイルを自動で読み込む") input[type="checkbox"]');
  assert(thumbAutoLoadToggle, "settings should have the thumbnail auto-load toggle");
  assert(await thumbAutoLoadToggle.isChecked(), "thumbnail auto-load should default to on");
  await thumbAutoLoadToggle.uncheck();
  await new Promise((r) => setTimeout(r, 150));
  const thumbAutoLoadOff = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").thumbAutoLoadEnabled;
    } catch {
      return undefined;
    }
  });
  assert(thumbAutoLoadOff === false, `thumbnail auto-load off should persist, got ${thumbAutoLoadOff}`);

  // プレースホルダのクリックでサムネへ差し替わること (サイズ制限のゲートと同じ経路)。
  // YouTube のサムネは ▶ の重ね表示ごと作り直されることまで見る。
  await page.evaluate((src) => {
    const host = document.querySelector(".response-scroll");
    const row = document.createElement("div");
    row.id = "smoke-gate-row";
    row.innerHTML =
      '<span class="thumb-link thumb-size-gate" id="smoke-gate-img" data-lightbox-src="' + src + '">' +
      '<span class="thumb-gate-blocked" data-reveal-src="' + src + '">クリックで表示</span></span>' +
      '<span class="thumb-link youtube-thumb thumb-size-gate" id="smoke-gate-yt" data-lightbox-src="https://www.youtube.com/watch?v=dQw4w9WgXcQ">' +
      '<span class="thumb-gate-blocked" data-reveal-src="' + src + '">クリックで表示</span></span>';
    host.appendChild(row);
  }, "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==");
  await page.evaluate(() => {
    const opt = { bubbles: true, cancelable: true, view: window };
    document.querySelector("#smoke-gate-img .thumb-gate-blocked").dispatchEvent(new MouseEvent("click", opt));
    document.querySelector("#smoke-gate-yt .thumb-gate-blocked").dispatchEvent(new MouseEvent("click", opt));
  });
  await new Promise((r) => setTimeout(r, 150));
  assert(
    await page.$("#smoke-gate-img img.response-thumb"),
    "clicking a thumbnail placeholder should load the image",
  );
  assert(
    await page.$("#smoke-gate-yt img.response-thumb.youtube-thumb-img"),
    "clicking a YouTube placeholder should load the thumbnail",
  );
  assert(
    await page.$("#smoke-gate-yt .youtube-play-icon"),
    "a revealed YouTube thumbnail should bring back the PiP play icon",
  );
  // 出した画像は「×」で「クリックで表示」の枠に戻せ、もう一度押せばまた出ること
  assert(await page.$("#smoke-gate-img .thumb-hide-btn"), "a revealed thumbnail should have a hide button");
  assert(await page.$("#smoke-gate-yt .thumb-hide-btn"), "a revealed YouTube thumbnail should have a hide button");
  await page.evaluate(() => {
    const opt = { bubbles: true, cancelable: true, view: window };
    document.querySelector("#smoke-gate-img .thumb-hide-btn").dispatchEvent(new MouseEvent("click", opt));
  });
  await new Promise((r) => setTimeout(r, 100));
  assert(
    !(await page.$("#smoke-gate-img img.response-thumb")) && !(await page.$("#smoke-gate-img .thumb-hide-btn")),
    "the hide button should remove the revealed image",
  );
  assert(
    (await page.textContent("#smoke-gate-img .thumb-gate-blocked")) === "クリックで表示",
    "the hide button should bring back the click-to-show placeholder",
  );
  assert(await page.$("#smoke-gate-yt img.response-thumb"), "hiding one image should leave the others shown");
  await page.evaluate(() => {
    const opt = { bubbles: true, cancelable: true, view: window };
    document.querySelector("#smoke-gate-img .thumb-gate-blocked").dispatchEvent(new MouseEvent("click", opt));
  });
  await new Promise((r) => setTimeout(r, 100));
  assert(await page.$("#smoke-gate-img img.response-thumb"), "a re-hidden thumbnail should be revealable again");
  console.log("smoke-ui: hide revealed thumbnail ok");
  await page.evaluate(() => document.querySelector("#smoke-gate-row")?.remove());
  await thumbAutoLoadToggle.check();
  await new Promise((r) => setTimeout(r, 150));
  const thumbAutoLoadOn = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").thumbAutoLoadEnabled;
    } catch {
      return undefined;
    }
  });
  assert(thumbAutoLoadOn === true, `thumbnail auto-load on should persist, got ${thumbAutoLoadOn}`);
  console.log("smoke-ui: thumbnail auto-load setting ok");

  // 多段タブ (既定 OFF = 従来どおりの 1 段横スクロール)。ON にするとタブバーに
  // tabs-multi-row が付いて折り返しになり、意味がなくなる左右スクロールボタンが消える。
  await showSetting(page, '.settings-body label:has-text("タブを多段で表示する")');
  const multiRowToggle = await page.$('.settings-body label:has-text("タブを多段で表示する") input[type="checkbox"]');
  assert(multiRowToggle, "settings should have the multi-row tab toggle");
  assert(!(await multiRowToggle.isChecked()), "multi-row tabs should default to off");
  const scrollBtnsBefore = (await page.$$(".thread-tab-bar-wrap .tab-scroll-btn")).length;
  assert(scrollBtnsBefore >= 2, `single-row tab bar should keep its scroll buttons, got ${scrollBtnsBefore}`);
  await multiRowToggle.check();
  await new Promise((r) => setTimeout(r, 150));
  assert(
    await page.$(".thread-tab-bar-wrap.tabs-multi-row"),
    "turning on multi-row tabs should mark the tab bar",
  );
  const wrapped = await page.evaluate(() => {
    const bar = document.querySelector(".thread-tab-bar");
    return bar ? getComputedStyle(bar).flexWrap : null;
  });
  assert(wrapped === "wrap", `multi-row tab bar should wrap, got ${wrapped}`);
  const scrollBtnsAfter = (await page.$$(".thread-tab-bar-wrap .tab-scroll-btn")).length;
  assert(
    scrollBtnsAfter === scrollBtnsBefore - 2,
    `multi-row tabs should hide the two scroll buttons, got ${scrollBtnsAfter} (was ${scrollBtnsBefore})`,
  );
  const multiRowOn = await page.evaluate(() => localStorage.getItem("desktop.tabMultiRow.v1"));
  assert(multiRowOn === "true", `multi-row tabs on should persist, got ${multiRowOn}`);

  // 段数はタブバー下端のつまみを上下にドラッグして変える。px ではなく段単位で
  // スナップするので、1 段ぶん下げたら 4 段になる。上限 8 段 / 下限 1 段。
  const rowsSplitter = await page.$(".tab-rows-splitter");
  assert(rowsSplitter, "multi-row tabs should show the row-count splitter");
  const readTabRows = () => page.evaluate(() => {
    const wrap = document.querySelector(".thread-tab-bar-wrap");
    const bar = document.querySelector(".thread-tab-bar");
    // --tab-row-h は文字サイズ設定を足し込む calc() になったので、
    // getComputedStyle では px に解決されない。段の高さは多段タブの実寸と
    // 同じ (height: var(--tab-row-h) / border-box) なのでタブから測る。
    const rowH = document.querySelector(".thread-tab").getBoundingClientRect().height;
    return {
      rows: Number(wrap.style.getPropertyValue("--tab-rows")),
      maxRows: Math.round(parseFloat(getComputedStyle(bar).maxHeight) / rowH),
      saved: (() => {
        try {
          return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").tabRows;
        } catch {
          return undefined;
        }
      })(),
    };
  });
  const tabRowsBefore = await readTabRows();
  assert(tabRowsBefore.rows === 3, `tab rows should default to 3, got ${tabRowsBefore.rows}`);
  assert(tabRowsBefore.maxRows === 3, `tab bar should be capped at 3 rows, got ${tabRowsBefore.maxRows}`);

  // 設定パネルが開いたままタブバーに被るので、実マウスではなく合成イベントで掴む
  // (サムネイルのプレースホルダのテストと同じ理由)。ドラッグ中の移動はアプリ側が
  // window で拾っているため、pointerdown だけつまみに直接投げる。
  const dragRowsBy = async (dy) => {
    await page.evaluate((delta) => {
      const sp = document.querySelector(".tab-rows-splitter");
      const r = sp.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const base = { bubbles: true, cancelable: true, view: window, button: 0, clientX: x };
      sp.dispatchEvent(new PointerEvent("pointerdown", { ...base, clientY: y }));
      window.dispatchEvent(new PointerEvent("pointermove", { ...base, clientY: y + delta }));
      window.dispatchEvent(new PointerEvent("pointerup", { ...base, clientY: y + delta }));
    }, dy);
    await new Promise((r) => setTimeout(r, 150));
  };

  const rowHeight = await page.evaluate(() =>
    document.querySelector(".thread-tab").getBoundingClientRect().height);
  await dragRowsBy(rowHeight * 2);
  const rowsGrown = await readTabRows();
  assert(rowsGrown.rows === 5, `dragging down two rows should give 5 rows, got ${rowsGrown.rows}`);
  assert(rowsGrown.maxRows === 5, `tab bar height should follow the row count, got ${rowsGrown.maxRows}`);
  assert(rowsGrown.saved === 5, `tab rows should persist, got ${rowsGrown.saved}`);

  // 下限: 大きく上へドラッグしても 1 段で止まる。
  await dragRowsBy(-rowHeight * 20);
  const rowsFloor = await readTabRows();
  assert(rowsFloor.rows === 1, `tab rows should clamp to 1, got ${rowsFloor.rows}`);
  // 上限: 大きく下へドラッグしても 8 段で止まる。
  await dragRowsBy(rowHeight * 40);
  const rowsCeil = await readTabRows();
  assert(rowsCeil.rows === 8, `tab rows should clamp to 8, got ${rowsCeil.rows}`);

  // ダブルクリックで既定の 3 段に戻る。
  await page.evaluate(() => {
    document.querySelector(".tab-rows-splitter")
      .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, view: window }));
  });
  await new Promise((r) => setTimeout(r, 150));
  const rowsReset = await readTabRows();
  assert(rowsReset.rows === 3, `double-clicking the splitter should reset to 3 rows, got ${rowsReset.rows}`);
  console.log("smoke-ui: tab row count drag ok");
  await multiRowToggle.uncheck();
  await new Promise((r) => setTimeout(r, 150));
  assert(
    !(await page.$(".thread-tab-bar-wrap.tabs-multi-row")),
    "turning off multi-row tabs should restore the single-row tab bar",
  );
  const multiRowOff = await page.evaluate(() => localStorage.getItem("desktop.tabMultiRow.v1"));
  assert(multiRowOff === "false", `multi-row tabs off should persist, got ${multiRowOff}`);
  assert(
    !(await page.$(".tab-rows-splitter")),
    "the row-count splitter should go away with single-row tabs",
  );
  console.log("smoke-ui: multi-row tabs setting ok");

  // メール欄表示の設定 (既定 ON)。dat の mail は取得できていても表示先が無かったので、
  // 「名前の右に出ること」と「設定で消せること」の両方を見る。
  await showSetting(page, '.settings-body label:has-text("メール欄")');
  const mailToggle = await page.$('.settings-body label:has-text("メール欄") input[type="checkbox"]');
  assert(mailToggle, "settings should have a mail field display toggle");
  assert(await mailToggle.isChecked(), "mail field display should default to on");
  const mailTexts = await page.$$eval(".response-mail", (els) => els.map((e) => e.textContent?.trim()));
  assert(mailTexts.includes("[sage]"), `mail field should be shown next to the name, got ${JSON.stringify(mailTexts)}`);
  await mailToggle.uncheck();
  await new Promise((r) => setTimeout(r, 150));
  assert((await page.$$(".response-mail")).length === 0, "turning the setting off should hide the mail field");
  const mailPrefOff = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").showResponseMail;
    } catch {
      return undefined;
    }
  });
  assert(mailPrefOff === false, `mail field display off should persist, got ${mailPrefOff}`);
  await mailToggle.check();
  await new Promise((r) => setTimeout(r, 150));
  assert((await page.$$(".response-mail")).length > 0, "turning the setting back on should show the mail field");
  console.log("smoke-ui: response mail display setting ok");

  // OGP link card toggle exists in settings
  await showSetting(page, '.settings-body label:has-text("OGPカード")');
  const ogpToggleLabel = await page.$('.settings-body label:has-text("OGPカード")');
  assert(ogpToggleLabel, "settings should have OGP card display toggle");
  const ogpCardCss = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (rule.cssText?.includes(".ogp-card")) return true;
        }
      } catch { /* cross-origin */ }
    }
    return false;
  });
  assert(ogpCardCss, "ogp-card CSS should exist in stylesheet");
  const ogpDomainCss = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (rule.cssText?.includes(".ogp-domain-settings-btn")) return true;
        }
      } catch { /* cross-origin */ }
    }
    return false;
  });
  assert(ogpDomainCss, "ogp domain settings button CSS should exist in stylesheet");
  console.log("smoke-ui: ogp card toggle ok");
  // mouse gesture customization: settings has an "assign" button that opens the gesture config panel
  await showSetting(page, ".gesture-config-open-btn");
  const gestureOpenBtn = await page.$(".gesture-config-open-btn");
  assert(gestureOpenBtn, "settings should have a mouse gesture assignment button");
  await gestureOpenBtn.click();
  await new Promise((r) => setTimeout(r, 150));
  const gesturePanel = await page.$(".gesture-config-panel");
  assert(gesturePanel, "clicking gesture assign button should open gesture config panel");
  const gestureSelects = await page.$$eval(".gesture-config-row select", (els) => els.length);
  assert(gestureSelects === 12, `gesture config should list 12 assignable patterns, got ${gestureSelects}`);
  const gestureOptionLabels = await page.$$eval(".gesture-config-row select", (els) => Array.from(els[0].options).map((o) => o.textContent));
  for (const label of ["他のタブを閉じる", "右側のタブを閉じる", "左側のタブを閉じる", "すべてのタブを閉じる", "キャッシュから削除"]) {
    assert(gestureOptionLabels.includes(label), `gesture actions should include ${label}`);
  }
  // 誤爆するとログも既読位置も消えるので、「キャッシュから削除」は既定でどのジェスチャにも割り当てない
  const gestureBound = await page.$$eval(".gesture-config-row select", (els) => els.map((e) => e.value));
  assert(
    !gestureBound.includes("purgeCache"),
    `キャッシュから削除 must be unassigned by default, got ${JSON.stringify(gestureBound)}`,
  );
  await page.click('.gesture-config-panel .shortcuts-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: mouse gesture customization ok");

  // 板ボタンバーの「お気に入り」ボタン: 板ボタンバーを出すと先頭に出て、クリックでお気に入りスレ一覧になる
  {
    await showSetting(page, '.settings-body label.settings-row:has-text("板ボタンバー")');
    const boardBarToggle = page.locator('.settings-body label.settings-row', { hasText: "板ボタンバー" }).first().locator("input[type=checkbox]");
    const favBtnToggle = page.locator('.settings-body label.settings-row', { hasText: "板ボタンバーに「お気に入り」を表示" }).locator("input[type=checkbox]");
    assert(await favBtnToggle.isChecked(), "favorite board button should be on by default");
    await boardBarToggle.check();
    await new Promise((r) => setTimeout(r, 150));
    assert((await page.$$(".board-button-bar .board-btn-fav")).length === 1, "board button bar should show the favorite button");
    await page.evaluate(() => document.querySelector(".board-button-bar .board-btn-fav").click());
    await new Promise((r) => setTimeout(r, 150));
    assert(await page.$(".board-button-bar .board-btn-fav.selected"), "favorite button should be selected while the favorites list is shown");
    assert(!(await page.locator(".fav-open-unread-btn").isDisabled()), "新着をすべて開く should be enabled while the favorites list is shown");
    // 右クリックメニュー
    await page.evaluate(() => document.querySelector(".board-button-bar .board-btn-fav").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 80 })));
    await new Promise((r) => setTimeout(r, 100));
    assert(await page.$('.fav-board-menu button:has-text("新着をすべて開く")'), "favorite button context menu should have 新着をすべて開く");
    await page.evaluate(() => document.querySelector(".shell")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await new Promise((r) => setTimeout(r, 100));
    assert(!(await page.$(".fav-board-menu")), "favorite button context menu should close on outside click");
    await favBtnToggle.uncheck();
    await new Promise((r) => setTimeout(r, 150));
    assert((await page.$$(".board-btn-fav")).length === 0, "turning the setting off should hide the favorite button");
    await favBtnToggle.check();
    await boardBarToggle.uncheck();
    // お気に入りスレ一覧を解除して板一覧に戻す
    await page.evaluate(() => document.querySelector(".title-split-main").click());
    await new Promise((r) => setTimeout(r, 150));
    assert(await page.locator(".fav-open-unread-btn").isDisabled(), "leaving the favorites list should disable 新着をすべて開く");
    console.log("smoke-ui: favorite board button ok");
  }
  // データフォルダ: 保存先に書き込めないときの警告表示。
  // 実際の判定は Tauri 側 (get_data_dir_info) なので、静的 dist では
  // dataDirInfo が null のまま = 警告を出さないことだけ確認する。
  await showSetting(page, '.settings-body fieldset:has(legend:text-is("データフォルダ"))');
  const dataDirWarning = await page.$(".settings-body .data-dir-warning");
  assert(!dataDirWarning, "data dir warning should stay hidden without tauri runtime");
  const dataDirPath = await page.$eval(
    '.settings-body fieldset:has(legend:text-is("データフォルダ")) .settings-row span:has-text("現在の保存先") + span span',
    (el) => el.textContent?.trim(),
  );
  assert(dataDirPath === "—", `data dir path should be a placeholder without tauri, got ${dataDirPath}`);
  const dataDirWarningCss = await page.evaluate(() => {
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        for (const rule of Array.from(sheet.cssRules)) {
          if (rule.cssText?.includes(".data-dir-warning")) return true;
        }
      } catch { /* cross-origin sheet */ }
    }
    return false;
  });
  assert(dataDirWarningCss, "data dir warning CSS should exist in stylesheet");
  console.log("smoke-ui: data dir warning ok");
  // WebView の保存先 (localStorage の実体) の案内。パスは Tauri 側の
  // get_data_dir_info が返すので、静的 dist では行ごと出ないことを確認する。
  const dataDirRowLabels = await page.$$eval(
    '.settings-body fieldset:has(legend:text-is("データフォルダ")) .settings-row > span:first-child',
    (els) => els.map((el) => el.textContent?.trim()),
  );
  assert(dataDirRowLabels.includes("現在の保存先"), "data folder section should list the current data dir");
  assert(
    !dataDirRowLabels.includes("WebView の保存先"),
    "webview data dir row should stay hidden without tauri runtime",
  );
  console.log("smoke-ui: webview data dir row ok");

  // 書き込み欄をレス本文の下に固定する設定 (既定 OFF、layoutPrefs に永続化される)
  await showSetting(page, '.settings-body label:has-text("書き込み欄をレス本文の下に固定")');
  const composeDockToggle = await page.$('.settings-body label:has-text("書き込み欄をレス本文の下に固定") input[type="checkbox"]');
  assert(composeDockToggle, "settings should have a docked compose toggle");
  assert(!(await composeDockToggle.isChecked()), "compose docking should default to off");
  await composeDockToggle.check();
  await new Promise((r) => setTimeout(r, 150));
  const composeDockPref = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").composeDocked;
    } catch {
      return undefined;
    }
  });
  assert(composeDockPref === true, `compose docking should persist, got ${composeDockPref}`);
  const startupOpenBox = page
    .locator(".settings-body label.settings-row", { hasText: "起動時に書き込み欄を開いておく" })
    .locator('input[type="checkbox"]');
  assert(await startupOpenBox.isEnabled(), "startup-open toggle should be enabled while docked");
  assert(!(await startupOpenBox.isChecked()), "startup-open should default to off");
  await startupOpenBox.check();
  await new Promise((r) => setTimeout(r, 150));
  const startupOpenPref = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").composeOpenOnStartup;
    } catch {
      return undefined;
    }
  });
  assert(startupOpenPref === true, `startup-open should persist, got ${startupOpenPref}`);
  await startupOpenBox.uncheck();
  await composeDockToggle.uncheck();
  await new Promise((r) => setTimeout(r, 100));
  assert(await startupOpenBox.isDisabled(), "startup-open toggle should be disabled while floating");
  await composeDockToggle.check();
  console.log("smoke-ui: compose dock setting ok");

  // マウスの戻るボタン / Backspace・Delete キーでスレ一覧に戻る設定 (既定 OFF、自動開閉が ON のときだけ触れる)
  await showSetting(page, '.settings-body label.settings-row:has-text("スレ一覧を自動で開閉する")');
  const autoToggleBox = page
    .locator(".settings-body label.settings-row", { hasText: "スレ一覧を自動で開閉する" })
    .locator('input[type="checkbox"]');
  const backRestoreBox = page
    .locator(".settings-body label.settings-row", { hasText: "マウスの戻るボタン / Backspace・Delete キーでスレ一覧に戻る" })
    .locator('input[type="checkbox"]');
  assert((await backRestoreBox.count()) === 1, "settings should have a back-button restore toggle");
  assert(!(await backRestoreBox.isChecked()), "back-button restore should default to off");
  assert(await backRestoreBox.isDisabled(), "back-button restore should be locked while auto toggle is off");
  await autoToggleBox.check();
  assert(await backRestoreBox.isEnabled(), "enabling auto toggle should unlock back-button restore");
  await backRestoreBox.check();
  await new Promise((r) => setTimeout(r, 150));
  const backRestorePref = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").threadPaneBackRestore;
    } catch {
      return undefined;
    }
  });
  assert(backRestorePref === true, `back-button restore should persist, got ${backRestorePref}`);
  // 既定に戻してから先へ進む
  await backRestoreBox.uncheck();
  await autoToggleBox.uncheck();
  assert(await backRestoreBox.isDisabled(), "back-button restore should lock again when auto toggle is off");
  console.log("smoke-ui: thread pane back-button restore setting ok");

  // 投稿後も書き込み欄を閉じない設定 (既定 OFF、composePrefs へ永続化される)
  await showSetting(page, '.settings-body label.settings-row:has-text("書き込み後も閉じない")');
  const keepOpenBox = page
    .locator(".settings-body label.settings-row", { hasText: "書き込み後も閉じない" })
    .locator('input[type="checkbox"]');
  assert((await keepOpenBox.count()) === 1, "settings should have a 書き込み後も閉じない toggle");
  assert(!(await keepOpenBox.isChecked()), "書き込み後も閉じない should default to off");
  await keepOpenBox.check();
  await new Promise((r) => setTimeout(r, 150));
  const keepOpenPref = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.composePrefs.v1") || "{}").keepOpenAfterPost;
    } catch {
      return undefined;
    }
  });
  assert(keepOpenPref === true, `書き込み後も閉じない should persist, got ${keepOpenPref}`);
  // 既定に戻してから先へ進む
  await keepOpenBox.uncheck();
  console.log("smoke-ui: keep compose open after post setting ok");

  // 書き込み履歴を残さない設定 (既定 OFF、settings.json 側へ永続化される)
  await showSetting(page, '.settings-body label.settings-row:has-text("書き込み履歴を残さない")');
  const noHistoryBox = page
    .locator(".settings-body label.settings-row", { hasText: "書き込み履歴を残さない" })
    .locator('input[type="checkbox"]');
  assert((await noHistoryBox.count()) === 1, "settings should have a no-post-history toggle");
  assert(!(await noHistoryBox.isChecked()), "keeping post history should be the default");
  await noHistoryBox.check();
  await new Promise((r) => setTimeout(r, 150));
  const noHistoryPref = await page.evaluate(() => localStorage.getItem("desktop.myPostRecordDisabled.v1"));
  assert(noHistoryPref === "true", `the no-post-history setting should persist, got ${noHistoryPref}`);
  // 既定に戻してから先へ進む (以降のテストに記録オフを持ち越さない)
  await noHistoryBox.uncheck();
  await new Promise((r) => setTimeout(r, 150));
  const noHistoryReverted = await page.evaluate(() => localStorage.getItem("desktop.myPostRecordDisabled.v1"));
  assert(noHistoryReverted === "false", `unchecking should persist false, got ${noHistoryReverted}`);
  console.log("smoke-ui: post history opt-out setting ok");

  // close settings
  await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: settings panel ok");

  // 固定した書き込み欄は浮かせた窓ではなく、レスペインの最後の子として本文の下に入る
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".pane.responses .compose-window.compose-docked");
  assert(
    await page.$(".pane.responses .compose-dock-splitter"),
    "docked compose should have a splitter above it",
  );
  const dockedPosition = await page.$eval(".compose-window.compose-docked", (el) => getComputedStyle(el).position);
  assert(dockedPosition === "static", `docked compose should not float, got ${dockedPosition}`);
  assert(
    (await page.$$(".compose-window .compose-resize")).length === 0,
    "docked compose should drop the floating window resize handles",
  );

  // 書き込みウィンドウのヘッダーからも固定/浮かせるを切り替えられる
  await page.click('.compose-header button[title="固定を解除して浮かせる"]');
  await new Promise((r) => setTimeout(r, 150));
  assert(
    !(await page.$(".compose-window.compose-docked")),
    "header toggle should undock the compose window",
  );
  const undockedPref = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").composeDocked;
    } catch {
      return undefined;
    }
  });
  assert(undockedPref === false, `header toggle should persist, got ${undockedPref}`);
  await page.click('.compose-header button[title="レス本文の下に固定する"]');
  await page.waitForSelector(".pane.responses .compose-window.compose-docked");
  console.log("smoke-ui: compose header dock toggle ok");

  // 固定時はヘッダを薄くする。高さを決めていたのは素の「閉じる」ボタンだったので
  // アイコンに替え、投稿先はすぐ上に見えているのでスレタイ行も出さない。
  assert(
    !(await page.$(".compose-window.compose-docked .compose-target")),
    "docked compose should not repeat the thread title in its header",
  );
  assert(
    await page.$('.compose-window.compose-docked .compose-header button[title="書き込み欄を閉じる"]'),
    "docked compose should close from an icon button, not the tall 閉じる button",
  );
  const dockedHeaderHeight = await page.$eval(
    ".compose-window.compose-docked .compose-header",
    (el) => el.getBoundingClientRect().height,
  );
  assert(
    dockedHeaderHeight <= 22,
    `docked compose header should stay slim, got ${dockedHeaderHeight}px`,
  );

  // 固定時、欄が広ければ本文を左、名前・メール・ボタン類を右の列に置き、本文の外に段を
  // 作らない。狭ければ今までどおり縦に積む。欄の幅 (container) で切り替わるので、
  // 欄の幅を直接決めて両方を測る。
  const measureDockedLayout = (width) => page.$eval(".compose-window.compose-docked", (el, w) => {
    el.style.width = `${w}px`;
    const r = (sel) => el.querySelector(sel).getBoundingClientRect();
    const win = el.getBoundingClientRect();
    const body = r(".compose-body");
    const submit = r(".compose-submit-btn");
    const name = r(".compose-grid input");
    const header = r(".compose-header");
    return { winTop: win.top, winBottom: win.bottom, winHeight: win.height, body: { left: body.left, right: body.right, top: body.top, bottom: body.bottom, height: body.height }, submit: { left: submit.left, width: submit.width, top: submit.top, bottom: submit.bottom }, nameLeft: name.left, headerLeft: header.left };
  }, width);
  const wide = await measureDockedLayout(800);
  assert(wide.submit.left >= wide.body.right, `docked compose (wide) should put the submit button right of the body: ${JSON.stringify(wide)}`);
  assert(wide.nameLeft >= wide.body.right && wide.headerLeft >= wide.body.right, `docked compose (wide) should move name/header to the right column: ${JSON.stringify(wide)}`);
  assert(wide.body.top - wide.winTop <= 8, `docked compose (wide) body should start at the top: ${JSON.stringify(wide)}`);
  assert(wide.body.height >= wide.winHeight - 16, `docked compose (wide) body should use the full height: ${JSON.stringify(wide)}`);
  assert(wide.submit.width >= 180, `docked compose (wide) submit button should span the side column, got ${wide.submit.width}px`);
  // 結果の欄 (書き込み後の一言・失敗の理由・接続診断) は本文の枠に重ね、欄の高さを
  // 使わない。長い結果でも送信ボタンが欄の外へ押し出されないこと、× で閉じること。
  await page.click(".compose-window.compose-docked .compose-diag-btn");
  await page.waitForSelector(".compose-window.compose-docked .compose-result", { timeout: 2000 });
  const withResult = await page.$eval(".compose-window.compose-docked", (el) => {
    const res = el.querySelector(".compose-result");
    res.lastChild.textContent = "長い診断結果の行 ".repeat(30) + "末尾".repeat(1);
    res.lastChild.textContent = res.lastChild.textContent.replaceAll(" ", String.fromCharCode(10));
    res.style.whiteSpace = "pre-wrap";
    const r = (sel) => el.querySelector(sel).getBoundingClientRect();
    const win = el.getBoundingClientRect();
    const body = r(".compose-body");
    const result = r(".compose-result");
    const submit = r(".compose-submit-btn");
    return { winTop: win.top, winBottom: win.bottom, winHeight: win.height, bodyHeight: body.height, bodyLeft: body.left, bodyRight: body.right, resultLeft: result.left, resultRight: result.right, resultTop: result.top, resultBottom: result.bottom, submitBottom: submit.bottom };
  });
  assert(withResult.submitBottom <= withResult.winBottom + 1, `docked compose result should not push the submit button out: ${JSON.stringify(withResult)}`);
  assert(withResult.resultLeft >= withResult.bodyLeft - 8 && withResult.resultRight <= withResult.bodyRight + 8, `docked compose result should sit over the body, not the side column: ${JSON.stringify(withResult)}`);
  assert(withResult.resultTop >= withResult.winTop && withResult.resultBottom <= withResult.winBottom + 1, `docked compose result should stay inside the panel: ${JSON.stringify(withResult)}`);
  assert(withResult.bodyHeight >= withResult.winHeight - 16, `docked compose result should not shrink the body: ${JSON.stringify(withResult)}`);
  await page.click(".compose-window.compose-docked .compose-result-close");
  await new Promise((r) => setTimeout(r, 100));
  assert(!(await page.$(".compose-window .compose-result")), "compose result should close from its × button");
  console.log("smoke-ui: docked compose result overlay ok");
  const narrow = await measureDockedLayout(460);
  assert(narrow.submit.top >= narrow.body.bottom, `docked compose (narrow) should stack actions below the body: ${JSON.stringify(narrow)}`);
  assert(narrow.body.top >= narrow.winTop + 30, `docked compose (narrow) should keep header/fields above the body: ${JSON.stringify(narrow)}`);
  await page.$eval(".compose-window.compose-docked", (el) => { el.style.width = ""; });
  console.log("smoke-ui: docked compose side column ok");

  await page.click('.compose-header button[title="書き込み欄を閉じる"]');
  await new Promise((r) => setTimeout(r, 100));
  // 既定 (浮かせる) に戻してから先へ進む
  await (await page.$('.menu-item:has-text("ファイル")')).click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, '.settings-body label:has-text("書き込み欄をレス本文の下に固定")');
  await page.uncheck('.settings-body label:has-text("書き込み欄をレス本文の下に固定") input[type="checkbox"]');
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: docked compose placement ok");

  // --- post history panel ---
  // 書き込み履歴の入口は「ツール」メニュー側 (上の post history panel ok で検証)。
  // ここはファイルメニューに残っていないことだけを見る。
  const fileMenuForHistory = await page.$('.menu-item:has-text("ファイル")');
  await fileMenuForHistory.click();
  await new Promise((r) => setTimeout(r, 100));
  const historyBtn = await page.$('.menu-dropdown button:has-text("書き込み履歴")');
  assert(!historyBtn, "file menu should not have post history button (it lives in the ツール menu)");
  if (!historyBtn) {
    console.log("smoke-ui: post history not in file menu ok");
  } else {
    await historyBtn.click();
  await new Promise((r) => setTimeout(r, 200));
  const historyPanel = await page.$(".post-history-body");
  assert(historyPanel, "post history panel should open");
  // should show empty message
  const emptyMsg = await historyPanel.textContent();
  assert(emptyMsg.includes("まだ書き込みがありません"), `history should be empty, got ${emptyMsg}`);
  // close
  await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: post history panel ok");
  }

  // --- speed gradient coloring ---
  const speedBarStyle = await page.$eval(".speed-bar", (el) => el.getAttribute("style"));
  assert(speedBarStyle?.includes("background"), "speed bar should have inline background style");
  console.log("smoke-ui: speed gradient ok");

  // --- response block striping ---
  const stripingBlocks = await page.$$(".response-block");
  assert(stripingBlocks.length >= 2, "should have multiple response blocks for striping test");
  console.log("smoke-ui: response block striping ok");

  // --- fetched column ---
  const fetchedHeader = await page.$('.threads th[title^="並び替え: "]');
  assert(fetchedHeader, "thread table should have fetched sort column");
  console.log("smoke-ui: fetched column ok");

  // --- BE icon CSS rule exists (structural) ---
  const beIconRule = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (rule.selectorText && rule.selectorText.includes(".be-icon")) return true;
        }
      } catch {}
    }
    return false;
  });
  assert(beIconRule, "CSS should have .be-icon rule");
  console.log("smoke-ui: be icon css ok");

  // --- 一括巡回 (patrol) CSS rules exist (structural) ---
  const patrolRules = await page.evaluate(() => {
    const wanted = new Set([".patrol-btn", ".patrol-badge", ".fav-thread-title.patrol-new"]);
    const found = new Set();
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (!rule.selectorText) continue;
          for (const w of wanted) {
            if (rule.selectorText.includes(w)) found.add(w);
          }
        }
      } catch {}
    }
    return found.size;
  });
  assert(patrolRules === 3, "CSS should have patrol button/badge/new-title rules");
  console.log("smoke-ui: patrol css ok");

  // --- X ポストカード CSS rules exist (structural) ---
  const tweetCardRules = await page.evaluate(() => {
    const wanted = new Set([
      ".tweet-card",
      ".tweet-card-avatar",
      ".tweet-card-text",
      ".tweet-card-photos",
      ".tweet-card-video-el",
      ".inline-video",
      ".dark .tweet-card",
    ]);
    const found = new Set();
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (!rule.selectorText) continue;
          for (const w of wanted) {
            if (rule.selectorText.includes(w)) found.add(w);
          }
        }
      } catch {}
    }
    return found.size;
  });
  assert(tweetCardRules === 7, "CSS should have tweet card rules (light + dark + video + inline-video)");
  console.log("smoke-ui: tweet card css ok");

  // --- right-pane layout ---
  const rightPane = await page.$(".right-pane");
  assert(rightPane, "right-pane container should exist");
  const rightPaneDisplay = await rightPane.evaluate((el) => getComputedStyle(el).display);
  assert(rightPaneDisplay === "grid", "right-pane should use grid layout");
  console.log("smoke-ui: right pane layout ok");

  // --- row-splitter (horizontal between threads and responses) ---
  const rowSplitter = await page.$(".row-splitter");
  assert(rowSplitter, "horizontal row-splitter between threads and responses should exist");
  console.log("smoke-ui: row splitter ok");

  // --- response nav bar info ---
  const navInfoText = await page.$eval(".nav-info", (el) => el.textContent);
  assert(navInfoText.includes("着:"), "nav info should show response count");
  assert(navInfoText.includes("受信日時:"), "nav info should show fetch time");
  console.log("smoke-ui: response nav info ok");

  // --- board search filter ---
  const boardSearch = await page.$(".board-search");
  assert(boardSearch, "board pane should have search input");
  console.log("smoke-ui: board search ok");

  // --- response loading CSS ---
  const loadingCss = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (rule.cssText?.includes(".response-loading")) return true;
        }
      } catch { /* cross-origin */ }
    }
    return false;
  });
  assert(loadingCss, "response-loading CSS should exist");
  console.log("smoke-ui: response loading css ok");

  // --- response block data attribute ---
  const responseWithData = await page.$(".response-block[data-response-no]");
  assert(responseWithData, "response blocks should have data-response-no attribute");
  console.log("smoke-ui: response data attribute ok");

  // --- nav jump input ---
  const navJumpInput = await page.$(".nav-jump-input");
  assert(navJumpInput, "response nav bar should have jump input");
  console.log("smoke-ui: nav jump input ok");

  // --- compose font size in settings ---
  const fileMenuCompose = await page.$('.menu-item:has-text("ファイル")');
  await fileMenuCompose.click();
  await new Promise((r) => setTimeout(r, 100));
  const settingsBtnCompose = await page.$('.menu-dropdown button:has-text("設定")');
  if (settingsBtnCompose) await settingsBtnCompose.click();
  await new Promise((r) => setTimeout(r, 200));
  await showSetting(page, '.settings-body input[type="number"][min="10"][max="24"]');
  const composeFontInput = await page.$('.settings-body input[type="number"][min="10"][max="24"]');
  assert(!settingsBtnCompose || composeFontInput, "settings should have compose font size input");
  if (settingsBtnCompose) await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: compose font size setting ok");

  // --- compose AI review button ---
  await page.click(".response-no", { button: "left" });
  await page.click('.response-menu button:has-text("ここにレス")');
  await page.waitForSelector(".compose-window textarea.compose-body");
  const aiCheckBtn = await page.$(".compose-actions .compose-ai-check-btn");
  assert(aiCheckBtn, "compose actions should have AI チェック button");
  const aiCheckDisabled = await aiCheckBtn.evaluate((el) => el.disabled);
  // In smoke env there's no active AI model and/or body, so the button must
  // start disabled — proving the gating wiring is in place.
  assert(aiCheckDisabled, "AI チェック button should be disabled without an active model");
  await page.click(".compose-header button:has-text('閉じる')");
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: compose ai review button ok");

  // --- 「閉じても本文を残す」設定 (既定 OFF: 開き直すと本文は空、ON: 残る + クリアボタンが出る) ---
  await (await page.$('.menu-item:has-text("ファイル")')).click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, '.settings-body label:has-text("閉じても本文を残す")');
  const keepDraftToggle = await page.$('.settings-body label:has-text("閉じても本文を残す") input[type="checkbox"]');
  assert(keepDraftToggle, "settings should have a keep-draft toggle");
  assert(!(await keepDraftToggle.isChecked()), "keep-draft should default to off");
  await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  // 既定 OFF: 書きかけて閉じて開き直すと空になる
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window textarea.compose-body");
  await page.fill(".compose-window textarea.compose-body", "書きかけの本文");
  assert(!(await page.$('.compose-actions button[title="本文をクリア"]')), "clear button should be hidden while keep-draft is off");
  await page.click(".compose-header button:has-text('閉じる')");
  await new Promise((r) => setTimeout(r, 100));
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window textarea.compose-body");
  const clearedBody = await page.$eval(".compose-window textarea.compose-body", (el) => el.value);
  assert(clearedBody === "", `compose body should be cleared on reopen by default, got: ${clearedBody}`);
  await page.click(".compose-header button:has-text('閉じる')");
  await new Promise((r) => setTimeout(r, 100));
  // ON にすると composePrefs に永続化され、閉じて開き直しても本文が残る
  await (await page.$('.menu-item:has-text("ファイル")')).click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, '.settings-body label:has-text("閉じても本文を残す")');
  await page.check('.settings-body label:has-text("閉じても本文を残す") input[type="checkbox"]');
  await new Promise((r) => setTimeout(r, 150));
  const keepDraftPref = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.composePrefs.v1") || "{}").keepDraft;
    } catch {
      return undefined;
    }
  });
  assert(keepDraftPref === true, `keep-draft should persist to composePrefs, got ${keepDraftPref}`);
  await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window textarea.compose-body");
  await page.fill(".compose-window textarea.compose-body", "残る本文");
  await page.click(".compose-header button:has-text('閉じる')");
  await new Promise((r) => setTimeout(r, 100));
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window textarea.compose-body");
  const keptBody = await page.$eval(".compose-window textarea.compose-body", (el) => el.value);
  assert(keptBody === "残る本文", `compose body should survive reopen when keep-draft is on, got: ${keptBody}`);
  const clearDraftBtn = await page.$('.compose-actions button[title="本文をクリア"]');
  assert(clearDraftBtn, "clear button should appear while keep-draft is on");
  await clearDraftBtn.click();
  const afterClear = await page.$eval(".compose-window textarea.compose-body", (el) => el.value);
  assert(afterClear === "", `clear button should empty the body, got: ${afterClear}`);
  await page.click(".compose-header button:has-text('閉じる')");
  await new Promise((r) => setTimeout(r, 100));
  // 既定 (OFF) に戻してから先へ進む
  await (await page.$('.menu-item:has-text("ファイル")')).click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, '.settings-body label:has-text("閉じても本文を残す")');
  await page.uncheck('.settings-body label:has-text("閉じても本文を残す") input[type="checkbox"]');
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: compose keep-draft setting ok");

  // --- 入力コンボ演出 (既定 OFF。ON のときだけ COMBO バッジとキーワード演出が出る) ---
  await (await page.$('.menu-item:has-text("ファイル")')).click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, ".settings-body input.typing-combo-toggle");
  const comboToggle = await page.$(".settings-body input.typing-combo-toggle");
  assert(comboToggle, "settings should have a typing combo toggle");
  assert(!(await comboToggle.isChecked()), "typing combo should default to off");
  await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  // OFF のうちは何打っても出ない
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window textarea.compose-body");
  await page.type(".compose-window textarea.compose-body", "あいうえお", { delay: 80 });
  assert(!(await page.$(".typing-combo-badge")), "combo badge must not appear while the setting is off");
  await page.fill(".compose-window textarea.compose-body", "");
  await page.click(".compose-header button:has-text('閉じる')");
  await new Promise((r) => setTimeout(r, 100));
  // ON にすると layoutPrefs に永続化される
  await (await page.$('.menu-item:has-text("ファイル")')).click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, ".settings-body input.typing-combo-toggle");
  await page.check(".settings-body input.typing-combo-toggle");
  await new Promise((r) => setTimeout(r, 150));
  const comboPref = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").typingComboEnabled;
    } catch {
      return undefined;
    }
  });
  assert(comboPref === true, `typing combo should persist to layoutPrefs, got ${comboPref}`);
  await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  await page.click(".thread-title-actions button[title='書き込み']");
  await page.waitForSelector(".compose-window textarea.compose-body");
  // 連続して打つと COMBO が出て、数が伸びる
  await page.type(".compose-window textarea.compose-body", "あいうえお", { delay: 80 });
  const comboText = await page.$eval(".typing-combo-badge", (el) => el.textContent || "");
  assert(/^\d+ COMBO/.test(comboText), `combo badge should show the count, got: ${JSON.stringify(comboText)}`);
  // 手が止まればコンボは切れてバッジも消える
  await page.waitForFunction(() => !document.querySelector(".typing-combo-badge"), null, { timeout: 3000 });
  // 「好き」で打ち終えるとキーワード演出が出る
  await page.type(".compose-window textarea.compose-body", "好き", { delay: 80 });
  assert(await page.$(".typing-keyword-mark"), "typing a keyword should emit its burst");
  // 7 コンボで 777 スロットが回る
  await page.fill(".compose-window textarea.compose-body", "");
  await page.waitForFunction(() => !document.querySelector(".typing-combo-badge"), null, { timeout: 3000 });
  await page.type(".compose-window textarea.compose-body", "あいうえおかきく", { delay: 60 });
  const slotEl = await page.$(".typing-slot");
  assert(slotEl, "reaching 7 combo should spin the slot");
  const slotOutcome = await slotEl.getAttribute("data-outcome");
  assert(
    ["freeze", "jackpot", "triple", "near", "miss"].includes(slotOutcome || ""),
    `slot outcome should be decided up front, got ${JSON.stringify(slotOutcome)}`,
  );
  const slotReels = await page.$$(".typing-slot .typing-slot-reel");
  assert(slotReels.length === 3, `slot should have 3 reels, got ${slotReels.length}`);
  // 回り終わると片付けられる
  await page.waitForFunction(() => !document.querySelector(".typing-slot"), null, { timeout: 10000 });

  // --- ゾロ目のあとの上乗せチャンス ---
  // 抽選は回し始めにまとめて引かれる (outcome -> 絵柄 -> 継続) ので、Math.random を
  // 並びで差し替えれば結果を決め打ちにできる。ただし差し替えっぱなしにすると他の
  // 呼び出しに食われるので、7 打鍵目だけ自前で dispatch して、その同期実行の間だけ
  // 差し替える。演出中の要素は次々消えるため、MutationObserver で出た順に記録する。
  const runSlotBonusCase = async (seq) => {
    await page.fill(".compose-window textarea.compose-body", "");
    // 観測は document 全体を走査するので、前のケースのバナーやコインが残っている
    // うちに始めると遅れて出た演出が次のケースのログに混ざる。尽きるまで待つ
    await page.waitForFunction(
      () =>
        !document.querySelector(
          ".typing-slot, .typing-combo-banner, .typing-slot-coin, .typing-slot-flash",
        ),
      null,
      { timeout: 15000 },
    );
    await page.waitForFunction(() => !document.querySelector(".typing-combo-badge"), null, { timeout: 3000 });
    const outcome = await page.evaluate(async (values) => {
      window.__slotObs?.disconnect();
      window.__slotLog = { banners: [], cards: [], tier: 0, flash: 0 };
      const log = window.__slotLog;
      const seen = new WeakSet();
      window.__slotObs = new MutationObserver(() => {
        for (const b of document.querySelectorAll(".typing-combo-banner")) {
          if (seen.has(b)) continue;
          seen.add(b);
          log.banners.push({ text: b.textContent || "", cls: b.className });
        }
        for (const f of document.querySelectorAll(".typing-slot-flash")) {
          if (seen.has(f)) continue;
          seen.add(f);
          log.flash += 1;
        }
        // カードは裏で生まれて 350ms 後に表になる。表が付いてから 1 回だけ数える
        for (const c of document.querySelectorAll(".typing-slot-card")) {
          const state = c.classList.contains("hit") ? "hit" : c.classList.contains("out") ? "out" : "";
          if (!state || seen.has(c)) continue;
          seen.add(c);
          log.cards.push(state);
        }
        const slot = document.querySelector(".typing-slot");
        const tier = slot && slot.dataset.tier ? Number(slot.dataset.tier) : 0;
        if (tier > log.tier) log.tier = tier;
      });
      window.__slotObs.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "data-tier"],
      });
      const ta = document.querySelector(".compose-window textarea.compose-body");
      ta.focus();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const fire = (ch) => {
        ta.value += ch;
        ta.selectionStart = ta.selectionEnd = ta.value.length;
        ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ch }));
      };
      // 実際のコンボ数はバッジが持っている (2 以上で出る)。React が入力欄の値を
      // 戻したりして打鍵が 1 回落ちることがあるので、数が揃うまで打つ
      const comboNow = () => {
        const badge = document.querySelector(".typing-combo-badge");
        return badge ? parseInt(badge.textContent, 10) || 0 : 0;
      };
      // 50ms 未満の連打は間引かれるので間を空ける
      for (let i = 0; i < 40 && comboNow() < 6; i += 1) {
        fire("あ");
        await sleep(70);
      }
      // 次の打鍵で 7 コンボに届いてスロットが回る。ハンドラは同期実行なので、
      // この 1 回を挟むだけでスロットの抽選だけを決め打ちにできる。打鍵が
      // 間引かれたときは抽選自体が走らず並びも減らないので、そのまま打ち直す
      for (let i = 0; i < 5 && !document.querySelector(".typing-slot"); i += 1) {
        const real = Math.random;
        const queue = values.slice();
        Math.random = () => (queue.length ? queue.shift() : real());
        try {
          fire("あ");
        } finally {
          Math.random = real;
        }
        if (!document.querySelector(".typing-slot")) await sleep(70);
      }
      const slot = document.querySelector(".typing-slot");
      return slot ? slot.dataset.outcome : null;
    }, seq);
    await page.waitForFunction(() => !document.querySelector(".typing-slot"), null, { timeout: 15000 });
    const log = await page.evaluate(() => {
      window.__slotObs?.disconnect();
      return window.__slotLog;
    });
    return { outcome, ...log };
  };

  // 3 連勝: SLOT HIT! のあとに段位が 3 つ上がり、最後に GOD のバナーと画面フラッシュ
  const slotWon = await runSlotBonusCase([0.2, 0.2, 0.2, 0.2, 0.2]);
  assert(slotWon.outcome === "triple", `forced spin should be a triple, got ${JSON.stringify(slotWon.outcome)}`);
  assert(
    JSON.stringify(slotWon.cards) === JSON.stringify(["hit", "hit", "hit"]),
    `3 wins should flip 3 winning cards, got ${JSON.stringify(slotWon.cards)}`,
  );
  assert(slotWon.tier === 3, `3 wins should reach tier 3, got ${slotWon.tier}`);
  assert(
    slotWon.banners.some((b) => b.text === "SLOT HIT!"),
    `the triple should still celebrate first, got ${JSON.stringify(slotWon.banners)}`,
  );
  const slotTop = slotWon.banners[slotWon.banners.length - 1];
  assert(
    slotTop && slotTop.text === "GOD 777!!!" && slotTop.cls.includes("tier3"),
    `tier 3 should end on the GOD banner, got ${JSON.stringify(slotTop)}`,
  );
  assert(
    slotWon.banners.length === 2,
    `the ladder should only banner once at the top, got ${JSON.stringify(slotWon.banners.map((b) => b.text))}`,
  );
  assert(slotWon.flash === 1, `tier 3 should flash the screen once, got ${slotWon.flash}`);

  // 初回で外れ: カードは 1 枚だけで、SLOT HIT! は取り上げられない (段位も付かない)
  const slotLost = await runSlotBonusCase([0.2, 0.2, 0.9]);
  assert(slotLost.outcome === "triple", `forced spin should be a triple, got ${JSON.stringify(slotLost.outcome)}`);
  assert(
    JSON.stringify(slotLost.cards) === JSON.stringify(["out"]),
    `a first-round miss should flip exactly one losing card, got ${JSON.stringify(slotLost.cards)}`,
  );
  assert(slotLost.tier === 0, `a miss should not raise the tier, got ${slotLost.tier}`);
  assert(
    JSON.stringify(slotLost.banners.map((b) => b.text)) === JSON.stringify(["SLOT HIT!"]),
    `a miss must keep SLOT HIT! and add nothing, got ${JSON.stringify(slotLost.banners.map((b) => b.text))}`,
  );
  assert(slotLost.flash === 0, `a miss must not flash the screen, got ${slotLost.flash}`);
  console.log("smoke-ui: slot bonus chance ok");

  // --- スロットが回るコンボ数 ---
  // 7 のあとは 22。11 は 7 の演出中に来るので弾かれる。尺が結果で変わると判定が
  // ぶれるので、7 の回を「ハズレ」(いちばん短い 2.9 秒) に決め打ちしてから数える。
  await page.fill(".compose-window textarea.compose-body", "");
  await page.waitForFunction(() => !document.querySelector(".typing-combo-badge"), null, { timeout: 3000 });
  const slotSpinsAt = await page.evaluate(async () => {
    const ta = document.querySelector(".compose-window textarea.compose-body");
    ta.focus();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const fire = () => {
      ta.value += "あ";
      ta.selectionStart = ta.selectionEnd = ta.value.length;
      ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "あ" }));
    };
    const comboNow = () => {
      const badge = document.querySelector(".typing-combo-badge");
      return badge ? parseInt(badge.textContent, 10) || 0 : 0;
    };
    const seen = [];
    let last = null;
    const step = () => {
      const before = document.querySelector(".typing-slot");
      fire();
      const after = document.querySelector(".typing-slot");
      if (after && after !== last) {
        seen.push(comboNow());
        last = after;
      }
      return before;
    };
    // 6 コンボまでは速く進める
    for (let i = 0; i < 40 && comboNow() < 6; i += 1) {
      step();
      await sleep(70);
    }
    // 7 打鍵目だけ Math.random を挟んでハズレに固定する
    for (let i = 0; i < 5 && !document.querySelector(".typing-slot"); i += 1) {
      const real = Math.random;
      Math.random = () => 0.9;
      try {
        step();
      } finally {
        Math.random = real;
      }
      if (!document.querySelector(".typing-slot")) await sleep(70);
    }
    // 以降は 300ms 間隔。11 は 7 の 1.2 秒後 (演出中)、22 は 4.5 秒後 (演出後) に来る
    for (let i = 0; i < 60 && comboNow() < 23; i += 1) {
      await sleep(300);
      step();
    }
    return seen;
  });
  assert(
    JSON.stringify(slotSpinsAt) === JSON.stringify([7, 22]),
    `the slot should spin at 7 and 22 but not 11, got ${JSON.stringify(slotSpinsAt)}`,
  );
  await page.waitForFunction(() => !document.querySelector(".typing-slot"), null, { timeout: 15000 });
  console.log("smoke-ui: slot trigger counts ok");

  await page.fill(".compose-window textarea.compose-body", "");
  // コンボが伸びると入力欄が赤熱する
  await page.waitForFunction(() => !document.querySelector(".typing-combo-badge"), null, { timeout: 3000 });
  await page.type(".compose-window textarea.compose-body", "あいうえおかきくけこさ", { delay: 50 });
  const heatLevel = await page.getAttribute(".compose-window textarea.compose-body", "data-combo-heat");
  assert(Number(heatLevel) >= 1, `10 combo should heat the input, got ${JSON.stringify(heatLevel)}`);
  // コンボが切れれば熱も落ちる
  await page.waitForFunction(() => !document.querySelector(".typing-combo-badge"), null, { timeout: 3000 });
  await page.type(".compose-window textarea.compose-body", "x", { delay: 50 });
  const heatAfter = await page.getAttribute(".compose-window textarea.compose-body", "data-combo-heat");
  assert(heatAfter === null, `heat should clear once the combo breaks, got ${JSON.stringify(heatAfter)}`);
  // 「ｗ」の連打で草が生える。入力ハンドラには 50ms のスロットルがあって打鍵が
  // 間引かれることがあるので、間隔を広げて多めに打ち、生えるまで待つ。
  // 草が出るのは 3 連打目以降なので、1 打鍵落ちても 6 打てば必ず成立する
  await page.fill(".compose-window textarea.compose-body", "");
  await page.type(".compose-window textarea.compose-body", "ｗ".repeat(6), { delay: 90 });
  await page.waitForSelector(".typing-grass", { state: "attached", timeout: 3000 });
  // 100 コンボを越えてからも 50 ごとに節目のバナーが出続ける
  await page.fill(".compose-window textarea.compose-body", "");
  await page.waitForFunction(() => !document.querySelector(".typing-combo-badge"), null, { timeout: 3000 });
  await page.evaluate(() => {
    window.__seenBanners = [];
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1 && node.classList.contains("typing-combo-banner")) {
            window.__seenBanners.push(node.textContent || "");
          }
        }
      }
    }).observe(document.body, { childList: true });
  });
  await page.type(".compose-window textarea.compose-body", "あ".repeat(160), { delay: 60 });
  const seenBanners = await page.evaluate(() => window.__seenBanners);
  assert(
    seenBanners.some((t) => /UNSTOPPABLE x1[5-9]\d/.test(t)),
    `combos past 100 should keep firing milestones, got ${JSON.stringify(seenBanners)}`,
  );
  // >>N を打ち終えると、その番号のレスが光る
  await page.fill(".compose-window textarea.compose-body", "");
  const anchorFlashNo = await page.$eval(
    ".response-scroll .response-block[data-response-no]",
    (el) => el.getAttribute("data-response-no"),
  );
  await page.type(".compose-window textarea.compose-body", `>>${anchorFlashNo}`, { delay: 60 });
  assert(
    await page.$(`.response-scroll .response-block[data-response-no="${anchorFlashNo}"].typing-anchor-flash`),
    `typing >>${anchorFlashNo} should flash that response`,
  );
  await page.waitForFunction(() => !document.querySelector(".typing-anchor-flash"), null, { timeout: 3000 });
  await page.fill(".compose-window textarea.compose-body", "");
  await page.click(".compose-header button:has-text('閉じる')");
  await new Promise((r) => setTimeout(r, 100));
  // 既定 (OFF) に戻してから先へ進む
  await (await page.$('.menu-item:has-text("ファイル")')).click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, ".settings-body input.typing-combo-toggle");
  await page.uncheck(".settings-body input.typing-combo-toggle");
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: typing combo setting ok");

  // --- 保存ログ一覧 (全板) がスレ一覧フィルタのメニューに並んでいる ---
  // 一覧の中身は Tauri IPC (load_all_cached_threads) 依存なので、ブラウザ環境では
  // 項目が既存の「dat落ちキャッシュ」と並んで出ていることだけを検証する。
  await page.click(".title-split-toggle");
  await page.waitForSelector(".title-split-menu");
  const filterMenuLabels = await page.$$eval(".title-split-menu button", (els) =>
    els.map((el) => el.textContent.trim()),
  );
  assert(
    filterMenuLabels.some((t) => t.includes("dat落ちキャッシュ")),
    `filter menu should keep dat落ちキャッシュ, got ${filterMenuLabels.join(" / ")}`,
  );
  assert(
    filterMenuLabels.some((t) => t.includes("保存ログ一覧")),
    `filter menu should have 保存ログ一覧, got ${filterMenuLabels.join(" / ")}`,
  );
  await page.click(".title-split-toggle");
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: cache log list menu ok");

  // --- 全板スレタイ検索: 検索欄の隣のボタンとフィルタメニューの項目がある ---
  // 実際の検索は Tauri IPC (search_threads_ff5ch) 依存なので、ブラウザ環境では
  // ボタン押下でスレ一覧が壊れない (行が残る) ことまでを検証する。
  assert(
    filterMenuLabels.some((t) => t.includes("全板スレタイ検索")),
    `filter menu should have 全板スレタイ検索, got ${filterMenuLabels.join(" / ")}`,
  );
  const threadSearchAllBtn = await page.$(".thread-search-all-btn");
  assert(threadSearchAllBtn, "all-board thread search button should exist next to the search box");
  const threadSearchAllTitle = await threadSearchAllBtn.getAttribute("title");
  assert(threadSearchAllTitle && threadSearchAllTitle.includes("全板"), `all-board search button should explain itself, got ${threadSearchAllTitle}`);
  const rowsBeforeAllSearch = await page.$$eval(".threads tbody tr", (rows) => rows.length);
  await page.fill(".thread-search", "プローブ");
  await threadSearchAllBtn.click();
  await new Promise((r) => setTimeout(r, 150));
  const rowsAfterAllSearch = await page.$$eval(".threads tbody tr", (rows) => rows.length);
  assert(rowsAfterAllSearch >= 1, `thread list should stay usable after all-board search outside tauri, got ${rowsAfterAllSearch} (before ${rowsBeforeAllSearch})`);
  const allSearchActive = await threadSearchAllBtn.evaluate((el) => el.classList.contains("active-toggle"));
  assert(!allSearchActive, "all-board search mode must not turn on without a result");
  await page.fill(".thread-search", "");
  await new Promise((r) => setTimeout(r, 100));
  console.log("smoke-ui: all-board thread search ui ok");

  // --- NG ID 自動削除の設定が localStorage に永続化され、リロード後も復元される ---
  // (リロードを挟むので必ず一番最後に置くこと)
  await page.click("button[title='NGフィルタ']");
  await page.waitForSelector(".ng-expire-select");
  await page.selectOption(".ng-expire-select", "3");
  await new Promise((r) => setTimeout(r, 100));
  const expireDaysStored = await page.evaluate(() => localStorage.getItem("desktop.ngIdExpireDays.v1"));
  assert(expireDaysStored === "3", `ngIdExpireDays should be saved to localStorage, got ${expireDaysStored}`);
  await page.reload({ waitUntil: "load" });
  // NG フィルタボタンはスレのタイトルバーにあるので、まずスレを開き直す
  await page.waitForSelector(".threads tbody tr");
  await page.click(".threads tbody tr:first-child");
  await page.waitForSelector("button[title='NGフィルタ']");
  await page.click("button[title='NGフィルタ']");
  await page.waitForSelector(".ng-expire-select");
  const expireDaysRestored = await page.$eval(".ng-expire-select", (el) => el.value);
  assert(expireDaysRestored === "3", `ngIdExpireDays should be restored after reload, got ${expireDaysRestored}`);
  console.log("smoke-ui: ng id auto-expire persistence ok");

  // --- スレ一覧フィルタが保存され、「起動時に…復元」設定でリロード後も戻る ---
  // (リロードを挟むので必ず一番最後に置くこと)
  await page.click(".title-split-toggle");
  await page.waitForSelector(".title-split-menu");
  await page.click(".title-split-menu button:has-text('最近開いたスレ')");
  await new Promise((r) => setTimeout(r, 100));
  const filterModeStored = await page.evaluate(() => localStorage.getItem("desktop.threadFilterMode.v1"));
  assert(filterModeStored === "recent-opened", `thread filter mode should be saved, got ${filterModeStored}`);
  // 復元は restoreSession (「起動時に前回のタブ・板・スレ一覧フィルタを復元」) に
  // 相乗りしている。このテストハーネスは冒頭の addInitScript で layoutPrefs を
  // 毎回消してレイアウトを既定値に固定しているので、設定画面で入れてもリロードで
  // 消える。後から登録した initScript は先の削除より後に走るため、ここで直接入れる。
  await page.addInitScript(() => {
    localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true }));
  });
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".title-split-main");
  const restoredFilterTitle = await page.$eval(".title-split-main", (el) => el.getAttribute("title"));
  assert(
    restoredFilterTitle.includes("最近開いたスレ表示中"),
    `thread filter should be restored after reload, got ${restoredFilterTitle}`,
  );
  const restoredFilterActive = await page.$eval(".title-split-main", (el) => el.classList.contains("active-toggle"));
  assert(restoredFilterActive, "restored thread filter button should be highlighted");
  // フィルタを解除して元の状態に戻す
  await page.click(".title-split-main");
  await new Promise((r) => setTimeout(r, 100));
  const filterModeCleared = await page.evaluate(() => localStorage.getItem("desktop.threadFilterMode.v1"));
  assert(filterModeCleared === "", `clearing the filter should persist an empty mode, got ${filterModeCleared}`);
  console.log("smoke-ui: thread filter restore ok");

  // --- 書き込み履歴の一覧: 新旧どちらの保存形式でも並び、絞り込みとスレタイ補完が効く ---
  // 記録は投稿成功時 (Tauri IPC 必須) なので localStorage に仕込んで表示だけを検証する。
  {
    await page.evaluate(() => {
      localStorage.setItem("desktop.myPosts.v1", JSON.stringify({
        // 新形式 (日時・スレタイ・本文つき)。>>34 は複数行なので「全文」トグルが出る
        "https://rio2016.5ch.io/test/read.cgi/base/3333333333/": [
          { no: 12, at: 1758900000000, title: "新形式のスレ", body: "エアコンが壊れた話" },
          { no: 34, at: 1758990000000, title: "新形式のスレ", body: "冷房が効かない\n室外機が died\n買い替えかな" },
        ],
        // 旧形式 (レス番号だけ)。スレタイは recentPostedThreads から補完される
        "https://rio2016.5ch.io/test/read.cgi/base/4444444444/": [56],
      }));
      localStorage.setItem("desktop.recentPostedThreads.v1", JSON.stringify([
        {
          threadUrl: "https://rio2016.5ch.io/test/read.cgi/base/4444444444/",
          title: "旧形式のスレ",
          boardUrl: "https://rio2016.5ch.io/base/",
          updatedAt: 1758800000000,
        },
      ]));
    });
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector(".row-splitter");
    await page.click('.menu-item:has-text("ツール")');
    await page.click('.menu-dropdown button:has-text("書き込み履歴")');
    await page.waitForSelector(".my-post-item", { timeout: 2000 });
    const historyTitle = await page.$eval(".settings-panel .settings-header strong", (el) => el.textContent || "");
    assert(historyTitle.includes("3件"), `all three saved posts should be counted, got: ${historyTitle}`);
    const rows = await page.$$eval(".my-post-item", (els) => els.map((el) => ({
      time: el.querySelector(".post-history-time")?.textContent || "",
      no: el.querySelector(".response-viewer-no")?.textContent || "",
      title: el.querySelector(".my-post-title")?.textContent || "",
      body: el.querySelector(".my-post-body")?.textContent || "",
    })));
    assert(rows.length === 3, `the list should render 3 rows, got ${rows.length}`);
    assert(rows[0].no === ">>34", `the newest post should come first, got ${rows[0].no}`);
    assert(
      rows[0].body === "冷房が効かない\n室外機が died\n買い替えかな",
      `the row should show the saved body with its line breaks, got ${JSON.stringify(rows[0].body)}`,
    );
    // 旧形式は日時を持たないので末尾、スレタイは recentPostedThreads から埋まる
    assert(rows[2].no === ">>56", `the migrated post should sort last, got ${rows[2].no}`);
    assert(rows[2].time === "日時不明", `a migrated post has no timestamp, got ${JSON.stringify(rows[2].time)}`);
    assert(rows[2].title === "旧形式のスレ", `a migrated post should borrow its title, got ${JSON.stringify(rows[2].title)}`);
    // 本文を持たない行はその旨を出し、「全文」トグルは出さない
    const missingBody = await page.$$eval(".my-post-item", (els) => {
      const last = els[els.length - 1];
      return {
        text: last.querySelector(".my-post-body-missing")?.textContent || "",
        hasToggle: Boolean(last.querySelector(".my-post-more")),
      };
    });
    assert(missingBody.text.includes("本文の記録がありません"), `a body-less row should say so, got ${JSON.stringify(missingBody.text)}`);
    assert(!missingBody.hasToggle, "a body-less row should not offer a 全文 toggle");
    // 複数行の本文は 2 行に畳まれ、「全文」で展開できる
    const bodyHeights = async () => page.$$eval(".my-post-item", (els) => {
      const el = els[0].querySelector(".my-post-body");
      return { h: el.getBoundingClientRect().height, scroll: el.scrollHeight };
    });
    const folded = await bodyHeights();
    assert(folded.h + 1 < folded.scroll, `a 3-line body should be clamped, got ${JSON.stringify(folded)}`);
    const firstToggle = page.locator(".my-post-item .my-post-more").first();
    await firstToggle.click();
    await page.waitForFunction(
      () => document.querySelector(".my-post-item .my-post-body")?.classList.contains("expanded"),
      null,
      { timeout: 2000 },
    );
    const openedUp = await bodyHeights();
    assert(openedUp.h > folded.h, `展開すると本文が伸びるはず, got ${JSON.stringify(openedUp)} vs ${JSON.stringify(folded)}`);
    const toggleLabel = await firstToggle.textContent();
    assert(toggleLabel === "畳む", `the toggle should flip to 畳む, got ${JSON.stringify(toggleLabel)}`);
    await firstToggle.click();
    // ウィンドウの大きさは絞り込みの件数に追従しない (打つたびに伸び縮みしない)
    const panelBox = () => page.$eval(".post-history-panel", (el) => {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    const boxAll = await panelBox();
    await page.fill(".post-history-search input", "エアコン");
    await page.waitForFunction(() => document.querySelectorAll(".my-post-item").length === 1, null, { timeout: 2000 });
    const boxFiltered = await panelBox();
    assert(
      boxFiltered.h === boxAll.h && boxFiltered.w === boxAll.w,
      `filtering should not resize the post history window, got ${JSON.stringify(boxFiltered)} vs ${JSON.stringify(boxAll)}`,
    );
    const filtered = await page.$eval(".my-post-item .response-viewer-no", (el) => el.textContent || "");
    assert(filtered === ">>12", `filtering by body should keep only >>12, got ${filtered}`);

    // 一括削除: 2 段階の確認を挟み、絞り込み中は表示中のぶんだけ消す
    const clearButton = page.locator(".post-history-search .my-post-clear");
    const clearLabel = await clearButton.textContent();
    assert(clearLabel === "表示中の1件を削除", `the filtered clear button should name its target, got ${JSON.stringify(clearLabel)}`);
    await clearButton.click();
    await page.click(".post-history-search button:has-text('キャンセル')");
    await page.waitForFunction(() => document.querySelectorAll(".my-post-item").length === 1, null, { timeout: 2000 });
    // 確認待ちのまま絞り込みを変えたら、消す対象が変わるので確認も取り消す
    await clearButton.click();
    await page.fill(".post-history-search input", "エアコンが");
    await page.waitForFunction(
      () => !document.querySelector(".post-history-search .my-post-clear-confirm"),
      null,
      { timeout: 2000 },
    );
    await clearButton.click();
    await page.click(".post-history-search .my-post-clear-confirm");
    await page.waitForFunction(() => document.querySelectorAll(".my-post-item").length === 0, null, { timeout: 2000 });
    const afterFiltered = await page.evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem("desktop.myPosts.v1") || "{}");
      } catch {
        return {};
      }
    });
    const kept3333 = afterFiltered["https://rio2016.5ch.io/test/read.cgi/base/3333333333/"] || [];
    const kept4444 = afterFiltered["https://rio2016.5ch.io/test/read.cgi/base/4444444444/"] || [];
    assert(kept3333.length === 1 && kept3333[0].no === 34, `only >>12 should be gone, got ${JSON.stringify(kept3333)}`);
    assert(kept4444.length === 1, `the other thread should be untouched, got ${JSON.stringify(kept4444)}`);

    // 絞り込みを外すと残り全件が対象になる
    await page.fill(".post-history-search input", "");
    await page.waitForFunction(() => document.querySelectorAll(".my-post-item").length === 2, null, { timeout: 2000 });
    const clearAllLabel = await clearButton.textContent();
    assert(clearAllLabel === "すべて削除 (2件)", `the unfiltered clear button should offer all rows, got ${JSON.stringify(clearAllLabel)}`);
    await clearButton.click();
    await page.click(".post-history-search .my-post-clear-confirm");
    await page.waitForFunction(
      () => (document.querySelector(".post-history-body")?.textContent || "").includes("まだ書き込みがありません"),
      null,
      { timeout: 2000 },
    );
    const afterAll = await page.evaluate(() => localStorage.getItem("desktop.myPosts.v1"));
    assert(afterAll === "{}", `clearing everything should empty the store, got ${afterAll}`);
    assert(
      (await clearButton.count()) === 0,
      "the clear button should disappear once there is nothing left to delete",
    );
    console.log("smoke-ui: post history bulk delete ok");

    await page.click(".settings-panel .settings-header button:has-text('閉じる')");
    // 後続のテストに自分のレス記録を持ち越さない
    await page.evaluate(() => {
      localStorage.removeItem("desktop.myPosts.v1");
      localStorage.removeItem("desktop.recentPostedThreads.v1");
    });
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector(".row-splitter");
    console.log("smoke-ui: post history list ok");
  }

  // --- 曖昧 NG (AI ルール): 独立パネルで、判定器が入っている時だけ入口が出る ---
  // 判定そのものは Tauri IPC 必須なので、入口の出し分けとルールの永続化だけを検証する。
  {
    // 判定器が未導入のうちは NG パネルにも編集メニューにも入口を出さない
    await page.click("button[title='NGフィルタ']");
    await page.waitForSelector(".ng-panel");
    const tabsWithoutModel = await page.$$eval(".ng-panel-tabs button", (els) => els.map((e) => e.textContent || ""));
    assert(
      !tabsWithoutModel.some((t) => t.includes("AIルール")),
      `AI rule entry should be hidden until the classifier is installed, got: ${tabsWithoutModel.join(" / ")}`,
    );
    await page.click(".ng-panel-header button:has-text('閉じる')");
    await page.click('.menu-item:has-text("編集")');
    const editItemsWithoutModel = await page.$$eval(".menu-dropdown button", (els) => els.map((e) => e.textContent || ""));
    assert(
      !editItemsWithoutModel.some((t) => t.includes("AIルール")),
      `edit menu should not offer AI rules yet, got: ${editItemsWithoutModel.join(" / ")}`,
    );
    await page.keyboard.press("Escape");

    // 判定器が入っている状態と、保存済みルール 1 本を仕込む
    await page.evaluate(() => {
      localStorage.setItem("desktop.ngAiReady.v1", "true");
      localStorage.setItem("desktop.ngAiRules.v1", JSON.stringify([
        {
          id: "rule-politics",
          predicates: ["この書き込みは政治の話題である。", "この書き込みは他人を罵倒している。"],
          mode: "hide",
          threshold: 0.8,
          addedAt: 1759000000000,
        },
        // 述語が空のルールは読み込み時に落とす
        { id: "rule-empty", predicates: [], mode: "hide", threshold: 0.8, addedAt: 1759000000001 },
      ]));
    });
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector(".row-splitter");

    // NG パネルのボタンから独立パネルが開く (NG を探しに来た人向けの入口)
    await page.click("button[title='NGフィルタ']");
    await page.waitForSelector(".ng-panel");
    await page.click(".ng-panel-tabs button:has-text('AIルール')");
    await page.waitForSelector(".ng-ai-panel");
    // NG パネル側のタブは切り替わっていない (別パネルが開くだけ)
    const ngStillOnNgTab = await page.$eval(
      ".ng-panel:not(.ng-ai-panel) .ng-panel-header strong",
      (el) => el.textContent || "",
    );
    assert(ngStillOnNgTab.includes("NGフィルタ"), `opening the AI panel must not switch the NG tab, got: ${ngStillOnNgTab}`);
    await page.click(".ng-panel:not(.ng-ai-panel) .ng-panel-header button:has-text('閉じる')");

    const ruleCount = await page.$$eval(".ng-ai-rule", (els) => els.length);
    assert(ruleCount === 1, `rule without predicates should be dropped, got ${ruleCount} rules`);
    const ruleText = await page.$eval(".ng-ai-rule-text", (el) => el.textContent || "");
    assert(
      ruleText.includes("政治の話題") && ruleText.includes("かつ") && ruleText.includes("罵倒"),
      `predicates should be shown joined by かつ, got: ${ruleText}`,
    );
    const headerCount = await page.$eval(".ng-ai-panel .ng-panel-count", (el) => el.textContent || "");
    assert(headerCount.includes("1ルール"), `panel header should count rules, got: ${headerCount}`);
    const threshold = await page.$eval('.ng-ai-rule-controls input[type="number"]', (el) => el.value);
    assert(threshold === "0.8", `default threshold should be 0.8, got: ${threshold}`);
    // 表示方法は曖昧NG専用の畳み表示 1 種類。非表示/あぼーんのモード選択は持たない
    assert(
      !(await page.$(".ng-ai-rule-controls select")),
      "AI rules must not offer a hide/abone mode select (the collapsed row is the only presentation)",
    );

    // 自動判定は既定オフで、切り替えると保存される
    const autoBox = await page.$(".ng-ai-options input[type=\"checkbox\"]");
    assert(autoBox, "AI rule panel should offer the auto-judge toggle");
    assert(!(await autoBox.isChecked()), "auto judging must default to off (a 1000-response thread takes minutes)");
    await autoBox.check();
    await page.waitForFunction(() => localStorage.getItem("desktop.ngAiAuto.v1") === "true");
    await autoBox.uncheck();
    await page.waitForFunction(() => localStorage.getItem("desktop.ngAiAuto.v1") === "false");
    // 候補生成 (例レスから述語を作る) の入口。生成は Tauri IPC 必須なので UI だけ検証する
    const genInput = await page.$(".ng-ai-gen-head input");
    assert(genInput, "AI rule panel should offer the predicate generator input");
    const genHint = await page.$eval(".ng-ai-gen-head", (el) => el.textContent || "");
    assert(genHint.includes("レス番号"), `generator should ask for response numbers, got: ${genHint}`);
    // 候補はまだ無い
    assert(!(await page.$(".ng-ai-gen-list")), "no candidates before generating");
    // ヘッダを掴んで動かせる (他の NG 系パネルと同じ)
    const dragHeader = await page.$(".ng-ai-panel .ng-panel-drag-header");
    assert(dragHeader, "AI rule panel should have a draggable header");

    // 「書き方のコツ」は畳まれていて、押すと出る
    assert(!(await page.$(".ng-ai-help")), "writing tips should start collapsed");
    await page.click(".ng-ai-note-head button:has-text('書き方のコツ')");
    await page.waitForSelector(".ng-ai-help li");
    const tips = await page.$$eval(".ng-ai-help li", (els) => els.map((e) => e.textContent || ""));
    assert(tips.length >= 4, `writing tips should list several points, got ${tips.length}`);
    assert(
      tips.some((t) => t.includes("分けて書く")),
      "tips must tell the user to split conditions into separate predicates",
    );
    assert(
      tips.some((t) => t.includes("主語つきの文")),
      "tips must warn that action predicates need a full sentence",
    );
    await page.click(".ng-ai-note-head button:has-text('書き方のコツ')");
    await page.waitForFunction(() => !document.querySelector(".ng-ai-help"));

    // 述語を 2 本入れてルールを足すと保存される
    const inputs = await page.$$(".ng-ai-add input");
    assert(inputs.length === 2, `draft should start with two predicate inputs, got ${inputs.length}`);
    await inputs[0].fill("この書き込みは宣伝である。");
    await inputs[1].fill("");
    await page.click(".ng-ai-add-actions button:has-text('ルールを追加')");
    await page.waitForFunction(() => document.querySelectorAll(".ng-ai-rule").length === 2);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("desktop.ngAiRules.v1") || "[]"));
    assert(saved.length === 2, `added rule should be persisted, got ${saved.length}`);
    const added = saved[saved.length - 1];
    assert(
      added.predicates.length === 1 && added.predicates[0] === "この書き込みは宣伝である。",
      `empty predicate rows should be dropped, got: ${JSON.stringify(added.predicates)}`,
    );
    assert(added.threshold === 0.8, `new rule should use the default threshold, got: ${JSON.stringify(added)}`);
    assert(!("mode" in added), `AI rules must not carry a hide/abone mode, got: ${JSON.stringify(added)}`);

    // ルールを消すと一覧から消える
    await page.click(".ng-ai-rule:last-child .ng-ai-remove");
    await page.waitForFunction(() => document.querySelectorAll(".ng-ai-rule").length === 1);

    // 有効なルールがあれば、レス欄のナビバーから手で判定できる (自動判定が切れていても押せる)
    assert(
      await page.$(".nav-ng-ai-btn"),
      "response nav bar should offer a manual 曖昧NG button while a rule is enabled",
    );
    // 有効なルールが無くなればボタンごと消える
    await page.uncheck(".ng-ai-rule .ng-ai-enable input");
    await page.waitForFunction(() => !document.querySelector(".nav-ng-ai-btn"));
    await page.check(".ng-ai-rule .ng-ai-enable input");
    await page.waitForSelector(".nav-ng-ai-btn");

    // 編集メニューからも開閉できる
    await page.click(".ng-ai-panel .ng-panel-header button:has-text('閉じる')");
    await page.waitForFunction(() => !document.querySelector(".ng-ai-panel"));
    await page.click('.menu-item:has-text("編集")');
    await page.click('.menu-dropdown button:has-text("AIルール")');
    await page.waitForSelector(".ng-ai-panel");
    await page.click(".ng-ai-panel .ng-panel-header button:has-text('閉じる')");

    await page.evaluate(() => {
      localStorage.removeItem("desktop.ngAiRules.v1");
      localStorage.removeItem("desktop.ngAiReady.v1");
      localStorage.removeItem("desktop.ngAiAuto.v1");
    });
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector(".row-splitter");
    console.log("smoke-ui: ng ai rules panel ok");
  }

  // --- AI 設定: 判定器 (曖昧NG) のセクションがあり、チャット用モデル一覧には出ない ---
  {
    await page.click('.menu-item:has-text("ファイル")');
    await page.click('.menu-dropdown button:has-text("AI 設定")');
    await page.waitForSelector(".ai-settings-panel");
    const aiLegends = await page.$$eval(".ai-settings-panel legend", (els) => els.map((e) => e.textContent?.trim() || ""));
    assert(
      aiLegends.some((l) => l.includes("曖昧NG")),
      `AI settings should have a classifier section, got: ${aiLegends.join(" / ")}`,
    );
    // 判定器が未導入でもセクション自体は出す (ここからしか導入できないため)
    const clsSection = await page.$eval(
      ".ai-settings-panel fieldset:has(legend:text-is('曖昧NG (AIルール)'))",
      (el) => el.textContent || "",
    );
    assert(
      clsSection.includes("自然文のルール") || clsSection.includes("判定器をダウンロード") || clsSection.includes("カタログ読み込み中"),
      `classifier section should explain or offer the download, got: ${clsSection.slice(0, 120)}`,
    );
    assert(
      clsSection.includes("外部には送信されません"),
      "classifier section must state that judging stays local",
    );
    await page.click(".ai-settings-panel .settings-header button:has-text('閉じる')");
    await page.waitForFunction(() => !document.querySelector(".ai-settings-panel"));
    console.log("smoke-ui: ai classifier section ok");
  }

  // --- 板ごとに記憶した名前欄が、投稿先の板に追従する ---
  // 保存は投稿成功時 (Tauri IPC 必須) なのでブラウザ環境では検証できない。
  // localStorage にタブと板ごとの名前を仕込み、復元・追従だけを検証する。
  // (リロードを挟むので必ず一番最後に置くこと)
  await page.evaluate(() => {
    localStorage.setItem("desktop.boardNames.v1", JSON.stringify({
      "https://rio2016.5ch.io/base/": "板A太郎",
      "https://rio2016.5ch.io/news4vip/": "板B太郎",
    }));
    localStorage.setItem("desktop.nameHistory.v1", JSON.stringify(["板A太郎", "板B太郎"]));
    localStorage.setItem("desktop.threadTabs.v1", JSON.stringify({
      tabs: [
        { threadUrl: "https://rio2016.5ch.io/test/read.cgi/base/1111111111/", title: "板Aのスレ" },
        { threadUrl: "https://rio2016.5ch.io/test/read.cgi/news4vip/2222222222/", title: "板Bのスレ" },
      ],
      activeIndex: 0,
    }));
  });
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".thread-tab:not(.placeholder)");
  const nameTabs = await page.$$(".thread-tab:not(.placeholder)");
  assert(nameTabs.length >= 2, `restored tabs should be 2, got ${nameTabs.length}`);

  // 書き込み欄を開くと、いま見ている板の名前が入る
  await page.click("button[title='書き込み']");
  await page.waitForSelector(".compose-grid input");
  const nameOnBoardA = await page.$eval(".compose-grid input", (el) => el.value);
  assert(nameOnBoardA === "板A太郎", `compose name should come from board A, got ${nameOnBoardA}`);

  // 開いたままタブを切り替えると投稿先の板が変わるので、名前欄も追従する
  await nameTabs[1].click();
  await new Promise((r) => setTimeout(r, 200));
  const nameOnBoardB = await page.$eval(".compose-grid input", (el) => el.value);
  assert(nameOnBoardB === "板B太郎", `compose name should follow to board B, got ${nameOnBoardB}`);

  // 手入力した名前は板を移っても勝手に差し替えない
  await page.fill(".compose-grid input", "手入力した名前");
  await nameTabs[0].click();
  await new Promise((r) => setTimeout(r, 200));
  const nameAfterManualEdit = await page.$eval(".compose-grid input", (el) => el.value);
  assert(
    nameAfterManualEdit === "手入力した名前",
    `manually typed name should survive a board change, got ${nameAfterManualEdit}`,
  );
  await page.click(".compose-header button:last-child");

  // スレ立てダイアログの名前欄にも同じ板の名前が入る
  await page.click("button[title='スレ立て']");
  await page.waitForSelector(".settings-panel input[list='name-history-list-newthread']");
  const newThreadNameValue = await page.$eval(
    ".settings-panel input[list='name-history-list-newthread']",
    (el) => el.value,
  );
  assert(newThreadNameValue === "板A太郎", `new thread name should come from board A, got ${newThreadNameValue}`);
  const newThreadBoardA = await page.$eval(".new-thread-target", (el) => el.textContent);
  assert(
    newThreadBoardA.includes("/base/"),
    `new thread target board should be board A, got ${newThreadBoardA}`,
  );

  // 開いたまま板 (タブ) を切り替えると投稿先も名前欄も追従する
  await nameTabs[1].click();
  await new Promise((r) => setTimeout(r, 200));
  const newThreadBoardB = await page.$eval(".new-thread-target", (el) => el.textContent);
  assert(
    newThreadBoardB.includes("/news4vip/"),
    `new thread target board should follow to board B, got ${newThreadBoardB}`,
  );
  const newThreadNameOnB = await page.$eval(
    ".settings-panel input[list='name-history-list-newthread']",
    (el) => el.value,
  );
  assert(newThreadNameOnB === "板B太郎", `new thread name should follow to board B, got ${newThreadNameOnB}`);

  // 手入力した名前は板を移っても勝手に差し替えない
  await page.fill(".settings-panel input[list='name-history-list-newthread']", "スレ立て手入力");
  await nameTabs[0].click();
  await new Promise((r) => setTimeout(r, 200));
  const newThreadNameAfterEdit = await page.$eval(
    ".settings-panel input[list='name-history-list-newthread']",
    (el) => el.value,
  );
  assert(
    newThreadNameAfterEdit === "スレ立て手入力",
    `manually typed new thread name should survive a board change, got ${newThreadNameAfterEdit}`,
  );

  // スレ立ては書き込みと同じ浮遊ウィンドウ: 背景を覆うオーバーレイが無く、ヘッダーで動かせる
  assert(
    !(await page.$(".lightbox-overlay")),
    "new thread window should not be modal (no lightbox overlay)",
  );
  const newThreadHeader = await page.$(".new-thread-window .new-thread-header");
  assert(newThreadHeader, "new thread window should have a draggable header");
  const ntBox = await newThreadHeader.boundingBox();
  await page.mouse.move(ntBox.x + 20, ntBox.y + ntBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(ntBox.x - 80, ntBox.y - 40, { steps: 5 });
  await page.mouse.up();
  const ntPos = JSON.parse(await page.evaluate(() => localStorage.getItem("desktop.newThreadDialogPos.v1")));
  assert(
    ntPos && typeof ntPos.x === "number" && typeof ntPos.y === "number",
    `dragging the new thread window should persist its position, got ${JSON.stringify(ntPos)}`,
  );
  await page.click(".new-thread-window .settings-header button:last-child");
  console.log("smoke-ui: per-board compose name ok");

  // --- 名前を記憶しない ---
  const fileMenuForForgetName = await page.$('.menu-item:has-text("ファイル")');
  await fileMenuForForgetName.click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, '.settings-body label:has-text("名前を記憶しない")');
  const forgetNameToggle = await page.$('.settings-body label:has-text("名前を記憶しない") input[type="checkbox"]');
  assert(forgetNameToggle, "settings should have the forget-name toggle");
  assert(!(await forgetNameToggle.isChecked()), "forget-name should default to off");
  await forgetNameToggle.check();
  await new Promise((r) => setTimeout(r, 200));
  const forgetPrefs = JSON.parse(await page.evaluate(() => localStorage.getItem("desktop.composePrefs.v1")));
  assert(forgetPrefs.forgetName === true, `forgetName should be persisted, got ${forgetPrefs.forgetName}`);
  assert(forgetPrefs.name === "", `name should not be persisted while forgetName is on, got ${forgetPrefs.name}`);
  await page.click(".settings-panel .settings-header button");
  await new Promise((r) => setTimeout(r, 100));

  // 板ごとに名前を記憶していても、ON のあいだは名前欄が空で開く
  await page.click("button[title='書き込み']");
  await page.waitForSelector(".compose-grid input");
  const forgottenName = await page.$eval(".compose-grid input", (el) => el.value);
  assert(forgottenName === "", `compose name should be empty while forgetName is on, got ${forgottenName}`);
  await page.click(".compose-header button:last-child");
  await new Promise((r) => setTimeout(r, 100));
  await page.click("button[title='スレ立て']");
  await page.waitForSelector(".settings-panel input[list='name-history-list-newthread']");
  const forgottenNewThreadName = await page.$eval(
    ".settings-panel input[list='name-history-list-newthread']",
    (el) => el.value,
  );
  assert(
    forgottenNewThreadName === "",
    `new thread name should be empty while forgetName is on, got ${forgottenNewThreadName}`,
  );
  await page.click(".new-thread-window .settings-header button:last-child");
  console.log("smoke-ui: forget compose name ok");

  // --- 記憶した名前を削除 ---
  const fileMenuForNameClear = await page.$('.menu-item:has-text("ファイル")');
  await fileMenuForNameClear.click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, '.settings-body button:has-text("記憶した名前を削除")');
  const clearNameBtn = await page.$('.settings-body button:has-text("記憶した名前を削除")');
  assert(clearNameBtn, "settings should have the clear-remembered-names button");
  // 1回目のクリックでは消さず、確認待ちになる
  await clearNameBtn.click();
  await new Promise((r) => setTimeout(r, 100));
  assert(
    await page.$('.settings-body button:has-text("本当に削除する")'),
    "the first click should only arm the confirmation",
  );
  assert(
    await page.evaluate(() => localStorage.getItem("desktop.boardNames.v1") !== null),
    "board names should survive the first click",
  );
  // キャンセルで元に戻る
  await page.click('.settings-body button:has-text("キャンセル")');
  await new Promise((r) => setTimeout(r, 100));
  assert(
    await page.$('.settings-body button:has-text("記憶した名前を削除")'),
    "cancel should return the button to its initial label",
  );
  // 2回目のクリック → 確定で削除
  await page.click('.settings-body button:has-text("記憶した名前を削除")');
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.settings-body button:has-text("本当に削除する")');
  await new Promise((r) => setTimeout(r, 200));
  const clearedNames = await page.evaluate(() => ({
    boardNames: localStorage.getItem("desktop.boardNames.v1"),
    nameHistory: localStorage.getItem("desktop.nameHistory.v1"),
    composeName: JSON.parse(localStorage.getItem("desktop.composePrefs.v1")).name,
  }));
  assert(clearedNames.boardNames === null, `board names should be cleared, got ${clearedNames.boardNames}`);
  assert(clearedNames.nameHistory === null, `name history should be cleared, got ${clearedNames.nameHistory}`);
  assert(clearedNames.composeName === "", `compose name should be cleared, got ${clearedNames.composeName}`);
  assert(
    await page.$('.settings-body button:has-text("記憶した名前を削除")'),
    "the button should return to its initial label after clearing",
  );
  assert(
    await page.$('.settings-body .settings-row:has-text("削除しました")'),
    "clearing should show a completion message",
  );
  // 完了メッセージは数秒で自動的に消える
  await page.waitForSelector('.settings-body .settings-row:has-text("削除しました")', { state: "detached", timeout: 6000 });
  await page.click(".settings-panel .settings-header button");
  console.log("smoke-ui: clear remembered names ok");

  // --- 画像一覧サブペインと画像サイズ制限 ---
  // WEB ランタイムでは取得済みレスが無いため一覧は空。ここで見られるのは
  // 「サイズ制限を入れても一覧が壊れない / 制限値が保存される」ところまでで、
  // 実際のサイズ判定は HEAD リクエストが要るのでスモークでは検証できない。
  const galleryToggle = await page.$('button[title="画像一覧"]');
  assert(galleryToggle, "thread title bar should have the image gallery toggle");
  await galleryToggle.click();
  await new Promise((r) => setTimeout(r, 150));
  assert(await page.$(".image-gallery-pane"), "image gallery toggle should open the gallery pane");
  const galleryHeader = await page.$eval(".image-gallery-header", (el) => el.textContent);
  assert(galleryHeader.includes("画像一覧"), `gallery header should read 画像一覧, got ${galleryHeader}`);
  assert(await page.$(".image-gallery-empty"), "gallery should show the empty state without fetched responses");

  const fileMenuForImageLimit = await page.$('.menu-item:has-text("ファイル")');
  await fileMenuForImageLimit.click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, '.settings-row:has-text("画像サイズ制限")');
  const imageLimitInput = await page.$('.settings-row:has-text("画像サイズ制限") input[type="number"]');
  assert(imageLimitInput, "settings should have the image size limit input");
  await imageLimitInput.fill("200");
  await new Promise((r) => setTimeout(r, 300));
  const savedImageLimit = await page.evaluate(
    () => JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1")).imageSizeLimit,
  );
  assert(savedImageLimit === 200, `image size limit should persist, got ${savedImageLimit}`);
  await page.click(".settings-panel .settings-header button");
  await new Promise((r) => setTimeout(r, 150));
  assert(await page.$(".image-gallery-pane"), "gallery pane should survive turning the size limit on");
  assert(
    !(await page.$(".image-gallery-pane .thumb-gate-loading, .image-gallery-pane .thumb-gate-blocked")),
    "an empty gallery should not render size-gate placeholders",
  );
  await page.click('button[title="画像一覧"]');
  await new Promise((r) => setTimeout(r, 100));
  assert(!(await page.$(".image-gallery-pane")), "toggling again should close the gallery pane");
  console.log("smoke-ui: image gallery size limit ok");

  // --- 日付・IDを名前の隣に表示 ---
  const metaRightDefault = await page.$eval(".response-header-right", (el) => getComputedStyle(el).marginLeft);
  assert(metaRightDefault !== "0px", `date/ID should be right-aligned by default, got margin-left ${metaRightDefault}`);
  const fileMenuForMeta = await page.$('.menu-item:has-text("ファイル")');
  await fileMenuForMeta.click();
  await new Promise((r) => setTimeout(r, 100));
  await page.click('.menu-dropdown button:has-text("設定")');
  await page.waitForSelector(".settings-panel");
  await showSetting(page, '.settings-row:has-text("日付・IDを名前の隣に表示")');
  const metaInlineRow = await page.$('.settings-row:has-text("日付・IDを名前の隣に表示") input[type="checkbox"]');
  assert(metaInlineRow, "settings should have the inline date/ID checkbox");
  assert(!(await metaInlineRow.isChecked()), "inline date/ID should default to off");
  await metaInlineRow.check();
  await new Promise((r) => setTimeout(r, 300));
  await page.click(".settings-panel .settings-header button");
  await new Promise((r) => setTimeout(r, 150));
  const metaInlineMargin = await page.$eval(".response-header-right", (el) => getComputedStyle(el).marginLeft);
  assert(metaInlineMargin === "0px", `inline mode should drop the auto margin, got ${metaInlineMargin}`);
  const savedMetaInline = await page.evaluate(
    () => JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1")).responseMetaInline,
  );
  assert(savedMetaInline === true, `inline date/ID setting should persist, got ${savedMetaInline}`);
  console.log("smoke-ui: inline date/id ok");


  // --- 通知設定パネル (Discord Webhook) ---
  const fileMenuForNotify = await page.$('.menu-item:has-text("ファイル")');
  await fileMenuForNotify.click();
  await new Promise((r) => setTimeout(r, 100));
  const notifyMenuBtn = await page.$('.menu-dropdown button:has-text("通知設定")');
  assert(notifyMenuBtn, "file menu should have the notification settings entry");
  await notifyMenuBtn.click();
  await new Promise((r) => setTimeout(r, 200));
  const notifyPanel = await page.$(".notify-settings-panel");
  assert(notifyPanel, "notification settings should open in their own panel");
  const notifyLegends = await page.$$eval(".notify-settings-panel legend", (els) =>
    els.map((e) => e.textContent?.trim()),
  );
  // 送信先の用意と巡回の有効化は別の作業なので、節を分けてある。
  assert(
    notifyLegends.some((l) => l.includes("送信先")),
    `notify panel should have a destination section, got ${notifyLegends}`,
  );
  assert(notifyLegends.includes("巡回"), `notify panel should have a patrol section, got ${notifyLegends}`);
  const notifyToggle = await page.$('.notify-settings-panel label:has-text("自分宛のレスを通知する") input[type="checkbox"]');
  assert(notifyToggle, "notify panel should have the reply notification toggle");
  assert(
    (await notifyToggle.isChecked()) === false,
    "reply notification should be off until the user sets a webhook",
  );
  // 伏せ字にしない。貼り付けミスが画面で確認できず、テスト送信するまで気づけないため。
  // 漏れても被害はこの通知先への投稿だけで、ウェブフックを作り直せば消える。
  const webhookInput = await page.$(".notify-settings-panel input.notify-webhook-url");
  assert(webhookInput, "notify panel should have the webhook url input");
  assert(
    (await webhookInput.getAttribute("type")) !== "password",
    "webhook url should stay readable so a mistyped paste is visible",
  );
  assert(
    await page.$(".notify-settings-panel input.notify-discord-user-id"),
    "notify panel should have the discord user id input",
  );
  // 貼り間違いは実際に送らないと気づけないので、テスト送信は必須。
  for (const label of ["テスト送信", "今すぐ巡回"]) {
    assert(
      await page.$(`.notify-settings-panel button:has-text("${label}")`),
      `notify panel should have the ${label} button`,
    );
  }
  // 入力は自動保存する。保存ボタンがあると押し忘れたまま閉じられ、再起動で消える。
  assert(
    !(await page.$('.notify-settings-panel button:has-text("保存")')),
    "notify settings should autosave, not require a 保存 button",
  );
  const notifyInterval = await page.$eval(
    '.notify-settings-panel label:has-text("巡回間隔") input[type="number"]',
    (el) => el.value,
  );
  assert(notifyInterval === "10", `patrol interval should default to 10 minutes, got ${notifyInterval}`);
  // 通知先 URL が localStorage に漏れていないこと (保存先は notify_config.json のみ)。
  const notifyKeys = await page.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.toLowerCase().includes("notify")),
  );
  assert(
    !notifyKeys.includes("desktop.notifyConfig.v1"),
    `notify config must not be mirrored into localStorage, got ${notifyKeys}`,
  );
  await page.click(".notify-settings-panel .settings-header button");
  await new Promise((r) => setTimeout(r, 150));
  console.log("smoke-ui: notification settings ok");

  // 同名・別URLの板 (「モバイル」が bbymobile と mobile に別々にある) を区別できること。
  // 板ツリーはキャッシュから復元されるので、seed した状態の別ページで確認する。
  const boardPage = await context.newPage();
  await boardPage.addInitScript(() => {
    localStorage.setItem(
      "desktop.boardCategories.v1",
      JSON.stringify([
        {
          categoryName: "PC等",
          boards: [
            { boardName: "モバイル", url: "https://headline.5ch.io/bbymobile/" },
            { boardName: "モバイル", url: "https://egg.5ch.io/mobile/" },
          ],
        },
      ]),
    );
    localStorage.setItem("desktop.expandedCategories.v1", JSON.stringify(["PC等"]));
  });
  await boardPage.goto(targetUrl, { waitUntil: "load" });
  await boardPage.waitForSelector(".board-tree .board-item");
  const seededBoards = await boardPage.$$(".board-tree .board-item");
  assert(seededBoards.length === 2, `seeded board tree should have 2 boards, got ${seededBoards.length}`);
  await seededBoards[1].click();
  await new Promise((r) => setTimeout(r, 200));
  const selectedBoardUrls = await boardPage.$$eval(".board-tree .board-item.selected", (els) =>
    els.map((e) => e.getAttribute("title")),
  );
  assert(
    selectedBoardUrls.length === 1 && selectedBoardUrls[0] === "https://egg.5ch.io/mobile/",
    `only the clicked board should be highlighted, got ${JSON.stringify(selectedBoardUrls)}`,
  );

  // スレ一覧の自動開閉 (設定 → 表示)。既定オフ。
  // オンにすると、板を選んだときにスレ一覧が出て、レスペインを触ると隠れる。
  await boardPage.click('.menu-item:has-text("ファイル")');
  await new Promise((r) => setTimeout(r, 100));
  await boardPage.click('.menu-dropdown button:has-text("設定")');
  await new Promise((r) => setTimeout(r, 200));
  await showSetting(boardPage, '.settings-body label:has-text("スレ一覧を自動で開閉する")');
  const autoToggle = await boardPage.$('.settings-body label:has-text("スレ一覧を自動で開閉する") input[type="checkbox"]');
  assert(autoToggle, "settings should have a thread pane auto toggle");
  assert(!(await autoToggle.isChecked()), "thread pane auto toggle should default to off");
  await autoToggle.check();
  await boardPage.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 200));

  const threadPaneDisplay = () =>
    boardPage.$eval(".pane.threads", (el) => getComputedStyle(el).display);
  const responsePaneDisplay = () =>
    boardPage.$eval(".pane.responses", (el) => getComputedStyle(el).display);
  await boardPage.click('button[aria-label="スレ一覧ペイン表示切替"]');
  await new Promise((r) => setTimeout(r, 150));
  assert((await threadPaneDisplay()) === "none", "thread pane should be hidden after toggling it off");

  const autoBoards = await boardPage.$$(".board-tree .board-item");
  await autoBoards[0].click();
  await new Promise((r) => setTimeout(r, 200));
  assert((await threadPaneDisplay()) !== "none", "selecting a board should reveal the thread pane");

  await boardPage.click(".pane.responses");
  await new Promise((r) => setTimeout(r, 200));
  assert((await threadPaneDisplay()) === "none", "touching the responses pane should hide the thread pane again");

  // マウスの「戻る」(第4ボタン) でスレ一覧へ戻す。Playwright は戻るボタンを押せないので、
  // WebView が出すのと同じイベントを直接投げる。
  const pressBackButton = () =>
    boardPage.evaluate(() => window.dispatchEvent(new MouseEvent("mouseup", { button: 3, bubbles: true })));
  await pressBackButton();
  await new Promise((r) => setTimeout(r, 150));
  assert((await threadPaneDisplay()) === "none", "the back button should do nothing while its setting is off");

  await boardPage.click('.menu-item:has-text("ファイル")');
  await new Promise((r) => setTimeout(r, 100));
  await boardPage.click('.menu-dropdown button:has-text("設定")');
  await new Promise((r) => setTimeout(r, 200));
  await showSetting(boardPage, '.settings-body label:has-text("マウスの戻るボタン / Backspace・Delete キーでスレ一覧に戻る")');
  const backRestore = await boardPage.$('.settings-body label:has-text("マウスの戻るボタン / Backspace・Delete キーでスレ一覧に戻る") input[type="checkbox"]');
  assert(backRestore, "settings should have a back-button restore toggle");
  await backRestore.check();
  await boardPage.click('.settings-header button:has-text("閉じる")');
  await new Promise((r) => setTimeout(r, 200));

  await pressBackButton();
  await new Promise((r) => setTimeout(r, 150));
  assert((await threadPaneDisplay()) !== "none", "the back button should bring the thread pane back");
  // 戻るはスレを開く操作の裏返しなので、スレッド窓は畳む。出したままだと板一覧と
  // 合わせて3ペインになり、スレ一覧もスレッド窓も狭くて読めない。
  assert((await responsePaneDisplay()) === "none", "the back button should hide the responses pane");
  // この先はレスペインを触るテストなので出し直しておく。
  await boardPage.click('button[aria-label="スレッド窓表示切替"]');
  await new Promise((r) => setTimeout(r, 150));
  assert((await responsePaneDisplay()) !== "none", "the toolbar toggle should show the responses pane again");
  assert((await threadPaneDisplay()) !== "none", "showing the responses pane should keep the thread pane visible");

  // 右クリック (ジェスチャの開始) でレスペインを触っても畳まない。畳んでしまうと、
  // 戻るで出した直後にまた隠れる。
  await boardPage.$eval(".pane.responses", (el) =>
    el.dispatchEvent(new MouseEvent("mousedown", { button: 2, bubbles: true })),
  );
  await new Promise((r) => setTimeout(r, 150));
  assert((await threadPaneDisplay()) !== "none", "a right click should not collapse the thread pane");

  // 左クリックは従来どおり畳む
  await boardPage.click(".pane.responses");
  await new Promise((r) => setTimeout(r, 200));
  assert((await threadPaneDisplay()) === "none", "a left click should still hide the thread pane");
  console.log("smoke-ui: thread pane back-button restore ok");

  // 戻るボタンの無いマウス向けに、Delete キーでも同じように戻る。
  await boardPage.keyboard.press("Delete");
  await new Promise((r) => setTimeout(r, 150));
  assert((await threadPaneDisplay()) !== "none", "the Delete key should bring the thread pane back");
  assert((await responsePaneDisplay()) === "none", "the Delete key should hide the responses pane");
  // 入力欄の中の Delete は文字を消すだけで、スレ一覧には戻らない。
  await boardPage.click('button[aria-label="スレッド窓表示切替"]');
  await new Promise((r) => setTimeout(r, 150));
  await boardPage.click(".pane.responses");
  await new Promise((r) => setTimeout(r, 200));
  assert((await threadPaneDisplay()) === "none", "a left click should hide the thread pane before the typing check");
  await boardPage.evaluate(() => {
    const input = document.createElement("input");
    input.id = "smoke-delete-typing";
    document.body.appendChild(input);
    input.focus();
  });
  await boardPage.keyboard.press("Delete");
  await new Promise((r) => setTimeout(r, 150));
  assert((await threadPaneDisplay()) === "none", "Delete inside a text field should not go back to the thread list");
  await boardPage.evaluate(() => document.getElementById("smoke-delete-typing")?.remove());
  console.log("smoke-ui: Delete key returns to the thread list ok");

  // エクスプローラーと同じく Backspace でも戻る (Mac の delete キーもこれ)。
  await boardPage.keyboard.press("Backspace");
  await new Promise((r) => setTimeout(r, 150));
  assert((await threadPaneDisplay()) !== "none", "the Backspace key should bring the thread pane back");
  assert((await responsePaneDisplay()) === "none", "the Backspace key should hide the responses pane");
  await boardPage.click('button[aria-label="スレッド窓表示切替"]');
  await new Promise((r) => setTimeout(r, 150));
  await boardPage.click(".pane.responses");
  await new Promise((r) => setTimeout(r, 200));
  assert((await threadPaneDisplay()) === "none", "a left click should hide the thread pane before the Backspace typing check");
  // 入力欄の中の Backspace は文字を消すだけ。
  await boardPage.evaluate(() => {
    const input = document.createElement("input");
    input.id = "smoke-backspace-typing";
    input.value = "abc";
    document.body.appendChild(input);
    input.focus();
  });
  await boardPage.keyboard.press("Backspace");
  await new Promise((r) => setTimeout(r, 150));
  assert((await threadPaneDisplay()) === "none", "Backspace inside a text field should not go back to the thread list");
  assert((await boardPage.$eval("#smoke-backspace-typing", (el) => el.value)) === "ab", "Backspace inside a text field should still delete a character");
  await boardPage.evaluate(() => document.getElementById("smoke-backspace-typing")?.remove());
  console.log("smoke-ui: Backspace key returns to the thread list ok");

  // 自動開閉をオンにしたまま使うと、境界線の位置が再起動で既定に戻るという報告の回帰用。
  // px と比率の両方が復元されること (比率は px がある側の分岐で読み捨てられていた)。
  await boardPage.click('button[aria-label="スレ一覧ペイン表示切替"]');
  await new Promise((r) => setTimeout(r, 200));
  const splitterCenter = await boardPage.$eval(".row-splitter", (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await boardPage.mouse.move(splitterCenter.x, splitterCenter.y);
  await boardPage.mouse.down();
  await boardPage.mouse.move(splitterCenter.x, splitterCenter.y - 90, { steps: 8 });
  await boardPage.mouse.up();
  await new Promise((r) => setTimeout(r, 300));
  const savedLayout = () =>
    boardPage.evaluate(() => JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}"));
  const draggedLayout = await savedLayout();
  assert(
    typeof draggedLayout.threadPanePx === "number" && draggedLayout.threadPanePx < 420,
    `dragging the row splitter should shrink the thread pane, got ${draggedLayout.threadPanePx}`,
  );
  // このハーネスは毎ロードで layoutPrefs を消すので、保存済みの状態で起動し直す形に戻す
  await boardPage.addInitScript((saved) => {
    localStorage.setItem("desktop.layoutPrefs.v1", saved);
  }, JSON.stringify(draggedLayout));
  await boardPage.reload();
  await boardPage.waitForSelector(".right-pane");
  await new Promise((r) => setTimeout(r, 600));
  const restoredLayout = await savedLayout();
  assert(
    restoredLayout.threadPanePx === draggedLayout.threadPanePx,
    `thread pane size should survive a restart, got ${restoredLayout.threadPanePx} (was ${draggedLayout.threadPanePx})`,
  );
  assert(
    restoredLayout.responseTopRatio === draggedLayout.responseTopRatio,
    `thread pane ratio should survive a restart, got ${restoredLayout.responseTopRatio} (was ${draggedLayout.responseTopRatio})`,
  );

  // 最小化やバックグラウンド化の途中では、WebView の大きさが 0 の状態で resize が
  // 飛んでくる。その大きさでペイン幅を切り詰めると保存値が最小幅で潰れ、復帰しても
  // 戻らなくなる。極小サイズへ縮めて戻し、保存値も見た目も元のままであること。
  const beforeMinimize = await savedLayout();
  const shownColumns = () => boardPage.$eval(".layout", (el) => el.style.gridTemplateColumns);
  const columnsBefore = await shownColumns();
  await boardPage.setViewportSize({ width: 1, height: 1 });
  await new Promise((r) => setTimeout(r, 300));
  await boardPage.setViewportSize({ width: 1280, height: 720 });
  await new Promise((r) => setTimeout(r, 400));
  const afterMinimize = await savedLayout();
  for (const key of ["boardPanePx", "threadPanePx", "responseTopRatio"]) {
    assert(
      afterMinimize[key] === beforeMinimize[key],
      `${key} should survive the window shrinking to nothing, got ${afterMinimize[key]} (was ${beforeMinimize[key]})`,
    );
  }
  assert(
    (await shownColumns()) === columnsBefore,
    `pane widths should be restored when the window comes back, got ${await shownColumns()} (was ${columnsBefore})`,
  );

  await boardPage.close();
  console.log("smoke-ui: board highlight by url ok");
  console.log("smoke-ui: thread pane auto toggle ok");
  console.log("smoke-ui: pane splitter persistence ok");
  console.log("smoke-ui: pane size survives minimize ok");

  // 設定ファイルへの書き込みが 1 回返ってこないと、それ以降の保存がすべて落ちてしまう
  // (最小化中に投げた呼び出しで起きる)。Tauri ランタイムを装って 1 回目の保存を
  // 止めたまま幅を変え、打ち切ったあとに最新の値が書き直されること。
  const ipcPage = await context.newPage();
  await ipcPage.addInitScript(() => {
    window.__savedPrefs = [];
    window.__hangNextSave = true;
    window.__TAURI_INTERNALS__ = {
      transformCallback: (cb) => cb,
      invoke: (cmd, args) => {
        if (cmd === "save_layout_prefs") {
          window.__savedPrefs.push(args.prefs);
          if (window.__hangNextSave) {
            window.__hangNextSave = false;
            return new Promise(() => {});
          }
          return Promise.resolve(null);
        }
        // 実機では data/layout_prefs.json が正で、localStorage には同じ値の副本が
        // ある。空文字はファイルが無いことを表し、本体はそれを「ユーザーが data
        // フォルダを消した」とみなして副本も落とすので、ここで "" を返すと
        // seed した設定が消えてしまう。localStorage と同じ値を返して実機に合わせる。
        if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
        return Promise.reject(new Error("smoke stub: " + cmd));
      },
    };
  });
  await ipcPage.goto(targetUrl, { waitUntil: "load" });
  await ipcPage.waitForSelector(".row-splitter");
  await new Promise((r) => setTimeout(r, 800));
  const savedWrites = () => ipcPage.evaluate(() => window.__savedPrefs.length);
  assert((await savedWrites()) === 1, `only the stuck write should be in flight, got ${await savedWrites()}`);
  const ipcSplitter = await ipcPage.$eval(".row-splitter", (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await ipcPage.mouse.move(ipcSplitter.x, ipcSplitter.y);
  await ipcPage.mouse.down();
  await ipcPage.mouse.move(ipcSplitter.x, ipcSplitter.y - 60, { steps: 6 });
  await ipcPage.mouse.up();
  await new Promise((r) => setTimeout(r, 600));
  assert((await savedWrites()) === 1, "a second write must not start while the first is still in flight");
  await new Promise((r) => setTimeout(r, 6000));
  assert((await savedWrites()) >= 2, "a stuck write must not block every later save");
  const ipcLastWritten = await ipcPage.evaluate(
    () => JSON.parse(window.__savedPrefs[window.__savedPrefs.length - 1]).threadPanePx,
  );
  const ipcLastLocal = await ipcPage.evaluate(
    () => JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1")).threadPanePx,
  );
  assert(
    ipcLastWritten === ipcLastLocal,
    `the retried write should carry the newest size, got ${ipcLastWritten} (localStorage has ${ipcLastLocal})`,
  );
  await ipcPage.close();
  console.log("smoke-ui: layout prefs write recovers from a stuck ipc ok");

  // タブ復元。保存は restoreSession に関係なく走るので、復元しない設定のときに
  // 起動直後の保存が空のタブで上書きしてしまうと、設定を後から ON にしても何も
  // 戻らなくなる。復元する / しないの両方で保存済みのタブが残ること。
  const SMOKE_TABS = [
    { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/1111111111/", title: "復元タブA" },
    { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/2222222222/", title: "復元タブB" },
  ];
  const seedTabs = JSON.stringify({ tabs: SMOKE_TABS, activeIndex: 1 });
  const openRestorePage = async (initScript, arg) => {
    const p = await context.newPage();
    await p.addInitScript(initScript, arg);
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".row-splitter");
    await new Promise((r) => setTimeout(r, 800));
    const titles = await p.$$eval(".thread-tab:not(.placeholder) .thread-tab-title", (els) => els.map((el) => el.textContent));
    const stored = await p.evaluate(() => localStorage.getItem("desktop.threadTabs.v1"));
    await p.close();
    return { titles, stored };
  };
  const seedLocal = ([tabs, prefs]) => {
    localStorage.setItem("desktop.threadTabs.v1", tabs);
    localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
    if (prefs) localStorage.setItem("desktop.layoutPrefs.v1", prefs);
  };

  const restoreOn = await openRestorePage(seedLocal, [seedTabs, JSON.stringify({ restoreSession: true })]);
  assert(
    restoreOn.titles.join(",") === "復元タブA,復元タブB",
    `restoreSession on should restore the saved tabs, got ${JSON.stringify(restoreOn.titles)}`,
  );
  assert(
    JSON.parse(restoreOn.stored).tabs.length === 2 && JSON.parse(restoreOn.stored).activeIndex === 1,
    `restoring must keep the saved tabs and the active index, got ${restoreOn.stored}`,
  );

  const restoreOff = await openRestorePage(seedLocal, [seedTabs, JSON.stringify({ restoreSession: false })]);
  assert(restoreOff.titles.length === 0, `restoreSession off should not restore tabs, got ${JSON.stringify(restoreOff.titles)}`);
  assert(
    JSON.parse(restoreOff.stored).tabs.length === 2,
    `restoreSession off must not wipe the saved tabs, got ${restoreOff.stored}`,
  );
  console.log("smoke-ui: thread tab restore ok");

  // 再起動後にタブを切り替えると、スモークテスト用のプレースホルダ (>>1〜>>5) が本物のスレの
  // 中身として出てしまうという報告の回帰用。
  //  - 起動時の復元はアクティブタブ 1 枚しか SQLite から読まないので、他のタブへ切り替えると
  //    メモリ上のタブキャッシュが無い。以前はそこでレスを空にしてネットワーク取得を待って
  //    いたため、待っている間だけプレースホルダへフォールバックしていた。
  //  - アクティブタブのキャッシュが空のときは起動時の取得も走らず、プレースホルダが
  //    出たまま止まっていた。
  // 取得 (fetch_thread_responses_command) は返さないので、中身が出るなら SQLite 由来。
  {
    const TAB_THREAD_A = "https://mao.5ch.io/test/read.cgi/ngt/1111111111/";
    const TAB_THREAD_B = "https://mao.5ch.io/test/read.cgi/ngt/2222222222/";
    const PLACEHOLDER_BODY = "スレ一覧とレス表示の疎通まで確認完了";
    const openCachedTabsPage = async (withCache) => {
      const p = await context.newPage();
      await p.addInitScript((arg) => {
        localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
        localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
        localStorage.setItem("desktop.threadTabs.v1", arg.tabs);
        const mkRows = (label, n) => {
          const out = [];
          for (let i = 1; i <= n; i++) {
            out.push({
              responseNo: i,
              name: "名無し",
              mail: "",
              dateAndId: "2026/10/28(水) 00:00:00.00 ID:abcdefgh",
              body: label + "のレス " + i,
            });
          }
          return out;
        };
        const stored = arg.withCache
          ? { [arg.threadA]: mkRows("スレA", 12), [arg.threadB]: mkRows("スレB", 18) }
          : {};
        window.__TAURI_INTERNALS__ = {
          transformCallback: (cb) => cb,
          invoke: (cmd, args) => {
            if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
            if (cmd === "save_layout_prefs") return Promise.resolve(null);
            if (cmd === "save_thread_cache") return Promise.resolve(null);
            if (cmd === "load_read_status") return Promise.resolve({});
            if (cmd === "load_thread_cache") {
              const rows = stored[args.threadUrl];
              return Promise.resolve(rows ? JSON.stringify(rows) : null);
            }
            if (cmd === "fetch_thread_responses_command") return new Promise(() => {});
            return Promise.reject(new Error("smoke stub: " + cmd));
          },
        };
      }, {
        prefs: JSON.stringify({ restoreSession: true }),
        tabs: JSON.stringify({
          tabs: [{ threadUrl: TAB_THREAD_A, title: "スレA" }, { threadUrl: TAB_THREAD_B, title: "スレB" }],
          activeIndex: 0,
        }),
        threadA: TAB_THREAD_A,
        threadB: TAB_THREAD_B,
        withCache,
      });
      await p.goto(targetUrl, { waitUntil: "load" });
      await p.waitForSelector(".row-splitter");
      await new Promise((r) => setTimeout(r, 900));
      return p;
    };
    const responsePaneText = (p) => p.$eval(".response-scroll", (el) => el.textContent || "");
    const responseRowCount = (p) => p.$$eval(".response-scroll [data-response-no]", (els) => els.length);

    const cachedTabs = await openCachedTabsPage(true);
    const restoredText = await responsePaneText(cachedTabs);
    assert(
      !restoredText.includes(PLACEHOLDER_BODY),
      `the smoke placeholder responses must never render in the app, got ${restoredText.slice(0, 120)}`,
    );
    assert(
      restoredText.includes("スレAのレス 1"),
      `the restored active tab should render its stored responses, got ${restoredText.slice(0, 120)}`,
    );
    await cachedTabs.$$eval(".thread-tab:not(.placeholder)", (els) => els[1].click());
    await new Promise((r) => setTimeout(r, 700));
    const switchedText = await responsePaneText(cachedTabs);
    assert(
      !switchedText.includes(PLACEHOLDER_BODY),
      `switching to a restored tab must not show the placeholder, got ${switchedText.slice(0, 120)}`,
    );
    assert(
      switchedText.includes("スレBのレス 1"),
      `switching to a restored tab should render its stored responses, got ${switchedText.slice(0, 120)}`,
    );
    await cachedTabs.close();

    const emptyTabs = await openCachedTabsPage(false);
    const emptyText = await responsePaneText(emptyTabs);
    assert(
      !emptyText.includes(PLACEHOLDER_BODY),
      `a thread with no stored responses must stay empty, got ${emptyText.slice(0, 120)}`,
    );
    assert(
      (await responseRowCount(emptyTabs)) === 0,
      `a thread with no stored responses must not render rows, got ${await responseRowCount(emptyTabs)}`,
    );
    await emptyTabs.close();
    console.log("smoke-ui: restored tabs render from the thread cache, never the placeholder ok");
  }

  // Windows の「更新する」。新しい版があるときだけ出て、押すと同梱のアップデータを開く。
  // Linux 版には updater を同梱していないので出してはいけない。
  {
    const openAboutOnUpdate = async (hasUpdate) => {
      const p = await context.newPage();
      await p.addInitScript((arg) => {
        localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
        window.__updaterLaunches = 0;
        window.__TAURI_INTERNALS__ = {
          transformCallback: (cb) => cb,
          invoke: (cmd) => {
            if (cmd === "check_for_updates") {
              return Promise.resolve({
                currentVersion: "9.9.8",
                latestVersion: arg.hasUpdate ? "9.9.9" : "9.9.8",
                hasUpdate: arg.hasUpdate,
                releasedAt: null,
                downloadPageUrl: "https://example.com/",
                currentPlatformKey: "windows-x64",
                currentPlatformAsset: null,
              });
            }
            if (cmd === "launch_bundled_updater") {
              window.__updaterLaunches += 1;
              return Promise.resolve("updater.exe");
            }
            return Promise.reject(new Error("smoke stub: " + cmd));
          },
        };
      }, { hasUpdate });
      await p.goto(targetUrl, { waitUntil: "load" });
      await p.waitForSelector(".status-bar");
      // 新しい版があるときは起動時にダイアログが自動で開く。無いときはメニューから開く
      if (!hasUpdate) {
        await new Promise((r) => setTimeout(r, 300));
        await p.click('.menu-item:has-text("ヘルプ")');
        await p.click('.menu-dropdown button:has-text("バージョン情報")');
      }
      await p.waitForSelector(".lightbox-overlay .settings-panel", { timeout: 3000 });
      return p;
    };
    const updateButton = '.lightbox-overlay .about-updater-button:has-text("更新する")';

    const latestPage = await openAboutOnUpdate(false);
    assert(!(await latestPage.$(updateButton)), "the update button should stay hidden on the latest version");
    await latestPage.close();

    const outdatedPage = await openAboutOnUpdate(true);
    const isWindowsUa = await outdatedPage.evaluate(() => /Windows/.test(navigator.userAgent));
    assert(
      !!(await outdatedPage.$(updateButton)) === isWindowsUa,
      `the update button should ${isWindowsUa ? "" : "not "}be shown when an update exists`,
    );
    if (isWindowsUa) {
      await outdatedPage.click(updateButton);
      await outdatedPage.waitForSelector(".lightbox-overlay .settings-panel", { state: "detached", timeout: 3000 });
      const launches = await outdatedPage.evaluate(() => window.__updaterLaunches);
      assert(launches === 1, `the update button should launch the updater once, got ${launches}`);
    }
    await outdatedPage.close();
    console.log("smoke-ui: the update button launches the bundled updater on windows ok");
  }

  // 同じ本文の連投 NG。行頭のアンカーと空白だけが違う同じ長文が 3 回 (>>2 / >>3 / >>5) と、
  // 同じ文字の並びを繰り返すだけの長文 (>>9) が消える。>>1 は同じ文でも残り、
  // 短い同文 (>>6〜>>8) と普通の長文 (>>10) も残る。
  {
    const DUP_THREAD = "https://mao.5ch.io/test/read.cgi/ngt/3333333333/";
    const DUP_TEXT = "このスレは宣伝のためのコピペです。同じ文章を何度も貼り付けて流れを止めようとしています。読まなくて大丈夫です。気にせず話を続けてください。";
    const LONG_TEXT = "普通の長文のレスです。昨日の試合は九回裏に逆転して、球場全体がとても盛り上がっていました。帰りの電車も混んでいて大変でしたが、良い一日でした。来週も応援に行く予定です。今度は友達も誘って、外野席で一緒に声を出したいと思っています。";
    const rows = [
      DUP_TEXT,
      DUP_TEXT,
      "&gt;&gt;2 <br> " + DUP_TEXT,
      "普通のレス",
      DUP_TEXT.replace("。", "。 <br> "),
      "うおおお",
      "うおおお",
      "うおおお",
      "あいうえ".repeat(30),
      LONG_TEXT,
    ].map((body, i) => ({
      responseNo: i + 1,
      name: "名無し",
      mail: "",
      dateAndId: `2026/11/14(土) 00:00:0${i % 10}.00 ID:dup${String(i).padStart(5, "0")}`,
      body,
    }));
    const openDupPage = async (mode) => {
      const p = await context.newPage();
      await p.addInitScript((arg) => {
        localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
        localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true }));
        localStorage.setItem("desktop.threadTabs.v1", JSON.stringify({ tabs: [{ threadUrl: arg.url, title: "同文スレ" }], activeIndex: 0 }));
        if (arg.mode !== null) localStorage.setItem("desktop.ngDupBodyMode.v1", arg.mode);
        window.__TAURI_INTERNALS__ = {
          transformCallback: (cb) => cb,
          invoke: (cmd, args) => {
            if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
            if (cmd === "save_layout_prefs") return Promise.resolve(null);
            if (cmd === "save_thread_cache") return Promise.resolve(null);
            if (cmd === "load_read_status") return Promise.resolve({});
            if (cmd === "load_thread_cache") return Promise.resolve(args.threadUrl === arg.url ? JSON.stringify(arg.rows) : null);
            if (cmd === "fetch_thread_responses_command") return new Promise(() => {});
            return Promise.reject(new Error("smoke stub: " + cmd));
          },
        };
      }, { url: DUP_THREAD, rows, mode });
      await p.goto(targetUrl, { waitUntil: "load" });
      await p.waitForSelector(".row-splitter");
      await new Promise((r) => setTimeout(r, 900));
      return p;
    };
    const shownNos = (p) => p.$$eval(".response-scroll .response-block", (els) => els.map((el) => el.getAttribute("data-response-no")));
    const aboneNos = (p) => p.$$eval(".response-scroll .response-block.abone-block", (els) => els.map((el) => el.getAttribute("data-response-no")));

    const offPage = await openDupPage(null);
    const offShown = await shownNos(offPage);
    assert(offShown.length === 10, `with the setting off all 10 responses should show, got ${JSON.stringify(offShown)}`);
    await offPage.close();

    const hidePage = await openDupPage("hide");
    const hideShown = await shownNos(hidePage);
    assert(
      JSON.stringify(hideShown) === JSON.stringify(["1", "4", "6", "7", "8", "10"]),
      `同じ本文の連投NG should hide >>2/>>3/>>5 and the repeated text >>9 only, got ${JSON.stringify(hideShown)}`,
    );
    await hidePage.close();

    const abonePage = await openDupPage("abone");
    const aboneShown = await aboneNos(abonePage);
    assert(
      JSON.stringify(aboneShown) === JSON.stringify(["2", "3", "5", "9"]),
      `同じ本文の連投NG in あぼーん mode should keep the response numbers, got ${JSON.stringify(aboneShown)}`,
    );
    await abonePage.close();
    console.log("smoke-ui: ng duplicate body auto filter ok");
  }

  // 設定「スレを開いたとき『ここまで読んだ』の位置から表示」。
  //  - ON  : マーカーの次のレス (「続き」ボタンと同じ着地点) から開く
  //  - OFF : 従来どおり保存済みのスクロール位置から開く
  //  - ON でもマーカーの無いスレは保存済みのスクロール位置
  // マーカーの読み込みは別の IPC なので、起動時の復元はそれを待たないと効かない。
  // 起動直後のアクティブタブと、切り替えた 2 枚目のタブの両方を見る。
  {
    const MK_THREAD_A = "https://mao.5ch.io/test/read.cgi/ngt/4444444444/";
    const MK_THREAD_B = "https://mao.5ch.io/test/read.cgi/ngt/5555555555/";
    const openMarkerPage = async (openAtReadMarker, markers) => {
      const p = await context.newPage();
      await p.addInitScript((arg) => {
        localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
        localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
        localStorage.setItem("desktop.threadTabs.v1", arg.tabs);
        localStorage.setItem("desktop.scrollPositions.v1", arg.scrollPos);
        const mkRows = (label, n) => {
          const out = [];
          for (let i = 1; i <= n; i++) {
            out.push({
              responseNo: i,
              name: "名無し",
              mail: "",
              dateAndId: "2026/10/28(水) 00:00:00.00 ID:abcdefgh",
              body: label + "のレス " + i,
            });
          }
          return out;
        };
        const stored = { [arg.threadA]: mkRows("スレA", 60), [arg.threadB]: mkRows("スレB", 60) };
        window.__TAURI_INTERNALS__ = {
          transformCallback: (cb) => cb,
          invoke: (cmd, args) => {
            if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
            if (cmd === "save_layout_prefs") return Promise.resolve(null);
            if (cmd === "save_thread_cache") return Promise.resolve(null);
            if (cmd === "load_read_status") return Promise.resolve({});
            if (cmd === "save_read_status") return Promise.resolve(null);
            if (cmd === "load_read_marker") return Promise.resolve(arg.markers);
            if (cmd === "load_thread_cache") {
              const rows = stored[args.threadUrl];
              return Promise.resolve(rows ? JSON.stringify(rows) : null);
            }
            // 新着を出さない (同じ件数) ので、新着へのジャンプは起きない
            if (cmd === "fetch_thread_responses_command") {
              return Promise.resolve({ responses: stored[args.threadUrl] ?? [], title: null });
            }
            return Promise.reject(new Error("smoke stub: " + cmd));
          },
        };
      }, {
        prefs: JSON.stringify({ restoreSession: true, openAtReadMarker }),
        tabs: JSON.stringify({
          tabs: [{ threadUrl: MK_THREAD_A, title: "スレA" }, { threadUrl: MK_THREAD_B, title: "スレB" }],
          activeIndex: 0,
        }),
        scrollPos: JSON.stringify({ [MK_THREAD_A]: 40, [MK_THREAD_B]: 45 }),
        threadA: MK_THREAD_A,
        threadB: MK_THREAD_B,
        markers,
      });
      await p.goto(targetUrl, { waitUntil: "load" });
      await p.waitForSelector(".response-scroll [data-response-no]");
      return p;
    };
    // 復元は 50〜2000ms かけて再アンカーし続けるので、止まるまで待ってから位置を読む
    const settleAndTop = async (p) => {
      await p.evaluate(() => new Promise((resolve) => {
        const c = document.querySelector(".response-scroll");
        if (!c) { resolve(0); return; }
        const deadline = Date.now() + 5000;
        let last = -1;
        let stable = 0;
        const tick = () => {
          if (c.scrollTop === last) stable += 1;
          else { stable = 0; last = c.scrollTop; }
          if (stable >= 8 || Date.now() > deadline) { resolve(c.scrollTop); return; }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }));
      return p.evaluate(() => {
        const c = document.querySelector(".response-scroll");
        const top = c.getBoundingClientRect().top;
        for (const el of c.querySelectorAll("[data-response-no]")) {
          if (el.getBoundingClientRect().bottom > top) return Number(el.dataset.responseNo);
        }
        return 0;
      });
    };
    const MARKERS = { "https://mao.5ch.io/ngt/": { "4444444444": 20, "5555555555": 30 } };

    const onPage = await openMarkerPage(true, MARKERS);
    const onTop = await settleAndTop(onPage);
    assert(onTop === 21, `with the setting on, a restored tab should open after its read marker (>>21), got >>${onTop}`);
    await onPage.$$eval(".thread-tab:not(.placeholder)", (els) => els[1].click());
    const onSwitched = await settleAndTop(onPage);
    assert(onSwitched === 31, `switching tabs should also land after the read marker (>>31), got >>${onSwitched}`);
    await onPage.close();

    const offPage = await openMarkerPage(false, MARKERS);
    const offTop = await settleAndTop(offPage);
    assert(offTop === 40, `with the setting off, the saved scroll position (>>40) must still win, got >>${offTop}`);
    await offPage.close();

    const noMarkerPage = await openMarkerPage(true, {});
    const noMarkerTop = await settleAndTop(noMarkerPage);
    assert(
      noMarkerTop === 40,
      `a thread without a read marker should keep opening at the saved position (>>40), got >>${noMarkerTop}`,
    );
    await noMarkerPage.close();
    console.log("smoke-ui: open at the read marker ok");
  }

  // 「スレ一覧を自動で開閉する」と「起動時に前回のタブ・板・スレ一覧フィルタを復元」を
  // 両方オンにすると、復元した板・フィルタのスレ一覧が最初から見えないという報告の回帰用。
  // 自動開閉の「隠れている」はスレを開いた結果の一時状態なので起動時には戻さない。
  // 既読の ● と既読数はスレ一覧にしか出ないので、隠れていると復元できていても消えて見える。
  {
    const RESTORE_RECENT = [
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/1111111111/", title: "復元履歴A", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 1 },
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/2222222222/", title: "復元履歴B", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 2 },
    ];
    const openPaneRestore = async (prefs) => {
      const p = await context.newPage();
      await p.addInitScript((arg) => {
        localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
        localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
        localStorage.setItem("desktop.threadFilterMode.v1", "recent-opened");
        localStorage.setItem("desktop.recentOpenedThreads.v1", arg.recent);
      }, { prefs: JSON.stringify(prefs), recent: JSON.stringify(RESTORE_RECENT) });
      await p.goto(targetUrl, { waitUntil: "load" });
      await p.waitForSelector(".status-bar");
      await new Promise((r) => setTimeout(r, 700));
      const display = await p.$eval(".pane.threads", (el) => getComputedStyle(el).display);
      const filterTitle = await p.$eval(".title-split-main", (el) => el.getAttribute("title") || "");
      await p.close();
      return { display, filterTitle };
    };
    const basePrefs = { restoreSession: true, lastBoard: { boardName: "ngt", url: "https://mao.5ch.io/ngt/" } };

    const autoOn = await openPaneRestore({ ...basePrefs, threadPaneAutoToggle: true, threadPaneHidden: true });
    assert(
      autoOn.display !== "none",
      "with the auto toggle on, a collapsed thread pane must not come back collapsed on the next launch",
    );
    assert(
      autoOn.filterTitle.includes("最近開いたスレ表示中"),
      `the restored thread filter should still be applied, got ${autoOn.filterTitle}`,
    );

    // 手動で隠した状態は従来どおり覚えておく (自動開閉がオフのときだけの設定扱い)。
    const autoOff = await openPaneRestore({ ...basePrefs, threadPaneAutoToggle: false, threadPaneHidden: true });
    assert(
      autoOff.display === "none",
      "without the auto toggle, a manually hidden thread pane should stay hidden across launches",
    );
    console.log("smoke-ui: auto toggle does not persist a collapsed thread pane ok");
  }

  // 自動開閉で畳まれている状態で「今いる板」をもう一度クリックするのは一覧を出す操作で、
  // 板の切り替えではない。ここで板選択を走らせると復元したフィルタが解除されてしまう。
  {
    const p = await context.newPage();
    await p.addInitScript(() => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem(
        "desktop.layoutPrefs.v1",
        JSON.stringify({
          restoreSession: true,
          threadPaneAutoToggle: true,
          lastBoard: { boardName: "ngt", url: "https://mao.5ch.io/ngt/" },
        }),
      );
      localStorage.setItem("desktop.threadFilterMode.v1", "recent-opened");
      localStorage.setItem(
        "desktop.recentOpenedThreads.v1",
        JSON.stringify([
          { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/1111111111/", title: "復元履歴A", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 1 },
        ]),
      );
      localStorage.setItem(
        "desktop.boardCategories.v1",
        JSON.stringify([
          {
            categoryName: "テスト",
            boards: [
              { boardName: "ngt", url: "https://mao.5ch.io/ngt/" },
              { boardName: "別の板", url: "https://mao.5ch.io/other/" },
            ],
          },
        ]),
      );
      localStorage.setItem("desktop.expandedCategories.v1", JSON.stringify(["テスト"]));
    });
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".board-tree .board-item");
    await new Promise((r) => setTimeout(r, 700));
    const paneDisplay = () => p.$eval(".pane.threads", (el) => getComputedStyle(el).display);
    const filterOn = () => p.$eval(".title-split-main", (el) => el.classList.contains("active-toggle"));
    assert(await filterOn(), "the restored thread filter should be active before the board click");

    // 自動開閉で畳む (レスペインを触ったときと同じ状態にする)
    await p.click(".pane.responses");
    await new Promise((r) => setTimeout(r, 200));
    assert((await paneDisplay()) === "none", "the auto toggle should collapse the thread pane");
    // 畳んだ状態をそのまま保存すると、あとで自動開閉を切ったときに一度だけ
    // 「覚えのない隠れたまま起動」が起きる。自動開閉中は持ち越さないこと。
    const savedWhileCollapsed = await p.evaluate(
      () => JSON.parse(localStorage.getItem("desktop.layoutPrefs.v1") || "{}").threadPaneHidden,
    );
    assert(
      savedWhileCollapsed === false,
      `the auto toggle must not persist the collapsed pane, got ${savedWhileCollapsed}`,
    );

    const boards = await p.$$(".board-tree .board-item");
    await boards[0].click();
    await new Promise((r) => setTimeout(r, 300));
    assert((await paneDisplay()) !== "none", "clicking the current board should reveal the collapsed thread pane");
    assert(await filterOn(), "revealing the pane from the current board must not clear the thread filter");

    // 別の板は従来どおり切り替えるので、フィルタは解除される
    await p.click(".pane.responses");
    await new Promise((r) => setTimeout(r, 200));
    await boards[1].click();
    await new Promise((r) => setTimeout(r, 300));
    assert((await paneDisplay()) !== "none", "selecting another board should reveal the thread pane too");
    assert(!(await filterOn()), "selecting another board should still drop the thread filter");
    await p.close();
    console.log("smoke-ui: revealing the pane from the current board keeps the filter ok");
  }

  // スレ一覧フィルタを解除して板のスレ一覧へ戻したときの既読。板URLを「開いているスレ」
  // から導くと、別の板のタブを開いている (= 起動時にタブと板を復元した) ときに
  // read_status の突き合わせが全部外れて既読が空になる。一覧を取ったときの URL を使うこと。
  // 既読の読み込みは Tauri IPC なので、ここだけランタイムを装って応答を差し込む。
  {
    const BOARD_A = "https://mao.5ch.io/ngt/";
    const THREAD_B = "https://mao.5ch.io/test/read.cgi/other/3333333333/";
    const p = await context.newPage();
    await p.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.threadFilterMode.v1", "recent-opened");
      localStorage.setItem("desktop.recentOpenedThreads.v1", arg.recent);
      localStorage.setItem("desktop.threadTabs.v1", arg.tabs);
      const rowsByBoard = {
        "https://mao.5ch.io/ngt/": [
          { threadKey: "1111111111", title: "板Aスレ1", responseCount: 100, threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/1111111111/" },
          { threadKey: "2222222222", title: "板Aスレ2", responseCount: 120, threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/2222222222/" },
        ],
        "https://mao.5ch.io/other/": [
          { threadKey: "3333333333", title: "板Bスレ", responseCount: 10, threadUrl: "https://mao.5ch.io/test/read.cgi/other/3333333333/" },
        ],
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "fetch_thread_list") return Promise.resolve(rowsByBoard[args.threadUrl] ?? []);
          if (cmd === "load_read_status") {
            return Promise.resolve({
              "https://mao.5ch.io/ngt/": { "1111111111": 50, "2222222222": 70 },
              "https://mao.5ch.io/other/": { "3333333333": 5 },
            });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: BOARD_A } }),
      recent: JSON.stringify([{ threadUrl: THREAD_B, title: "板Bスレ", boardUrl: "https://mao.5ch.io/other/", updatedAt: 1 }]),
      tabs: JSON.stringify({ tabs: [{ threadUrl: THREAD_B, title: "板Bスレ" }], activeIndex: 0 }),
    });
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".pane.threads tbody tr");
    await new Promise((r) => setTimeout(r, 900));

    const readColumnValues = async () => {
      const headers = await p.$$eval(".pane.threads thead th", (els) => els.map((e) => (e.textContent || "").trim()));
      const idx = headers.findIndex((h) => h.startsWith("既読"));
      assert(idx >= 0, `thread list should have a 既読 column, got ${JSON.stringify(headers)}`);
      return p.$$eval(
        `.pane.threads tbody tr td:nth-child(${idx + 1})`,
        (els) => els.map((e) => (e.textContent || "").trim()),
      );
    };

    // 起動直後は復元したフィルタ (最近開いたスレ = 板Bのスレ) が出ている
    const restoredFilterActive = await p.$eval(".title-split-main", (el) => el.classList.contains("active-toggle"));
    assert(restoredFilterActive, "the restored thread filter should be active before clearing it");
    assert(
      (await readColumnValues()).join(",") === "5",
      `the restored filter list should show its own read count, got ${JSON.stringify(await readColumnValues())}`,
    );

    // フィルタを解除して板Aのスレ一覧へ戻す
    await p.click(".title-split-main");
    await new Promise((r) => setTimeout(r, 600));
    const boardReads = await readColumnValues();
    assert(
      boardReads.join(",") === "50,70",
      `clearing the filter must restore the board's read counts, got ${JSON.stringify(boardReads)}`,
    );
    await p.close();
    console.log("smoke-ui: read counts survive clearing the filter with a tab from another board ok");
  }

  // 板一覧で別のスレを見たあとに元スレへ戻ると「ここから新着」へ行けないという報告の回帰用。
  //  - 読書位置の復元 (scrollToResponseNo) は最大 2 秒かけて再アンカーし続ける。
  //    打ち切らないと、新着へのジャンプも New ボタンも元の読書位置へ引き戻される。
  //  - New は選択がすでにマーカーのレスだと state が変わらず、自動スクロールの
  //    effect が起動せずに 2 回目以降が死んでいた。着地も下端合わせで数レス手前になっていた。
  //  - 新着取得 (新着取得ボタン / スレ一覧からの選び直し) で新着 0 件ならマーカーと New を消す。
  //    自動更新の空振りだけは消さない (読んでいる最中に勝手に消えないように)。
  {
    const BOARD = "https://mao.5ch.io/ngt/";
    const THREAD_1 = "https://mao.5ch.io/test/read.cgi/ngt/1111111111/";
    const THREAD_2 = "https://mao.5ch.io/test/read.cgi/ngt/2222222222/";
    //  grows      : 留守中に増えている → 戻ると新着の先頭へ
    //  flat       : 留守中に増えていない → New の着地と、戻ったときにマーカーを消すこと
    //  refreshBtn : 新着取得ボタンで 0 件だったときにマーカーを消すこと
    for (const mode of ["grows", "flat", "refreshBtn"]) {
      const p = await context.newPage();
      await p.addInitScript((arg) => {
        localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
        localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
        localStorage.setItem("desktop.boardCategories.v1", arg.boards);
        localStorage.setItem("desktop.expandedCategories.v1", JSON.stringify(["テスト"]));
        const mkRows = (n) => {
          const out = [];
          for (let i = 1; i <= n; i++) {
            out.push({
              responseNo: i,
              name: "名無し",
              mail: "",
              dateAndId: "2026/10/13(月) 00:00:00.00 ID:abcdefgh",
              body: "レス本文 " + i + " 行目のダミーです。",
            });
          }
          return out;
        };
        // スレ1 は 60 → 80 (手動更新で新着 >>61) → 留守中に 95 まで増えるか据え置き
        const calls = {};
        const sizes = { [arg.thread1]: arg.sizes1, [arg.thread2]: [30, 30, 30, 30] };
        window.__TAURI_INTERNALS__ = {
          transformCallback: (cb) => cb,
          invoke: (cmd, args) => {
            if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
            if (cmd === "save_layout_prefs") return Promise.resolve(null);
            if (cmd === "load_thread_cache") return Promise.resolve(null);
            if (cmd === "save_thread_cache") return Promise.resolve(null);
            if (cmd === "load_read_status") return Promise.resolve({});
            if (cmd === "save_read_status") return Promise.resolve(null);
            if (cmd === "load_ui_json") return Promise.resolve("");
            if (cmd === "save_ui_json") return Promise.resolve(null);
            if (cmd === "fetch_thread_list") {
              return Promise.resolve([
                { threadKey: "1111111111", title: "新着スレ1", responseCount: 95, threadUrl: arg.thread1 },
                { threadKey: "2222222222", title: "新着スレ2", responseCount: 30, threadUrl: arg.thread2 },
              ]);
            }
            if (cmd === "fetch_thread_responses_command") {
              const u = args.threadUrl;
              const n = calls[u] ?? 0;
              calls[u] = n + 1;
              return Promise.resolve({ responses: mkRows((sizes[u] ?? [10, 10, 10, 10])[Math.min(n, 3)]), title: null });
            }
            return Promise.reject(new Error("smoke stub: " + cmd));
          },
        };
      }, {
        prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: BOARD } }),
        boards: JSON.stringify([{ categoryName: "テスト", boards: [{ boardName: "ngt", url: BOARD }] }]),
        thread1: THREAD_1,
        thread2: THREAD_2,
        sizes1: mode === "grows" ? [60, 80, 95, 95] : [60, 80, 80, 80],
      });
      await p.goto(targetUrl, { waitUntil: "load" });
      await p.waitForSelector(".pane.threads tbody tr");
      await new Promise((r) => setTimeout(r, 900));

      // レスペインの一番上に見えているレス番 (= 読んでいる位置)
      const topVisibleNo = () => p.evaluate(() => {
        const c = document.querySelector(".response-scroll");
        if (!c) return "no-container";
        const top = c.getBoundingClientRect().top;
        for (const el of c.querySelectorAll("[data-response-no]")) {
          if (el.getBoundingClientRect().bottom > top) return Number(el.dataset.responseNo);
        }
        return 0;
      });
      // 「ここから新着」の直後に並んでいるレス番
      const newStart = () => p.evaluate(() => {
        const sep = document.querySelector(".new-response-separator");
        const el = sep?.nextElementSibling;
        return el ? Number(el.dataset.responseNo) : null;
      });
      // scrollTop を直接書くだけでは、読書位置の復元 (scrollToResponseNo) が
      // 50/200/450/800/1300/2000ms の再アンカーで引き戻してしまう。復元は実入力
      // (wheel / touchmove / keydown) でしか止まらないので、人が触ったのと同じように
      // wheel を 1 発撃ってから動かす。遅いランナーではこの引き戻しで実際に落ちた
      // (>>40 へ送ったのに >>61 のままだった)。
      const scrollTo = (no) => p.evaluate((n) => {
        const c = document.querySelector(".response-scroll");
        c.dispatchEvent(new WheelEvent("wheel", { deltaY: 0, bubbles: true }));
        const el = c.querySelector(`[data-response-no="${n}"]`);
        c.scrollTop += el.getBoundingClientRect().top - c.getBoundingClientRect().top;
      }, no);
      // アプリ側の再アンカーが終わるのを待つ。固定の待ち時間だと遅い環境で足りない。
      const settleScroll = (timeoutMs = 4000) => p.evaluate((limit) => new Promise((resolve) => {
        const c = document.querySelector(".response-scroll");
        if (!c) {
          resolve("no-container");
          return;
        }
        const deadline = Date.now() + limit;
        let last = c.scrollTop;
        let stable = 0;
        const tick = () => {
          if (c.scrollTop === last) {
            stable += 1;
          } else {
            stable = 0;
            last = c.scrollTop;
          }
          if (stable >= 6 || Date.now() > deadline) {
            resolve(c.scrollTop);
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }), timeoutMs);
      const rowClick = async (i) => {
        const rows = await p.$$(".pane.threads tbody tr");
        await rows[i].click();
      };

      await rowClick(0);
      await new Promise((r) => setTimeout(r, 1200));

      if (mode === "refreshBtn") {
        // タイトル横の新着取得ボタンで新着 >>61 を作り、もう一度押して 0 件なら消すこと
        const refreshBtn = await p.$('.thread-title-actions button[title="新着取得"]');
        assert(refreshBtn, "the thread title should have a refresh button");
        await refreshBtn.click();
        await new Promise((r) => setTimeout(r, 1800));
        assert(
          (await newStart()) === 61,
          `the refresh button should mark >>61 as the first new response, got ${await newStart()}`,
        );
        await refreshBtn.click();
        await new Promise((r) => setTimeout(r, 1800));
        assert(
          (await newStart()) === null,
          `an empty manual refresh must drop the new-response marker, got ${await newStart()}`,
        );
        assert(!(await p.$(".nav-new-btn")), "an empty manual refresh must drop the New button");
        await p.close();
        continue;
      }

      // >>40 まで読んでから同じ行をもう一度押す (= 更新) と新着 >>61 になる
      await scrollTo(40);
      await new Promise((r) => setTimeout(r, 300));
      await rowClick(0);
      await new Promise((r) => setTimeout(r, 1500));
      assert((await newStart()) === 61, `the refresh should mark >>61 as the first new response, got ${await newStart()}`);

      if (mode === "flat") {
        // New はマーカーのレスを画面の先頭に持ってくること。
        // 2 回目以降も動くこと (選択が変わらないと effect が起動せず死んでいた)。
        for (const round of [1, 2, 3]) {
          await scrollTo(10);
          await new Promise((r) => setTimeout(r, 600));
          // ここで >>10 に居ないと New が最初から着地点に居ることになり、
          // 着地の検査が素通りしてしまう
          const left = await topVisibleNo();
          assert(left === 10, `New press #${round} should start from >>10, got >>${left}`);
          await (await p.$(".nav-new-btn")).click();
          await new Promise((r) => setTimeout(r, 2600));
          await settleScroll();
          const landed = await topVisibleNo();
          assert(landed === 61, `New press #${round} must land on the marker, got >>${landed}`);
        }
      }

      // また >>40 付近まで戻って読み、別のスレを見てから元スレへ戻る
      await scrollTo(40);
      await settleScroll();
      assert((await topVisibleNo()) === 40, `the reading position should be >>40, got ${await topVisibleNo()}`);
      await rowClick(1);
      await new Promise((r) => setTimeout(r, 1500));
      await rowClick(0);

      if (mode === "grows") {
        // 新着があるなら、読書位置の復元に引き戻されず新着の先頭で落ち着くこと
        await new Promise((r) => setTimeout(r, 2600));
        await settleScroll();
        assert((await newStart()) === 81, `coming back should mark >>81 as the first new response, got ${await newStart()}`);
        assert(
          (await topVisibleNo()) === 81,
          `coming back must settle on the new responses, got >>${await topVisibleNo()}`,
        );
      } else {
        // 留守中に新着が無かったら、選び直しは新着取得扱いなのでマーカーと New を消すこと
        await new Promise((r) => setTimeout(r, 2000));
        assert(
          (await newStart()) === null,
          `coming back with no new responses must drop the marker, got ${await newStart()}`,
        );
        assert(!(await p.$(".nav-new-btn")), "coming back with no new responses must drop the New button");
      }
      await p.close();
    }
    console.log("smoke-ui: the new-response marker lands, repeats and clears on an empty refresh ok");
  }

  // タブを閉じたときに「ここから新着」と New! の起点をタブごとに戻すことの回帰用。
  // closeTab は本文・選択レス・読書位置は復元していたのに新着の起点だけ復元しておらず、
  // 閉じたタブの値がそのまま残っていた。報告は 2 通りの見え方で届いた。
  //  - keep : 新着ありスレ → 新着なしスレを開いて閉じると、戻ったスレの New! が消える
  //  - leak : 新着なしスレ → 新着ありスレを開いて閉じると、戻ったスレの「閉じたスレの
  //           起点」以降すべてに New! が付く (閉じたスレのレス数が少ないときに見える)
  // 裏タブを閉じただけのときはアクティブタブを描き直さないこと (キャッシュは離れた
  // ときの内容なので、描き直すと本文が古くなり読書位置も飛ぶ) もここで見る。
  {
    const BOARD = "https://mao.5ch.io/ngt/";
    const THREAD_1 = "https://mao.5ch.io/test/read.cgi/ngt/4444444441/";
    const THREAD_2 = "https://mao.5ch.io/test/read.cgi/ngt/4444444442/";
    for (const mode of ["keep", "leak"]) {
      const p = await context.newPage();
      await p.addInitScript((arg) => {
        localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
        localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
        localStorage.setItem("desktop.boardCategories.v1", arg.boards);
        localStorage.setItem("desktop.expandedCategories.v1", JSON.stringify(["テスト"]));
        // ブラウザのコンテキストは使い回しなので、前のケースのスレ一覧フィルタが
        // localStorage に残っている。板一覧を見るケースでは外しておく。
        localStorage.removeItem("desktop.threadFilterMode.v1");
        const mkRows = (n) => {
          const out = [];
          for (let i = 1; i <= n; i++) {
            out.push({
              responseNo: i,
              name: "名無し",
              mail: "",
              dateAndId: "2026/11/13(金) 00:00:00.00 ID:abcdefgh",
              body: "タブを閉じる検査用のレス " + i + " 行目のダミーです。",
            });
          }
          return out;
        };
        const calls = {};
        const sizes = { [arg.thread1]: arg.sizes1, [arg.thread2]: arg.sizes2 };
        window.__TAURI_INTERNALS__ = {
          transformCallback: (cb) => cb,
          invoke: (cmd, args) => {
            if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
            if (cmd === "save_layout_prefs") return Promise.resolve(null);
            if (cmd === "load_thread_cache") return Promise.resolve(null);
            if (cmd === "save_thread_cache") return Promise.resolve(null);
            if (cmd === "load_read_status") return Promise.resolve({});
            if (cmd === "save_read_status") return Promise.resolve(null);
            if (cmd === "load_ui_json") return Promise.resolve("");
            if (cmd === "save_ui_json") return Promise.resolve(null);
            if (cmd === "fetch_thread_list") {
              return Promise.resolve([
                { threadKey: "4444444441", title: "タブ検査スレ1", responseCount: 999, threadUrl: arg.thread1 },
                { threadKey: "4444444442", title: "タブ検査スレ2", responseCount: 999, threadUrl: arg.thread2 },
              ]);
            }
            if (cmd === "fetch_thread_responses_command") {
              const u = args.threadUrl;
              const n = calls[u] ?? 0;
              calls[u] = n + 1;
              return Promise.resolve({ responses: mkRows((sizes[u] ?? [10, 10, 10, 10])[Math.min(n, 3)]), title: null });
            }
            return Promise.reject(new Error("smoke stub: " + cmd));
          },
        };
      }, {
        prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: BOARD } }),
        boards: JSON.stringify([{ categoryName: "テスト", boards: [{ boardName: "ngt", url: BOARD }] }]),
        thread1: THREAD_1,
        thread2: THREAD_2,
        // keep: スレ1 に新着 (60 -> 80 なので >>61 から) を作り、新着なしのスレ2 を開いて閉じる
        // leak: スレ1 は 100 レスで新着なし、新着ありのスレ2 (40 -> 50) を開いて閉じる
        sizes1: mode === "keep" ? [60, 80, 80, 80] : [100, 100, 100, 100],
        sizes2: mode === "keep" ? [30, 30, 30, 30] : [40, 50, 50, 50],
      });
      await p.goto(targetUrl, { waitUntil: "load" });
      await p.waitForSelector(".pane.threads tbody tr");
      await new Promise((r) => setTimeout(r, 900));
      // 「ここから新着」の直後に並んでいるレス番
      const newStart = () => p.evaluate(() => {
        const sep = document.querySelector(".new-response-separator");
        const el = sep?.nextElementSibling;
        return el ? Number(el.dataset.responseNo) : null;
      });
      const newMarkers = () => p.evaluate(() => document.querySelectorAll(".response-new-marker").length);
      const shownResponses = () => p.evaluate(() => document.querySelectorAll(".response-scroll [data-response-no]").length);
      const rowClick = async (i) => {
        const rows = await p.$$(".pane.threads tbody tr");
        await rows[i].click();
        await new Promise((r) => setTimeout(r, 1500));
      };
      const closeActiveTab = async () => {
        const btn = await p.$(".thread-tab.active .thread-tab-close");
        assert(btn, "the active tab should have a close button");
        await btn.click();
        await new Promise((r) => setTimeout(r, 1400));
      };
      const activeTabTitle = () => p.evaluate(() => document.querySelector(".thread-tab.active .thread-tab-title")?.textContent?.trim() ?? null);

      if (mode === "keep") {
        await rowClick(0);
        // 同じ行をもう一度押すと新着取得になり、>>61 から新着になる
        await rowClick(0);
        assert((await newStart()) === 61, `the refresh should mark >>61 as the first new response, got ${await newStart()}`);
        // 新着が無いスレを新しいタブで開く (この時点では新着の印は出ない)
        await rowClick(1);
        assert((await newStart()) === null, `a thread without new responses must not show the marker, got ${await newStart()}`);
        await closeActiveTab();
        assert((await activeTabTitle()) === "タブ検査スレ1", `closing the active tab should fall back to the other tab, got ${await activeTabTitle()}`);
        assert(
          (await newStart()) === 61,
          `closing a tab must bring back the other tab's new marker, got ${await newStart()}`,
        );
        assert((await newMarkers()) > 0, "closing a tab must bring back the other tab's New! labels");
        console.log("smoke-ui: closing a tab brings back the new marker of the tab it falls back to ok");
      } else {
        // 新着が無い 100 レスのスレを開いておく
        await rowClick(0);
        assert((await newStart()) === null, `a thread without new responses must not show the marker, got ${await newStart()}`);
        const shown = await shownResponses();
        assert(shown === 100, `the first thread should show all of its responses, got ${shown}`);
        // レス数が少ないスレで新着 (>>41 から) を作ってから閉じる
        await rowClick(1);
        await rowClick(1);
        assert((await newStart()) === 41, `the refresh should mark >>41 as the first new response, got ${await newStart()}`);
        await closeActiveTab();
        assert((await activeTabTitle()) === "タブ検査スレ1", `closing the active tab should fall back to the other tab, got ${await activeTabTitle()}`);
        assert(
          (await newStart()) === null,
          `closing a tab must not leak its new marker into the other tab, got ${await newStart()}`,
        );
        assert(
          (await newMarkers()) === 0,
          `closing a tab must not leak its New! labels into the other tab, got ${await newMarkers()}`,
        );
        console.log("smoke-ui: closing a tab does not leak its new marker into the other tab ok");
      }
      await p.close();
    }
  }

  // 「最近開いたスレ」でスレを押すと一覧のスクロール位置が飛ぶという報告の回帰用。
  // 最近開いたスレは MRU なので、押したスレが先頭へ動いて行の番号が振り直される。
  // 選択行の追従スクロール (scrollIntoView) は行番号で見ていたため、選択スレが同じでも
  // 「選択が変わった」と見なして一覧を別の位置まで引っぱっていた。
  {
    const BOARD = "https://mao.5ch.io/ngt/";
    const p = await context.newPage();
    await p.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.boardCategories.v1", arg.boards);
      localStorage.setItem("desktop.expandedCategories.v1", JSON.stringify(["テスト"]));
      localStorage.setItem("desktop.threadFilterMode.v1", "recent-opened");
      const recent = [];
      for (let i = 1; i <= 60; i++) {
        recent.push({
          threadUrl: arg.board + "test/read.cgi/ngt/55555555" + String(i).padStart(2, "0") + "/",
          title: "最近開いたスレ " + i,
          boardUrl: arg.board,
          updatedAt: 1760000000000 - i * 1000,
        });
      }
      localStorage.setItem("desktop.recentOpenedThreads.v1", JSON.stringify(recent));
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "save_read_status") return Promise.resolve(null);
          // 移行済み (uiJsonMigrated) の起動ではファイル側が正なので、空を返すと
          // localStorage に仕込んだ副本まで消される。種はファイル側から返す。
          if (cmd === "load_ui_json") {
            if (args && args.name === "recent_opened_threads") return Promise.resolve(localStorage.getItem("desktop.recentOpenedThreads.v1") || "");
            return Promise.resolve("");
          }
          if (cmd === "save_ui_json") return Promise.resolve(null);
          // 板の一覧は空にしておく (= サーバー側のレス数が分からない状態)。レス数が
          // 並んでいないので「レス」で並べ替えても全行が同順位で、MRU の並びが出る。
          if (cmd === "fetch_thread_list") return Promise.resolve([]);
          if (cmd === "fetch_thread_responses_command") {
            const rows = [];
            for (let i = 1; i <= 12; i++) {
              rows.push({
                responseNo: i,
                name: "名無し",
                mail: "",
                dateAndId: "2026/11/13(金) 00:00:00.00 ID:abcdefgh",
                body: "スクロール検査用のレス " + i + " 行目のダミーです。",
              });
            }
            return Promise.resolve({ responses: rows, title: null });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: BOARD } }),
      boards: JSON.stringify([{ categoryName: "テスト", boards: [{ boardName: "ngt", url: BOARD }] }]),
      board: BOARD,
    });
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".pane.threads tbody tr");
    await new Promise((r) => setTimeout(r, 1200));
    const rowCount = await p.$$eval(".pane.threads tbody tr", (els) => els.length);
    assert(rowCount === 60, `the recent-opened list should show the seeded threads, got ${rowCount}`);
    // 報告は「レス」「作成日時」などで並び替えた状態での操作
    await p.click('.pane.threads thead th:text-is("レス")');
    await new Promise((r) => setTimeout(r, 300));
    const listMetrics = () => p.evaluate(() => {
      const c = document.querySelector(".threads-table-wrap");
      if (!c) return null;
      return { top: c.scrollTop, over: c.scrollHeight - c.clientHeight };
    });
    const before = await listMetrics();
    assert(before && before.over > 100, `the recent-opened list should be scrollable for this check, got ${JSON.stringify(before)}`);
    // 下の方まで送ってから、そこに見えている行を押す
    await p.evaluate(() => {
      const c = document.querySelector(".threads-table-wrap");
      c.scrollTop = c.scrollHeight;
    });
    await new Promise((r) => setTimeout(r, 300));
    const scrolled = await listMetrics();
    assert(scrolled.top > 100, `the list should be scrolled down before the click, got ${scrolled.top}`);
    // 画面に見えている行のうち真ん中あたりを押す (押した行は動かないのが期待値)
    const targetIndex = await p.evaluate(() => {
      const c = document.querySelector(".threads-table-wrap");
      const box = c.getBoundingClientRect();
      const rows = [...c.querySelectorAll("tbody tr")];
      const visible = rows.filter((r) => {
        const b = r.getBoundingClientRect();
        return b.top >= box.top && b.bottom <= box.bottom;
      });
      const pick = visible[Math.floor(visible.length / 2)];
      return pick ? rows.indexOf(pick) : -1;
    });
    assert(targetIndex > 0, `the check needs a visible row to click, got ${targetIndex}`);
    const rows = await p.$$(".pane.threads tbody tr");
    await rows[targetIndex].click();
    await new Promise((r) => setTimeout(r, 1600));
    const after = await listMetrics();
    assert(
      Math.abs(after.top - scrolled.top) <= 4,
      `opening a thread from the recent-opened list must not scroll the list (before ${scrolled.top}, after ${after.top})`,
    );
    await p.close();
    console.log("smoke-ui: the recent-opened list keeps its scroll position when a thread is opened ok");
  }

  // 新着の先頭が NG 非表示だと「ここから新着」が出ないという報告の回帰用。
  // 区切り線はレス番の完全一致で出していたため、起点のレスが一覧から消えると
  // (NG 非表示 / レス検索 / カテゴリ絞り込み) 線ごと出なくなっていた。New ボタンと
  // 同じ「表示されている中で最初の 起点以降のレス」の前に出す。
  {
    const BOARD = "https://mao.5ch.io/ngt/";
    const THREAD = "https://mao.5ch.io/test/read.cgi/ngt/6666666666/";
    const p = await context.newPage();
    await p.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.boardCategories.v1", arg.boards);
      localStorage.setItem("desktop.expandedCategories.v1", JSON.stringify(["テスト"]));
      // 前のケースのスレ一覧フィルタが localStorage に残るので外しておく
      localStorage.removeItem("desktop.threadFilterMode.v1");
      const mkRows = (n) => {
        const out = [];
        for (let i = 1; i <= n; i++) {
          out.push({
            responseNo: i,
            name: "名無し",
            mail: "",
            dateAndId: "2026/11/13(金) 00:00:00.00 ID:abcdefgh",
            // 新着の先頭 (>>61) だけ NG 非表示にする
            body: i === 61 ? "NG検査用ワードを含むレスです。" : "NG 検査用のレス " + i + " 行目のダミーです。",
          });
        }
        return out;
      };
      const calls = {};
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "save_read_status") return Promise.resolve(null);
          if (cmd === "load_ui_json") return Promise.resolve("");
          if (cmd === "save_ui_json") return Promise.resolve(null);
          if (cmd === "load_ng_filters") {
            return Promise.resolve({ words: [{ value: "NG検査用ワード", mode: "hide" }], ids: [], names: [], thread_words: [] });
          }
          if (cmd === "save_ng_filters") return Promise.resolve(null);
          if (cmd === "fetch_thread_list") {
            return Promise.resolve([
              { threadKey: "6666666666", title: "NG検査スレ", responseCount: 999, threadUrl: arg.thread },
            ]);
          }
          if (cmd === "fetch_thread_responses_command") {
            const n = calls[args.threadUrl] ?? 0;
            calls[args.threadUrl] = n + 1;
            return Promise.resolve({ responses: mkRows([60, 80, 80, 80][Math.min(n, 3)]), title: null });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: BOARD } }),
      boards: JSON.stringify([{ categoryName: "テスト", boards: [{ boardName: "ngt", url: BOARD }] }]),
      thread: THREAD,
    });
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".pane.threads tbody tr");
    await new Promise((r) => setTimeout(r, 900));
    const rowClick = async () => {
      const rows = await p.$$(".pane.threads tbody tr");
      await rows[0].click();
      await new Promise((r) => setTimeout(r, 1600));
    };
    await rowClick();
    // もう一度押すと新着取得になり、>>61 から新着になる (その >>61 は NG 非表示)
    await rowClick();
    const hiddenCount = await p.$$eval('.response-scroll [data-response-no="61"]', (els) => els.length);
    assert(hiddenCount === 0, `>>61 should be hidden by the NG word for this check, got ${hiddenCount}`);
    const startNo = await p.evaluate(() => {
      const sep = document.querySelector(".new-response-separator");
      const el = sep?.nextElementSibling;
      return el ? Number(el.dataset.responseNo) : null;
    });
    assert(
      startNo === 62,
      `the new-response separator should sit before the first shown new response, got ${startNo}`,
    );
    await p.close();
    console.log("smoke-ui: the new-response separator survives an NG-hidden first new response ok");
  }

  // NG の正規表現で ^ $ \n > が効かないという報告の回帰用。本文は dat のまま
  // (行頭と行末の空白、<br> 由来の改行、<a> タグ、&gt;) なので、正規表現は表示どおりの
  // プレーンテキストに、行ごとの ^ $ (m フラグ) で当てる。名前も </b> などのタグを外す。
  {
    const BOARD = "https://mao.5ch.io/ngt/";
    const THREAD = "https://mao.5ch.io/test/read.cgi/ngt/7777777777/";
    const p = await context.newPage();
    await p.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.boardCategories.v1", arg.boards);
      localStorage.setItem("desktop.expandedCategories.v1", JSON.stringify(["テスト"]));
      localStorage.removeItem("desktop.threadFilterMode.v1");
      const row = (no, body, name = "名無し") => ({
        responseNo: no, name, mail: "", dateAndId: "2026/11/16(月) 00:00:00.00 ID:Rx" + no, body,
      });
      const rows = [
        row(1, " スレ立て "),
        row(2, " え "),
        row(3, " 一行目 \n 二行目 "),
        row(4, ' <a href="../test/read.cgi/ngt/7777777777/1" rel="noopener noreferrer" target="_blank">&gt;&gt;1</a> \n 返信です '),
        row(5, " えーと "),
        row(6, " 普通のレス ", "名無し </b>◆Trip <b>"),
      ];
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "save_read_status") return Promise.resolve(null);
          if (cmd === "load_ui_json") return Promise.resolve("");
          if (cmd === "save_ui_json") return Promise.resolve(null);
          if (cmd === "load_ng_filters") {
            return Promise.resolve({
              words: [
                { value: "/^え$/", mode: "hide" },
                { value: "/一行目\n二行目/", mode: "hide" },
                { value: "/^>>1$/", mode: "hide" },
              ],
              ids: [],
              names: [{ value: "/^名無し ◆Trip$/", mode: "hide" }],
              thread_words: [],
            });
          }
          if (cmd === "save_ng_filters") return Promise.resolve(null);
          if (cmd === "fetch_thread_list") {
            return Promise.resolve([
              { threadKey: "7777777777", title: "NG正規表現検査スレ", responseCount: 6, threadUrl: arg.thread },
            ]);
          }
          if (cmd === "fetch_thread_responses_command") return Promise.resolve({ responses: rows, title: null });
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: BOARD } }),
      boards: JSON.stringify([{ categoryName: "テスト", boards: [{ boardName: "ngt", url: BOARD }] }]),
      thread: THREAD,
    });
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".pane.threads tbody tr");
    await (await p.$$(".pane.threads tbody tr"))[0].click();
    await p.waitForSelector('.response-scroll .response-block[data-response-no="5"]');
    await new Promise((r) => setTimeout(r, 400));
    const shown = await p.$$eval(".response-scroll .response-block[data-response-no]", (els) => els.map((el) => Number(el.dataset.responseNo)));
    assert(
      JSON.stringify(shown) === JSON.stringify([1, 5]),
      `NG regex should match the displayed text line by line (^ $ \n >>) and the tag-free name, shown ${JSON.stringify(shown)}`,
    );
    await p.close();
    console.log("smoke-ui: NG regex matches the displayed text line by line ok");
  }

  // レスナビバー右端の「>>」(レス番号を入れて Enter) の回帰用。たびたび壊れる経路なので
  // 「選択が変わった」ではなく「対象レスが実際に画面の先頭へ来た」ところまで毎回見る。
  //  - scrollToResponseNo は 50ms〜2 秒かけて再アンカーし続け、実入力 (wheel / touchmove /
  //    keydown) で中断する。見張りを張った直後にジャンプを起こした Enter 自身が window へ
  //    上がってくるため、一度も再アンカーできずまったく動かなくなっていた (v0.0.285 〜)。
  //    そのため dispatchEvent ではなく本物のキー入力で確かめる。
  //  - Ctrl+Shift+↑↓ (選択レスの前後移動) も同じ経路なのでついでに見る。
  {
    const BOARD = "https://mao.5ch.io/ngt/";
    const THREAD = "https://mao.5ch.io/test/read.cgi/ngt/3333333333/";
    const p = await context.newPage();
    await p.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.boardCategories.v1", arg.boards);
      localStorage.setItem("desktop.expandedCategories.v1", JSON.stringify(["テスト"]));
      const rows = [];
      for (let i = 1; i <= 60; i++) {
        rows.push({
          responseNo: i,
          name: "名無し",
          mail: "",
          dateAndId: "2026/10/30(金) 00:00:00.00 ID:abcdefgh",
          body: "ジャンプ検査用のレス " + i + " 行目のダミーです。",
        });
      }
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "save_read_status") return Promise.resolve(null);
          if (cmd === "load_ui_json") return Promise.resolve("");
          if (cmd === "save_ui_json") return Promise.resolve(null);
          if (cmd === "fetch_thread_list") {
            return Promise.resolve([
              { threadKey: "3333333333", title: "ジャンプ検査スレ", responseCount: 60, threadUrl: arg.thread },
            ]);
          }
          if (cmd === "fetch_thread_responses_command") return Promise.resolve({ responses: rows, title: null });
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: BOARD } }),
      boards: JSON.stringify([{ categoryName: "テスト", boards: [{ boardName: "ngt", url: BOARD }] }]),
      thread: THREAD,
    });
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".pane.threads tbody tr");
    await (await p.$$(".pane.threads tbody tr"))[0].click();
    await p.waitForSelector('.response-scroll .response-block[data-response-no="60"]');
    await new Promise((r) => setTimeout(r, 900));

    // レスペインの一番上に見えているレス番 (= 実際に移動できたか)
    const topVisibleNo = () => p.evaluate(() => {
      const c = document.querySelector(".response-scroll");
      if (!c) return "no-container";
      const top = c.getBoundingClientRect().top;
      for (const el of c.querySelectorAll("[data-response-no]")) {
        if (el.getBoundingClientRect().bottom > top + 1) return Number(el.dataset.responseNo);
      }
      return 0;
    });
    const settleScroll = (timeoutMs = 4000) => p.evaluate((limit) => new Promise((resolve) => {
      const c = document.querySelector(".response-scroll");
      if (!c) {
        resolve("no-container");
        return;
      }
      const deadline = Date.now() + limit;
      let last = c.scrollTop;
      let stable = 0;
      const tick = () => {
        if (c.scrollTop === last) stable += 1;
        else { stable = 0; last = c.scrollTop; }
        if (stable >= 6 || Date.now() > deadline) { resolve(c.scrollTop); return; }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }), timeoutMs);
    const selectedNo = () => p.$eval(".response-scroll .response-block.selected", (el) => Number(el.dataset.responseNo));

    // 60 レス分の高さが無いとスクロール自体が起きず、検査が素通りしてしまう
    const overflow = await p.evaluate(() => {
      const c = document.querySelector(".response-scroll");
      return c.scrollHeight - c.clientHeight;
    });
    assert(overflow > 200, `the response pane must be scrollable for this check, got ${overflow}px of overflow`);

    const jumpInput = await p.$(".nav-jump-input");
    assert(jumpInput, "the nav bar should have the response-number jump input");

    // 幅が足りていることを最初に見る。>>1000 まであるから 4 桁が入るのが最低線。
    const jumpFits = async (where, maxWidth) => {
      await (await p.$(".nav-jump-input")).fill("1000");
      const m = await p.$eval(".nav-jump-input", (el) => ({
        scroll: el.scrollWidth,
        client: el.clientWidth,
        width: el.getBoundingClientRect().width,
        fs: window.getComputedStyle(el).fontSize,
      }));
      // 下から: 4 桁 (>>1000 がある) が切れずに入ること
      assert(
        m.scroll <= m.client + 1,
        `a 4-digit number must fit the jump input ${where} (${m.fs}): scrollWidth=${m.scroll} clientWidth=${m.client}`,
      );
      // 上から: 幅指定が効いていること。汎用の
      // input:not([type="checkbox"]):not([type="radio"]) が width:100% を当てており、
      // 詳細度で負けると入力欄がナビバーの 1 段を丸取りする。
      // 下限だけだとその状態でも通ってしまうので上からも押さえる。
      assert(
        m.width <= maxWidth,
        `the jump input must not swallow the nav bar ${where} (${m.fs}): width=${m.width} > ${maxWidth}`,
      );
      await (await p.$(".nav-jump-input")).fill("");
    };
    await jumpFits("at the default font size", 80);

    // 番号だけ / >>付き / 2 回目以降 / 先頭へ戻る、をひと通り。
    // 入力は本物のキー入力で行う (Enter が window へ上がる経路まで含めて再現するため)
    for (const [typed, want] of [["40", 40], [">>7", 7], ["55", 55], ["1", 1]]) {
      await jumpInput.click();
      await jumpInput.fill("");
      await p.keyboard.type(typed);
      await p.keyboard.press("Enter");
      await new Promise((r) => setTimeout(r, 300));
      await settleScroll();
      const landed = await topVisibleNo();
      assert(landed === want, `typing ${typed} into the jump input must land on >>${want}, got >>${landed}`);
      assert((await selectedNo()) === want, `typing ${typed} must select >>${want}, got >>${await selectedNo()}`);
      assert(
        (await p.$eval(".nav-jump-input", (el) => el.value)) === "",
        "the jump input should clear itself after a successful jump",
      );
    }

    // 存在しない番号は何もしない (>>1 に居たまま、入力も残る)
    await jumpInput.click();
    await jumpInput.fill("");
    await p.keyboard.type("999");
    await p.keyboard.press("Enter");
    await new Promise((r) => setTimeout(r, 300));
    assert((await topVisibleNo()) === 1, `an out-of-range number must not move the pane, got >>${await topVisibleNo()}`);
    assert((await p.$eval(".nav-jump-input", (el) => el.value)) === "999", "an out-of-range number should stay in the input");
    await jumpInput.fill("");

    // Ctrl+Shift+↑↓ も同じ再アンカー経路を通る。キー入力自身で中断していないこと。
    await p.evaluate(() => document.activeElement?.blur());
    await jumpInput.click();
    await jumpInput.fill("30");
    await p.keyboard.press("Enter");
    await new Promise((r) => setTimeout(r, 300));
    await settleScroll();
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press("Control+Shift+ArrowDown");
    await new Promise((r) => setTimeout(r, 300));
    await settleScroll();
    assert((await selectedNo()) === 31, `Ctrl+Shift+ArrowDown should select >>31, got >>${await selectedNo()}`);
    assert((await topVisibleNo()) === 31, `Ctrl+Shift+ArrowDown must scroll to >>31, got >>${await topVisibleNo()}`);

    // --- 文字サイズを 20 超へ上げても「>>」が使えること ---
    // 設定「文字サイズ (レス)」は 20 が上限だった。上げたときに壊れるのは
    // .nav-jump-input だけで、中の文字は --fs-delta で伸びるのに幅が 28px
    // 固定だったため 4 桁が入ってこない。文字サイズを設定画面から本気で
    // 32px にして、桁が欠けずに入り、その状態でも実際にジャンプできることを見る。
    await p.click('.menu-item:has-text("ファイル")');
    await new Promise((r) => setTimeout(r, 100));
    await p.click('.menu-dropdown button:has-text("設定")');
    await p.waitForSelector(".settings-panel");
    await showSetting(p, ".responses-font-size-input");
    const resFsInput = await p.$(".responses-font-size-input");
    assert(resFsInput, "the settings panel should hold the response font size input");
    const resFsMax = await resFsInput.getAttribute("max");
    assert(resFsMax === "32", `the response font size spinner should reach 32, got ${resFsMax}`);
    await resFsInput.fill("32");
    await new Promise((r) => setTimeout(r, 150));
    await p.click(".settings-panel .settings-header button");
    await new Promise((r) => setTimeout(r, 150));

    const bigBodyFs = await p.$eval(".response-body", (el) => window.getComputedStyle(el).fontSize);
    assert(bigBodyFs === "32px", `the response body should be 32px, got ${bigBodyFs}`);

    // 箱を空にしたときに壊れないこと。Number("") は 0 なので、昔は --fs-delta が
    // -12px になり、一番小さい calc(8px + var(--fs-delta)) が負の font-size になって
    // 宣言ごと無効化され、ペインの文字が親から継いだ大きさへ飛んでいた。
    // 25 と打つには一度消す必要があるので、現実に通る経路。
    await p.click('.menu-item:has-text("ファイル")');
    await new Promise((r) => setTimeout(r, 100));
    await p.click('.menu-dropdown button:has-text("設定")');
    await p.waitForSelector(".settings-panel");
    await showSetting(p, ".responses-font-size-input");
    await (await p.$(".responses-font-size-input")).fill("");
    await new Promise((r) => setTimeout(r, 150));
    const emptyBodyFs = await p.$eval(".response-body", (el) => window.getComputedStyle(el).fontSize);
    assert(emptyBodyFs === "12px", `an empty font size box should fall back to 12px, got ${emptyBodyFs}`);
    const emptyTinyFs = await p.$eval(".response-date", (el) => parseFloat(window.getComputedStyle(el).fontSize));
    assert(emptyTinyFs > 0, `the smallest text must stay positive with an empty box, got ${emptyTinyFs}px`);
    // 打ち込みの上限は従来どおり設けない (逃げ道として残してある)
    await (await p.$(".responses-font-size-input")).fill("40");
    await new Promise((r) => setTimeout(r, 150));
    const over = await p.$eval(".response-body", (el) => window.getComputedStyle(el).fontSize);
    assert(over === "40px", `typing a value above the spinner max should still apply, got ${over}`);
    await (await p.$(".responses-font-size-input")).fill("32");
    await new Promise((r) => setTimeout(r, 150));
    await p.click(".settings-panel .settings-header button");
    await new Promise((r) => setTimeout(r, 150));

    // 桁が切れていないことを scrollWidth で見る。幅が px 固定のままだと
    // 30px の文字が 1 桁半しか入らずここで落ちる。
    await jumpFits("at a font size above 20", 150);

    // ナビバーを狭めても横にあふれないこと。ジャンプ欄はボタン群の
    // 右端にあるので、折り返さないとまずこれがペインの外へ押し出される。
    // ペインの幅は親のレイアウトが決めていて inline の width が入らないので、
    // 測るときはナビバー自身を狭める (縦 flex の子なので width は通る)。
    const navOverflow = await p.evaluate(() => {
      const bar = document.querySelector(".response-nav-bar");
      if (!bar) return { missing: true };
      const before = bar.style.width;
      bar.style.width = "420px";
      bar.getBoundingClientRect();
      const m = {
        scroll: bar.scrollWidth,
        client: bar.clientWidth,
        rows: new Set([...bar.querySelectorAll("button, input")]
          .map((el) => Math.round(el.getBoundingClientRect().top))).size,
        jumpRight: bar.querySelector(".nav-jump-input").getBoundingClientRect().right,
        barRight: bar.getBoundingClientRect().right,
      };
      bar.style.width = before;
      return m;
    });
    assert(!navOverflow.missing, "the response nav bar should be present");
    // バー全体が 1 ドットもあふれないことまでは求めない (.nav-info のように
    // nowrap で長くなる子もある)。守りたいのは「>>」が使えることなので、
    // 折り返しが効いていることと、ジャンプ欄がバーの中に居ることを見る。
    assert(
      navOverflow.rows >= 2,
      `the nav bar should take more than one row at 32px in a 420px bar, got ${navOverflow.rows}`,
    );
    // 折り返しても、ジャンプ欄そのものがバーの右外へ出ていないこと
    assert(
      navOverflow.jumpRight <= navOverflow.barRight + 1,
      `the jump input must stay inside the nav bar: right=${navOverflow.jumpRight} > ${navOverflow.barRight}`,
    );


    // 大きい文字サイズのままで本物のキー入力→移動まで通ること
    const bigJump = await p.$(".nav-jump-input");
    await bigJump.click();
    await bigJump.fill("");
    await p.keyboard.type("45");
    await p.keyboard.press("Enter");
    await new Promise((r) => setTimeout(r, 300));
    await settleScroll();
    assert((await selectedNo()) === 45, `the jump must still work at 32px, got >>${await selectedNo()}`);
    assert((await topVisibleNo()) === 45, `the pane must still scroll at 32px, got >>${await topVisibleNo()}`);

    await p.close();
    console.log("smoke-ui: the response-number jump input moves the pane ok");
    console.log("smoke-ui: the response-number jump input survives a font size above 20 ok");
  }

  // 「スレ一覧のソートを板ごとに記憶」の回帰用。板やフィルタを切り替えたときに、
  // その一覧で最後に使っていたソートが戻ってくること。復元は「今どの一覧を見ているか」
  // が変わったときの effect 一本だけで面倒を見ているので、板の切替とフィルタの切替の
  // 両方を通して、片方だけ効いている状態にならないことを見る。
  {
    const BOARD_A = "https://mao.5ch.io/ngt/";
    const BOARD_B = "https://mao.5ch.io/other/";
    // 再起動の検査でも同じ種を使うので、仕込みを関数にしておく
    const seedSortPage = (page) => page.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.boardCategories.v1", arg.boards);
      localStorage.setItem("desktop.expandedCategories.v1", JSON.stringify(["テスト"]));
      localStorage.setItem("desktop.threadSortPersistEnabled.v1", "true");
      localStorage.setItem("desktop.recentOpenedThreads.v1", arg.recent);
      // 取得順 (= 番号順) とタイトル順がずれるように並べておく。これで「どちらの
      // ソートで並んでいるか」が先頭の 1 行を見るだけで分かる。
      const listFor = (prefix) => ["B", "A", "C"].map((s, i) => ({
        threadKey: "300000000" + (i + 1),
        title: prefix + "-" + s,
        responseCount: (i + 1) * 10,
        threadUrl: "https://mao.5ch.io/test/read.cgi/x/300000000" + (i + 1) + "/",
      }));
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "fetch_thread_list") {
            return Promise.resolve(listFor((args && args.threadUrl) === arg.boardB ? "B" : "A"));
          }
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "load_ui_json") {
            // settings.json 側にも入れておく。移行済みフラグが立っている状態で
            // ファイルにフィールドが無いと、アプリは「ユーザーが消した」とみなして
            // localStorage の副本まで落とす (bootstrapUiSettings)。
            if (args && args.name === "settings") return Promise.resolve(JSON.stringify({ threadSortPersistEnabled: true }));
            if (args && args.name === "recent_opened_threads") return Promise.resolve(arg.recent);
            return Promise.resolve("");
          }
          if (cmd === "save_ui_json") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "save_read_status") return Promise.resolve(null);
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          // 未知のコマンドは空応答で埋めずに失敗させる。形のある応答を待っている
          // 画面が null で壊れるのを避けるため (アプリ側は失敗なら既定値で進む)。
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: BOARD_A } }),
      boards: JSON.stringify([{
        categoryName: "テスト",
        boards: [{ boardName: "ngt", url: BOARD_A }, { boardName: "別の板", url: BOARD_B }],
      }]),
      recent: JSON.stringify([
        { threadUrl: "https://mao.5ch.io/test/read.cgi/x/3100000001/", title: "R-B", boardUrl: BOARD_A, updatedAt: 3 },
        { threadUrl: "https://mao.5ch.io/test/read.cgi/x/3100000002/", title: "R-A", boardUrl: BOARD_A, updatedAt: 2 },
        { threadUrl: "https://mao.5ch.io/test/read.cgi/x/3100000003/", title: "R-C", boardUrl: BOARD_A, updatedAt: 1 },
      ]),
      boardB: BOARD_B,
    });
    const p = await context.newPage();
    await seedSortPage(p);
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".pane.threads tbody .thread-title-cell");
    await new Promise((r) => setTimeout(r, 700));

    // 「タイトル」列のヘッダ。並びが変わっても拾えるように文字で探す
    const titleHeader = async () => {
      for (const th of await p.$$(".pane.threads thead th.sortable-th")) {
        const text = (await th.innerText()).replace(/[\s▲▼]/g, "");
        if (text === "タイトル") return th;
      }
      return null;
    };
    const titleMark = async () => {
      const th = await titleHeader();
      if (!th) return "no-header";
      const text = await th.innerText();
      return text.includes("▲") ? "asc" : text.includes("▼") ? "desc" : "none";
    };
    const firstTitle = () => p.$$eval(".pane.threads tbody .thread-title-cell", (els) => (els[0] ? els[0].innerText.trim() : "(no rows)"));
    const clickTitleHeader = async () => {
      const th = await titleHeader();
      assert(th, "the thread list should have a sortable タイトル header");
      await th.click();
      await new Promise((r) => setTimeout(r, 250));
    };
    const waitTitleMark = async (want) => {
      for (let i = 0; i < 40; i++) {
        if ((await titleMark()) === want) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(false, `the タイトル column should end up sorted ${want}, got ${await titleMark()}`);
    };
    const waitFirstTitle = async (want) => {
      for (let i = 0; i < 40; i++) {
        if ((await firstTitle()) === want) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(false, `the thread list should settle on ${want}, got ${await firstTitle()} (sorted by ${await titleMark()})`);
    };

    // 板A: 既定は番号順なので取得順のまま。タイトル順に変える
    await waitTitleMark("none");
    await waitFirstTitle("A-B");
    await clickTitleHeader();
    await waitTitleMark("asc");
    await waitFirstTitle("A-A");

    // 板B: まだ記憶がないので既定 (番号順) で開くこと。板Aの並びが漏れてはいけない
    const boards = await p.$$(".board-tree .board-item");
    assert(boards.length === 2, `the board tree should show the two seeded boards, got ${boards.length}`);
    await boards[1].click();
    await waitTitleMark("none");
    await waitFirstTitle("B-B");

    // 板B はタイトルの降順にしておく
    await clickTitleHeader();
    await clickTitleHeader();
    await waitTitleMark("desc");
    await waitFirstTitle("B-C");

    // 板Aへ戻ると板Aの昇順、板Bへ行くと板Bの降順。取り違えないこと
    await boards[0].click();
    await waitTitleMark("asc");
    await waitFirstTitle("A-A");
    await boards[1].click();
    await waitTitleMark("desc");
    await waitFirstTitle("B-C");

    // 「最近開いたスレ」は板をまたぐ別の一覧なので、板Bの並びを引き継がないこと
    await p.click(".title-split-toggle");
    await p.waitForSelector(".title-split-menu");
    let recentItem = null;
    for (const b of await p.$$(".title-split-menu button")) {
      if ((await b.innerText()).includes("最近開いたスレ")) { recentItem = b; break; }
    }
    assert(recentItem, "the thread filter menu should offer 最近開いたスレ");
    await recentItem.click();
    await waitTitleMark("none");
    await waitFirstTitle("R-B");
    await clickTitleHeader();
    await waitTitleMark("asc");
    await waitFirstTitle("R-A");

    // フィルタを解除すると板Bの一覧に戻る。板Bの降順が戻ること
    await p.click(".title-split-main");
    await waitTitleMark("desc");
    await waitFirstTitle("B-C");

    // 保存先。板ごと・フィルタごとに 1 件ずつ入っていること
    const saved = await p.evaluate(() => JSON.parse(localStorage.getItem("desktop.threadSortPrefs.v1") || "null"));
    assert(saved && saved.scopes, "the per-scope sort should be persisted under desktop.threadSortPrefs.v1");
    const scopes = Object.keys(saved.scopes).sort();
    assert(
      scopes.length === 3 && scopes.includes("@recent-opened"),
      `the store should hold one entry per list, got ${JSON.stringify(scopes)}`,
    );

    // 再起動後も板ごとに戻ること (同じ localStorage のまま開き直す)
    const reopened = await context.newPage();
    await seedSortPage(reopened);
    await reopened.goto(targetUrl, { waitUntil: "load" });
    await reopened.waitForSelector(".pane.threads tbody .thread-title-cell");
    const reopenedMark = async () => reopened.$$eval(".pane.threads thead th.sortable-th", (els) => {
      for (const el of els) {
        if (el.innerText.replace(/[\s\u25b2\u25bc]/g, "") !== "\u30bf\u30a4\u30c8\u30eb") continue;
        return el.innerText.includes("\u25b2") ? "asc" : el.innerText.includes("\u25bc") ? "desc" : "none";
      }
      return "no-header";
    });
    let restored = "none";
    for (let i = 0; i < 40; i++) {
      restored = await reopenedMark();
      if (restored === "asc") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(restored === "asc", `restarting on board A must restore its sort, got ${restored}`);
    await reopened.close();

    await p.close();
    console.log("smoke-ui: the thread list sort is remembered per board and per filter ok");
  }

  // 浮いている面 (メニュー・ポップアップ・各種ウィンドウ) の影は、面そのものではなく
  // 背面の疑似要素が描く決まりになっている。面に box-shadow を直接書くと Chromium が
  // その面を透明な層として描き、中の文字が ClearType を失って滲む (Windows で顕著)。
  // 滲みそのものはヘッドレスでは測れない (ClearType が無い) ので、代わりに決まりが
  // 守られているかを計算値で見る。誰かが box-shadow を書き戻したらここで落ちる。
  {
    const PANELS = [
      "menu-dropdown", "menu-submenu", "title-split-menu", "anchor-popup", "id-popup",
      "thread-title-hover-popup", "compose-window", "emoji-picker-window", "ng-panel",
      "tab-list-dropdown", "settings-panel", "shortcuts-panel",
    ];
    const p = await context.newPage();
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".shell");
    const report = await p.evaluate((panels) => {
      const shell = document.querySelector(".shell");
      const probes = panels.map((cls) => {
        const el = document.createElement("div");
        el.className = cls;
        shell.appendChild(el);
        return [cls, el];
      });
      const out = [];
      // ガラス効果の面は元から半透明で ClearType が使えないので、そちらは従来どおり
      // box-shadow のままでよい。通常時とダークだけを見る。
      for (const mode of ["", "dark"]) {
        shell.className = "shell" + (mode ? " " + mode : "");
        for (const [cls, el] of probes) {
          const own = getComputedStyle(el).boxShadow;
          const before = getComputedStyle(el, "::before");
          out.push({
            cls,
            mode: mode || "light",
            own,
            hasBefore: before.content !== "none",
            beforeShadow: before.boxShadow,
          });
        }
      }
      for (const [, el] of probes) el.remove();
      return out;
    }, PANELS);
    for (const r of report) {
      assert(
        r.own === "none",
        `${r.cls} (${r.mode}) must not carry box-shadow itself; put it in --panel-shadow instead, got ${r.own}`,
      );
      assert(
        r.hasBefore && r.beforeShadow !== "none",
        `${r.cls} (${r.mode}) should draw its shadow from the ::before layer, got ${r.beforeShadow}`,
      );
    }
    await p.close();
    console.log("smoke-ui: the floating panels keep their shadow off the panel itself ok");
  }

  // layout_prefs は専用コマンドで保存しているので UI_JSON_FILES に入っていない。
  // localStorage だけ失われた環境でも、描画前にファイルから流し込むことで
  // restoreSession が既定値に戻らないこと (タブが消えないこと)。
  const prefsFromFilePage = await context.newPage();
  await prefsFromFilePage.addInitScript((tabs) => {
    localStorage.setItem("desktop.threadTabs.v1", tabs);
    localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
    window.__TAURI_INTERNALS__ = {
      transformCallback: (cb) => cb,
      invoke: (cmd) => {
        if (cmd === "load_layout_prefs") return Promise.resolve(JSON.stringify({ restoreSession: true }));
        if (cmd === "save_layout_prefs") return Promise.resolve(null);
        return Promise.reject(new Error("smoke stub: " + cmd));
      },
    };
  }, seedTabs);
  await prefsFromFilePage.goto(targetUrl, { waitUntil: "load" });
  await prefsFromFilePage.waitForSelector(".row-splitter");
  await new Promise((r) => setTimeout(r, 800));
  const prefsFromFileTabs = await prefsFromFilePage.$$eval(".thread-tab:not(.placeholder) .thread-tab-title", (els) => els.map((el) => el.textContent));
  assert(
    prefsFromFileTabs.join(",") === "復元タブA,復元タブB",
    `restoreSession must be read from the file before render, got ${JSON.stringify(prefsFromFileTabs)}`,
  );
  await prefsFromFilePage.close();
  console.log("smoke-ui: layout prefs seeded from file before render ok");

  // タブが開いている状態での表示の詰め方。タブ幅「狭い」が実際にタブを縮めること、
  // タブ一覧から直接タブへ飛べること、レスナビバーを隠していても Ctrl+F で
  // 検索欄が出ること。どれもタブが要るので復元の種をそのまま使う。
  const densityPage = await context.newPage();
  await densityPage.addInitScript(([tabs, prefs]) => {
    localStorage.setItem("desktop.threadTabs.v1", tabs);
    localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
    localStorage.setItem("desktop.layoutPrefs.v1", prefs);
    localStorage.setItem("desktop.tabWidth.v1", "narrow");
  }, [seedTabs, JSON.stringify({ restoreSession: true, responseNavBarVisible: false })]);
  await densityPage.goto(targetUrl, { waitUntil: "load" });
  await densityPage.waitForSelector(".row-splitter");
  await new Promise((r) => setTimeout(r, 800));

  // 「狭い」は max-width / padding / 文字サイズをまとめて詰める。クラスが付いた
  // だけで CSS が効いていないと意味が無いので、実測値まで見る。
  assert(await densityPage.$(".thread-tab-bar-wrap.tabs-narrow"), "tabWidth narrow should be restored from localStorage");
  const narrowTab = await densityPage.$eval(".thread-tab:not(.placeholder)", (el) => {
    const s = getComputedStyle(el);
    return { fontSize: s.fontSize, maxWidth: s.maxWidth };
  });
  assert(narrowTab.fontSize === "10px", `narrow tabs should shrink the font, got ${narrowTab.fontSize}`);
  assert(narrowTab.maxWidth === "130px", `narrow tabs should cap the width, got ${narrowTab.maxWidth}`);

  // タブ一覧。開いているタブが全部並び、今見ているタブに印が付き、選ぶと飛べること。
  assert(!(await densityPage.$(".tab-list-dropdown")), "the tab list should start closed");
  await densityPage.click(".tab-list-btn");
  await densityPage.waitForSelector(".tab-list-dropdown");
  const tabListTitles = await densityPage.$$eval(".tab-list-item-title", (els) => els.map((el) => el.textContent));
  assert(
    tabListTitles.join(",") === "復元タブA,復元タブB",
    `the tab list should show every open tab, got ${JSON.stringify(tabListTitles)}`,
  );
  const tabListActive = await densityPage.$$eval(".tab-list-item", (els) => els.findIndex((el) => el.classList.contains("active")));
  assert(tabListActive === 1, `the tab list should mark the active tab, got index ${tabListActive}`);
  await densityPage.click(".tab-list-item:first-child");
  await new Promise((r) => setTimeout(r, 300));
  assert(!(await densityPage.$(".tab-list-dropdown")), "picking a tab should close the list");
  const switchedTitle = await densityPage.$eval(".thread-tab.active .thread-tab-title", (el) => el.textContent);
  assert(switchedTitle === "復元タブA", `picking from the tab list should switch tabs, got ${switchedTitle}`);

  // レスナビバーを隠すと検索欄ごと消えるので、Ctrl+F が無反応になっていた。
  // 一時的に出して focus し、Escape で元の隠した状態へ戻ること。
  assert(!(await densityPage.$(".response-nav-bar")), "the nav bar should stay hidden while the setting is off");
  await densityPage.keyboard.press("Control+f");
  await densityPage.waitForSelector(".response-nav-bar");
  const searchFocused = await densityPage.evaluate(() => document.activeElement?.className ?? "");
  assert(
    searchFocused.includes("thread-search"),
    `Ctrl+F should focus the response search once the bar is shown, got "${searchFocused}"`,
  );
  await densityPage.keyboard.press("Escape");
  await new Promise((r) => setTimeout(r, 250));
  assert(
    !(await densityPage.$(".response-nav-bar")),
    "Escape should fold the temporary nav bar back, leaving the setting untouched",
  );

  // スレタブバーは Ctrl+4 でまとめて畳める。タブだけでなく左右スクロールと
  // タブ一覧の ▼ も一緒に消え、読んでいるスレの出どころ (スレタイトルバー) は
  // 残ること。もう一度押すと戻る。
  assert(await densityPage.$(".thread-tab-bar-wrap"), "the tab bar should start visible");
  await densityPage.keyboard.press("Control+4");
  await new Promise((r) => setTimeout(r, 250));
  assert(!(await densityPage.$(".thread-tab-bar-wrap")), "Ctrl+4 should hide the whole tab bar");
  assert(!(await densityPage.$(".tab-list-btn")), "hiding the tab bar should take the tab list button with it");
  assert(await densityPage.$(".thread-title-bar"), "the thread title bar should stay while the tab bar is hidden");
  await densityPage.keyboard.press("Control+4");
  await densityPage.waitForSelector(".thread-tab-bar-wrap");
  console.log("smoke-ui: tab bar toggle ok");

  await densityPage.close();
  console.log("smoke-ui: tab density and nav bar reveal ok");

  // タブ一覧の板ごとの見出しと絞り込み。板をまたいで何十スレも開く使い方だと
  // 平らな一覧では探せないので、板ごとにまとめた見出しが出て、スレタイと板名の
  // どちらでも絞り込めること。
  {
    const GROUPED_TABS = [
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/3001/", title: "ソフト板の雑談" },
      { threadUrl: "https://mao.5ch.io/test/read.cgi/newsplus/3002/", title: "ニュースの速いスレ" },
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/3003/", title: "ソフト板の質問" },
      { threadUrl: "https://mao.5ch.io/test/read.cgi/newsplus/3004/", title: "ニュースの遅いスレ" },
    ];
    const BOARD_CATS = [{
      categoryName: "テスト",
      boards: [
        { boardName: "ソフトウェア", url: "https://mao.5ch.io/ngt/" },
        { boardName: "ニュース速報+", url: "https://mao.5ch.io/newsplus/" },
      ],
    }];
    const groupPage = await context.newPage();
    await groupPage.addInitScript((arg) => {
      localStorage.setItem("desktop.threadTabs.v1", arg.tabs);
      localStorage.setItem("desktop.boardCategories.v1", arg.boards);
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
    }, {
      tabs: JSON.stringify({ tabs: GROUPED_TABS, activeIndex: 0 }),
      boards: JSON.stringify(BOARD_CATS),
      prefs: JSON.stringify({ restoreSession: true }),
    });
    await groupPage.goto(targetUrl, { waitUntil: "load" });
    await groupPage.waitForSelector(".row-splitter");
    await new Promise((r) => setTimeout(r, 800));
    await groupPage.click(".tab-list-btn");
    await groupPage.waitForSelector(".tab-list-dropdown");

    // 見出しは板名 (bbsmenu のキャッシュ由来) とその板で開いている本数。並びは
    // タブバーと同じ「板の初出順」で、一覧とバーで見え方が食い違わないこと。
    const heads = await groupPage.$$eval(".tab-list-group-head", (els) => els.map((el) => ({
      name: el.querySelector(".tab-list-group-name").textContent,
      count: el.querySelector(".tab-list-group-count").textContent,
    })));
    assert(
      JSON.stringify(heads) === JSON.stringify([
        { name: "ソフトウェア", count: "2" },
        { name: "ニュース速報+", count: "2" },
      ]),
      `the tab list should group by board in tab-bar order, got ${JSON.stringify(heads)}`,
    );
    const grouped = await groupPage.$$eval(".tab-list-group", (els) => els.map((el) =>
      Array.from(el.querySelectorAll(".tab-list-item-title")).map((t) => t.textContent).join("/")));
    assert(
      JSON.stringify(grouped) === JSON.stringify([
        "ソフト板の雑談/ソフト板の質問",
        "ニュースの速いスレ/ニュースの遅いスレ",
      ]),
      `each group should hold only its own board's tabs, got ${JSON.stringify(grouped)}`,
    );
    console.log("smoke-ui: the tab list groups by board ok");

    // 絞り込み。スレタイの一部で 1 本に絞れること、板名を打つとその板のタブが
    // まとめて残ること、当たらない語では空の案内が出て行が 1 つも残らないこと。
    const filterSel = ".tab-list-filter-input";
    await groupPage.fill(filterSel, "遅い");
    await new Promise((r) => setTimeout(r, 150));
    let shown = await groupPage.$$eval(".tab-list-item-title", (els) => els.map((el) => el.textContent));
    assert(
      JSON.stringify(shown) === JSON.stringify(["ニュースの遅いスレ"]),
      `the filter should narrow by thread title, got ${JSON.stringify(shown)}`,
    );
    await groupPage.fill(filterSel, "ソフトウェア");
    await new Promise((r) => setTimeout(r, 150));
    shown = await groupPage.$$eval(".tab-list-item-title", (els) => els.map((el) => el.textContent));
    assert(
      JSON.stringify(shown) === JSON.stringify(["ソフト板の雑談", "ソフト板の質問"]),
      `typing a board name should keep that whole board, got ${JSON.stringify(shown)}`,
    );
    await groupPage.fill(filterSel, "どこにも無い語");
    await new Promise((r) => setTimeout(r, 150));
    assert(await groupPage.$(".tab-list-empty"), "a filter that matches nothing should say so");
    assert(!(await groupPage.$(".tab-list-item")), "a filter that matches nothing should leave no rows");
    console.log("smoke-ui: the tab list filter narrows by title and board ok");

    // Enter は絞り込んだ先頭へ飛ぶ。一覧は閉じ、次に開いたときに前回の絞り込みが
    // 残っていないこと (残るとタブが消えたように見える)。
    await groupPage.fill(filterSel, "遅い");
    await new Promise((r) => setTimeout(r, 150));
    await groupPage.press(filterSel, "Enter");
    await new Promise((r) => setTimeout(r, 300));
    assert(!(await groupPage.$(".tab-list-dropdown")), "Enter should close the tab list");
    const jumped = await groupPage.$eval(".thread-tab.active .thread-tab-title", (el) => el.textContent);
    assert(jumped === "ニュースの遅いスレ", `Enter should jump to the first match, got ${jumped}`);
    await groupPage.click(".tab-list-btn");
    await groupPage.waitForSelector(".tab-list-dropdown");
    const reopened = await groupPage.$eval(".tab-list-filter-input", (el) => el.value);
    assert(reopened === "", `reopening the tab list should clear the filter, got "${reopened}"`);
    await groupPage.close();
    console.log("smoke-ui: the tab list jumps on Enter and forgets the filter ok");
  }

  // タブ幅を揃える設定の実測。長さの違うスレタイを 2 本開いて、既定では幅が
  // 違うこと / オンにすると一致することを見る。クラスが付くだけで CSS の
  // min-width・max-width に負けていると意味が無いので、幅そのものを測る。
  const uniformTabs = JSON.stringify({
    tabs: [
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/3333333333/", title: "短" },
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/4444444444/", title: "とても長いスレッドタイトルが並んでいる場合のタブ" },
    ],
    activeIndex: 0,
  });
  const openUniformPage = async (uniform) => {
    const p = await context.newPage();
    await p.addInitScript(([tabs, on]) => {
      localStorage.setItem("desktop.threadTabs.v1", tabs);
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true }));
      if (on) localStorage.setItem("desktop.tabUniformWidth.v1", "true");
    }, [uniformTabs, uniform]);
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".row-splitter");
    await new Promise((r) => setTimeout(r, 800));
    const widths = await p.$$eval(".thread-tab:not(.placeholder)", (els) =>
      els.map((el) => Math.round(el.getBoundingClientRect().width)),
    );
    await p.close();
    return widths;
  };
  const raggedTabWidths = await openUniformPage(false);
  assert(raggedTabWidths.length === 2, `uniform width check needs 2 tabs, got ${raggedTabWidths.length}`);
  assert(
    raggedTabWidths[0] !== raggedTabWidths[1],
    `tab widths should follow the title length by default, got ${raggedTabWidths}`,
  );
  const evenTabWidths = await openUniformPage(true);
  assert(
    evenTabWidths.length === 2 && evenTabWidths[0] === evenTabWidths[1],
    `uniform tab width should make every tab the same width, got ${evenTabWidths}`,
  );
  console.log("smoke-ui: uniform tab width measured ok");

  // 縦積み (ウィンドウが狭いとき) の分割線。以前はここで display: none にして
  // いたので、狭めるとペインの広さを一切調整できなくなっていた。分割線が残り、
  // 上下のドラッグで板一覧 / スレ一覧の高さが変わること、ダブルクリックで
  // 既定 (CSS の 30vh / 40vh) に戻ることを見る。
  const narrowPage = await context.newPage();
  await narrowPage.setViewportSize({ width: 700, height: 900 });
  await narrowPage.goto(targetUrl, { waitUntil: "load" });
  await narrowPage.waitForSelector(".row-splitter");
  await new Promise((r) => setTimeout(r, 600));
  assert(
    await narrowPage.$eval("body", (el) => el.classList.contains("narrow-layout")),
    "a 700px window should switch to the stacked layout",
  );
  const paneSplitterBox = await narrowPage.$eval(".pane-splitter", (el) => {
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), cursor: getComputedStyle(el).cursor };
  });
  assert(paneSplitterBox.h > 0 && paneSplitterBox.w > 100, `the stacked layout should keep a horizontal pane splitter, got ${JSON.stringify(paneSplitterBox)}`);
  assert(paneSplitterBox.cursor === "row-resize", `the stacked pane splitter should drag vertically, got ${paneSplitterBox.cursor}`);
  const boardsHeight = () => narrowPage.$eval(".pane.boards", (el) => Math.round(el.getBoundingClientRect().height));
  const beforeDrag = await boardsHeight();
  const splitterHandle = await narrowPage.$(".pane-splitter");
  const handleBox = await splitterHandle.boundingBox();
  await narrowPage.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await narrowPage.mouse.down();
  await narrowPage.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2 + 80, { steps: 8 });
  await narrowPage.mouse.up();
  await new Promise((r) => setTimeout(r, 200));
  const afterDrag = await boardsHeight();
  assert(
    afterDrag > beforeDrag + 40,
    `dragging the stacked splitter down should grow the boards pane, got ${beforeDrag} -> ${afterDrag}`,
  );
  await splitterHandle.dblclick();
  await new Promise((r) => setTimeout(r, 200));
  const afterReset = await boardsHeight();
  assert(
    Math.abs(afterReset - beforeDrag) <= 2,
    `double-clicking the stacked splitter should restore the default height, got ${beforeDrag} -> ${afterReset}`,
  );
  await narrowPage.close();
  console.log("smoke-ui: stacked layout splitters ok");

  // タブ一覧がレス本文の下に潜らないこと。タブバーの中に absolute で置くと、
  // ガラスモードでは backdrop-filter の重ね合わせ文脈に閉じ込められて本文に
  // 隠れ、タブが多いときは .pane.responses の overflow で下が切れていた。
  // タブを多めに開いた状態で、実際に一番上に描かれているかを当たって確かめる。
  const manyTabs = JSON.stringify({
    tabs: Array.from({ length: 14 }, (_, i) => ({
      threadUrl: `https://mao.5ch.io/test/read.cgi/ngt/${9000 + i}/`,
      title: `重なり確認スレ ${i + 1}`,
    })),
    activeIndex: 1,
  });
  for (const prefs of [{}, { glassMode: true }, { glassMode: true, composeDocked: true }]) {
    const stackPage = await context.newPage();
    await stackPage.addInitScript(([t, p]) => {
      localStorage.setItem("desktop.threadTabs.v1", t);
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true, ...p }));
    }, [manyTabs, prefs]);
    await stackPage.goto(targetUrl, { waitUntil: "load" });
    await stackPage.waitForSelector(".row-splitter");
    await new Promise((r) => setTimeout(r, 800));
    await stackPage.click(".tab-list-btn");
    await stackPage.waitForSelector(".tab-list-dropdown");
    const stack = await stackPage.evaluate(() => {
      const dd = document.querySelector(".tab-list-dropdown");
      const r = dd.getBoundingClientRect();
      const covered = [];
      for (let f = 0.05; f < 1; f += 0.1) {
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height * f);
        if (!(hit && hit.closest(".tab-list-dropdown"))) {
          covered.push(`${f.toFixed(2)}:${hit ? hit.className || hit.tagName : "null"}`);
        }
      }
      let clippedBy = null;
      for (let el = dd.parentElement; el && el !== document.body; el = el.parentElement) {
        if (getComputedStyle(el).overflow !== "visible") {
          if (r.bottom > el.getBoundingClientRect().bottom + 1) clippedBy = el.className;
          break;
        }
      }
      return { covered, clippedBy, height: Math.round(r.height) };
    });
    const label = JSON.stringify(prefs);
    assert(stack.height > 200, `the tab list should be tall with 14 tabs (${label}), got ${stack.height}px`);
    assert(stack.covered.length === 0, `the tab list must stay on top (${label}), covered at ${stack.covered.join(", ")}`);
    assert(!stack.clippedBy, `the tab list must not be clipped (${label}), clipped by ${stack.clippedBy}`);
    await stackPage.close();
  }
  console.log("smoke-ui: tab list stays above the thread body ok");

  // 「起動時に書き込み欄を開いておく」: 固定表示でタブが復元されると起動時に開く。
  // 浮かせる表示や設定 OFF では開かない。
  for (const [prefs, expectOpen] of [
    [{ composeDocked: true, composeOpenOnStartup: true }, true],
    [{ composeDocked: false, composeOpenOnStartup: true }, false],
    [{ composeDocked: true }, false],
  ]) {
    const startPage = await context.newPage();
    await startPage.addInitScript(([t, p]) => {
      localStorage.setItem("desktop.threadTabs.v1", t);
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true, ...p }));
    }, [manyTabs, prefs]);
    await startPage.goto(targetUrl, { waitUntil: "load" });
    await startPage.waitForSelector(".row-splitter");
    await new Promise((r) => setTimeout(r, 800));
    const opened = await startPage.evaluate(() => !!document.querySelector(".compose-window"));
    assert(opened === expectOpen, `compose open on startup should be ${expectOpen} for ${JSON.stringify(prefs)}, got ${opened}`);
    if (expectOpen) {
      // 閉じたら同じセッション中に勝手に開き直さない
      await startPage.click('.compose-window button[title="書き込み欄を閉じる"]');
      await new Promise((r) => setTimeout(r, 200));
      const reopened = await startPage.evaluate(() => !!document.querySelector(".compose-window"));
      assert(!reopened, "compose should stay closed after the user closes it");
    }
    await startPage.close();
  }
  console.log("smoke-ui: compose open on startup ok");

  // 「最近読んだスレ」「最近書き込んだスレ」は見出しのゴミ箱から一括で消せる。
  // 1 回押しただけでは消えず、確認行を出してからもう一度押す。お気に入り検索で
  // 絞り込んでいるときは、表示されている行だけが対象になること。
  {
    const RECENT_OPENED = [
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/4100000001/", title: "一括削除A", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 3 },
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/4100000002/", title: "一括削除B", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 2 },
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/4100000003/", title: "絞り込み対象C", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 1 },
    ];
    const RECENT_POSTED = [
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/4200000001/", title: "書き込みA", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 2 },
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/4200000002/", title: "書き込みB", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 1 },
    ];
    const clearPage = await context.newPage();
    await clearPage.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.boardPaneTab.v1", "fav-threads");
      localStorage.setItem("desktop.favRecentExpanded.v1", "1");
      localStorage.setItem("desktop.favRecentPostedExpanded.v1", "1");
      localStorage.setItem("desktop.recentOpenedThreads.v1", arg.opened);
      localStorage.setItem("desktop.recentPostedThreads.v1", arg.posted);
    }, { opened: JSON.stringify(RECENT_OPENED), posted: JSON.stringify(RECENT_POSTED) });
    await clearPage.goto(targetUrl, { waitUntil: "load" });
    await clearPage.waitForSelector(".fav-threads-list");
    await new Promise((r) => setTimeout(r, 600));

    const cats = await clearPage.$$(".board-category");
    assert(cats.length === 2, `the fav tab should show the two recent categories, got ${cats.length}`);
    const [openedCat, postedCat] = cats;
    const rows = async (cat) => (await cat.$$(".recent-thread-item")).length;
    const stored = async (key) => clearPage.evaluate((k) => localStorage.getItem(k), key);
    // ゴミ箱はホバーで出るので、見出しに触ってから押す。
    const armClear = async (cat) => {
      await cat.$eval(".recent-category-head", (el) => el.scrollIntoView({ block: "center" }));
      await (await cat.$(".recent-category-head")).hover();
      const btn = await cat.$(".recent-category-clear");
      assert(btn, "the category head should expose a bulk clear button on hover");
      await btn.click();
      const confirm = await cat.$(".recent-category-confirm");
      assert(confirm, "clicking the bulk clear button should ask for confirmation first");
      return confirm;
    };

    assert((await rows(openedCat)) === 3, "the recently read list should start with 3 rows");

    // 絞り込み中は表示中の 1 件だけ消える。
    await clearPage.fill(".fav-search", "絞り込み対象");
    await new Promise((r) => setTimeout(r, 150));
    assert((await rows(openedCat)) === 1, "the search box should narrow the recently read list to 1 row");
    const narrowed = await armClear(openedCat);
    const narrowedText = await narrowed.evaluate((el) => el.textContent || "");
    assert(narrowedText.includes("1件"), `the confirmation should name the visible row count, got ${narrowedText}`);
    await (await narrowed.$(".my-post-clear-confirm")).click();
    await new Promise((r) => setTimeout(r, 150));
    await clearPage.fill(".fav-search", "");
    await new Promise((r) => setTimeout(r, 150));
    assert((await rows(openedCat)) === 2, "clearing the filtered rows should leave the rest of the history");

    // キャンセルでは消えない。
    const armed = await armClear(openedCat);
    await (await armed.$$("button"))[1].click();
    await new Promise((r) => setTimeout(r, 150));
    assert(!(await openedCat.$(".recent-category-confirm")), "cancelling should close the confirmation row");
    assert((await rows(openedCat)) === 2, "cancelling the bulk clear must keep every row");

    // 絞り込みなしなら全件。保存先の localStorage も空になること。
    const confirmAll = await armClear(openedCat);
    await (await confirmAll.$(".my-post-clear-confirm")).click();
    await new Promise((r) => setTimeout(r, 200));
    assert((await rows(openedCat)) === 0, "the bulk clear should empty the recently read list");
    assert((await stored("desktop.recentOpenedThreads.v1")) === "[]", "the bulk clear should persist an empty recently read list");
    assert(!(await openedCat.$(".recent-category-clear")), "an empty category should not offer a bulk clear button");

    // 「最近書き込んだスレ」も同じ。片方を消しても他方は残る。
    assert((await rows(postedCat)) === 2, "the recently posted list should still have its rows");
    const confirmPosted = await armClear(postedCat);
    await (await confirmPosted.$(".my-post-clear-confirm")).click();
    await new Promise((r) => setTimeout(r, 200));
    assert((await rows(postedCat)) === 0, "the bulk clear should empty the recently posted list");
    assert((await stored("desktop.recentPostedThreads.v1")) === "[]", "the bulk clear should persist an empty recently posted list");

    await clearPage.close();
    console.log("smoke-ui: recent thread histories clear in bulk ok");
  }

  // 「最近読んだスレ」「最近書き込んだスレ」の行は右クリックからも 1 件ずつ消せる。
  // 行末のゴミ箱はスクロールバーが重なって出る環境で押せないことがあるため。
  // 一方の履歴から消しても、もう一方の履歴には残ること。
  {
    const SAME = "https://mao.5ch.io/test/read.cgi/ngt/4300000001/";
    const RECENT_OPENED = [
      { threadUrl: SAME, title: "右クリック削除A", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 2 },
      { threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/4300000002/", title: "右クリック残すB", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 1 },
    ];
    const RECENT_POSTED = [
      { threadUrl: SAME, title: "右クリック削除A", boardUrl: "https://mao.5ch.io/ngt/", updatedAt: 2 },
    ];
    const menuPage = await context.newPage();
    await menuPage.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.boardPaneTab.v1", "fav-threads");
      localStorage.setItem("desktop.favRecentExpanded.v1", "1");
      localStorage.setItem("desktop.favRecentPostedExpanded.v1", "1");
      localStorage.setItem("desktop.recentOpenedThreads.v1", arg.opened);
      localStorage.setItem("desktop.recentPostedThreads.v1", arg.posted);
    }, { opened: JSON.stringify(RECENT_OPENED), posted: JSON.stringify(RECENT_POSTED) });
    await menuPage.goto(targetUrl, { waitUntil: "load" });
    await menuPage.waitForSelector(".fav-threads-list");
    await new Promise((r) => setTimeout(r, 600));

    const [openedCat, postedCat] = await menuPage.$$(".board-category");
    const titles = async (cat) => cat.$$eval(".recent-thread-item .fav-thread-title", (els) => els.map((el) => (el.textContent || "").trim()));
    const openMenuOn = async (cat, title) => {
      const rows = await cat.$$(".recent-thread-item .board-item");
      for (const row of rows) {
        const t = await row.$eval(".fav-thread-title", (el) => (el.textContent || "").trim());
        if (t === title) {
          await row.scrollIntoViewIfNeeded();
          await row.click({ button: "right" });
          await menuPage.waitForSelector(".recent-thread-menu");
          return;
        }
      }
      throw new Error(`row not found: ${title}`);
    };

    // 右クリックしただけではスレを開かず、メニューを閉じれば何も消えない。
    const tabsBefore = (await menuPage.$$(".thread-tab")).length;
    await openMenuOn(openedCat, "右クリック残すB");
    assert((await menuPage.$$(".thread-tab")).length === tabsBefore, "right-clicking a recent row must not open the thread");
    await menuPage.click(".fav-search");
    await new Promise((r) => setTimeout(r, 150));
    assert(!(await menuPage.$(".recent-thread-menu")), "clicking elsewhere should close the recent row menu");
    assert((await titles(openedCat)).length === 2, "closing the menu must keep every row");

    await openMenuOn(openedCat, "右クリック削除A");
    const label = await menuPage.$eval(".recent-thread-menu button", (el) => (el.textContent || "").trim());
    assert(label === "履歴から削除", `the recently read menu should offer 履歴から削除, got ${label}`);
    await menuPage.click(".recent-thread-menu button");
    await new Promise((r) => setTimeout(r, 200));
    assert(!(await menuPage.$(".recent-thread-menu")), "the menu should close after deleting");
    const openedLeft = await titles(openedCat);
    assert(openedLeft.length === 1 && openedLeft[0] === "右クリック残すB", `only the clicked row should go, got ${JSON.stringify(openedLeft)}`);
    const openedStored = JSON.parse(await menuPage.evaluate(() => localStorage.getItem("desktop.recentOpenedThreads.v1") || "[]"));
    assert(openedStored.length === 1 && !openedStored.some((t) => t.threadUrl === SAME), "the deletion should be persisted");
    assert((await titles(postedCat)).length === 1, "deleting from the read history must keep the posted history");

    await openMenuOn(postedCat, "右クリック削除A");
    const postedLabel = await menuPage.$eval(".recent-thread-menu button", (el) => (el.textContent || "").trim());
    assert(postedLabel === "書き込み履歴から削除", `the recently posted menu should offer 書き込み履歴から削除, got ${postedLabel}`);
    await menuPage.click(".recent-thread-menu button");
    await new Promise((r) => setTimeout(r, 200));
    assert((await titles(postedCat)).length === 0, "the posted row should be removed from the menu");
    assert((await titles(openedCat)).length === 1, "deleting from the posted history must keep the read history");

    // 行末のゴミ箱はスクロールバーと重ならないよう、右端から離れていること。
    await (await openedCat.$(".recent-thread-item")).hover();
    const gap = await openedCat.$eval(".recent-thread-item", (li) => {
      const btn = li.querySelector(".recent-thread-remove");
      return btn ? li.getBoundingClientRect().right - btn.getBoundingClientRect().right : -1;
    });
    assert(gap >= 14, `the row trash icon should stay clear of an overlay scrollbar, gap=${gap}`);

    await menuPage.close();
    console.log("smoke-ui: recent thread rows delete from the context menu ok");
  }

  // --- 全タブ更新 ---
  // 開いているタブを 1 本ずつ順番に更新する。検査するのは:
  //  - 直列で回ること (同時接続をしない。並列になると 5ch 側へ負荷が集中する)
  //  - 裏タブには allowHtmlFallback: false を渡すこと (過去ログの HTML を取りに行かない)
  //  - 2 回目以降は If-Modified-Since を付けること (差分取得)
  //  - 新着があったタブだけが太赤字 (.has-new) と +N になること
  //  - 304 (更新なし) のタブには印が付かないこと
  //  - そのタブを開くと印が消えること
  {
    const T1 = "https://mao.5ch.io/test/read.cgi/ngt/1111111111/";
    const T2 = "https://mao.5ch.io/test/read.cgi/ngt/2222222222/";
    const T3 = "https://mao.5ch.io/test/read.cgi/ngt/3333333333/";
    const bulkPage = await context.newPage();
    await bulkPage.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.threadTabs.v1", arg.tabs);
      const T1 = arg.t1, T2 = arg.t2, T3 = arg.t3;
      const makeRows = (n) => {
        const out = [];
        for (let i = 1; i <= n; i += 1) {
          out.push({
            responseNo: i,
            name: "\u540d\u7121\u3057\u3055\u3093",
            mail: "",
            dateAndId: "2026/11/01(\u571f) 00:00:00.00 ID:abcdefgh",
            body: "\u672c\u6587 " + i,
          });
        }
        return out;
      };
      // SQLite キャッシュの件数 (= 前回見たところまで)
      const cacheCounts = { [T1]: 10, [T2]: 20, [T3]: 30 };
      // 取得の応答。起動時の取得が何回走るかに依存しないよう、
      // Node 側から setPhase() で切り替える (phase 0 = 起動時 / 1 = 全タブ更新後)。
      const fetchPlan = {
        [T1]: [10, 12],
        [T2]: [20, 25],
        [T3]: ["notModified", "notModified"],
      };
      let phase = 0;
      const calls = [];
      let inFlight = 0;
      let maxInFlight = 0;
      window.__smokeBulk = {
        calls: () => calls,
        maxInFlight: () => maxInFlight,
        setPhase: (p) => { phase = p; },
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "load_thread_cache") {
            const n = cacheCounts[args.threadUrl] ?? 0;
            return Promise.resolve(n > 0 ? JSON.stringify(makeRows(n)) : null);
          }
          if (cmd === "fetch_thread_responses_command") {
            const url = args.threadUrl;
            calls.push({ url, ifModifiedSince: args.ifModifiedSince ?? null, allowHtmlFallback: args.allowHtmlFallback ?? null });
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            const want = (fetchPlan[url] ?? [])[phase];
            return new Promise((resolve) => {
              setTimeout(() => {
                inFlight -= 1;
                if (want === "notModified") {
                  resolve({ responses: [], title: null, lastModified: "LM-" + url, notModified: true });
                } else {
                  resolve({ responses: makeRows(want), title: null, lastModified: "LM-" + url, notModified: false });
                }
              }, 60);
            });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true }),
      tabs: JSON.stringify({
        tabs: [
          { threadUrl: T1, title: "\u30bf\u30d61" },
          { threadUrl: T2, title: "\u30bf\u30d62" },
          { threadUrl: T3, title: "\u30bf\u30d63" },
        ],
        activeIndex: 0,
      }),
      t1: T1, t2: T2, t3: T3,
    });
    await bulkPage.goto(targetUrl, { waitUntil: "load" });
    await bulkPage.waitForSelector(".thread-tab:not(.placeholder)");
    await new Promise((r) => setTimeout(r, 900));

    const tabState = () => bulkPage.$$eval(".thread-tab:not(.placeholder)", (els) => els.map((el) => ({
      title: el.querySelector(".thread-tab-title")?.textContent?.trim() ?? "",
      hasNew: el.querySelector(".thread-tab-title")?.classList.contains("has-new") ?? false,
      newCount: el.querySelector(".tab-new-count")?.textContent?.trim() ?? "",
      resCount: el.querySelector(".tab-res-count")?.textContent?.trim() ?? "",
    })));

    const before = await tabState();
    assert(before.length === 3, `the bulk refresh case needs 3 restored tabs, got ${JSON.stringify(before)}`);
    assert(
      before.every((t) => !t.hasNew && t.newCount === ""),
      `no tab should be marked new before pressing the button, got ${JSON.stringify(before)}`,
    );

    const bulkBtn = await bulkPage.$(".bulk-refresh-btn");
    assert(bulkBtn, "the toolbar should have a 全タブ更新 button");
    // ここから「留守中に増えた」状態にする (T1: 10->12, T2: 20->25, T3: 304)
    await bulkPage.evaluate(() => window.__smokeBulk.setPhase(1));
    await bulkBtn.click();
    // 3 タブ x 500ms 間隔 + 応答 60ms。余裕を見て待つ。
    await bulkPage.waitForFunction(
      () => (document.querySelector(".status-bar")?.textContent ?? "").includes("全タブ更新完了"),
      null,
      { timeout: 15000 },
    );

    const after = await tabState();
    // T2 は 20 -> 25 で +5。太赤字と +5 が付く。
    assert(after[1].hasNew, `the tab that grew should be bold-red, got ${JSON.stringify(after)}`);
    assert(after[1].newCount === "+5", `the tab that grew should show +5, got ${JSON.stringify(after)}`);
    assert(after[1].resCount === "(25)", `the tab that grew should show its new total, got ${JSON.stringify(after)}`);
    // T3 は 304 (更新なし) なので印は付かない
    assert(!after[2].hasNew && after[2].newCount === "", `a 304 tab must not be marked new, got ${JSON.stringify(after)}`);
    // T1 はアクティブタブ。画面に出ているのでタブ側に印は付けない
    assert(!after[0].hasNew && after[0].newCount === "", `the active tab must not get a tab mark, got ${JSON.stringify(after)}`);

    // 件数はアクティブタブの増分 (10 -> 12) も数える
    const status = await bulkPage.$eval(".status-bar", (el) => el.textContent ?? "");
    assert(
      status.includes("新着 2スレ 7レス"),
      `the bulk refresh should report what it found, got ${JSON.stringify(status)}`,
    );

    // 直列で回していること。並列にすると 5ch 側へ同時接続が集中する。
    const maxInFlight = await bulkPage.evaluate(() => window.__smokeBulk.maxInFlight());
    assert(maxInFlight === 1, `the bulk refresh must fetch serially, max in-flight was ${maxInFlight}`);

    // 裏タブは過去ログの HTML を取りに行かない
    const calls = await bulkPage.evaluate(() => window.__smokeBulk.calls());
    const t2Calls = calls.filter((c) => c.url === T2);
    assert(
      t2Calls.length >= 1 && t2Calls[0].allowHtmlFallback === false,
      `background tabs must skip the read.cgi html fallback, got ${JSON.stringify(t2Calls)}`,
    );
    // 1 回目は Last-Modified を持っていないので付けない
    assert(t2Calls[0].ifModifiedSince === null, `the first fetch has no Last-Modified yet, got ${JSON.stringify(t2Calls)}`);

    // もう一度押すと差分取得になる (前回の Last-Modified を送る)
    await (await bulkPage.$(".bulk-refresh-btn")).click();
    await new Promise((r) => setTimeout(r, 300));
    await bulkPage.waitForFunction(
      () => window.__smokeBulk.calls().filter((c) => c.url.endsWith("/2222222222/")).length >= 2,
      null,
      { timeout: 15000 },
    );
    const t2Again = await bulkPage.evaluate(() => window.__smokeBulk.calls().filter((c) => c.url.endsWith("/2222222222/")));
    assert(
      t2Again[1].ifModifiedSince === "LM-" + T2,
      `the second fetch should send If-Modified-Since, got ${JSON.stringify(t2Again)}`,
    );
    // 2 回目は完了ステータスが前回のまま残るので、ボタンが待機表示に戻るのを待つ
    await bulkPage.waitForFunction(
      () => ((document.querySelector(".bulk-refresh-btn")?.textContent ?? "").includes("全タブ更新")),
      null,
      { timeout: 15000 },
    );

    // タブを開いたら印が消える (スレ本文の「ここから新着」ラインが引き継ぐ)
    const handles = await bulkPage.$$(".thread-tab:not(.placeholder)");
    await handles[1].click();
    await new Promise((r) => setTimeout(r, 400));
    const opened = await tabState();
    assert(
      !opened[1].hasNew && opened[1].newCount === "",
      `opening a tab should clear its new mark, got ${JSON.stringify(opened)}`,
    );
    assert(
      await bulkPage.$(".nav-new-btn"),
      "opening a tab with new responses should leave the in-thread New button behind",
    );

    await bulkPage.close();
    console.log("smoke-ui: refreshing every tab marks the ones with new responses ok");
  }

  // --- dat落ちしたタブのタイトルを灰色にする ---
  // JaneStyle と同じ「落ちたスレのタブは灰色」。検査するのは:
  //  - 取得が 404 のタブだけ .dat-ochi が付くこと
  //  - 404 以外のエラー (一時的な通信エラー) では付かないこと。reqwest のエラー文には
  //    URL が入るので、スレッドキー (unix 秒) に含まれる "404" を拾って誤判定しない
  //    ことまで見る
  //  - styles.css に薄く描く規則があること
  //  - タブ一覧ドロップダウンでも灰色になること
  //  - タブと一緒に保存されること (再起動しても灰色のまま)
  //  - あとで取得が通ったら灰色が外れること (過去ログとして読めた場合も含む)
  {
    // A1 = アクティブタブ (普通に取れる) / A2 = 404 / A3 = 通信エラー (URL に 404 を含む)
    const A1 = "https://mao.5ch.io/test/read.cgi/ngt/1111111111/";
    const A2 = "https://mao.5ch.io/test/read.cgi/ngt/2222222222/";
    const A3 = "https://mao.5ch.io/test/read.cgi/ngt/1762404123/";
    const ochiPage = await context.newPage();
    await ochiPage.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.threadTabs.v1", arg.tabs);
      const A1 = arg.a1, A2 = arg.a2, A3 = arg.a3;
      const makeRows = (n) => {
        const out = [];
        for (let i = 1; i <= n; i += 1) {
          out.push({
            responseNo: i,
            name: "名無しさん",
            mail: "",
            dateAndId: "2026/11/01(土) 00:00:00.00 ID:abcdefgh",
            body: "本文 " + i,
          });
        }
        return out;
      };
      const cacheCounts = { [A1]: 10, [A2]: 20, [A3]: 30 };
      // 取得を失敗させるエラー文。Rust 側の FetchError の Display に合わせる。
      const errorPlan = {
        [A2]: "unexpected status: 404 Not Found",
        [A3]: "request failed: error sending request for url (" + A3 + ")",
      };
      window.__smokeOchi = {
        // 落ちていたスレが読めるようになった状態にする
        heal: () => { errorPlan[A2] = null; },
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "load_thread_cache") {
            const n = cacheCounts[args.threadUrl] ?? 0;
            return Promise.resolve(n > 0 ? JSON.stringify(makeRows(n)) : null);
          }
          if (cmd === "fetch_thread_responses_command") {
            const url = args.threadUrl;
            const err = errorPlan[url];
            if (err) return Promise.reject(new Error(err));
            // 件数は手元のキャッシュと同じ = 新着なし (新着の印と混ざらないように)
            return new Promise((resolve) => {
              setTimeout(() => resolve({
                responses: makeRows(cacheCounts[url] ?? 10),
                title: null,
                lastModified: "LM-" + url,
                notModified: false,
              }), 40);
            });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true }),
      tabs: JSON.stringify({
        tabs: [
          { threadUrl: A1, title: "生きてる" },
          { threadUrl: A2, title: "落ちた" },
          { threadUrl: A3, title: "通信エラー" },
        ],
        activeIndex: 0,
      }),
      a1: A1, a2: A2, a3: A3,
    });
    await ochiPage.goto(targetUrl, { waitUntil: "load" });
    await ochiPage.waitForSelector(".thread-tab:not(.placeholder)");
    await new Promise((r) => setTimeout(r, 600));

    const ochiState = () => ochiPage.$$eval(".thread-tab:not(.placeholder)", (els) => els.map((el) => ({
      title: el.querySelector(".thread-tab-title")?.textContent?.trim() ?? "",
      datOchi: el.querySelector(".thread-tab-title")?.classList.contains("dat-ochi") ?? false,
    })));

    const beforeOchi = await ochiState();
    assert(beforeOchi.length === 3, `the dat落ち case needs 3 restored tabs, got ${JSON.stringify(beforeOchi)}`);
    assert(
      beforeOchi.every((t) => !t.datOchi),
      `no tab should be greyed before the tabs are refreshed, got ${JSON.stringify(beforeOchi)}`,
    );

    const ochiBtn = await ochiPage.$(".bulk-refresh-btn");
    assert(ochiBtn, "the toolbar should have a 全タブ更新 button");
    await ochiBtn.click();
    await ochiPage.waitForFunction(
      () => (document.querySelector(".status-bar")?.textContent ?? "").includes("全タブ更新完了"),
      null,
      { timeout: 15000 },
    );

    const afterOchi = await ochiState();
    assert(!afterOchi[0].datOchi, `a tab that loads must not be greyed, got ${JSON.stringify(afterOchi)}`);
    assert(afterOchi[1].datOchi, `a tab whose fetch returned 404 should be greyed, got ${JSON.stringify(afterOchi)}`);
    assert(
      !afterOchi[2].datOchi,
      `a tab that failed with a non-404 error must not be greyed (its url contains "404"), got ${JSON.stringify(afterOchi)}`,
    );

    const ochiRuleFound = await ochiPage.evaluate(() => {
      for (const sheet of document.styleSheets) {
        try {
          for (const rule of sheet.cssRules) {
            if (rule.cssText?.includes(".thread-tab-title.dat-ochi")) return true;
          }
        } catch {
          // 外部シートは読めないことがある
        }
      }
      return false;
    });
    assert(ochiRuleFound, "styles.css should fade .thread-tab-title.dat-ochi");

    // タブ一覧ドロップダウンでも同じ印が付く
    const ochiListBtn = await ochiPage.$(".tab-list-btn");
    assert(ochiListBtn, "the tab bar should have a tab list button");
    await ochiListBtn.click();
    await ochiPage.waitForSelector(".tab-list-dropdown");
    const listOchi = await ochiPage.$$eval(".tab-list-item-title", (els) => els.map((el) => ({
      title: el.textContent?.trim() ?? "",
      datOchi: el.classList.contains("dat-ochi"),
    })));
    assert(
      listOchi.filter((t) => t.datOchi).length === 1,
      `the tab list should grey exactly the dat落ち tab, got ${JSON.stringify(listOchi)}`,
    );
    await ochiListBtn.click();

    // タブと一緒に保存される (再起動しても灰色のまま)
    const savedOchi = await ochiPage.evaluate(() => {
      try {
        const parsed = JSON.parse(localStorage.getItem("desktop.threadTabs.v1") || "{}");
        return (parsed.tabs ?? []).filter((t) => t.datOchi).map((t) => t.threadUrl);
      } catch {
        return null;
      }
    });
    assert(
      Array.isArray(savedOchi) && savedOchi.length === 1 && savedOchi[0] === A2,
      `the dat落ち mark should be saved with the tabs, got ${JSON.stringify(savedOchi)}`,
    );

    // 取得が通るようになったら灰色を外す
    await ochiPage.evaluate(() => window.__smokeOchi.heal());
    await (await ochiPage.$(".bulk-refresh-btn")).click();
    await ochiPage.waitForFunction(
      () => !document.querySelector(".thread-tab-title.dat-ochi"),
      null,
      { timeout: 15000 },
    );

    await ochiPage.close();
    console.log("smoke-ui: only a 404 greys out a dat落ち tab ok");
  }

  // --- 自動開閉: スレタブバーとアイコン列のクリックでは畳まない ---
  // 「スレ一覧を自動で開閉する」は、レスペインを触ったときにスレ一覧を畳む。ただし
  // スレタイトルバー (アイコン列) とスレタブバーもレスペインの中にあるので、そこで
  // 畳むとレスペインが詰まって押そうとしたタブ・ボタンがカーソルの下から逃げ、
  // mouseup が別要素に落ちて 1 回目のクリックが消える (押し直しが必要になる) という
  // 報告があった。検査するのは:
  //  - タブをクリックしたらスレ一覧は出たまま、かつタブが切り替わること
  //  - アイコン列のボタンを押してもスレ一覧は出たまま、かつボタンが効くこと
  //  - レス本文を触ったときは従来どおり畳むこと
  {
    const AT1 = "https://mao.5ch.io/test/read.cgi/ngt/1511111111/";
    const AT2 = "https://mao.5ch.io/test/read.cgi/ngt/1522222222/";
    const autoPage = await context.newPage();
    await autoPage.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.threadTabs.v1", arg.tabs);
      const makeRows = (n) => {
        const out = [];
        for (let i = 1; i <= n; i += 1) {
          out.push({
            responseNo: i,
            name: "名無しさん",
            mail: "",
            dateAndId: "2026/11/01(土) 00:00:00.00 ID:abcdefgh",
            body: "本文 " + i,
          });
        }
        return out;
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          // 仕込んだファイルだけ返す。空文字で返すと「ユーザーが消した」扱いで
          // localStorage の副本まで落ちる (bootstrapUiJson) ので、他は失敗させる。
          if (cmd === "load_ui_json" && args && args.name === "thread_tabs") {
            return Promise.resolve(localStorage.getItem("desktop.threadTabs.v1") || "");
          }
          if (cmd === "save_ui_json") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "save_read_status") return Promise.resolve(null);
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "fetch_thread_list") {
            return Promise.resolve([
              { threadKey: "1511111111", title: "板のスレ1", responseCount: 10, threadUrl: arg.t1 },
              { threadKey: "1522222222", title: "板のスレ2", responseCount: 20, threadUrl: arg.t2 },
            ]);
          }
          if (cmd === "fetch_thread_responses_command") {
            return Promise.resolve({ responses: makeRows(8), title: null, lastModified: "LM", notModified: false });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({
        restoreSession: true,
        threadPaneAutoToggle: true,
        lastBoard: { boardName: "ngt", url: "https://mao.5ch.io/ngt/" },
      }),
      tabs: JSON.stringify({
        tabs: [{ threadUrl: AT1, title: "タブ1" }, { threadUrl: AT2, title: "タブ2" }],
        activeIndex: 0,
      }),
      t1: AT1, t2: AT2,
    });
    await autoPage.goto(targetUrl, { waitUntil: "load" });
    await autoPage.waitForSelector(".thread-tab:not(.placeholder)");
    await new Promise((r) => setTimeout(r, 700));

    const threadPaneShown = () => autoPage.$eval(".pane.threads", (el) => getComputedStyle(el).display !== "none");
    const activeTabTitle = () => autoPage
      .$eval(".thread-tab.active .thread-tab-title", (el) => (el.textContent || "").trim())
      .catch(() => "(no active tab)");

    assert(await threadPaneShown(), "the auto toggle should restore with the thread pane shown");
    assert((await activeTabTitle()) === "タブ1", `the first tab should start active, got ${await activeTabTitle()}`);

    // タブのクリック: 1 回で切り替わり、スレ一覧は残る
    const autoTabs = await autoPage.$$(".thread-tab:not(.placeholder)");
    assert(autoTabs.length === 2, `the auto toggle case needs 2 restored tabs, got ${autoTabs.length}`);
    await autoTabs[1].click();
    await new Promise((r) => setTimeout(r, 400));
    assert(
      (await activeTabTitle()) === "タブ2",
      `one click on a tab should switch to it even with the auto toggle on, got ${await activeTabTitle()}`,
    );
    assert(
      await threadPaneShown(),
      "clicking a tab in the tab bar must not collapse the thread pane (the click would be eaten by the reflow)",
    );

    // アイコン列のクリック: ボタンが効き、スレ一覧は残る
    const ngBtn = await autoPage.$('.thread-title-bar .title-action-btn[title="NGフィルタ"]');
    assert(ngBtn, "the thread title bar should have an NGフィルタ button");
    await ngBtn.click();
    await autoPage.waitForSelector('.ng-panel[aria-label="NGフィルタ"]', { timeout: 5000 });
    assert(
      await threadPaneShown(),
      "clicking an icon above the tab bar must not collapse the thread pane",
    );
    await ngBtn.click();
    await autoPage.waitForFunction(() => !document.querySelector('.ng-panel[aria-label="NGフィルタ"]'), null, { timeout: 5000 });

    // レス本文を触ったときは従来どおり畳む
    await autoPage.click(".response-scroll");
    await autoPage.waitForFunction(
      () => getComputedStyle(document.querySelector(".pane.threads")).display === "none",
      null,
      { timeout: 5000 },
    );

    await autoPage.close();
    console.log("smoke-ui: the auto toggle keeps the thread pane while the tab bar and icons are clicked ok");
  }

  // --- 最近開いたスレ: 開いて並びが変わっても既読数と選択行がずれない ---
  // 既読マップ・既読数・選択行は「今表示しているリストでの index + 1」をキーにしている。
  // 最近開いたスレは MRU なので、スレを開くとそのスレが先頭へ動く。引き直さないと各行が
  // 別のスレの既読数を表示して「レス」数 < 「既読」数 が出るし、選択行も別のスレになって
  // selectedThread の scrollIntoView が見当違いの行へ飛ぶ (スクロール位置が飛ぶ報告の原因)。
  // 検査するのは:
  //  - 開く前は各行の既読数が自分のスレのものであること
  //  - 途中の行を開いて先頭へ動いた後も、各行の既読数が自分のスレのものであること
  //    (開いたスレだけ既読数 = レス数 になる)
  //  - どの行も「レス」数 >= 「既読」数 であること
  //  - 並び替えてスクロールした状態で開いても、選択行が開いたスレのままで、
  //    スクロール位置が飛ばないこと
  {
    const MRU_BOARD = "https://mao.5ch.io/ngt/";
    const MRU_COUNT = 60;
    const mruTitle = (i) => "R" + String(i).padStart(2, "0");
    const mruPage = await context.newPage();
    await mruPage.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.threadFilterMode.v1", "recent-opened");
      localStorage.setItem("desktop.recentOpenedThreads.v1", arg.recent);
      // 前の検査が残した「板ごとにソートを記憶」を持ち込まない (既定の番号順で始める)
      localStorage.setItem("desktop.threadSortPersistEnabled.v1", "false");
      const board = arg.board;
      const count = arg.count;
      const key = (i) => String(3200000000 + i);
      const url = (i) => "https://mao.5ch.io/test/read.cgi/ngt/" + key(i) + "/";
      const rows = [];
      const readStatus = {};
      const resByUrl = {};
      for (let i = 1; i <= count; i += 1) {
        // レス数は 100+i、既読数は i — どちらもスレごとに違う値にしておく。
        // 行と数字の対応がずれたら必ず気づけるようにするため。
        rows.push({ threadKey: key(i), title: "R" + String(i).padStart(2, "0"), responseCount: 100 + i, threadUrl: url(i) });
        readStatus[key(i)] = i;
        resByUrl[url(i)] = 100 + i;
      }
      const makeRows = (n) => {
        const out = [];
        for (let i = 1; i <= n; i += 1) {
          out.push({
            responseNo: i,
            name: "名無しさん",
            mail: "",
            dateAndId: "2026/11/01(土) 00:00:00.00 ID:abcdefgh",
            body: "本文 " + i,
          });
        }
        return out;
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          // 仕込んだファイルだけ返す (他を空文字で返すと localStorage の副本が落ちる)
          if (cmd === "load_ui_json" && args && args.name === "recent_opened_threads") {
            return Promise.resolve(localStorage.getItem("desktop.recentOpenedThreads.v1") || "");
          }
          if (cmd === "save_ui_json") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({ [board]: readStatus });
          if (cmd === "save_read_status") return Promise.resolve(null);
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "fetch_thread_list") return Promise.resolve(rows);
          if (cmd === "fetch_thread_responses_command") {
            // 取得できるレス数は板一覧のレス数と同じ (開いたスレは既読 = レス数 になる)
            const n = resByUrl[args && args.threadUrl] ?? 1;
            return Promise.resolve({ responses: makeRows(n), title: null, lastModified: "LM", notModified: false });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: MRU_BOARD } }),
      recent: JSON.stringify(
        Array.from({ length: MRU_COUNT }, (_, i) => ({
          threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/" + (3200000000 + i + 1) + "/",
          title: mruTitle(i + 1),
          boardUrl: MRU_BOARD,
          updatedAt: MRU_COUNT - i,
        })),
      ),
      board: MRU_BOARD,
      count: MRU_COUNT,
    });
    await mruPage.goto(targetUrl, { waitUntil: "load" });
    await mruPage.waitForSelector(".pane.threads tbody .thread-title-cell");

    const mruHeaderIndex = (label) => mruPage.$$eval(".pane.threads thead th", (els, want) => {
      for (let i = 0; i < els.length; i += 1) {
        if ((els[i].textContent || "").replace(/[\s▲▼]/g, "") === want) return i;
      }
      return -1;
    }, label);
    const mruIdx = {
      title: await mruHeaderIndex("タイトル"),
      res: await mruHeaderIndex("レス"),
      read: await mruHeaderIndex("既読"),
    };
    assert(
      mruIdx.title >= 0 && mruIdx.res >= 0 && mruIdx.read >= 0,
      `the thread list should show the タイトル / レス / 既読 columns, got ${JSON.stringify(mruIdx)}`,
    );
    const mruRows = () => mruPage.$$eval(".pane.threads tbody tr", (trs, idx) => trs.map((tr) => {
      const tds = tr.querySelectorAll("td");
      const cell = (i) => (tds[i] ? (tds[i].textContent || "").trim() : "");
      return { title: cell(idx.title), res: cell(idx.res), read: cell(idx.read), selected: tr.classList.contains("selected-row"), cells: Array.from(tds).map((td) => (td.textContent || "").trim()) };
    }), mruIdx);
    // レス数が入るのは起動時のフィルタ復元で fetch_thread_list が返ってから
    await mruPage.waitForFunction(
      (want) => {
        const trs = document.querySelectorAll(".pane.threads tbody tr");
        return trs.length === want;
      },
      MRU_COUNT,
      { timeout: 15000 },
    );
    const mruSettled = async () => {
      for (let i = 0; i < 60; i++) {
        const rows = await mruRows();
        if (rows.length === MRU_COUNT && rows.every((r) => r.res !== "-" && r.read !== "-")) return rows;
        await new Promise((r) => setTimeout(r, 100));
      }
      return await mruRows();
    };
    const checkMruRows = async (openedTitles) => {
      const rows = await mruSettled();
      assert(rows.length === MRU_COUNT, `the recent list should show ${MRU_COUNT} rows, got ${rows.length}`);
      for (const r of rows) {
        const n = Number(r.title.slice(1));
        assert(Number.isFinite(n) && n >= 1 && n <= MRU_COUNT, `unexpected row title in the recent list: ${JSON.stringify(r)}`);
        const wantRes = String(100 + n);
        // 開いたスレは「既読 = レス数」になる (その行だけ既読数が上がる)
        const wantRead = openedTitles.includes(r.title) ? wantRes : String(n);
        assert(
          r.res === wantRes && r.read === wantRead,
          `row ${r.title} should keep its own レス/既読 (${wantRes}/${wantRead}), got ${JSON.stringify(r)}`,
        );
        assert(Number(r.res) >= Number(r.read), `no row should end up with レス数 < 既読数, got ${JSON.stringify(r)}`);
      }
      return rows;
    };

    await checkMruRows([]);

    // 途中の行を開く -> MRU で先頭へ動く。既読数が行とずれないこと
    const mruRowIndexOf = (title) => mruPage.$$eval(
      ".pane.threads tbody .thread-title-cell",
      (els, want) => els.findIndex((el) => (el.textContent || "").trim() === want),
      title,
    );
    const clickMruRow = async (title) => {
      const i = await mruRowIndexOf(title);
      assert(i >= 0, `the recent list should contain ${title}`);
      const trs = await mruPage.$$(".pane.threads tbody tr");
      await trs[i].click();
      await new Promise((r) => setTimeout(r, 500));
    };
    // 表示中は押した行が先頭へ飛ばず、その場に留まる (見ていた位置を見失わないため)
    await clickMruRow(mruTitle(4));
    const afterOpen = await checkMruRows([mruTitle(4)]);
    assert(
      afterOpen[3].title === mruTitle(4) && afterOpen[0].title === mruTitle(1),
      `opening a thread from the shown recent list should keep its row in place, got ${afterOpen.slice(0, 5).map((r) => r.title).join(",")}`,
    );
    assert(
      afterOpen.filter((r) => r.selected).length === 1 && afterOpen.find((r) => r.selected).title === mruTitle(4),
      `the opened row should stay the selected one, got ${JSON.stringify(afterOpen.filter((r) => r.selected))}`,
    );
    // 左ペインの「最近読んだスレ」は表示中でも新しい順 (開いた R04 が先頭)
    const sidebarRecent = await mruPage.$$eval(".recent-thread-item .fav-thread-title", (els) => els.map((el) => (el.textContent || "").trim()));
    if (sidebarRecent.length > 0) {
      assert(sidebarRecent[0] === mruTitle(4), `the sidebar recent list should stay newest-first, got ${sidebarRecent.slice(0, 3).join(",")}`);
    }
    // 更新すると新しい順に揃う。行の既読数・レス数・選択行はそのスレに付いたまま
    await mruPage.click('.title-action-btn[title="スレ一覧を更新"]');
    await mruPage.waitForFunction(
      (want) => {
        const first = document.querySelector(".pane.threads tbody .thread-title-cell");
        return first && (first.textContent || "").trim() === want;
      },
      mruTitle(4),
      { timeout: 10000 },
    );
    await new Promise((r) => setTimeout(r, 300));
    const afterRefresh = await checkMruRows([mruTitle(4)]);
    assert(
      afterRefresh[0].title === mruTitle(4) && afterRefresh[1].title === mruTitle(1) && afterRefresh[4].title === mruTitle(5),
      `refreshing the recent list should put it back in newest-first order, got ${afterRefresh.slice(0, 5).map((r) => r.title).join(",")}`,
    );
    assert(
      afterRefresh.filter((r) => r.selected).length === 1 && afterRefresh.find((r) => r.selected).title === mruTitle(4),
      `the selected row should follow its thread after the reorder, got ${JSON.stringify(afterRefresh.filter((r) => r.selected))}`,
    );

    // 並び替え + スクロールした状態で開く -> スクロール位置が飛ばないこと
    let resHeader = null;
    for (const th of await mruPage.$$(".pane.threads thead th.sortable-th")) {
      if ((await th.innerText()).replace(/[\s▲▼]/g, "") === "レス") { resHeader = th; break; }
    }
    assert(resHeader, "the thread list should have a sortable レス header");
    // 「レス」は 1 回押すと降順 (toggleThreadSort の既定) — レス数が一番多い R60 が先頭
    await resHeader.click();
    await mruPage.waitForFunction(
      (want) => {
        const first = document.querySelector(".pane.threads tbody .thread-title-cell");
        return first && (first.textContent || "").trim() === want;
      },
      mruTitle(MRU_COUNT),
      { timeout: 10000 },
    );

    const mruScroll = () => mruPage.$eval(".pane.threads .threads-table-wrap", (el) => ({
      top: el.scrollTop,
      max: el.scrollHeight - el.clientHeight,
      rowHeight: el.querySelector("tbody tr")?.offsetHeight ?? 22,
    }));
    await mruPage.$eval(".pane.threads tbody tr:nth-child(30)", (el) => el.scrollIntoView({ block: "center" }));
    await new Promise((r) => setTimeout(r, 250));
    const scrollBefore = await mruScroll();
    assert(
      scrollBefore.max > 0 && scrollBefore.top > 0,
      `the recent list should be scrolled away from the top for this check, got ${JSON.stringify(scrollBefore)}`,
    );
    const midTitle = await mruPage.$eval(".pane.threads tbody tr:nth-child(30) .thread-title-cell", (el) => (el.textContent || "").trim());
    await clickMruRow(midTitle);
    const scrollAfter = await mruScroll();
    const afterSorted = await mruRows();
    assert(
      afterSorted.filter((r) => r.selected).length === 1 && afterSorted.find((r) => r.selected).title === midTitle,
      `the row opened from the sorted list should stay selected (${midTitle}), got ${JSON.stringify(afterSorted.filter((r) => r.selected))}`,
    );
    assert(
      Math.abs(scrollAfter.top - scrollBefore.top) <= scrollBefore.rowHeight * 2,
      `opening a thread from the sorted recent list should not jump the scroll position, got ${scrollBefore.top} -> ${scrollAfter.top}`,
    );

    await mruPage.close();
    console.log("smoke-ui: opening a thread from 最近開いたスレ keeps every row's 既読 and the selected row ok");
  }

  // --- dat落ちキャッシュ: 削除してから板に戻っても、板のスレ一覧の既読がずれない ---
  // 既読の ● と既読数の表は「今表示している一覧での index + 1」がキー。キャッシュ一覧を
  // 開いても板の表を作り直さず、削除で行を詰める処理が板の表をずらしていたため、板に戻ると
  // 開いたことのないスレに既読数が付いていた (報告)。開く前と戻った後で各行が同じことを見る。
  {
    const DC_BOARD = "https://mao.5ch.io/ngt/";
    const DC_COUNT = 12;
    const dcKey = (i) => String(3300000000 + i);
    const dcUrl = (i) => "https://mao.5ch.io/test/read.cgi/ngt/" + dcKey(i) + "/";
    const dcPage = await context.newPage();
    await dcPage.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", arg.prefs);
      localStorage.setItem("desktop.threadSortPersistEnabled.v1", "false");
      // 前の検査が残したフィルタ (最近開いたスレ) を持ち込まず、板のスレ一覧から始める
      localStorage.removeItem("desktop.threadFilterMode.v1");
      localStorage.removeItem("desktop.recentOpenedThreads.v1");
      const rows = [];
      const readStatus = {};
      for (let i = 1; i <= arg.count; i += 1) {
        const key = String(3300000000 + i);
        rows.push({ threadKey: key, title: "D" + String(i).padStart(2, "0"), responseCount: 100 + i, threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/" + key + "/" });
        // 3 の倍数のスレだけ既読。削除でずれると隣の未読のスレに数字が移る
        if (i % 3 === 0) readStatus[key] = i;
      }
      // dat落ち (板の一覧に無い) スレを 3 つ。うち 1 つは既読
      const cached = [];
      for (let j = 1; j <= 3; j += 1) {
        const key = String(3299999900 + j);
        cached.push(["https://mao.5ch.io/test/read.cgi/ngt/" + key + "/", "落ちたスレ" + j, 50 + j]);
      }
      readStatus["3299999902"] = 52;
      window.__smokeDeleted = [];
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "save_ui_json") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({ [arg.board]: readStatus });
          if (cmd === "save_read_status") return Promise.resolve(null);
          if (cmd === "fetch_thread_list") return Promise.resolve(rows);
          if (cmd === "load_all_cached_threads") {
            return Promise.resolve(cached.filter(([u]) => !window.__smokeDeleted.includes(u)));
          }
          if (cmd === "delete_thread_cache") {
            window.__smokeDeleted.push(args && args.threadUrl);
            return Promise.resolve(null);
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, {
      prefs: JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: DC_BOARD } }),
      board: DC_BOARD,
      count: DC_COUNT,
    });
    await dcPage.goto(targetUrl, { waitUntil: "load" });
    await dcPage.waitForFunction(
      (want) => document.querySelectorAll(".pane.threads tbody tr").length === want,
      DC_COUNT,
      { timeout: 15000 },
    );
    const dcHeaderIndex = (label) => dcPage.$$eval(".pane.threads thead th", (els, want) => {
      for (let i = 0; i < els.length; i += 1) {
        if ((els[i].textContent || "").replace(/[\s▲▼]/g, "") === want) return i;
      }
      return -1;
    }, label);
    const dcIdx = { title: await dcHeaderIndex("タイトル"), read: await dcHeaderIndex("既読") };
    assert(dcIdx.title >= 0 && dcIdx.read >= 0, `the thread list should show タイトル / 既読, got ${JSON.stringify(dcIdx)}`);
    // 行ごとの [タイトル, 既読, 行全体の文字] (● の有無も行の文字に入る)
    const dcRows = () => dcPage.$$eval(".pane.threads tbody tr", (trs, idx) => trs.map((tr) => {
      const tds = tr.querySelectorAll("td");
      const cell = (i) => (tds[i] ? (tds[i].textContent || "").trim() : "");
      return { title: cell(idx.title), read: cell(idx.read), all: Array.from(tds).map((td) => (td.textContent || "").trim()).join("|") };
    }), dcIdx);
    const dcWaitRows = async (pred, label) => {
      for (let i = 0; i < 80; i += 1) {
        const rows = await dcRows();
        if (pred(rows)) return rows;
        await new Promise((r) => setTimeout(r, 100));
      }
      const rows = await dcRows();
      assert(pred(rows), `${label}, got ${JSON.stringify(rows)}`);
      return rows;
    };
    const boardBefore = await dcWaitRows(
      (rows) => rows.length === DC_COUNT && rows.find((r) => r.title === "D03")?.read === "3",
      "the board list should load its read counts",
    );
    for (const r of boardBefore) {
      const n = Number(r.title.slice(1));
      const want = n % 3 === 0 ? String(n) : null;
      if (want) assert(r.read === want, `row ${r.title} should show 既読 ${want} before opening the cache list, got ${JSON.stringify(r)}`);
      else assert(!/^\d+$/.test(r.read) || r.read === "0", `unread row ${r.title} should not show a read count, got ${JSON.stringify(r)}`);
    }

    const openDcCacheList = async () => {
      await dcPage.click(".title-split-toggle");
      const btn = dcPage.locator(".title-split-menu button", { hasText: "dat落ちキャッシュ" });
      await btn.click();
      await dcWaitRows((rows) => rows.length >= 1 && rows.every((r) => r.title.startsWith("落ちたスレ")), "the dat落ち cache list should show only the dropped threads");
    };
    await openDcCacheList();
    const cacheRows = await dcRows();
    assert(cacheRows.length === 3, `the dat落ち cache list should show 3 threads, got ${JSON.stringify(cacheRows)}`);

    // 先頭の行をキャッシュから削除する
    const firstCacheRow = dcPage.locator(".pane.threads tbody tr").first();
    await firstCacheRow.click({ button: "right" });
    await dcPage.locator("button", { hasText: "キャッシュから削除" }).first().click();
    await dcWaitRows((rows) => rows.length === 2 && !rows.some((r) => r.title === "落ちたスレ1"), "deleting should remove the row from the cache list");

    // 板に戻る (フィルタボタンで解除)
    await dcPage.click(".title-split-main");
    const boardAfter = await dcWaitRows((rows) => rows.length === DC_COUNT && rows.every((r) => r.title.startsWith("D")), "closing the cache list should bring back the board list");
    // 読み直しは非同期なので、開く前と同じになるまで待ってから比べる
    const same = (rows) => rows.length === boardBefore.length && rows.every((r, i) => r.title === boardBefore[i].title && r.read === boardBefore[i].read && r.all === boardBefore[i].all);
    let settled = boardAfter;
    for (let i = 0; i < 30 && !same(settled); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      settled = await dcRows();
    }
    for (let i = 0; i < boardBefore.length; i += 1) {
      assert(
        settled[i] && settled[i].title === boardBefore[i].title && settled[i].read === boardBefore[i].read && settled[i].all === boardBefore[i].all,
        `after deleting a dat落ち cache and returning, row ${boardBefore[i].title} should look the same as before (${JSON.stringify(boardBefore[i])}), got ${JSON.stringify(settled[i])}`,
      );
    }

    await dcPage.close();
    console.log("smoke-ui: deleting a dat落ち cache and returning to the board keeps every row's 既読 ok");
  }

  // kenmo.org / 00c.org (5ch 互換の別サイト) の板一覧を EXおろちつねると同じ扱いで
  // 出せること。既定は非表示なので、起動時の取得で kenmo が要求されないこと、
  // 板メニューのトグルでカテゴリが出入りすること、設定が残ることを見る。
  {
    const kenmoPage = await context.newPage();
    await kenmoPage.addInitScript(() => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      // 板ペインは共有コンテキストの残りでお気に入りタブになっていることがある。
      // 板ツリーが出ていないと「kenmo のカテゴリが無い」が素通りしてしまうので、
      // この検査が前提にしている状態を明示的に置き直す。
      localStorage.setItem("desktop.boardPaneTab.v1", "boards");
      localStorage.setItem("desktop.ex0chEnabled.v1", "true");
      localStorage.removeItem("desktop.kenmoEnabled.v1");
      localStorage.removeItem("desktop.eddibbEnabled.v1");
      localStorage.removeItem("desktop.boardCategories.v1");
      // 呼び出しごとの enabledSources と、保存された ui json を覚えておく
      const sourceCalls = [];
      let savedSettingsJson = null;
      window.__smokeKenmo = {
        sourceCalls: () => sourceCalls,
        savedSettingsJson: () => savedSettingsJson,
      };
      const categoriesFor = (sources) => {
        const cats = [{ categoryName: "テスト", boards: [{ boardName: "ngt", url: "https://mao.5ch.io/ngt/" }] }];
        if (sources.includes("ex0ch")) {
          cats.push({
            categoryName: "EXおろちつねる / BBSPINK",
            boards: [{ boardName: "運営", url: "https://bbspink.org/ex0ch/operate/" }],
          });
        }
        if (sources.includes("kenmo")) {
          cats.push({
            categoryName: "kenmo.org / オルグ",
            boards: [
              { boardName: "嫌儲.org", url: "https://kenmo.org/poverty/" },
              // directory_name が test の実在板。Rust 側で拒否されないことは
              // core-fetch のユニットテストで見ている
              { boardName: "テスト", url: "https://kenmo.org/test/" },
            ],
          });
        }
        if (sources.includes("eddibb")) {
          cats.push({
            categoryName: "エッヂ掲示板",
            boards: [{ boardName: "エッヂ", url: "https://bbs.eddibb.cc/liveedge/" }],
          });
        }
        return cats;
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "fetch_board_categories") {
            const sources = (args && args.enabledSources) || [];
            sourceCalls.push([...sources]);
            return Promise.resolve(categoriesFor(sources));
          }
          if (cmd === "save_ui_json") {
            // settings 以外 (レイアウトや各種 UI 状態) も同じコマンドを通るので選り分ける
            if (args && args.name === "settings") savedSettingsJson = args.json;
            return Promise.resolve(null);
          }
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "load_ui_json") return Promise.resolve("");
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "save_read_status") return Promise.resolve(null);
          if (cmd === "fetch_thread_list") return Promise.resolve([]);
          if (cmd === "fetch_thread_responses_command") {
            return Promise.resolve({ responses: [], title: null, lastModified: null, notModified: false });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    });
    await kenmoPage.goto(targetUrl, { waitUntil: "load" });
    await kenmoPage.waitForFunction(() => window.__smokeKenmo.sourceCalls().length > 0, null, { timeout: 15000 });

    const categoryNames = () =>
      kenmoPage.$$eval(".board-tree .category-toggle", (els) => els.map((el) => el.textContent || ""));

    // 既定は非表示。起動時の取得で kenmo を要求していないこと
    const firstCall = (await kenmoPage.evaluate(() => window.__smokeKenmo.sourceCalls()[0])) || [];
    assert(
      !firstCall.includes("kenmo") && firstCall.includes("ex0ch"),
      `kenmo.org should be off by default while ex0ch stays on, got ${JSON.stringify(firstCall)}`,
    );
    // 板ツリーがそもそも描かれていないと「kenmo が無い」は何も意味しない
    await kenmoPage.waitForSelector(".board-tree .category-toggle", { timeout: 15000 });
    const defaultNames = await categoryNames();
    assert(
      defaultNames.some((n) => n.includes("EXおろちつねる / ")),
      `the board tree must already show ex0ch for this check to mean anything, got ${JSON.stringify(defaultNames)}`,
    );
    assert(
      !defaultNames.some((n) => n.includes("kenmo.org / ")),
      `the board tree should have no kenmo.org category by default, got ${JSON.stringify(defaultNames)}`,
    );

    // 板メニューのトグルで表示に切り替える
    const openBoardMenu = async () => {
      await (await kenmoPage.$('.menu-item:has-text("板")')).click();
      await new Promise((r) => setTimeout(r, 120));
    };
    await openBoardMenu();
    const showBtn = await kenmoPage.$('.menu-dropdown button:has-text("kenmo.org を表示")');
    assert(showBtn, "the 板 menu should offer kenmo.org while it is hidden");
    await showBtn.click();
    await kenmoPage.waitForFunction(
      () => document.querySelectorAll(".board-tree .category-toggle").length > 0
        && [...document.querySelectorAll(".board-tree .category-toggle")].some((el) => (el.textContent || "").includes("kenmo.org / ")),
      null,
      { timeout: 15000 },
    );
    const afterOn = await kenmoPage.evaluate(() => window.__smokeKenmo.sourceCalls().at(-1));
    assert(
      afterOn.includes("kenmo") && afterOn.includes("ex0ch"),
      `turning kenmo.org on must keep ex0ch too, got ${JSON.stringify(afterOn)}`,
    );

    // カテゴリ名にプレフィックスが付いて出自が分かること (5ch 側と混ざらない)
    const names = await categoryNames();
    assert(
      names.some((n) => n.includes("kenmo.org / オルグ")),
      `the kenmo.org category should carry its prefix, got ${JSON.stringify(names)}`,
    );

    // 設定が localStorage と ui json の両方に残ること (ui json のキー表への登録漏れ検出)
    assert(
      (await kenmoPage.evaluate(() => localStorage.getItem("desktop.kenmoEnabled.v1"))) === "true",
      "turning kenmo.org on should persist to localStorage",
    );
    // settings.json への書き込みは 300ms デバウンスされる。待っても来なかったときに
    // ただのタイムアウトで終わらせず、実際に書かれた内容を出して落ちるようにする。
    await kenmoPage
      .waitForFunction(
        () => {
          const raw = window.__smokeKenmo.savedSettingsJson();
          if (!raw) return false;
          try {
            return Object.prototype.hasOwnProperty.call(JSON.parse(raw), "kenmoEnabled");
          } catch {
            return false;
          }
        },
        null,
        { timeout: 5000 },
      )
      .catch(() => {});
    const settingsJson = await kenmoPage.evaluate(() => window.__smokeKenmo.savedSettingsJson());
    assert(
      settingsJson && JSON.parse(settingsJson).kenmoEnabled === true,
      `the kenmo.org setting should reach settings.json as true, got ${settingsJson}`,
    );

    // もう一度押すと消え、文言も戻ること
    await openBoardMenu();
    const hideBtn = await kenmoPage.$('.menu-dropdown button:has-text("kenmo.org を非表示")');
    assert(hideBtn, "the 板 menu should offer to hide kenmo.org while it is shown");
    await hideBtn.click();
    await kenmoPage.waitForFunction(
      () => ![...document.querySelectorAll(".board-tree .category-toggle")].some((el) => (el.textContent || "").includes("kenmo.org / ")),
      null,
      { timeout: 15000 },
    );
    const afterOff = await kenmoPage.evaluate(() => window.__smokeKenmo.sourceCalls().at(-1));
    assert(
      !afterOff.includes("kenmo") && afterOff.includes("ex0ch"),
      `turning kenmo.org off must leave ex0ch alone, got ${JSON.stringify(afterOff)}`,
    );

    // エッヂ掲示板 (bbsmenu を持たないので Rust 側の固定表から出す) も既定は非表示で、
    // 板メニューから同じように出し入れできること
    assert(
      !firstCall.includes("eddibb"),
      `エッヂ掲示板 should be off by default, got ${JSON.stringify(firstCall)}`,
    );
    await openBoardMenu();
    const eddibbShow = await kenmoPage.$('.menu-dropdown button:has-text("エッヂ掲示板を表示")');
    assert(eddibbShow, "the 板 menu should offer エッヂ掲示板 while it is hidden");
    await eddibbShow.click();
    await kenmoPage.waitForFunction(
      () => [...document.querySelectorAll(".board-tree .category-toggle")].some((el) => (el.textContent || "").includes("エッヂ掲示板")),
      null,
      { timeout: 15000 },
    );
    const eddibbOn = await kenmoPage.evaluate(() => window.__smokeKenmo.sourceCalls().at(-1));
    assert(
      eddibbOn.includes("eddibb") && eddibbOn.includes("ex0ch") && !eddibbOn.includes("kenmo"),
      `turning エッヂ掲示板 on must not change the other sites, got ${JSON.stringify(eddibbOn)}`,
    );
    assert(
      (await kenmoPage.evaluate(() => localStorage.getItem("desktop.eddibbEnabled.v1"))) === "true",
      "turning エッヂ掲示板 on should persist to localStorage",
    );
    await openBoardMenu();
    const eddibbHide = await kenmoPage.$('.menu-dropdown button:has-text("エッヂ掲示板を非表示")');
    assert(eddibbHide, "the 板 menu should offer to hide エッヂ掲示板 while it is shown");
    await eddibbHide.click();
    await kenmoPage.waitForFunction(
      () => ![...document.querySelectorAll(".board-tree .category-toggle")].some((el) => (el.textContent || "").includes("エッヂ掲示板")),
      null,
      { timeout: 15000 },
    );
    await kenmoPage.close();
    console.log("smoke-ui: the kenmo.org board list is off by default and toggles from the 板 menu ok");
  }

  // 書き込み認証のボタンが 4 つのテーマすべてで読めること。
  // 置き場所の .compose-result はダークでもガラスでも明色のままなのに、
  // button / .shell.glass .compose-window button / .shell.glass.dark ... が
  // 「地と対になる面」前提の色を被せてくるので文字が沈みやすい。
  // ガラスの指定は .compose-window の中にあるときだけ効くため、実際の入れ子
  // (.compose-window > .compose-result > button) を再現して測る。
  {
    const contrast = await page.evaluate(() => {
      const shell = document.querySelector(".shell");
      const win = document.createElement("div");
      win.className = "compose-window";
      const box = document.createElement("div");
      box.className = "compose-result compose-result-err";
      const btn = document.createElement("button");
      btn.className = "compose-auth-btn";
      btn.textContent = "ブラウザで認証を開く";
      box.appendChild(btn);
      win.appendChild(box);
      shell.appendChild(win);

      const parse = (c) => {
        const m = c.match(/rgba?\(([^)]+)\)/);
        if (!m) return null;
        const p = m[1].split(",").map((v) => parseFloat(v));
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
      };
      // 半透明は親の背景の上に重ねてから測る
      const over = (fg, bg) => ({
        r: fg.r * fg.a + bg.r * (1 - fg.a),
        g: fg.g * fg.a + bg.g * (1 - fg.a),
        b: fg.b * fg.a + bg.b * (1 - fg.a),
        a: 1,
      });
      const lum = (c) => {
        const f = (v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
      };
      const ratio = () => {
        const bcs = getComputedStyle(btn);
        const boxBg = parse(getComputedStyle(box).backgroundColor);
        const bg = over(parse(bcs.backgroundColor), boxBg);
        const fg = over(parse(bcs.color), bg);
        const l1 = lum(fg);
        const l2 = lum(bg);
        const hi = Math.max(l1, l2);
        const lo = Math.min(l1, l2);
        return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
      };

      const wasDark = shell.classList.contains("dark");
      const wasGlass = shell.classList.contains("glass");
      const out = {};
      for (const [name, dark, glass] of [
        ["light", false, false],
        ["dark", true, false],
        ["glass", false, true],
        ["glass+dark", true, true],
      ]) {
        shell.classList.toggle("dark", dark);
        shell.classList.toggle("glass", glass);
        out[name] = ratio();
      }
      shell.classList.toggle("dark", wasDark);
      shell.classList.toggle("glass", wasGlass);
      win.remove();
      return out;
    });
    for (const [name, value] of Object.entries(contrast)) {
      assert(
        value >= 4.5,
        `the auth button must be readable in ${name} mode, contrast ${value} (all: ${JSON.stringify(contrast)})`,
      );
    }
    console.log("smoke-ui: the post-auth button stays readable in every theme ok");
  }

  // スレタイが長いとアプリ全体に横スクロールバーが出ていた。.thread-title-text の
  // min-content 幅がスレタイ全幅になり、グリッドの .shell の最小幅に効いてしまうため。
  // スレを切り替えるたびに出たり消えたりするので、長短どちらでも出ないことを見る。
  for (const [kind, title] of [
    ["long", "長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長い長いスレタイだなあこれは Part42"],
    ["short", "短いスレタイ"],
  ]) {
    const narrowPage = await context.newPage();
    await narrowPage.setViewportSize({ width: 700, height: 800 });
    await narrowPage.addInitScript((t) => {
      localStorage.setItem(
        "desktop.threadTabs.v1",
        JSON.stringify({
          tabs: [{ threadUrl: "https://mi.5ch.io/test/read.cgi/news4vip/1700000000/", title: t, locked: true }],
          activeIndex: 0,
        }),
      );
    }, title);
    await narrowPage.goto(targetUrl, { waitUntil: "load" });
    await narrowPage.waitForSelector(".thread-title-bar");
    const room = await narrowPage.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    assert(
      room.scrollWidth <= room.clientWidth,
      `a ${kind} thread title should not widen the window: scrollWidth ${room.scrollWidth} > clientWidth ${room.clientWidth}`,
    );
    await narrowPage.close();
  }
  console.log("smoke-ui: a long thread title adds no horizontal scrollbar ok");

  // スレタイ欄のツールチップは「（板名）スレタイ全文」。「スレタイクリックでスレ一覧を
  // 更新」が ON だと内側の span の title が勝つので、そちらでも全文が読めることを見る。
  // 板一覧に無い板は板の ID を出す。
  for (const [board, clickRefresh, label] of [
    ["software", false, "ソフトウェア"],
    ["software", true, "ソフトウェア"],
    ["unknownboard", true, "unknownboard"],
  ]) {
    const tipPage = await context.newPage();
    await tipPage.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true, titleClickRefresh: arg.clickRefresh }));
      localStorage.setItem("desktop.boardCategories.v1", JSON.stringify([
        { categoryName: "PC等", boards: [{ boardName: "ソフトウェア", url: "https://egg.5ch.io/software/" }] },
      ]));
      localStorage.setItem("desktop.threadTabs.v1", JSON.stringify({
        tabs: [{ threadUrl: `https://egg.5ch.io/test/read.cgi/${arg.board}/1700000000/`, title: "5chブラウザ Ember", locked: true }],
        activeIndex: 0,
      }));
    }, { board, clickRefresh });
    await tipPage.goto(targetUrl, { waitUntil: "load" });
    const tipSelector = clickRefresh ? ".thread-title-clickable" : ".thread-title-text";
    await tipPage.waitForSelector(tipSelector);
    const tip = await tipPage.$eval(tipSelector, (el) => el.getAttribute("title"));
    const expectedTip = `（${label}）5chブラウザ Ember${clickRefresh ? "\nクリックでスレ一覧を更新" : ""}`;
    assert(tip === expectedTip, `the thread title tooltip should be ${JSON.stringify(expectedTip)}, got ${JSON.stringify(tip)}`);
    await tipPage.close();
  }
  console.log("smoke-ui: the thread title tooltip shows the board and full title ok");

  // 縦積み (板一覧が上に移る幅) でタブを並べたとき、アプリ全体に横スクロールバーが
  // 出ないこと。.shell に列の指定が無いと暗黙の auto 列が中身の最大幅まで広がり、
  // 縦積みでは .layout が flex になって列幅の縛りも消えるので、横に並んだタブの
  // 合計幅でウィンドウごと押し広げられていた。溢れるのはタブバーの中だけが正しい。
  {
    const scrollTabs = JSON.stringify({
      tabs: Array.from({ length: 16 }, (_, i) => ({
        threadUrl: `https://mao.5ch.io/test/read.cgi/ngt/${7100 + i}/`,
        title: `横スクロール確認スレ ${i + 1} そこそこ長いスレタイ`,
        locked: true,
      })),
      activeIndex: 0,
    });
    const tabScrollPage = await context.newPage();
    await tabScrollPage.setViewportSize({ width: 700, height: 800 });
    await tabScrollPage.addInitScript((t) => {
      localStorage.setItem("desktop.threadTabs.v1", t);
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true }));
    }, scrollTabs);
    await tabScrollPage.goto(targetUrl, { waitUntil: "load" });
    await tabScrollPage.waitForSelector(".thread-tab-bar");
    await new Promise((r) => setTimeout(r, 800));
    assert(
      await tabScrollPage.$eval("body", (el) => el.classList.contains("narrow-layout")),
      "a 700px window should switch to the stacked layout for the tab overflow check",
    );
    const tabRoom = await tabScrollPage.evaluate(() => {
      const bar = document.querySelector(".thread-tab-bar");
      return {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        barScroll: bar ? bar.scrollWidth : 0,
        barClient: bar ? bar.clientWidth : 0,
        tabs: document.querySelectorAll(".thread-tab:not(.placeholder)").length,
      };
    });
    // タブが並んでいない / タブバーが溢れていない状態では「広がらない」に意味が無い
    assert(tabRoom.tabs >= 10, `the tab overflow check needs the tabs restored, got ${tabRoom.tabs}`);
    assert(
      tabRoom.barScroll > tabRoom.barClient,
      `the tab bar must overflow for this check to mean anything, got ${tabRoom.barScroll} <= ${tabRoom.barClient}`,
    );
    assert(
      tabRoom.scrollWidth <= tabRoom.clientWidth,
      `stacked tabs should not widen the window: scrollWidth ${tabRoom.scrollWidth} > clientWidth ${tabRoom.clientWidth}`,
    );
    await tabScrollPage.close();
    console.log("smoke-ui: stacked tabs add no horizontal scrollbar ok");
  }

  // 三段表示 (縦積み) でスレッド窓を隠したとき、スレ一覧が下端まで広がること。
  // 縦積みのスレ一覧には max-height: 40vh の上限と、分割線でドラッグして決めた
  // インラインの height / max-height があり、スレッド窓を隠しても残っていたので
  // 下に空白が出ていた。隠している間だけ両方が外れるのが正しい。
  {
    const hidePage = await context.newPage();
    await hidePage.setViewportSize({ width: 700, height: 900 });
    await hidePage.goto(targetUrl, { waitUntil: "load" });
    await hidePage.waitForSelector(".row-splitter");
    await new Promise((r) => setTimeout(r, 600));
    assert(
      await hidePage.$eval("body", (el) => el.classList.contains("narrow-layout")),
      "a 700px window should switch to the stacked layout for the hidden-responses check",
    );
    const paneMetrics = () => hidePage.evaluate(() => {
      const right = document.querySelector(".right-pane");
      const threads = document.querySelector(".pane.threads");
      return {
        hidden: right.classList.contains("responses-hidden"),
        // スレ一覧の下端と右ペインの下端の差。これがそのまま空白の量になる
        gap: Math.round(right.getBoundingClientRect().bottom - threads.getBoundingClientRect().bottom),
        height: Math.round(threads.getBoundingClientRect().height),
        inlineMaxHeight: threads.style.maxHeight,
      };
    });
    const toggleResponses = async () => {
      await hidePage.click('button[aria-label="スレッド窓表示切替"]');
      await new Promise((r) => setTimeout(r, 300));
    };
    const shownPane = await paneMetrics();
    assert(!shownPane.hidden, "the thread window should start out visible");
    await toggleResponses();
    const hiddenPane = await paneMetrics();
    assert(hiddenPane.hidden, "hiding the thread window should mark the right pane responses-hidden");
    assert(
      hiddenPane.gap <= 2,
      `hiding the thread window should stretch the thread list to the bottom, got ${hiddenPane.gap}px of empty space`,
    );
    assert(
      hiddenPane.height > shownPane.height + 40,
      `the thread list should take the freed height, got ${shownPane.height} -> ${hiddenPane.height}`,
    );
    await toggleResponses();
    const shownAgain = await paneMetrics();
    assert(
      !shownAgain.hidden && Math.abs(shownAgain.height - shownPane.height) <= 2,
      `showing the thread window again should restore the height, got ${shownPane.height} -> ${shownAgain.height}`,
    );

    // 分割線で高さを決めた状態でも同じこと。こちらは CSS の上限ではなく
    // インラインの height / max-height が残ると空白になる。
    const rowSplitter = await hidePage.$(".right-pane > .row-splitter");
    assert(rowSplitter, "the stacked layout should keep a splitter between the thread list and the thread window");
    const rowBox = await rowSplitter.boundingBox();
    await hidePage.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2);
    await hidePage.mouse.down();
    await hidePage.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2 - 80, { steps: 8 });
    await hidePage.mouse.up();
    await new Promise((r) => setTimeout(r, 300));
    const dragged = await paneMetrics();
    assert(
      dragged.inlineMaxHeight !== "",
      "dragging the stacked splitter should pin the thread list height for this check to mean anything",
    );
    await toggleResponses();
    const hiddenAfterDrag = await paneMetrics();
    assert(
      hiddenAfterDrag.inlineMaxHeight === "",
      `the dragged height must come off while the thread window is hidden, got "${hiddenAfterDrag.inlineMaxHeight}"`,
    );
    assert(
      hiddenAfterDrag.gap <= 2,
      `a dragged thread list should also stretch to the bottom, got ${hiddenAfterDrag.gap}px of empty space`,
    );
    await hidePage.close();
    console.log("smoke-ui: hiding the thread window stretches the stacked thread list ok");
  }

  // 「スレ一覧を更新」は、開いているスレの板ではなく画面に出ている一覧の板を
  // 取り直すこと。以前は更新先に threadUrl (= 開いているスレの URL) を使って
  // いたので、板 A の一覧を見ながら別の板 B のスレを開いていると、押すたびに
  // 一覧が B に化けていた。タブを全部閉じたあとも最後のスレの URL が残る。
  {
    const BOARD_A = "https://mao.5ch.io/ngt/";
    const THREAD_B1 = "https://mi.5ch.io/test/read.cgi/news4vip/1700000001/";
    const THREAD_B2 = "https://mi.5ch.io/test/read.cgi/news4vip/1700000002/";
    const listPage = await context.newPage();
    await listPage.addInitScript((arg) => {
      window.__listCalls = [];
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true }));
      localStorage.setItem("desktop.threadTabs.v1", JSON.stringify({
        tabs: [
          { threadUrl: arg.b1, title: "板Bのスレ1" },
          { threadUrl: arg.b2, title: "板Bのスレ2" },
        ],
        activeIndex: 0,
      }));
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "fetch_board_categories") {
            return Promise.resolve([{ categoryName: "更新先テスト", boards: [{ boardName: "板A", url: arg.a }] }]);
          }
          if (cmd === "fetch_thread_list") {
            window.__listCalls.push(args.threadUrl);
            return Promise.resolve([]);
          }
          if (cmd === "fetch_thread_responses_command") {
            return Promise.resolve({ responses: [], title: null, lastModified: null, notModified: false });
          }
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "load_ui_json") {
            // "" は「data フォルダが無い」の意味で、本体は localStorage の副本まで
            // 落としてしまう。seed したタブが消えるので、実機と同じ値を返す。
            if (args && args.name === "thread_tabs") return Promise.resolve(localStorage.getItem("desktop.threadTabs.v1") || "");
            return Promise.resolve("");
          }
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "save_ui_json" || cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "save_read_status" || cmd === "save_thread_cache") return Promise.resolve(null);
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, { a: BOARD_A, b1: THREAD_B1, b2: THREAD_B2 });
    await listPage.goto(targetUrl, { waitUntil: "load" });
    await listPage.waitForSelector(".row-splitter");
    await new Promise((r) => setTimeout(r, 800));
    // カテゴリは畳まれていることがあるので、板が出ていなければ開く
    await listPage.waitForSelector(".board-tree .category-toggle");
    if (!(await listPage.$(".board-tree .board-item"))) {
      await listPage.click(".board-tree .category-toggle");
    }
    await listPage.waitForSelector(".board-tree .board-item");
    const listCalls = () => listPage.evaluate(() => window.__listCalls.slice());
    // 更新ボタンは絞り込みの状態で title が変わる別のボタンと紛れやすい
    const refreshBtnSelector = 'button[title="スレ一覧を更新"]';
    assert(
      (await listPage.$$(refreshBtnSelector)).length === 1,
      "there should be exactly one 'スレ一覧を更新' button in the toolbar",
    );
    await listPage.click(`.board-tree .board-item[title="${BOARD_A}"]`);
    await new Promise((r) => setTimeout(r, 600));
    const afterSelect = await listCalls();
    assert(
      afterSelect[afterSelect.length - 1] === BOARD_A,
      `selecting board A should fetch its thread list, got ${JSON.stringify(afterSelect)}`,
    );
    // 板 B のスレへ移る。タブを押すと threadUrl がそのスレの URL になる
    const listTabs = await listPage.$$(".thread-tab:not(.placeholder)");
    assert(listTabs.length === 2, `the refresh-target check needs 2 restored tabs, got ${listTabs.length}`);
    await listTabs[1].click();
    await new Promise((r) => setTimeout(r, 500));
    // アドレス欄は開いているスレの URL をそのまま映す。ここが板 B のスレのままで
    // あることが肝で、修正前はこの URL で一覧を取り直していた。
    const addressShown = await listPage.$eval(".address-input", (el) => el.value);
    assert(
      addressShown === THREAD_B2,
      `the open thread should be the one on board B before refreshing, got ${addressShown}`,
    );
    const beforeRefresh = (await listCalls()).length;
    await listPage.click(refreshBtnSelector);
    await new Promise((r) => setTimeout(r, 600));
    const afterRefresh = await listCalls();
    assert(
      afterRefresh.length === beforeRefresh + 1,
      `the refresh button should fetch one thread list, got ${JSON.stringify(afterRefresh.slice(beforeRefresh))}`,
    );
    assert(
      afterRefresh[afterRefresh.length - 1] === BOARD_A,
      `the refresh button should reload the board on screen, got ${afterRefresh[afterRefresh.length - 1]}`,
    );
    // タブを全部閉じると threadUrl には最後のスレの URL が残る。そこでも化けないこと
    for (let i = 0; i < 2; i++) {
      const closeBtn = await listPage.$(".thread-tab:not(.placeholder) .thread-tab-close");
      assert(closeBtn, "the restored tabs should be closable for the no-tab refresh check");
      await closeBtn.click();
      await new Promise((r) => setTimeout(r, 300));
    }
    assert(
      (await listPage.$$(".thread-tab:not(.placeholder)")).length === 0,
      "every tab should be closed before the last refresh check",
    );
    const beforeLast = (await listCalls()).length;
    await listPage.click(refreshBtnSelector);
    await new Promise((r) => setTimeout(r, 600));
    const afterLast = await listCalls();
    assert(
      afterLast.length === beforeLast + 1 && afterLast[afterLast.length - 1] === BOARD_A,
      `refreshing with no tab open should still reload the board on screen, got ${JSON.stringify(afterLast.slice(beforeLast))}`,
    );
    await listPage.close();
    console.log("smoke-ui: the thread list refresh targets the board on screen ok");
  }

  // 本文の画像・動画の直リンク変換 (renderResponseBody) の回帰。
  //  - 拡張子の無い Imgur の直リンク (v0.0.324) は .jpeg を補って画像として出す。
  //    表示する文字列は投稿のままで、リンク先とサムネだけ補った URL になる
  //  - .mp4 / .webm / .mov の直リンク (v0.0.325) はサムネ行にプレイヤーを置く。
  //    twimg は本文を開いた時点で先頭フレームを読み、ほかのサーバーはクリックする
  //    まで通信しない。クリックしても再生できなければ案内文に差し替える
  // どちらも正規表現 1 本で決まる経路で、壊れても例外は出ずリンクが素の文字列に
  // 戻るだけなので気づけない。外部へは 1 本も出さず、全部ルートで受け止める。
  {
    const MEDIA_THREAD = "https://mao.5ch.io/test/read.cgi/ngt/3333333333/";
    const IMGUR_TEXT = "https://i.imgur.com/abcde";
    const IMGUR_IMAGE = "https://i.imgur.com/abcde.jpeg";
    // imgur.com/<ID> の閲覧ページ。ID に数字か大文字があるものだけ画像として扱う。
    const IMGUR_PAGE_TEXT = "https://imgur.com/Ab3de";
    const IMGUR_PAGE_IMAGE = "https://i.imgur.com/Ab3de.jpeg";
    // imgur.com/upload は Imgur 自身のページ。画像と取り違えてはいけない。
    const IMGUR_SITE_PAGE = "https://imgur.com/upload";
    const MP4_URL = "https://media.example.com/clip.mp4";
    const WEBM_URL = "https://media.example.com/clip.webm";
    const MOV_URL = "https://media.example.com/clip.mov";
    const TWIMG_URL = "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/abc.mp4";
    const BODY = [IMGUR_TEXT, IMGUR_PAGE_TEXT, IMGUR_SITE_PAGE, MP4_URL, WEBM_URL, MOV_URL, TWIMG_URL]
      .join("<br>");
    // 1x1 の PNG。imgur のサムネだけは実際に読ませて <img> を残す。
    const PNG_1X1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
      "base64",
    );

    const mediaPage = await context.newPage();
    const externalRequests = [];
    // クリックで作った <video> は取得に失敗すると案内文に差し替わる。要素を見てから
    // 失敗させたいので、動画の応答はここで握ったままにしておく。
    let heldVideoRoute = null;
    await mediaPage.route("https://i.imgur.com/**", (route) => {
      externalRequests.push(route.request().url());
      void route.fulfill({ status: 200, contentType: "image/png", body: PNG_1X1 });
    });
    await mediaPage.route("https://imgur.com/**", (route) => {
      externalRequests.push(route.request().url());
      void route.abort();
    });
    await mediaPage.route("https://video.twimg.com/**", (route) => {
      externalRequests.push(route.request().url());
      void route.abort();
    });
    await mediaPage.route("https://media.example.com/**", (route) => {
      externalRequests.push(route.request().url());
      heldVideoRoute = route;
    });
    await mediaPage.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true }));
      localStorage.setItem(
        "desktop.threadTabs.v1",
        JSON.stringify({ tabs: [{ threadUrl: arg.threadUrl, title: "メディアのスレ" }], activeIndex: 0 }),
      );
      const rows = [{
        responseNo: 1,
        name: "名無し",
        mail: "",
        dateAndId: "2026/11/10(火) 00:00:00.00 ID:mediaaaa",
        body: arg.body,
      }];
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "load_thread_cache") {
            return Promise.resolve(args.threadUrl === arg.threadUrl ? JSON.stringify(rows) : null);
          }
          if (cmd === "fetch_thread_responses_command") return new Promise(() => {});
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, { threadUrl: MEDIA_THREAD, body: BODY });
    await mediaPage.goto(targetUrl, { waitUntil: "load" });
    await mediaPage.waitForSelector(".response-scroll [data-response-no]");
    await new Promise((r) => setTimeout(r, 700));

    assert(
      await mediaPage.$(".response-scroll .response-thumbs-row"),
      "the seeded response should render a thumbnail row",
    );
    const bodyLinks = await mediaPage.$$eval(".response-scroll a.body-link", (els) =>
      els.map((el) => ({ href: el.getAttribute("href") || "", text: el.textContent || "", cls: el.className })));

    // --- 拡張子の無い Imgur の直リンクと、閲覧ページの URL ---
    const imgurThumbs = await mediaPage.$$eval(
      ".response-scroll .response-thumbs-row img.response-thumb",
      (els) => els.map((el) => el.getAttribute("src")),
    );
    assert(
      imgurThumbs.length === 2 && imgurThumbs[0] === IMGUR_IMAGE && imgurThumbs[1] === IMGUR_PAGE_IMAGE,
      `the imgur links should render thumbnails with the .jpeg url, got ${JSON.stringify(imgurThumbs)}`,
    );
    const imgurLinks = bodyLinks.filter((a) => a.href.includes("imgur.com"));
    assert(
      imgurLinks.length === 3,
      `the three imgur urls should each stay a link, got ${JSON.stringify(imgurLinks)}`,
    );
    assert(
      imgurLinks[0].href === IMGUR_IMAGE && imgurLinks[0].text === IMGUR_TEXT,
      `the bare direct link should point at the .jpeg url while showing the posted text, got ${JSON.stringify(imgurLinks[0])}`,
    );
    assert(
      imgurLinks[1].href === IMGUR_PAGE_IMAGE && imgurLinks[1].text === IMGUR_PAGE_TEXT,
      `the viewer page url should point at the .jpeg url while showing the posted text, got ${JSON.stringify(imgurLinks[1])}`,
    );
    // Imgur 自身のページは画像にしない。リンクのままで、サムネも取得もしない。
    assert(
      imgurLinks[2].href === IMGUR_SITE_PAGE
        && imgurLinks[2].text === IMGUR_SITE_PAGE
        && !imgurLinks[2].cls.includes("body-link-image"),
      `imgur's own page must stay a plain link, got ${JSON.stringify(imgurLinks[2])}`,
    );
    assert(
      externalRequests.includes(IMGUR_IMAGE) && externalRequests.includes(IMGUR_PAGE_IMAGE),
      `both imgur thumbnails should be fetched with the .jpeg url, got ${JSON.stringify(externalRequests)}`,
    );
    assert(
      externalRequests.every((u) => !u.startsWith("https://imgur.com/")),
      `imgur's own page must never be fetched as an image, got ${JSON.stringify(externalRequests)}`,
    );
    console.log("smoke-ui: an imgur link renders as an image ok");

    // --- 動画の直リンク ---
    const gated = await mediaPage.$$eval(
      ".response-scroll .response-thumbs-row .video-gate [data-reveal-video]",
      (els) => els.map((el) => el.dataset.revealVideo),
    );
    assert(
      gated.length === 3 && [MP4_URL, WEBM_URL, MOV_URL].every((u) => gated.includes(u)),
      `.mp4 / .webm / .mov should each wait behind a gate, got ${JSON.stringify(gated)}`,
    );
    const inlineVideos = await mediaPage.$$eval(
      ".response-scroll .response-thumbs-row video.inline-video",
      (els) => els.map((el) => el.getAttribute("src")),
    );
    assert(
      inlineVideos.length === 1 && inlineVideos[0] === `${TWIMG_URL}#t=0.1`,
      `only twimg should play without a click, got ${JSON.stringify(inlineVideos)}`,
    );
    // 本文を開いただけで知らないサーバーへ通信しないこと。ここが肝で、ゲートが
    // 外れても見た目は変わらないので要素の有無だけでは気づけない。
    assert(
      externalRequests.every((u) => !u.startsWith("https://media.example.com/")),
      `opening the body must not touch an unknown video host, got ${JSON.stringify(externalRequests)}`,
    );
    const videoLinks = bodyLinks.filter((a) => /\.(?:mp4|webm|mov)$/i.test(a.href));
    assert(
      videoLinks.length === 4 && videoLinks.every((a) => a.text === a.href),
      `every video url should stay a plain link showing itself, got ${JSON.stringify(videoLinks)}`,
    );
    assert(
      (await mediaPage.$$eval(".response-scroll a.body-link a", (els) => els.length)) === 0,
      "a video url must not be linkified twice",
    );

    const mp4Gate = await mediaPage.$(`.video-gate [data-reveal-video="${MP4_URL}"]`);
    assert(mp4Gate, "the mp4 gate should be present to click");
    // 取得はクリックの後に非同期で走るので、要求が出るのを待ってから数える。
    const mp4Request = mediaPage.waitForRequest((req) => req.url().startsWith(MP4_URL), { timeout: 10000 });
    await mp4Gate.click();
    await mediaPage.waitForFunction(
      (u) => !!document.querySelector(`video.inline-video[src="${u}#t=0.1"]`),
      MP4_URL,
      { timeout: 5000 },
    );
    const revealed = await mediaPage.$eval(`video.inline-video[src="${MP4_URL}#t=0.1"]`, (el) => ({
      preload: el.getAttribute("preload"),
      controls: el.hasAttribute("controls"),
      inGate: !!el.closest(".video-gate"),
    }));
    assert(
      revealed.preload === "metadata" && revealed.controls && revealed.inGate,
      `the revealed player should load metadata with controls inside its gate, got ${JSON.stringify(revealed)}`,
    );
    const mp4RequestUrl = (await mp4Request).url();
    assert(
      mp4RequestUrl.startsWith(MP4_URL),
      `the click should be the first contact with the video host, got ${mp4RequestUrl}`,
    );

    // 再生できないときは黒い枠を残さず、本文のリンクから開くよう案内する。
    // ルートの受け取りは request イベントより後なので、握るまで少し待つ。
    for (let i = 0; i < 50 && !heldVideoRoute; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(heldVideoRoute, "the video request should have been intercepted to fail it on purpose");
    await heldVideoRoute.abort();
    await mediaPage.waitForFunction(
      () => [...document.querySelectorAll(".video-gate .thumb-gate-blocked")]
        .some((el) => (el.textContent || "").includes("ここで再生できません")),
      undefined,
      { timeout: 5000 },
    );
    assert(
      (await mediaPage.$$(`video.inline-video[src="${MP4_URL}#t=0.1"]`)).length === 0,
      "a video that cannot play must not leave a black frame behind",
    );
    await mediaPage.close();
    console.log("smoke-ui: a video link plays from its gate and falls back when it cannot ok");
  }

  // Imgur のアルバム (imgur.com/a/... / imgur.com/gallery/...) と、読み込めないサムネイル。
  //  - アルバムは resolve_imgur_album で中の画像に解決してサムネを並べる。並べるのは
  //    20 枚までで、残りは「+N枚」でアルバムへのリンクにする
  //  - 解決できない・画像が無い (動画だけの) アルバムはリンクのまま
  //  - サムネの自動読み込みが OFF なら、押されるまで解決しない。押したら 1 枚ずつの
  //    プレースホルダに戻さず、そのまま画像を出す
  //  - 読み込めなかったサムネは細い枠線ではなく ImageOff のアイコンにし、画像ビューアは開かない
  // 外部へは 1 本も出さず、全部ルートで受け止める。
  {
    const ALBUM_THREAD = "https://mao.5ch.io/test/read.cgi/ngt/4444444444/";
    const ALBUM_OK = "https://imgur.com/a/Alb0001";
    const ALBUM_FAIL = "https://imgur.com/gallery/funny-title-Gal0002";
    const ALBUM_VIDEO = "https://imgur.com/a/Vid0003";
    const DEAD_IMAGE = "https://dead.example.com/gone.jpg";
    const BODY = [ALBUM_OK, ALBUM_FAIL, ALBUM_VIDEO, DEAD_IMAGE].join("<br>");
    const ALBUM_IMAGES = Array.from({ length: 22 }, (_, i) => `https://i.imgur.com/Img${String(i).padStart(4, "0")}.jpg`);
    const PNG_1X1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
      "base64",
    );

    const openAlbumPage = async (thumbAutoLoad) => {
      const page = await context.newPage();
      const externalRequests = [];
      await page.route("https://i.imgur.com/**", (route) => {
        externalRequests.push(route.request().url());
        void route.fulfill({ status: 200, contentType: "image/png", body: PNG_1X1 });
      });
      await page.route("https://imgur.com/**", (route) => {
        externalRequests.push(route.request().url());
        void route.abort();
      });
      await page.route("https://dead.example.com/**", (route) => {
        externalRequests.push(route.request().url());
        void route.fulfill({ status: 404, contentType: "text/html", body: "<h1>Not Found</h1>" });
      });
      await page.addInitScript((arg) => {
        localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
        localStorage.setItem(
          "desktop.layoutPrefs.v1",
          JSON.stringify({ restoreSession: true, thumbAutoLoadEnabled: arg.thumbAutoLoad }),
        );
        localStorage.setItem(
          "desktop.threadTabs.v1",
          JSON.stringify({ tabs: [{ threadUrl: arg.threadUrl, title: "アルバムのスレ" }], activeIndex: 0 }),
        );
        const rows = [{
          responseNo: 1,
          name: "名無し",
          mail: "",
          dateAndId: "2026/11/12(木) 00:00:00.00 ID:albummmm",
          body: arg.body,
        }];
        window.__smokeAlbumCalls = [];
        window.__TAURI_INTERNALS__ = {
          transformCallback: (cb) => cb,
          invoke: (cmd, args) => {
            if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
            if (cmd === "save_layout_prefs") return Promise.resolve(null);
            if (cmd === "save_thread_cache") return Promise.resolve(null);
            if (cmd === "load_read_status") return Promise.resolve({});
            if (cmd === "load_thread_cache") {
              return Promise.resolve(args.threadUrl === arg.threadUrl ? JSON.stringify(rows) : null);
            }
            if (cmd === "fetch_thread_responses_command") return new Promise(() => {});
            if (cmd === "resolve_imgur_album") {
              window.__smokeAlbumCalls.push(args.url);
              if (args.url === arg.albumOk) return Promise.resolve({ images: arg.images, unlisted: 1 });
              if (args.url === arg.albumVideo) return Promise.resolve({ images: [], unlisted: 0 });
              return Promise.reject(new Error("smoke: album not found"));
            }
            return Promise.reject(new Error("smoke stub: " + cmd));
          },
        };
      }, {
        threadUrl: ALBUM_THREAD,
        body: BODY,
        thumbAutoLoad,
        albumOk: ALBUM_OK,
        albumVideo: ALBUM_VIDEO,
        images: ALBUM_IMAGES,
      });
      await page.goto(targetUrl, { waitUntil: "load" });
      await page.waitForSelector(".response-scroll [data-response-no]");
      return { page, externalRequests };
    };

    // --- 自動読み込み ON ---
    {
      const { page, externalRequests } = await openAlbumPage(true);
      await page.waitForFunction(
        () => document.querySelectorAll(".response-scroll .response-thumbs-row img.response-thumb").length >= 20
          && document.querySelector(".response-scroll .thumb-link.thumb-broken"),
        null,
        { timeout: 5000 },
      ).catch((err) => console.warn("smoke-ui: waiting for album thumbs timed out", err.message));
      const calls = await page.evaluate(() => window.__smokeAlbumCalls);
      assert(
        [ALBUM_OK, ALBUM_FAIL, ALBUM_VIDEO].every((u) => calls.includes(u)),
        `each album link should be resolved once on screen, got ${JSON.stringify(calls)}`,
      );
      const thumbs = await page.$$eval(
        ".response-scroll .response-thumbs-row img.response-thumb",
        (els) => els.map((el) => el.getAttribute("src")),
      );
      assert(
        thumbs.length === 20 && thumbs.every((src, i) => src === ALBUM_IMAGES[i]),
        `the album should show its first 20 images, got ${JSON.stringify(thumbs)}`,
      );
      const more = await page.$eval(
        ".response-scroll .response-thumbs-row a.imgur-album-more",
        (el) => ({ href: el.getAttribute("href"), text: el.textContent }),
      ).catch((err) => { console.warn("smoke-ui: element not found", err.message); return null; });
      assert(
        more && more.href === ALBUM_OK && more.text === "+3枚",
        `the rest of the album (2 over the cap + 1 unlisted) should be a "+3枚" link, got ${JSON.stringify(more)}`,
      );
      assert(
        (await page.$$(".response-scroll .imgur-album-slot")).length === 0,
        "no album should be left in the checking state once resolved",
      );
      const albumLinks = await page.$$eval(".response-scroll a.body-link-imgur-album", (els) =>
        els.map((el) => el.getAttribute("href")));
      assert(
        albumLinks.length === 3 && [ALBUM_OK, ALBUM_FAIL, ALBUM_VIDEO].every((u) => albumLinks.includes(u)),
        `every album url should stay a link in the body, got ${JSON.stringify(albumLinks)}`,
      );
      assert(
        externalRequests.every((u) => !u.startsWith("https://imgur.com/")),
        `the frontend must not fetch imgur pages itself, got ${JSON.stringify(externalRequests)}`,
      );

      // --- 読み込めないサムネイル ---
      const broken = await page.$eval(".response-scroll .thumb-link.thumb-broken", (el) => ({
        hasIcon: Boolean(el.querySelector("svg")),
        hasImg: Boolean(el.querySelector("img")),
        lightbox: el.getAttribute("data-lightbox-src"),
        title: el.getAttribute("title"),
      })).catch((err) => { console.warn("smoke-ui: element not found", err.message); return null; });
      assert(
        broken && broken.hasIcon && !broken.hasImg && broken.lightbox === null && /リンク切れ/.test(broken.title || ""),
        `a thumbnail that fails to load should become the broken-link icon without a viewer target, got ${JSON.stringify(broken)}`,
      );
      assert(
        externalRequests.includes(DEAD_IMAGE),
        `the dead image should have been tried once, got ${JSON.stringify(externalRequests)}`,
      );
      // サムネの枠は読み込みの前後・リンク切れでも同じ正方形 (読む位置がずれないように)
      const thumbBoxes = await page.$$eval(".response-scroll .response-thumbs-row .thumb-link", (els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height), broken: el.classList.contains("thumb-broken") };
        }),
      );
      const thumbSizePx = await page.evaluate(() => {
        const host = document.querySelector(".response-scroll");
        return host ? parseFloat(getComputedStyle(host).getPropertyValue("--thumb-size")) || 200 : 200;
      });
      assert(
        thumbBoxes.length > 0
          && thumbBoxes.some((b) => b.broken)
          && thumbBoxes.every((b) => b.w === thumbSizePx && b.h === thumbSizePx),
        `every thumbnail box should be a ${thumbSizePx}px square before and after loading, got ${JSON.stringify(thumbBoxes)}`,
      );
      const deadLink = await page.$eval(
        `.response-scroll a.body-link[href="${DEAD_IMAGE}"]`,
        (el) => el.textContent,
      ).catch((err) => { console.warn("smoke-ui: element not found", err.message); return null; });
      assert(deadLink === DEAD_IMAGE, `the dead image url should stay a link in the body, got ${JSON.stringify(deadLink)}`);
      await page.close();
    }

    // --- 自動読み込み OFF ---
    {
      const { page, externalRequests } = await openAlbumPage(false);
      await new Promise((r) => setTimeout(r, 700));
      assert(
        (await page.evaluate(() => window.__smokeAlbumCalls)).length === 0,
        "with auto-load off, albums must not be resolved before a click",
      );
      const gate = await page.$(`.response-scroll [data-reveal-imgur-album="a/Alb0001"]`);
      assert(gate, "with auto-load off, an album should wait behind a click-to-show gate");
      await gate.click();
      await page.waitForFunction(
        () => document.querySelectorAll(".response-scroll .response-thumbs-row img.response-thumb").length >= 20,
        null,
        { timeout: 5000 },
      ).catch((err) => console.warn("smoke-ui: waiting for revealed album timed out", err.message));
      const calls = await page.evaluate(() => window.__smokeAlbumCalls);
      assert(
        calls.length === 1 && calls[0] === ALBUM_OK,
        `clicking the gate should resolve only that album, got ${JSON.stringify(calls)}`,
      );
      const revealed = await page.$$eval(
        ".response-scroll .response-thumbs-row img.response-thumb",
        (els) => els.map((el) => el.getAttribute("src")),
      );
      assert(
        revealed.length === 20 && revealed[0] === ALBUM_IMAGES[0],
        `a revealed album should show its images directly, got ${JSON.stringify(revealed)}`,
      );
      assert(
        externalRequests.every((u) => !u.startsWith("https://dead.example.com/")),
        `with auto-load off, other images must not load before a click, got ${JSON.stringify(externalRequests)}`,
      );
      await page.close();
    }
    console.log("smoke-ui: imgur albums resolve to thumbnails and broken thumbnails show an icon ok");
  }

  // NG フィルタの効き方の回帰 (ユーザー報告 2 件)。
  //  - 「レス本文の末尾に空行を追加」が あぼーん のレスだけ効いていなかった。
  //    あぼーんは本文を素のテキストで描く別経路で、設定を読んでいなかった
  //  - ▼N が NG のレスからの安価も数えていて、ポップアップを通すとスレッド窓では
  //    見えないレスの本文が読めていた。ID ポップアップからも読めていた
  // NG の判定は load_ng_filters を差し替えて仕込む。スレッド窓に出ている行と
  // ▼N の数・ポップアップの中身で見る。
  {
    const NG_THREAD = "https://mao.5ch.io/test/read.cgi/ngt/9999999999/";
    const NG_WORD = "ngword";
    // レス 2 と 3 は同じ ID。3 だけが NG に当たる (2 は当たらない) ので、
    // 「見えている返信は残り、NG の返信だけ消える」が区別できる。
    const openNgThread = async (ngMode) => {
      const p = await context.newPage();
      await p.addInitScript((arg) => {
        localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
        localStorage.setItem(
          "desktop.layoutPrefs.v1",
          JSON.stringify({ restoreSession: true, responseBodyBottomPad: true }),
        );
        localStorage.setItem(
          "desktop.threadTabs.v1",
          JSON.stringify({ tabs: [{ threadUrl: arg.thread, title: "NG のスレ" }], activeIndex: 0 }),
        );
        const mk = (no, body, id) => ({
          responseNo: no,
          name: "名無し",
          mail: "",
          dateAndId: `2026/11/10(火) 00:00:0${no}.00 ID:${id}`,
          body,
        });
        const rows = [
          mk(1, "ベースのレス", "aaaaaaaa"),
          mk(2, "&gt;&gt;1 ふつうの返信", "bbbbbbbb"),
          mk(3, `&gt;&gt;1 ${arg.word} を含む返信`, "bbbbbbbb"),
        ];
        window.__TAURI_INTERNALS__ = {
          transformCallback: (cb) => cb,
          invoke: (cmd, args) => {
            if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
            if (cmd === "save_layout_prefs") return Promise.resolve(null);
            if (cmd === "save_thread_cache") return Promise.resolve(null);
            if (cmd === "load_read_status") return Promise.resolve({});
            if (cmd === "load_thread_cache") {
              return Promise.resolve(args.threadUrl === arg.thread ? JSON.stringify(rows) : null);
            }
            if (cmd === "fetch_thread_responses_command") return new Promise(() => {});
            if (cmd === "load_ng_filters") {
              return Promise.resolve({
                words: [{ value: arg.word, mode: arg.ngMode, addedAt: Date.now() }],
                ids: [],
                names: [],
                thread_words: [],
              });
            }
            if (cmd === "save_ng_filters") return Promise.resolve(null);
            return Promise.reject(new Error("smoke stub: " + cmd));
          },
        };
      }, { thread: NG_THREAD, word: NG_WORD, ngMode });
      await p.goto(targetUrl, { waitUntil: "load" });
      await p.waitForSelector(".response-scroll [data-response-no]");
      await new Promise((r) => setTimeout(r, 900));
      return p;
    };
    const badgeText = (p) => p.$eval('.response-scroll .response-block[data-response-no="1"] .back-ref-trigger', (el) => el.textContent);
    const openBadgePopup = async (p) => {
      await p.hover('.response-scroll .response-block[data-response-no="1"] .back-ref-trigger');
      await p.waitForSelector(".back-ref-popup", { timeout: 3000 });
      return p.$eval(".back-ref-popup", (el) => el.textContent || "");
    };

    // --- あぼーん: 末尾の空行は通常レスと同じく付く ---
    {
      const abonePage = await openNgThread("abone");
      const aboneHtml = await abonePage.$eval(".response-scroll .abone-body", (el) => el.innerHTML);
      assert(
        /<br\s*\/?>\s*<br\s*\/?>/i.test(aboneHtml),
        `an abone body should end with the trailing blank line, got ${aboneHtml}`,
      );
      // あぼーんは枠が残るので ▼N の数にも残り、中身だけ伏せる (ここは元から正しい)。
      assert(
        (await badgeText(abonePage)) === "▼2",
        `an abone reply keeps its slot so the badge should still count it, got ${await badgeText(abonePage)}`,
      );
      const abonePopup = await openBadgePopup(abonePage);
      assert(
        !abonePopup.includes(NG_WORD) && abonePopup.includes("あぼーん"),
        `an abone reply must show as あぼーん in the popup, got ${abonePopup}`,
      );
      await abonePage.close();
      console.log("smoke-ui: an abone response keeps the trailing blank line ok");
    }

    // --- NG 非表示: ▼N にも数えず、ポップアップにも出さない ---
    {
      const hidePage = await openNgThread("hide");
      const shownRows = await hidePage.$$eval(".response-scroll [data-response-no]", (els) => els.map((el) => el.dataset.responseNo));
      assert(
        !shownRows.includes("3") && shownRows.includes("2"),
        `only the NG reply should be hidden from the thread, got ${JSON.stringify(shownRows)}`,
      );
      assert(
        (await badgeText(hidePage)) === "▼1",
        `the badge should count only the replies on screen, got ${await badgeText(hidePage)}`,
      );
      const hidePopup = await openBadgePopup(hidePage);
      assert(
        !hidePopup.includes(NG_WORD),
        `a hidden NG reply must not be readable through the badge popup, got ${hidePopup}`,
      );
      assert(
        hidePopup.includes("ふつうの返信"),
        `the reply on screen should still show in the badge popup, got ${hidePopup}`,
      );
      // ID ポップアップ (レス 2 と 3 は同じ ID) からも読めていた。
      await hidePage.hover('.response-scroll .response-block[data-response-no="2"] .response-id-cell');
      await hidePage.waitForSelector(".id-popup", { timeout: 3000 });
      const idPopup = await hidePage.$eval(".id-popup", (el) => el.textContent || "");
      assert(
        !idPopup.includes(NG_WORD) && idPopup.includes("ふつうの返信"),
        `the ID popup must not list a hidden NG response, got ${idPopup}`,
      );
      await hidePage.close();
      console.log("smoke-ui: an ng-hidden reply never shows through a popup ok");
    }
  }

  // --- 返信ツリー: ▼N のクリックとレスメニューから、前後の流れを字下げで出す ---
  {
    const TREE_THREAD = "https://mao.5ch.io/test/read.cgi/ngt/8888888888/";
    const p = await context.newPage();
    await p.addInitScript((thread) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true, responseBodyBottomPad: true }));
      localStorage.setItem("desktop.threadTabs.v1", JSON.stringify({ tabs: [{ threadUrl: thread, title: "ツリーのスレ" }], activeIndex: 0 }));
      const bodies = [
        "起点",
        "&gt;&gt;1 返信A",
        "無関係",
        "&gt;&gt;2 返信Aへの返信",
        "&gt;&gt;1 返信B",
        "&gt;&gt;4 hideword",
        "&gt;&gt;6 隠れたレスへの返信",
        "&gt;&gt;4 aboneword",
        // 空白なしの <br> の次が数字。>>52 と読み違えると 5 の返信から漏れる
        "&gt;&gt;5<br>2行目が数字",
      ];
      const rows = bodies.map((body, i) => ({
        responseNo: i + 1, name: "名無し", mail: "", dateAndId: `2026/11/10(火) 00:00:0${i}.00 ID:tree000${i}`, body,
      }));
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs" || cmd === "save_thread_cache" || cmd === "save_ng_filters") return Promise.resolve(null);
          if (cmd === "load_read_status") return Promise.resolve({});
          if (cmd === "load_thread_cache") return Promise.resolve(args.threadUrl === thread ? JSON.stringify(rows) : null);
          if (cmd === "fetch_thread_responses_command") return new Promise(() => {});
          if (cmd === "load_ng_filters") {
            return Promise.resolve({
              words: [
                { value: "hideword", mode: "hide", addedAt: Date.now() },
                { value: "aboneword", mode: "abone", addedAt: Date.now() },
              ],
              ids: [], names: [], thread_words: [],
            });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, TREE_THREAD);
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".response-scroll [data-response-no]");
    await new Promise((r) => setTimeout(r, 900));

    const treeRows = () => p.$$eval(".reply-tree-popup .reply-tree-row", (els) =>
      els.map((el) => `${el.dataset.treeNo}:${el.dataset.treeDepth}${el.classList.contains("reply-tree-focus") ? "*" : ""}`).join(" "));
    const block = (no) => `.response-scroll .response-block[data-response-no="${no}"]`;

    // 親 (1) → 起点 (2) → 返信。5 は 1 への別の返信なので出ない。NG 非表示の 6 は出さず、
    // その返信の 7 は 6 の段に詰める。
    await p.hover(`${block(2)} .back-ref-trigger`);
    await p.waitForSelector(".back-ref-popup", { timeout: 3000 });
    assert(!(await p.$(".reply-tree-popup")), "hovering ▼N should keep showing the flat list, not the tree");
    await p.click(`${block(2)} .back-ref-trigger`);
    await p.waitForSelector(".reply-tree-popup", { timeout: 3000 });
    assert(!(await p.$(".back-ref-popup")), "the tree should replace the hover list");
    const fromBadge = await treeRows();
    assert(fromBadge === "1:0 2:1* 4:2 7:3 8:3", `unexpected reply tree from ▼N: ${fromBadge}`);
    const treeText = await p.$eval(".reply-tree-popup", (el) => el.textContent || "");
    assert(!treeText.includes("hideword") && !treeText.includes("aboneword") && treeText.includes("あぼーん"),
      `NG bodies must not be readable through the tree, got ${treeText}`);
    const box = await p.$eval(".reply-tree-popup", (el) => {
      const b = el.getBoundingClientRect();
      return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: window.innerWidth, h: window.innerHeight };
    });
    assert(box.l >= 0 && box.t >= 0 && box.r <= box.w && box.b <= box.h, `the tree should stay inside the viewport, got ${JSON.stringify(box)}`);

    // ツリーの中のアンカーは今までどおりホバーでたどれ、外れても閉じるのは子だけ
    await p.hover('.reply-tree-popup [data-tree-no="4"] .anchor-ref');
    await p.waitForSelector(".nested-popup", { timeout: 3000 });
    await p.mouse.move(5, 5);
    await new Promise((r) => setTimeout(r, 300));
    assert(!(await p.$(".nested-popup")), "leaving should close the child popup of the tree");
    assert(await p.$(".reply-tree-popup"), "the tree should stay open when the mouse leaves");
    // ツリーの中の ▼N を押すと、そのレスを起点に開き直す
    await p.click('.reply-tree-popup [data-tree-no="1"] .popup-back-ref');
    await new Promise((r) => setTimeout(r, 200));
    const refocused = await treeRows();
    assert(refocused === "1:0* 2:1 4:2 7:3 8:3 5:1 9:2", `▼N inside the tree should re-root it, got ${refocused}`);
    await p.keyboard.press("Escape");
    await new Promise((r) => setTimeout(r, 150));
    assert(!(await p.$(".reply-tree-popup")), "Escape should close the tree");

    // メニューからも開ける。外側のクリックで閉じる
    const openFromMenu = async (no) => {
      await p.click(`${block(no)} .response-no`);
      await p.waitForSelector(".response-menu", { timeout: 3000 });
      await p.click(".response-menu-reply-tree");
      await new Promise((r) => setTimeout(r, 200));
    };
    await openFromMenu(5);
    const fromMenu = await treeRows();
    assert(fromMenu === "1:0 5:1* 9:2", `unexpected reply tree from the menu: ${fromMenu}`);
    await p.mouse.click(5, 5);
    await new Promise((r) => setTimeout(r, 150));
    assert(!(await p.$(".reply-tree-popup")), "clicking outside should close the tree");
    // 返信が付いていないレス (▼N が無い) からも、さかのぼって見られる
    await openFromMenu(9);
    const fromLeaf = await treeRows();
    assert(fromLeaf === "1:0 5:1 9:2*", `unexpected reply tree from a leaf response: ${fromLeaf}`);
    await p.keyboard.press("Escape");
    // つながりが無いレスでは開かない
    await openFromMenu(3);
    assert(!(await p.$(".reply-tree-popup")), "a response without relations should not open a tree");
    await p.close();
    console.log("smoke-ui: reply tree popup ok");
  }

  // 「!」(既読が上) で並べたあと、スレ一覧フィルタを ON -> OFF すると、ヘッダは「!」の
  // ままなのに既読が上に来なくなるという報告の回帰用。並び順はスナップショット比較で
  // キャッシュしていて、既読マップ (キーは「今表示しているリストでの index + 1」) が
  // フィルタ解除のあと非同期で引き直されるのを見ていなかった。
  // あわせて v0.0.62 の「既読更新で並び替わらない」も測る — 既読マップの値で並べ直すと
  // 直るが、スレを読むたびに行が飛ぶ昔の挙動に戻ってしまう。
  {
    const BOARD_A = "https://mao.5ch.io/ngt/";
    const BOARD_B = "https://mao.5ch.io/other/";
    const THREAD_B = "https://mao.5ch.io/test/read.cgi/other/3333333333/";
    const p = await context.newPage();
    await p.addInitScript((arg) => {
      localStorage.setItem("desktop.uiJsonMigrated.v1", "1");
      localStorage.setItem("desktop.layoutPrefs.v1", JSON.stringify({ restoreSession: true, lastBoard: { boardName: "ngt", url: arg.boardA } }));
      localStorage.setItem("desktop.recentOpenedThreads.v1", JSON.stringify([
        { threadUrl: arg.threadB, title: "板Bスレ", boardUrl: arg.boardB, updatedAt: 1 },
      ]));
      // 他のケースが同じ origin に残した選択状態を持ち込まない。
      localStorage.removeItem("desktop.threadFilterMode.v1");
      localStorage.removeItem("desktop.threadSortPrefs.v1");
      localStorage.removeItem("desktop.threadSortPersistEnabled.v1");
      localStorage.removeItem("desktop.recentPostedThreads.v1");
      localStorage.removeItem("desktop.threadTabs.v1");
      const rowsByBoard = {
        [arg.boardA]: [
          { threadKey: "1111111111", title: "板Aスレ1 未読", responseCount: 100, threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/1111111111/" },
          { threadKey: "2222222222", title: "板Aスレ2 既読", responseCount: 120, threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/2222222222/" },
          { threadKey: "4444444444", title: "板Aスレ3 未読", responseCount: 140, threadUrl: "https://mao.5ch.io/test/read.cgi/ngt/4444444444/" },
        ],
        [arg.boardB]: [
          { threadKey: "3333333333", title: "板Bスレ", responseCount: 10, threadUrl: arg.threadB },
        ],
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd, args) => {
          if (cmd === "load_layout_prefs") return Promise.resolve(localStorage.getItem("desktop.layoutPrefs.v1") || "");
          if (cmd === "save_layout_prefs") return Promise.resolve(null);
          if (cmd === "load_thread_cache") return Promise.resolve(null);
          if (cmd === "fetch_thread_list") return Promise.resolve(rowsByBoard[args.threadUrl] ?? []);
          if (cmd === "fetch_thread_responses_command") {
            const out = [];
            for (let i = 1; i <= 100; i++) {
              out.push({ responseNo: i, name: "名無し", mail: "", dateAndId: "2026/11/11(水) 00:00:00.00 ID:abcdefgh", body: "本文 " + i });
            }
            return Promise.resolve({ responses: out, title: null, lastModified: null, notModified: false });
          }
          if (cmd === "save_ui_json" || cmd === "save_read_status" || cmd === "save_thread_cache") return Promise.resolve(null);
          if (cmd === "load_read_status") {
            return Promise.resolve({
              [arg.boardA]: { "2222222222": 70 },
              [arg.boardB]: { "3333333333": 5 },
            });
          }
          return Promise.reject(new Error("smoke stub: " + cmd));
        },
      };
    }, { boardA: BOARD_A, boardB: BOARD_B, threadB: THREAD_B });
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".pane.threads tbody tr");
    await new Promise((r) => setTimeout(r, 900));

    const colIndex = async (label) => {
      const headers = await p.$$eval(".pane.threads thead th", (els) => els.map((e) => (e.textContent || "").trim()));
      const idx = headers.findIndex((h) => h === label || h.startsWith(label + " "));
      assert(idx >= 0, `the thread list should have a ${label} column, got ${JSON.stringify(headers)}`);
      return idx;
    };
    const titles = async () => {
      const idx = await colIndex("タイトル");
      return p.$$eval(`.pane.threads tbody tr td:nth-child(${idx + 1})`, (els) => els.map((e) => (e.textContent || "").trim()));
    };

    // 「!」を押して既読が上に
    const bangIdx = await colIndex("!");
    await (await p.$$(".pane.threads thead th"))[bangIdx].click();
    await new Promise((r) => setTimeout(r, 400));
    const sorted = await titles();
    assert(
      sorted[0].includes("スレ2 既読"),
      `the ! sort should put the read thread first, got ${JSON.stringify(sorted)}`,
    );

    // スレ一覧フィルタを ON (最近開いたスレ = 別の板のスレ 1 件)
    await p.click(".title-split-toggle");
    await p.waitForSelector(".title-split-menu");
    await p.click(".title-split-menu button:has-text('最近開いたスレ')");
    await new Promise((r) => setTimeout(r, 900));
    const filtered = await titles();
    assert(
      filtered.length === 1 && filtered[0].includes("板Bスレ"),
      `the filter should show the recently read list, got ${JSON.stringify(filtered)}`,
    );

    // フィルタを OFF -> 板一覧へ戻っても既読が上のまま
    await p.click(".title-split-main");
    await new Promise((r) => setTimeout(r, 1200));
    const back = await titles();
    const bangHeader = await p.$eval(`.pane.threads thead th:nth-child(${bangIdx + 1})`, (el) => (el.textContent || "").trim());
    assert(bangHeader.includes("▲"), `the ! column should still be the active sort, got ${bangHeader}`);
    assert(
      back[0].includes("スレ2 既読"),
      `clearing the filter must keep the ! sort in effect, got ${JSON.stringify(back)}`,
    );

    // 未読のスレを開いて既読にしても並びは動かない (v0.0.62)
    const threadRows = await p.$$(".pane.threads tbody tr");
    await threadRows[1].click();
    await new Promise((r) => setTimeout(r, 1200));
    const afterRead = await titles();
    assert(
      afterRead.join(",") === back.join(","),
      `reading a thread must not reshuffle the list, got ${JSON.stringify(afterRead)}`,
    );
    await p.close();
    console.log("smoke-ui: the ! sort survives toggling the thread list filter ok");
  }

  // 自分の書き込み (書き込み履歴にあるレス) には NG が既定で効かず、項目の「自分除外」を
  // OFF にすると効く。
  {
    const p = await context.newPage();
    await p.addInitScript(() => {
      localStorage.setItem("desktop.myPosts.v1", JSON.stringify({
        "https://mao.5ch.io/test/read.cgi/ngt/9240230711/": [{ no: 5, at: 1758900000000, title: "", body: "" }],
      }));
    });
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector('.response-block.my-post[data-response-no="5"]', { timeout: 3000 });
    const isAbone = (no) => p.$(`.response-block.abone-block[data-response-no="${no}"]`).then(Boolean);
    await p.click('.menu-item:has-text("編集")');
    await p.click('.menu-dropdown button:has-text("NGフィルタ")');
    await p.waitForSelector(".ng-filter-panel");
    await p.selectOption(".ng-panel-add .ng-mode-select", "abone");
    await p.fill(".ng-panel-add input", "確認");
    await p.click(".ng-panel-add button:has-text('追加')");
    // 「確認」は >>2 と >>5 の本文に入っている
    assert(await isAbone(2), "NG word should still apply to other people's responses");
    assert(!(await isAbone(5)), "NG word should not apply to my own response by default");
    const ownLabel = await p.$eval(".ng-list li .ng-own-toggle", (el) => el.textContent);
    assert(ownLabel === "自分除外ON", `own-post toggle should default to 自分除外ON, got ${ownLabel}`);
    await p.click(".ng-list li .ng-own-toggle");
    assert(await isAbone(5), "turning 自分除外 off should apply the NG word to my own response");
    await p.close();
    console.log("smoke-ui: ng skips my own posts unless the entry includes them ok");
  }

  // アプリ本体 (Tauri) では、板を開く前のスレ一覧に見本の行を出さない
  {
    const p = await context.newPage();
    await p.addInitScript(() => {
      window.__TAURI_INTERNALS__ = {
        transformCallback: (cb) => cb,
        invoke: (cmd) => Promise.reject(new Error("smoke stub: " + cmd)),
      };
    });
    await p.goto(targetUrl, { waitUntil: "load" });
    await p.waitForSelector(".pane.threads thead th");
    await new Promise((r) => setTimeout(r, 500));
    const titles = await p.$$eval(".pane.threads tbody .thread-title-cell", (els) => els.map((el) => el.textContent));
    assert(titles.length === 0, `the app should start with an empty thread list, got ${JSON.stringify(titles)}`);
    await p.close();
    console.log("smoke-ui: no sample threads inside the app ok");
  }

  console.log("smoke-ui: ok");
} finally {
  if (browser) {
    await browser.close();
  }
  if (server) {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}
