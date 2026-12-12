import { createHash } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const VALID_STATUSES = new Set(["active", "blocked", "pending", "in_progress", "complete", "archived"]);
const projectsRoot = path.join(os.homedir(), ".codex", "projects");
export const MAX_COMPLETION_CONTRACT_BYTES = 1024 * 1024;

export async function readBoundedRegularFile(
  filePath,
  { maxBytes = MAX_COMPLETION_CONTRACT_BYTES, label = "file" } = {},
) {
  const initialStat = await fs.lstat(filePath);
  if (!initialStat.isFile() || initialStat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular, non-symlink file`);
  }
  if (initialStat.size > maxBytes) {
    throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
  }

  const noFollow = Number.isInteger(fsConstants.O_NOFOLLOW) ? fsConstants.O_NOFOLLOW : 0;
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | noFollow);
  try {
    const openedStat = await handle.stat();
    if (!openedStat.isFile()) {
      throw new Error(`${label} must be a regular, non-symlink file`);
    }
    if (openedStat.size > maxBytes) {
      throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
    }

    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - totalBytes));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
      }
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    await handle.close();
  }
}

export async function readHookInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

export async function boundedFileSha256(filePath) {
  if (!filePath) return null;
  try {
    return createHash("sha256").update(await readBoundedRegularFile(filePath)).digest("hex");
  } catch {
    return null;
  }
}

export async function findGitRoot(start) {
  let current = path.resolve(start);
  while (true) {
    try {
      await fs.access(path.join(current, ".git"));
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

function cleanValue(value) {
  return value.trim().replace(/^['"`]|['"`]$/g, "");
}

export function readField(content, key) {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replaceAll("**", "").replaceAll("`", "").trim().replace(/^[-*]\s+/, "");
    const prefix = `${key}:`;
    if (line.toLowerCase().startsWith(prefix.toLowerCase())) return cleanValue(line.slice(prefix.length));

    if (line.startsWith("|") && line.endsWith("|")) {
      const cells = line.slice(1, -1).split("|").map((cell) => cell.trim());
      if (cells[0]?.toLowerCase() === key.toLowerCase() && cells[1]) return cleanValue(cells[1]);
    }
  }
  return null;
}

export function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

export async function canonicalPath(value) {
  const resolved = path.resolve(expandHome(value));
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

async function collectMarkdownFiles(root, depth = 0) {
  if (depth > 2) return [];
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...await collectMarkdownFiles(entryPath, depth + 1));
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) files.push(entryPath);
  }
  return files;
}

function checkoutLedgerRoots(cwd, scopeRoot) {
  return new Set([
    path.join(cwd, ".codex", "ledgers"),
    path.join(cwd, "docs", "codex", "ledgers"),
    path.join(scopeRoot, ".codex", "ledgers"),
    path.join(scopeRoot, "docs", "codex", "ledgers"),
  ]);
}

async function findLedgerRoots(cwd, scopeRoot) {
  const roots = checkoutLedgerRoots(cwd, scopeRoot);
  try {
    for (const entry of await fs.readdir(projectsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.add(path.join(projectsRoot, entry.name, "ledgers"));
    }
  } catch {
    // No durable project directory exists yet.
  }
  return [...roots];
}

export async function parseLedger(filePath, scopeRoot) {
  const content = await fs.readFile(filePath, "utf8");
  const status = readField(content, "project_status")?.toLowerCase();
  if (!status || !VALID_STATUSES.has(status)) return null;

  const repoPath = readField(content, "repo_path");
  if (!repoPath) return null;

  const [ledgerRepo, currentScope] = await Promise.all([canonicalPath(repoPath), canonicalPath(scopeRoot)]);
  if (ledgerRepo !== currentScope) return null;

  const contractValue = readField(content, "completion_contract");
  const completionContract = contractValue
    ? path.resolve(path.dirname(filePath), expandHome(contractValue))
    : null;
  const stat = await fs.stat(filePath);
  return {
    filePath: await canonicalPath(filePath),
    status,
    content,
    planPath: readField(content, "plan_path"),
    nextInstruction: readField(content, "next_instruction"),
    completionContract,
    verificationMode: readField(content, "verification_mode"),
    updatedAt: stat.mtimeMs,
  };
}

export async function findMatchingLedgers(cwd, statuses = null, boundScope = null) {
  const resolvedCwd = await canonicalPath(cwd);
  const scopeRoot = boundScope ? await canonicalPath(boundScope) : await findGitRoot(resolvedCwd) || resolvedCwd;
  const roots = await findLedgerRoots(resolvedCwd, scopeRoot);
  const files = (await Promise.all(roots.map((root) => collectMarkdownFiles(root)))).flat();
  const statusSet = statuses ? new Set(statuses) : null;
  const ledgers = (await Promise.all(files.map(async (filePath) => {
    try {
      const ledger = await parseLedger(filePath, scopeRoot);
      return ledger && (!statusSet || statusSet.has(ledger.status)) ? ledger : null;
    } catch {
      return null;
    }
  }))).filter(Boolean).sort((left, right) => right.updatedAt - left.updatedAt);

  return { scopeRoot, ledgers };
}

export async function findNewestMatchingLedger(cwd, statuses = null) {
  const { ledgers } = await findMatchingLedgers(cwd, statuses);
  return ledgers[0] || null;
}

export function sessionProvenancePath(scopeRoot, sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const name = sessionId.replace(/[^A-Za-z0-9._-]+/g, "-");
  return path.join(projectDirectoryFor(scopeRoot), "sessions", `${name}.json`);
}

export async function readSessionProvenance(scopeRoot, sessionId) {
  const filePath = sessionProvenancePath(scopeRoot, sessionId);
  if (!filePath) return null;
  return readSessionFile(filePath, sessionId);
}

async function readSessionFile(filePath, sessionId) {
  try {
    const value = JSON.parse((await readBoundedRegularFile(filePath)).toString("utf8"));
    if (value.sessionId && value.sessionId !== sessionId) throw new Error("session identity mismatch");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function previousLedgerPath(provenance) {
  return provenance?.ledgerPath
    || [...(Array.isArray(provenance?.events) ? provenance.events : [])]
      .reverse().find((event) => event?.ledgerPath)?.ledgerPath || null;
}

export function sessionBindingPath(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const key = createHash("sha256").update(sessionId).digest("hex");
  return path.join(projectsRoot, ".session-bindings", key + ".json");
}

export async function findSessionBinding(sessionId, searchLegacy = true) {
  const index = sessionBindingPath(sessionId);
  if (!index) return null;
  const binding = await readSessionFile(index, sessionId);
  if (binding || !searchLegacy) return binding;

  // Older installs kept the explicit binding only in the checkout's session record.
  let directories;
  try { directories = await fs.readdir(projectsRoot, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  const filename = path.basename(sessionProvenancePath(projectsRoot, sessionId));
  const records = await Promise.all(directories.filter((item) => item.isDirectory() && item.name !== ".session-bindings")
    .map((item) => readSessionFile(path.join(projectsRoot, item.name, "sessions", filename), sessionId)));
  const matches = new Map();
  for (const record of records) {
    const ledgerPath = previousLedgerPath(record);
    if (!ledgerPath || record.sessionId !== sessionId) continue;
    const event = record.events?.findLast((item) => item.ledgerPath === ledgerPath);
    const cwd = record.bindingCwd ?? event?.cwd;
    if (cwd) matches.set(await canonicalPath(ledgerPath), { cwd, ledgerPath, scopeRoot: record.bindingScope ?? event?.scopeRoot });
  }
  if (matches.size > 1) throw new Error("Multiple previous bindings for this session; explicitly bind its ledger again.");
  return matches.values().next().value ?? null;
}

// Compare path components with the host's case and separator semantics.
export function ledgerAliasBase(raw, file, base, paths = path) {
  const suffix = paths.relative(base, file);
  if (!suffix || paths.isAbsolute(suffix) || suffix.startsWith(".." + paths.sep)) return null;
  let prefix = raw;
  for (const part of suffix.split(paths.sep)) prefix = paths.dirname(prefix);
  return paths.relative(paths.join(prefix, suffix), raw) === "" ? prefix : null;
}

// Mirror collectMarkdownFiles' directory depth and root policy without walking sibling tasks.
export async function readBoundLedger(stored, cwd, boundScope) {
  const resolvedCwd = await canonicalPath(cwd);
  const scope = boundScope ? await canonicalPath(boundScope) : await findGitRoot(resolvedCwd) || resolvedCwd;
  const raw = path.resolve(expandHome(stored));
  if (!raw.toLowerCase().endsWith(".md")) return null;
  const file = await canonicalPath(raw);
  const roots = checkoutLedgerRoots(resolvedCwd, scope);
  const projects = await canonicalPath(projectsRoot);
  if (raw !== file) {
    // A legacy path may use /var instead of /private/var. Only the prefix above
    // the checkout or projects directory may differ, never the path inside it.
    let aliasedBase = false;
    for (const base of new Set([projects, resolvedCwd, scope])) {
      const prefix = ledgerAliasBase(raw, file, base);
      if (prefix && !path.relative(await canonicalPath(prefix), base)) { aliasedBase = true; break; }
    }
    if (!aliasedBase) return null;
  }
  const [project, dir] = path.relative(projects, file).split(path.sep);
  if (project && project !== ".." && dir === "ledgers") roots.add(path.join(projects, project, dir));
  const inside = [...roots].some(root => {
    const rel = path.relative(root, file);
    return rel && !path.isAbsolute(rel) && !rel.startsWith(".." + path.sep) && rel.split(path.sep).length <= 3;
  });
  if (!inside) return null;
  try {
    if (!(await fs.lstat(file)).isFile()) return null;
    return await parseLedger(file, scope);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

export async function sessionLedgerContext(cwd, sessionId, { explicitBind = false, stop = false, submittedUnbound = false } = {}) {
  // Submit has already looked for pre-index bindings. Always recheck the index for a mid-turn bind.
  const binding = explicitBind ? null : await findSessionBinding(sessionId, !submittedUnbound);
  const bindingCwd = await canonicalPath(binding?.cwd ?? cwd);
  const scopeRoot = binding?.scopeRoot ? await canonicalPath(binding.scopeRoot) : await findGitRoot(bindingCwd) || bindingCwd;
  const provenance = await readSessionProvenance(scopeRoot, sessionId);
  const stored = binding?.ledgerPath ?? previousLedgerPath(provenance);
  const ledgerPath = stored ? await canonicalPath(stored) : null;
  if (stop && (stored || !legacyCompletionBaseline(provenance))) {
    const ledger = stored ? await readBoundLedger(stored, bindingCwd, scopeRoot) : null;
    return { scopeRoot, ledgers: [], provenance, ledgerPath, ledger, bindingCwd };
  }
  const { ledgers } = await findMatchingLedgers(bindingCwd, null, scopeRoot);
  const ledger = ledgers.find((item) => item.filePath === ledgerPath) ?? null;
  return { scopeRoot, ledgers, provenance, ledgerPath, ledger, bindingCwd };
}

// Strictness is monotonic. A delayed compact can replace a session snapshot but cannot undo this marker.
export function strictBindingMarker(sessionId, ledgerPath) {
  const key = createHash("sha256").update(ledgerPath).digest("hex");
  return sessionBindingPath(sessionId) + "." + key + ".strict";
}

// Only v1 sessions need this migration notice. A completion change is never proof of ownership.
export function legacyCompletionBaseline(record) {
  if (record?.schemaVersion !== 1) return record?.legacyCompletionBaseline ?? null;
  return (record.baselineLedgers ?? []).filter((item) => item.status === "complete")
    .map(({ filePath, updatedAt, contentSha256, completionContractSha256 }) =>
      ({ filePath, updatedAt, contentSha256, completionContractSha256 }));
}

export async function ledgerRequiresStrictVerification(ledger) {
  if (ledger.verificationMode === "strict") return true;
  if (!ledger.completionContract) return false;
  try {
    const contract = JSON.parse((await readBoundedRegularFile(ledger.completionContract)).toString("utf8"));
    return [1, 2, 3].includes(contract.schemaVersion) || contract.verificationPolicy?.mode === "strict"
      || (contract.verificationPolicy?.strictTriggers?.length ?? 0) > 0;
  } catch {
    return false; // Completion validates malformed/missing contracts; provenance does not certify them.
  }
}

export function projectDirectoryFor(scopeRoot, ledgerPath = null) {
  if (ledgerPath) {
    const resolvedLedger = path.resolve(ledgerPath);
    const ledgerDirectory = path.dirname(ledgerPath);
    if (
      (resolvedLedger === projectsRoot || resolvedLedger.startsWith(`${projectsRoot}${path.sep}`)) &&
      path.basename(ledgerDirectory) === "ledgers"
    ) {
      return path.dirname(ledgerDirectory);
    }
  }
  const slug = path.basename(scopeRoot).replace(/[^A-Za-z0-9._-]+/g, "-") || "projectless";
  return path.join(projectsRoot, slug);
}
