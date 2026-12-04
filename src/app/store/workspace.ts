// 作業タブのデータストア（正本）。
//   シート・バッチ・revision・変更通知を持ち、LLM と利用者の変更を compare-and-set で適用する。
//   UI やネットワークに依存しない純 TypeScript。

import type {
  ApplyResult,
  BatchAuthor,
  BatchInfo,
  CellEdit,
  CellValue,
  ColumnSchema,
  ConflictInfo,
  DiffEntry,
  LookupStats,
  MatchConditions,
  MatchSummary,
  NormalizeOption,
  PhaseStats,
  RuleValue,
  SheetSummary,
  TypedFilter,
} from "@mxstage/eam-connectors";
import type { BatchRecord, MaximoRecord, OverlayOp, SheetMeta, SheetRow } from "@mxstage/eam-connectors";
import { makeChildRowKey, makeParentKey, NEW_CHILD_PREFIX } from "@mxstage/eam-connectors";
import { StoreError } from "./errors";
import { compileFilters } from "./filters";
import { randomHex } from "./ids";
import { JobRegistry } from "./jobs";
import { classifyText, compileAliases, compileCodes, compileValues, replaceValue, type CompiledAlias, type CompiledCode, type CompiledValue } from "../../shared/dictionary";
import { DICT_COLUMN, DICT_FIELD, DICT_FIND, DICT_MODE, DICT_SCOPE, DICT_TO } from "../../shared/dictionarySheet";
import { compileMatcher, type RowMatch } from "./matcher";
import { checkLimit, paginate } from "./paging";
import { Sheet, type CellInfo, type CellOverlay, type RowMark, type RowState, type RowStatus, type SheetJSON, type ViewKind } from "./sheet";
import { coerceValue, isBlank, offsetOfValue, sameCellValue, type CoerceOptions, type DateOffsetHint } from "./values";

// ---------------------------------------------------------------------------
// 公開型
// ---------------------------------------------------------------------------

export type ChangeKind =
  | "sheet_created"
  | "sheet_removed"
  | "cells_changed"
  | "rows_added"
  | "rows_deleted"
  | "batch_undone"
  | "editing_changed"
  | "workspace_renamed";

export interface ChangeEvent {
  revision: number;
  sheet: string | null;
  kind: ChangeKind;
  batchId?: string;
}

export type ChangeListener = (event: ChangeEvent) => void;

export interface EditOptions {
  author: BatchAuthor;
  reason?: string;
  /** 直前に読んだ revision。省略すると changed_since_read を検査しない（グリッドの直接編集用） */
  baseRevision?: number;
}

export interface RuleOptions extends EditOptions {
  /** true なら変更せず件数と conflicts だけ返す */
  dryRun?: boolean;
}

/** apply_rule が作る変更。fileValue は別のシート・ファイルからコピーした値（日付を和暦・年月だけでも読む） */
type PlannedEdit = CellEdit & { fileValue?: boolean };

export interface AddRowsOptions extends EditOptions {
  /** 別のシート（取り込んだファイル）からコピーした行（add_rows の from）。日付を和暦・年月だけでも読む */
  fileValues?: boolean;
  /** 子行として追加するときの親の行キー（親行・子行のどちらでもよい） */
  parentRowKey?: string;
  /** 子オブジェクト名。省略時は parentRowKey の子行・シートの子が 1 種類ならそれ・入力の子の列から決める */
  childName?: string;
}

/** add_rows の from に parent を付けたとき（別のシートの行から子行を作る） */
export interface ChildRowsFromSpec {
  sheet: string;
  /** このシートの親の列 → 元のシートの列 */
  parent: Readonly<Record<string, string>>;
  /** 子の列 → 元のシートの列 */
  columns: Readonly<Record<string, string>>;
  /** すべての子行に入れる定数 */
  values?: Readonly<Record<string, CellValue>>;
  filter?: readonly TypedFilter[];
  onePerParent?: boolean;
}

export interface ChildRowsFromStats {
  /** filter に合った元の行 */
  sourceRows: number;
  /** コピーする列がすべて空 */
  noValue: number;
  /** 親の列の値が空 */
  noParent: number;
  parentNotFound: number;
  /** 同じ値の親が複数（キーを追加して絞る） */
  parentAmbiguous: number;
  /** 子行を追加する候補になった親 */
  parents: number;
  added: number;
  /** 同じ値の子行がすでにある */
  alreadyThere: number;
  /** onePerParent: 元の行で値が分かれた親 */
  split: number;
  /** onePerParent: values が同じ子行に違う値がすでにある親 */
  differs: number;
  parentNotFoundSamples?: string[];
  splitSamples?: string[];
  differsSamples?: string[];
}

export interface UndoOptions {
  /** 取り消しを実行する人（省略時は利用者）。llm なら利用者が編集中のセル・行は取り消さず user_editing にする */
  author?: BatchAuthor;
}

/** 照合の行ごとの結果（Workspace.matchDetail） */
export interface MatchDetail {
  /** 左側の行（同じ親の子行は 1 行に代表させる）と、その結果。match の id は相手側の ID */
  rows: Array<{ rowKey: string; match: RowMatch }>;
  targetIds: readonly string[];
  targetRowKey(id: string): string;
  targetLabel(id: string): string;
  /** 左側を親で数えたか（行キーは代表の行） */
  byParent: boolean;
}

/**
 * apply_rule の結果。lookup を使った列は ApplyResult.lookup に列ごとの突合件数を入れる
 * （unmatched は変更せずスキップ、ambiguous は変更せず conflicts に lookup_ambiguous で載せる）。
 */
export interface RuleResult extends ApplyResult {
  /** 条件に合った行数 */
  matched: number;
}

export interface QueryRowsOptions {
  filter?: readonly TypedFilter[];
  columns?: readonly string[];
  view?: ViewKind;
  limit?: number;
  cursor?: string;
}

export interface QueryRow {
  rowKey: string;
  values: Record<string, CellValue>;
  /** 差分ビューのときだけ付ける */
  status?: RowStatus;
  changedColumns?: string[];
}

export interface QueryRowsResult {
  /** 返した列（rows の values の並び） */
  columns: string[];
  rows: QueryRow[];
  nextCursor: string | null;
  revision: number;
  total: number;
}

export interface AggregateOptions {
  groupBy: readonly string[];
  filter?: readonly TypedFilter[];
  limit?: number;
}

export interface AggregateResult {
  groups: Array<{ key: Record<string, CellValue>; count: number }>;
  totalGroups: number;
  revision: number;
}

/**
 * 差分の 1 件。
 * - change: セルの変更（col・before・after）
 * - add: 追加行 1 行（col は "*"、values に null 以外の値）
 * - delete: 削除行 1 行（col は "*"、values にキー列と子の ID）
 */
export interface DiffItem extends DiffEntry {
  kind: "change" | "add" | "delete";
  values?: Record<string, CellValue>;
  /** 根拠。セル固有の根拠（CellEdit.reason）、無ければバッチの reason */
  reason?: string;
}

export interface DiffOptions {
  limit?: number;
  cursor?: string;
}

export interface DiffResult {
  changedCells: number;
  addedRows: number;
  deletedRows: number;
  /** entries の総数（ページングの目安） */
  total: number;
  entries: DiffItem[];
  nextCursor: string | null;
  revision: number;
}

export interface WorkspaceStatus {
  workspace: string;
  revision: number;
  sheets: SheetSummary[];
}

export interface EditingCell {
  sheet: string;
  rowKey: string;
  col: string;
}

export interface WorkspaceOptions {
  now?: () => number;
}

/**
 * Maximo への反映に使う差分の全件（getDiff と違ってページングせず、作者・根拠を付けない）。
 * maximo/commit の CommitChanges と同じ形。
 */
export interface SheetChanges {
  /**
   * Base と異なる最終値のセル。削除の印が付いた行のセルは含めないが、
   * 親の列の変更だけは同じ親に残っている行に付け替えて含める（親の列は同じ親の行で共有するため）
   */
  cells: Array<{ rowKey: string; col: string; value: CellValue }>;
  /** 追加行（追加した後に削除した行は含めない）。values は全列の最終値 */
  addedRows: Array<{ rowKey: string; parentKey: string; childName: string | null; values: Record<string, CellValue> }>;
  /** 削除の印が付いた既存の行 */
  deletedRows: string[];
  /**
   * 行がすべて削除された親に残った親の列の変更（付け替える先の行が無いので cells に入れられない）。
   * 親行の削除は書き込みエンジンが未対応なので反映できない。黙って捨てず、反映パネルの blockers に出す
   */
  unwritableParentEdits: Array<{ parentKey: string; columns: string[] }>;
}

/** replaceParents の 1 件: 親キーと、Maximo から読み直した親レコード・その親の行（型は部品の commit/reload） */
export type { ParentReplacement } from "@mxstage/eam-connectors";
import type { ParentReplacement } from "@mxstage/eam-connectors";

export interface ReplaceParentsOptions {
  /** 反映を始めたときのシート ID。違えば（シートが読み込み直されていれば）何も置き換えない */
  sheetId?: number;
  /** この revision より後に同じ親の行が変わっていれば、その親は置き換えない */
  unchangedSince?: number;
}

export interface ReplaceParentsResult {
  replaced: string[];
  skipped: Array<{ parentKey: string; reason: "sheet_replaced" | "changed_since" | "invalid_rows" }>;
  revision: number;
}

/** バッチの操作 1 件と、取り消しに必要な内部情報 */
export interface BatchOpState {
  op: OverlayOp;
  /** set のとき、適用前の overlay（無ければ null） */
  prevEntry?: CellOverlay | null;
  /** set のとき、セル固有の根拠（CellEdit.reason） */
  reason?: string;
  reverted: boolean;
}

export const WORKSPACE_FORMAT = "mxstage.workspace.v1";

export interface WorkspaceJSON {
  format: typeof WORKSPACE_FORMAT;
  name: string;
  revision: number;
  sheetSeq: number;
  batchSeq: number;
  sheets: SheetJSON[];
  batches: Array<{ record: Omit<BatchRecord, "ops">; sheetId: number; revision: number; ops: BatchOpState[] }>;
}

// ---------------------------------------------------------------------------
// 内部
// ---------------------------------------------------------------------------

interface BatchEntry {
  record: BatchRecord;
  sheetId: number;
  revision: number;
  ops: BatchOpState[];
}

/** tag は phase の内訳（past・inProgress・future・noDate・existing） */
type RuleEval = { kind: "value"; value: CellValue; tag?: PhaseTag } | { kind: "unmatched"; tag?: PhaseTag } | { kind: "ambiguous" };
type PhaseTag = "past" | "inProgress" | "future" | "noDate" | "existing";

/** 日付のセルの日（YYYY-MM-DD）。日付で始まらなければ null */
function dayOf(v: CellValue): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(v.trim());
  return m ? m[1]! : null;
}

/** その時刻の、この PC の日付（YYYY-MM-DD） */
function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

interface CompiledRule {
  col: string;
  kind: "const" | "copyFrom" | "lookup" | "phase" | "classify" | "replace";
  /** phase の比べる日 */
  asOf?: string;
  /** 対象の行をまとめて先に評価する（lookup の group は、同じ帳票の行をまとめて見る） */
  prepare?: (rows: readonly RowState[]) => void;
  evaluate: (row: RowState) => RuleEval;
}

type RowPlan = { op: Extract<OverlayOp, { kind: "addRow" }> } | { conflict: ConflictInfo };

/** 適用前の操作と、セル固有の根拠（set のときだけ） */
interface PlannedOp {
  op: OverlayOp;
  reason?: string;
}

const DEFAULT_LIMIT = 50;
const DEFAULT_EXTRA_COLUMNS = 10;
const MAX_CANDIDATES = 10;

function checkAuthor(author: unknown): void {
  if (author !== "user" && author !== "llm") {
    throw new StoreError("invalid_args", "author must be user or llm");
  }
}

function checkEditOptions(opts: EditOptions, revision: number): void {
  checkAuthor(opts.author);
  if (opts.baseRevision !== undefined && (!Number.isSafeInteger(opts.baseRevision) || opts.baseRevision < 0)) {
    throw new StoreError("invalid_args", "baseRevision must be an integer of 0 or more", { baseRevision: opts.baseRevision });
  }
  // 現在より新しい revision は読めないはず。タブを開き直して revision が 0 から数え直された後に古い値を渡されると、
  // どのセルも「読んだ後に変わっていない」と判定されて compare-and-set が効かなくなるので受け付けない
  if (opts.baseRevision !== undefined && opts.baseRevision > revision) {
    throw new StoreError("invalid_args", `baseRevision ${opts.baseRevision} is newer than the current revision ${revision}. Read again with get_status or query_rows`, {
      baseRevision: opts.baseRevision,
      revision,
    });
  }
}

/** バッチの操作は取り消しで参照するので凍結する（toJSON の結果を書き換えられても内部が壊れないように） */
function freezeOp(op: OverlayOp): OverlayOp {
  if (op.kind === "addRow") Object.freeze(op.values);
  return Object.freeze(op);
}

function columnNotFound(col: string, sheet: string): StoreError {
  return new StoreError("column_not_found", `Column ${col} is not in sheet ${sheet}`, { column: col, sheet });
}

/** 突合列（文字列または配列）を列名の配列にする */
function columnList(v: string | readonly string[], name: string): string[] {
  const list = typeof v === "string" ? [v] : Array.isArray(v) ? [...v] : [];
  if (list.length === 0 || list.some((c) => typeof c !== "string" || c === "")) {
    throw new StoreError("invalid_args", `Give at least one column name in ${name}`, { [name]: v });
  }
  return list;
}

/** 複合キーの両側の列。同じ個数でなければ invalid_args */
function pairColumns(a: string | readonly string[], b: string | readonly string[], nameA: string, nameB: string): [string[], string[]] {
  const la = columnList(a, nameA);
  const lb = columnList(b, nameB);
  if (la.length !== lb.length) {
    throw new StoreError("invalid_args", `${nameA} and ${nameB} must have the same columns in the same order and count (${la.length} and ${lb.length} columns)`, {
      [nameA]: la,
      [nameB]: lb,
    });
  }
  return [la, lb];
}

/** 等しさの突合列（省けるもの）。両方省けば空、片方だけなら invalid_args */
function optionalPairColumns(
  a: string | readonly string[] | undefined,
  b: string | readonly string[] | undefined,
  nameA: string,
  nameB: string,
): [string[], string[]] {
  const empty = (v: unknown) => v === undefined || (Array.isArray(v) && v.length === 0);
  if (empty(a) && empty(b)) return [[], []];
  if (empty(a) || empty(b)) throw new StoreError("invalid_args", `Give both ${nameA} and ${nameB}, or neither`, { [nameA]: a, [nameB]: b });
  return pairColumns(a as string | readonly string[], b as string | readonly string[], nameA, nameB);
}

function mustRow(sheet: Sheet, rowKey: string): RowState {
  const row = sheet.row(rowKey);
  if (!row) throw new Error(`internal: row ${rowKey} disappeared`);
  return row;
}

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

export class Workspace {
  readonly jobs: JobRegistry;

  private _name: string;
  private _revision = 0;
  private readonly sheetMap = new Map<string, Sheet>();
  private batchList: BatchEntry[] = [];
  private readonly batchMap = new Map<string, BatchEntry>();
  private readonly listeners = new Set<ChangeListener>();
  private editing: EditingCell | null = null;
  private sheetSeq = 0;
  private batchSeq = 0;
  private readonly now: () => number;
  /** シートごと・列ごとの、オフセットの無い時刻に付けるオフセット（シートの元の値は変わらないので覚えておく） */
  private readonly columnOffsets = new WeakMap<Sheet, Map<string, DateOffsetHint>>();
  /**
   * 辞書を使ってよい接続先（辞書のサービスが今の接続先にする）。ほかの接続先の辞書のシートは、開いていても使わない
   * （接続先を切り替えた後に、前の客先の辞書を当てないため）。undefined なら分けない（試験・辞書の無い画面）
   */
  private dictionaryScopeValue: string | null | undefined = undefined;

  constructor(name: string, opts: WorkspaceOptions = {}) {
    this._name = name;
    this.now = opts.now ?? Date.now;
    this.jobs = new JobRegistry({ now: this.now });
  }

  get name(): string {
    return this._name;
  }

  get revision(): number {
    return this._revision;
  }

  get sheets(): ReadonlyMap<string, Sheet> {
    return this.sheetMap;
  }

  /** 現在のシートに対するバッチ（取り消し済みを含む、古い順） */
  get batches(): readonly BatchRecord[] {
    // undone を外から書き換えられないよう浅い複製を返す（ops は凍結済み）
    return this.batchList.map((b) => ({ ...b.record }));
  }

  rename(name: string): void {
    if (name === this._name) return;
    this._name = name;
    this.emit({ revision: this._revision, sheet: null, kind: "workspace_renamed" });
  }

  subscribe(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ChangeEvent): void {
    for (const l of Array.from(this.listeners)) {
      try {
        l(event);
      } catch {
        // 通知先の例外でストアの処理を止めない
      }
    }
  }

  status(): WorkspaceStatus {
    return { workspace: this._name, revision: this._revision, sheets: Array.from(this.sheetMap.values(), (s) => s.summary()) };
  }

  hasSheet(name: string): boolean {
    return this.sheetMap.has(name);
  }

  getSheet(name: string): Sheet {
    const s = this.sheetMap.get(name);
    if (!s) throw new StoreError("sheet_not_found", `There is no sheet ${name}. Check the sheet names with get_status`, { sheet: name });
    return s;
  }

  summary(sheet: string): SheetSummary {
    return this.getSheet(sheet).summary();
  }

  /** セルの状態。reason はセル固有の根拠、無ければそのセルを最後に変えたバッチ（追加行は追加したバッチ）の reason */
  cell(sheetName: string, rowKey: string, col: string): CellInfo | null {
    const info = this.getSheet(sheetName).cell(rowKey, col);
    if (info === null) return null;
    if (info.reason === null && info.batchId !== null) info.reason = this.batchReason(info.batchId) ?? null;
    return info;
  }

  private batchReason(batchId: string): string | undefined {
    return this.batchMap.get(batchId)?.record.reason;
  }

  listBatches(sheet?: string): BatchInfo[] {
    return this.batchList
      .filter((b) => sheet === undefined || b.record.sheet === sheet)
      .map((b) => {
        const info: BatchInfo = {
          batchId: b.record.batchId,
          author: b.record.author,
          createdAt: b.record.createdAt,
          opCount: b.record.ops.length,
          sheet: b.record.sheet,
          undone: b.record.undone,
        };
        if (b.record.reason !== undefined) info.reason = b.record.reason;
        return info;
      });
  }

  // ---------------------------------------------------------------------------
  // シート
  // ---------------------------------------------------------------------------

  /** シートを作る。同名のシートは置き換え、そのシートのバッチ（取り消し履歴）も捨てる */
  createSheet(meta: SheetMeta, rows: readonly SheetRow[], records: readonly MaximoRecord[] = []): SheetSummary {
    const revision = this._revision + 1;
    const sheet = new Sheet(this.sheetSeq + 1, meta, rows, records, revision);
    this.sheetSeq = sheet.id;
    this._revision = revision;
    const old = this.sheetMap.get(meta.name);
    if (old) this.dropBatches(old.id);
    if (this.editing?.sheet === meta.name) this.editing = null;
    this.sheetMap.set(meta.name, sheet);
    this.emit({ revision, sheet: meta.name, kind: "sheet_created" });
    return sheet.summary();
  }

  removeSheet(name: string): boolean {
    const old = this.sheetMap.get(name);
    if (!old) return false;
    this.sheetMap.delete(name);
    this.dropBatches(old.id);
    if (this.editing?.sheet === name) this.editing = null;
    this._revision++;
    this.emit({ revision: this._revision, sheet: name, kind: "sheet_removed" });
    return true;
  }

  private dropBatches(sheetId: number): void {
    this.batchList = this.batchList.filter((b) => {
      if (b.sheetId !== sheetId) return true;
      this.batchMap.delete(b.record.batchId);
      return false;
    });
  }

  /** 利用者がグリッドで編集中のセル。col が null なら解除。LLM の変更はこのセルを user_editing にする */
  setEditingCell(sheet: string, rowKey: string | null, col: string | null): void {
    const next = rowKey !== null && col !== null ? { sheet, rowKey, col } : null;
    const cur = this.editing;
    if (cur === null && next === null) return;
    if (cur && next && cur.sheet === next.sheet && cur.rowKey === next.rowKey && cur.col === next.col) return;
    this.editing = next;
    this.emit({ revision: this._revision, sheet, kind: "editing_changed" });
  }

  getEditingCell(): EditingCell | null {
    return this.editing ? { ...this.editing } : null;
  }

  // ---------------------------------------------------------------------------
  // 変更
  // ---------------------------------------------------------------------------

  applyEdits(sheetName: string, edits: readonly CellEdit[], opts: EditOptions): ApplyResult {
    const sheet = this.getSheet(sheetName);
    checkEditOptions(opts, this._revision);
    const conflicts: ConflictInfo[] = [];
    const ops = this.planSets(sheet, edits, opts, conflicts);
    return this.finish(sheet, opts, ops, conflicts, "cells_changed");
  }

  /**
   * 条件に合う行（最終ビューで評価）の列を一括で変更する。
   * 値はすべて適用前の状態から求める（SQL の UPDATE と同じく、同じ規則の他の列の変更に影響されない）。
   * 列の誤り（存在しない・変更できない）は行ごとの conflict にせず StoreError にする。
   */
  applyRule(sheetName: string, filter: readonly TypedFilter[], set: Readonly<Record<string, RuleValue>>, opts: RuleOptions): RuleResult {
    const sheet = this.getSheet(sheetName);
    checkEditOptions(opts, this._revision);
    const predicate = compileFilters(filter, (c) => sheet.hasColumn(c));
    const entries = Object.entries(set);
    if (entries.length === 0) throw new StoreError("invalid_args", "Give at least one column in set");
    const rules = entries.map(([col, rv]) => this.compileRule(sheet, col, rv));
    const rows = sheet.viewRows("final").filter((r) => predicate((c) => sheet.finalValue(r, c)));

    const conflicts: ConflictInfo[] = [];
    const edits: CellEdit[] = [];
    const lookup: Record<string, LookupStats> = {};
    const dictionary: Record<string, LookupStats> = {};
    const phase: Record<string, PhaseStats> = {};
    for (const rule of rules) {
      const stats: LookupStats | null =
        rule.kind === "lookup"
          ? (lookup[rule.col] = { matched: 0, unmatched: 0, ambiguous: 0 })
          : rule.kind === "classify" || rule.kind === "replace"
            ? (dictionary[rule.col] = { matched: 0, unmatched: 0, ambiguous: 0 })
            : null;
      const phaseStats: PhaseStats | null =
        rule.kind === "phase" ? (phase[rule.col] = { past: 0, inProgress: 0, future: 0, noDate: 0, existing: 0, asOf: rule.asOf ?? "" }) : null;
      const values: Array<{ row: RowState; value: CellValue }> = [];
      rule.prepare?.(rows);
      for (const row of rows) {
        const r = rule.evaluate(row);
        if (phaseStats && r.kind !== "ambiguous" && r.tag !== undefined) phaseStats[r.tag]++;
        if (r.kind === "unmatched") {
          // 参照先に無い行は変更しない（conflict にもしない）
          if (stats) stats.unmatched++;
        } else if (r.kind === "ambiguous") {
          if (stats) stats.ambiguous++;
          conflicts.push({ rowKey: row.rowKey, col: rule.col, reason: "lookup_ambiguous" });
        } else {
          if (stats) stats.matched++;
          values.push({ row, value: r.value });
        }
      }
      // 別のシート・ファイルの値（lookup・replace・copyFrom）は、和暦や年月だけの日付も読む
      const fileValue = rule.kind === "lookup" || rule.kind === "replace" || rule.kind === "copyFrom";
      for (const v of this.dropParentDisagreements(sheet, rule, values, conflicts)) {
        edits.push({ rowKey: v.row.rowKey, col: rule.col, value: v.value, ...(fileValue ? { fileValue } : {}) });
      }
    }
    const ops = this.planSets(sheet, edits, opts, conflicts);
    const extra: Pick<RuleResult, "matched" | "lookup" | "phase" | "dictionary"> = { matched: rows.length };
    if (rules.some((r) => r.kind === "lookup")) extra.lookup = lookup;
    if (rules.some((r) => r.kind === "classify" || r.kind === "replace")) extra.dictionary = dictionary;
    if (rules.some((r) => r.kind === "phase")) extra.phase = phase;
    if (opts.dryRun) return { batchId: null, applied: ops.length, conflicts, revision: this._revision, ...extra };
    return { ...this.finish(sheet, opts, ops, conflicts, "cells_changed"), ...extra };
  }

  /**
   * 親の列は同じ親の全行で 1 つの値を共有する。copyFrom・lookup で同じ親の行から違う値が出たら、
   * どれを入れるか決められないので、その親の行はすべて invalid_value にして変更しない。
   */
  private dropParentDisagreements(
    sheet: Sheet,
    rule: CompiledRule,
    values: Array<{ row: RowState; value: CellValue }>,
    conflicts: ConflictInfo[],
  ): Array<{ row: RowState; value: CellValue }> {
    const schema = sheet.column(rule.col);
    if (rule.kind === "const" || !schema || !sheet.isParentColumn(rule.col)) return values;
    // 列の型に合わせてから比べる（"1" と 1、null と空文字は同じ値）
    const comparable = (v: CellValue): CellValue => {
      const c = coerceValue(schema, v, this.coerceOptions(sheet, schema));
      const out = c.ok ? c.value : v;
      return isBlank(out) ? null : out;
    };
    const firstByParent = new Map<string, CellValue>();
    const disagree = new Set<string>();
    for (const { row, value } of values) {
      const v = comparable(value);
      if (!firstByParent.has(row.parentKey)) firstByParent.set(row.parentKey, v);
      else if (firstByParent.get(row.parentKey) !== v) disagree.add(row.parentKey);
    }
    if (disagree.size === 0) return values;
    return values.filter(({ row }) => {
      if (!disagree.has(row.parentKey)) return true;
      conflicts.push({ rowKey: row.rowKey, col: rule.col, reason: "invalid_value" });
      return false;
    });
  }

  addRows(sheetName: string, rows: ReadonlyArray<Readonly<Record<string, CellValue>>>, opts: AddRowsOptions): ApplyResult {
    const sheet = this.getSheet(sheetName);
    checkEditOptions(opts, this._revision);
    const conflicts: ConflictInfo[] = [];
    const ops: PlannedOp[] = [];
    const push = (plan: RowPlan) => {
      if ("conflict" in plan) conflicts.push(plan.conflict);
      else ops.push({ op: plan.op });
    };

    const base = opts.baseRevision;
    if (opts.parentRowKey === undefined) {
      const pendingKeys = new Set<string>();
      rows.forEach((values, i) => {
        const plan = this.planParentRow(sheet, values, i, pendingKeys, base, opts.fileValues === true);
        if ("op" in plan) pendingKeys.add(plan.op.rowKey);
        push(plan);
      });
    } else {
      this.planChildren(sheet, opts.parentRowKey, rows, 0, opts.childName, base, push, conflicts);
    }
    return this.finish(sheet, opts, ops, conflicts, "rows_added");
  }

  /**
   * 複数の親の子行を 1 つのバッチで追加する（1 回の取り消しで消える）。
   * 入力の位置（conflicts の #N）は、groups を順に並べたときの通し番号
   */
  addChildRows(
    sheetName: string,
    groups: ReadonlyArray<{ parentRowKey: string; rows: ReadonlyArray<Readonly<Record<string, CellValue>>> }>,
    opts: EditOptions & { childName?: string; fileValues?: boolean },
  ): ApplyResult {
    const sheet = this.getSheet(sheetName);
    checkEditOptions(opts, this._revision);
    const conflicts: ConflictInfo[] = [];
    const ops: PlannedOp[] = [];
    const push = (plan: RowPlan) => {
      if ("conflict" in plan) conflicts.push(plan.conflict);
      else ops.push({ op: plan.op });
    };
    let offset = 0;
    for (const g of groups) {
      this.planChildren(sheet, g.parentRowKey, g.rows, offset, opts.childName, opts.baseRevision, push, conflicts, opts.fileValues === true);
      offset += g.rows.length;
    }
    return this.finish(sheet, opts, ops, conflicts, "rows_added");
  }

  /** 1 つの親に子行を追加する計画（addRows・addChildRows） */
  private planChildren(
    sheet: Sheet,
    parentRowKey: string,
    rows: ReadonlyArray<Readonly<Record<string, CellValue>>>,
    offset: number,
    childName: string | undefined,
    base: number | undefined,
    push: (plan: RowPlan) => void,
    conflicts: ConflictInfo[],
    fileValues = false,
  ): void {
    const parent = sheet.row(parentRowKey);
    // 親だけの行に削除の印が付いた親（親の削除）にも子を追加しない
    if (!parent || parent.deleted || sheet.group(parent.parentKey).some((r) => r.childName === null && r.deleted !== null)) {
      conflicts.push({ rowKey: parentRowKey, col: "", reason: "row_not_found" });
      return;
    }
    const names = sheet.childNames();
    if (names.length === 0) {
      throw new StoreError("invalid_args", `Sheet ${sheet.name} has no child object columns`, { sheet: sheet.name });
    }
    if (childName !== undefined && !names.includes(childName)) {
      throw new StoreError("invalid_args", `The child object ${childName} is not in sheet ${sheet.name}`, { childName });
    }
    if (base !== undefined && sheet.groupRevision(parent.parentKey) > base) {
      // 読んだ後に同じ親の行が追加・削除された（またはシートを読み込み直した）。同じ子を二重に足さないよう読み直させる
      conflicts.push({ rowKey: parentRowKey, col: "", reason: "changed_since_read" });
      return;
    }
    rows.forEach((values, i) => push(this.planChildRow(sheet, parent, values, offset + i, childName, fileValues)));
  }

  deleteRows(sheetName: string, rowKeys: readonly string[], opts: EditOptions): ApplyResult {
    const sheet = this.getSheet(sheetName);
    checkEditOptions(opts, this._revision);
    const editing = this.editingFor(sheet, opts);
    const conflicts: ConflictInfo[] = [];
    const ops: PlannedOp[] = [];
    for (const rowKey of new Set(rowKeys)) {
      const row = sheet.row(rowKey);
      if (!row || row.deleted) {
        conflicts.push({ rowKey, col: "", reason: "row_not_found" });
      } else if (editing && editing.rowKey === rowKey) {
        conflicts.push({ rowKey, col: editing.col, reason: "user_editing" });
      } else if (opts.baseRevision !== undefined && sheet.rowRevision(row) > opts.baseRevision) {
        conflicts.push({ rowKey, col: "", reason: "changed_since_read" });
      } else {
        ops.push({ op: { kind: "deleteRow", rowKey } });
      }
    }
    return this.finish(sheet, opts, ops, conflicts, "rows_deleted");
  }

  /**
   * バッチの逆操作を新しい順に適用する。
   * - バッチの後に別のバッチが変えたセル・行は取り消さず conflict にする（その部分は後で再度取り消せる）。
   * - 親の列は同じ親の全行で 1 つの値を共有するので、同じ親・同じ列の変更は全部取り消すか全部残す
   *   （後から追加した子行が変更後の値を写している場合も残す。一部だけ戻すと同じ親の行で値が食い違う）。
   * - author が llm なら、利用者が編集中のセル・行は取り消さず user_editing にする。
   * - すべて取り消せたときだけ undone にする。取り消しは新しいバッチを作らない。
   */
  undoBatch(batchId: string, opts: UndoOptions = {}): ApplyResult {
    const entry = this.batchMap.get(batchId);
    if (!entry) {
      throw new StoreError("batch_not_found", `There is no batch ${batchId} (earlier batches are lost when the sheet is loaded again)`, { batchId });
    }
    if (entry.record.undone) throw new StoreError("batch_already_undone", `Batch ${batchId} has already been undone`, { batchId });
    const sheet = this.sheetMap.get(entry.record.sheet);
    if (!sheet || sheet.id !== entry.sheetId) {
      throw new StoreError("batch_not_found", `The sheet of batch ${batchId} has been replaced`, { batchId });
    }
    if (opts.author !== undefined) checkAuthor(opts.author);
    const editing = opts.author === undefined ? null : this.editingFor(sheet, { author: opts.author });

    // 1) 検査だけ行う（まだ変更しない）。同じバッチの操作どうしは互いの検査結果を変えない
    const order: number[] = [];
    const conflictAt = new Map<number, ConflictInfo>();
    for (let i = entry.ops.length - 1; i >= 0; i--) {
      const st = entry.ops[i];
      if (!st || st.reverted) continue;
      order.push(i);
      const c = this.checkRevert(sheet, batchId, st.op, editing);
      if (c) conflictAt.set(i, c);
    }
    this.keepParentGroupsTogether(sheet, entry.ops, entry.revision, order, conflictAt);

    // 2) 適用
    const revision = this._revision + 1;
    const conflicts: ConflictInfo[] = [];
    let applied = 0;
    for (const i of order) {
      const st = entry.ops[i];
      if (!st) continue;
      const c = conflictAt.get(i);
      if (c) {
        conflicts.push(c);
      } else {
        this.doRevert(sheet, st, revision);
        st.reverted = true;
        applied++;
      }
    }
    if (conflicts.length === 0) entry.record.undone = true;
    if (applied > 0) {
      this._revision = revision;
      this.emit({ revision, sheet: sheet.name, kind: "batch_undone", batchId });
    }
    return { batchId: applied > 0 ? batchId : null, applied, conflicts, revision: this._revision };
  }

  private finish(sheet: Sheet, opts: EditOptions, ops: PlannedOp[], conflicts: ConflictInfo[], kind: ChangeKind): ApplyResult {
    if (ops.length === 0) return { batchId: null, applied: 0, conflicts, revision: this._revision };
    const batchId = this.commit(sheet, opts, ops, kind);
    return { batchId, applied: ops.length, conflicts, revision: this._revision };
  }

  private editingFor(sheet: Sheet, opts: EditOptions): EditingCell | null {
    return opts.author === "llm" && this.editing !== null && this.editing.sheet === sheet.name ? this.editing : null;
  }

  /**
   * 値を列の型に合わせるときの指定。日時の列では、オフセットの書かれていない時刻に付けるオフセットを決める:
   *   1. そのセルの元の値（Maximo から読んだ値。Maximo はサーバのタイムゾーンのオフセットで返す）のオフセット
   *   2. 同じ列の元の値で、最初に見つかった時刻付きの値のオフセット（オフセットの無い値なら付けない）
   *   3. どちらも無ければ、Maximo のシートはブラウザのタイムゾーンのその日時のオフセット、Excel のシートは付けない
   */
  private coerceOptions(sheet: Sheet, schema: ColumnSchema, row?: RowState): CoerceOptions {
    if (schema.type !== "date" && schema.type !== "datetime") return {};
    if (row) {
      const own = offsetOfValue(row.base[schema.name]);
      if (own !== undefined) return { dateOffset: own };
    }
    let byCol = this.columnOffsets.get(sheet);
    if (!byCol) this.columnOffsets.set(sheet, (byCol = new Map()));
    if (byCol.has(schema.name)) return { dateOffset: byCol.get(schema.name) };
    let found: DateOffsetHint = sheet.meta.source.kind === "maximo" ? undefined : null;
    for (const r of sheet.orderedRows()) {
      if (r.added) continue;
      const o = offsetOfValue(r.base[schema.name]);
      if (o !== undefined) {
        found = o;
        break;
      }
    }
    byCol.set(schema.name, found);
    return { dateOffset: found };
  }

  /**
   * セル変更を検査して set 操作にする（まだ適用しない）。
   * 親の列は同じ親の全行（削除の印が付いた行を含む）に同じ値を入れる。applied はこの展開後の件数になる。
   */
  private planSets(sheet: Sheet, edits: readonly PlannedEdit[], opts: EditOptions, conflicts: ConflictInfo[]): PlannedOp[] {
    const ops: PlannedOp[] = [];
    const pending = new Map<RowState, Map<string, CellValue>>();
    const current = (row: RowState, col: string): CellValue => {
      const m = pending.get(row);
      return m !== undefined && m.has(col) ? (m.get(col) as CellValue) : sheet.finalValue(row, col);
    };
    const editing = this.editingFor(sheet, opts);
    const base = opts.baseRevision;

    for (const e of edits) {
      const row = sheet.row(e.rowKey);
      if (!row || row.deleted) {
        conflicts.push({ rowKey: e.rowKey, col: e.col, reason: "row_not_found" });
        continue;
      }
      const schema = sheet.column(e.col);
      if (!schema) {
        conflicts.push({ rowKey: e.rowKey, col: e.col, reason: "column_not_found" });
        continue;
      }
      if (sheet.isProtectedColumn(e.col)) {
        conflicts.push({ rowKey: e.rowKey, col: e.col, reason: "read_only_column" });
        continue;
      }
      const coerced = coerceValue(schema, e.value, { ...this.coerceOptions(sheet, schema, row), ...(e.fileValue === true ? { fileValues: true } : {}) });
      if (!coerced.ok) {
        conflicts.push({ rowKey: e.rowKey, col: e.col, reason: "invalid_value" });
        continue;
      }
      const value = coerced.value;
      const targets = sheet.isParentColumn(e.col) ? sheet.group(row.parentKey) : [row];
      const changing = targets.filter((t) => !sameCellValue(current(t, e.col), value));
      // 既に同じ値（null と空文字は同じ）なら何もしない（conflict にもしない）
      if (changing.length === 0) continue;
      if (editing && editing.col === e.col && targets.some((t) => t.rowKey === editing.rowKey)) {
        conflicts.push({ rowKey: e.rowKey, col: e.col, reason: "user_editing" });
        continue;
      }
      if (base !== undefined && targets.some((t) => sheet.cellRevision(t, e.col) > base)) {
        conflicts.push({ rowKey: e.rowKey, col: e.col, reason: "changed_since_read" });
        continue;
      }
      for (const t of changing) {
        const planned: PlannedOp = { op: { kind: "set", rowKey: t.rowKey, col: e.col, value, prev: current(t, e.col) } };
        // セル固有の根拠。親の列を同じ親の全行に反映するときは、その全行に同じ根拠を付ける
        if (typeof e.reason === "string" && e.reason !== "") planned.reason = e.reason;
        ops.push(planned);
        let m = pending.get(t);
        if (!m) pending.set(t, (m = new Map()));
        m.set(e.col, value);
      }
    }
    return ops;
  }

  private compileRule(sheet: Sheet, col: string, rv: RuleValue): CompiledRule {
    if (!sheet.hasColumn(col)) throw columnNotFound(col, sheet.name);
    if (sheet.isProtectedColumn(col)) {
      throw new StoreError("read_only_column", `Column ${col} cannot be changed (key column, child ID column or read-only)`, { column: col });
    }
    if ("const" in rv) {
      const v = rv.const;
      return { col, kind: "const", evaluate: () => ({ kind: "value", value: v }) };
    }
    if ("copyFrom" in rv) {
      const src = rv.copyFrom;
      if (!sheet.hasColumn(src)) throw columnNotFound(src, sheet.name);
      return { col, kind: "copyFrom", evaluate: (row) => ({ kind: "value", value: sheet.finalValue(row, src) }) };
    }
    if ("phase" in rv) return this.compilePhase(sheet, col, rv.phase);
    if ("classify" in rv) return this.compileClassify(sheet, col, rv.classify);
    if ("replace" in rv) return this.compileReplace(sheet, col, rv.replace);
    if (!("lookup" in rv) || rv.lookup === null || typeof rv.lookup !== "object") {
      throw new StoreError("invalid_args", `The rule for column ${col} must be one of const, copyFrom, lookup, phase, classify or replace`, { column: col });
    }
    const lk = rv.lookup;
    const [matchCols, targetCols] = optionalPairColumns(lk.matchCol, lk.targetMatchCol, "matchCol", "targetMatchCol");
    const target = this.getSheet(lk.sheet);
    if (!target.hasColumn(lk.sourceCol)) throw columnNotFound(lk.sourceCol, target.name);
    const { sheet: _sheet, matchCol: _matchCol, targetMatchCol: _targetMatchCol, sourceCol, normalize, dictionaries, ...conditions } = lk;
    // 参照元が親の列なら、同じ親の複数の行（子行）は同じ値なので 1 件として数える
    const matcher = compileMatcher(
      sheet,
      target,
      { cols: matchCols, targetCols, normalize: normalize ?? [], conditions, targetByParent: target.isParentColumn(sourceCol), aliases: this.aliasRules(dictionaries ?? []) },
      (n) => this.getSheet(n),
    );
    let prepared: Map<RowState, RowMatch> | null = null;
    return {
      col,
      kind: "lookup",
      prepare: (rows) => {
        prepared = matcher.matchRows(rows);
      },
      evaluate: (row) => {
        // どれか 1 列でも空なら突合しない（unmatched）
        const m = prepared?.get(row) ?? matcher.matchRows([row]).get(row);
        if (m === undefined || m.kind === "unmatched") return { kind: "unmatched" };
        if (m.kind === "ambiguous") {
          // 候補が複数でも、写す値が 1 つ（空は除く）なら決まる（同じ作業指示の日報の行がどれも NOISE、など）
          const values = new Map<string, CellValue>();
          for (const id of m.ids) {
            const v = target.finalValue(matcher.targetRow(id), sourceCol);
            if (!isBlank(v)) values.set(String(v), v);
          }
          return values.size === 1 ? { kind: "value", value: [...values.values()][0]! } : values.size === 0 ? { kind: "unmatched" } : { kind: "ambiguous" };
        }
        // 相手の値が空なら、決まらなかったものとして今の値を残す（空で上書きしない）
        const value = target.finalValue(matcher.targetRow(m.id), sourceCol);
        return isBlank(value) ? { kind: "unmatched" } : { kind: "value", value };
      },
    };
  }

  /** 言葉 → コードの辞書で、文からコードを決める */
  private compileClassify(sheet: Sheet, col: string, c: Extract<RuleValue, { classify: unknown }>["classify"]): CompiledRule {
    if (c === null || typeof c !== "object") throw new StoreError("invalid_args", `The classify rule for column ${col} must be an object`, { column: col });
    const textCols = columnList(c.textCol, "textCol");
    for (const t of textCols) if (!sheet.hasColumn(t)) throw columnNotFound(t, sheet.name);
    if (c.scopeCol !== undefined && !sheet.hasColumn(c.scopeCol)) throw columnNotFound(c.scopeCol, sheet.name);
    if (typeof c.field !== "string" || c.field.trim() === "") throw new StoreError("invalid_args", `Give the field (for example PROBLEM) in the classify rule for column ${col}`, { column: col });
    const rules = this.codeRules(c.dictionary);
    const scopeCol = c.scopeCol;
    return {
      col,
      kind: "classify",
      evaluate: (row) => {
        const text = textCols.map((t) => String(sheet.finalValue(row, t) ?? "")).join(" ");
        const scope = scopeCol === undefined ? null : String(sheet.finalValue(row, scopeCol) ?? "");
        const r = classifyText(rules, text, c.field, scope);
        if (r.kind === "code") return { kind: "value", value: r.code };
        if (r.kind === "ambiguous") return { kind: "ambiguous" };
        return { kind: "unmatched" };
      },
    };
  }

  /** 値の置き換えの辞書で、列の値を正しい値にする */
  private compileReplace(sheet: Sheet, col: string, c: Extract<RuleValue, { replace: unknown }>["replace"]): CompiledRule {
    if (c === null || typeof c !== "object") throw new StoreError("invalid_args", `The replace rule for column ${col} must be an object`, { column: col });
    const from = c.fromCol ?? col;
    if (!sheet.hasColumn(from)) throw columnNotFound(from, sheet.name);
    const rules = this.valueRules(c.dictionary);
    return {
      col,
      kind: "replace",
      evaluate: (row) => {
        const v = sheet.finalValue(row, from);
        if (v === null || v === undefined || v === "") return { kind: "unmatched" };
        const r = replaceValue(rules, col, String(v));
        if (r.kind === "value") return { kind: "value", value: r.value };
        if (r.kind === "ambiguous") return { kind: "ambiguous" };
        return { kind: "unmatched" };
      },
    };
  }

  /**
   * 行の時期で値を選ぶ。終わりの日が asOf 以前なら past、始まりの日が asOf 以前なら inProgress、どれかの日付（予定の日を含む）があれば future。
   * 日付が無い行と、newRowsOnly（既定）のときの今ある行は変えない
   */
  private compilePhase(sheet: Sheet, col: string, ph: Extract<RuleValue, { phase: unknown }>["phase"]): CompiledRule {
    if (ph === null || typeof ph !== "object") throw new StoreError("invalid_args", `The phase rule for column ${col} must be an object`, { column: col });
    if (ph.finish === undefined && ph.start === undefined && ph.planned === undefined) {
      throw new StoreError("invalid_args", `The phase rule for column ${col} needs finish, start or planned (a date column)`, { column: col });
    }
    for (const c of [ph.finish, ph.start, ph.planned]) if (c !== undefined && !sheet.hasColumn(c)) throw columnNotFound(c, sheet.name);
    if (ph.past === undefined) throw new StoreError("invalid_args", `The phase rule for column ${col} needs past`, { column: col });
    const asOf = ph.asOf ?? localDay(this.now());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new StoreError("invalid_args", `asOf must be a date (YYYY-MM-DD): ${asOf}`, { column: col });
    const newOnly = ph.newRowsOnly !== false;
    const { finish, start, planned, past, inProgress, future } = ph;
    return {
      col,
      kind: "phase",
      asOf,
      evaluate: (row) => {
        if (newOnly && row.added === null) return { kind: "unmatched", tag: "existing" };
        const f = finish === undefined ? null : dayOf(sheet.finalValue(row, finish));
        const s = start === undefined ? null : dayOf(sheet.finalValue(row, start));
        if (f !== null && f <= asOf) return { kind: "value", value: past, tag: "past" };
        if (s !== null && s <= asOf) return { kind: "value", value: inProgress, tag: "inProgress" };
        const p = planned === undefined ? null : dayOf(sheet.finalValue(row, planned));
        if (f !== null || s !== null || p !== null) return { kind: "value", value: future, tag: "future" };
        return { kind: "unmatched", tag: "noDate" };
      },
    };
  }

  /** 親行の追加。行キーはキー列の値から作る（キー列が無いシートは new~<連番>）。行キーを決められない行の conflict は #<入力の位置> */
  private planParentRow(
    sheet: Sheet,
    values: Readonly<Record<string, CellValue>>,
    index: number,
    pendingKeys: ReadonlySet<string>,
    base: number | undefined,
    fileValues = false,
  ): RowPlan {
    const where = `#${index}`;
    const out: Record<string, CellValue> = {};
    for (const [col, v] of Object.entries(values)) {
      const schema = sheet.column(col);
      if (!schema) return { conflict: { rowKey: where, col, reason: "column_not_found" } };
      const c = coerceValue(schema, v, { ...this.coerceOptions(sheet, schema), ...(fileValues ? { fileValues: true } : {}) });
      // 親の行に子の列の値は入れられない（子の行として追加する）
      if (!c.ok || (schema.child && !isBlank(c.value))) return { conflict: { rowKey: where, col, reason: "invalid_value" } };
      // 読み取り専用の列（キー列を除く）は新しい行でも Maximo が決めるので値を入れさせない
      if (schema.readOnly && !sheet.meta.keyColumns.includes(col) && !isBlank(c.value)) {
        return { conflict: { rowKey: where, col, reason: "read_only_column" } };
      }
      out[col] = c.value;
    }
    const keys = sheet.meta.keyColumns;
    let rowKey: string;
    if (keys.length === 0) {
      do rowKey = makeParentKey([`${NEW_CHILD_PREFIX}${sheet.newRowSeq++}`]);
      while (sheet.row(rowKey) || pendingKeys.has(rowKey));
    } else {
      const blank = keys.find((k) => isBlank(out[k]));
      if (blank !== undefined) return { conflict: { rowKey: where, col: blank, reason: "invalid_value" } };
      rowKey = makeParentKey(keys.map((k) => out[k] ?? null));
      if (sheet.row(rowKey) || sheet.group(rowKey).length > 0 || pendingKeys.has(rowKey)) {
        return { conflict: { rowKey, col: keys[0] ?? "", reason: "invalid_value" } };
      }
    }
    // 読んだ後にシートを読み込み直した・同じキーの行が増減した
    if (base !== undefined && sheet.groupRevision(rowKey) > base) return { conflict: { rowKey, col: "", reason: "changed_since_read" } };
    return { op: { kind: "addRow", rowKey, parentKey: rowKey, childName: null, values: out } };
  }

  /** 子行の追加。親の列は親の現在の値をコピーし、入力で違う値を指定したら invalid_value にする */
  private planChildRow(
    sheet: Sheet,
    parent: RowState,
    values: Readonly<Record<string, CellValue>>,
    index: number,
    childNameOpt: string | undefined,
    fileValues = false,
  ): RowPlan {
    const where = `#${index}`;
    let childName = childNameOpt ?? parent.childName;
    if (childName === null) {
      const names = sheet.childNames();
      const used = new Set<string>();
      for (const c of Object.keys(values)) {
        const child = sheet.column(c)?.child;
        if (child) used.add(child);
      }
      const only = names.length === 1 ? names[0] : used.size === 1 ? Array.from(used)[0] : undefined;
      if (only === undefined) return { conflict: { rowKey: where, col: "", reason: "invalid_value" } };
      childName = only;
    }
    const out: Record<string, CellValue> = {};
    for (const c of sheet.meta.columns) if (!c.child) out[c.name] = sheet.finalValue(parent, c.name);
    for (const [col, v] of Object.entries(values)) {
      const schema = sheet.column(col);
      if (!schema) return { conflict: { rowKey: where, col, reason: "column_not_found" } };
      const c = coerceValue(schema, v, { ...this.coerceOptions(sheet, schema, schema.child ? undefined : parent), ...(fileValues ? { fileValues: true } : {}) });
      if (!c.ok) return { conflict: { rowKey: where, col, reason: "invalid_value" } };
      if (!schema.child) {
        // 親の列は親の現在の値と同じでなければならない（null と空文字は同じ）
        if (!sameCellValue(c.value, out[col] ?? null)) return { conflict: { rowKey: where, col, reason: "invalid_value" } };
      } else if (schema.child !== childName) {
        if (!isBlank(c.value)) return { conflict: { rowKey: where, col, reason: "invalid_value" } };
      } else if (sheet.isProtectedColumn(col) && !isBlank(c.value)) {
        // 子の ID 列・読み取り専用の子の列は Maximo が決める
        return { conflict: { rowKey: where, col, reason: "read_only_column" } };
      } else {
        out[col] = c.value;
      }
    }
    let rowKey: string;
    do rowKey = makeChildRowKey(parent.parentKey, childName, `${NEW_CHILD_PREFIX}${sheet.newRowSeq++}`);
    while (sheet.row(rowKey));
    return { op: { kind: "addRow", rowKey, parentKey: parent.parentKey, childName, values: out } };
  }

  private commit(sheet: Sheet, opts: EditOptions, planned: PlannedOp[], kind: ChangeKind): string {
    const revision = ++this._revision;
    const batchId = `b${++this.batchSeq}-${randomHex(3)}`;
    // 印・overlay・操作は取り消しで参照を使い回すので凍結する
    const mark: RowMark = Object.freeze({ batchId, author: opts.author, revision });
    const ops = planned.map((p) => freezeOp(p.op));
    const states: BatchOpState[] = planned.map(({ reason }, i): BatchOpState => {
      const op = ops[i] as OverlayOp;
      switch (op.kind) {
        case "set": {
          const row = mustRow(sheet, op.rowKey);
          const prevEntry = row.cells?.get(op.col) ?? null;
          const withReason = reason !== undefined ? { reason } : {};
          sheet.setCell(row, op.col, Object.freeze({ value: op.value, ...mark, ...withReason }), revision);
          return { op, prevEntry, reverted: false, ...withReason };
        }
        case "addRow":
          sheet.insertAdded(Sheet.newAddedRow({ rowKey: op.rowKey, parentKey: op.parentKey, childName: op.childName, values: op.values }, mark), revision);
          return { op, reverted: false };
        case "deleteRow":
          sheet.setDeleted(mustRow(sheet, op.rowKey), mark, revision);
          return { op, reverted: false };
      }
    });
    const record: BatchRecord = { batchId, author: opts.author, createdAt: this.now(), sheet: sheet.name, ops: Object.freeze(ops) as OverlayOp[], undone: false };
    if (opts.reason !== undefined) record.reason = opts.reason;
    const entry: BatchEntry = { record, sheetId: sheet.id, revision, ops: states };
    this.batchList.push(entry);
    this.batchMap.set(batchId, entry);
    this.emit({ revision, sheet: sheet.name, kind, batchId });
    return batchId;
  }

  /** 取り消せるかの検査（変更しない）。取り消せなければ conflict を返す */
  private checkRevert(sheet: Sheet, batchId: string, op: OverlayOp, editing: EditingCell | null): ConflictInfo | null {
    switch (op.kind) {
      case "set": {
        const row = sheet.row(op.rowKey);
        if (!row) return { rowKey: op.rowKey, col: op.col, reason: "row_not_found" };
        const cur = row.cells?.get(op.col);
        if (!cur || cur.batchId !== batchId) return { rowKey: op.rowKey, col: op.col, reason: "changed_since_read" };
        if (editing && editing.rowKey === op.rowKey && editing.col === op.col) return { rowKey: op.rowKey, col: op.col, reason: "user_editing" };
        return null;
      }
      case "addRow": {
        const row = sheet.row(op.rowKey);
        if (!row || row.added?.batchId !== batchId) return { rowKey: op.rowKey, col: "", reason: "row_not_found" };
        // 後から削除・変更された行、子が追加された親行は消さない
        const hasChildren = row.childName === null && sheet.group(row.parentKey).some((r) => r !== row);
        if (row.deleted || row.cells || hasChildren) return { rowKey: op.rowKey, col: "", reason: "changed_since_read" };
        if (editing && editing.rowKey === op.rowKey) return { rowKey: op.rowKey, col: editing.col, reason: "user_editing" };
        return null;
      }
      case "deleteRow": {
        const row = sheet.row(op.rowKey);
        if (!row) return { rowKey: op.rowKey, col: "", reason: "row_not_found" };
        if (row.deleted?.batchId !== batchId) return { rowKey: op.rowKey, col: "", reason: "changed_since_read" };
        return null;
      }
    }
  }

  /**
   * 親の列の変更を「同じ親・同じ列」の組にまとめ、1 件でも取り消せない組は全部を conflict にする。
   * 取り消せる組でも、このバッチの後に追加した同じ親の行（追加時に変更後の値を写した子行など）の値が
   * 取り消した後の値（バッチ前の値）と違えば、組ごと残す。
   * バッチの時点からあった行でバッチが変えなかった行は、取り消してもバッチ前の状態に戻るだけなので見ない。
   */
  private keepParentGroupsTogether(
    sheet: Sheet,
    ops: readonly BatchOpState[],
    batchRevision: number,
    order: readonly number[],
    conflictAt: Map<number, ConflictInfo>,
  ): void {
    const groups = new Map<string, { parentKey: string; col: string; idxs: number[] }>();
    for (const i of order) {
      const op = ops[i]?.op;
      if (op?.kind !== "set" || !sheet.isParentColumn(op.col)) continue;
      const row = sheet.row(op.rowKey);
      if (!row) continue;
      const id = JSON.stringify([row.parentKey, op.col]);
      const g = groups.get(id);
      if (g) g.idxs.push(i);
      else groups.set(id, { parentKey: row.parentKey, col: op.col, idxs: [i] });
    }
    for (const { parentKey, col, idxs } of groups.values()) {
      let reason = idxs.map((i) => conflictAt.get(i)?.reason).find((r) => r !== undefined);
      if (reason === undefined) {
        // order は新しい順なので末尾がこの組で最も古い操作。その prev がバッチ前の値
        const oldest = ops[idxs[idxs.length - 1] ?? -1]?.op;
        const before = oldest?.kind === "set" ? oldest.prev : null;
        const covered = new Set(idxs.map((i) => ops[i]?.op.rowKey));
        const addedLater = (r: RowState) => r.added !== null && r.added.revision > batchRevision && !covered.has(r.rowKey);
        if (sheet.group(parentKey).some((r) => addedLater(r) && !sameCellValue(sheet.finalValue(r, col), before))) {
          reason = "changed_since_read";
        }
      }
      if (reason === undefined) continue;
      for (const i of idxs) {
        const op = ops[i]?.op;
        if (op && !conflictAt.has(i)) conflictAt.set(i, { rowKey: op.rowKey, col, reason });
      }
    }
  }

  /** checkRevert を通った操作を取り消す */
  private doRevert(sheet: Sheet, st: BatchOpState, revision: number): void {
    const op = st.op;
    const row = mustRow(sheet, op.rowKey);
    switch (op.kind) {
      case "set":
        sheet.setCell(row, op.col, st.prevEntry ?? null, revision);
        return;
      case "addRow":
        sheet.removeAdded(row, revision);
        return;
      case "deleteRow":
        sheet.setDeleted(row, null, revision);
        return;
    }
  }

  // ---------------------------------------------------------------------------
  // 読み取り
  // ---------------------------------------------------------------------------

  queryRows(sheetName: string, opts: QueryRowsOptions = {}): QueryRowsResult {
    const sheet = this.getSheet(sheetName);
    const view = opts.view ?? "final";
    if (view !== "final" && view !== "base" && view !== "diff") {
      throw new StoreError("invalid_args", "view must be one of final, base or diff", { view });
    }
    const limit = checkLimit(opts.limit, DEFAULT_LIMIT);
    const predicate = compileFilters(opts.filter ?? [], (c) => sheet.hasColumn(c));
    const columns = opts.columns ?? defaultColumns(sheet);
    for (const c of columns) if (!sheet.hasColumn(c)) throw columnNotFound(c, sheet.name);
    const matched = sheet.viewRows(view).filter((r) => predicate((c) => sheet.viewValue(r, c, view)));
    const { page, nextCursor } = paginate(matched, opts.cursor, limit);
    const rows = page.map((r) => {
      const values: Record<string, CellValue> = {};
      for (const c of columns) values[c] = sheet.viewValue(r, c, view);
      const out: QueryRow = { rowKey: r.rowKey, values };
      if (view === "diff") {
        const s = sheet.rowStatus(r);
        if (s !== null) out.status = s;
        if (s === "changed") out.changedColumns = sheet.changedColumns(r);
      }
      return out;
    });
    return { columns: [...columns], rows, nextCursor, revision: this._revision, total: matched.length };
  }

  /**
   * 別のシート（取り込んだファイルなど）の行から、追加する行の値を作る（add_rows の from）。値は LLM を通らない。
   * columns は「追加先の列 → 元のシートの列」。filter は元のシートの最終ビューに当てる。親の行（1 行に 1 件）だけを返す。
   * 元のシートが子の行を持つなら、同じ親の子の行は 1 件にまとめず、そのまま返す（追加先で同じキーは衝突として返る）
   */
  rowsFrom(
    sourceName: string,
    columns: Readonly<Record<string, string>>,
    filter: readonly TypedFilter[] = [],
    max = 200,
    constants: Readonly<Record<string, CellValue>> = {},
  ): Record<string, CellValue>[] {
    const source = this.getSheet(sourceName);
    const pairs = Object.entries(columns);
    if (pairs.length === 0) throw new StoreError("invalid_args", "from.columns needs at least one column");
    for (const [, src] of pairs) if (!source.hasColumn(src)) throw columnNotFound(src, source.name);
    const predicate = compileFilters(filter, (c) => source.hasColumn(c));
    const matched = source.viewRows("final").filter((r) => predicate((c) => source.finalValue(r, c)));
    if (matched.length > max) {
      throw new StoreError("invalid_args", `${matched.length} rows of ${source.name} match; add up to ${max} at a time (narrow from.filter)`, { matched: matched.length, max });
    }
    return matched.map((r) => {
      const values: Record<string, CellValue> = { ...constants };
      for (const [target, src] of pairs) values[target] = source.finalValue(r, src);
      return values;
    });
  }

  /**
   * 別のシートの行から、このシートの子行を作る計画（add_rows の from に parent を付けたとき）。行のデータは AI を通らない。
   * - parent: このシートの親の列 → 元のシートの列。値が 1 つの親に決まる元の行だけを使う
   * - columns: 子の列 → 元のシートの列。values: すべての子行に入れる定数
   * - 写す列がすべて空の元の行は使わない。同じ親で同じ値の行は 1 行にまとめ、親にすでに同じ値の子行があれば足さない
   * - onePerParent: 親ごとに 1 行まで。元の行で値が分かれた親（split）と、values が同じ子行に違う値がすでにある親（differs）は足さない
   */
  childRowsFrom(sheetName: string, spec: ChildRowsFromSpec): { groups: Array<{ parentRowKey: string; rows: Record<string, CellValue>[] }>; stats: ChildRowsFromStats } {
    const sheet = this.getSheet(sheetName);
    const source = this.getSheet(spec.sheet);
    const parentPairs = Object.entries(spec.parent);
    const pairs = Object.entries(spec.columns);
    const constants = spec.values ?? {};
    if (parentPairs.length === 0) throw new StoreError("invalid_args", "from.parent needs at least one column");
    if (pairs.length === 0) throw new StoreError("invalid_args", "from.columns needs at least one column");
    for (const [, src] of [...parentPairs, ...pairs]) if (!source.hasColumn(src)) throw columnNotFound(src, source.name);
    for (const [col] of parentPairs) {
      const schema = sheet.column(col);
      if (!schema) throw columnNotFound(col, sheet.name);
      if (schema.child) throw new StoreError("invalid_args", `from.parent needs parent columns of ${sheet.name}; ${col} is a child column`, { col });
    }
    const childNames = new Set<string>();
    for (const col of [...pairs.map(([c]) => c), ...Object.keys(constants)]) {
      const schema = sheet.column(col);
      if (!schema) throw columnNotFound(col, sheet.name);
      if (!schema.child) throw new StoreError("invalid_args", `from.columns and from.values need child columns of ${sheet.name} (such as FAILUREREPORT.FAILURECODE) when from.parent is given; ${col} is a parent column`, { col });
      childNames.add(schema.child);
    }
    if (childNames.size !== 1) throw new StoreError("invalid_args", "from.columns and from.values must be columns of one child object", { childNames: [...childNames] });
    const childName = [...childNames][0]!;

    // 列の型に合わせてから比べる（"148700" と 148700、null と空文字は同じ値）
    const norm = (col: string, v: CellValue): CellValue => {
      const schema = sheet.column(col)!;
      const c = coerceValue(schema, v, this.coerceOptions(sheet, schema));
      const out = c.ok ? c.value : typeof v === "string" ? v.trim() : v;
      return isBlank(out) ? null : out;
    };
    const keyOf = (vals: CellValue[]) => JSON.stringify(vals.map((v) => (v === null ? null : String(v))));

    // このシートの親（削除の印の無い親）を、parent の列の値で引けるようにする
    const parents = new Map<string, string[]>();
    const firstRowOf = new Map<string, RowState>();
    for (const r of sheet.viewRows("final")) {
      if (firstRowOf.has(r.parentKey)) continue;
      firstRowOf.set(r.parentKey, r);
      if (sheet.group(r.parentKey).some((x) => x.childName === null && x.deleted !== null)) continue;
      const k = keyOf(parentPairs.map(([col]) => norm(col, sheet.finalValue(r, col))));
      parents.set(k, [...(parents.get(k) ?? []), r.parentKey]);
    }

    const stats: ChildRowsFromStats = { sourceRows: 0, noValue: 0, noParent: 0, parentNotFound: 0, parentAmbiguous: 0, parents: 0, added: 0, alreadyThere: 0, split: 0, differs: 0 };
    const notFoundSamples: string[] = [];
    const splitSamples: string[] = [];
    const differsSamples: string[] = [];
    // 親キー → 写す値の組（同じ組は 1 つ）
    const wanted = new Map<string, Map<string, Record<string, CellValue>>>();
    const predicate = compileFilters(spec.filter ?? [], (c) => source.hasColumn(c));
    for (const r of source.viewRows("final")) {
      if (!predicate((c) => source.finalValue(r, c))) continue;
      stats.sourceRows++;
      const vals: Record<string, CellValue> = {};
      for (const [col, src] of pairs) vals[col] = norm(col, source.finalValue(r, src));
      if (pairs.every(([col]) => vals[col] === null)) {
        stats.noValue++;
        continue;
      }
      const pv = parentPairs.map(([col, src]) => norm(col, source.finalValue(r, src)));
      if (pv.some((v) => v === null)) {
        stats.noParent++;
        continue;
      }
      const found = parents.get(keyOf(pv)) ?? [];
      if (found.length === 0) {
        stats.parentNotFound++;
        if (notFoundSamples.length < 10) notFoundSamples.push(pv.map(String).join("|"));
        continue;
      }
      if (found.length > 1) {
        stats.parentAmbiguous++;
        continue;
      }
      for (const [col, v] of Object.entries(constants)) vals[col] = norm(col, v);
      const byValue = wanted.get(found[0]!) ?? new Map<string, Record<string, CellValue>>();
      byValue.set(keyOf(Object.keys(vals).sort().map((c) => vals[c] ?? null)), vals);
      wanted.set(found[0]!, byValue);
    }

    const groups: Array<{ parentRowKey: string; rows: Record<string, CellValue>[] }> = [];
    const constantCols = Object.keys(constants);
    const same = (x: RowState, vals: Record<string, CellValue>, cols: string[]) => cols.every((c) => sameCellValue(norm(c, sheet.finalValue(x, c)), vals[c] ?? null));
    for (const [parentKey, byValue] of wanted) {
      stats.parents++;
      const existing = sheet.group(parentKey).filter((x) => x.childName === childName && x.deleted === null);
      let candidates = [...byValue.values()];
      if (spec.onePerParent === true) {
        if (candidates.length > 1) {
          stats.split++;
          if (splitSamples.length < 10) splitSamples.push(parentKey);
          continue;
        }
        const slot = existing.filter((x) => same(x, candidates[0]!, constantCols));
        if (slot.length > 0) {
          if (slot.some((x) => same(x, candidates[0]!, Object.keys(candidates[0]!)))) stats.alreadyThere++;
          else {
            stats.differs++;
            if (differsSamples.length < 10) differsSamples.push(parentKey);
          }
          continue;
        }
      }
      candidates = candidates.filter((vals) => {
        const there = existing.some((x) => same(x, vals, Object.keys(vals)));
        if (there) stats.alreadyThere++;
        return !there;
      });
      if (candidates.length === 0) continue;
      stats.added += candidates.length;
      groups.push({ parentRowKey: firstRowOf.get(parentKey)!.rowKey, rows: candidates });
    }
    if (notFoundSamples.length > 0) stats.parentNotFoundSamples = notFoundSamples;
    if (splitSamples.length > 0) stats.splitSamples = splitSamples;
    if (differsSamples.length > 0) stats.differsSamples = differsSamples;
    return { groups, stats };
  }

  /** 最終ビューを列の値でグループ化して件数を数える。null と空文字は同じグループ（null）にする */
  aggregate(sheetName: string, opts: AggregateOptions): AggregateResult {
    const sheet = this.getSheet(sheetName);
    if (opts.groupBy.length === 0) throw new StoreError("invalid_args", "Give at least one column in groupBy");
    for (const c of opts.groupBy) if (!sheet.hasColumn(c)) throw columnNotFound(c, sheet.name);
    const limit = checkLimit(opts.limit, DEFAULT_LIMIT);
    const predicate = compileFilters(opts.filter ?? [], (c) => sheet.hasColumn(c));
    const groups = new Map<string, { key: Record<string, CellValue>; count: number }>();
    for (const r of sheet.viewRows("final")) {
      if (!predicate((c) => sheet.finalValue(r, c))) continue;
      const vals = opts.groupBy.map((c) => {
        const v = sheet.finalValue(r, c);
        return v === "" ? null : v;
      });
      const id = JSON.stringify(vals);
      const g = groups.get(id);
      if (g) {
        g.count++;
      } else {
        const key: Record<string, CellValue> = {};
        opts.groupBy.forEach((c, i) => (key[c] = vals[i] ?? null));
        groups.set(id, { key, count: 1 });
      }
    }
    const sorted = Array.from(groups.entries())
      .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([, g]) => g);
    return { groups: sorted.slice(0, limit), totalGroups: sorted.length, revision: this._revision };
  }

  /**
   * 2 つのシートの最終ビューを突合する（条件は matcher.ts。決まりは AI、照合はここ）。
   * - 等しさの突合列は単一列か複合キー（同じ順・同じ個数の列の配列）。contains か dateWithin があれば省ける。
   * - キーが空（null・空文字・正規化後に空。複合キーはどれか 1 列でも空）の行は一致させず、その側の unmatched に数える。
   * - 右側の候補が複数あれば ambiguous。
   * - 条件に使う列がすべて親の列なら、同じ親の複数の行（子行）は 1 件として数える（左右それぞれ）。
   * - サンプルの key は、条件に使った左側の値（正規化と置き換えの後）を " | " で連結した文字列。
   */
  matchSheets(
    leftName: string,
    rightName: string,
    leftCol: string | readonly string[] | undefined,
    rightCol: string | readonly string[] | undefined,
    normalize: readonly NormalizeOption[],
    sampleSize: number,
    extra: MatchConditions & { leftFilter?: TypedFilter[] } = {},
  ): MatchSummary {
    if (!Number.isSafeInteger(sampleSize) || sampleSize < 0) {
      throw new StoreError("invalid_args", "sampleSize must be an integer of 0 or more", { sampleSize });
    }
    const detail = this.matchDetail(leftName, rightName, leftCol, rightCol, normalize, extra);
    const summary: MatchSummary = {
      matched: 0,
      unmatchedLeft: 0,
      unmatchedRight: 0,
      ambiguous: 0,
      samples: { matched: [], unmatchedLeft: [], unmatchedRight: [], ambiguous: [] },
    };
    const hit = new Set<string>();
    for (const { rowKey, match: m } of detail.rows) {
      if (m.kind === "unmatched") {
        summary.unmatchedLeft++;
        if (summary.samples.unmatchedLeft.length < sampleSize) summary.samples.unmatchedLeft.push({ rowKey, key: m.label });
      } else if (m.kind === "matched") {
        hit.add(m.id);
        summary.matched++;
        if (m.byGroup) summary.matchedByGroup = (summary.matchedByGroup ?? 0) + 1;
        if (m.byAbove) summary.matchedByAbove = (summary.matchedByAbove ?? 0) + 1;
        if (summary.samples.matched.length < sampleSize) summary.samples.matched.push({ leftRowKey: rowKey, rightRowKey: detail.targetRowKey(m.id), key: m.label });
      } else {
        for (const id of m.ids) hit.add(id);
        summary.ambiguous++;
        if (summary.samples.ambiguous.length < sampleSize) {
          summary.samples.ambiguous.push({ leftRowKey: rowKey, key: m.label, candidates: m.ids.slice(0, MAX_CANDIDATES).map(detail.targetRowKey) });
        }
      }
    }
    for (const id of detail.targetIds) {
      if (hit.has(id)) continue;
      summary.unmatchedRight++;
      if (summary.samples.unmatchedRight.length < sampleSize) summary.samples.unmatchedRight.push({ rowKey: detail.targetRowKey(id), key: detail.targetLabel(id) });
    }
    return summary;
  }

  /** 照合の行ごとの結果（作業画面の「照合先」の列と、match_sheets の件数の元） */
  matchDetail(
    leftName: string,
    rightName: string,
    leftCol: string | readonly string[] | undefined,
    rightCol: string | readonly string[] | undefined,
    normalize: readonly NormalizeOption[],
    extra: MatchConditions & { leftFilter?: TypedFilter[] } = {},
  ): MatchDetail {
    const left = this.getSheet(leftName);
    const right = this.getSheet(rightName);
    const [leftCols, rightCols] = optionalPairColumns(leftCol, rightCol, "leftCol", "rightCol");
    const { leftFilter, dictionaries, ...conditions } = extra;
    const { contains, dateWithin } = conditions;
    const usedLeft = [...leftCols, ...(contains ? [contains.col] : []), ...(dateWithin ? [dateWithin.col] : [])];
    const usedRight = [
      ...rightCols,
      ...(contains ? [contains.targetCol] : []),
      ...(dateWithin ? [dateWithin.targetStart, ...(dateWithin.targetEnd ? [dateWithin.targetEnd] : [])] : []),
    ];
    const byParent = (sheet: Sheet, cols: readonly string[]) => cols.length > 0 && cols.every((c) => sheet.hasColumn(c) && sheet.isParentColumn(c));
    const matcher = compileMatcher(
      left,
      right,
      { cols: leftCols, targetCols: rightCols, normalize, conditions, targetByParent: byParent(right, usedRight), aliases: this.aliasRules(dictionaries ?? []) },
      (n) => this.getSheet(n),
    );
    const leftPredicate = compileFilters(leftFilter ?? [], (c) => left.hasColumn(c));
    const leftByParent = byParent(left, usedLeft);
    const seen = new Set<string>();
    const leftRows: RowState[] = [];
    for (const r of left.viewRows("final")) {
      if (!leftPredicate((c) => left.finalValue(r, c))) continue;
      const id = leftByParent ? r.parentKey : r.rowKey;
      if (seen.has(id)) continue;
      seen.add(id);
      leftRows.push(r);
    }
    const matched = matcher.matchRows(leftRows);
    return {
      rows: leftRows.map((r) => ({ rowKey: r.rowKey, match: matched.get(r) as RowMatch })),
      targetIds: matcher.targetIds,
      targetRowKey: (id) => matcher.targetRow(id).rowKey,
      targetLabel: (id) => matcher.targetLabel(id),
      byParent: leftByParent,
    };
  }

  /**
   * 開いている辞書のシートの呼び名（保存前の変更も含む、画面に見えているとおり）。
   * 名前は辞書の名前かシートの名前。開いていなければ invalid_args（ツールは先に開いてから呼ぶ）
   */
  aliasRules(names: readonly string[]): CompiledAlias[] {
    const out: CompiledAlias[] = [];
    for (const name of names) out.push(...compileAliases(this.dictionaryEntries(name, "alias")).rules);
    return out;
  }

  /** 開いている言葉 → コードの辞書の項目 */
  codeRules(name: string): CompiledCode[] {
    return compileCodes(this.dictionaryEntries(name, "code")).rules;
  }

  /** 開いている値の置き換えの辞書の項目 */
  valueRules(name: string): CompiledValue[] {
    return compileValues(this.dictionaryEntries(name, "value")).rules;
  }

  /**
   * 開いている辞書の、使えない項目（正規表現の誤り・要る欄が空など）。AI に結果で伝え、直させる。
   * 辞書でないシート・開いていない辞書は空
   */
  dictionaryProblems(name: string): Array<{ rowKey: string; find: string; problem: string; detail?: string }> {
    const sheet = this.dictionarySheet(name);
    if (sheet === null || sheet.meta.source.kind !== "dictionary") return [];
    const kind = sheet.meta.source.dictKind;
    const entries = this.dictionaryEntries(name, kind);
    const problems = kind === "code" ? compileCodes(entries).problems : kind === "value" ? compileValues(entries).problems : compileAliases(entries).problems;
    const findOf = new Map(entries.map((e) => [e.id, e.find]));
    return problems.map((p) => ({ rowKey: p.id, find: findOf.get(p.id) ?? "", problem: p.problem.code, ...(p.problem.detail !== undefined ? { detail: p.problem.detail } : {}) }));
  }

  /** 辞書のシートの項目（ID は行キー）。開いていない・種類が違えば invalid_args */
  private dictionaryEntries(name: string, kind: "alias" | "code" | "value") {
    const sheet = this.dictionarySheet(name);
    if (sheet === null) throw new StoreError("invalid_args", `The dictionary ${name} is not open in the work screen. Open it with open_dictionary first`, { dictionary: name });
    const src = sheet.meta.source;
    const actual = src.kind === "dictionary" ? src.dictKind : "alias";
    if (actual !== kind) {
      const use = { alias: "dictionaries of match_sheets or a lookup", code: "a classify rule of apply_rule", value: "a replace rule of apply_rule" } as const;
      throw new StoreError("invalid_args", `The dictionary ${name} is a ${actual} dictionary; use it with ${use[actual]}`, { dictionary: name });
    }
    const str = (r: RowState, c: string) => (sheet.hasColumn(c) ? String(sheet.finalValue(r, c) ?? "") : "");
    return sheet.viewRows("final").map((r) => ({
      id: r.rowKey,
      find: str(r, DICT_FIND),
      to: str(r, DICT_TO),
      mode: sheet.finalValue(r, DICT_MODE) as "text",
      field: str(r, DICT_FIELD),
      scope: str(r, DICT_SCOPE),
      column: str(r, DICT_COLUMN),
    }));
  }

  /** 辞書を使ってよい接続先を決める（null: つないでいないので、どの辞書も使わない） */
  setDictionaryScope(scope: string | null): void {
    this.dictionaryScopeValue = scope;
  }

  get dictionaryScope(): string | null | undefined {
    return this.dictionaryScopeValue;
  }

  /** 辞書のシート（辞書の名前かシートの名前で探す）。今の接続先の辞書だけ。無ければ null */
  dictionarySheet(name: string): Sheet | null {
    const s = this.findDictionarySheet(name);
    return s !== null && this.inDictionaryScope(s) ? s : null;
  }

  /** 名前の合う辞書のシートが、ほかの接続先のものとして開いていれば、その接続先（AI に断る理由を言うため） */
  dictionaryOfOtherScope(name: string): string | null {
    const s = this.findDictionarySheet(name);
    if (s === null || this.inDictionaryScope(s) || s.meta.source.kind !== "dictionary") return null;
    return s.meta.source.scope;
  }

  private inDictionaryScope(s: Sheet): boolean {
    if (this.dictionaryScopeValue === undefined) return true;
    return s.meta.source.kind === "dictionary" && s.meta.source.scope === this.dictionaryScopeValue;
  }

  private findDictionarySheet(name: string): Sheet | null {
    const want = name.normalize("NFKC").trim().toLowerCase();
    let found: Sheet | null = null;
    for (const s of this.sheetMap.values()) {
      if (s.meta.source.kind !== "dictionary") continue;
      if (s.meta.name === name || s.meta.source.dictionaryName.normalize("NFKC").trim().toLowerCase() === want) {
        // 同じ名前の辞書が 2 つの接続先から開いていれば、今の接続先のものを選ぶ
        if (this.inDictionaryScope(s)) return s;
        found ??= s;
      }
    }
    return found;
  }

  getDiff(sheetName: string, opts: DiffOptions = {}): DiffResult {
    const sheet = this.getSheet(sheetName);
    const limit = checkLimit(opts.limit, DEFAULT_LIMIT);
    const items: DiffItem[] = [];
    let changedCells = 0;
    let addedRows = 0;
    let deletedRows = 0;
    const idCols = rowIdentityColumns(sheet);
    // 根拠: セル固有の根拠、無ければバッチの reason。どちらも無ければ付けない
    const withReason = (item: DiffItem, cellReason?: string): DiffItem => {
      const reason = cellReason ?? this.batchReason(item.batchId);
      if (reason !== undefined) item.reason = reason;
      return item;
    };
    for (const r of sheet.orderedRows()) {
      const s = sheet.rowStatus(r);
      if (s === "deleted" && r.deleted) {
        deletedRows++;
        const values: Record<string, CellValue> = {};
        for (const c of idCols(r)) values[c] = r.base[c] ?? null;
        items.push(withReason({ kind: "delete", rowKey: r.rowKey, col: "*", before: null, after: null, author: r.deleted.author, batchId: r.deleted.batchId, values }));
      } else if (s === "added" && r.added) {
        addedRows++;
        const values: Record<string, CellValue> = {};
        for (const c of sheet.meta.columns) {
          const v = sheet.finalValue(r, c.name);
          if (v !== null) values[c.name] = v;
        }
        items.push(withReason({ kind: "add", rowKey: r.rowKey, col: "*", before: null, after: null, author: r.added.author, batchId: r.added.batchId, values }));
      } else if (s === "changed") {
        for (const col of sheet.changedColumns(r)) {
          const e = r.cells?.get(col);
          if (!e) continue;
          changedCells++;
          items.push(
            withReason({ kind: "change", rowKey: r.rowKey, col, before: r.base[col] ?? null, after: e.value, author: e.author, batchId: e.batchId }, e.reason),
          );
        }
      }
    }
    const { page, nextCursor } = paginate(items, opts.cursor, limit);
    return { changedCells, addedRows, deletedRows, total: items.length, entries: page, nextCursor, revision: this._revision };
  }

  // ---------------------------------------------------------------------------
  // Maximo への反映（追加のメソッド。既存の挙動は変えない）
  // ---------------------------------------------------------------------------

  /** 反映用の差分を全件返す（SheetChanges の説明を参照） */
  changes(sheetName: string): SheetChanges {
    const sheet = this.getSheet(sheetName);
    const out: SheetChanges = { cells: [], addedRows: [], deletedRows: [], unwritableParentEdits: [] };
    const deleted: RowState[] = [];
    // 親キー → その親で削除されていない行（親の列の変更を付け替える先）
    const survivor = new Map<string, string>();
    // 既に cells に入れた親の列（親キーと列名の組）
    const doneParentCols = new Set<string>();
    const parentColId = (parentKey: string, col: string) => JSON.stringify([parentKey, col]);
    for (const r of sheet.orderedRows()) {
      const s = sheet.rowStatus(r);
      if (s === null) continue;
      if (s === "deleted") {
        out.deletedRows.push(r.rowKey);
        deleted.push(r);
        continue;
      }
      if (!survivor.has(r.parentKey)) survivor.set(r.parentKey, r.rowKey);
      if (s === "added") {
        const values: Record<string, CellValue> = {};
        for (const c of sheet.meta.columns) values[c.name] = sheet.finalValue(r, c.name);
        out.addedRows.push({ rowKey: r.rowKey, parentKey: r.parentKey, childName: r.childName, values });
      } else if (s === "changed") {
        for (const col of sheet.changedColumns(r)) {
          out.cells.push({ rowKey: r.rowKey, col, value: sheet.finalValue(r, col) });
          if (sheet.isParentColumn(col)) doneParentCols.add(parentColId(r.parentKey, col));
        }
      }
    }
    // 削除した行に残った親の列の変更。同じ親に行が残っていればその行に付け替える（残っていなければ反映できない）
    const lost = new Map<string, string[]>();
    for (const r of deleted) {
      const anchor = survivor.get(r.parentKey);
      for (const col of sheet.changedColumns(r)) {
        if (!sheet.isParentColumn(col)) continue;
        const id = parentColId(r.parentKey, col);
        if (doneParentCols.has(id)) continue;
        doneParentCols.add(id);
        if (anchor === undefined) {
          const cols = lost.get(r.parentKey);
          if (cols) cols.push(col);
          else lost.set(r.parentKey, [col]);
          continue;
        }
        out.cells.push({ rowKey: anchor, col, value: sheet.finalValue(r, col) });
      }
    }
    for (const [parentKey, columns] of lost) out.unwritableParentEdits.push({ parentKey, columns });
    return out;
  }

  /**
   * 反映を確かめた親だけ、base（Maximo の値・親レコード）を読み直した内容に置き換え、その親の overlay・追加行・削除の印を消す。
   * - 他の親の行・overlay・バッチはそのまま残す（バッチの取り消しは、置き換えた行の分を conflict にする）。
   * - 置き換えた行のセルは revision を進めるので、読み直す前の baseRevision での変更は changed_since_read になる。
   * - シート全体を新しい Sheet に差し替えるので、変更通知は sheet_created（同名シートの置き換えと同じ扱い）。
   */
  replaceParents(sheetName: string, replacements: readonly ParentReplacement[], opts: ReplaceParentsOptions = {}): ReplaceParentsResult {
    const sheet = this.getSheet(sheetName);
    const skipped: ReplaceParentsResult["skipped"] = [];
    if (opts.sheetId !== undefined && sheet.id !== opts.sheetId) {
      for (const rep of replacements) skipped.push({ parentKey: rep.parentKey, reason: "sheet_replaced" });
      return { replaced: [], skipped, revision: this._revision };
    }
    const keys = sheet.meta.keyColumns;
    // maximo/load の parentKeyOf と同じ規則（キー列が無ければ href、あればキー値を大文字の属性名で引く）。
    // Sheet.record と規則をそろえないと、読み直した親を引き当てられず置き換えを取りこぼす
    const keyOf = (rec: MaximoRecord): string => (keys.length === 0 ? rec.href : makeParentKey(keys.map((k) => rec.attrs[k.toUpperCase()] ?? null)));
    const accepted = new Map<string, ParentReplacement>();
    for (const rep of replacements) {
      const pk = rep.parentKey;
      const since = opts.unchangedSince;
      if (since !== undefined && (sheet.groupRevision(pk) > since || sheet.group(pk).some((r) => sheet.rowRevision(r) > since))) {
        skipped.push({ parentKey: pk, reason: "changed_since" });
        continue;
      }
      const rowKeys = new Set(rep.rows.map((r) => r.rowKey));
      const shapeOk =
        !accepted.has(pk) &&
        rep.rows.length > 0 &&
        rowKeys.size === rep.rows.length &&
        keyOf(rep.record) === pk &&
        rep.rows.every((r) => r.parentKey === pk && (r.childName === null ? r.rowKey === pk : r.rowKey.startsWith(`${pk}#`)));
      if (!shapeOk) {
        skipped.push({ parentKey: pk, reason: "invalid_rows" });
        continue;
      }
      accepted.set(pk, rep);
    }
    if (accepted.size === 0) return { replaced: [], skipped, revision: this._revision };

    const revision = this._revision + 1;
    const json = sheet.toJSON();
    const removedKeys = new Set<string>();
    for (const pk of accepted.keys()) for (const r of sheet.group(pk)) removedKeys.add(r.rowKey);
    const cloneRow = (r: SheetRow): SheetRow => ({ rowKey: r.rowKey, parentKey: r.parentKey, childName: r.childName, values: { ...r.values } });
    // 表示順を保つため、置き換える親の最初の base 行の位置に新しい行を入れる
    const baseRows: SheetRow[] = [];
    const inserted = new Set<string>();
    for (const r of json.baseRows) {
      const rep = accepted.get(r.parentKey);
      if (!rep) {
        baseRows.push(r);
      } else if (!inserted.has(r.parentKey)) {
        inserted.add(r.parentKey);
        baseRows.push(...rep.rows.map(cloneRow));
      }
    }
    for (const [pk, rep] of accepted) if (!inserted.has(pk)) baseRows.push(...rep.rows.map(cloneRow));
    json.baseRows = baseRows;
    json.addedRows = json.addedRows.filter((r) => !accepted.has(r.parentKey));
    json.rowMarks = json.rowMarks.filter((m) => !removedKeys.has(m.rowKey));
    const colNames = sheet.meta.columns.map((c) => c.name);
    for (const rep of accepted.values()) {
      for (const r of rep.rows) json.rowMarks.push({ rowKey: r.rowKey, cellRevs: colNames.map((c): [string, number] => [c, revision]) });
    }
    json.groupRevs = [...(json.groupRevs ?? []).filter(([pk]) => !accepted.has(pk)), ...Array.from(accepted.keys(), (pk): [string, number] => [pk, revision])];
    const records = [...json.records];
    for (const [pk, rep] of accepted) {
      const i = records.findIndex((rec) => keyOf(rec) === pk);
      if (i >= 0) records[i] = rep.record;
      else records.push(rep.record);
    }
    json.records = records;

    const next = Sheet.fromJSON(json);
    this.sheetMap.set(sheetName, next);
    if (this.editing?.sheet === sheetName && removedKeys.has(this.editing.rowKey) && !next.row(this.editing.rowKey)) this.editing = null;
    this._revision = revision;
    this.emit({ revision, sheet: sheetName, kind: "sheet_created" });
    return { replaced: Array.from(accepted.keys()), skipped, revision };
  }

  // ---------------------------------------------------------------------------
  // 直列化（IndexedDB ジャーナル用）。編集中のセルとジョブは含めない
  // ---------------------------------------------------------------------------

  toJSON(): WorkspaceJSON {
    return {
      format: WORKSPACE_FORMAT,
      name: this._name,
      revision: this._revision,
      sheetSeq: this.sheetSeq,
      batchSeq: this.batchSeq,
      sheets: Array.from(this.sheetMap.values(), (s) => s.toJSON()),
      batches: this.batchList.map((b) => {
        const { ops: _ops, ...record } = b.record;
        return { record, sheetId: b.sheetId, revision: b.revision, ops: b.ops.map((o) => ({ ...o })) };
      }),
    };
  }

  static fromJSON(json: WorkspaceJSON, opts: WorkspaceOptions = {}): Workspace {
    if (json === null || typeof json !== "object" || json.format !== WORKSPACE_FORMAT) {
      throw new StoreError("invalid_args", "The workspace data has the wrong format");
    }
    const ws = new Workspace(json.name, opts);
    ws._revision = json.revision;
    ws.sheetSeq = json.sheetSeq;
    ws.batchSeq = json.batchSeq;
    for (const sj of json.sheets) ws.sheetMap.set(sj.meta.name, Sheet.fromJSON(sj));
    for (const b of json.batches) {
      // 作ったときと同じく、操作と取り消し用の overlay を凍結する
      const ops = b.ops.map(
        (o): BatchOpState => ({
          ...o,
          op: freezeOp(o.op.kind === "addRow" ? { ...o.op, values: { ...o.op.values } } : { ...o.op }),
          ...(o.prevEntry ? { prevEntry: Object.freeze({ ...o.prevEntry }) } : {}),
        }),
      );
      const record: BatchRecord = { ...b.record, ops: Object.freeze(ops.map((o) => o.op)) as OverlayOp[] };
      const entry: BatchEntry = { record, sheetId: b.sheetId, revision: b.revision, ops };
      ws.batchList.push(entry);
      ws.batchMap.set(record.batchId, entry);
    }
    return ws;
  }
}

/** columns 省略時の列: キー列と、キー以外の先頭 10 列 */
function defaultColumns(sheet: Sheet): string[] {
  const keys = sheet.meta.keyColumns;
  const rest = sheet.meta.columns.map((c) => c.name).filter((n) => !keys.includes(n));
  return [...keys, ...rest.slice(0, DEFAULT_EXTRA_COLUMNS)];
}

/** 削除行の差分に載せる列（キー列と、子行ならその子の ID 列） */
function rowIdentityColumns(sheet: Sheet): (row: RowState) => string[] {
  return (row) => {
    const cols = [...sheet.meta.keyColumns];
    if (row.childName !== null) {
      const idAttr = sheet.meta.childIdAttrs[row.childName];
      if (idAttr) {
        const col = `${row.childName}.${idAttr}`;
        if (sheet.hasColumn(col)) cols.push(col);
      }
    }
    return cols;
  };
}
