import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  canonicalPath,
  findSessionBinding,
  readBoundedRegularFile,
  readBoundLedger,
  sessionBindingPath,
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

// The submit event observes only the current request and bound status. It never blocks.
const statePath = (id) => sessionBindingPath(id) + ".completion-turn";
const turnKey = (input) => input.turn_id || input.prompt_id || null;

function requestsCompletion(prompt) {
  if (typeof prompt !== "string") return false;
  const own = prompt.replace(/\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)/g, " ").split(/^## My request:\s*$/m).at(-1)
    .replace(/^\s*>[^\n]*|「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"/gm, " ")
    .replace(/(?:^|\n)\s*(?:舊報告|原文|上一輪(?:報告)?)[：:][^\n]*(?:\n(?!\s*\n)[^\n]+)*/g, " ")
    .replace(/\*\*/g, "").replace(/^\s*(?:[-*]|\d+[.)])\s+/gm, "");
  // A pronoun or a generic request to inspect a ledger doesn't identify a closure.
  const cn = /^(?:(?:請(?:幫我)?|麻煩(?:你)?|幫我|接著|直接|現在|這輪|正式|要|把|將|一起|也|再|就)\s*)*(?:(?:這個|這項|這份|本次|本輪|本)?(?:專案|任務|案件|工作|ledger)\s*)?(?:結案(?:收尾)?|收尾結案|標(?:記|示)?(?:成|為)?\s*(?:已完成|完成|complete)|(?:重新(?:驗收|驗證)|重驗|核對)(?:一下)?\s*(?:這份|這個|目前的|本案的|先前的|該)?(?:結案(?:驗證)?(?:收據|證據)?|完成收據|專案收據|verification receipt))(?:吧|了)?[。.!！]?$/iu;
  const en = /^(?:please\s+)?(?:(?:close(?:\s+out)?|finali[sz]e)\s+(?:(?:this|the|our)\s+)?(?:project|task|case)|mark\s+(?:(?:this|the|our)\s+)?(?:project|task|case)\s+(?:as\s+)?(?:completed?|done|closed)|(?:recheck|revalidate|verify)\s+(?:(?:this|the|its|our)\s+)?(?:completion(?:\s+(?:receipt|evidence))?|verification receipt))[.!]?$/i;
  let requested = false;
  for (const part of own.split(/(?<=[。！？!?；;])|[\n，,]|(?:並且|並|然後|接著|但(?:是)?|\s+(?:and(?:\s+then)?|then|but)\s+)(?=\s*(?:請|幫我|直接|要|先|不|別|結案|收尾|重驗|重新|核對|把|將|close|finali[sz]e|mark|recheck|revalidate|verify|do\s+not|don't))/iu)) {
    const s = part.trim();
    if (/^(?:請|這輪|先|但|現在|\s)*(?:不要|不用|別|不必|暫不|do\s+not|don't)\s*(?:再|先)?\s*(?:結案|重驗|重新驗收|close|finali[sz]e|revalidate)/iu.test(s)) requested = false;
    else if (cn.test(s) || en.test(s)) requested = true;
  }
  return requested;
}

async function readState(file) {
  try { return JSON.parse(await readBoundedRegularFile(file, { maxBytes: 16384 })); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

async function captureTurn(input) {
  if (typeof input.prompt !== "string") return;
  const at = Date.now(), binding = await findSessionBinding(input.session_id);
  const ledgerPath = binding?.ledgerPath ? await canonicalPath(binding.ledgerPath) : null;
  const before = ledgerPath ? (await readBoundLedger(binding.ledgerPath,
    binding.cwd ?? input.cwd ?? process.cwd(), binding.scopeRoot))?.status ?? null : null;
  const dest = statePath(input.session_id), temp = dest + "." + randomUUID() + ".tmp";
  await mkdir(path.dirname(dest), { recursive: true });
  try {
    await writeFile(temp, JSON.stringify({ turn: turnKey(input), transcript: input.transcript_path || null,
      at, ledgerPath, before, requested: requestsCompletion(input.prompt) }), { flag: "wx", mode: 0o600 });
    await rename(temp, dest);
  } finally { await rm(temp, { force: true }); }
}

// In-flight sessions may already have passed submit when updated. Walk back to the
// native turn boundary, skipping oversized individual records (e.g. compaction).
async function* recentRows(handle) {
  let pos = (await handle.stat()).size, carry = Buffer.alloc(0), oversized = false;
  while (pos > 0) {
    const count = Math.min(pos, 128 * 1024), block = Buffer.alloc(count);
    pos -= count;
    if ((await handle.read(block, 0, count, pos)).bytesRead !== count) return;
    let end = count;
    while (end > 0) {
      const nl = block.lastIndexOf(10, end - 1), fragment = block.subarray(nl + 1, end);
      if (!oversized && fragment.length + carry.length <= 1024 * 1024) {
        carry = carry.length ? Buffer.concat([fragment, carry]) : fragment;
      } else { oversized = true; carry = Buffer.alloc(0); }
      if (nl < 0) break;
      if (!oversized && carry.length) yield carry.toString("utf8");
      oversized = false; carry = Buffer.alloc(0); end = nl;
    }
  }
  if (!oversized && carry.length) yield carry.toString("utf8");
}

async function nativeTurn(input) {
  const file = input.transcript_path;
  if (typeof file !== "string" || !path.isAbsolute(file) || !/^[\w-]+$/.test(input.session_id)) return null;
  const name = path.basename(file), codex = name.endsWith("-" + input.session_id + ".jsonl");
  if (codex ? !input.turn_id : name !== input.session_id + ".jsonl") return null;
  let handle, prompt = null;
  try {
    if (!(await lstat(file)).isFile()) return null;
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    if (!(await handle.stat()).isFile()) return null;
    for await (const line of recentRows(handle)) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e) continue;
      const p = e.payload;
      if (codex) {
        if (e.type === "turn_context" && p?.turn_id !== input.turn_id) return null;
        if (e.type === "event_msg" && p?.type === "task_started")
          return p.turn_id === input.turn_id && prompt !== null ? { at: Date.parse(e.timestamp), requested: requestsCompletion(prompt) } : null;
        let text;
        if (e.type === "event_msg" && p?.type === "user_message") text = p.message;
        if (e.type === "response_item" && p?.type === "message" && p.role === "user" && Array.isArray(p.content))
          text = p.content.filter(x => x?.type === "input_text").map(x => x.text).join("\n");
        if (prompt === null && typeof text === "string" && !/^\s*(?:<|# AGENTS\.md instructions)/.test(text)) prompt = text;
      } else if (e.type === "user" && e.sessionId === input.session_id && !e.isMeta && !e.isSidechain &&
          !e.isCompactSummary && e.message?.role === "user") {
        const c = e.message.content;
        const text = typeof c === "string" ? c : Array.isArray(c) && !c.some(x => x?.type === "tool_result") &&
          c.filter(x => x?.type === "text").map(x => x.text).join("\n");
        if (text) return !input.prompt_id || e.promptId === input.prompt_id ?
          { at: Date.parse(e.timestamp), requested: requestsCompletion(text) } : null;
      }
    }
  } catch { return null; }
  finally { if (handle) await handle.close(); }
  return null;
}

async function submittedTurn(input) {
  const key = turnKey(input);
  if (!key && !input.transcript_path) return null;
  let captured;
  try { captured = await readState(statePath(input.session_id)); } catch { /* use native evidence */ }
  return captured && (key ? captured.turn === key :
    captured.turn == null && captured.transcript === input.transcript_path) ? captured : null;
}

async function checksCompletionThisTurn(input, ledger, provenance, captured) {
  // Direct validators and older hosts with no native turn envelope keep their explicit check.
  if (!turnKey(input) && !input.transcript_path) return true;
  const turn = captured ?? await nativeTurn(input);
  if (turn?.requested && (!captured?.ledgerPath || captured.ledgerPath === ledger.filePath)) return true;
  if (!Number.isFinite(turn?.at) || turn.at > Date.now()) return false;
  if (captured?.ledgerPath === ledger.filePath && captured.before)
    return captured.before !== "complete";
  // A ledger first bound after submit also has an observed starting status.
  const bound = provenance?.events?.find(e => e.ledgerPath === ledger.filePath && e.boundStatus && Date.parse(e.recordedAt) >= turn.at);
  if (bound && bound.boundStatus !== "complete") return true;
  // A new ledger first written as complete is a closure too; touching an old one is not.
  const { birthtimeMs } = await lstat(ledger.filePath);
  return birthtimeMs > 0 && birthtimeMs >= turn.at;
}

async function main() {
  const input = await readHookInput();
  if (!input.session_id || !sessionBindingPath(input.session_id)) return continueTurn();
  if (input.hook_event_name === "UserPromptSubmit") {
    try { await captureTurn(input); } catch (e) { process.stderr.write("Completion turn snapshot unavailable: " + e.message + "\n"); }
    return;
  }
  if (input.stop_hook_active === true) return continueTurn();

  const captured = await submittedTurn(input);
  const { scopeRoot, ledgers, provenance, ledgerPath, ledger } =
    await sessionLedgerContext(input.cwd || process.cwd(), input.session_id, { stop: true, submittedUnbound: captured?.ledgerPath === null });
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
  if (!await checksCompletionThisTurn(input, ledger, provenance, captured)) return continueTurn();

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
