// 橋渡しの入口。1 つのプロセスで次の 4 つを兼ねる。
//   1. 画面（dist/app）を http://127.0.0.1:<ポート> で配る
//   2. Claude と stdio の MCP サーバとして話す
//   3. ブラウザのタブと同一オリジンの WebSocket でつながり、ツール呼び出しを中継する
//   4. Maximo を直接呼ぶ（ブラウザの CORS 制約を回避する）
//
// 橋渡しは PC に 1 つにする（Claude Code・Claude Desktop・自動起動がそれぞれ起動しても Hub を分けない）。
//   - ポートを取れたら primary として 1〜4 を受け持つ。
//   - ポートを既に MX Stage の橋渡しが使っていたら client になり、2 のツール呼び出しをその橋渡しへ渡す。
//   - ポートを別のアプリが使っていたら、ずらさずに終了コード 1 で終わる。
//   役割決めと引き継ぎは src/bridge/coordinator.ts。
//
// stdio は MCP のものなので、標準出力には MCP のメッセージ以外を書かない。ログは stderr と
// <状態フォルダ>/bridge.log（既定 ~/.config/mxstage）に書く。Claude が終了しても後から原因を追えるようにするため。
// API キー・作業データは console にもファイルにも書かない。

import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { BUNDLE } from "./bundle.ts";
import { BRIDGE_KEY_FILE_ENV, BridgeKeyStore, LEGACY_BRIDGE_KEY_FILE_ENV, defaultBridgeKeyPath } from "./bridgeKey.ts";
import { BridgeCoordinator, CLIENT_WATCH_INTERVAL_MS } from "./coordinator.ts";
import { CodeFingerprint, checkUpdates, isDefaultAppDir } from "./freshness.ts";
import { migrateLegacyFiles } from "./legacy.ts";
import { LicenseStore, licenseTestKeysAllowed, readDevLicenses } from "@mxstage/eam-connectors/node";
import { ConnectionStore } from "@mxstage/eam-connectors/node";
import { DictionaryStore } from "./dictionaries.ts";
import { DemoManager } from "./demo.ts";
import { UpdateManager, revealInFolder } from "./updates.ts";
import { LAUNCHER_ENV, SelfUpdater } from "./selfUpdate.ts";
import { createBridgeLogger } from "./logFile.ts";
import { buildBridgeMcpServer } from "./mcp.ts";
import { userSkillsDirOf } from "./skills.ts";
import { SkillShelf } from "./sharedSkills.ts";
import { HELP_TEXT, parseArgs } from "./options.ts";
import { WorkScreenOpener, launchWorkScreen } from "./workScreen.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** 画面用のブリッジが、次の起動で起こすバージョンが変わったかを見る間隔 */
const FOLLOW_INTERVAL_MS = 60_000;
/** 起動してすぐは見ない（起動し直しが続かないように） */
const FOLLOW_MIN_UPTIME_S = 120;
/** src/bridge から見たリポジトリの根。同梱（.mcpb）では server/ の 1 つ上（隣に app/ がある） */
const ROOT = BUNDLE ? resolve(HERE, "..") : resolve(HERE, "..", "..");

export function bridgeVersion(): string {
  if (BUNDLE) return BUNDLE.version;
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** 作業画面を開く（Chrome か Edge のアプリウィンドウ、無ければ既定のブラウザ。標準入出力は渡さない。開けなくてもブリッジは動く） */
export function openInBrowser(url: string): void {
  void launchWorkScreen(url);
}

/** 起動の入口では鍵ファイルの場所がまだ決まっていないので、stderr だけに書く */
function log(line: string): void {
  process.stderr.write(`${line}\n`);
}

export async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.kind === "help") {
    process.stdout.write(`${HELP_TEXT}\n`);
    return 0;
  }
  if (parsed.kind === "version") {
    process.stdout.write(`${bridgeVersion()}\n`);
    return 0;
  }
  if (parsed.kind === "error") {
    log(parsed.message);
    log("Run with --help for usage.");
    return 2;
  }

  const opts = parsed.options;
  // ここから先は、後から原因を追えるようにファイルにも残す（API キー・作業データは書かない）
  const keyPath = defaultBridgeKeyPath();
  const record = createBridgeLogger({ stateDir: dirname(keyPath) });
  const onFatal = (kind: string) => (e: unknown) => {
    record(`${kind}: ${e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e)}`);
    process.exit(1);
  };
  process.on("uncaughtException", onFatal("予期しない例外で終了しました"));
  process.on("unhandledRejection", onFatal("処理されなかった拒否で終了しました"));
  const root = opts.appDir ? resolve(opts.appDir) : BUNDLE ? join(ROOT, "app") : join(ROOT, "dist", "app");
  // 画面が未ビルドだと、open_grid で案内した URL が 404 の JSON になり原因が分からない。起動時に 1 行知らせる
  if (!existsSync(join(root, "index.html"))) {
    record(`Warning: the work screen was not found (${root}).${BUNDLE ? " Reinstall MX Stage." : " Run npm run build first."}`);
  }
  const version = bridgeVersion();
  // 利用者の Skill は橋渡しの状態フォルダ（~/.config/mxstage）の下。リポジトリの外なので更新でも消えない
  const userSkillsDir = userSkillsDirOf(dirname(keyPath));
  // 改名前（~/.config/mxstudio）にだけある利用者の Skill と語の一覧を 1 回だけ写す。状態フォルダを差し替えているとき（試験など）は触らない
  const keyPathOverridden = [BRIDGE_KEY_FILE_ENV, LEGACY_BRIDGE_KEY_FILE_ENV].some((name) => (process.env[name] ?? "").trim() !== "");
  migrateLegacyFiles({ stateDir: dirname(keyPath), enabled: !keyPathOverridden, log: record });
  // 起動したときのコードを覚えておき、あとでリポジトリが更新されたら知らせる（src/bridge/freshness.ts）。
  // 同梱では、更新はクライアントが拡張ごと入れ替えるので、リポジトリを前提にした知らせは出さない
  const code = BUNDLE ? null : new CodeFingerprint(ROOT);
  // 新しい版の確認と入れ替え（既定はオフ。src/bridge/updates.ts）。橋渡しの状態は下で作る coordinator から読む
  let coordinatorRef: BridgeCoordinator | null = null;
  // MX Stage 自身の更新（ツール mxstage_update。src/bridge/selfUpdate.ts）。新しい版は版ごとのフォルダに用意し、
  // 起動の台本（~/.config/mxstage/launch.mjs）が次の起動で切り替える。拡張機能・npx・開発用の clone には案内だけを返す
  let updaterRef: UpdateManager | null = null;
  const selfUpdate = new SelfUpdater({
    stateDir: dirname(keyPath),
    root: ROOT,
    version,
    bundle: BUNDLE !== null,
    launched: (process.env[LAUNCHER_ENV] ?? "").trim() !== "",
    autoEnabled: () => updaterRef?.status().autoUpdate ?? false,
    log: record,
  });
  const updater = new UpdateManager({
    dir: dirname(keyPath),
    current: version,
    kind: BUNDLE ? "bundle" : "git",
    ...(BUNDLE ? {} : { repoRoot: ROOT }),
    isBusy: () => coordinatorRef?.isBusy() ?? true,
    isPrimary: () => coordinatorRef?.role === "primary",
    // 自動起動・導入で起動した橋渡し（MCP を話さない）だけ、自分で起動し直せる
    restart: opts.mcp ? null : () => void restartSelf(),
    log: record,
    reveal: revealInFolder,
    managed: BUNDLE ? null : selfUpdate,
  });
  updaterRef = updater;
  // 保存した Maximo の接続先（API キーは OS の保護付きで暗号化する。src/bridge/connections.ts）
  const connections = new ConnectionStore({ dir: dirname(keyPath) });
  // 客先の辞書と共有フォルダ（共有フォルダを選んでいない接続先は、ドキュメント\MX Stage\<接続先の名前> に置く）
  const dictionaries = new DictionaryStore({
    stateDir: dirname(keyPath),
    labelOf: (scopeKey) => {
      try {
        return connections.list().connections.find((c) => c.id === scopeKey)?.name ?? null;
      } catch {
        return null;
      }
    },
  });
  // 接続先の Skill・この PC だけの Skill・AI の案
  const skillShelf = new SkillShelf({ store: dictionaries, userSkillsDir });
  const coordinator = new BridgeCoordinator({
    port: opts.port,
    root,
    allowedHosts: opts.allowHosts,
    insecure: opts.insecure,
    // 鍵ファイルの場所は環境変数 MXSTAGE_BRIDGE_KEY_FILE で差し替えられる（値はログに出さない）
    keyStore: new BridgeKeyStore(keyPath),
    version,
    userSkillsDir,
    codeStale: () => code?.changed() ?? false,
    // ライセンスキーも状態フォルダに置く。決済の試験用の鍵は MXSTAGE_LICENSE_TEST=1 のときだけ受け付ける
    // --dev-license（開発・試験用）では、試験用の鍵のキーも受け付け、リポジトリの開発用のキーを読む
    license: new LicenseStore({
      dir: dirname(keyPath),
      allowTestKeys: opts.devLicense || licenseTestKeysAllowed(),
      bundled: opts.devLicense && !BUNDLE ? readDevLicenses(ROOT, record) : [],
    }),
    connections,
    dictionaries,
    skillShelf,
    updates: updater,
    // Maximo が無くても試せるデモ。データは利用者が設定の「デモ」で選んだときだけ落とし、状態フォルダの demo に置く
    demo: opts.demo ? new DemoManager({ dir: join(dirname(keyPath), "demo"), log: record }) : null,
    // MCP を話さないプロセスは client として残らないので、見張りは MCP を話すときだけ
    watchIntervalMs: opts.mcp ? CLIENT_WATCH_INTERVAL_MS : 0,
    log: record,
  });

  const started = await coordinator.start();
  switch (started.kind) {
    case "error":
      record(started.message);
      return 1;
    case "conflict":
      // 黙ってポートをずらさない（ずれると作業タブの URL と Hub が分かれる）
      record(started.message);
      return 1;
    case "primary":
      // 実際に使ったポートを 1 行だけ出す（stdout は MCP のもの）
      record(`mxstage bridge ${version} listening on ${started.bridge.origin} (app: ${started.bridge.origin}/app)`);
      break;
    case "client":
      if (!opts.mcp) {
        // 画面の配信だけを頼まれたが、既に同じポートで橋渡しが配っている。やることは無い
        record(`mxstage bridge ${version}: ポート ${coordinator.port} では既に MX Stage のブリッジ（${started.health.version.slice(0, 40)}）が動いています。そちらを使います。`);
        await coordinator.close();
        return 0;
      }
      record(`mxstage bridge ${version} relaying to ${coordinator.origin} (primary ${started.health.version.slice(0, 40)}; app: ${coordinator.origin}/app)`);
      record("既に動いている MX Stage のブリッジにツール呼び出しを渡します（この PC の Hub は 1 つです）。");
      break;
  }
  if (opts.insecure) record("警告: --insecure が指定されています。Maximo の証明書を検証しません（このプロセスが primary のときだけ有効です）。");

  const checkBuild = isDefaultAppDir(ROOT, root);
  const updates =
    code === null
      ? undefined
      : () =>
          checkUpdates({
            repoRoot: ROOT,
            stateDir: dirname(keyPath),
            userSkillsDir,
            self: code,
            checkBuild,
            isPrimary: () => coordinator.role === "primary",
            primaryStale: () => coordinator.primaryStale(),
          });
  // ツールが作業画面を要るのにタブが無いとき、既定のブラウザで開く（--no-open では開かない。src/bridge/workScreen.ts）
  const workScreen = new WorkScreenOpener({ enabled: opts.openWhenNeeded, url: `${coordinator.origin}/app`, launch: (url) => launchWorkScreen(url) });
  const stdio = opts.mcp
    ? serveStdio(
        () => buildBridgeMcpServer({ origin: coordinator.origin, hub: coordinator.hub, tickets: coordinator.tickets, version, userSkillsDir, skillShelf, checkUpdates: updates, workScreen, selfUpdate }),
        {
          onerror: () => record("MCP の接続でエラーが発生しました。"),
        },
      )
    : null;

  if (opts.open) openInBrowser(`${coordinator.origin}/app`);
  coordinatorRef = coordinator;
  updater.start();

  let restarting = false;
  // 画面用の橋渡し（MCP を話さない。ログイン時の自動起動・導入が起動したもの）は、次の起動で起こす版が変わったら
  // （Claude を開き直して台本が用意済みの版に切り替えたら）、作業中でないときに自分で起動し直して同じ版にそろえる。
  // MCP を話す橋渡しは Claude と一緒に終わり、開き直したときに台本が新しい版で起こす
  const follow =
    !opts.mcp && !BUNDLE
      ? setInterval(() => {
          if (restarting || process.uptime() < FOLLOW_MIN_UPTIME_S) return;
          if (coordinator.role !== "primary" || coordinator.isBusy() || !selfUpdate.switchPending()) return;
          record("mxstage bridge: a new version starts on the next start; restarting the work screen bridge");
          void restartSelf();
        }, FOLLOW_INTERVAL_MS)
      : null;
  follow?.unref?.();

  /** 新しいバージョンに入れ替えたあと、同じ引数で起動し直す（ポートを空けてから新しいプロセスを起こす。台本があれば台本から起こす） */
  async function restartSelf(): Promise<void> {
    if (restarting) return;
    restarting = true;
    record("mxstage bridge restarting for an update");
    updater.stop();
    if (follow) clearInterval(follow);
    await coordinator.close().catch(() => undefined);
    try {
      const child = spawn(process.execPath, selfUpdate.relaunchArgs(process.execArgv, process.argv), { cwd: process.cwd(), env: process.env, detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
    } catch (e) {
      record(`起動し直せませんでした: ${e instanceof Error ? e.message : String(e)}`);
    }
    process.exit(0);
  }

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    record("mxstage bridge stopping");
    updater.stop();
    if (follow) clearInterval(follow);
    void stdio?.close().catch(() => undefined);
    void coordinator.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // MCP クライアントが stdin を閉じたら終わる
  if (opts.mcp) process.stdin.on("close", stop);

  return 0;
}

/**
 * このファイルが直接起動されたか（試験から import しても起動しない）。
 * Node は起動したファイルの実体パス（ジャンクション・シンボリックリンクを辿った先）で import.meta.url を作るが、
 * process.argv[1] は渡されたパスのまま。文字列で比べると、リンク経由で登録された MCP 設定では
 * 何もせず終了コード 0 で抜け、MCP クライアントには理由の分からない切断に見える。実体パス同士で比べる。
 */
export function isDirectInvocation(argv1: string | undefined, selfUrl: string): boolean {
  if (!argv1) return false;
  const self = fileURLToPath(selfUrl);
  try {
    // native は Windows で大文字小文字も実際の綴りにそろえる
    return realpathSync.native(argv1) === realpathSync.native(self);
  } catch {
    return resolve(argv1) === resolve(self);
  }
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  const code = await main(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
