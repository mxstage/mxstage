// MCP サーバ（stdio）。TOOL_DEFS の全ツールを登録し、runAt:"tab" のツールはローカル Hub 経由で
// 作業タブへ中継する。runAt:"worker" のツール（open_grid / list_skills / get_skill / save_skill /
// create_import_session / mxstage_update）は橋渡しの中で完結させる。
// 会話（MCP のセッション）で最初のツール呼び出しの結果には、目次の Skill と、既定・利用者の Skill の一覧を添える（sessionGuide）。
// 客先の Skill は、作業画面が今つないでいる接続先のものだけを渡す（Hub がタブから聞いた接続先。AI に見分けさせない）。
// 会話の途中で作業画面の接続先が変わったら、次の結果に新しい接続先の Skill の一覧を添え、get_skill もその接続先で引き直す。
// save_skill は Skill を保存せず、AI の案として残す（人が設定の「Skill と辞書」で確かめて保存するまで、誰にも届かない）。
// 読み込み・変更・取り込み・反映などの入口のツールの結果には、その段階で読む既定の Skill の名前を添える（skillHints.ts）。
// get_status と最初のツール呼び出しの結果には、古くなっているもの（橋渡しのコード・作業画面のビルド・配った Skill の写し）と
// 直し方も添える（src/bridge/freshness.ts）。

import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { MXSTAGE_TOOLS_MISSING, RELAY_TIMEOUTS, RelayErrorCode, WORK_SCREEN_TOOLS_ONLY, relayErrorMessage, workScreenOpenMessage } from "../shared/protocol.ts";
import type { HubInvokeRequest, HubInvokeResponse, HubRpc, InvokeProgress, WorkScreenOpenOutcome } from "../shared/protocol.ts";
import { TOOL_DEFS, TOOL_NAMES, isReadOnlyTool, publishedInputSchema } from "../shared/toolDefs.ts";
import type { ToolName } from "../shared/toolDefs.ts";
import { updatesText } from "./freshness.ts";
import type { UpdateNotice } from "./freshness.ts";
import { readSkillCatalog, saveUserSkill } from "./skills.ts";
import type { ConnectionSkills, SkillEntry } from "./skills.ts";
import { PC_DRAFT_SCOPE, type SkillShelf } from "./sharedSkills.ts";
import { skillHintText, skillsForCall } from "./skillHints.ts";
import { createProgressForwarder, progressTokenOf } from "./progress.ts";
import { IMPORT_MAX_BYTES } from "./importUpload.ts";
import type { ImportTicket } from "./importUpload.ts";
import type { TicketIssuer } from "./peer.ts";
import type { WorkScreenOpener } from "./workScreen.ts";
import { runUpdateTool } from "./selfUpdate.ts";
import type { PrepareStart, UpdateReport } from "./selfUpdate.ts";

/**
 * どのクライアントにも届く案内。Skill の入らないクライアント（Claude Desktop のチャット・Gemini など）には、決まりはこれと
 * ツールの説明、最初のツール呼び出しに添える基本手順（sessionGuide）でしか届かない。
 * 「Maximo のデータは作業画面のシートに読み込み、シートから読む」はツールの作りでも守る（scope_options も走査した行をシートにする）。
 */
export const SERVER_INSTRUCTIONS =
  "MX Stage is a local workbench for correcting IBM Maximo data in a work screen (a browser tab). Call get_status first. If no work screen tab is open, MX Stage opens it on this PC (in a Chrome or Edge app window, or the default browser) by itself and the result says so: tell the user and continue once it is open. Give the user the URL from open_grid only when the result says it could not be opened, and never open the work screen again in a new tab. " +
  WORK_SCREEN_TOOLS_ONLY +
  " " +
  MXSTAGE_TOOLS_MISSING +
  " " +
  "The result of your first tool call includes the MX Stage rules and the index of Skills (procedures for basic operations, standard Maximo objects and the user's own tasks). Read it and follow it; read the Skills it names with get_skill before those steps. " +
  "Always load Maximo data into work screen sheets (load_sheet, load_master, scope_options) and read it from the sheets (query_rows, aggregate), so that the user can see and check the same data in the work screen. " +
  "If the user wants to keep a procedure, show it to them, get their agreement, then send it with save_skill: it becomes a draft that the user checks and saves in the settings. " +
  "Maximo is written to only when the user approves in the work screen. If a commit is blocked because a license is needed, tell the user what the work screen says and do not retry. Never ask for API keys in the chat. " +
  "If the user has no Maximo, they can try MX Stage with the built-in demo (a fictional Maximo with sample data, running on their PC): give them demoUrl from open_grid. " +
  "If the user asks to update MX Stage itself, use mxstage_update (check, then prepare); it works from the chat too, and the new version starts when the user restarts Claude. " +
  "Reply to the user in the language they use.";

/**
 * 会話で最初のツール呼び出しの結果に添える案内: 基本手順の Skill の本文と、利用者の Skill の一覧。
 * Skill 機能の無いクライアント（Claude Desktop のチャット・Gemini など）にも、LLM がどのツールを最初に呼んでも届く。
 * Skill 機能のあるクライアント（Claude Code）には重なるが、1 回だけなので付ける（どのクライアントでも同じ決まりで動かすため）
 */
export function sessionGuide(userSkillsDir: string | null, connection?: ConnectionSkills | null): string {
  const catalog = readSkillCatalog(userSkillsDir, connection ?? null);
  const index = catalog.skills.find((s) => s.category === "index");
  const parts = [
    "[MX Stage rules and Skill index (Skill: " +
      (index?.name ?? "mxstage-workbench") +
      "). Attached only to the result of the first tool call in this conversation. Follow it for the rest of the work.]",
  ];
  if (index !== undefined) parts.push(index.body);
  parts.push(skillCatalogText(catalog.skills, connection));
  return parts.join("\n\n");
}

/**
 * 目次の一覧: 既定の Skill を層ごとに（基本動作・標準オブジェクト）、続けて利用者の Skill。
 * 各 Skill の name と description から作る（目次の本文に手で二重に書かない）。最初の結果と、get_skill で目次を読んだときに添える
 */
export function skillCatalogText(skills: readonly SkillEntry[], connection?: ConnectionSkills | null): string {
  const line = (s: SkillEntry) => `- ${s.name}: ${s.description}`;
  const core = skills.filter((s) => s.category === "core");
  const objects = skills.filter((s) => s.category === "object");
  const users = skills.filter((s) => s.origin === "user");
  const parts = [
    "## Built-in Skills (read the matching ones with get_skill before that step; tool results also name them)",
    `### Basic operations (any object)\n\n${core.map(line).join("\n")}`,
    `### Standard Maximo objects\n\n${objects.map(line).join("\n")}`,
  ];
  // connection が undefined なら接続先の Skill を扱わない（古い呼び出し・試験）
  if (connection !== undefined) parts.push(connectionSkillsText(skills, connection));
  parts.push(
    users.length > 0
      ? `## User Skills on this PC (used with every connection; read a matching one with get_skill before starting. It may replace steps of the built-in Skills, never the rules)\n\n${users.map(line).join("\n")}`
      : "## User Skills on this PC\n\nNone yet. When a procedure is worth keeping, follow mxstage-core-skills.",
  );
  return parts.join("\n\n");
}

/** 今の接続先の Skill の節。接続先が分からなければ、そう書く */
export function connectionSkillsText(skills: readonly SkillEntry[], connection: ConnectionSkills | null): string {
  if (connection === null) {
    return "## Skills of the connection\n\nThe work screen is not connected to a Maximo yet. Once it is, get_status lists the Skills of that connection (the customer's own procedures).";
  }
  const own = skills.filter((s) => s.origin === "connection");
  const head = `## Skills of this connection: ${connection.label}`;
  if (own.length === 0) return `${head}\n\nNone yet. When a procedure for this customer is worth keeping, follow mxstage-core-skills.`;
  return (
    `${head} (made by the project members for this customer; read a matching one with get_skill before starting. It may replace steps of the built-in Skills, never the rules)\n\n` +
    own.map((s) => `- ${s.name}: ${s.description}`).join("\n")
  );
}

/** 接続先が変わったときに結果に添える文 */
export function connectionChangedText(connection: ConnectionSkills | null, hadConnection: boolean): string {
  const skills = readSkillCatalog(null, connection).skills;
  const list = connectionSkillsText(skills, connection).replace(/^## /, "");
  if (connection === null) return "[The work screen is no longer connected to a Maximo. Do not use the Skills or dictionaries of the previous connection.]";
  return hadConnection
    ? `[The work screen is now connected to ${connection.label}. Use only the Skills and dictionaries of this connection; those of the previous connection do not apply. ${list}]`
    : `[The work screen is now connected to ${connection.label}. ${list}]`;
}

/**
 * この呼び出しで知らせる既定の Skill。この会話でまだ読んでも知らせてもいないもので、同梱されているものだけ。
 * 知らせたものは hinted に足す
 */
export function nextSkillHints(tool: ToolName, args: Record<string, unknown>, hinted: Set<string>): string[] {
  const builtIn = new Set(readSkillCatalog(null).skills.map((s) => s.name));
  const names = skillsForCall(tool, args).filter((n) => builtIn.has(n) && !hinted.has(n));
  for (const n of names) hinted.add(n);
  return names;
}

/**
 * 結果に案内を足す。文字の内容の後ろに足し、structuredContent があれば mxstageNotes にも足す。
 * structuredContent があると、それだけを LLM に渡すクライアントがある（Claude Code）。文字の内容だけに足すと、目次や Skill の案内が届かない
 */
export function withGuide(result: CallToolResult, guide: string): CallToolResult {
  const structured = result.structuredContent;
  const notes = structured !== undefined && structured !== null && typeof structured === "object" ? (structured as Record<string, unknown>).mxstageNotes : undefined;
  return {
    ...result,
    ...(structured !== undefined && structured !== null && typeof structured === "object"
      ? { structuredContent: { ...structured, mxstageNotes: [...(Array.isArray(notes) ? notes : []), guide] } }
      : {}),
    content: [...(result.content ?? []), { type: "text", text: guide }],
  };
}

/**
 * get_status の結果に更新の知らせを足す。structuredContent には updates（空なら載せない）、文字の内容には読む文を足す。
 * 知らせが無ければ結果をそのまま返す。
 */
export function withUpdates(result: CallToolResult, notices: readonly UpdateNotice[]): CallToolResult {
  const text = updatesText(notices);
  if (text === null) return result;
  const structured = result.structuredContent;
  return {
    ...result,
    ...(structured !== undefined && structured !== null && typeof structured === "object" ? { structuredContent: { ...structured, updates: notices } } : {}),
    content: [...(result.content ?? []), { type: "text", text }],
  };
}

/** 通知を集める。失敗しても呼び出しは止めない（通知は添え物） */
async function collectUpdates(deps: BridgeMcpDeps): Promise<UpdateNotice[]> {
  if (deps.checkUpdates === undefined) return [];
  try {
    return await deps.checkUpdates();
  } catch {
    return [];
  }
}

const RELAY_ERROR_NAMES = new Map<number, string>(Object.entries(RelayErrorCode).map(([name, code]) => [code, name]));

export interface BridgeMcpDeps {
  /** http://127.0.0.1:<port> */
  origin: string;
  hub: HubRpc;
  /** primary ではローカルの ImportTickets、client では primary での発行（src/bridge/coordinator.ts） */
  tickets: TicketIssuer;
  /** ブリッジのバージョン（MCP の serverInfo に載せる） */
  version: string;
  /** 利用者の Skill のフォルダ（~/.config/mxstage/skills）。null なら既定の Skill だけ */
  userSkillsDir?: string | null;
  /** 接続先の Skill と AI の案（src/bridge/sharedSkills.ts）。省くと接続先の Skill を扱わず、save_skill はこの PC に保存する */
  skillShelf?: SkillShelf | null;
  /** 古くなっているものを調べる（src/bridge/freshness.ts の checkUpdates）。省くと知らせを添えない */
  checkUpdates?: () => Promise<UpdateNotice[]>;
  /** タブが無いときに既定のブラウザで作業画面を開く（src/bridge/workScreen.ts）。省くと開かず、URL を案内する */
  workScreen?: WorkScreenOpener | null;
  /** 開いたあとタブがつながるのを待つ間の休み（テストで差し替える） */
  sleep?: (ms: number) => Promise<void>;
  /** MX Stage 自身の更新（mxstage_update。src/bridge/selfUpdate.ts）。省くと、このツールは手での更新を案内する */
  selfUpdate?: { check(): Promise<UpdateReport>; prepare(): Promise<PrepareStart> } | null;
}

/** 作業画面を開いてから、タブがつながるのを待つ長さ（つながったら、その場で呼び出しを送り直す） */
export const OPEN_WAIT_MS = 15_000;
/** タブがつながったかを見る間隔 */
export const OPEN_POLL_MS = 500;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * タブが無かったときの処理。開いてよければ既定のブラウザで開き（同じ橋渡しでは何度も開かない）、
 * 開いたら（少し前に開いていたら）waitMs までタブがつながるのを待つ。
 * tabConnected: 待つあいだにタブがつながった（呼び出しを送り直してよい）
 */
export async function openWorkScreenForTool(deps: BridgeMcpDeps, waitMs: number): Promise<{ outcome: WorkScreenOpenOutcome; tabConnected: boolean }> {
  const opener = deps.workScreen;
  if (opener === undefined || opener === null) return { outcome: "off", tabConnected: false };
  // 呼び出しのあいだにタブがつながっていたら、開かない（新しいタブを増やさない）
  if (await tabConnected(deps.hub)) {
    opener.tabSeen();
    return { outcome: "waiting", tabConnected: true };
  }
  const outcome = await opener.request();
  if (outcome !== "opened" && outcome !== "waiting") return { outcome, tabConnected: false };
  const sleep = deps.sleep ?? defaultSleep;
  for (let waited = 0; waited < waitMs; waited += OPEN_POLL_MS) {
    await sleep(Math.min(OPEN_POLL_MS, waitMs - waited));
    if (await tabConnected(deps.hub)) {
      opener.tabSeen();
      return { outcome, tabConnected: true };
    }
  }
  return { outcome, tabConnected: false };
}

/** タブが無かった呼び出しの答え。開けたなら「開いた。開いたら続ける」、開けなければ今までどおり URL を案内する */
function noTabResult(name: ToolName, origin: string, outcome: WorkScreenOpenOutcome): CallToolResult {
  const message = workScreenOpenMessage(outcome, origin);
  const browserOpened = outcome === "opened" || outcome === "waiting";
  if (name === "get_status") return jsonResult({ tabConnected: false, appUrl: `${origin}/app`, browserOpened, message });
  const value = { error: { code: RelayErrorCode.NO_TAB, name: "NO_TAB", message, browserOpened } };
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError: true };
}

export function jsonResult(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

export function relayErrorResult(code: RelayErrorCode, origin: string, detail?: string): CallToolResult {
  const error: Record<string, unknown> = { code, name: RELAY_ERROR_NAMES.get(code) ?? "ERROR", message: relayErrorMessage(code, origin) };
  if (detail) error.detail = detail;
  const value = { error };
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError: true };
}

function simpleError(message: string, extra?: Record<string, unknown>): CallToolResult {
  const value = { error: { message, ...extra } };
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError: true };
}

type ProgressCallback = (progress: InvokeProgress) => unknown;

/** Hub の呼び出し自体が失敗した場合: 読み取りは再試行できる切断、書き込みは結果不明として扱う */
async function invokeSafely(hub: HubRpc, req: HubInvokeRequest, onProgress?: ProgressCallback): Promise<HubInvokeResponse> {
  try {
    return await (onProgress ? hub.invoke(req, onProgress) : hub.invoke(req));
  } catch {
    return req.readOnly
      ? { ok: false, code: RelayErrorCode.TAB_DISCONNECTED, message: "", retryable: true }
      : { ok: false, code: RelayErrorCode.UNKNOWN_OUTCOME, message: "", retryable: false };
  }
}

/** タブの詳細メッセージを添える価値があるエラー（引数や列名の誤りなど） */
const DETAIL_CODES = new Set<number>([RelayErrorCode.TOOL_ERROR, RelayErrorCode.INVALID_ARGS, RelayErrorCode.FORBIDDEN, RelayErrorCode.STALE_REVISION, RelayErrorCode.TOO_LARGE]);

export interface TabToolOptions {
  onProgress?: ProgressCallback;
  now?: () => number;
}

/** 再試行にこれだけ残っていなければ送り直さない */
export const MIN_RETRY_BUDGET_MS = 1_000;

export async function runTabTool(deps: BridgeMcpDeps, name: ToolName, args: unknown, opts: TabToolOptions = {}): Promise<CallToolResult> {
  const def = TOOL_DEFS[name];
  const readOnly = isReadOnlyTool(name);
  const now = opts.now ?? (() => Date.now());
  const budgetMs = "long" in def && def.long ? RELAY_TIMEOUTS.maxDeadlineMs : RELAY_TIMEOUTS.readDeadlineMs;
  const req: HubInvokeRequest = {
    tool: name,
    args,
    readOnly,
    deadlineMs: budgetMs,
    idempotencyKey: crypto.randomUUID(),
  };
  const startedAt = now();
  let res = await invokeSafely(deps.hub, req, opts.onProgress);
  if (!res.ok && readOnly && res.retryable) {
    // 送り直しに 1 回目で使った分を差し引いた予算を与える（合計がクライアントのツールタイムアウトを超えないように）
    const remainingMs = budgetMs - (now() - startedAt);
    if (remainingMs >= MIN_RETRY_BUDGET_MS) res = await invokeSafely(deps.hub, { ...req, deadlineMs: remainingMs }, opts.onProgress);
  }
  if (res.ok) {
    deps.workScreen?.tabSeen();
    return res.result as CallToolResult;
  }

  if (res.code === RelayErrorCode.NO_TAB && deps.workScreen) {
    // 作業画面を既定のブラウザで開き、つながったらこの呼び出しを送り直す（NO_TAB はタブに何も送っていないので、変更の呼び出しでも送り直せる）
    const waitMs = Math.max(0, Math.min(OPEN_WAIT_MS, budgetMs - (now() - startedAt) - MIN_RETRY_BUDGET_MS));
    const opened = await openWorkScreenForTool(deps, waitMs);
    const remainingMs = budgetMs - (now() - startedAt);
    if (opened.tabConnected && remainingMs >= MIN_RETRY_BUDGET_MS) {
      res = await invokeSafely(deps.hub, { ...req, deadlineMs: remainingMs }, opts.onProgress);
      if (res.ok) {
        const result = res.result as CallToolResult;
        return opened.outcome === "opened" ? withGuide(result, `[The work screen was not open, so MX Stage opened it on this PC (in a Chrome or Edge app window, or the default browser) (${deps.origin}/app). Tell the user.]`) : result;
      }
    }
    if (res.code === RelayErrorCode.NO_TAB) return noTabResult(name, deps.origin, opened.outcome);
  }

  if (name === "get_status" && res.code === RelayErrorCode.NO_TAB) {
    return jsonResult({ tabConnected: false, appUrl: `${deps.origin}/app`, message: relayErrorMessage(RelayErrorCode.NO_TAB, deps.origin) });
  }
  const detail = DETAIL_CODES.has(res.code) && res.message && res.message !== relayErrorMessage(res.code, deps.origin) ? res.message.slice(0, 2000) : undefined;
  return relayErrorResult(res.code, deps.origin, detail);
}

/** MCP の呼び出し文脈のうち使う部分（テストで差し替えられるように） */
export interface ToolCallContext {
  mcpReq: Pick<ServerContext["mcpReq"], "_meta" | "notify">;
}

/** progressToken 付きの呼び出しでは、タブの進捗を notifications/progress にして送る */
export async function runTabToolWithProgress(deps: BridgeMcpDeps, name: ToolName, args: unknown, ctx: ToolCallContext): Promise<CallToolResult> {
  const token = progressTokenOf(ctx.mcpReq._meta);
  if (token === undefined) return runTabTool(deps, name, args);
  const forwarder = createProgressForwarder(token, (notification) => ctx.mcpReq.notify(notification));
  try {
    return await runTabTool(deps, name, args, { onProgress: forwarder.onProgress });
  } finally {
    await forwarder.close();
  }
}

async function tabConnected(hub: HubRpc): Promise<boolean> {
  try {
    const status = await hub.status();
    return status.tabs.length > 0;
  } catch {
    return false;
  }
}

/** 作業画面（primary のタブ）が今つないでいる接続先。分からなければ null */
export async function currentConnectionOf(hub: HubRpc): Promise<string | null> {
  try {
    const status = await hub.status();
    const tab = status.tabs.find((t) => t.tabId === status.primaryTabId) ?? status.tabs[0];
    return typeof tab?.connection === "string" ? tab.connection : null;
  } catch {
    return null;
  }
}

/** 今の接続先の Skill。skillShelf が無ければ undefined（接続先の Skill を扱わない） */
export async function connectionContext(deps: BridgeMcpDeps): Promise<(ConnectionSkills & { scopeKey: string }) | null | undefined> {
  const shelf = deps.skillShelf;
  if (shelf === undefined || shelf === null) return undefined;
  try {
    return shelf.connectionSkills(await currentConnectionOf(deps.hub));
  } catch {
    return null;
  }
}

export async function runWorkerTool(deps: BridgeMcpDeps, name: ToolName, args: Record<string, unknown>): Promise<CallToolResult> {
  const { origin } = deps;
  switch (name) {
    case "open_grid": {
      const connected = await tabConnected(deps.hub);
      const value: Record<string, unknown> = { appUrl: `${origin}/app`, settingsUrl: `${origin}/settings`, demoUrl: `${origin}/settings#demo`, tabConnected: connected };
      if (connected) {
        deps.workScreen?.tabSeen();
      } else if (deps.workScreen) {
        // タブが無ければ既定のブラウザで開く（待たない。少し前に開いていれば開き直さない）
        const outcome = await deps.workScreen.request();
        value.browserOpened = outcome === "opened" || outcome === "waiting";
        value.message = workScreenOpenMessage(outcome, origin);
      }
      return jsonResult(value);
    }

    case "list_skills": {
      // origin: default（アプリ既定）/ connection（今の接続先の Skill）/ user（この PC だけの Skill）。読み込めなかった利用者の Skill は problems に出す
      const connection = await connectionContext(deps);
      const catalog = readSkillCatalog(deps.userSkillsDir ?? null, connection ?? null);
      const value: Record<string, unknown> = {
        skills: catalog.skills.map((s) => ({ name: s.name, description: s.description, version: s.version, origin: s.origin, category: s.category })),
      };
      if (connection !== undefined) value.connection = connection === null ? null : connection.label;
      if (catalog.userDir !== null) value.userSkillsDir = catalog.userDir;
      if (catalog.problems.length > 0) value.problems = catalog.problems;
      return jsonResult(value);
    }

    case "get_skill": {
      // 読むたびに今の接続先で引き直す（会話の途中で接続先が変わっても、前の接続先の Skill を渡さない）
      const connection = await connectionContext(deps);
      const catalog = readSkillCatalog(deps.userSkillsDir ?? null, connection ?? null);
      const skill = catalog.skills.find((s) => s.name === args.name);
      if (!skill) {
        const problem = catalog.problems.find((p) => p.name === args.name && p.level === "error");
        const where = connection === undefined ? "" : connection === null ? " (the work screen is not connected, so only built-in Skills and Skills of this PC are available)" : ` for the connection of the work screen (${connection.label})`;
        return simpleError(
          problem ? `Skill "${String(args.name)}" could not be read: ${problem.message}` : `There is no Skill "${String(args.name)}"${where}. Check the name with list_skills.`,
          { available: catalog.skills.map((s) => s.name) },
        );
      }
      // 目次は、本文に Skill の一覧を足して返す（一覧は各 Skill の説明から作るので、本文には書いていない）
      const body = skill.category === "index" ? `${skill.body}\n\n${skillCatalogText(catalog.skills, connection)}` : skill.body;
      const value: Record<string, unknown> = { name: skill.name, version: skill.version, description: skill.description, origin: skill.origin, category: skill.category, body };
      if (skill.origin === "connection" && connection) value.connection = connection.label;
      return jsonResult(value);
    }

    case "save_skill": {
      const input = {
        name: String(args.name ?? ""),
        description: String(args.description ?? ""),
        body: String(args.body ?? ""),
        ...(typeof args.version === "string" ? { version: args.version } : {}),
        ...(args.overwrite === true ? { overwrite: true } : {}),
      };
      if (deps.skillShelf !== undefined && deps.skillShelf !== null) {
        // 保存せず、AI の案として残す。人が設定の「Skill と辞書」で確かめて保存するまで、メンバーにも AI にも届かない
        const connection = await connectionContext(deps);
        const scope = connection ? connection.scopeKey : PC_DRAFT_SCOPE;
        const drafted = deps.skillShelf.saveDraft(scope, input);
        if (!drafted.ok) {
          const errors = [...drafted.check.errors, ...drafted.check.secrets.map((s) => `line ${s.line}: looks like ${s.kind === "assignment" ? "a password or an API key" : "a secret"} (${s.excerpt})`)];
          return simpleError(`${drafted.message} Nothing was kept.`, { errors });
        }
        const value: Record<string, unknown> = {
          draft: drafted.draft.name,
          version: drafted.draft.version,
          connection: connection ? connection.label : null,
          settingsUrl: `${origin}/settings#skills`,
          message:
            `Kept the Skill ${drafted.draft.name} as a draft${connection ? ` for ${connection.label}` : " (the work screen is not connected, so it is a draft for this PC)"}. It is not used until the user checks it and presses Save in Settings > Skills and dictionaries ` +
            "(the work screen also shows a notice). Tell the user this in their language; do not say that it was saved.",
        };
        if (drafted.warnings.length > 0) value.warnings = drafted.warnings;
        return jsonResult(value);
      }
      const saved = saveUserSkill(deps.userSkillsDir ?? null, input);
      if (!saved.ok) return simpleError(saved.message, saved.errors !== undefined ? { errors: saved.errors } : undefined);
      const value: Record<string, unknown> = {
        saved: saved.name,
        version: saved.version,
        created: saved.created,
        path: saved.path,
        message:
          `${saved.created ? "Saved" : "Replaced"} the user Skill ${saved.name}. It can be read with list_skills and get_skill from the next conversation on. ` +
          "To make it available to the Skill feature of Claude Code, run the MX Stage setup again.",
      };
      if (saved.warnings.length > 0) value.warnings = saved.warnings;
      return jsonResult(value);
    }

    case "create_import_session": {
      let ticket: ImportTicket;
      try {
        ticket = await deps.tickets.create();
      } catch {
        return simpleError("Could not issue an upload URL. Check that the MX Stage bridge is running, then try again.");
      }
      const uploadUrl = `${origin}/import/${ticket.importId}`;
      const fileName = typeof args.fileName === "string" && args.fileName ? args.fileName : "file.xlsx";
      const safeName = fileName.replace(/["\\`$\r\n]/g, "_");
      return jsonResult({
        importId: ticket.importId,
        uploadUrl,
        expiresAt: new Date(ticket.expiresAt).toISOString(),
        maxBytes: IMPORT_MAX_BYTES,
        singleUse: true,
        curl: `curl -sS -X POST "${uploadUrl}" -H "X-File-Name: ${encodeURIComponent(safeName)}" -H "Content-Type: application/octet-stream" --data-binary "@${safeName}"`,
        instructions:
          "Run curl with the file path after the @ of --data-binary (the work screen must be open; uploadUrl can be used once). If the result is ok: true, pass this importId to describe_import to check the contents. " +
          "If you do not know the file path or cannot send it, ask the user to drop the file on the open work screen and use the importId that appears in imports of get_status (do not reopen the work screen in a new tab: the new tab would become the target of the work).",
      });
    }

    case "mxstage_update": {
      // 取ってくる先は selfUpdate の中で固定（引数は action だけ。ほかの引数はスキーマが断る）
      const answer = await runUpdateTool(deps.selfUpdate, args);
      return answer.ok ? jsonResult(answer.value) : simpleError(answer.message);
    }

    default:
      return simpleError(`The tool ${name} cannot run in the bridge.`);
  }
}

export function buildBridgeMcpServer(deps: BridgeMcpDeps): McpServer {
  const server = new McpServer({ name: "mxstage", version: deps.version }, { instructions: SERVER_INSTRUCTIONS });
  // この会話（MCP のセッション。橋渡しのプロセス 1 つが 1 つを受け持つ）で、基本手順をもう添えたか
  let guided = false;
  // この会話で読んだ・知らせた既定の Skill（同じ Skill を何度も知らせない）
  const hinted = new Set<string>();
  // この会話で AI に一覧を渡した接続先（変わったら新しい一覧を添える）。undefined はまだ渡していない
  let listedScope: string | null | undefined = undefined;
  for (const name of TOOL_NAMES) {
    const def = TOOL_DEFS[name];
    // 既定値を外した形で公開する（既定値は作業タブが入れる。src/shared/toolDefs.ts の publishedInputSchema）
    const inputSchema: z.ZodObject = publishedInputSchema(def.inputSchema);
    server.registerTool(
      name,
      { title: def.title, description: def.description, inputSchema, annotations: def.annotations },
      async (args: Record<string, unknown>, ctx: ServerContext) => {
        let result = def.runAt === "tab" ? await runTabToolWithProgress(deps, name, args, ctx) : await runWorkerTool(deps, name, args);
        const first = !guided;
        guided = true;
        // 更新の知らせは get_status のたびと、会話で最初の呼び出しに添える（最初が get_status なら 1 回だけ）。
        // get_status 以外の結果には、知らせを案内として足す（文字の内容と structuredContent の mxstageNotes）
        if (name === "get_status") result = withUpdates(result, await collectUpdates(deps));
        else if (first) {
          const text = updatesText(await collectUpdates(deps));
          if (text !== null) result = withGuide(result, text);
        }
        const connection = await connectionContext(deps);
        const scope = connection === undefined ? undefined : (connection?.scopeKey ?? null);
        if (first) result = withGuide(result, sessionGuide(deps.userSkillsDir ?? null, connection));
        else if (scope !== undefined && listedScope !== undefined && scope !== listedScope) result = withGuide(result, connectionChangedText(connection ?? null, listedScope !== null));
        if (scope !== undefined && (first || scope !== listedScope)) listedScope = scope;
        if (name === "get_skill" && typeof args.name === "string") hinted.add(args.name);
        const hint = skillHintText(nextSkillHints(name, args, hinted));
        return hint === null ? result : withGuide(result, hint);
      },
    );
  }
  return server;
}
