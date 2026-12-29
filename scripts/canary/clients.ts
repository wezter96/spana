/**
 * The client suites the canary runs against a packed release candidate. Each one is a real
 * product repo on the canary host whose suite broke on an earlier spana release (0.17 role names
 * from several children, 0.18 modal-dialog hit-tests) or covers a surface spana's own tests are
 * thin on. Budget: the whole set in about 15 minutes.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CanaryStep {
  name: string;
  cmd: string;
  /** Relative to the client worktree. */
  cwd?: string;
  env?: Record<string, string>;
  timeoutSec: number;
  /** Drives a browser: runs under the shared bench lock. */
  browser?: boolean;
}

export interface CanaryContext {
  worktree: string;
  /** Unique per run, safe for database names. */
  runId: string;
  freePort: () => Promise<number>;
}

export interface CanaryClient {
  name: string;
  /** Checkout the worktree is made from. */
  repo: string;
  /** Ref to test; `origin/...` refs are fetched first. */
  ref: string;
  /** Directories (relative to the worktree) whose `node_modules/spana-test` gets the candidate. */
  consumers: string[];
  /** What the subset exercises, for the result file and the docs. */
  covers: string[];
  /** Defaults to true: a release needs this client to pass. */
  required?: boolean;
  steps: (ctx: CanaryContext) => Promise<CanaryStep[]>;
  cleanup?: (ctx: CanaryContext) => Promise<void>;
  /** One-line pass/fail count from the run log. */
  summarize: (log: string) => string;
}

const home = homedir();

const outreachRepo = existsSync(join(home, "wez-outreach"))
  ? join(home, "wez-outreach")
  : join(home, "repos/wez-outreach");

const outreachRef =
  spawnSync("git", ["-C", outreachRepo, "rev-parse", "--verify", "feat/spana-e2e"], {
    stdio: "ignore",
  }).status === 0
    ? "feat/spana-e2e"
    : "origin/main";

const lastMatch = (log: string, re: RegExp): string => {
  const all = [...log.matchAll(re)];
  return all.at(-1)?.[0]?.trim() ?? "";
};

/** Spana's own console reporter: "12/12 passed, 0 failed (3.4s)". */
const spanaSummary = (log: string) => lastMatch(log, /\d+\/\d+ passed, \d+ failed[^\n]*/g);

export const clients: CanaryClient[] = [
  {
    name: "bolagy",
    repo: join(home, "repos/monotirith"),
    // shortcut: pinned to the last commit that passed (2026-12-06). Monotirith's own BolagyFileDropzone
    // rework broke 8 journey flows with spana 0.38.1 too; move back to origin/main once they pass there.
    ref: "5aebbd486a0c0595d924caed434d3c581a744450",
    consumers: ["apps/bolagy", "platform/test-control"],
    covers: ["role names", "modal dialogs", "popovers", "uploads", "chat streams", "drag-and-drop"],
    steps: async () => [
      {
        name: "journey (18 Bolagy flow files on the real stack)",
        // journey.test.ts brings up Postgres, LiveKit, api/web/workers and the fakes, then runs
        // spana in-process (runTestCommand) over the selected flow files.
        cmd: "bun test --timeout=2400000 apps/bolagy/test/journey.test.ts",
        env: {
          JOURNEY_FILES: [
            "admin.flow.ts",
            "booking.flow.ts",
            "notes.flow.ts",
            "space-chat",
            "space-mail-inbox.flow.ts",
            "space-files.flow.ts",
            "agents.flow.ts",
            "books-bank.flow.ts",
            "roles-members.flow.ts",
            "palette.flow.ts",
            "shell.flow.ts",
            "space-calendar.flow.ts",
          ].join(" "),
        },
        timeoutSec: 600,
        browser: true,
      },
    ],
    summarize: spanaSummary,
  },
  {
    name: "wez-outreach-studio",
    repo: outreachRepo,
    // The spana migration lives on feat/spana-e2e on jarvis-linux and origin/main on minipc.
    ref: outreachRef,
    consumers: ["apps/studio"],
    covers: ["role names", "native dialogs", "iframes (OOPIF)", "screencast", "forms"],
    steps: async () => [
      {
        name: "studio e2e (24 files, 5 wrangler workers)",
        // funnel.flow.ts is left out: it runs the Astro build of apps/site, which hangs on this
        // host independently of spana (and tests the site build, not the browser driver).
        cmd: "bun apps/studio/e2e/run.ts $(cd apps/studio && ls e2e/*.flow.ts | grep -v funnel)",
        // No proof recording; no silent re-run of a failed group.
        env: { PROOF: "0", E2E_NO_RETRY: "1" },
        timeoutSec: 420,
        browser: true,
      },
    ],
    summarize: spanaSummary,
  },
  {
    name: "lingo-web",
    repo: join(home, "repos/lingo"),
    ref: "origin/master",
    consumers: ["apps/web"],
    covers: ["role names", "dialogs", "uploads", "a11y (axe)", "storage state", "projects"],
    steps: async (ctx) => {
      // seed-test.ts only works on an empty database, so every run gets its own.
      const db = lingoDb(ctx);
      const env = { DATABASE_URL: db.url, NODE_ENV: "test" };
      const [apiPort, webPort] = [await ctx.freePort(), await ctx.freePort()];
      return [
        {
          name: "create database",
          cmd: `docker exec lingo-postgres psql -U postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE "${db.name}"'`,
          timeoutSec: 60,
        },
        {
          name: "migrate",
          cmd: "bunx prisma migrate deploy",
          cwd: "packages/db",
          env,
          timeoutSec: 180,
        },
        // As lingo's CI: the committed .env.ci supplies the auth settings; DATABASE_URL from the
        // environment wins over the file in bun.
        {
          name: "seed",
          cmd: "bun --env-file ../../.env.ci src/seed-test.ts",
          cwd: "packages/db",
          env,
          timeoutSec: 180,
        },
        {
          name: "spana test --project chromium",
          cmd: "bunx --bun spana test --project chromium",
          cwd: "apps/web",
          env: {
            DATABASE_URL: db.url,
            SPANA_API_PORT: String(apiPort),
            SPANA_WEB_PORT: String(webPort),
            // lingo's default (1): its flows share one database, and with 4 workers one flow
            // opened a project another flow had just deleted ("Project not found").
            SPANA_WORKERS: "1",
          },
          timeoutSec: 600,
          browser: true,
        },
      ];
    },
    cleanup: async (ctx) => {
      const db = lingoDb(ctx);
      spawnSync(
        "docker",
        [
          "exec",
          "lingo-postgres",
          "psql",
          "-U",
          "postgres",
          "-c",
          `DROP DATABASE IF EXISTS "${db.name}" WITH (FORCE)`,
        ],
        { stdio: "ignore" },
      );
    },
    summarize: spanaSummary,
  },
  {
    name: "wez",
    repo: join(home, "repos/wez"),
    ref: "origin/main",
    consumers: ["."],
    covers: [
      "low-level CDP API (CdpDomChannel, multiplexer)",
      "uploads",
      "role names",
      "modals",
      "native dialogs",
    ],
    steps: async (ctx) => {
      // run.sh uses the port and port+1 per stack.
      let port = await ctx.freePort();
      for (let i = 0; i < 20 && !(await portFree(port + 1)); i++) port = await ctx.freePort();
      return [
        { name: "vite build", cmd: "bunx --bun vite build", timeoutSec: 300 },
        {
          name: "e2e subset (1 stack)",
          cmd: `bash e2e/run.sh ${WEZ_SPECS.join(" ")}`,
          env: { WEZ_E2E_SHARDS: "1", WEZ_E2E_PORT: String(port) },
          timeoutSec: 600,
          browser: true,
        },
      ];
    },
    // run.mjs prints one "  PASS"/"  FAIL" line per check and "All e2e checks passed." at the end.
    summarize: (log) => {
      const pass = (log.match(/^ {2}PASS /gm) ?? []).length;
      const fail = (log.match(/^ {2}FAIL /gm) ?? []).length;
      return `${pass}/${pass + fail} checks passed${/All e2e checks passed\./.test(log) ? "" : " (no all-passed line)"}`;
    },
  },
];

/** Uploads, role-name lookups, confirm modals and native dialogs. */
const WEZ_SPECS = [
  "25-attachments",
  "38-agents-queue",
  "50-settings",
  "77-memory",
  "79-memory-history",
  "81-crew-import",
];

function lingoDb(ctx: CanaryContext) {
  const name = `lingo_canary_${ctx.runId}`;
  return { name, url: `postgresql://postgres:password@127.0.0.1:5433/${name}` };
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}
