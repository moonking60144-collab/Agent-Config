import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import {
  canonicalPath,
  boundedFileSha256,
  legacyCompletionBaseline,
  sessionLedgerContext,
  strictBindingMarker,
  readHookInput,
} from "./project-ledger-lib.mjs";
import { evaluateLedgerCompletion } from "./validate-project-ledger.mjs";

function continueTurn(systemMessage = null) {
  process.stdout.write(JSON.stringify({
    continue: true,
    ...(systemMessage ? { systemMessage } : {}),
  }));
}

// Stop carries no user prompt. Look only at the native turn, never at an older
// "complete" message in this chat. An unavailable transcript keeps the legacy check.
async function stopTurn(input) {
  const file = input.transcript_path;
  if (typeof file !== "string" || !path.isAbsolute(file) ||
      !/^[\w-]+$/.test(input.session_id)) return null;
  const name = path.basename(file);
  const codex = name.endsWith(`-${input.session_id}.jsonl`);
  if (codex ? !input.turn_id : name !== `${input.session_id}.jsonl`) return null;
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const size = Math.min(stat.size, 4 * 1024 * 1024);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buf, 0, size, stat.size - size);
    const lines = buf.toString("utf8", 0, bytesRead).split("\n");
    if (stat.size > size) lines.shift();
    let turn = null;
    for (const line of lines) {
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const p = entry?.payload;
      if (codex) {
        if (entry.type === "turn_context" || (entry.type === "event_msg" && p?.type === "task_started")) {
          if (p?.turn_id !== input.turn_id) turn = null;
          else if (!turn) turn = { start: Date.parse(entry.timestamp), prompt: "" };
        } else if (turn && entry.type === "event_msg" && p?.type === "user_message" && typeof p.message === "string") {
          turn.prompt = p.message;
        } else if (turn && entry.type === "response_item" && p?.type === "message" && p.role === "user") {
          const message = p.content?.filter(x => x?.type === "input_text").map(x => x.text).join("\n");
          if (message && !/^\s*(?:<|# AGENTS\.md instructions)/.test(message)) turn.prompt = message;
        }
      } else if (entry.type === "user" && entry.sessionId === input.session_id &&
          !entry.isMeta && !entry.isSidechain && !entry.isCompactSummary && entry.message?.role === "user") {
        const content = entry.message.content;
        const prompt = typeof content === "string" ? content :
          Array.isArray(content) && !content.some(x => x?.type === "tool_result") &&
          content.filter(x => x?.type === "text").map(x => x.text).join("\n");
        if (prompt) turn = !input.prompt_id || entry.promptId === input.prompt_id ?
          { start: Date.parse(entry.timestamp), prompt } : null;
      }
    }
    return turn?.prompt && Number.isFinite(turn.start) && turn.start <= Date.now() ? turn : null;
  } catch { return null; }
  finally { if (handle) await handle.close(); }
}

function closingStatement(text, assistant = false) {
  if (typeof text !== "string") return false;
  // A pasted audit, quoted instruction, or question about closure is not a request to close.
  const prose = text.replace(/```[\s\S]*?(?:```|$)|^\s*>[^\n]*|「[^」\n]*」|“[^”\n]*”/gm, " ").replace(/\*\*/g, "");
  const clauses = prose.split(/(?<=[。！？!?；;])|[\n，,]/u).map(s => s.trim()).filter(Boolean);
  const request = /^(?:(?:ok|好[了的]?|那就|現在|這輪|直接|請|幫我|把|將|正式|可以|要|this turn)\s*)*(?:(?:這個|這項|這次|本輪|本次|本)?(?:專案|任務|工作|案件|project|task)\s*)?(?:結案|收尾結案|標(?:記|示)?(?:成|為)?(?:已完成|完成|complete))\s*(?:吧|了)?[。！!.]?$/iu;
  const english = /^(?:please\s+)?(?:close(?:\s+out)?|finali[sz]e|mark)\s+(?:(?:this|the|our)\s+)?(?:project|task|case|it)(?:\s+(?:as\s+)?(?:complete[d]?|done|closed))?[.!]?$/i;
  const claim = /^(?:(?:我|我們|本輪|本次|現在|現已|已經|已|將|已將|把|正式|這個|這項|本)\s*)*(?:(?:專案|任務|案件)\s*)?(?:已(?:經)?(?:正式)?結案|結案了|(?:專案|任務)(?:已)?標記為(?:已完成|complete))\s*[。！!.]?$/iu;
  return clauses.some(s => assistant ? claim.test(s) ||
    /^(?:(?:this|the) (?:project|task|case) (?:is|has been) (?:now )?(?:complete[d]?|closed)|i(?:'ve| have) (?:closed|completed) (?:this|the) (?:project|task|case))[.!]?$/i.test(s) :
    request.test(s) || english.test(s));
}

async function checksCompletionThisTurn(input, ledger) {
  const turn = await stopTurn(input);
  if (!turn || closingStatement(turn.prompt) || closingStatement(input.last_assistant_message, true)) return true;
  // A real write marking this bound ledger complete must be checked even if nobody said "close".
  const stat = await lstat(ledger.filePath);
  return Math.max(stat.mtimeMs, stat.ctimeMs) >= turn.start;
}

async function main() {
  const input = await readHookInput();
  if (input.stop_hook_active === true || !input.session_id) return continueTurn();

  const { scopeRoot, ledgers, provenance, ledgerPath, ledger } =
    await sessionLedgerContext(input.cwd || process.cwd(), input.session_id);
  if (!ledger) {
    if (ledgerPath) return continueTurn(`Project completion guard could not resolve the session-bound ledger: ${ledgerPath}`);
    const legacy = legacyCompletionBaseline(provenance);
    if (legacy) {
      if (await legacyCompletionChanged(legacy, ledgers)) {
        return continueTurn("舊 session 尚未綁定 ledger，本次 Stop 未驗證結案。若正在結束自己的 Project，先用目前 session_id 綁定該 ledger 並執行完成驗證；不要修改其他任務。");
      }
    }
    return continueTurn();
  }
  if (ledger.status !== "complete") return continueTurn();
  if (!await checksCompletionThisTurn(input, ledger)) return continueTurn();

  // A checkout can host several independent tasks. Only an explicit binding assigns this Stop.
  const strictPaths = [...(provenance?.strictLedgerPaths ?? []),
    ...(provenance?.baselineLedgers ?? []).filter((item) => item.strictVerificationRequired).map((item) => item.filePath)];
  const knownStrict = (await Promise.all(strictPaths.map(canonicalPath))).includes(ledger.filePath)
    || await boundedFileSha256(strictBindingMarker(input.session_id, ledger.filePath)) !== null;
  const result = await evaluateLedgerCompletion(ledger.filePath, scopeRoot, {
    requireEvidencePolicy: true, requireCompletionPolicy: true, requireVerification: Boolean(knownStrict),
  });
  if (!result.errors.length && !result.blockers.length) return continueTurn();
  const details = [...result.errors, ...result.blockers].slice(0, 6).join("; ");
  process.stdout.write(JSON.stringify({
    decision: "block",
    reason: `Session-bound project ledger ${ledger.filePath} was marked complete without satisfying its structured completion contract: ${details}. Restore project_status to active or resolve/waive the recorded items with evidence.`,
  }));
}

async function legacyCompletionChanged(baseline, ledgers) {
  const previous = new Map(await Promise.all(baseline.map(async (item) => [await canonicalPath(item.filePath), item])));
  for (const ledger of ledgers) {
    if (ledger.status !== "complete") continue;
    const before = previous.get(ledger.filePath);
    if (!before || before.updatedAt !== ledger.updatedAt) return true;
    if (before.contentSha256 !== undefined &&
        before.contentSha256 !== createHash("sha256").update(ledger.content).digest("hex")) return true;
    // null is a recorded absence; undefined means this older snapshot has no digest to compare.
    if (before.completionContractSha256 !== undefined &&
        before.completionContractSha256 !== await boundedFileSha256(ledger.completionContract)) return true;
  }
  return false;
}

main().catch((error) => {
  continueTurn(`Project completion guard failed open: ${error instanceof Error ? error.message : String(error)}`);
});
