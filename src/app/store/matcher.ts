// 行の突合（match_sheets と apply_rule の lookup で共通）。
// AI が決まり（置き換え・条件）を作り、照合そのものはここで行う。
// 候補が 1 件に決まらない行（0 件・2 件以上）は結ばずに返し、人か AI が判断する。

import { applyAliases, type CompiledAlias } from "../../shared/dictionary";
import type { CellValue, MatchConditions, NormalizeOption } from "@mxstage/eam-connectors";
import { StoreError } from "./errors";
import { compileFilters } from "./filters";
import { normalizeCompositeKey, normalizeKey, type CompositeKey } from "./normalize";
import type { RowState, Sheet } from "./sheet";

/** 置き換えのルールの上限（AI が作る通称の直し方。多すぎるものはルールではなく対応表なので、別のシートにして突合する） */
export const MAX_REWRITE_RULES = 30;
/** contains で使う名前の最短の長さ（正規化と置き換えの後）。1 文字の名前はどの文にも含まれやすく、誤って結ぶもとになる */
export const MIN_CONTAINS_LENGTH = 2;
/** dateWithin で、日ごとの索引に入れる期間の上限（日数）。これより長い期間の相手は全件と比べる */
const MAX_INDEXED_DAYS = 62;
const DAY_MS = 86_400_000;

/** aliases: この行の文を変えた辞書の項目の ID（効いた行の数と、一致の理由に使う） */
export type RowMatch =
  | { kind: "matched"; id: string; label: string; byGroup?: boolean; byAbove?: boolean; aliases?: string[] }
  | { kind: "unmatched"; label: string; aliases?: string[] }
  | { kind: "ambiguous"; ids: string[]; label: string; aliases?: string[] };

export interface MatchSpec {
  /** 等しい値で突合する列（この側）。空なら等しさでは絞らない */
  cols: readonly string[];
  /** 等しい値で突合する列（相手側。cols と同じ順・同じ個数） */
  targetCols: readonly string[];
  normalize: readonly NormalizeOption[];
  conditions: MatchConditions;
  /** 相手側を親（同じ親の子行をまとめて 1 件）で数えるか */
  targetByParent: boolean;
  /** 客先の辞書の呼び名。この側（取り込んだファイルなど）の文にだけ、正規化の前に当てる */
  aliases?: readonly CompiledAlias[];
}

export interface Matcher {
  /** 相手側の候補（相手の絞り込みの後）。ID は byParent なら親キー、そうでなければ行キー */
  readonly targetIds: readonly string[];
  targetRow(id: string): RowState;
  /** 相手の表示用の値（条件に使った相手側の値を " | " で連結） */
  targetLabel(id: string): string;
  /** 行ごとの突合。group があれば、同じ帳票の行を 1 件の相手にまとめた結果 */
  matchRows(rows: readonly RowState[]): Map<RowState, RowMatch>;
}

/** 和暦の元年の前の年（令和 1 年 = 2019 年） */
const ERA_BASE: Record<string, number> = { R: 2018, 令和: 2018, H: 1988, 平成: 1988, S: 1925, 昭和: 1925 };
const WESTERN_DAY_RE = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/;
const ERA_DAY_RE = /^(令和|平成|昭和|R|H|S)\s*(元|\d{1,2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/i;

/**
 * 日付のセルの日（YYYY-MM-DD）。日付で始まる文字列だけを日付とみなす。
 * 「2026-05-11」「2026/5/11」「2026.5.11」「2026年5月11日」と、和暦の「R8.5.11」「令和8年5月11日」「令和元年…」（平成・昭和も）を読む。
 * 帳票の作業日は和暦で書かれることが多いので、日付の幅で突き合わせる前に書き換えなくてよいようにする
 */
export function dayOfCell(v: CellValue): string | null {
  if (typeof v !== "string") return null;
  const t = v.normalize("NFKC").trim();
  let y: number, m: number, d: number;
  const w = WESTERN_DAY_RE.exec(t);
  const e = w ? null : ERA_DAY_RE.exec(t);
  if (w) {
    [y, m, d] = [Number(w[1]), Number(w[2]), Number(w[3])];
  } else if (e) {
    const base = ERA_BASE[e[1]!.length === 1 ? e[1]!.toUpperCase() : e[1]!];
    if (base === undefined) return null;
    [y, m, d] = [base + (e[2] === "元" ? 1 : Number(e[2])), Number(e[3]), Number(e[4])];
  } else {
    return null;
  }
  // 無い日（2 月 30 日など）は日付とみなさない
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** 置き換えのルールを関数にする。正規表現の誤りは invalid_args */
export function compileRewrite(rules: MatchConditions["rewrite"]): (s: string) => string {
  if (rules === undefined || rules.length === 0) return (s) => s;
  if (!Array.isArray(rules) || rules.length > MAX_REWRITE_RULES) {
    throw new StoreError("invalid_args", `rewrite takes at most ${MAX_REWRITE_RULES} rules`);
  }
  const compiled = rules.map((r, i) => {
    if (r === null || typeof r !== "object" || typeof r.find !== "string" || r.find === "" || typeof r.replace !== "string") {
      throw new StoreError("invalid_args", `rewrite[${i}] needs find (a regular expression) and replace`, { index: i });
    }
    try {
      return { re: new RegExp(r.find, "g"), to: r.replace };
    } catch (e) {
      throw new StoreError("invalid_args", `rewrite[${i}].find is not a valid regular expression: ${(e as Error).message}`, { find: r.find });
    }
  });
  return (s) => compiled.reduce((t, { re, to }) => t.replace(re, to), s);
}

interface TargetEntry {
  id: string;
  row: RowState;
  eqKey: string | null;
  names: string[];
  from: string | null;
  to: string | null;
  label: string;
}

export function compileMatcher(sheet: Sheet, target: Sheet, spec: MatchSpec, getSheet: (name: string) => Sheet): Matcher {
  const cond = spec.conditions;
  const { contains, dateWithin, group, followsAbove } = cond;
  if (spec.cols.length !== spec.targetCols.length) throw new Error("internal: cols and targetCols differ in length");
  if (spec.cols.length === 0 && contains === undefined && dateWithin === undefined) {
    throw new StoreError("invalid_args", "Give match columns, contains or dateWithin (at least one condition)");
  }
  const need = (s: Sheet, c: string | undefined, label: string) => {
    if (c === undefined) return;
    if (typeof c !== "string" || c === "") throw new StoreError("invalid_args", `${label} needs a column name`);
    if (!s.hasColumn(c)) throw new StoreError("column_not_found", `Column ${c} is not in sheet ${s.name}`, { column: c, sheet: s.name });
  };
  for (const c of spec.cols) need(sheet, c, "cols");
  for (const c of spec.targetCols) need(target, c, "targetCols");
  if (contains !== undefined) {
    need(sheet, contains.col, "contains.col");
    need(target, contains.targetCol, "contains.targetCol");
  }
  if (dateWithin !== undefined) {
    need(sheet, dateWithin.col, "dateWithin.col");
    need(target, dateWithin.targetStart, "dateWithin.targetStart");
    need(target, dateWithin.targetEnd, "dateWithin.targetEnd");
  }
  need(sheet, group, "group");
  let abovePattern: RegExp | null = null;
  if (followsAbove !== undefined) {
    need(sheet, followsAbove.col, "followsAbove.col");
    try {
      abovePattern = new RegExp(followsAbove.pattern);
    } catch (e) {
      throw new StoreError("invalid_args", `followsAbove.pattern is not a valid regular expression: ${(e as Error).message}`, { pattern: followsAbove.pattern });
    }
  }

  const rewrite = compileRewrite(cond.rewrite);
  const text = (v: CellValue | undefined): string | null => {
    const k = normalizeKey(v, spec.normalize);
    if (k === null) return null;
    const out = rewrite(k);
    return out === "" ? null : out;
  };
  const eqKey = (s: Sheet, r: RowState, cols: readonly string[]): CompositeKey =>
    normalizeCompositeKey(
      cols.map((c) => s.finalValue(r, c)),
      spec.normalize,
      rewrite,
    );

  // contains の名前を別のシートから引く（例: 作業指示の ASSETNUM → 資産の DESCRIPTION）
  let viaNames: ((v: CellValue) => string[]) | null = null;
  if (contains?.via !== undefined) {
    const via = contains.via;
    const vs = getSheet(via.sheet);
    need(vs, via.matchCol, "contains.via.matchCol");
    need(vs, via.sourceCol, "contains.via.sourceCol");
    const byKey = new Map<string, Set<string>>();
    for (const r of vs.viewRows("final")) {
      const k = normalizeKey(vs.finalValue(r, via.matchCol), ["trim", "nfkc", "upper"]);
      const name = text(vs.finalValue(r, via.sourceCol));
      if (k === null || name === null) continue;
      const set = byKey.get(k);
      if (set) set.add(name);
      else byKey.set(k, new Set([name]));
    }
    viaNames = (v) => {
      const k = normalizeKey(v, ["trim", "nfkc", "upper"]);
      return k === null ? [] : [...(byKey.get(k) ?? [])];
    };
  }

  // 相手側の候補
  const targetPredicate = compileFilters(cond.targetFilter ?? [], (c) => target.hasColumn(c));
  const all: TargetEntry[] = [];
  const entries: TargetEntry[] = [];
  const byId = new Map<string, TargetEntry>();
  for (const r of target.viewRows("final")) {
    if (!targetPredicate((c) => target.finalValue(r, c))) continue;
    const id = spec.targetByParent ? r.parentKey : r.rowKey;
    if (byId.has(id)) continue;
    let names: string[] = [];
    if (contains !== undefined) {
      const v = target.finalValue(r, contains.targetCol);
      names = (viaNames ? viaNames(v) : [text(v)]).filter((n): n is string => n !== null && n.length >= MIN_CONTAINS_LENGTH);
    }
    let from: string | null = null;
    let to: string | null = null;
    if (dateWithin !== undefined) {
      from = dayOfCell(target.finalValue(r, dateWithin.targetStart));
      to = dateWithin.targetEnd === undefined ? from : (dayOfCell(target.finalValue(r, dateWithin.targetEnd)) ?? from);
      if (from !== null && to !== null && to < from) [from, to] = [to, from];
    }
    const k = eqKey(target, r, spec.targetCols);
    const labelParts = [...(spec.cols.length > 0 ? [k.label] : []), ...(dateWithin ? [from === to ? (from ?? "") : `${from ?? ""}..${to ?? ""}`] : []), ...(contains ? [names.join(" / ")] : [])];
    const e: TargetEntry = { id, row: r, eqKey: spec.cols.length > 0 ? k.id : null, names, from, to, label: labelParts.join(" | ") };
    all.push(e);
    byId.set(id, e);
    // 条件に使う値が無い相手は、どの行とも結ばない（右側だけの行に数える）
    if (spec.cols.length > 0 && e.eqKey === null) continue;
    if (contains !== undefined && names.length === 0) continue;
    if (dateWithin !== undefined && from === null) continue;
    entries.push(e);
  }

  // 索引: 等しさの列があればそのキー、無ければ日ごと（長い期間は wide）、どちらも無ければ全件
  const byEq = new Map<string, TargetEntry[]>();
  const byDay = new Map<string, TargetEntry[]>();
  const wide: TargetEntry[] = [];
  const push = (m: Map<string, TargetEntry[]>, k: string, e: TargetEntry) => {
    const list = m.get(k);
    if (list) list.push(e);
    else m.set(k, [e]);
  };
  for (const e of entries) {
    if (spec.cols.length > 0) push(byEq, e.eqKey as string, e);
    else if (dateWithin !== undefined) {
      const span = daysBetween(e.from as string, e.to as string);
      if (span > MAX_INDEXED_DAYS) wide.push(e);
      else for (let i = 0; i <= span; i++) push(byDay, addDays(e.from as string, i), e);
    }
  }

  const aliasRules = spec.aliases ?? [];
  /** この側の値に呼び名を当てる（当てた項目を applied に追加する） */
  const thisValue = (v: CellValue | undefined, applied: string[]): CellValue | undefined => {
    if (aliasRules.length === 0 || v === null || v === undefined || v === "") return v;
    const res = applyAliases(aliasRules, typeof v === "string" ? v : String(v));
    for (const id of res.applied) if (!applied.includes(id)) applied.push(id);
    return res.text;
  };
  const matchOne = (r: RowState): RowMatch => {
    const applied: string[] = [];
    const withAliases = <M extends RowMatch>(m: M): M => (applied.length > 0 ? { ...m, aliases: applied } : m);
    const labelParts: string[] = [];
    let pool: readonly TargetEntry[] = entries;
    if (spec.cols.length > 0) {
      const k = normalizeCompositeKey(
        spec.cols.map((c) => thisValue(sheet.finalValue(r, c), applied)),
        spec.normalize,
        rewrite,
      );
      labelParts.push(k.label);
      if (k.id === null) return withAliases({ kind: "unmatched", label: labelParts.join(" | ") });
      pool = byEq.get(k.id) ?? [];
    }
    let day: string | null = null;
    if (dateWithin !== undefined) {
      day = dayOfCell(sheet.finalValue(r, dateWithin.col));
      labelParts.push(day ?? "");
      if (day === null) return withAliases({ kind: "unmatched", label: labelParts.join(" | ") });
      if (spec.cols.length === 0) pool = [...(byDay.get(day) ?? []), ...wide];
    }
    let body: string | null = null;
    if (contains !== undefined) {
      body = text(thisValue(sheet.finalValue(r, contains.col), applied));
      labelParts.push(body ?? "");
      if (body === null) return withAliases({ kind: "unmatched", label: labelParts.join(" | ") });
    }
    const label = labelParts.join(" | ");
    const hits = pool.filter(
      (e) =>
        (day === null || ((e.from as string) <= day && day <= (e.to as string))) &&
        (body === null || e.names.some((n) => (body as string).includes(n))),
    );
    if (hits.length === 0) return withAliases({ kind: "unmatched", label });
    if (hits.length === 1) return withAliases({ kind: "matched", id: hits[0]!.id, label });
    return withAliases({ kind: "ambiguous", ids: hits.map((e) => e.id), label });
  };

  return {
    targetIds: all.map((e) => e.id),
    targetRow: (id) => {
      const e = byId.get(id);
      if (!e) throw new Error(`internal: target ${id} not found`);
      return e.row;
    },
    targetLabel: (id) => byId.get(id)?.label ?? "",
    matchRows: (rows) => {
      const out = new Map<RowState, RowMatch>();
      for (const r of rows) out.set(r, matchOne(r));
      if (followsAbove !== undefined && abovePattern !== null) {
        // 「同上」の行: 自分では 1 件に決まらず、真上の行（シートの並びで直前、同じ対象の中）が 1 件に決まっていれば、その相手を引き継ぐ
        const position = new Map<string, number>();
        sheet.viewRows("final").forEach((r, i) => position.set(r.rowKey, i));
        let prev: RowState | null = null;
        for (const r of rows) {
          const m = out.get(r)!;
          const above = prev !== null && position.get(prev.rowKey) === (position.get(r.rowKey) ?? -1) - 1 ? out.get(prev) : undefined;
          const raw = sheet.finalValue(r, followsAbove.col);
          if (m.kind !== "matched" && above?.kind === "matched" && typeof raw === "string" && abovePattern.test(raw.trim())) {
            out.set(r, { kind: "matched", id: above.id, label: m.label, byAbove: true, ...(m.aliases ? { aliases: m.aliases } : {}) });
          }
          prev = r;
        }
      }
      if (group === undefined) return out;
      // 同じ帳票（group の値が同じ行）: 1 件に決まった行の相手がそろって 1 件なら、帳票の全行をその相手に結ぶ。
      // 違う相手に決まった行があれば、帳票の全行を ambiguous にする（どれが正しいか決められない）
      const groups = new Map<string, RowState[]>();
      for (const r of rows) {
        const g = normalizeKey(sheet.finalValue(r, group), ["trim", "nfkc"]);
        if (g === null) continue;
        const list = groups.get(g);
        if (list) list.push(r);
        else groups.set(g, [r]);
      }
      for (const members of groups.values()) {
        const ids = new Set<string>();
        for (const r of members) {
          const m = out.get(r)!;
          if (m.kind === "matched") ids.add(m.id);
        }
        if (ids.size === 0) continue;
        for (const r of members) {
          const m = out.get(r)!;
          if (ids.size === 1) {
            const [id] = ids;
            if (m.kind !== "matched") out.set(r, { kind: "matched", id: id!, label: m.label, byGroup: true, ...(m.aliases ? { aliases: m.aliases } : {}) });
          } else {
            out.set(r, { kind: "ambiguous", ids: [...ids], label: m.label, ...(m.aliases ? { aliases: m.aliases } : {}) });
          }
        }
      }
      return out;
    },
  };
}
