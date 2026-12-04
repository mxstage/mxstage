# デモのデータを作って公開する

Maximo を持たない人が MX Stage を試すための、架空のデータ（ごみ焼却施設 3 か所、日本語・英語）と Excel のサンプルを、
Cloudflare Pages に静的なファイルとして置く手順です。サーバの計算も利用者の管理も無く、費用はかかりません（静的なファイルへの要求は無料で、回数の上限も無い）。
データの中身は `dev/README.md`。

- 置き場所: Cloudflare Pages のプロジェクト `mxstage-demo`（`https://mxstage-demo.pages.dev`）
- 中身: `v<版>/manifest.json`、`v<版>/<言語>/osdefs.json.gz`・`os/*.ndjson.gz`・`excel/*.xlsx`、`index.html`（Excel のダウンロード）、`_headers`、`robots.txt`
- 正解（Excel の場面の答え・データ品質の問題の一覧）は `dist/demo-data-truth/` に書き出し、**公開しません**

## 生成する

```bash
npm run demo:build
```

- 日英で約 10 秒。`dist/demo-data/` に書き出し、最後に `manifest.json` の SHA-256 を出します（製品に埋め込む値）。
- 英語の辞書に無い日本語があると止まります（`dev/datasets/plants/en.ts` に追加する）。
- 書き出したファイルを読み戻して、同じ件数の模擬の Maximo になることを確認します。

## 確認する（公開前）

```bash
npx vitest run --project dev
```

- Excel は作業画面の読み取り（`src/app/imports/xlsx.ts`）で読めることをテストで確認します。Excel そのもので開けるかは、Windows なら PowerShell から確認できます:

```powershell
$xl = New-Object -ComObject Excel.Application; $xl.DisplayAlerts = $false
Get-ChildItem dist\demo-data\v3 -Recurse -Filter *.xlsx | ForEach-Object { $wb = $xl.Workbooks.Open($_.FullName, 0, $true); "$($_.Name) $($wb.Worksheets.Count)"; $wb.Close($false) }
$xl.Quit()
```

## 公開する

公開は利用者の了解を得てから行います。

1. Cloudflare にログインする（初めの 1 回だけ。ブラウザが開く）

   ```bash
   npx wrangler login
   ```

2. Pages のプロジェクトを作る（初めの 1 回だけ）

   ```bash
   npx wrangler pages project create mxstage-demo --production-branch main
   ```

3. 置く

   ```bash
   npx wrangler pages deploy dist/demo-data --project-name mxstage-demo --branch main --commit-dirty=true
   ```

4. 確認する: `https://mxstage-demo.pages.dev/v<版>/manifest.json` をダウンロードし、`demo:build` が出した SHA-256 と同じか。古いバージョンの manifest も前と同じ SHA-256 のままか。Excel を 1 つダウンロードして開けるか。

## バージョンを上げるとき

- データの中身を変えたら `dev/datasets/plants/generate.ts` の `DATASET_VERSION` を上げる。新しいバージョンは `v<版>/` に置き、古いバージョンのフォルダも残す（古い製品がダウンロードできるように）。
  `wrangler pages deploy` は配置ごとに中身を丸ごと置き換えるので、古いバージョンを残すときは前のバージョンの `dist/demo-data/v<古い版>/` も一緒に置く。
- 製品に埋め込んだバージョンと SHA-256（`src/shared/demo.ts` の `DEMO_DATA_VERSION`・`DEMO_MANIFEST_SHA256`）を、新しい manifest のものに直してから製品を出す。
  直し忘れると `npm run demo:build` が注意を出し、`npx vitest run --project dev` が落ちる。
- まだどのバージョンの製品も使っていないバージョンは、同じ `v<版>/` に上書きしてよい（v2 は 2026-10-05 に作業日報へ差し替えて上書きした）。
- バージョンの記録:
  - v2（manifest `35beaae3…8e88`）: 0.2.7 の開発バージョンが使う。作業指示は終わりの 1〜30 日後にクローズ。
  - v3（manifest `331a9238…aea4`、2026-10-06）: クローズを年度末にまとめた（今年度に終わった作業指示は COMP のまま）。ステータスの変更（クローズした記録は直せない）に合わせた。
    同じ日に 2 回上書きした（配った製品は無い）: 英語の修理記録に日本語の作業日報と同じ「Maximo に無い修理」（26 件）を足し（`aab5f962…0ce6`）、
    英語の修理記録の日付を報告日から作業の日（ACTSTART）に直した。最初の v3 は `916bd1a3…8a74`。
  - `dist/demo-data/` に前のバージョンが無いときは、公開中のファイルを manifest に沿ってダウンロードし、SHA-256 を確認してから一緒に置く。
