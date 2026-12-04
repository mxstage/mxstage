// 画面が使うサービスの型（main.tsx で作って Root に渡す）。

import type { ObjectStructureCatalog } from "../catalog/catalog";
import type { AutoConnector } from "../connections/auto";
import type { SavedConnectionsClient } from "../connections/client";
import type { KeyVault } from "../keyvault/client";
import type { LicenseClient } from "@mxstage/eam-connectors/license";
import type { ImportStore } from "../imports";
import type { ToastStore } from "../ui/toast";
import type { Workspace } from "../store";
import type { Runtime } from "./runtime";

export interface AppServices {
  vault: KeyVault;
  toasts: ToastStore;
  /** 読み込んだオブジェクト構造（設定。/structures と LLM のツールが共有する） */
  catalog: ObjectStructureCatalog;
  /** ライセンスキーと接続先ごとの環境（本番／テスト）。設定・上部バー・反映の関門が共有する */
  license: LicenseClient;
  /** ブリッジに保存した Maximo の接続先（API キーはブリッジが持つ） */
  connections: SavedConnectionsClient;
  /** 保存した接続先への自動の接続（開いたとき・つながらなかったとき） */
  autoConnect: AutoConnector;
  /** 作業画面に届いたファイル（ドロップ・Claude が送ったもの・設定の「デモ」のサンプル）。省くとデモのサンプルを作業画面に入れられない */
  imports?: ImportStore;
  /**
   * 作業画面を開いたときと、作業終了の後に呼ぶ。
   * workspace: 別のウィンドウから移してきた作業。onReleased: このウィンドウの作業が別のウィンドウへ移り終わった
   */
  createRuntime(extras?: { workspace?: Workspace; onReleased?: () => void }): Runtime;
}
