import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpus, totalmem } from "node:os";
import {
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const benchmarkDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(benchmarkDirectory, "../..");
const outputFile = path.join(
  repositoryRoot,
  "docs/evidence/agent-runtime-benchmark.json",
);
const piRoot = requiredAbsolutePath("PI_REPO");
const kandevRoot = requiredAbsolutePath("KANDEV_REPO");
const kandevBinary = requiredAbsolutePath("KANDEV_MOCK_AGENT_BIN");
const expectedPiRevision = "c13ffe1877c3a47ce9f2fc98d9880447d64a0e87";
const expectedKandevRevision = "5b2cd5954566fddf3ae1136f9a8ec2d12bc81324";

function requiredAbsolutePath(name) {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") {
    throw new Error(`${name} must point to the pinned local checkout or artifact`);
  }
  return path.resolve(value);
}

const adapters = [
  {
    id: "gamestudioflow-local-agent-runtime",
    scope: "AuditedAgentRuntimePort plus deterministic local runtime",
    stopSemantics:
      "irreversible stop(force:true), worker termination, and authoritative final read",
    command: process.execPath,
    args: [
      "--no-warnings",
      "--import",
      "tsx",
      path.join(benchmarkDirectory, "local-loop.ts"),
    ],
    env: {},
    revision: gitRevision(repositoryRoot),
    dirty: gitDirty(repositoryRoot),
    sourcePaths: [
      path.join(repositoryRoot, "packages/agent-runtime/src"),
      path.join(repositoryRoot, "packages/local-agent-runtime/src"),
    ],
    artifactPaths: [
      path.join(repositoryRoot, "packages/agent-runtime/dist"),
      path.join(repositoryRoot, "packages/local-agent-runtime/dist"),
    ],
    sourceExtensions: new Set([".ts"]),
  },
  {
    id: "pi-agent-core",
    scope: "Pi AI plus Agent Core deterministic provider/tool loop",
    stopSemantics:
      "no post-turn session close in Agent Core; recorded stop duration is an explicit no-op",
    command: process.execPath,
    args: [path.join(benchmarkDirectory, "pi-loop.mjs")],
    env: { PI_REPO: piRoot },
    revision: gitRevision(piRoot),
    dirty: gitDirty(piRoot),
    sourcePaths: [
      path.join(piRoot, "packages/ai/src"),
      path.join(piRoot, "packages/agent/src"),
    ],
    artifactPaths: [
      path.join(piRoot, "packages/ai/dist"),
      path.join(piRoot, "packages/agent/dist"),
    ],
    sourceExtensions: new Set([".ts", ".tsx"]),
  },
  {
    id: "kandev-acp-mock",
    scope: "Kandev mock-agent ACP loop only",
    stopSemantics: "ACP session/close request-response round trip",
    command: process.execPath,
    args: [path.join(benchmarkDirectory, "kandev-acp-loop.mjs")],
    env: {
      KANDEV_MOCK_AGENT_BIN: kandevBinary,
      KANDEV_BENCH_WORKDIR: repositoryRoot,
    },
    revision: gitRevision(kandevRoot),
    dirty: gitDirty(kandevRoot),
    sourcePaths: [path.join(kandevRoot, "apps/backend/cmd/mock-agent")],
    artifactPaths: [kandevBinary],
    sourceExtensions: new Set([".go"]),
  },
];

if (adapters[1].revision !== expectedPiRevision) {
  throw new Error(
    `Pi revision drifted: expected ${expectedPiRevision}, got ${adapters[1].revision}`,
  );
}
if (adapters[2].revision !== expectedKandevRevision) {
  throw new Error(
    `Kandev revision drifted: expected ${expectedKandevRevision}, got ${adapters[2].revision}`,
  );
}
if (process.versions.node.split(".")[0] !== "24") {
  throw new Error(`This benchmark is pinned to Node 24, got ${process.version}`);
}

function gitRevision(directory) {
  return execGit(directory, ["rev-parse", "HEAD"]);
}

function gitDirty(directory) {
  return execGit(directory, ["status", "--porcelain"]).length > 0;
}

function execGit(directory, args) {
  const result = spawnSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${directory}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function walk(target) {
  const stat = statSync(target);
  if (stat.isFile()) return [target];
  const files = [];
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const child = path.join(target, entry.name);
    if (entry.isDirectory()) files.push(...walk(child));
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

function isTestSource(filename) {
  const basename = path.basename(filename);
  return (
    basename.endsWith("_test.go") ||
    basename.includes(".test.") ||
    basename.includes(".spec.")
  );
}

function footprint(paths, sourceExtensions) {
  const discovered = paths
    .flatMap((scopeRoot, scopeIndex) =>
      walk(scopeRoot).map((filename) => ({
        filename,
        label: `${scopeIndex}/${path.relative(scopeRoot, filename)}`,
      })),
    )
    .sort((left, right) => left.label.localeCompare(right.label));
  const source = sourceExtensions.size > 0;
  const files = source
    ? discovered.filter(
        ({ filename }) =>
          sourceExtensions.has(path.extname(filename)) && !isTestSource(filename),
      )
    : discovered;
  let bytes = 0;
  let physicalLines = 0;
  let nonBlankLoc = 0;
  const digest = createHash("sha256");
  for (const { filename, label } of files) {
    const contents = readFileSync(filename);
    bytes += contents.byteLength;
    digest.update(label);
    digest.update("\0");
    digest.update(contents);
    digest.update("\0");
    if (!source) continue;
    const text = contents.toString("utf8");
    const lines = text === "" ? [] : text.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    physicalLines += lines.length;
    nonBlankLoc += lines.filter((line) => line.trim().length > 0).length;
  }
  return {
    files: files.length,
    ...(source
      ? {
          excludedTestFiles: discovered.filter(({ filename }) =>
            isTestSource(filename),
          ).length,
        }
      : {}),
    bytes,
    physicalLines,
    nonBlankLoc,
    contentDigest: `sha256:${digest.digest("hex")}`,
  };
}

function evidencePath(filename) {
  const absolute = path.resolve(filename);
  const relative = path.relative(repositoryRoot, absolute);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..")) {
    return (relative || ".").split(path.sep).join("/");
  }
  const declaredRoots = [
    { root: piRoot, label: "<PI_REPO>" },
    { root: kandevRoot, label: "<KANDEV_REPO>" },
  ];
  for (const { root, label } of declaredRoots) {
    const external = path.relative(root, absolute);
    if (
      external === "" ||
      (!external.startsWith(`..${path.sep}`) && external !== "..")
    ) {
      return external === ""
        ? label
        : `${label}/${external.split(path.sep).join("/")}`;
    }
  }
  if (absolute === kandevBinary) return "<KANDEV_MOCK_AGENT_BIN>";
  throw new Error("Benchmark evidence path is outside a declared repository root");
}

function nearestRank(values, probability) {
  if (values.length === 0) throw new Error("cannot aggregate an empty sample");
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(probability * sorted.length) - 1)];
}

function stageStats(samples, key) {
  const values = samples.map((sample) => Number(sample[key]));
  if (values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error(`invalid ${key} sample`);
  }
  return {
    p50Ms: nearestRank(values, 0.5),
    p95Ms: nearestRank(values, 0.95),
    minMs: Math.min(...values),
    maxMs: Math.max(...values),
    meanMs: values.reduce((total, value) => total + value, 0) / values.length,
  };
}

async function invoke(adapter, iterations, workload) {
  const started = performance.now();
  let stdout;
  let stderr;
  try {
    ({ stdout, stderr } = await execFileAsync(
      adapter.command,
      [...adapter.args, String(iterations), workload],
      {
        cwd: repositoryRoot,
        env: { ...process.env, ...adapter.env },
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        timeout: 30_000,
      },
    ));
  } catch (error) {
    throw new Error(
      `${adapter.id} ${workload} x${iterations} failed: ${error.stderr ?? error.message}`,
      { cause: error },
    );
  }
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  const raw = JSON.parse(lines.at(-1));
  if (
    raw.adapter !== adapter.id ||
    raw.workload !== workload ||
    raw.iterations !== iterations ||
    !Array.isArray(raw.samples) ||
    raw.samples.length !== iterations
  ) {
    throw new Error(`${adapter.id} returned a malformed benchmark envelope`);
  }
  if (
    raw.samples.some((sample) =>
      workload === "fault" ? sample.failed !== true : sample.failed === true,
    )
  ) {
    throw new Error(`${adapter.id} did not attest the expected ${workload} outcome`);
  }
  return {
    ...raw,
    processWallMs: performance.now() - started,
    stderr: stderr.trim(),
  };
}

async function runCold(adapter, workload) {
  const envelopes = [];
  for (let index = 0; index < 10; index += 1) {
    envelopes.push(await invoke(adapter, 1, workload));
  }
  const samples = envelopes.map((envelope, index) => ({
    ...envelope.samples[0],
    launch: index + 1,
    processWallMs: envelope.processWallMs,
  }));
  return summarize(adapter, workload, "cold", 10, 10, samples, envelopes);
}

async function runWarm(adapter, workload) {
  const envelope = await invoke(adapter, 30, workload);
  const samples = envelope.samples.map((sample, index) => ({
    ...sample,
    session: index + 1,
  }));
  return summarize(adapter, workload, "warm", 30, 1, samples, [envelope]);
}

async function runFault(adapter) {
  const envelope = await invoke(adapter, 5, "fault");
  const samples = envelope.samples.map((sample, index) => ({
    ...sample,
    session: index + 1,
  }));
  return summarize(adapter, "fault", "fault-injection", 5, 1, samples, [envelope]);
}

function summarize(
  adapter,
  workload,
  mode,
  iterations,
  processLaunches,
  samples,
  envelopes,
) {
  const stderr = envelopes.map((envelope) => envelope.stderr).filter(Boolean);
  return {
    adapter: adapter.id,
    scope: adapter.scope,
    stopSemantics: adapter.stopSemantics,
    workload,
    mode,
    iterations,
    processLaunches,
    processCount: Math.max(...envelopes.map((envelope) => envelope.processCount)),
    peakRssBytes: Math.max(...envelopes.map((envelope) => envelope.peakRssBytes)),
    runtimeStateBytes: Math.max(
      0,
      ...envelopes.map((envelope) => Number(envelope.databaseBytes ?? 0)),
    ),
    processWallMs: envelopes.reduce(
      (total, envelope) => total + envelope.processWallMs,
      0,
    ),
    ...(mode === "cold"
      ? {
          coldProcessWall: {
            ...stageStats(samples, "processWallMs"),
            includes:
              "fresh Node process, module loading, adapter/runtime construction, harness setup, adapter-specific fixture provisioning, lifecycle, and teardown",
            directlyComparableAcrossAdapters: false,
          },
        }
      : {}),
    stages: {
      prepare: stageStats(samples, "prepareMs"),
      turn: stageStats(samples, "turnMs"),
      stop: stageStats(samples, "stopMs"),
      total: stageStats(samples, "totalMs"),
    },
    stderrLines: stderr.reduce(
      (total, value) => total + value.split(/\r?\n/).filter(Boolean).length,
      0,
    ),
    samples,
  };
}

const adapterEvidence = Object.fromEntries(
  adapters.map((adapter) => [
    adapter.id,
    {
      scope: adapter.scope,
      stopSemantics: adapter.stopSemantics,
      revision: adapter.revision,
      dirty: adapter.dirty,
      source: {
        paths: adapter.sourcePaths.map(evidencePath),
        ...footprint(adapter.sourcePaths, adapter.sourceExtensions),
      },
      artifact: {
        paths: adapter.artifactPaths.map(evidencePath),
        ...footprint(adapter.artifactPaths, new Set()),
      },
    },
  ]),
);

const runs = [];
for (const adapter of adapters) {
  runs.push(await runCold(adapter, "text"));
  runs.push(await runWarm(adapter, "text"));
  runs.push(await runCold(adapter, "edit"));
  runs.push(await runWarm(adapter, "edit"));
  runs.push(await runFault(adapter));
}

const evidence = {
  schema: "gamestudioflow/agent-runtime-benchmark@1",
  generatedAt: new Date().toISOString(),
  benchmarkContract: {
    classification: "scoped-harness-characterization",
    directCrossAdapterRankingValid: false,
    deterministic: true,
    modelQualityComparison: false,
    workloads: {
      text: { coldProcesses: 10, warmSessions: 30 },
      edit: { coldProcesses: 10, warmSessions: 30 },
      fault: {
        sessions: 5,
        coverage: "one deterministic provider/prompt-error scenario only",
      },
    },
    quantile: "nearest-rank",
    timing:
      "prepare/turn/stop/total are in-process lifecycle stages and exclude process/module/runtime construction; coldProcessWall is the fresh-process observation and intentionally includes harness plus adapter-specific fixture costs",
    coldProcessWall:
      "reported per cold launch as p50/p95 plus raw processWallMs; it is not directly comparable across adapters because their harness and fixture scopes differ",
    rss:
      "peak resident bytes sampled at harness phase/iteration boundaries; Kandev sums the Node ACP client and mock-agent child, while transient Git children and worker-thread counts are not separately captured",
    loc:
      "scope inventory only: non-blank production source lines; physicalLines and content digests are retained and test/spec files are excluded",
    quantileCaution:
      "nearest-rank p95 equals the maximum for n=10 cold and n=5 fault samples; this is exploratory evidence, not a capacity SLO",
    processCount:
      "long-lived OS processes in the measured harness: Local and Pi are one process (Local also uses a worker thread), Kandev is the Node ACP client plus mock-agent; transient Git children are excluded",
  },
  environment: {
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    cpuModel: cpus()[0]?.model ?? "unknown",
    logicalCpuCount: cpus().length,
    totalMemoryBytes: totalmem(),
  },
  limitations: [
    "All providers and workloads are deterministic fixtures; these results do not compare model quality, token throughput, or provider latency.",
    "Kandev numbers cover only its pinned mock-agent ACP process/protocol/session loop. They exclude the Kandev backend, database, WebSocket control plane, executor, worktree lifecycle, and production sandbox.",
    "Pi numbers cover Pi AI plus Agent Core with an in-process scripted stream. They exclude a real provider, coding-agent UI, OAuth, and sandbox integration.",
    "Local numbers include contract validation, SQLite journal writes, worker-thread execution, authoritative reads, Git change reconciliation, and irreversible stop; repository fixture creation is excluded.",
    "Stop is not semantically identical across adapters: Local performs an irreversible audited stop, Kandev performs ACP session/close, and Pi Agent Core has no post-turn close so its zero-duration stop is an explicit no-op.",
    "The three timing scopes are intentionally different and must not be converted into speedup ratios or a winner ranking: Local is an audited runtime, Pi is an in-process core loop, and Kandev is only an ACP fixture loop.",
    "RSS is boundary-sampled rather than continuously profiled. Kandev's two-process sum can double-count shared pages, and Local can miss transient Git child-process peaks.",
    "Source LOC and artifact bytes are inventories of the named scopes, not equivalent product sizes. In particular, Local excludes the Workflow Bridge coordinator/CLI and Kandev excludes its backend/control plane.",
    "The local workspace revision is dirty; source and artifact contentDigest fields identify the exact measured file sets, but reproduction still requires preserving this workspace snapshot.",
  ],
  adapters: adapterEvidence,
  runs,
};

writeFileSync(outputFile, `${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`${outputFile}\n`);
