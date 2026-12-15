# SQLite スキーマ設計

> ccs v0.2.0 — 状態キャッシュDBのテーブル仕様

## 配置

- パス: `~/.cache/ccs/state.db`
- XDG Base Directory 準拠（`$XDG_CACHE_HOME` があればそちら優先）
- 削除しても設定（`~/.config/ccs/repos.yml`）は無事、次回起動で再構築

## 設計方針

- **Write-Once-per-Scan**: 走査1回につきトランザクション1つ、原子的に更新
- **Foreign Key**: 有効化（`PRAGMA foreign_keys = ON`）
- **WAL モード**: 並列読み書き向上（`PRAGMA journal_mode = WAL`）
- **マイグレーション**: `schema_version` テーブルで管理。後方互換壊す時は version++

## テーブル一覧

| テーブル | 役割 | 行数イメージ |
|---|---|---|
| `schema_version` | DBマイグレーション管理 | 1 |
| `repos` | リポジトリ定義のキャッシュ | 〜50 |
| `repo_stats` | 走査で得た状態バッジ用データ | 〜50（repos と1:1） |
| `sessions` | Claude Code セッション要約キャッシュ | 〜5,000 |
| `handoff_files` | handoff/ 配下のファイル一覧（プレビュー用） | 〜500 |
| `pending_items` | pendings/ 配下のファイル一覧（プレビュー用） | 〜500 |
| `meta` | キー/値ストア（v2以降） | 〜10 |

## DDL

### schema_version

```sql
CREATE TABLE schema_version (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
```

### repos

```sql
CREATE TABLE repos (
  name            TEXT PRIMARY KEY,           -- repos.yml の name
  path            TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  command         TEXT NOT NULL DEFAULT '',   -- 空なら defaults/CCS_CMD
  cwd             TEXT,                       -- NULL なら path と同じ
  tags_json       TEXT NOT NULL DEFAULT '[]', -- JSON array
  icon            TEXT NOT NULL DEFAULT '📁',
  disabled        INTEGER NOT NULL DEFAULT 0, -- 0/1
  scan_enabled    INTEGER NOT NULL DEFAULT 1,
  custom_json     TEXT NOT NULL DEFAULT '{}', -- repos.yml の custom: をそのまま JSON 保存
  config_hash     TEXT NOT NULL,              -- repos.yml の該当行のSHA256
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_repos_path ON repos(path);
CREATE INDEX idx_repos_disabled ON repos(disabled);

-- v3: repos.yml の launch / label（ADD COLUMN なので列は表の末尾に付く）
ALTER TABLE repos ADD COLUMN launch INTEGER NOT NULL DEFAULT 1; -- v6 で落とした
ALTER TABLE repos ADD COLUMN label  TEXT    NOT NULL DEFAULT ''; -- 表示名（空なら name）

-- v6: グループの仕組みを外したので launch と lead を落とす
ALTER TABLE repos DROP COLUMN launch;
ALTER TABLE repos DROP COLUMN lead;
DELETE FROM meta WHERE key = 'logical_groups';

-- v7: repos.yml の pin（0 = 普通の行・それ以外は repos.yml の中の順番）
ALTER TABLE repos ADD COLUMN pin INTEGER NOT NULL DEFAULT 0;
```

v3 の列の互換: 古い版（0.2.3 以前）は repos の INSERT/SELECT で列名を明示しているので、v3 のキャッシュでも動く（新しい列は INSERT で既定値になり、SELECT では読まれない）。逆に readonly・マイグレーションなしで開く ccs-list / ccs-preview が v2 のキャッシュに当たった時は、`reposAddedColumns()` が `'' AS label, 0 AS pin` で既定値を補う（`getMeta` と同じ「落ちずに既定値へ」の扱い）。

v6 は列を落とす向きなので、この互換はここで切れる: v6 のキャッシュを前の版の ccs（0.6.0 まで）で使うと、一覧は出る（その ccs の `reposV3Columns()` が無い列を既定値で補う）が、走査が `table repos has no column named launch` で止まり（終了 1）、キャッシュを更新できない。その `doctor` は `cache_schema_newer` の warn。`rm ~/.cache/ccs/state.db` でその ccs が作り直せる（CHANGELOG に書いてある）。0.6.0 の実機で確かめた。

### repo_stats

```sql
CREATE TABLE repo_stats (
  name                  TEXT PRIMARY KEY,
  -- Git
  is_git                INTEGER NOT NULL DEFAULT 0,
  branch                TEXT,
  last_commit_hash      TEXT,
  last_commit_subject   TEXT,
  last_commit_at        TEXT,                 -- ISO 8601
  uncommitted_files     INTEGER NOT NULL DEFAULT 0,
  uncommitted_insertions INTEGER NOT NULL DEFAULT 0,
  uncommitted_deletions  INTEGER NOT NULL DEFAULT 0,
  -- Claude Code workspace
  handoff_count         INTEGER NOT NULL DEFAULT 0,
  pending_count         INTEGER NOT NULL DEFAULT 0,
  claude_room_latest    TEXT,                 -- 最新エントリのパス
  claude_room_latest_at TEXT,
  session_count_total   INTEGER NOT NULL DEFAULT 0,
  session_last_at       TEXT,                 -- 最後のセッション日時
  -- Scan metadata
  scanned_at            TEXT NOT NULL DEFAULT (datetime('now')),
  scan_duration_ms      INTEGER NOT NULL DEFAULT 0,
  scan_error            TEXT,                 -- エラー時のメッセージ
  FOREIGN KEY (name) REFERENCES repos(name) ON DELETE CASCADE
);

CREATE INDEX idx_repo_stats_scanned_at ON repo_stats(scanned_at);
CREATE INDEX idx_repo_stats_session_last_at ON repo_stats(session_last_at DESC);
```

### sessions

```sql
CREATE TABLE sessions (
  uuid            TEXT PRIMARY KEY,
  repo_name       TEXT,                       -- repos.name との紐付け（NULLable）
  project_dir     TEXT NOT NULL,              -- ~/.claude/projects/<encoded>
  cwd             TEXT NOT NULL,              -- セッションの作業ディレクトリ
  branch          TEXT,
  started_at      TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  message_count   INTEGER NOT NULL DEFAULT 0,
  topic           TEXT,                       -- 先頭user発言のダイジェスト（1行）
  summary         TEXT,                       -- <!-- ECC:SUMMARY --> あれば抽出
  jsonl_size      INTEGER NOT NULL DEFAULT 0,
  jsonl_mtime     TEXT NOT NULL,              -- JSONLファイルの更新時刻（キャッシュ無効化用）
  indexed_at      TEXT NOT NULL DEFAULT (datetime('now')),
  scan_state      TEXT,                       -- v5: 前の走査でどこまで読んだか（JSON・NULL = 頭から読む）
  FOREIGN KEY (repo_name) REFERENCES repos(name) ON DELETE SET NULL
);

CREATE INDEX idx_sessions_repo ON sessions(repo_name, last_activity_at DESC);
CREATE INDEX idx_sessions_last_activity ON sessions(last_activity_at DESC);
CREATE INDEX idx_sessions_cwd ON sessions(cwd);
```

`scan_state`（v5・v0.7.1〜）: 差分読みのための JSON（`ccs-scan-sessions.ts` の ScanState・中身の版 1）。読んだ所（バイトの位置）・その時の大きさ・ino・位置の前の 1 バイト・頭 4KB の sha1・cwd / branch / 最初の user の文を見つけたか・summary の START が閉じていないか・最初と最後の時刻・件数。次の走査は、伸びたファイルを続きから読む。次の時は頭から読み直す: 大きさが減った・ino が違う・位置の前のバイトか頭が違う・summary が開いたまま・前の時の大きさが `jsonl_size` と違う（古い ccs が書いた行）・`scan_state` が NULL。最後の行が改行なしで JSON として読めない時は、次の回にその行の頭から読む。続きから読んだ結果は、頭から読んだ結果と同じ（checker の試験）

### handoff_files / pending_items

プレビューペインで先頭3件を素早く出すための補助テーブル。

```sql
CREATE TABLE handoff_files (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_name   TEXT NOT NULL,
  filename    TEXT NOT NULL,
  size        INTEGER NOT NULL DEFAULT 0,
  mtime       TEXT NOT NULL,
  first_line  TEXT,                           -- プレビュー用に先頭100文字
  FOREIGN KEY (repo_name) REFERENCES repos(name) ON DELETE CASCADE
);

CREATE INDEX idx_handoff_repo ON handoff_files(repo_name, mtime DESC);

CREATE TABLE pending_items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_name   TEXT NOT NULL,
  filename    TEXT NOT NULL,
  size        INTEGER NOT NULL DEFAULT 0,
  mtime       TEXT NOT NULL,
  first_line  TEXT,
  FOREIGN KEY (repo_name) REFERENCES repos(name) ON DELETE CASCADE
);

CREATE INDEX idx_pending_repo ON pending_items(repo_name, mtime DESC);
```

### meta (v2以降)

キー/値ストア。スキャン時に解決した設定値（例: `defaults_command`）をDBに保存し、セッション一覧表示時の未マッピングセッションのコマンドフォールバックに利用。

```sql
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

**用途例:**
- `defaults_command`: 走査時に解決した最終フォールバック（`defaults.command` > `CCS_CMD` > `"claude"`）。ccs-list がセッション行生成時に、未マッピングセッション用の起動コマンドフォールバックに使用（レビューA-8）。

## スキーマバージョン履歴

| Version | Applied | Changes |
|---------|---------|---------|
| 1 | v0.2.0 init | 初期テーブル群（repos, repo_stats, sessions, handoff_files, pending_items） |
| 2 | 2026-06-12 レビュークリーンアップ（v0.2.1） | meta テーブル追加（キー/値ストア、defaults_command 保存用） |
| 3 | 2026-10-21 グループ見出しと表示名（未リリース） | repos に `launch`（既定 1・v6 で削除）・`label`（既定 ''）を追加 |
| 4 | 2026-10-21 統括の項目 | repos に `lead`（既定 0・v6 で削除）を追加 |
| 5 | 2026-11-18 v0.7.1 差分読み | sessions に `scan_state`（TEXT・NULL 可）を追加。前の版の ccs も v5 のキャッシュを読み書きでき、その `doctor` は `cache_schema_newer` を出す |
| 7 | 2026-12-15 v0.7.1 一番上に固定する行 | repos に `pin`（既定 0。0 = 普通の行、それ以外は `repos.yml` の中の順番で、一覧はその順に一番上へ出す）を追加。足すだけなので前の版の ccs も読み書きできる |
| 6 | 2026-12-15 v0.7.1 グループを外す | repos から `launch`・`lead` を落とし、meta の `logical_groups` を消す。列を落とすので、前の版の ccs（0.6.0 まで）は v6 のキャッシュを更新できない（一覧は出る・走査が終了 1。`rm ~/.cache/ccs/state.db` で作り直せる） |

## 走査フロー

> 順序重要（audit C-1）: repo_stats のセッション集計（session_count_total /
> session_last_at）は sessions テーブルから再計算するため、**セッション走査が
> 先**。逆順だと集計が1スキャン分遅延する。

```
ccs 起動
  ├─ repos.yml 読み込み（ccs-config.ts: バリデーション + defaults解決）
  ├─ repos テーブルと差分比較（config_hash） → 変更分だけ UPSERT
  │    + meta.defaults_command に解決済みフォールバックを保存
  ├─ ~/.claude/projects/ 走査（ccs-scan-sessions.ts・全体を 1 つの transaction）
  │    readdir（withFileTypes）＋ stat。JSONL mtime と sessions.jsonl_mtime 比較 → 変更分だけ読む
  │    伸びた物は scan_state の位置から先だけを読む（v5。読み直しの条件は sessions の注）
  │    50MB超は既存行の size/mtime だけ更新（再パースloop防止）
  │    cwd→repo 解決は lexical + realpath の最長プレフィックスマッチ
  │    → sessions に UPSERT / 消滅分 DELETE / 未マッピング再解決
  ├─ 全リポジトリを並列走査（Promise.allSettled, 同時実行上限=8・v0.7.1〜）
  │    各項目で: git rev-parse --is-inside-work-tree --show-toplevel
  │    toplevel ごとに 1 回だけ（同じリポの中の項目は結果を分ける）、前の回の
  │    repo_stats.scan_duration_ms の大きい順に、次の 3 つを並行に:
  │      - git status --porcelain=v2 --branch --no-ahead-behind（branch と変更の数）
  │      - git log -1 --format=%H%x00%s%x00%cI   （NUL区切り）
  │      - git diff --shortstat HEAD
  │    各項目で: ls handoff/ pendings/ claude-room/
  │    → repo_stats に UPSERT（sessions から集計を再計算）
  └─ fzf 起動（DB読むだけ、高速）

キャッシュがある時（v0.7.1〜・`--refresh`・`--no-scan`・初めての時を除く）: 上の走査を fzf の前に裏で始め、
一覧は今のキャッシュですぐ出す。走査が終わったら 1 回だけ reload する（打っていた文字は残る）。fzf 0.71 以降では
走査の側が ccs 自身の Unix ソケット（`--listen`）から頼むので、走査の間も一覧がキーに答え、カーソルは同じ行に残る
（`--track --id-nth`）。それより前の fzf では今までどおり fzf の load で走査の終わりを待つ（その間は答えない）。
走査は fzf の子にしない（早く選んで閉じても最後まで流れ、ロックを残さない）。失敗した時は一覧はキャッシュのまま、
枠のラベルで知らせ、閉じた後に理由を出す。キャッシュの一覧が空の時は、走査を待ってから出す。
```

## マイグレーション戦略

```typescript
const migrations = [
  { version: 1, up: `CREATE TABLE schema_version (...); ...初期DDL...` },
  { version: 2, up: `CREATE TABLE meta (...);` },
  { version: 3, up: `ALTER TABLE repos ADD COLUMN launch ...; ALTER TABLE repos ADD COLUMN label ...;` },
  { version: 4, up: `ALTER TABLE repos ADD COLUMN lead ...;` },
  { version: 5, up: `ALTER TABLE sessions ADD COLUMN scan_state TEXT;` },
  { version: 6, up: `ALTER TABLE repos DROP COLUMN launch; ALTER TABLE repos DROP COLUMN lead; DELETE FROM meta ...;` },
  { version: 7, up: `ALTER TABLE repos ADD COLUMN pin INTEGER NOT NULL DEFAULT 0;` },
  // 以降 version: 8, ... を追加
];

function migrate(db: Database) {
  const current = db.prepare('SELECT MAX(version) as v FROM schema_version').get()?.v ?? 0;
  for (const m of migrations.filter(m => m.version > current)) {
    db.transaction(() => {
      db.exec(m.up);
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(m.version);
    })();
  }
}
```

テーブル未存在時は `schema_version` 作成 → migration version 0 扱いで全マイグレーション実行。

## キャッシュ無効化ルール

| データ | 無効化トリガ |
|---|---|
| `repos` | `repos.yml` のファイルmtime変更 |
| `repo_stats` | TTL 10秒 or ユーザー明示リフレッシュ（Ctrl-R） |
| `sessions` | JSONLファイルのmtime変更（伸びた分だけ読む・v5） |
| `handoff_files` / `pending_items` | ディレクトリmtime変更 |

`ccs --refresh` で全テーブル強制再走査。

## ライブラリ選定

**better-sqlite3** を採用:
- 同期API（ccsのCLI用途にマッチ）
- プリペアドステートメント・トランザクション対応
- ネイティブバインディング（高速）
- macOS/Linux 両対応

依存: `package.json` に `better-sqlite3 ^11.3.0` を追加。`install.sh --with-deps` で `npm install`（プロジェクトローカル）を実行、または `npm install` を手動で。グローバルインストール（`-g`）は推奨しない。

## 想定サイズ

- DB本体: 1〜5MB（50リポジトリ、5,000セッションで試算）
- メモリ: 走査中でも 50MB 未満
- 初回走査時間: 10リポジトリで 〜2秒、50リポジトリで 〜5秒

## セキュリティ

- `path` は `$HOME` 配下チェック（ccr v0.1.3 の既存ロジック維持）
- `first_line` にシークレットパターン検出時は `[REDACTED]` で置換
- SQL は全てプリペアドステートメント（better-sqlite3 の prepare API）
- DBファイル権限: `0600`（ユーザーのみ読み書き）
