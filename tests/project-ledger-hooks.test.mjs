import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateCompletionContract } from "../codex/hooks/validate-project-ledger.mjs";
import { attachVerification } from "./fixtures/verification-receipt.mjs";
import { runPlan, gitEnvForRepo } from "../codex/skills/agent-core-lite/scripts/verify-change.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const guardPath = path.join(repoRoot, "codex", "hooks", "guard-project-completion.mjs");
const provenancePath = path.join(repoRoot, "codex", "hooks", "record-session-provenance.mjs");
const validatorPath = path.join(repoRoot, "codex", "hooks", "validate-project-ledger.mjs");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-ledger-hooks-"));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const ledgerDir = path.join(home, ".codex", "projects", "repo", "ledgers");
  await fs.mkdir(path.join(repo, ".git"), { recursive: true });
  await fs.mkdir(ledgerDir, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { home, repo, ledgerDir };
}

function baseContract(ledgerPath) {
  return { schemaVersion: 1, ledgerPath, findings: [], requiredEvidence: [], preflights: [] };
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function runHook(script, cwd, home, input) {
  const result = spawnSync(process.execPath, [script], {
    cwd,
    input: JSON.stringify(input),
    encoding: "utf8",
    timeout: 3_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex") },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : null;
}

test("completion contract blocks open findings and missing evidence", () => {
  const ledgerPath = "/tmp/project.md";
  const contract = baseContract(ledgerPath);
  contract.findings.push({ id: "P1-state", severity: "P1", status: "open", blockingCompletion: true, evidence: [] });
  contract.requiredEvidence.push({ id: "representative-runtime", status: "missing" });
  const result = validateCompletionContract(contract, ledgerPath);
  assert.deepEqual(result.errors, []);
  assert.equal(result.blockers.length, 2);
});

test("completion contract requires evidence for exception states", () => {
  const ledgerPath = "/tmp/project.md";
  const contract = baseContract(ledgerPath);
  contract.findings.push({ id: "P2-deferred", severity: "P2", status: "deferred", blockingCompletion: false, evidence: [] });
  const result = validateCompletionContract(contract, ledgerPath);
  assert.match(result.errors.join("\n"), /owner is required/);
  assert.match(result.errors.join("\n"), /reason is required/);
  assert.match(result.errors.join("\n"), /evidence must contain/);
});

test("completion contract accepts evidenced non-blocking exceptions", () => {
  const ledgerPath = "/tmp/project.md";
  const contract = baseContract(ledgerPath);
  contract.findings.push({
    id: "P2-risk",
    severity: "P2",
    status: "accepted_risk",
    blockingCompletion: false,
    owner: "operator",
    reason: "Accepted for this phase.",
    evidence: ["decision:2026-09-01"],
  });
  assert.deepEqual(validateCompletionContract(contract, ledgerPath), { errors: [], blockers: [] });
});

test("completion contract enforces the canonical schema and stable ids", () => {
  const ledgerPath = "/tmp/project.md";
  const extraProperty = { ...baseContract(ledgerPath), typo: true };
  assert.match(validateCompletionContract(extraProperty, ledgerPath).errors.join("\n"), /typo is not allowed/);

  const invalidEvidence = baseContract(ledgerPath);
  invalidEvidence.findings.push({
    id: "P2-null-evidence",
    severity: "P2",
    status: "resolved",
    blockingCompletion: false,
    evidence: [null],
  });
  assert.match(validateCompletionContract(invalidEvidence, ledgerPath).errors.join("\n"), /evidence\[0\] must be string/);

  const duplicateIds = baseContract(ledgerPath);
  duplicateIds.requiredEvidence.push(
    { id: "runtime", status: "present", artifact: "first" },
    { id: "runtime", status: "present", artifact: "second" },
  );
  assert.match(validateCompletionContract(duplicateIds, ledgerPath).errors.join("\n"), /duplicates/);
});

test("evidence policy rejects helper proof for cross-boundary claims", () => {
  const ledgerPath = "/tmp/project.md";
  const contract = {
    ...baseContract(ledgerPath),
    evidencePolicyVersion: 1,
    requiredEvidence: [
      {
        id: "mutation-timeline",
        status: "present",
        claim: "retry through hydration converges",
        claimScope: "cross-boundary",
        evidenceClass: "helper",
        artifact: "predicate.test.ts",
      },
      {
        id: "independent-review",
        status: "present",
        claim: "fresh reviewer reconstructed the mutation timeline",
        claimScope: "review",
        evidenceClass: "independent-review",
        artifact: "review.md",
      },
    ],
    preflights: [{ id: "async-mutation-convergence", scope: "cross-boundary", status: "resolved" }],
  };

  assert.match(
    validateCompletionContract(contract, ledgerPath).errors.join("\n"),
    /cross-boundary claim requires composed/
  );
});

test("evidence policy accepts composed async evidence plus independent review", () => {
  const ledgerPath = "/tmp/project.md";
  const contract = {
    ...baseContract(ledgerPath),
    evidencePolicyVersion: 1,
    requiredEvidence: [
      {
        id: "mutation-timeline",
        status: "present",
        claim: "retry through hydration converges",
        claimScope: "cross-boundary",
        evidenceClass: "composed",
        artifact: "mutation-convergence.test.ts",
      },
      {
        id: "independent-review",
        status: "present",
        claim: "fresh reviewer reconstructed the mutation timeline",
        claimScope: "review",
        evidenceClass: "independent-review",
        artifact: "review.md",
      },
    ],
    preflights: [{ id: "async-mutation-convergence", scope: "cross-boundary", status: "resolved" }],
  };

  assert.deepEqual(validateCompletionContract(contract, ledgerPath), { errors: [], blockers: [] });
});

test("evidence policy requires independent review for async mutation completion", () => {
  const ledgerPath = "/tmp/project.md";
  const contract = {
    ...baseContract(ledgerPath),
    evidencePolicyVersion: 1,
    requiredEvidence: [
      {
        id: "mutation-timeline",
        status: "present",
        claim: "retry through hydration converges",
        claimScope: "cross-boundary",
        evidenceClass: "composed",
        artifact: "mutation-convergence.test.ts",
      },
    ],
    preflights: [{ id: "async-mutation-convergence", scope: "cross-boundary", status: "resolved" }],
  };

  assert.match(
    validateCompletionContract(contract, ledgerPath).errors.join("\n"),
    /requires independent review evidence/
  );
});

test("evidence policy does not allow a waived claim to replace behavioral proof", () => {
  const ledgerPath = "/tmp/project.md";
  const contract = {
    ...baseContract(ledgerPath),
    evidencePolicyVersion: 1,
    requiredEvidence: [
      {
        id: "mutation-timeline",
        status: "waived",
        claim: "retry through hydration converges",
        claimScope: "cross-boundary",
        evidenceClass: "helper",
        owner: "operator",
        reason: "runtime unavailable",
        evidence: ["decision:2026-09-02"],
      },
      {
        id: "independent-review",
        status: "present",
        claim: "fresh reviewer reconstructed the mutation timeline",
        claimScope: "review",
        evidenceClass: "independent-review",
        artifact: "review.md",
      },
    ],
    preflights: [{ id: "async-mutation-convergence", scope: "cross-boundary", status: "resolved" }],
  };

  assert.match(
    validateCompletionContract(contract, ledgerPath).errors.join("\n"),
    /requires present composed, runtime, or production evidence/
  );
});

test("evidence policy requires review for cross-boundary architecture claims", () => {
  const ledgerPath = "/tmp/project.md";
  const contract = {
    ...baseContract(ledgerPath),
    evidencePolicyVersion: 1,
    requiredEvidence: [
      {
        id: "architecture-transition",
        status: "present",
        claim: "state round-trip crosses producer and UI",
        claimScope: "cross-boundary",
        evidenceClass: "composed",
        artifact: "architecture-transition.test.ts",
      },
    ],
    preflights: [{ id: "architecture-ownership", scope: "cross-boundary", status: "resolved" }],
  };

  assert.match(
    validateCompletionContract(contract, ledgerPath).errors.join("\n"),
    /requires independent review evidence/
  );
});

test("Stop hook continues an invalid complete ledger once", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const ledgerPath = path.join(ledgerDir, "project.md");
  const contractPath = path.join(ledgerDir, "project.completion.json");
  await fs.writeFile(ledgerPath, [
    "project_status: active",
    `repo_path: ${repo}`,
    `ledger_path: ${ledgerPath}`,
    `completion_contract: ${contractPath}`,
  ].join("\n") + "\n");
  const contract = baseContract(ledgerPath);
  contract.preflights.push({ id: "interaction-performance", status: "open" });
  await fs.writeFile(contractPath, JSON.stringify(contract));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "completion-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, [
    "project_status: complete",
    `repo_path: ${repo}`,
    `ledger_path: ${ledgerPath}`,
    `completion_contract: ${contractPath}`,
  ].join("\n") + "\n");

  const first = runHook(guardPath, repo, home, { cwd: repo, session_id: "completion-session", hook_event_name: "Stop", stop_hook_active: false });
  assert.equal(first.decision, "block");
  assert.match(first.reason, /interaction-performance/);
  assert.deepEqual(runHook(guardPath, repo, home, { cwd: repo, session_id: "completion-session", hook_event_name: "Stop", stop_hook_active: true }), { continue: true });
});

test("Stop hook ignores an older invalid complete ledger when the newest ledger is active", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const completeLedger = path.join(ledgerDir, "older.md");
  const contractPath = path.join(ledgerDir, "older.completion.json");
  await fs.writeFile(completeLedger, [
    "project_status: complete",
    `repo_path: ${repo}`,
    `completion_contract: ${contractPath}`,
  ].join("\n") + "\n");
  const contract = baseContract(completeLedger);
  contract.requiredEvidence.push({ id: "runtime", status: "missing" });
  await fs.writeFile(contractPath, JSON.stringify(contract));
  const activeLedger = path.join(ledgerDir, "newer.md");
  await fs.writeFile(activeLedger, `project_status: active\nrepo_path: ${repo}\n`);
  await fs.utimes(completeLedger, new Date(1_000), new Date(1_000));
  await fs.utimes(activeLedger, new Date(2_000), new Date(2_000));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "active-session", ledger_path: activeLedger,
    hook_event_name: "SessionStart",
  });

  assert.deepEqual(runHook(guardPath, repo, home, { cwd: repo, session_id: "active-session", hook_event_name: "Stop", stop_hook_active: false }), { continue: true });
});

test("Stop hook evaluates the session-bound ledger instead of the newest ledger", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const boundLedger = path.join(ledgerDir, "bound.md");
  const boundContract = path.join(ledgerDir, "bound.completion.json");
  await fs.writeFile(boundLedger, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${boundContract}\n`);
  const contract = baseContract(boundLedger);
  contract.requiredEvidence.push({ id: "bound-runtime", status: "missing" });
  await fs.writeFile(boundContract, JSON.stringify(contract));
  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "bound-session", ledger_path: boundLedger,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(boundLedger, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${boundContract}\n`);
  await fs.utimes(boundLedger, new Date(1_000), new Date(1_000));

  const newerLedger = path.join(ledgerDir, "newer.md");
  const newerContract = path.join(ledgerDir, "newer.completion.json");
  await fs.writeFile(newerLedger, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${newerContract}\n`);
  await fs.writeFile(newerContract, JSON.stringify(baseContract(newerLedger)));
  await fs.utimes(newerLedger, new Date(3_000), new Date(3_000));

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "bound-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /bound-runtime/);
});

test("validator resolves scope from ledger repo_path without --repo", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const ledgerPath = path.join(ledgerDir, "project.md");
  const contractPath = path.join(ledgerDir, "project.completion.json");
  await fs.writeFile(ledgerPath, [
    "project_status: complete",
    `repo_path: ${repo}`,
    `completion_contract: ${contractPath}`,
  ].join("\n") + "\n");
  await fs.writeFile(contractPath, JSON.stringify(baseContract(ledgerPath)));
  const result = spawnSync(process.execPath, [validatorPath, "--ledger", ledgerPath], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).valid, true);
});

test("SessionStart hook writes provenance with explicit activation limit", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  await fs.mkdir(path.join(home, ".codex", "skills", "fixture"), { recursive: true });
  await fs.writeFile(path.join(home, ".codex", "AGENTS.md"), "fixture\n");
  await fs.writeFile(path.join(home, ".codex", "config.toml"), "personality = \"pragmatic\"\n");
  await fs.writeFile(path.join(home, ".codex", "hooks.json"), "{}\n");
  await fs.writeFile(path.join(home, ".codex", "skills", "fixture", "SKILL.md"), "fixture\n");
  await fs.writeFile(path.join(ledgerDir, "project.md"), `project_status: active\nrepo_path: ${repo}\n`);

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "session-1",
    hook_event_name: "SessionStart",
    source: "startup",
    model: "gpt-test",
  });
  const outputPath = path.join(home, ".codex", "projects", "repo", "sessions", "session-1.json");
  const provenance = JSON.parse(await fs.readFile(outputPath, "utf8"));
  assert.equal(provenance.nativeSkillActivationObserved, false);
  assert.equal(provenance.selectedProcessSkill, null);
  assert.equal(provenance.events[0].model, "gpt-test");
  assert.equal(provenance.events[0].instructionDiscoveryEvidence, "observed_standard_files_only");
  assert.match(provenance.events[0].digests.globalAgents, /^[a-f0-9]{64}$/);
});

test("SessionStart hook records an unbound session when no unfinished ledger exists", async (t) => {
  const { home, repo } = await fixture(t);
  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "read-only-session",
    hook_event_name: "SessionStart",
  });
  const sessionPath = path.join(home, ".codex", "projects", "repo", "sessions", "read-only-session.json");
  const provenance = JSON.parse(await fs.readFile(sessionPath, "utf8"));
  assert.equal(provenance.ledgerPath, null);
  assert.deepEqual(provenance.strictLedgerPaths, []);
  assert.match(provenance.startedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test("Stop hook strict-validates a ledger created after SessionStart", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "late-ledger-session",
    hook_event_name: "SessionStart",
  });

  const ledgerPath = path.join(ledgerDir, "late.md");
  const contractPath = path.join(ledgerDir, "late.completion.json");
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify(baseContract(ledgerPath)));

  runHook(provenancePath, repo, home, { cwd: repo, session_id: "late-ledger-session", ledger_path: ledgerPath });
  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "late-ledger-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /requires schemaVersion 2/);
});

test("Stop hook reports a corrupt provenance file while failing open", async (t) => {
  const { home, repo } = await fixture(t);
  const sessionDirectory = path.join(home, ".codex", "projects", "repo", "sessions");
  await fs.mkdir(sessionDirectory, { recursive: true });
  await fs.writeFile(path.join(sessionDirectory, "corrupt-session.json"), "{");
  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "corrupt-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.continue, true);
  assert.match(result.systemMessage, /failed open/);
});

test("repo-local ledger still stores provenance under user-level projects", async (t) => {
  const { home, repo } = await fixture(t);
  const localLedgerDir = path.join(repo, "docs", "codex", "ledgers");
  const localLedger = path.join(localLedgerDir, "project.md");
  await fs.mkdir(localLedgerDir, { recursive: true });
  await fs.writeFile(localLedger, `project_status: active\nrepo_path: ${repo}\n`);

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "session-local-ledger",
    ledger_path: localLedger,
    hook_event_name: "SessionStart",
    source: "startup",
  });
  const userLevelPath = path.join(home, ".codex", "projects", "repo", "sessions", "session-local-ledger.json");
  // Ledger identity is canonical across hooks; macOS tmpdir is itself a /var -> /private/var alias.
  assert.equal(JSON.parse(await fs.readFile(userLevelPath, "utf8")).events[0].ledgerPath, await fs.realpath(localLedger));
  await assert.rejects(fs.access(path.join(repo, "docs", "codex", "sessions", "session-local-ledger.json")));
});

test("evidence policy rejects an individually waived cross-boundary claim", () => {
  const ledgerPath = "/tmp/project-ledger-cross-boundary-waiver.md";
  const result = validateCompletionContract(
    {
      schemaVersion: 1,
      evidencePolicyVersion: 1,
      ledgerPath,
      findings: [],
      requiredEvidence: [
        {
          id: "producer-consumer",
          status: "present",
          claim: "producer reaches consumer A",
          claimScope: "cross-boundary",
          evidenceClass: "composed",
          artifact: "producer-consumer.test.ts",
        },
        {
          id: "recovery-consumer",
          status: "waived",
          claim: "recovery reaches consumer B",
          claimScope: "cross-boundary",
          evidenceClass: "composed",
          owner: "operator",
          reason: "not tested",
          evidence: ["decision-record.md"],
        },
        {
          id: "fresh-review",
          status: "present",
          claim: "fresh independent review",
          claimScope: "review",
          evidenceClass: "independent-review",
          artifact: "review.md",
        },
      ],
      preflights: [],
    },
    ledgerPath
  );

  assert.match(result.errors.join("\n"), /behavioral evidence cannot be waived/);
});

test("evidence policy rejects an individually waived local behavioral claim", () => {
  const ledgerPath = "/tmp/project-ledger-local-waiver.md";
  const result = validateCompletionContract(
    {
      schemaVersion: 2,
      evidencePolicyVersion: 1,
      ledgerPath,
      findings: [],
      requiredEvidence: [
        {
          id: "present-local",
          status: "present",
          claim: "serializer preserves values",
          claimScope: "local",
          evidenceClass: "unit",
          artifactBase: "repo",
          artifact: "evidence/present.txt",
          artifactSha256: "0".repeat(64),
        },
        {
          id: "waived-local",
          status: "waived",
          claim: "selector preserves null state",
          claimScope: "local",
          evidenceClass: "unit",
          owner: "operator",
          reason: "not tested",
          evidence: ["decision.md"],
        },
      ],
      preflights: [],
    },
    ledgerPath,
    { requireEvidencePolicy: true },
  );

  assert.match(result.errors.join("\n"), /behavioral evidence cannot be waived/);
});

test("evidence policy rejects independent review as non-review proof", () => {
  const ledgerPath = "/tmp/project-ledger-review-as-proof.md";
  const result = validateCompletionContract(
    {
      schemaVersion: 1,
      evidencePolicyVersion: 1,
      ledgerPath,
      findings: [],
      requiredEvidence: [
        {
          id: "cross-boundary-behavior",
          status: "present",
          claim: "producer reaches the persisted consumer",
          claimScope: "cross-boundary",
          evidenceClass: "composed",
          artifact: "composed.test.ts",
        },
        {
          id: "local-behavior",
          status: "present",
          claim: "local helper preserves the outcome",
          claimScope: "local",
          evidenceClass: "independent-review",
          artifact: "review.md",
        },
        {
          id: "fresh-review",
          status: "present",
          claim: "fresh independent review",
          claimScope: "review",
          evidenceClass: "independent-review",
          artifact: "review.md",
        },
      ],
      preflights: [],
    },
    ledgerPath
  );

  assert.match(result.errors.join("\n"), /independent-review evidence can only satisfy a review claim/);
});

test("evidence policy rejects new evidence fields when the policy version is omitted", () => {
  const ledgerPath = "/tmp/project-ledger-missing-evidence-policy-version.md";
  const result = validateCompletionContract(
    {
      schemaVersion: 1,
      ledgerPath,
      findings: [],
      requiredEvidence: [
        {
          id: "cross-boundary-helper",
          status: "present",
          claim: "retry through hydration converges",
          claimScope: "cross-boundary",
          evidenceClass: "helper",
          artifact: "predicate.test.ts",
        },
      ],
      preflights: [],
    },
    ledgerPath
  );

  assert.match(result.errors.join("\n"), /evidencePolicyVersion must be 1/);
  assert.match(result.errors.join("\n"), /cross-boundary claim requires composed/);
});

test("current Stop policy rejects an otherwise valid schema-v1 contract", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const ledgerPath = path.join(ledgerDir, "legacy.md");
  const contractPath = path.join(ledgerDir, "legacy.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify(baseContract(ledgerPath)));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "legacy-completion-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "legacy-completion-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /requires schemaVersion 2/);
});

test("schema-v2 policy requires a present behavioral claim", () => {
  const ledgerPath = "/tmp/project-ledger-review-only.md";
  const contract = {
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "review-only",
        status: "present",
        claim: "fresh review completed",
        claimScope: "review",
        evidenceClass: "independent-review",
        artifactBase: "repo",
        artifact: "evidence/review.txt",
        artifactSha256: "0".repeat(64),
      },
    ],
    preflights: [],
  };

  assert.match(
    validateCompletionContract(contract, ledgerPath, { requireEvidencePolicy: true }).errors.join("\n"),
    /requires at least one present behavioral claim/,
  );
});

test("cross-boundary preflight cannot be closed with local-only evidence", () => {
  const ledgerPath = "/tmp/project-ledger-local-only.md";
  const contract = {
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "local-helper",
        status: "present",
        claim: "local helper is correct",
        claimScope: "local",
        evidenceClass: "unit",
        artifactBase: "repo",
        artifact: "evidence/unit.txt",
        artifactSha256: "0".repeat(64),
      },
    ],
    preflights: [{ id: "async-mutation-convergence", scope: "cross-boundary", status: "resolved" }],
  };

  assert.match(
    validateCompletionContract(contract, ledgerPath, { requireEvidencePolicy: true }).errors.join("\n"),
    /requires at least one cross-boundary evidence claim/,
  );
});

test("Stop hook accepts schema-v2 evidence only when artifact digests match", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const evidenceDir = path.join(repo, "evidence");
  const composedContent = "producer -> persistence -> consumer\n";
  const reviewContent = "fresh reviewer reconstructed a failure timeline\n";
  await fs.mkdir(evidenceDir, { recursive: true });
  await fs.writeFile(path.join(evidenceDir, "composed.txt"), composedContent);
  await fs.writeFile(path.join(evidenceDir, "review.txt"), reviewContent);

  const ledgerPath = path.join(ledgerDir, "strict.md");
  const contractPath = path.join(ledgerDir, "strict.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "composed-transition",
        status: "present",
        claim: "producer reaches the persisted consumer",
        claimScope: "cross-boundary",
        evidenceClass: "composed",
        artifactBase: "repo",
        artifact: "evidence/composed.txt",
        artifactSha256: sha256(composedContent),
      },
      {
        id: "fresh-review",
        status: "present",
        claim: "fresh reviewer reconstructed the transition",
        claimScope: "review",
        evidenceClass: "independent-review",
        artifactBase: "repo",
        artifact: "evidence/review.txt",
        artifactSha256: sha256(reviewContent),
      },
    ],
    preflights: [{ id: "async-mutation-convergence", scope: "cross-boundary", status: "resolved" }],
  }));

  await attachVerification(repo, contractPath);
  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "strict-completion-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  assert.deepEqual(runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "strict-completion-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  }), { continue: true });
});

test("Stop hook blocks evidence whose artifact changed after hashing", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const evidenceDir = path.join(repo, "evidence");
  const originalContent = "verified output\n";
  await fs.mkdir(evidenceDir, { recursive: true });
  await fs.writeFile(path.join(evidenceDir, "unit.txt"), originalContent);

  const ledgerPath = path.join(ledgerDir, "tampered.md");
  const contractPath = path.join(ledgerDir, "tampered.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "local-unit",
        status: "present",
        claim: "local module behavior is verified",
        claimScope: "local",
        evidenceClass: "unit",
        artifactBase: "repo",
        artifact: "evidence/unit.txt",
        artifactSha256: sha256(originalContent),
      },
    ],
    preflights: [],
  }));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "tampered-completion-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(path.join(evidenceDir, "unit.txt"), "changed output\n");
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "tampered-completion-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /artifactSha256 does not match/);
});

test("Stop hook blocks evidence artifacts that escape their declared base", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const outsideContent = "outside evidence\n";
  const outsidePath = path.join(path.dirname(repo), "outside.txt");
  await fs.writeFile(outsidePath, outsideContent);

  const ledgerPath = path.join(ledgerDir, "escape.md");
  const contractPath = path.join(ledgerDir, "escape.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "escaped-unit",
        status: "present",
        claim: "local module behavior is verified",
        claimScope: "local",
        evidenceClass: "unit",
        artifactBase: "repo",
        artifact: "../outside.txt",
        artifactSha256: sha256(outsideContent),
      },
    ],
    preflights: [],
  }));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "escape-completion-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "escape-completion-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /escapes or does not name a file/);
});

test("schema-v2 preflight requires controlled scope instead of inferring from id", () => {
  const ledgerPath = "/tmp/project-ledger-preflight-scope.md";
  const contract = {
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "local-unit",
        status: "present",
        claim: "local module behavior is verified",
        claimScope: "local",
        evidenceClass: "unit",
        artifactBase: "repo",
        artifact: "evidence/unit.txt",
        artifactSha256: "0".repeat(64),
      },
    ],
    preflights: [{ id: "async-convergence", status: "resolved" }],
  };

  assert.match(
    validateCompletionContract(contract, ledgerPath, { requireEvidencePolicy: true }).errors.join("\n"),
    /preflights\[0\]\.scope is required/,
  );
});

test("arbitrary cross-boundary preflight id still requires cross-boundary evidence", () => {
  const ledgerPath = "/tmp/project-ledger-arbitrary-preflight-id.md";
  const contract = {
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "local-unit",
        status: "present",
        claim: "local module behavior is verified",
        claimScope: "local",
        evidenceClass: "unit",
        artifactBase: "repo",
        artifact: "evidence/unit.txt",
        artifactSha256: "0".repeat(64),
      },
    ],
    preflights: [{ id: "async-convergence", scope: "cross-boundary", status: "resolved" }],
  };

  assert.match(
    validateCompletionContract(contract, ledgerPath, { requireEvidencePolicy: true }).errors.join("\n"),
    /requires at least one cross-boundary evidence claim/,
  );
});

test("Stop hook rejects FIFO evidence without blocking on read", { skip: process.platform === "win32" }, async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const fifoPath = path.join(repo, "evidence.pipe");
  const mkfifo = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
  assert.equal(mkfifo.status, 0, mkfifo.stderr);

  const ledgerPath = path.join(ledgerDir, "fifo.md");
  const contractPath = path.join(ledgerDir, "fifo.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "fifo-unit",
        status: "present",
        claim: "local module behavior is verified",
        claimScope: "local",
        evidenceClass: "unit",
        artifactBase: "repo",
        artifact: "evidence.pipe",
        artifactSha256: "0".repeat(64),
      },
    ],
    preflights: [],
  }));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "fifo-completion-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "fifo-completion-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /regular file/);
});

test("Stop hook rejects evidence artifacts larger than 5 MiB", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const oversizedPath = path.join(repo, "oversized.bin");
  await fs.writeFile(oversizedPath, Buffer.alloc(5 * 1024 * 1024 + 1));

  const ledgerPath = path.join(ledgerDir, "oversized.md");
  const contractPath = path.join(ledgerDir, "oversized.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "oversized-unit",
        status: "present",
        claim: "local module behavior is verified",
        claimScope: "local",
        evidenceClass: "unit",
        artifactBase: "repo",
        artifact: "oversized.bin",
        artifactSha256: "0".repeat(64),
      },
    ],
    preflights: [],
  }));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "oversized-completion-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "oversized-completion-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /exceeds the 5242880-byte limit/);
});

test("Stop hook accepts legal relative names that only begin with dot-dot or tilde", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const dottedContent = "dotted directory evidence\n";
  const tildeContent = "tilde filename evidence\n";
  await fs.mkdir(path.join(repo, "..evidence"), { recursive: true });
  await fs.writeFile(path.join(repo, "..evidence", "output.txt"), dottedContent);
  await fs.writeFile(path.join(repo, "~report.txt"), tildeContent);

  const ledgerPath = path.join(ledgerDir, "legal-prefixes.md");
  const contractPath = path.join(ledgerDir, "legal-prefixes.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [
      {
        id: "dotted-unit",
        status: "present",
        claim: "dotted directory artifact is verified",
        claimScope: "local",
        evidenceClass: "unit",
        artifactBase: "repo",
        artifact: "..evidence/output.txt",
        artifactSha256: sha256(dottedContent),
      },
      {
        id: "tilde-unit",
        status: "present",
        claim: "tilde filename artifact is verified",
        claimScope: "local",
        evidenceClass: "unit",
        artifactBase: "repo",
        artifact: "~report.txt",
        artifactSha256: sha256(tildeContent),
      },
    ],
    preflights: [],
  }));

  await attachVerification(repo, contractPath);
  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "legal-prefixes-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  assert.deepEqual(runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "legal-prefixes-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  }), { continue: true });
});

test("A is not blocked by B completing an invalid ledger after A starts; B is blocked", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const boundLedgerPath = path.join(ledgerDir, "bound-active.md");
  await fs.writeFile(boundLedgerPath, `project_status: active\nrepo_path: ${repo}\n`);

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "bound-plus-late-session", ledger_path: boundLedgerPath,
    hook_event_name: "SessionStart",
  });

  const lateLedgerPath = path.join(ledgerDir, "late-complete.md");
  const lateContractPath = path.join(ledgerDir, "late-complete.completion.json");
  await fs.writeFile(lateLedgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${lateContractPath}\n`);
  await fs.writeFile(lateContractPath, JSON.stringify(baseContract(lateLedgerPath)));

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "bound-plus-late-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.deepEqual(result, { continue: true });
  runHook(provenancePath, repo, home, { cwd: repo, session_id: "B", ledger_path: lateLedgerPath });
  assert.match(runHook(guardPath, repo, home, { cwd: repo, session_id: "B" }).reason, /late-complete\.md/);
  assert.deepEqual(runHook(guardPath, repo, home, { cwd: repo, session_id: "bound-plus-late-session" }), { continue: true });
});

test("An unbound session never adopts other newly completed ledgers", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "multiple-invalid-session",
    hook_event_name: "SessionStart",
  });

  for (const name of ["first-invalid", "second-invalid"]) {
    const ledgerPath = path.join(ledgerDir, `${name}.md`);
    const contractPath = path.join(ledgerDir, `${name}.completion.json`);
    await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
    await fs.writeFile(contractPath, JSON.stringify(baseContract(ledgerPath)));
  }

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "multiple-invalid-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.deepEqual(result, { continue: true });
});

test("Stop hook rejects evidence manifests above the bounded item limit", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const content = Buffer.alloc(5 * 1024 * 1024, 97);
  await fs.writeFile(path.join(repo, "shared-evidence.bin"), content);
  const ledgerPath = path.join(ledgerDir, "too-many-evidence.md");
  const contractPath = path.join(ledgerDir, "too-many-evidence.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: Array.from({ length: 129 }, (_, index) => ({
      id: `bounded-unit-${index}`,
      status: "present",
      claim: "local behavior is verified",
      claimScope: "local",
      evidenceClass: "unit",
      artifactBase: "repo",
      artifact: "shared-evidence.bin",
      artifactSha256: sha256(content),
    })),
    preflights: [],
  }));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "too-many-evidence-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "too-many-evidence-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /no more than 128 items/);
});

test("Stop hook caches repeated artifact digests within the bounded manifest", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const content = Buffer.alloc(5 * 1024 * 1024, 97);
  await fs.writeFile(path.join(repo, "cached-evidence.bin"), content);
  const ledgerPath = path.join(ledgerDir, "cached-evidence.md");
  const contractPath = path.join(ledgerDir, "cached-evidence.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: Array.from({ length: 128 }, (_, index) => ({
      id: `cached-unit-${index}`,
      status: "present",
      claim: "local behavior is verified",
      claimScope: "local",
      evidenceClass: "unit",
      artifactBase: "repo",
      artifact: "cached-evidence.bin",
      artifactSha256: sha256(content),
    })),
    preflights: [],
  }));

  await attachVerification(repo, contractPath);
  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "cached-evidence-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  assert.deepEqual(runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "cached-evidence-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  }), { continue: true });
});

test("Stop hook rejects unique artifacts above the manifest byte budget", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const artifactSize = 5 * 1024 * 1024;
  const requiredEvidence = [];
  for (let index = 0; index < 4; index += 1) {
    const content = Buffer.alloc(artifactSize, 97 + index);
    const artifact = `aggregate-${index}.bin`;
    await fs.writeFile(path.join(repo, artifact), content);
    requiredEvidence.push({
      id: `aggregate-unit-${index}`,
      status: "present",
      claim: "local behavior is verified",
      claimScope: "local",
      evidenceClass: "unit",
      artifactBase: "repo",
      artifact,
      artifactSha256: sha256(content),
    });
  }

  const ledgerPath = path.join(ledgerDir, "aggregate-budget.md");
  const contractPath = path.join(ledgerDir, "aggregate-budget.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence,
    preflights: [],
  }));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "aggregate-budget-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "aggregate-budget-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /16777216-byte manifest limit/);
});

test("canonical schema enforces the evidence item limit for legacy contracts", () => {
  const ledgerPath = "/tmp/project-ledger-schema-limit.md";
  const contract = baseContract(ledgerPath);
  contract.requiredEvidence = Array.from({ length: 129 }, (_, index) => ({
    id: `legacy-evidence-${index}`,
    status: "present",
    artifact: `proof-${index}.txt`,
  }));

  assert.match(
    validateCompletionContract(contract, ledgerPath).errors.join("\n"),
    /no more than 128 items/,
  );
});

test("Stop hook detects invalid recompletion when ledger timestamps are preserved", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const content = "initial evidence\n";
  await fs.writeFile(path.join(repo, "initial-evidence.txt"), content);
  const ledgerPath = path.join(ledgerDir, "preserved-time.md");
  const contractPath = path.join(ledgerDir, "preserved-time.completion.json");
  const completeLedger = `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`;
  await fs.writeFile(ledgerPath, completeLedger);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [{
      id: "initial-unit",
      status: "present",
      claim: "local behavior is verified",
      claimScope: "local",
      evidenceClass: "unit",
      artifactBase: "repo",
      artifact: "initial-evidence.txt",
      artifactSha256: sha256(content),
    }],
    preflights: [],
  }));
  const baselineStat = await fs.stat(ledgerPath);

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "preserved-time-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify(baseContract(ledgerPath)));
  await fs.writeFile(ledgerPath, completeLedger);
  await fs.utimes(ledgerPath, baselineStat.atime, baselineStat.mtime);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "preserved-time-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /schemaVersion 2/);
});

test("schema-v2 Stop rejects an external completion sidecar", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const ledgerPath = path.join(ledgerDir, "external-sidecar.md");
  const contractPath = path.join(repo, "external-sidecar.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [],
    preflights: [],
  }));

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "external-sidecar-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "external-sidecar-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /sibling sidecar/);
});

test("schema-v2 Stop accepts contract-relative evidence beside the ledger", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const content = "contract-relative evidence\n";
  await fs.writeFile(path.join(ledgerDir, "contract-proof.txt"), content);
  const ledgerPath = path.join(ledgerDir, "contract-relative.md");
  const contractPath = path.join(ledgerDir, "contract-relative.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(contractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [{
      id: "contract-unit",
      status: "present",
      claim: "local behavior is verified",
      claimScope: "local",
      evidenceClass: "unit",
      artifactBase: "contract",
      artifact: "contract-proof.txt",
      artifactSha256: sha256(content),
    }],
    preflights: [],
  }));

  await attachVerification(repo, contractPath);
  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "contract-relative-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  assert.deepEqual(runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "contract-relative-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  }), { continue: true });
});

test("schema-v2 Stop rejects a symlinked completion sidecar", { skip: process.platform === "win32" }, async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const ledgerPath = path.join(ledgerDir, "symlink-sidecar.md");
  const contractPath = path.join(ledgerDir, "symlink-sidecar.completion.json");
  const externalContractPath = path.join(repo, "external-contract.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  await fs.writeFile(externalContractPath, JSON.stringify({
    schemaVersion: 2,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [],
    preflights: [],
  }));
  await fs.symlink(externalContractPath, contractPath);

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "symlink-sidecar-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "symlink-sidecar-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /regular, non-symlink file/);
});

test("SessionStart and Stop reject a FIFO completion sidecar without blocking", { skip: process.platform === "win32" }, async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const ledgerPath = path.join(ledgerDir, "fifo-sidecar.md");
  const contractPath = path.join(ledgerDir, "fifo-sidecar.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  const mkfifo = spawnSync("mkfifo", [contractPath], { encoding: "utf8" });
  assert.equal(mkfifo.status, 0, mkfifo.stderr);

  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "fifo-sidecar-session", ledger_path: ledgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "fifo-sidecar-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /regular, non-symlink file/);
});

test("Missing binding warns about its own ledger and does not adopt a replacement", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const boundLedgerPath = path.join(ledgerDir, "removed-bound.md");
  await fs.writeFile(boundLedgerPath, `project_status: active\nrepo_path: ${repo}\n`);
  runHook(provenancePath, repo, home, {
    cwd: repo,
    session_id: "removed-bound-session", ledger_path: boundLedgerPath,
    hook_event_name: "SessionStart",
  });
  await fs.rm(boundLedgerPath);

  const lateLedgerPath = path.join(ledgerDir, "late-after-removal.md");
  const lateContractPath = path.join(ledgerDir, "late-after-removal.completion.json");
  await fs.writeFile(lateLedgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${lateContractPath}\n`);
  await fs.writeFile(lateContractPath, JSON.stringify(baseContract(lateLedgerPath)));

  const result = runHook(guardPath, repo, home, {
    cwd: repo,
    session_id: "removed-bound-session",
    hook_event_name: "Stop",
    stop_hook_active: false,
  });
  assert.equal(result.continue, true);
  assert.match(result.systemMessage, /removed-bound\.md/);
  assert.doesNotMatch(result.systemMessage, /late-after-removal/);
});

function remoteCompletionContract(ledgerPath, remoteChecks) {
  return {
    schemaVersion: 3,
    evidencePolicyVersion: 1,
    ledgerPath,
    findings: [],
    requiredEvidence: [{
      id: "local-behavior",
      status: "present",
      claim: "local candidate behavior is verified",
      claimScope: "local",
      evidenceClass: "unit",
      artifactBase: "repo",
      artifact: "evidence/local.txt",
      artifactSha256: "0".repeat(64),
    }],
    preflights: [],
    remoteChecks,
  };
}

function applicableRemoteChecks(overrides = {}) {
  return {
    applicable: true,
    provider: "github-actions",
    repository: "example/project",
    ref: "refs/heads/main",
    revision: "a".repeat(40),
    policySource: "github-ruleset",
    status: "pending",
    checkedAt: "2026-09-04T10:00:00+08:00",
    checks: [],
    ...overrides,
  };
}

test("Stop schema v3 preserves evidence integrity and preflight scope requirements", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const ledgerPath = path.join(ledgerDir, "v3-integrity.md");
  const contractPath = path.join(ledgerDir, "v3-integrity.completion.json");
  const ledgerText = (status) => `project_status: ${status}\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`;
  await fs.mkdir(path.join(repo, "evidence"));
  await fs.writeFile(path.join(repo, "evidence", "local.txt"), "verified behavior\n");
  const contract = remoteCompletionContract(ledgerPath, {
    applicable: false, status: "not_applicable", reason: "local fixture without remote checks", checks: [],
  });
  contract.requiredEvidence[0].artifactSha256 = sha256("verified behavior\n");
  contract.preflights.push({ id: "local-change", scope: "local", status: "resolved" });
  await fs.writeFile(ledgerPath, ledgerText("active"));
  await fs.writeFile(contractPath, JSON.stringify(contract));
  contract.verification = await attachVerification(repo, contractPath);
  contract.requiredEvidence[0].verificationChecks = ["fixture-marker"];
  runHook(provenancePath, repo, home, { cwd: repo, session_id: "v3-integrity", ledger_path: ledgerPath, hook_event_name: "SessionStart" });
  await fs.writeFile(ledgerPath, ledgerText("complete"));
  const input = { cwd: repo, session_id: "v3-integrity", hook_event_name: "Stop", stop_hook_active: false };
  assert.deepEqual(runHook(guardPath, repo, home, input), { continue: true });

  for (const [field, mutate] of [
    ["artifactBase", (value) => { delete value.requiredEvidence[0].artifactBase; }],
    ["artifactSha256", (value) => { delete value.requiredEvidence[0].artifactSha256; }],
    ["artifactSha256", (value) => { value.requiredEvidence[0].artifactSha256 = "invalid-digest"; }],
    ["scope", (value) => { delete value.preflights[0].scope; }],
    ["artifact cannot be verified", (value) => { value.requiredEvidence[0].artifact = "missing.txt"; }],
  ]) {
    const invalid = structuredClone(contract);
    mutate(invalid);
    await fs.writeFile(contractPath, JSON.stringify(invalid));
    const result = runHook(guardPath, repo, home, input);
    assert.equal(result.decision, "block", field);
    assert.ok(result.reason.includes(field), result.reason);
  }
});

test("Stop rejects null completion sidecars without escaping contract validation", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const ledgerPath = path.join(ledgerDir, "null-contract.md");
  const contractPath = path.join(ledgerDir, "null-contract.completion.json");
  await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  runHook(provenancePath, repo, home, { cwd: repo, session_id: "null-contract", ledger_path: ledgerPath, hook_event_name: "SessionStart" });
  await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
  for (const value of [null, [], "invalid root"]) {
    await fs.writeFile(contractPath, JSON.stringify(value));
    const result = runHook(guardPath, repo, home, { cwd: repo, session_id: "null-contract", hook_event_name: "Stop" });
    assert.equal(result.decision, "block", JSON.stringify(result));
    assert.match(result.reason, /completion contract must be object/);
  }
});

for (const version of [2, 3]) {
  test(`Stop v${version} consumes the shared verification receipt and rejects stale or relabeled proof`, async (t) => {
    const { home, repo, ledgerDir } = await fixture(t);
    const ledgerPath = path.join(ledgerDir, "verified.md");
    const contractPath = path.join(ledgerDir, "verified.completion.json");
    await fs.mkdir(path.join(repo, "evidence"));
    await fs.writeFile(path.join(repo, "evidence", "local.txt"), "behavior\n");
    const contract = remoteCompletionContract(ledgerPath, { applicable: false, status: "not_applicable", reason: "fixture", checks: [] });
    contract.schemaVersion = version;
    if (version === 2) delete contract.remoteChecks;
    contract.requiredEvidence[0].artifactSha256 = sha256("behavior\n");
    await fs.writeFile(contractPath, JSON.stringify(contract));
    await fs.writeFile(ledgerPath, `project_status: active\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
    runHook(provenancePath, repo, home, { cwd: repo, session_id: "verified", ledger_path: ledgerPath, hook_event_name: "SessionStart" });
    await fs.writeFile(ledgerPath, `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`);
    const input = { cwd: repo, session_id: "verified", hook_event_name: "Stop" };
    const missingReceipt = runHook(guardPath, repo, home, input);
    assert.equal(missingReceipt.decision, "block", "VERIFICATION_REQUIRED_GATE");
    assert.match(missingReceipt.reason, /requires a shared verification receipt/);
    contract.verification = await attachVerification(repo, contractPath);
    contract.requiredEvidence[0].verificationChecks = ["fixture-marker"];
    assert.deepEqual(runHook(guardPath, repo, home, input), { continue: true });
    const receiptPath = path.join(ledgerDir, contract.verification.artifact);
    const content = await fs.readFile(receiptPath, "utf8");
    const staticPlan = JSON.parse(content).plan;
    staticPlan.checks[0].kind = "static";
    delete staticPlan.checks[0].challenges;
    const staticReceipt = await runPlan(staticPlan, repo);
    assert.equal(staticReceipt.status, "passed");
    const staticContent = JSON.stringify(staticReceipt);
    await fs.writeFile(receiptPath, staticContent);
    contract.verification.artifactSha256 = sha256(staticContent);
    await fs.writeFile(contractPath, JSON.stringify(contract));
    assert.match(runHook(guardPath, repo, home, input).reason, /cannot support local behavioral evidence/);
    await fs.writeFile(receiptPath, '{"version":1,"status":"passed"}');
    contract.verification.artifactSha256 = sha256('{"version":1,"status":"passed"}');
    await fs.writeFile(contractPath, JSON.stringify(contract));
    assert.equal(runHook(guardPath, repo, home, input).decision, "block");
    await fs.writeFile(receiptPath, content);
    contract.verification.artifactSha256 = sha256(content);
    await fs.writeFile(contractPath, JSON.stringify(contract));
    await fs.appendFile(path.join(repo, "verification-marker.txt"), "changed");
    assert.match(runHook(guardPath, repo, home, input).reason, /stale/);
  });
}

async function verificationSession(t, version, local = false) {
  const { home, repo, ledgerDir } = await fixture(t);
  const directory = local ? path.join(repo, ".codex", "ledgers") : ledgerDir;
  await fs.mkdir(directory, { recursive: true });
  if (local) await fs.writeFile(path.join(repo, ".gitignore"), ".codex/\n");
  await fs.mkdir(path.join(repo, "evidence"));
  await fs.writeFile(path.join(repo, "evidence", "local.txt"), "behavior\n");
  const ledgerPath = path.join(directory, "source-scope.md");
  const contractPath = path.join(directory, "source-scope.completion.json");
  const contract = remoteCompletionContract(ledgerPath, { applicable: false, status: "not_applicable", reason: "fixture", checks: [] });
  contract.schemaVersion = version;
  if (version === 2) delete contract.remoteChecks;
  contract.requiredEvidence[0].artifactSha256 = sha256("behavior\n");
  await fs.writeFile(contractPath, JSON.stringify(contract));
  const ledger = (status) => `project_status: ${status}\nrepo_path: ${repo}\ncompletion_contract: ${contractPath}\n`;
  await fs.writeFile(ledgerPath, ledger("active"));
  const sessionId = `scope-${version}`;
  runHook(provenancePath, repo, home, { cwd: repo, session_id: sessionId, ledger_path: ledgerPath, hook_event_name: "SessionStart" });
  return { home, repo, ledgerPath, contractPath, ledger, input: { cwd: repo, session_id: sessionId, hook_event_name: "Stop" } };
}

for (const version of [2, 3]) {
  for (const gitMode of ["none", "unborn"]) {
    test(`Stop v${version} verifies current files without HEAD (${gitMode}) through the real runner CLI`, async (t) => {
      const { home, repo, ledgerPath, contractPath, ledger, input } = await verificationSession(t, version);
      if (gitMode === "none") await fs.rmdir(path.join(repo, ".git"));
      await fs.writeFile(ledgerPath, ledger("complete"));
      assert.match(runHook(guardPath, repo, home, input).reason, /requires a shared verification receipt/);
      const reference = await attachVerification(repo, contractPath, { gitMode, useCli: true });
      const receipt = JSON.parse(await fs.readFile(path.join(path.dirname(contractPath), reference.artifact), "utf8"));
      assert.equal(receipt.plan.discovery.snapshot.head, null);
      assert.ok(receipt.plan.discovery.candidates.includes("verification-probe.mjs"));
      assert.deepEqual(runHook(guardPath, repo, home, input), { continue: true });
      const cli = spawnSync(process.execPath, [validatorPath, "--ledger", ledgerPath, "--require-evidence-policy", "--require-verification"], { encoding: "utf8" });
      assert.equal(cli.status, 0, cli.stderr || cli.stdout);
      await fs.writeFile(path.join(repo, "new-source.mjs"), "export const added = true;\n");
      assert.match(runHook(guardPath, repo, home, input).reason, /stale/);
    });
  }

  for (const gitMode of ["commit", "unborn"]) {
  test(`Stop v${version} completes ignored repo-local controls without a snapshot cycle (${gitMode})`, async (t) => {
    const { home, repo, ledgerPath, contractPath, ledger, input } = await verificationSession(t, version, true);
    await attachVerification(repo, contractPath, { gitMode, useCli: true });
    await fs.writeFile(ledgerPath, ledger("complete"));
    assert.deepEqual(runHook(guardPath, repo, home, input), { continue: true });
    const cli = spawnSync(process.execPath, [validatorPath, "--ledger", ledgerPath, "--require-evidence-policy", "--require-verification"], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const before = await fs.readFile(ledgerPath, "utf8");
    const tracked = spawnSync("git", ["-C", repo, "add", "-f", "--", ledgerPath], { encoding: "utf8", env: gitEnvForRepo() });
    assert.equal(tracked.status, 0, tracked.stderr);
    assert.match(runHook(guardPath, repo, home, input).reason, /untracked and Git-ignored/);
    const runner = path.join(repoRoot, "codex", "skills", "agent-core-lite", "scripts", "verify-change.mjs");
    const overwrite = spawnSync(process.execPath, [runner, "discover", "--repo", repo, "--output", ledgerPath], { encoding: "utf8" });
    assert.equal(overwrite.status, 1);
    assert.match(overwrite.stderr, /untracked and Git-ignored/);
    assert.equal(await fs.readFile(ledgerPath, "utf8"), before);
  });
  }
}

test("remote completion blocks pending, failed, and unknown states", () => {
  const ledgerPath = "/tmp/remote-blocked.md";
  for (const remoteChecks of [
    applicableRemoteChecks(),
    applicableRemoteChecks({
      status: "failed",
      evidenceUrl: "https://example.test/actions/failed",
      checks: [{ name: "Frontend", required: true, status: "failed" }],
    }),
    applicableRemoteChecks({ status: "unknown", reason: "required-check policy unavailable" }),
  ]) {
    const result = validateCompletionContract(
      remoteCompletionContract(ledgerPath, remoteChecks),
      ledgerPath,
      { requireRemoteChecks: true, currentRevision: "a".repeat(40) },
    );
    assert.deepEqual(result.errors, []);
    assert.equal(result.blockers.length, 1);
  }
});

test("remote completion accepts passed required checks for the exact revision", () => {
  const ledgerPath = "/tmp/remote-passed.md";
  const result = validateCompletionContract(
    remoteCompletionContract(ledgerPath, applicableRemoteChecks({
      status: "passed",
      evidenceUrl: "https://example.test/actions/passed",
      checks: [
        { name: "Backend", required: true, status: "passed" },
        { name: "Frontend", required: true, status: "passed" },
        { name: "Optional", required: false, status: "failed" },
      ],
    })),
    ledgerPath,
    { requireRemoteChecks: true, currentRevision: "a".repeat(40) },
  );
  assert.deepEqual(result, { errors: [], blockers: [] });
});

test("remote completion invalidates passed evidence from a stale revision", () => {
  const ledgerPath = "/tmp/remote-stale.md";
  const result = validateCompletionContract(
    remoteCompletionContract(ledgerPath, applicableRemoteChecks({
      status: "passed",
      evidenceUrl: "https://example.test/actions/passed",
      checks: [{ name: "Frontend", required: true, status: "passed" }],
    })),
    ledgerPath,
    { requireRemoteChecks: true, currentRevision: "b".repeat(40) },
  );
  assert.deepEqual(result.errors, []);
  assert.match(result.blockers.join("\n"), /is stale/);
});

test("remote completion allows evidenced not-applicable policy", () => {
  const ledgerPath = "/tmp/remote-not-applicable.md";
  const result = validateCompletionContract(
    remoteCompletionContract(ledgerPath, {
      applicable: false,
      status: "not_applicable",
      reason: "repository has no applicable remote validation policy",
      checks: [],
    }),
    ledgerPath,
    { requireRemoteChecks: true, currentRevision: "a".repeat(40) },
  );
  assert.deepEqual(result, { errors: [], blockers: [] });
});

test("rollout creation is session-bound and never becomes a resumed host version", async (t) => {
  const { home, repo } = await fixture(t);
  const root = path.join(home, ".codex"), sessions = path.join(root, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const transcript = path.join(sessions, "rollout.jsonl");
  const header = id => JSON.stringify({ type: "session_meta", payload: { id, cli_version: "9.9.9-desktop.fixture" } }) + "\n";
  const recordPath = path.join(root, "projects/repo/sessions/host-id.json");
  await fs.mkdir(path.dirname(recordPath), { recursive: true });
  await fs.writeFile(recordPath, JSON.stringify({ schemaVersion: 1, sessionId: "host-id", codexVersion: "old-path-cli" }));
  const update = async (file, source = "startup") => {
    runHook(provenancePath, repo, home, { cwd: repo, session_id: "host-id", transcript_path: file, source });
    return JSON.parse(await fs.readFile(recordPath, "utf8"));
  };
  const outside = path.join(repo, "untrusted.jsonl");
  await fs.writeFile(outside, header("host-id"));
  assert.equal((await update(outside)).rolloutCreationCliVersion, null);
  await fs.writeFile(transcript, header("other") + header("host-id"));
  assert.equal((await update(transcript)).rolloutCreationCliVersion, null);
  await fs.writeFile(transcript, header("host-id") + "invalid conversation data");
  const state = await update(transcript);
  assert.equal(state.rolloutCreationCliVersion, "9.9.9-desktop.fixture");
  assert.notEqual(state.pathCliVersion, state.rolloutCreationCliVersion);
  assert.ok(Object.hasOwn(state, "pathCliVersion"));
  for (const resumed of [await update(transcript, "resume"), await update(undefined, "compact")]) {
    assert.equal(resumed.rolloutCreationCliVersion, state.rolloutCreationCliVersion);
    assert.equal(resumed.sessionRuntimeVersion, null);
    assert.ok(resumed.events.every((event) => event.sessionRuntimeVersion === null));
  }
});

test("legacy unbound Stop warns across compact without claiming another task; explicit bind restores enforcement", async (t) => {
  const { home, repo, ledgerDir } = await fixture(t);
  const session = { cwd: repo, session_id: "legacy" };
  const record = path.join(home, ".codex/projects/repo/sessions/legacy.json");
  const old = path.join(ledgerDir, "old.md"), own = path.join(ledgerDir, "own.md");
  await fs.writeFile(old, `project_status: complete\nrepo_path: ${repo}\n`);
  await fs.mkdir(path.dirname(record), { recursive: true });
  await fs.writeFile(record, JSON.stringify({ schemaVersion: 1, sessionId: "legacy", ledgerPath: null,
    baselineLedgers: [{ filePath: old, status: "complete", updatedAt: (await fs.stat(old)).mtimeMs }] }));
  const stop = () => runHook(guardPath, repo, home, session);
  assert.deepEqual(stop(), { continue: true });
  await fs.writeFile(own, `project_status: complete\nrepo_path: ${repo}\n`);
  const warn = () => {
    const result = stop();
    assert.equal(result.continue, true);
    assert.equal(result.decision, undefined);
    assert.match(result.systemMessage, /未驗證結案/);
    assert.ok(!result.systemMessage.includes(own) && !result.systemMessage.includes(old));
  };
  warn();
  runHook(provenancePath, repo, home, { ...session, source: "compact" });
  warn();
  runHook(provenancePath, repo, home, { ...session, ledger_path: own });
  assert.equal(stop().decision, "block");
  assert.equal(JSON.parse(await fs.readFile(record, "utf8")).legacyCompletionBaseline, null);
});

for (const change of ["contract-only", "ledger-preserved-mtime", "removed-contract"]) {
  test(`legacy compact preserves digest evidence: ${change} warns without claiming the ledger`, async (t) => {
    const { home, repo, ledgerDir } = await fixture(t);
    const session = { cwd: repo, session_id: "migrating-unbound" };
    const record = path.join(home, ".codex/projects/repo/sessions/migrating-unbound.json");
    const ledger = path.join(ledgerDir, "other-task.md");
    const contract = path.join(ledgerDir, "other-task.completion.json");
    const content = `project_status: complete\nrepo_path: ${repo}\ncompletion_contract: ${contract}\n`;
    const sidecar = JSON.stringify(baseContract(ledger));
    const fixed = new Date(1700000000000);
    await fs.writeFile(ledger, content);
    await fs.utimes(ledger, fixed, fixed);
    await fs.writeFile(contract, sidecar);
    const updatedAt = (await fs.stat(ledger)).mtimeMs;
    await fs.mkdir(path.dirname(record), { recursive: true });
    await fs.writeFile(record, JSON.stringify({ schemaVersion: 1, sessionId: session.session_id, ledgerPath: null,
      baselineLedgers: [{ filePath: ledger, status: "complete", updatedAt,
        contentSha256: sha256(content), completionContractSha256: sha256(sidecar) }] }));
    const stop = () => runHook(guardPath, repo, home, session);
    runHook(provenancePath, repo, home, { ...session, source: "compact" });
    assert.deepEqual(stop(), { continue: true });
    if (change === "ledger-preserved-mtime") {
      await fs.appendFile(ledger, "next_instruction: review the evidence\n");
      await fs.utimes(ledger, fixed, fixed);
    } else if (change === "removed-contract") {
      await fs.unlink(contract);
    } else {
      await fs.writeFile(contract, JSON.stringify({ ...baseContract(ledger),
        requiredEvidence: [{ id: "runtime", status: "missing" }] }));
    }
    assert.equal((await fs.stat(ledger)).mtimeMs, updatedAt);
    runHook(provenancePath, repo, home, { ...session, source: "compact" });
    const result = stop();
    assert.equal(result.continue, true);
    assert.equal(result.decision, undefined);
    assert.match(result.systemMessage, /未驗證結案/);
    assert.ok(!result.systemMessage.includes(ledger));
    assert.equal(JSON.parse(await fs.readFile(record, "utf8")).ledgerPath, null);
  });
}
