import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareClaudeWorkflow } from "../scripts/claude-workflow.mjs";
import { attachVerification } from "./fixtures/verification-receipt.mjs";
import { ledgerAliasBase } from "../codex/hooks/project-ledger-lib.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function fixture(t, runtime = "codex", repoName = "repo") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "native-completion-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, repoName), home = path.join(root, "home");
  const active = path.join(home, `.${runtime}`);
  let hooks = path.join(repoRoot, "codex/hooks");
  if (runtime === "claude") {
    hooks = path.join(active, "hooks");
    const { files } = await prepareClaudeWorkflow(repoRoot, active);
    for (const file of files.filter((item) => /[\\/]hooks[\\/]|[\\/]agent-core-lite[\\/]scripts[\\/]/.test(item.target))) {
      await fs.mkdir(path.dirname(file.target), { recursive: true });
      await fs.writeFile(file.target, file.content);
    }
  }
  const ledgerDir = path.join(active, runtime === "codex" ? "projects" : "workflow/projects", repoName, "ledgers");
  await fs.mkdir(ledgerDir, { recursive: true });
  await fs.mkdir(repo, { recursive: true });
  const ledger = path.join(ledgerDir, "task.md"), sidecar = path.join(ledgerDir, "task.completion.json");
  const source = "export const pageSize = 20;\n";
  await fs.writeFile(path.join(repo, "config.mjs"), source);
  const checked = spawnSync(process.execPath, ["--check", "config.mjs"], { cwd: repo, encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);
  const output = JSON.stringify({ stdout: checked.stdout, stderr: checked.stderr, exitCode: checked.status });
  await fs.writeFile(path.join(ledgerDir, "check.json"), output);
  const contract = {
    schemaVersion: 4, evidencePolicyVersion: 1, ledgerPath: ledger, findings: [], preflights: [],
    verificationPolicy: { mode: "native", reason: "Syntax-only validation of a local configuration change.", strictTriggers: [] },
    requiredEvidence: [{ id: "syntax", status: "present", claim: "The final module parses in Node.", claimScope: "static", evidenceClass: "static", artifactBase: "contract", artifact: "check.json", artifactSha256: digest(output) }],
    nativeVerification: {
      sourceInputs: [{ path: "config.mjs", state: "present", sha256: digest(source) }, { path: "removed.mjs", state: "absent" }],
      checks: [{ evidenceId: "syntax", command: [process.execPath, "--check", "config.mjs"], cwd: ".", exitCode: 0, checkedAt: new Date().toISOString() }],
    },
    remoteChecks: { applicable: false, status: "not_applicable", reason: "Local, non-Git fixture.", checks: [] },
  };
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex") };
  async function save(status = "active", extra = "") {
    await fs.writeFile(ledger, `project_status: ${status}\nrepo_path: ${repo}\ncompletion_contract: ${sidecar}\n${extra}`);
    await fs.writeFile(sidecar, JSON.stringify(contract));
  }
  function rawHook(name, extra = {}, preload) {
    const args = preload ? ["--import", pathToFileURL(preload).href] : [];
    return spawnSync(process.execPath, [...args, path.join(hooks, name)], { cwd: repo, env, encoding: "utf8", timeout: 10000, input: JSON.stringify({ cwd: repo, session_id: "native-session", ...extra }) });
  }
  function hook(name, extra = {}) {
    const result = rawHook(name, extra);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  }
  function cli(extra = []) {
    const result = spawnSync(process.execPath, [path.join(hooks, "validate-project-ledger.mjs"), "--ledger", ledger, "--require-evidence-policy", "--require-completion-policy", ...extra], { cwd: repo, env, encoding: "utf8", timeout: 10000 });
    return { status: result.status, ...JSON.parse(result.stdout) };
  }
  await save();
  return { root, repo, contract, save, hook, rawHook, cli, ledger, ledgerDir, sidecar };
}

test("Windows ledger aliases preserve identity across casing, not different files or directories", () => {
  const win = path.win32;
  const root = win.resolve("C:/Users/Demo/.codex/projects");
  const file = win.join(root, "orders", "ledgers", "task.md");
  assert.equal(ledgerAliasBase(file.toUpperCase(), file, root, win), root.toUpperCase());
  assert.equal(ledgerAliasBase(file.replace("task.md", "other.md"), file, root, win), null);
  assert.equal(ledgerAliasBase(file.replace("orders", "archive"), file, root, win), null);
  assert.equal(ledgerAliasBase(file, file, "D:/projects", win), null);
  assert.equal(ledgerAliasBase("/var/t/Orders/a.md", "/private/var/t/orders/a.md", "/private/var/t", path.posix), null);
});

for (const runtime of ["codex", "claude"]) {
  test(`${runtime}: same stale receipt blocks closure without taking over an unrelated follow-up`, async (t) => {
    const f = await fixture(t, runtime);
    f.contract.verificationPolicy = { mode: "strict", reason: "Required for closure.", strictTriggers: ["explicit-contract"] };
    delete f.contract.nativeVerification;
    f.contract.requiredEvidence = [];
    await f.save("complete");
    const reference = await attachVerification(f.repo, f.sidecar);
    f.contract.verification = reference;
    f.contract.requiredEvidence = [{ id: "marker", status: "present", claim: "The fixture marker is healthy.",
      claimScope: "local", evidenceClass: "unit", ...reference, verificationChecks: ["fixture-marker"] }];
    await f.save("complete");
    assert.equal(f.cli().valid, true);
    f.hook("record-session-provenance.mjs", { ledger_path: f.ledger });
    await fs.writeFile(path.join(f.repo, "verification-marker.txt"), "changed");
    assert.equal(f.cli().valid, false);

    const session = "native-session";
    const transcript = path.join(f.root, runtime === "codex" ? `rollout-test-${session}.jsonl` : `${session}.jsonl`);
    async function stop(id, prompt, reply, beforeStop, { long = false, submit = true } = {}) {
      const timestamp = new Date().toISOString();
      const native = { transcript_path: transcript, ...(runtime === "codex" ? { turn_id: id } : { prompt_id: id }) };
      if (submit) assert.equal(f.hook("guard-project-completion.mjs",
        { ...native, hook_event_name: "UserPromptSubmit", prompt }), null, "submit only observes; it must never block or inject text");
      const messages = runtime === "codex" ? [
        { type: "event_msg", timestamp, payload: { type: "task_started", turn_id: id } },
        { type: "turn_context", timestamp, payload: { turn_id: id } },
        { type: "response_item", timestamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } },
      ] : [
        { type: "user", timestamp, sessionId: session, promptId: id, message: { role: "user", content: prompt } },
        { type: "user", timestamp, sessionId: session, promptId: id, message: { role: "user", content: [{ type: "tool_result", content: "Please close this project." }] } },
      ];
      if (long) {
        // 12/11: the user request was already 4,653,111 bytes behind the deployment answer.
        messages.push({ type: "compacted", timestamp, payload: { summary: ".".repeat(3567941) } });
        messages.push({ type: "response_item", timestamp, payload: { type: "function_call_output", output: ".".repeat(1085170) } });
        if (runtime === "codex") messages.push({ type: "turn_context", timestamp, payload: { turn_id: id } });
      }
      await fs.appendFile(transcript, messages.map(m => JSON.stringify(m)).join("\n") + "\n");
      if (beforeStop) await beforeStop();
      return f.hook("guard-project-completion.mjs", { ...native, hook_event_name: "Stop", last_assistant_message: reply });
    }
    const snapshot = () => Promise.all([f.ledger, f.sidecar, f.ledger.replace(/\.md$/, ".verification.json")].map(async file => {
      const { mtimeNs, ctimeNs } = await fs.stat(file, { bigint: true });
      return [mtimeNs, ctimeNs, await fs.readFile(file)];
    }));
    const before = await snapshot();
    await new Promise(resolve => setTimeout(resolve, 25));
    const release = "把全部檔案都push 然後SSH更新SERVER 並提供左下角登入入口";
    const delivered = "正式站已更新至 1.9.0，左下角可以登入。\n上一輪的報告：\n專案已結案。";
    assert.deepEqual(await stop("publish", release, delivered, undefined, { long: true }), { continue: true });
    assert.deepEqual(await stop("in-flight", release, delivered, undefined, { long: true, submit: false }), { continue: true });
    const closure = await stop("close", "請幫我結案。", "我來處理。");
    assert.equal(closure.decision, "block");
    assert.match(closure.reason, /receipt is stale/i);
    for (const [id, prompt] of [["combined", "請說明原因並結案。"], ["recheck", "請重驗這份結案收據。"]]) {
      assert.match((await stop(id, prompt, "我來處理。")).reason, /receipt is stale/i);
    }
    assert.match((await stop("in-flight-close", "請說明原因並結案。", "我來處理。", undefined,
      { long: true, submit: false })).reason, /receipt is stale/i);
    const followup = await stop("ask", "> 請結案。\n\n上一輪的報告：專案已結案。\n\n這個共用信箱到底是啥問題？",
      "信箱移轉給 B 後，舊帳號 A 仍有資格用這個地址收登入驗證碼。");
    assert.deepEqual(followup, { continue: true });
    for (const [id, prompt] of [["login", "這是新版登入入口，請重新驗證它。"], ["check", "左下角登入按鈕，核對一下它。"],
      ["english", "Please close it."], ["mark", "Mark it."], ["ledger", "請核對一下 ledger。"]]) {
      assert.deepEqual(await stop(id, prompt, delivered), { continue: true }, prompt);
    }
    assert.deepEqual(await stop("native-login", "新版登入入口，請重新驗證它。", delivered, undefined,
      { submit: false, long: true }), { continue: true });
    assert.match((await stop("mark-project", "Mark the project as complete.", "OK")).reason, /receipt is stale/i);
    assert.deepEqual(await stop("hold", "先不要結案。請解釋信箱移轉。", "舊帳號仍能要求登入碼。"), { continue: true });
    assert.deepEqual(await snapshot(), before, "the ledger, contract and receipt must not be touched");
    assert.deepEqual(await stop("touch", release, delivered, () => fs.utimes(f.ledger, new Date(), new Date())),
      { continue: true }, "a timestamp change alone is not a completion");
    await f.save("active");
    const marked = await stop("write", "繼續處理。", "已處理。", () => f.save("complete"));
    assert.equal(marked.decision, "block", "an actual completion write still requires valid evidence");
    assert.match(marked.reason, /receipt is stale/i);
  });

  test(`${runtime}: ordinary Stop reads only the session ledger, including a bind after submit`, async (t) => {
    const f = await fixture(t, runtime);
    const guard = "guard-project-completion.mjs";
    const preload = path.join(f.root, "trace.mjs");
    await fs.writeFile(preload, [
      'import { promises as fs } from "node:fs";',
      'for (const op of ["readdir", "readFile"]) {',
      '  const fn = fs[op];',
      '  fs[op] = (file, ...args) => { process.stderr.write(op + ":" + file + "\\n"); return fn(file, ...args); };',
      '}',
    ].join("\n"));
    await fs.writeFile(path.join(f.ledgerDir, "unrelated.md"), "project_status: active\nrepo_path: " + f.repo);
    const submit = turn_id => f.hook(guard, { hook_event_name: "UserPromptSubmit", turn_id, prompt: "繼續處理。" });
    function stop(turn_id) {
      const run = f.rawHook(guard, { hook_event_name: "Stop", turn_id }, preload);
      assert.equal(run.status, 0, run.stderr);
      assert.doesNotMatch(run.stderr, /readdir:.*[\\/]projects(?:\r?\n|[\\/])|readdir:.*[\\/]ledgers|unrelated\.md/i, "STOP_MUST_NOT_SCAN");
      return JSON.parse(run.stdout);
    }
    await f.save("active");
    submit("unbound");
    assert.deepEqual(stop("unbound"), { continue: true });
    submit("bind");
    f.hook("record-session-provenance.mjs", { ledger_path: f.ledger });
    await fs.appendFile(path.join(f.repo, "config.mjs"), "// changed\n");
    await f.save("complete");
    assert.equal(stop("bind").decision, "block", "MID_TURN_BIND_MUST_BLOCK");
    submit("bound");
    assert.deepEqual(stop("bound"), { continue: true });
  });

  test(`${runtime}: a replaced bound ledger cannot redirect Stop to another file`, { skip: process.platform === "win32" }, async (t) => {
    const f = await fixture(t, runtime);
    await f.save("complete");
    f.hook("record-session-provenance.mjs", { ledger_path: f.ledger });
    const other = path.join(f.root, "outside.md");
    await fs.rename(f.ledger, other);
    await fs.symlink(other, f.ledger);
    const result = f.hook("guard-project-completion.mjs");
    assert.equal(result.continue, true);
    assert.match(result.systemMessage, /could not resolve/);
  });

  test(`${runtime}: accept an alias above the project but reject redirected ledger directories`, { skip: process.platform === "win32" }, async (t) => {
    const f = await fixture(t, runtime);
    const projects = path.dirname(path.dirname(f.ledgerDir));
    const alias = path.join(f.root, "alias");
    await fs.symlink(projects, alias, "dir");
    await f.save("complete");
    f.hook("record-session-provenance.mjs", { ledger_path: f.ledger });
    await fs.appendFile(path.join(f.repo, "config.mjs"), "// stale evidence\n");
    const index = path.join(projects, ".session-bindings", digest("native-session") + ".json");
    const binding = JSON.parse(await fs.readFile(index, "utf8"));
    binding.ledgerPath = path.join(alias, path.relative(projects, f.ledger));
    await fs.writeFile(index, JSON.stringify(binding));
    assert.equal(f.hook("guard-project-completion.mjs").decision, "block", "ROOT_ALIAS_MUST_BLOCK");
    const sibling = path.join(f.ledgerDir, "sibling");
    await fs.mkdir(sibling);
    await fs.copyFile(f.ledger, path.join(sibling, "task.md"));
    await fs.symlink(sibling, path.join(f.ledgerDir, "redirect"), "dir");
    binding.ledgerPath = path.join(f.ledgerDir, "redirect", "task.md");
    await fs.writeFile(index, JSON.stringify(binding));
    assert.match(f.hook("guard-project-completion.mjs").systemMessage, /could not resolve/);
  });

  test(`${runtime}: bound checkout survives another event cwd for resume and Stop`, async (t) => {
    const f = await fixture(t, runtime, ".dotfiles");
    const chat = path.join(f.root, "chat");
    await fs.mkdir(chat);
    const record = "record-session-provenance.mjs", resume = "resume-project-ledger.mjs", stop = "guard-project-completion.mjs";
    f.hook(record, { cwd: chat, source: "startup" });
    await f.save("active", "next_instruction: Follow the bound checkout.\n");
    f.hook(record, { ledger_path: f.ledger });
    f.hook(record, { cwd: chat, source: "compact" });
    assert.match(f.hook(resume, { cwd: chat }).hookSpecificOutput.additionalContext, /Follow the bound checkout/);
    await f.save("complete");
    assert.equal(f.hook(stop, { cwd: chat }).decision, undefined);
    await fs.appendFile(path.join(f.repo, "config.mjs"), "// stale evidence\n");
    assert.equal(f.hook(stop, { cwd: chat }).decision, "block", "BOUND_CHECKOUT_MUST_BLOCK");
    assert.equal(f.hook(stop, { cwd: chat, session_id: "another-session" }).decision, undefined);
    // Pre-index installations can leave an unbound record in chat next to the actual binding.
    const projects = path.dirname(path.dirname(f.ledgerDir));
    await fs.rm(path.join(projects, ".session-bindings", digest("native-session") + ".json"));
    const previous = path.join(path.dirname(f.ledgerDir), "sessions/native-session.json");
    await fs.writeFile(previous, JSON.stringify({ schemaVersion: 2, sessionId: "native-session", ledgerPath: f.ledger,
      events: [{ cwd: f.repo, scopeRoot: f.repo, ledgerPath: f.ledger }] }));
    assert.equal(f.hook(stop, { cwd: chat }).decision, "block", "LEGACY_BINDING_MUST_BLOCK");
  });

  test(`${runtime}: a delayed unbound snapshot cannot lower a bound ledger's strict requirement`, async (t) => {
    const f = await fixture(t, runtime);
    const recorder = "record-session-provenance.mjs";
    f.hook(recorder, { source: "startup" });
    const record = path.join(path.dirname(f.ledgerDir), "sessions/native-session.json");
    const stale = await fs.readFile(record);
    await f.save("active", "verification_mode: strict\n");
    f.hook(recorder, { ledger_path: f.ledger });
    await fs.writeFile(record, stale); // final rename from a recorder that started before bind
    await f.save("complete");
    assert.equal(f.hook("guard-project-completion.mjs").decision, "block", "STRICT_BINDING_MUST_SURVIVE");
  });

  test(`${runtime}: an existing Windows ledger spelling retains its identity`, { skip: process.platform !== "win32" }, async (t) => {
    const f = await fixture(t, runtime);
    const input = { ledger_path: f.ledger.toUpperCase() };
    f.hook("record-session-provenance.mjs", input);
    await f.save("complete");
    await fs.appendFile(path.join(f.repo, "config.mjs"), "// stale evidence\n");
    const projects = path.dirname(path.dirname(f.ledgerDir));
    const index = path.join(projects, ".session-bindings", digest("native-session") + ".json");
    const stored = JSON.parse(await fs.readFile(index, "utf8"));
    stored.ledgerPath = stored.ledgerPath.toUpperCase();
    await fs.writeFile(index, JSON.stringify(stored));
    assert.equal(f.hook("guard-project-completion.mjs", { cwd: f.repo.toUpperCase() }).decision, "block");
  });

  test(`${runtime}: a symlink at the expected sidecar cannot authorize its external target`, { skip: process.platform === "win32" }, async (t) => {
    const f = await fixture(t, runtime);
    f.hook("record-session-provenance.mjs", { ledger_path: f.ledger });
    await f.save("complete");
    const external = path.join(f.root, "external");
    await fs.mkdir(external);
    const target = path.join(external, "shared.json");
    await fs.rename(f.sidecar, target);
    await fs.copyFile(path.join(f.ledgerDir, "check.json"), path.join(external, "check.json"));
    await fs.symlink(target, f.sidecar);
    await fs.writeFile(f.ledger, `project_status: complete\nrepo_path: ${f.repo}\ncompletion_contract: ${target}\n`);
    const result = f.cli();
    assert.equal(result.valid, false, "An external target must not become the owning sibling sidecar");
    assert.match(result.errors.join("; "), /sibling sidecar/);
    assert.equal(f.hook("guard-project-completion.mjs").decision, "block");
  });

  test(`${runtime}: a symlink alias binds the same ledger and survives compact`, async (t) => {
    const f = await fixture(t, runtime);
    const alias = path.join(f.root, "ledger-alias");
    await fs.symlink(await fs.realpath(f.ledgerDir), alias, process.platform === "win32" ? "junction" : "dir");
    await f.save("active", "next_instruction: Resume the aliased task.\n");
    f.hook("record-session-provenance.mjs", { ledger_path: path.join(alias, "task.md") });
    f.hook("record-session-provenance.mjs", { source: "compact" });
    const resumed = f.hook("resume-project-ledger.mjs", { source: "compact" }).hookSpecificOutput.additionalContext;
    assert.match(resumed, /Resume the aliased task\./);
    await f.save("complete");
    assert.equal(f.cli().valid, true);
    const completion = f.hook("guard-project-completion.mjs");
    assert.equal(completion.decision, undefined, JSON.stringify(completion));
  });

  test(`${runtime}: canonicalization still rejects a ledger for another checkout`, async (t) => {
    const f = await fixture(t, runtime);
    const other = path.join(f.ledgerDir, "other.md");
    await fs.writeFile(other, `project_status: active\nrepo_path: ${path.join(f.root, "other-repo")}\n`);
    const alias = path.join(f.root, "ledger-alias");
    await fs.symlink(await fs.realpath(f.ledgerDir), alias, process.platform === "win32" ? "junction" : "dir");
    const result = f.rawHook("record-session-provenance.mjs", { ledger_path: path.join(alias, "other.md") });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ledger_path must identify a ledger for the current checkout/);
  });

  test(`${runtime}: low-risk Project completes through CLI and Stop without a full-repo receipt`, async (t) => {
    const f = await fixture(t, runtime);
    const unrelated = await fs.open(path.join(f.repo, "unrelated-large-asset.bin"), "w");
    await unrelated.truncate(33 * 1024 * 1024); await unrelated.close();
    f.hook("record-session-provenance.mjs", { ledger_path: f.ledger });
    await f.save("complete");
    const result = f.cli();
    assert.equal(result.valid, true, JSON.stringify(result));
    assert.equal(f.hook("guard-project-completion.mjs").decision, undefined, "NATIVE_COMPLETION_ASSERT");
    assert.equal(f.cli(["--require-verification"]).valid, false);
  });

  test(`${runtime}: compact resumes only the explicitly bound Project`, async (t) => {
    const f = await fixture(t, runtime);
    await f.save("active", "next_instruction: Continue task A only.\n");
    f.hook("record-session-provenance.mjs", { ledger_path: f.ledger });
    const other = path.join(f.ledgerDir, "other.md");
    await fs.writeFile(other, `project_status: active\nrepo_path: ${f.repo}\nnext_instruction: Continue task B only.\n`);
    await fs.utimes(f.ledger, new Date(1000), new Date(1000));
    await fs.utimes(other, new Date(2000), new Date(2000));
    f.hook("record-session-provenance.mjs", { source: "compact" });
    const resumed = f.hook("resume-project-ledger.mjs", { source: "compact" }).hookSpecificOutput.additionalContext;
    assert.match(resumed, /Continue task A only\./);
    assert.doesNotMatch(resumed, /Continue task B only\./);
    const unbound = f.hook("resume-project-ledger.mjs", { session_id: "unbound" }).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(unbound, /Continue task [AB] only\./);
  });
}

for (const change of ["edit", "delete", "create-absent", "artifact"]) {
  test(`native completion rejects stale ${change} evidence`, async (t) => {
    const f = await fixture(t); await f.save("complete");
    assert.equal(f.cli().valid, true);
    if (change === "edit") await fs.writeFile(path.join(f.repo, "config.mjs"), "export const pageSize = 40;\n");
    if (change === "delete") await fs.unlink(path.join(f.repo, "config.mjs"));
    if (change === "create-absent") await fs.writeFile(path.join(f.repo, "removed.mjs"), "restored");
    if (change === "artifact") await fs.writeFile(path.join(f.ledgerDir, "check.json"), "invented success");
    assert.equal(f.cli().valid, false, "NATIVE_FRESHNESS_ASSERT");
  });
}

const invalidCases = [
  ["wrong owning ledger", (c) => { c.ledgerPath += ".other"; }],
  ["empty sources", (c) => { c.nativeVerification.sourceInputs = []; }],
  ["empty checks", (c) => { c.nativeVerification.checks = []; }],
  ["failed check", (c) => { c.nativeVerification.checks[0].exitCode = 1; }],
  ["blank reason", (c) => { c.verificationPolicy.reason = " \t"; }],
  ["blank command", (c) => { c.nativeVerification.checks[0].command = [" "]; }],
  ["source escape", (c) => { c.nativeVerification.sourceInputs[0].path = "../secret"; }],
  ["artifact escape", (c) => { c.requiredEvidence[0].artifact = "../secret"; }],
  ["missing execution", (c) => { c.nativeVerification.checks[0].evidenceId = "unrelated"; }],
  ["declared strict risk", (c) => { c.verificationPolicy.strictTriggers = ["shared-state"]; }],
  ["strict without receipt", (c) => { c.verificationPolicy.mode = "strict"; delete c.nativeVerification; c.requiredEvidence[0].claimScope = "local"; c.requiredEvidence[0].evidenceClass = "unit"; }],
];
for (const [name, mutate] of invalidCases) {
  test(`native contract rejects ${name}`, async (t) => {
    const f = await fixture(t); mutate(f.contract); await f.save("complete");
    assert.equal(f.cli().valid, false);
  });
}

test("an explicit strict ledger requirement cannot be downgraded by native policy", async (t) => {
  const f = await fixture(t); await f.save("complete", "verification_mode: strict\n");
  assert.equal(f.cli().valid, false);
});

test("v4 strict completion accepts a current runner receipt and rejects subsequent source changes", async (t) => {
  const f = await fixture(t);
  f.contract.verificationPolicy = { mode: "strict", reason: "This task explicitly requires a runner receipt.", strictTriggers: ["explicit-contract"] };
  delete f.contract.nativeVerification;
  f.contract.requiredEvidence = [];
  await f.save("complete");
  const reference = await attachVerification(f.repo, f.sidecar);
  f.contract.verification = reference;
  f.contract.requiredEvidence = [{ id: "marker", status: "present", claim: "The process reads a healthy fixture marker.", claimScope: "local", evidenceClass: "unit", ...reference, verificationChecks: ["fixture-marker"] }];
  await f.save("complete");
  assert.equal(f.cli().valid, true);
  await fs.writeFile(path.join(f.repo, "verification-marker.txt"), "changed");
  assert.equal(f.cli().valid, false);
});

test("Stop remembers an observed strict policy even if the sidecar is rewritten", async (t) => {
  const f = await fixture(t);
  const native = structuredClone(f.contract);
  f.contract.verificationPolicy.mode = "strict";
  delete f.contract.nativeVerification;
  await f.save(); f.hook("record-session-provenance.mjs", { ledger_path: f.ledger });
  Object.assign(f.contract, native); await f.save("complete");
  assert.equal(f.hook("guard-project-completion.mjs").decision, "block");
});

for (const version of [2, 3]) {
  test(`legacy v${version} completion still requires the shared receipt`, async (t) => {
    const f = await fixture(t);
    f.contract.schemaVersion = version;
    delete f.contract.verificationPolicy; delete f.contract.nativeVerification;
    if (version === 2) delete f.contract.remoteChecks;
    f.contract.requiredEvidence[0].claimScope = "local";
    f.contract.requiredEvidence[0].evidenceClass = "unit";
    await f.save(); f.hook("record-session-provenance.mjs", { ledger_path: f.ledger });
    await f.save("complete");
    assert.equal(f.cli().valid, false);
    assert.equal(f.hook("guard-project-completion.mjs").decision, "block");
  });
}

for (const runtime of ["codex", "claude"]) {
  test(`${runtime}: documented repo-local roots support binding, resume and Stop`, async (t) => {
    const f = await fixture(t, runtime);
    for (const dir of [path.join("." + runtime, "ledgers"), path.join("docs", runtime, "ledgers"), "custom-ledgers"]) {
      const ledger = path.join(f.repo, dir, "task.md");
      await fs.mkdir(path.dirname(ledger), { recursive: true });
      const write = status => fs.writeFile(ledger, "project_status: " + status + "\nrepo_path: " + f.repo + "\n");
      await write("active");
      const bind = f.rawHook("record-session-provenance.mjs", { ledger_path: ledger });
      if (dir === "custom-ledgers") {
        assert.equal(bind.status, 1);
        continue;
      }
      assert.equal(bind.status, 0, bind.stderr);
      assert.ok(f.hook("resume-project-ledger.mjs").hookSpecificOutput.additionalContext.includes(ledger));
      await write("complete");
      assert.equal(f.hook("guard-project-completion.mjs").decision, "block");
    }
  });
}
