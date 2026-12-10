# fluent-bit-schema

[Fluent Bit](https://fluentbit.io/) の YAML 形式設定ファイル用 JSON Schema です。
エディタで設定を書くときに、プロパティ名の補完・説明の表示・誤りの検出ができます。

- 対象: **Fluent Bit 5.2.1**（`data/fluent-bit.version`）の Linux 版と Windows 版
- 対象ファイル: メイン設定（`fluent-bit.yaml`）、パーサー定義ファイル、upstream 定義ファイル
- スキーマ: [`fluent-bit.schema.json`](fluent-bit.schema.json)（JSON Schema draft-07）

## 特徴

- **Fluent Bit 本体から生成**: Linux 版と Windows 版の `fluent-bit -J` が出力する全プラグインのプロパティ定義（両 OS 合わせて input 50 / filter 23 / output 48 / processor 10 / custom 1）から生成しています。手書きではないため、プロパティ名と型が実機と一致します。
- **OS ごとの違いを表示**: 片方の OS にしかないプラグインやプロパティは、説明の先頭に「（Windows のみ）」「（Linux のみ）」と表示します（例: `winevtlog` は Windows のみ、`systemd` は Linux のみ、`tail` の `inotify_watcher` は Linux のみ）。
- **プラグインごとの検証**: `name: tail` のように書くと、そのプラグインで使えるプロパティだけを補完し、存在しないプロパティ（打ち間違いなど）はエラーになります。
- **複数値の扱い**: YAML のリストで複数の値を書けるプロパティ（`grep` の `regex`、`http` の `header` など）は、実機に問い合わせて判定しています。それ以外のプロパティにリストを書くと、Fluent Bit が `is set 2 times` エラーで起動しないので、スキーマでもエラーにします。
- **Fluent Bit の値の書き方に対応**:
  - 真偽値は `on` / `off` / `yes` / `no` も書けます。
  - サイズ（`5M`, `64MiB`）や時間（`10s`, `5m`）は単位付きで書けます。
  - どのプロパティにも環境変数参照 `${VAR}` / `${VAR:-default}` を書けます。
- **日本語の説明**: 主要なプロパティには日本語の説明を付けています。それ以外は Fluent Bit 本体の英語の説明を表示します。

## 使い方

### VS Code

[YAML 拡張機能（Red Hat）](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml) を入れ、次のどちらかでスキーマを関連付けます。

ファイルの先頭にコメントを書く方法:

```yaml
# yaml-language-server: $schema=./fluent-bit.schema.json
service:
  flush: 1
```

`settings.json` でファイル名のパターンに関連付ける方法:

```json
{
  "yaml.schemas": {
    "./fluent-bit.schema.json": ["fluent-bit*.yaml", "**/fluent-bit/**/*.yaml"]
  }
}
```

リポジトリを取得せずに、公開 URL を直接指定することもできます。

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/Max0n-1027/fluent-bit-schema/main/fluent-bit.schema.json
```

```json
{
  "yaml.schemas": {
    "https://raw.githubusercontent.com/Max0n-1027/fluent-bit-schema/main/fluent-bit.schema.json": ["fluent-bit*.yaml"]
  }
}
```

### JetBrains IDE

Settings → Languages & Frameworks → Schemas and DTDs → JSON Schema Mappings で `fluent-bit.schema.json` を追加し、対象ファイルを指定します。

## スキーマが Fluent Bit 本体より厳しい箇所

次の書き方は Fluent Bit 本体ではエラーになりません（黙って無視されるか、警告だけです）。それでも多くは書き間違いなので、スキーマではエラーにしています。どの場合も `examples/invalid/` にサンプルがあり、テストで実機の挙動を確認しています。

| 書き方 | Fluent Bit の挙動 | サンプル |
| --- | --- | --- |
| `service` の未知のキー | 黙って無視 | `unknown-service-key.yaml` |
| パーサー定義の未知のキー | 黙って無視 | `parser-unknown-key.yaml` |
| 未知のトップレベルセクション | 警告を出して無視 | `unknown-section.yaml` |
| `match` のない output | 起動するが何も流れない | `output-missing-match.yaml` |
| `env` で `value` と `uri` を両方指定 | 起動する（ドキュメント上は排他） | `env-both-value-uri.yaml` |

逆に、Fluent Bit が値を検査しないプロパティ（`service.dns.mode`, `service.storage.type`, `grep` の `logical_op` など）は、値の候補を補完に出すだけで、候補以外の値もエラーにしません。

## 制限事項

- **キーは小文字で書いてください。** Fluent Bit はキーの大文字小文字を区別しません（`Path:` も可）。スキーマでは、大文字を含むキーは検証せずに通します。`name` を小文字で書いた場合だけ、プラグインごとの検証が効きます。
- **OS の区別はしません。** スキーマは Linux 版と Windows 版の両方で使えるプラグイン・プロパティを合わせたものです。たとえば Linux で `winevtlog` を書いてもスキーマ上はエラーにならず（説明に「Windows のみ」と出るだけ）、Fluent Bit の起動時にエラーになります。macOS 版のデータは含んでいません。
- **外部プラグインと一部の組み込みプラグイン**: 名前が一覧にないプラグイン（外部プラグインなど）は、任意のプロパティを受け付けます。`fluentbit_logs` / `lib` / `pgsql` / `throttle_size` は Fluent Bit 自身が未知のプロパティを検査しないため、スキーマでも検査しません。
- **upstream 定義ファイル** のノードには、出力プラグインが参照する任意のキー（`shared_key` など）を書けるため、キー名は検査しません。
- **バージョン依存**: Fluent Bit 5.2.1 の定義から生成しています。他のバージョンでは、プロパティが増減している可能性があります（「新しい Fluent Bit に対応する」を参照）。

## 検証内容

`npm test` で次を確認しています。

| テスト | 内容 | Fluent Bit |
| --- | --- | --- |
| スキーマ単体 | draft-07 として妥当か、すべての `pattern` が正規表現として有効か、`examples/valid` が通り、`examples/invalid` が想定箇所でエラーになるか（YAML 1.1 / 1.2 の両方で解析） | 不要 |
| 既定値 | Fluent Bit が示す全プロパティ（全 OS 分）の既定値をスキーマが受け付けるか（型定義が厳しすぎないこと） | 不要 |
| サンプルの実機確認 | `examples/valid` が `fluent-bit --dry-run` を通るか、`examples/invalid` が先頭コメントに書いた挙動（dry-run でエラー / 起動時にエラー / 受け付ける）を示すか | 必要 |
| プロパティの整合性 | スキーマがプラグインごとに許可する全プロパティ（複数値はリストで）を、実機の `--dry-run` が受け付けるか | 必要 |
| 列挙値 | 値を制限している列挙（`stdout` の `format` など）の全候補が実機で有効で、候補以外の値はエラーになるか | 必要 |
| 必須項目 | 必須にしている項目を省くと、実機でプラグインの初期化に失敗するか | 必要 |

Fluent Bit 実機を使うテストは、環境変数 `FLUENT_BIT` に実行ファイルを指定したときだけ実行されます（未指定ならスキップ）。
実機テストは、テストを実行している OS の Fluent Bit にあるプラグイン・プロパティだけを対象にします（Linux では `winevtlog` や `tls.windows.*` を、Windows では `systemd` などを対象外にします）。
OS 専用のサンプルは、先頭の `# platform: linux` / `# platform: windows` で指定し、その OS でだけ実機確認します（スキーマでの検証はどの OS でも行います）。

CI（GitHub Actions）では、Linux（公式 apt リポジトリ）と Windows（公式 zip）の両方で同じ版の Fluent Bit を入れて、すべてのテストを実行します。

## 開発

```bash
npm ci
```

```bash
npm run generate        # data/ から fluent-bit.schema.json を生成
```

```bash
FLUENT_BIT=/opt/fluent-bit/bin/fluent-bit npm test
```

### ディレクトリ構成

```
fluent-bit.schema.json              生成物（手で編集しない）
data/
  fluent-bit.version                対象の Fluent Bit バージョン
  fluent-bit-<ver>-<os>.plugins.json  OS ごとの fluent-bit -J の出力（プロパティの存在と型の正）
  fluent-bit-<ver>-<os>.probe.json    OS ごとに --dry-run で調べた挙動（未知プロパティの検査有無、複数値の可否）
  overrides.ja.json                 手書きの日本語説明・補完候補・必須項目・厳密な列挙
scripts/
  probe-fluent-bit.mjs              Fluent Bit 本体から data/ を作る
  generate-schema.mjs               data/ からスキーマを生成する
test/                               node:test によるテスト
examples/valid, examples/invalid    テスト用のサンプル設定（実機テストは examples/ を作業ディレクトリにして実行）
examples/files                      サンプルから参照するファイル
```

`overrides.ja.json` の `enum` は補完候補です。`strictEnum: true` の項目だけ、候補以外の値を拒否します。`required` と `strictEnum` は実機テストで確認できたものだけを設定してください。

`service` やパーサーなど、`fluent-bit -J` に定義が出ないセクションのキー一覧は、Fluent Bit 5.2.1 のソースコードで確認して `generate-schema.mjs` に書いています。

### Fluent Bit 実機の用意

Ubuntu / Debian なら、公式 apt リポジトリから入れられます（[公式手順](https://docs.fluentbit.io/manual/installation/downloads/linux/ubuntu)）。システムに入れたくない場合は、`.deb` を展開して使うこともできます。

```bash
mkdir -p .cache/fluent-bit && dpkg -x fluent-bit_5.2.1_amd64.deb .cache/fluent-bit
```

```bash
FLUENT_BIT=$PWD/.cache/fluent-bit/opt/fluent-bit/bin/fluent-bit npm test
```

`libpq5` などの依存ライブラリが入っていない場合は、それも同じ場所に展開して `LD_LIBRARY_PATH` を通してください。

Windows では、公式の zip 版（`https://packages.fluentbit.io/windows/fluent-bit-5.2.1-win64.zip`）を展開すればインストールせずに使えます（コマンドプロンプトの例）。

```bat
set FLUENT_BIT=C:\path\to\fluent-bit-5.2.1-win64\bin\fluent-bit.exe
npm test
```

### 新しい Fluent Bit に対応する

1. 新しい版の Fluent Bit を **Linux と Windows の両方で** 用意し、それぞれの OS で `FLUENT_BIT=... npm run probe` を実行して `data/` を更新する（OS ごとのファイルができる。`data/fluent-bit.version` も更新される）。古い版のファイルは削除する。
2. `npm run generate` を実行し、警告が出たら `data/overrides.ja.json` を直す（存在しなくなったプロパティへの説明など）。
3. `service` やパーサーなどのキーが変わっていないか、ソースコード（`src/flb_config.c`、`src/flb_parser.c` など）で確認する。
4. 両方の OS で `FLUENT_BIT=... npm test` がすべて通ることを確認する。
5. CI の Fluent Bit は `data/fluent-bit.version` と同じ版を入れるので、ワークフローの修正は不要です。

## ライセンス

[MIT](LICENSE)

`data/fluent-bit-*.plugins.json` は Fluent Bit（Apache License 2.0）の `fluent-bit -J` の出力です。
