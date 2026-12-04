# データモデル（案）

MX Stage が持つもの・読むもの・書くものの形を、画面とデザインシステムを決める前にそろえる。
画面の設計と実装は、この文書の OK の後に始める。ここにはコードを書かない。

- 土台：設計書「MX Stage の UX と課金の設計、そこから導く開発（D0〜D2）」（2026-11-25、12-02 訂正）、画面の案 4 枚（2026-11-27）、
  課金の決定（2026-11-29：売るものは 2 つ。12-02 訂正：License は本番環境に 1 つ）。
- 今の形：このリポジトリ（`src/app/store`・`src/app/catalog`・`src/shared/dictionary.ts`・`src/bridge`）、`@mxstage/eam-connectors`
  （`ColumnSchema`・`SheetMeta`・`BatchRecord`・`LicensePayload`・保存した接続先）、販売サイトの D1（`mxstage-site/migrations`）。

## 1. 決まり

1. **ものは 20、まとまりは 5 つ。** 場（どこにつなぐか）・目録（何があるか）・対応（どう移すか）・作業（何を変えたか）・販売（書いてよいか）。
2. **中間の形を作らない。** 移行元と移行先の目録を直につなぐ。そろえるのは「住所」の書き方と型の名前だけ（設計書 核 2）。
3. **数えられるものは持たない。** 根拠（型が合うか・長さに収まる割合・選択肢に入る割合）、覆いの数、件数、完了報告の種類は、持っている事実から毎回数える。
4. **足すだけ。** 変更・版・結果は追記し、消さない。取り消しも 1 つの変更として残す（今の辞書・Skill・バッチと同じ）。
5. **秘密と行のデータは置き場所を分ける。** API キーは鍵の保管（keyvault・橋渡しの暗号化）だけ、EAM の行は作業画面のシートだけ。共有フォルダと販売サイトには入れない。
6. **今の形を名前ごと残す。** 新しく足すのは「組」「対応表（記録の照合と対応の行）」「反映の回」「完了報告」の 4 つ。あとは今あるものの言い直しか、項目を少し足すだけ。

## 2. 全体の図

```mermaid
erDiagram
  PROJECT ||--o{ CONNECTION : "組に入る"
  PROJECT ||--o{ MEMBER : "共有する"
  PROJECT ||--o{ MAPPING : "持つ"
  PROJECT ||--o{ DICTIONARY : "持つ"
  PROJECT ||--o{ SKILL : "持つ"

  CONNECTION ||--o{ CATALOG : "読むたびに版"
  CATALOG ||--o{ ENTITY : "含む"
  ENTITY ||--o{ FIELD : "含む"
  FIELD |o--o| ENTITY : "参照の先"
  FIELD ||--o{ CHOICE : "選択肢"

  MAPPING }o--|| CONNECTION : "移行元"
  MAPPING }o--|| CONNECTION : "移行先"
  MAPPING ||--o{ MATCH_RULE : "記録の照合"
  MAPPING ||--o{ FIELD_MAP : "行"
  FIELD_MAP }o--o| DICTIONARY : "値を直す"
  DICTIONARY ||--o{ DICTIONARY_ENTRY : "項目"

  CONNECTION ||--o{ SHEET : "読む・書く先"
  SHEET ||--o{ CHANGE : "変更"
  SHEET ||--o{ RUN : "反映"
  RUN }o--o| MAPPING : "使った対応表"
  RUN ||--o{ RECORD_RESULT : "記録ごと"
  RUN ||--o| REPORT : "完了報告"

  LICENSE ||--o{ LICENSE_KEY : "更新のたび"
  CONNECTION }o--o| LICENSE_KEY : "本番に書く許可"
```

図の線は「持つ側 → 持たれる側」。`MEMBER` は表示名だけ、`CHOICE` は対応づけのときだけ取る。

## 3. 場：どこにつなぐか

### 組（Project）**新**

客先の 1 つの仕事。テストと本番、移行元と移行先の接続先をまとめ、辞書・Skill・対応表を共有する単位（設計書 核 3「利用者の Skill の範囲」、M4 の再生）。
今の `project.json`（接続先ごとのフォルダ）を、接続先の上の 1 段に上げる。

| 項目 | 型 | 中身 |
|---|---|---|
| `id` | `p_` + 16 桁 | |
| `name` | 文字 | 客先の名前（例 東部浄水場） |
| `folder` | 道 | 共有フォルダ（無ければ この PC の既定のフォルダ） |
| `createdAt` | 時刻 | |

### 接続先（Connection）

今の保存した接続先（eam-connectors の `ConnectionEntry`）に、`projectId`・`system`・`eamVersion` を足す。Excel のファイルも「接続先」の 1 つとして扱う（移行元になれるように）。

| 項目 | 型 | 中身 |
|---|---|---|
| `id` | `c_` + 16 桁 | 今のまま |
| `projectId` | 組 | **新** |
| `system` | `maximo` / `ifs` / `attune` / `excel` | **新**。今は全部 maximo |
| `name` | 文字 | 例 MAXADMIN@mas-dev |
| `baseUrl` | `https://host[:port]` | excel では空 |
| `environment` | `production` / `test` / 未申告 | 今のまま。未申告は本番として扱う |
| `eamVersion` | 文字 | **新**。EAM の版（Attune は版で振る舞いが変わる） |
| `createdAt`・`updatedAt`・`lastUsedAt` | 時刻 | 今のまま |

API キーはここに持たない（橋渡しの暗号化した保存と、作業画面の keyvault だけ）。

### メンバー（Member）

今のまま：`id`（`m_` + 16 桁）と `displayName`。組の共有フォルダで、自分のファイルにだけ追記する。

## 4. 目録：何があるか（核 1）

### 目録（Catalog）

1 つの接続先を、ある時刻に読んだ定義の版。今の `StoredApiList` と `StoredObjectStructure.loadedAt` を 1 つにまとめる。

| 項目 | 型 | 中身 |
|---|---|---|
| `connectionId` | 接続先 | |
| `readAt` | 時刻 | 版の印。シートと対応表の行はこれを指す（今の `structureLoadedAt`） |
| `eamVersion` | 文字 | 読んだときの EAM の版 |
| `problem` | 文字 | 読めなかった元（今の `definedError`）。無ければ空 |

### 対象（Entity）**新（今の構造の言い直し）**

読み書きの入れ物。Maximo はオブジェクト構造、IFS はサービスと実体の集合、Attune は画面の API。

| 項目 | 型 | 中身 |
|---|---|---|
| `name` | 文字 | `MXAPIASSET`、`<射影>/<実体の集合>`、`workorders` |
| `label` | 文字 | 顧客の言葉の名前 |
| `serviceKind` | 文字 | IFS だけ：premium / integration / standard / entity |
| `keyFields` | 項目の道の並び | 記録を指すキー（今の `keyColumns`） |
| `children` | 子の名前 → 子を指す項目 | 今の `childIdAttrs` |
| `custom` | 真偽 | 顧客が作った対象（Maximo の EXT_ の構造など） |

### 項目（Field）

今の `ColumnSchema` に 3 つ足す。名前は「住所」で書く。

| 項目 | 型 | 中身 |
|---|---|---|
| `path` | 住所 | 下の書き方。今の `name`（`CHILD.ATTR`）を含む |
| `label` | 文字 | 今の `title` |
| `type` | `string`・`number`・`integer`・`boolean`・`date`・`datetime`・`unknown` | 今のまま |
| `maxLength`・`required`・`readOnly` | | 今のまま |
| `hasChoices` | 真偽 | 今の `hasList` |
| `custom` | 真偽 | **新**。EXT_、Cf_、CUSTOMFIELD |
| `refEntity` | 対象の名前 | **新**。参照の先（場所の項目 → 場所の対象） |
| `condition` | 文字 | **新**。分類・クラスで決まる項目の条件（Attune の CLASSID、Maximo の仕様） |

**住所の書き方**：`<対象>/<子への道>/<項目の道>[条件]`。例：

- `MXAPIASSET/ASSETSPEC[ASSETATTRID=FLOW]/NUMVALUE`
- `workorders/ORGANIZATIONID.ORGANIZATIONCODE`
- `<設備の API>/USERDEFINEDAREA.CUSTOMFIELD[PROPERTYCODE=PERMITDT]`

### 選択肢（Choice）

項目が取れる値。`value`（送る値：ドメインの値・IFS の列挙の識別子・Attune のコード）と `label`（画面の表示）。
目録には入口（`hasChoices`）だけを持ち、値は対応づけと入力のときに取る（今の getlist と同じ）。

## 5. 対応：どう移すか（核 2）

### 対応表（Mapping）**新**

「必ず出す 1 枚のシート」。移行元と移行先の目録を直につなぐ。Excel のマージでも同じ形（移行元が excel の接続先）。

| 項目 | 型 | 中身 |
|---|---|---|
| `id` | `t_` + 16 桁 | |
| `projectId` | 組 | |
| `name` | 文字 | 例 Maximo の資産 → IFS の設備 |
| `sourceConnectionId`・`targetConnectionId` | 接続先 | テストと本番で同じ表を当てるときは、同じ組の別の接続先に差し替える（M4 の再生） |

保存は辞書と同じ仕組み（メンバーごとの追記だけの変更、人が「保存」を押して決める）。

### 記録の照合（MatchRule）

対応表の頭。移行先の対象ごとに 1 つ。今の突き合わせ（`match_sheets`）の条件を、残せる形にしたもの。

| 項目 | 型 | 中身 |
|---|---|---|
| `sourceEntity`・`targetEntity` | 対象の名前 | |
| `keys` | 住所の組の並び | 例 機器番号 ↔ `ASSETNUM`＋`SITEID` |
| `compare` | 比べ方 | そのまま・空白とハイフンを除く・辞書（名前） |
| `onlySource` | `create` / `skip` | 移行元だけの行 |
| `onlyTarget` | `retire` / `keep` | 移行先だけの記録 |

### 対応の行（FieldMap）

1 行 =「移行元の住所 → 移行先の住所、直し方」。

| 項目 | 型 | 中身 |
|---|---|---|
| `id` | `f_` + 16 桁 | |
| `source` | 住所 | 移行元の項目（定数で埋めるときは空） |
| `condition` | 文字 | 分類・クラス。空ならすべて |
| `target` | 住所 | 移行先の項目（受け皿なし・捨てるときは空） |
| `transform` | `asIs` / `dictionary` / `rule` / `constant` / `split` / `join` | 直し方 |
| `transformRef` | 文字 | 辞書の名前・規則の名前・定数の値 |
| `status` | `proposed`（案）/ `confirmed`（確定）/ `noTarget`（受け皿なし）/ `discard`（捨てる） | 画面の色：案は黄、受け皿なしは橙、ほかは色なし |
| `note` | 文字 | AI の理由。押したときだけ出す |
| `catalogReadAt` | 時刻 | どの版の目録で確かめたか。目録が変われば `proposed` に戻す |
| `rev`・`updatedAt`・`updatedBy` | | 辞書の項目と同じ |

根拠と覆いの数（「案 N」「受け皿なし N」）は持たない。作業画面が目録と行から数える。
本番への反映は、使う対応表に `proposed` が 1 行でも残る間は押せない。

### 辞書（Dictionary）・辞書の項目（DictionaryEntry）

今のまま（`src/shared/dictionary.ts`）。種類は `alias`（呼び名）・`code`（言葉 → コード）・`value`（値の置き換え）。
足すのは 1 つ：`value` と `code` の `to` は、移行先の目録の選択肢にある値だけを許す（確かめるのは作業画面）。

### Skill

今のまま（SKILL.md の版を足すだけ）。置き場所の鍵を接続先から組に変える。本文には使う対応表と辞書の **名前と版** を書き、対応の行は書かない。

## 6. 作業：何を変えたか

### シート（Sheet）

今のまま（`SheetMeta`：名前・出どころ・列・キー列・子・つながり）。出どころは EAM の読み込みか Excel の取り込み。
足すのは、どの対応表から作ったか（`mappingId`）だけ。移行先の形のシートの各セルは、対応の行（`f_`）を指せる。

### 変更（Change）

今のバッチ（`BatchRecord`）。`author`（`user` / `llm`）・`reason`・`ops`（セルを変える・行を足す・行を消す）・`undone`。
セルの色（AI の変更・利用者の変更・追加・削除）はここから引く。

### 反映の回（Run）**新（今の `LastRun` を残す形に）**

反映パネルで 1 回押した書き込み。テストへのリハーサルも本番も同じ形。

| 項目 | 型 | 中身 |
|---|---|---|
| `id` | `w_` + 16 桁 | |
| `sheet` | シート | |
| `connectionId` | 接続先 | 書いた先。`environment` は接続先から引く |
| `mappingId` | 対応表 | 使ったとき |
| `licenseId` | ライセンス | 本番のときだけ。キーそのものは持たない |
| `startedAt`・`endedAt` | 時刻 | |
| `state` | `running` / `done` / `stopped` / `failed` | |

前の回との差（「誤りが 205 減った」）は、同じ組・同じ対応表の回を並べて数える。

### 記録ごとの結果（RecordResult）

| 項目 | 型 | 中身 |
|---|---|---|
| `runId` | 反映の回 | |
| `rowKey` | 文字 | シートの行（元のファイルの行まで引ける） |
| `targetRef` | 文字 | 書いた記録（Maximo の href、IFS のキー、Attune の「コード#組織」） |
| `result` | `written` / `conflict` / `error` / `skipped` | 今の書き込みログ |
| `message` | 文字 | 誤りの理由 |
| `verified` | `match` / `differ` / 未 | 書いた後の読み直し |

### 完了報告（Report）**新**

| 項目 | 型 | 中身 |
|---|---|---|
| `runId` | 反映の回（1 回か、続けて書いた複数） | |
| `createdAt` | 時刻 | |
| `signers` | 3 つの欄 | 名前と日付。空で刷り、紙で埋めてもよい |
| `licenseFingerprint` | 文字 | 本番のとき。ライセンスの名義とキーの指紋 |

種類は持たずに引く：テストへの回はリハーサル版、本番で `migration` のキーなら認証つきの版、本番で `license` のキーなら変更報告。
明細（12 章）は Excel で、行は記録ごとの結果から作る。

## 7. 販売：書いてよいか

### ライセンス（License）・キー（LicenseKey）

販売サイトの D1 の `licenses`・`license_keys` と、キーの中身（`LicensePayload`）。足すのは種類だけ。

| 項目 | 型 | 中身 |
|---|---|---|
| `lic` | 文字 | 更新しても変わらない ID |
| `kind` | `license` / `migration` | **新**。種類が無い今のキーは `license` と読む |
| `org`・`email` | 文字 | email は製品の画面にも AI にも出さない |
| `hosts` | `https://host[:port]` を 3 つまで | 1 ライセンス = 1 本番環境（12-02 訂正。今のまま） |
| `status` | `active`・`canceled`・`past_due`・`refunded`・`revoked` | 今のまま |
| キーの `iat`・`exp` | 時刻 | 期限は払い済みの期間の終わり + 30 日 |

製品は公開鍵で手元で確かめるだけで、サイトに問い合わせない。本番に書ける条件は「本番と申告した接続先」の URL がキーの `hosts` に入っていて、期限内であること。

## 8. どこに置くか

| 置き場所 | 置くもの | 共有 |
|---|---|---|
| 作業画面（ブラウザの IndexedDB） | 目録・対象・項目 | この PC |
| 作業画面（タブのメモリ） | シート・変更・反映の回・記録ごとの結果 | この PC。「作業終了」で捨てる |
| 組のフォルダ（共有フォルダ可） | 組・接続先の名前と URL と環境・メンバー・辞書・Skill・対応表・完了報告の Excel | メンバー |
| 橋渡しの状態フォルダ | 保存した接続先（API キーは暗号化）・ライセンスキー | この PC |
| 販売サイトの D1 | ライセンス・キー・決済の通知・メールの記録・購入の来た道 | 運営者 |

反映の回と記録ごとの結果は、今はタブを閉じると消える。再生（M4）と完了報告のために、組のフォルダに残すかは下の 3 で決める。

## 9. 画面とのつながり

| 画面（案の 4 枚） | 読む対象 | 書く対象 |
|---|---|---|
| 作業画面（上のバー・シート） | 組・接続先・シート・変更・対応表 | 変更 |
| 目録 | 目録・対象・項目 | 無い（読むだけ） |
| 反映のパネル | 変更・対応の行の状態・ライセンス | 反映の回・記録ごとの結果 |
| 完了報告 | 反映の回・記録ごとの結果・ライセンス | 完了報告 |

## 10. 決めてほしいこと

1. **ライセンスのキーは URL（`hosts`）を持つままにするか。** 11-29 の決定は「キーは URL を持たない」、12-02 の訂正は「本番環境に 1 つ」。
   推し：持つまま（今の実装と D1 と同じで、作り直しが要らない）。持たないなら、何を「1 つの本番環境」とみなすかを別に決める必要がある。
2. **eam-connectors の中間の形（`src/eam/types.ts` の資産の木・保全計画）をどう扱うか。** 設計書は「共通の中間の形は作らない」。
   推し：MOYAI の連携の読みにだけ使い、MX Stage の対応表には使わない。この文書の図にも入れていない。
3. **反映の回と記録ごとの結果を組のフォルダに残すか。** 推し：残す（行の値は入れず、キー・結果・時刻だけ）。M4 の再生、前の回との差、完了報告に要る。今はタブを閉じると消える。

ここが OK になったら、デザインシステム → 画面の細かい設計 → 実装の順に進める。
