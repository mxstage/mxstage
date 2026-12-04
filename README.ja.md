# MX Stage

[![MCP Registry](https://img.shields.io/badge/MCP_Registry-io.github.mxstage%2Fmxstage-0a7bbb)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.mxstage/mxstage)
[![Latest release](https://img.shields.io/github/v/release/mxstage/mxstage?label=release)](https://github.com/mxstage/mxstage/releases/latest)
[![Claude Desktop extension](https://img.shields.io/badge/Claude_Desktop-.mcpb_extension-d97757)](https://github.com/mxstage/mxstage/releases/latest)
[![ChatGPT desktop](https://img.shields.io/badge/ChatGPT_desktop-Codex_%7C_Work-10a37f)](#対応する-ai-アシスタント)
[![IBM Maximo / MAS Manage](https://img.shields.io/badge/IBM_Maximo-MAS_Manage-0f62fe)](#必要なもの)
[![EAM / CMMS](https://img.shields.io/badge/category-EAM_%7C_CMMS-6f42c1)](#必要なもの)
[![MCP server](https://img.shields.io/badge/MCP-server-555555)](https://modelcontextprotocol.io)
[![テスト環境は無償](https://img.shields.io/badge/free-test_environments-2ea44f)](https://mxstage.tsunagi.app/ja/pricing)
[![License: BSL 1.1](https://img.shields.io/badge/license-BSL_1.1_%E2%86%92_Apache_2.0-blue)](LICENSE)
[![Windows](https://img.shields.io/badge/platform-Windows-0078d4)](#必要なもの)

[English](README.md) | 日本語

**MX Stage は、IBM Maximo のデータの修正を、利用者の AI アシスタント（Claude Desktop・ChatGPT・Antigravity・IBM Bob）と一緒に行うためのツール。利用者の PC の中だけで動き、どの変更も、作業画面に置いて差分を見せ、人が承認してから Maximo に書く。**
サイト: https://mxstage.tsunagi.app/ja/ 。問い合わせ: mxstage@tsunagi.app

- **AI が触るのは作業画面のシートで、Maximo ではない。** AI アシスタントは Maximo のデータを作業画面（ブラウザのタブ）のシートに読み込み、
  分析して、根拠付きで直し方を示す。変わったセルはすべて画面で見える。読み込んだ表をディスクに書くことはない（作業タブと、この PC のブリッジのメモリにだけ置く）。
- **外へ通信するのは、Maximo と AI アシスタントだけ。** ただし設定の「更新」で **自動で更新する** をオンにしたとき（既定はオフ）だけ、
  ブリッジが GitHub に最新のバージョンを問い合わせる（導入スクリプトでインストールした場合は起動時と 6 時間ごと、拡張機能は 1 日 1 回）。導入スクリプトでインストールした場合は、動いているバージョンを止めずに新しいバージョンを別のフォルダに用意し（新しいバージョンを GitHub から、依存パッケージを npm のレジストリから取得する）、次に AI アシスタントを再起動したときに切り替わる。
  Claude Desktop の拡張機能は新しいファイルを GitHub からダウンロードして確認するところまで行う（インストールは利用者が行う）。
  また、設定の「デモ」で **データをダウンロードしてつなぐ** を押したときだけ、`mxstage-demo.pages.dev` から架空のデータを 1 回ダウンロードする（何も送信しない）。
- **Maximo の API キーは、この PC のブリッジが OS の保護付きで保存し、ブラウザには渡さない**（Windows は DPAPI で暗号化。試していない macOS ではキーチェーン、Linux では本人だけが読めるファイルで守る）。
  作業画面はどのウィンドウ（インストールしたアプリ・ブラウザのタブ・AI アシスタントの中のブラウザ）で開いても、PC を再起動したあとでも自動でつながり、
  Maximo の環境が複数あれば設定で選んで切り替えられる（保存せずに接続することもでき、そのときキーはタブのメモリにだけ置く）。
- **Maximo への書き込みは、利用者が作業画面で [Maximo に反映] を押したときだけ。** AI のツールからは書き込めない。
  まず 1 件だけ書いて確認してから残りを送る。読み込んだ後にほかの人が変えたレコードは送らずに飛ばして一覧で通知し、エラーや結果を確認できないときは止まる。
  反映する前なら、どの変更もまとめて取り消せる。1 回の反映で送るレコードの数は反映パネルで選ぶ（すべてか件数。既定は 200）。
- **承認の記録が残る。** 反映パネルから差分レポート（Excel）を保存できる。変更 1 セル 1 行で、変更前・変更後・変えたのは AI か人か・根拠。反映の後は、その回の書き込みログも入る。
- **MX Stage のクラウドは無い。** この PC で動く「ブリッジ」（Node のプロセス 1 つ）が、画面の配信・AI アシスタントとの MCP 接続・
  Maximo への中継を引き受ける。Maximo はブリッジが直接呼ぶので、Maximo 側の CORS 設定も不要。
- **手順を教えられる。** 会話で決めた手順を *Skill* として保存すると、次から AI がそれに従う。
- **客先の書き方を覚えておける。** *客先の辞書* に、客先の名前の書き方、故障コードに当たる言葉、メーカー名や部署名などの値の書き方を持つ。AI が項目を追加し、作業画面がルールとして適用する（照合、文からのコード、値の置き換え）ので、翌月のファイルは読む量が減る。項目は作業画面で確認して保存する。辞書と Skill は接続先ごとのフォルダに置く（既定は「ドキュメント\MX Stage\接続先の名前」）。設定の「Skill と辞書」で共有フォルダ（OneDrive・SharePoint・ネットワークのフォルダなど）を選ぶと、保存した項目はお使いのファイルの同期でメンバー全員に届く。MX Stage がどこかへ送ることはない。

## Maximo の REST API を AI から直接呼ばない理由

Maximo の MCP サーバには、AI に REST API を呼ばせるものがいくつかある。読むだけならそれでよいが、一括修正には危険がある。
AI が何を書こうとしているかが見えず、推測の誤りがそのまま本番に入る。MX Stage は、その間に作業画面のシート・差分・取り消し・人の承認を挟む。

## 対応する AI アシスタント

| AI アシスタント | 対応 |
|---|---|
| Claude Desktop（チャット・Code タブ） | 対応 |
| ChatGPT デスクトップ — **Codex** か **Work** のモード（Chat のモードはローカルの MCP サーバを使えない） | 対応 |
| Antigravity（2.0・IDE） | 対応（導入スクリプトが登録する） |
| IBM Bob | 対応（導入スクリプトが登録する） |
| Claude Code・Codex CLI と IDE 拡張 | 動くが、公式の対応ではない |

## 必要なもの

- Windows（Mac・Linux は試していない）
- 導入スクリプトでインストールする場合: Node.js 22.6 以上と Git（無ければ導入の途中でインストールしてよいか確認される）。Claude Desktop の拡張はどちらも不要。npm（`npx @mxstage/mxstage`）は Node.js 20 以上
- Chrome か Edge
- IBM Maximo か Maximo Application Suite（Manage）。JSON API（`/maximo/api`）と API キーが使えること

## インストール

### Claude Desktop（いちばん簡単）

1. [最新のリリース](https://github.com/mxstage/mxstage/releases/latest)から `mxstage-<版>.mcpb` を取得する。
2. Claude Desktop の「Settings → Extensions」で「Advanced settings → Install Extension…」を押してファイルを選ぶ（ファイルをダブルクリックするか、Extensions の画面にドラッグしてもよい）。「Install」を押す。
3. 新しいチャットで「MX Stage の状態を見せて」と頼む。作業画面がまだ開いていなければ、MX Stage がデスクトップのショートカットと同じ開き方で作業画面（`http://127.0.0.1:8788/app`）を開く（Chrome か Edge のアプリウィンドウ。どちらも無ければ既定のブラウザ）。
4. 作業画面の**設定で Maximo の URL と API キーを入力する。** API キーはチャットに書かない。

作業画面を自分で開くのは、ツールが作業画面を必要とするのに作業画面のタブが 1 つもつながっていないときだけ。開いてから 60 秒のあいだは開き直さず、タブが開いていれば開かない。止めるときは、拡張機能の設定（Settings → Extensions → MX Stage → Configure）で **Open the work screen automatically** を切る（そのときは、URL を開くよう AI が案内する）。

拡張には Node.js も Git も不要（Claude Desktop が動かす）。ほかの AI アシスタント（ChatGPT デスクトップ・IBM Bob・ターミナルの Claude Code・Antigravity）でも使うときは、下の導入スクリプトを使う。拡張機能がインストールされていれば、二重には登録しない。

### Maximo が無くても試す

Maximo が手元に無くても、組み込みのデモで試せる。架空のごみ焼却施設 3 か所（機器・場所・約 5.2 万件の作業指示・在庫と、移行で残りがちなデータ品質の問題）の Maximo を、日本語か英語のデータで、この PC のブリッジの中で動かす。

1. MX Stage をインストールして（上記）、`http://127.0.0.1:8788/settings#demo` を開く。
2. **データをダウンロードしてつなぐ** を押す。`mxstage-demo.pages.dev` から架空のデータ（約 10 MB。プログラムは含まない）を 1 回ダウンロードし、このバージョンに埋め込んだ SHA-256 で確認する。
3. AI に頼む。例: 「北部クリーンセンターの稼働中の機器のデータ品質を調べて、問題を件数付きで一覧にして」

反映はこの PC の中のコピーにだけ効き（**初めの状態に戻す** で戻せる）、ライセンスは不要。使っている間はメモリを約 0.5 GB 使う。Maximo と照合するサンプルの Excel（作業指示番号の無い発注一覧・旧設備台帳・作業日報（A4 の帳票）・Maximo より進んだ機器台帳・星取表）も同じタブにある。詳しくは [docs/demo.md](docs/demo.md)。

### Claude のプラグイン（Skill）

[`plugin/`](plugin) の `mxstage` プラグインは、Claude に Skill を 2 つ追加する（Maximo のデータを安全に一括で修正する手順と、MX Stage の説明・インストール方法・困ったときの確認方法）。Claude Code と Cowork では、`npx @mxstage/mxstage` で MX Stage のサーバも起動する（Node.js 20 以上）。チャットはローカルのサーバを起動しないので、チャットでは拡張を使う。Claude Code では `/plugin marketplace add mxstage/mxstage` のあと `/plugin install mxstage@mxstage`。

### ほかの AI アシスタント（導入スクリプト）

**Claude Code（Claude Desktop の Code タブでもよい）に、このリポジトリの URL と「インストールして」とだけ伝える。**
Claude Code が下の「導入手順（Claude Code 向け）」に沿ってインストールする。コマンドを実行する前に、Claude Code が確認を求める。

手動でインストールするときは、取得したフォルダ（`%USERPROFILE%\mxstage`）で `node scripts/setup-local.mjs` を実行する。

**導入は 1 回で、この PC にインストールされている環境すべてに登録する**（次の「環境ごとの置き場所」）。環境ごとに別の手順は不要。
終わったら、使う環境を再起動する。デスクトップの `mxstage`（または `http://127.0.0.1:8788/app`）を開き、
**設定で Maximo の URL と API キーを入力する。** API キーはチャットに書かない。

設定では、Maximo ごとに **本番** か **テスト** かも選ぶ。本番への反映にはライセンスが必要（下の「ライセンス」）。それ以外はすべて無償。

npm でサーバを起動する MCP クライアントでは、`npx -y @mxstage/mxstage` でサーバだけを動かすこともできる（Node.js 20 以上。Skill やショートカットは導入スクリプトでだけ入る）。

ツールが作業画面を必要とするのに作業画面のタブが 1 つもつながっていないとき、サーバはデスクトップのショートカットと同じ開き方で作業画面を開く（Windows は Chrome か Edge のアプリウィンドウ、それ以外・どちらも無いときは既定のブラウザ。1 回だけ。60 秒のあいだは開き直さず、タブが開いていれば開かない）。止めるときは、サーバの引数に `--no-open` を追加する（そのときは、URL を開くよう AI が案内する）。

更新は、どの AI アシスタントのチャットでも（Claude Desktop のチャットでも）「MX Stage を更新して」と頼む。AI が GitHub の新しいバージョンを確認し、動いているバージョンを止めずに別のフォルダに用意し、用意ができたら再起動を依頼する（Claude Desktop はタスクトレイのアイコンから終了する）。アンインストールは「MX Stage をアンインストールして」と Claude Code に伝える（下の「アンインストール」）。

## 環境ごとの置き場所

`~` は `%USERPROFILE%`（例 `C:\Users\<名前>`）。導入は、インストールされていない環境には何も作らない
（Claude Desktop は設定フォルダ、Antigravity は `~\.gemini`、Codex は `~\.codex`、IBM Bob は `~\.bob` があるかで見分ける）。
インストールされていても登録しないときは、導入に `--no-claude-desktop`・`--no-antigravity`・`--no-codex`・`--no-bob` を付ける（Skill をコピーしないときは `--no-skills`）。拡張機能が有効でも Claude Code に登録するときは `--claude-code`。

| 環境 | MCP（ツール）の設定 | Skill の置き場所 | 導入・更新のあと |
|---|---|---|---|
| Claude Code（CLI） | `~\.claude.json` の `mcpServers.mxstage`。**Claude Desktop に拡張機能（`.mcpb`）の MX Stage がインストールされていて有効なら登録しない**（Code タブは拡張機能から MX Stage を受け取るので、両方にあるとツールが二重に出る。以前にこの導入スクリプトが書いた設定は削除する）。ターミナルの Claude Code でも使うときは `--claude-code` を付ける（次回からも引き継ぐ） | `~\.claude\skills\<名前>\SKILL.md` | Claude Code を終了して再起動する |
| Claude Desktop の Code タブ | Claude Code と同じ（下のチャットの設定も読む。どちらも同じ `mxstage`）。拡張機能（`.mcpb`）が有効なら拡張機能から受け取る | Claude Code と同じ | Claude Desktop をタスクトレイのアイコンから終了して再起動する |
| Claude Desktop のチャット | `%APPDATA%\Claude\claude_desktop_config.json` の `mcpServers.mxstage`。Microsoft Store 版は、`%LOCALAPPDATA%\Packages\Claude_<発行元 ID>\LocalCache\Roaming\Claude\` があればそこの `claude_desktop_config.json` にも書く。**拡張機能（`.mcpb`）の MX Stage がインストールされていて有効なら登録しない**（以前にこの導入スクリプトが書いた設定は削除する） | ファイルは置かない（下の「Skill」） | タスクトレイのアイコンから終了して再起動する（ウィンドウの × では終わらない） |
| Antigravity（2.0・IDE・`agy` CLI） | `~\.gemini\config\mcp_config.json` の `mcpServers.mxstage`（3 つとも同じファイル） | `~\.gemini\config\skills\<名前>\SKILL.md`（2.0・IDE が読む。`agy` CLI は別の場所を読むので置かない） | 新しい会話を始める |
| Codex（ChatGPT デスクトップアプリの Codex・CLI・IDE 拡張） | `~\.codex\config.toml` の `[mcp_servers.mxstage]`（3 つとも同じファイル。`CODEX_HOME` があればそこ） | `~\.agents\skills\<名前>\SKILL.md`（ほかのエージェントも読むことがある） | Codex を終了して再起動する |
| IBM Bob | `~\.bob\settings\mcp.json` の `mcpServers.mxstage` | `~\.bob\skills\<名前>\SKILL.md` | IBM Bob を再起動する |

入る Skill は、アプリ既定の 17 本（目次の `mxstage-workbench`・基本動作の `mxstage-core-*`・標準オブジェクトの `mxstage-obj-*`）と、利用者の Skill（`~\.config\mxstage\skills\` にあるもの）。
Skill のファイルを置かない環境（Claude Desktop のチャット・`agy` CLI）にも、目次と Skill の一覧はツールの結果で届く（下の「Skill」）。
どの環境の設定も、書き換える前にバックアップ（`~\.config\mxstage\backup\`）を取り、`mxstage` 以外の設定には触らない。
今どの環境に登録されているかは `node scripts/setup-local.mjs --status` で見られる（何も書き換えない）。

### 画面での確認方法

画面の名称は、各製品のドキュメント（2026-09 時点・英語表示）に基づく。

| 環境 | MCP（`mxstage` とそのツール） | Skill（`mxstage-workbench` など） |
|---|---|---|
| Claude Code（CLI） | 会話で `/mcp`（一覧と接続の状態）。シェルでは `claude mcp list`・`claude mcp get mxstage` | 会話で `/skills`。`/` を打つと `/mxstage-workbench` として出る |
| Claude Desktop の Code タブ | 入力欄の **+** →「Connectors」 | 入力欄で `/` を打つか、**+** →「Slash commands」 |
| Claude Desktop のチャット | 入力欄の **+** →「Connectors」→「Manage connectors」でツールが見える。接続の状態とログは Settings の「Developer」（ログは `%APPDATA%\Claude\logs\mcp-server-mxstage.log`） | 出ない（ファイルを置かないため）。「MX Stage の Skill の一覧を見せて」と頼むと、ツールで一覧を返す |
| Antigravity 2.0 | 左下の Settings（`Ctrl+,`）→「Customizations」→「Installed MCP Servers」（更新ボタンで読み直す） | 同じ「Customizations」。会話では `/<名前>` で呼べる |
| Antigravity IDE | エージェントのパネル上部の「…」→「MCP Servers」→「Manage MCP Servers」（「View raw config」で設定ファイル） | エージェントのパネルの「Customizations」 |
| `agy` CLI | 会話で `/mcp` | 出ない（置かないため） |
| Codex（ChatGPT デスクトップアプリ） | Settings →「MCP servers」。入力欄で `/mcp` | 左の「Skills」。入力欄で `@` を打って選ぶ |
| Codex CLI | `codex mcp list`。会話で `/mcp` | 会話で `/skills`、または `$mxstage-workbench` |
| Codex IDE 拡張 | 歯車のメニュー →「MCP servers」 | `/skills`、または `$` を打って選ぶ |

## アンインストール

### すべて削除する

Claude Code に「MX Stage をアンインストールして」と伝えるか、`%USERPROFILE%\mxstage` で次を実行する。

```bash
node scripts/setup-local.mjs --uninstall
```

| 削除するもの | 残すもの |
|---|---|
| 上の表の全環境の MCP 設定の `mxstage`（導入が置き換えた利用者の設定があれば、バックアップから元に戻す） | ほかの MCP サーバとほかの設定 |
| 導入がコピーした Skill（`~\.claude\skills`・`~\.gemini\config\skills`・`~\.agents\skills`・`~\.bob\skills` の下） | コピーしたあとに書き換えられた Skill |
| ログイン時の自動起動（スタートアップの `mxstage-bridge.lnk`）とデスクトップの `mxstage` | 利用者の Skill の元（`~\.config\mxstage\skills\`） |
| 導入が起動したブリッジ | AI アシスタントが起動したブリッジ（その AI アシスタントを終了すると止まる） |
| 導入の記録（`~\.config\mxstage\setup.json`） | バックアップ（`~\.config\mxstage\backup\`） |

終わったら、使っていた環境を再起動する。この PC から完全に削除するときは、続けて次も削除する。

- リポジトリのフォルダ（`%USERPROFILE%\mxstage`）
- `~\.config\mxstage`（利用者の Skill・バックアップ・ブリッジの鍵とログ）。**バックアップは元の設定ファイルのまるごとのコピーなので、そこに入っていたトークンも含む。**
  利用者の Skill を残したいときは、先に `skills\` を別の場所へコピーする
- ブラウザに残る作業画面の設定（接続先の URL・オブジェクト構造の定義）: Chrome・Edge の設定の「サイトのデータ」で `127.0.0.1:8788` を消す

### 一部の環境からだけ削除する

導入スクリプトには環境ごとに削除する引数が無いので、その環境の設定から `mxstage` だけを削除する。ほかのサーバの設定は残す。

| 環境 | MCP の削除 | Skill の削除 |
|---|---|---|
| Claude Code（CLI） | `claude mcp remove --scope user mxstage` | `~\.claude\skills\` の下の、MX Stage がインストールしたフォルダ（`mxstage-workbench`・`mxstage-core-*`・`mxstage-obj-*` と利用者の Skill の名前）を消す |
| Claude Desktop（チャット・Code タブ） | Settings の「Developer」→「Edit Config」で開く `claude_desktop_config.json` の `mcpServers` から `"mxstage"` の項目を消し、Claude Desktop を再起動する。Code タブからも削除するなら、Claude Code の設定も削除する | チャットには置いていない。Code タブは Claude Code と同じ |
| Antigravity | `~\.gemini\config\mcp_config.json` の `mcpServers` から `"mxstage"` の項目を消す（IDE では「View raw config」で開ける） | `~\.gemini\config\skills\` の下の同じ名前のフォルダを消す |
| Codex | `~\.codex\config.toml` から `[mcp_servers.mxstage]` の表（次の `[` の行の手前まで）を消し、Codex を再起動する | `~\.agents\skills\` の下の同じ名前のフォルダを消す |
| IBM Bob | `~\.bob\settings\mcp.json` の `mcpServers` から `"mxstage"` の項目を消し、IBM Bob を再起動する | `~\.bob\skills\` の下の同じ名前のフォルダを消す |

削除したあとに導入スクリプトをもう一度実行すると、その環境にまた登録する。Claude Desktop・Antigravity・Codex・IBM Bob は、導入に
`--no-claude-desktop`・`--no-antigravity`・`--no-codex`・`--no-bob` を付けると登録しない（Claude Code は、登録しない引数が無い。ただし Claude Desktop に拡張機能（`.mcpb`）の MX Stage が有効なら、`--claude-code` を付けない限り登録しない）。
Claude Desktop は、拡張機能（`.mcpb`）の MX Stage をインストールして有効にしておけば、導入は設定ファイルに登録しない。

## 導入手順（Claude Code 向け）

利用者に「インストールして」と頼まれたときは、次のとおりに進める。各コマンドは実行前に利用者の承認を得る。

1. **前提を確認する**: `node --version`（22.6 以上）と `git --version`。
   足りなければ、利用者の了承を得て `winget install OpenJS.NodeJS.LTS` / `winget install Git.Git` でインストールする。
  インストールした直後は新しいシェルで `node` と `git` が見えることを確認する。
2. **取得する**: 置き場所は `%USERPROFILE%\mxstage`（Mac・Linux は `~/mxstage`）。
   - 無ければ `git clone <このリポジトリの URL> "%USERPROFILE%\mxstage"`
   - 既にあれば、その中で `git pull --ff-only`（ローカルの変更があって進めないときは、何もせずに利用者に伝える）
3. **導入する**: そのフォルダで `node scripts/setup-local.mjs --json`。
   依存の取得（`npm install`）と画面のビルドもこの中で行う。`mxstage.cmd` は最後に入力待ちで止まるので使わない。
4. **結果を読む**: 出力の `steps` に `"level": "error"` が無ければ成功。`error` や `warn` があれば、その `message` と
   `hint` をそのまま利用者に伝え、`hint` の手順に従う。推測で設定ファイルを直さない。
5. **利用者に伝える**:
   - 使う環境を再起動すること（「環境ごとの置き場所」の「導入・更新のあと」。新しいセッションからツールと Skill が使える）
   - 作業画面（`http://127.0.0.1:8788/app`）の設定で、Maximo の URL と API キーを入力すること
   - API キーをチャットに書かないこと（受け取らない）

**更新**はツール `mxstage_update` を使う（`check` → 利用者が了承したら `prepare` → 用意ができるまで `check`）。終わったら使っている環境を再起動してもらう。git や npm を自分で実行しない。
ツールが「開発用の写し」「この仕組みより前の導入」と答えたときだけ、2〜4 と同じ手順（`git pull --ff-only` のあと `node scripts/setup-local.mjs --json`）で更新し、終わったら使っている環境を終了して再起動してもらう。
**アンインストール**は `node scripts/setup-local.mjs --uninstall --json`。**状態の確認**は `node scripts/setup-local.mjs --status --json`（何も書き換えない）。

## 導入で何が起きるか

| 対象 | 内容 |
|---|---|
| ブリッジ | ポート `8788`（固定。変更しない）で起動する。PC 上で 1 つだけ動作し、AI アシスタントが起動したプロセスはここへ中継する |
| MCP と Skill | 上の「環境ごとの置き場所」の表のとおりに登録する。登録しないときは `--no-claude-desktop`・`--no-antigravity`・`--no-codex`・`--no-bob`・`--no-skills` |
| 起動スクリプト | AI アシスタントとログイン時のショートカットが起動するのは `~/.config/mxstage/launch.mjs`。更新で用意したバージョン（`~/.config/mxstage/v/<commit>`）か、このフォルダのどちらかを起動する。バージョンを切り替えるのは起動のときだけ。`--bridge <パス>` を付けると、その入口をそのまま登録する |
| 自動起動・ショートカット | ログイン時にブリッジを起動するショートカットと、デスクトップの `mxstage` を作る |

何度実行しても問題ない（冪等）。詳しくは [docs/local.md](docs/local.md)。

## Skill（作業手順書）

AI アシスタントが従う作業手順のファイル。**アプリ既定**と**利用者の Skill** の 2 か所に分けている。

| | 置き場所 | 中身 | 更新 |
|---|---|---|---|
| アプリ既定: 目次 | `skills/mxstage-workbench` | どの作業にも共通のルールと、どの場面でどの Skill を読むか | MX Stage と一緒に置き換わる。書き換えない |
| アプリ既定: 基本動作 | `skills/mxstage-core-*`（8 本） | 読み込み・分析・変更・照合・取り込み・反映・作業画面・Skill の作り方 | 同上 |
| アプリ既定: 標準オブジェクト | `skills/mxstage-obj-*`（8 本） | 資産とメーター・場所・分類と仕様・作業指示・予防保全と作業計画・品目と在庫・購買・基準データ。Maximo の振る舞い、MX Stage で変えられること、落とし穴 | 同上 |
| 客先の Skill | 接続先のフォルダ（辞書と同じ置き場所の `skills/<名前>/versions/`） | その客先の環境（カスタムのオブジェクト・属性・ルール）と、繰り返す作業の手順 | 同じフォルダを使うメンバーと共有する。保存のたびにバージョンを追加する。作業画面がその客先につないでいる間だけ AI に渡す |
| この PC だけの Skill | `~/.config/mxstage/skills/<名前>/SKILL.md` | どの接続先でも使う自分の手順 | MX Stage を更新しても消えず、このリポジトリにも入らない。`mxstage` で始まる名前は使えない |

- **どの環境でも届く。** MX Stage をつないだ会話では、最初にツールを使ったときの結果に、目次と全 Skill の一覧が添えられる。
  読み込み・変更・取り込み・反映などのツールの結果には、その段階で読む Skill の名前が添えられ、AI が `get_skill` で読む（資産の仕様を読み込んだら資産と分類の Skill など）。
  Skill のファイルを置かない Claude Desktop のチャットや `agy` CLI でも、これで同じ手順になる（利用者の Skill の本文は、AI がツールで読む）。
- **チャットから作れる。** 作業の途中で「この手順を Skill として残して」と頼むと、AI が名前・説明・本文を示して確認したうえで
  「案」として残す。作業画面に通知が出て、設定の「Skill と辞書」で確認して保存するまで、メンバーにも AI にも届かない。
  保存した Skill は変更履歴から前のバージョンに戻せる。
- 各環境の Skill の置き場所へは、導入のたびにコピーする（この PC だけの Skill だけ）。客先の Skill はコピーしないので、ほかの客先の作業では読まれない。
- 利用者の Skill は、その客先では既定の Skill の手順より先に読み、手順を置き換えてよい。ただし目次のルールは置き換えられない。
  同じ名前なら、この PC だけの Skill より客先の Skill を使う。
- `mxstage` で始まる名前は使えない。どれがインストールされているかは作業画面の設定の「Skill と辞書」に出る。
- 書き方はアプリ既定の `skills/*/SKILL.md` と同じ（frontmatter に `name`・`description`・`metadata.version`。層の `metadata.category` は利用者の Skill では省くか `user`）。

## ドキュメント

- [docs/demo.md](docs/demo.md) — Maximo が無くても試す（組み込みのデモ）
- [docs/local.md](docs/local.md) — 日常の使い方・更新・アンインストール・トラブルシューティング・どこに何を書くか
- [docs/status.md](docs/status.md) — 今どこまでできているか
- [docs/publish.md](docs/publish.md) — GitHub にプッシュする前の検査（客先の情報を公開しない）
- [docs/design.md](docs/design.md) — 作業画面のデザインルール

## 開発

```bash
npm run typecheck      # tsc（app / bridge）
npx vitest run         # 試験（app / bridge / デモのデータの生成）
npm run test:setup     # 導入スクリプトの試験（一時フォルダだけに書き、本物の claude コマンドは呼ばない）
npm run build          # アプリ既定の Skill の生成と画面のビルド（dist/app）
npm run dev:app        # 画面の開発サーバ（http://localhost:5173/app?samples=1 で架空のサンプルを表示。中継は開発用のブリッジ 8790 へ）
npm run dev:fake-maximo  # 開発用の仮想 Maximo（https://127.0.0.1:9797。API キーは test-api-key）
npm run dev:bridge     # 開発用のブリッジ（ポート 8790。仮想 Maximo 用の開発ライセンスを受け付ける）
node scripts/check-publish.mjs --worktree   # 送る前の検査（docs/publish.md）
```

依存パッケージをインストールするときは、IBM のテレメトリ（`@carbon/react` などのインストール時に動く `@ibm/telemetry-js`）を止める（PowerShell なら `$env:IBM_TELEMETRY_DISABLED='true'; npm install`）。導入スクリプト（`scripts/setup-local.mjs`）は自分で止める。画面のデザインルールは [docs/design.md](docs/design.md)。ライセンスの検査の開発とテストは [dev/README.md](dev/README.md)。

**Maximo への反映は、開発環境の Maximo とダミーデータでだけ試すこと。** 書き込みを自動で元に戻す仕組みは無い。

## ライセンス

[Business Source License 1.1](LICENSE)（BSL）。ソースは読めるが、オープンソースではない。正式な条件は英語の [LICENSE](LICENSE) で、ここはその要約。

- **無償で使える**: 本番の Maximo への「Maximo に反映」（データを作る・変える・消す）以外のすべて。テスト環境への反映も、本番のデータの読み込み・集計・Skill づくり・作業画面での編集と差分の確認も無償。ソースの閲覧・改変・再配布もできる（改変したものにも同じ条件が適用される）。
- **商用ライセンスが必要**: MX Stage で本番の Maximo に反映すること。本番の Maximo 1 環境につき年 4,800 ドル。キーにはその環境の接続先（別名を 3 つまで）が書いてあり、接続先が合えば何人・何台の PC でも使える。[ライセンスと購入](https://mxstage.tsunagi.app/ja/license)。
- **本番環境**: 組織が日々の業務の記録に使っている Maximo と、それに置き換わる準備中の環境（本番の切り替え前の移行先など）。**テスト環境**: それ以外のすべて（開発・検証・研修・デモ・移行のリハーサル）。本番のデータのコピーを入れていてもテスト環境。
- **各バージョンは、公開から 4 年たつと Apache License 2.0 になる。** そのバージョンは、それ以後は Apache 2.0 の条件で本番への書き込みにも使える。
- npm でインストールするパッケージとフォント（IBM Carbon Design System・IBM Plex など）は、それぞれのライセンスに従う（[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。

IBM と Maximo は International Business Machines Corporation の商標。MX Stage は独立した製品で、IBM と提携しておらず、IBM の承認も受けていない。
