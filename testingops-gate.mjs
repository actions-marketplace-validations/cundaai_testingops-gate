#!/usr/bin/env node
// [sahip 27.11, SDLC F2 madde 14] TestingOps CI kalite kapısı: deploy (ya da CI adımı) bittiğinde suite'in deploy tetikleyicisine
// olayı gönderir, koşumun kapısını (`gateUrl`) bekler ve sonucu çıkış koduyla verir. GitHub Action, Azure Pipelines görevi ve Jenkins
// örneği bu TEK betiği koşar (AGENTS.md §5.7: aynı karar tek yerden); Azure görevi derlemede bunun kopyasını alır.
//
// Girdiler suite'in "Run on deploy" penceresindekilerle aynıdır: tetikleyicinin deploy adresi ve anahtarı (TESTINGOPS_DEPLOY_KEY).
// Kurallar pencerenin kabuk adımıyla aynıdır (ui/src/lib/deploy-gate-snippets.ts): "etkilenen case yok" geçer, yok sayılan ya da
// reddedilen çağrı hattı durdurur.
//
// Uç sözleşmesi (server/src/routes/test-executions.ts):
//   POST <deploy-url> = <köken>/api/webhooks/deploy/<triggerId>   Authorization: Bearer <anahtar>   genel deploy olayı
//     202 started → { executionId, executionKey, gateUrl }   200 skipped → { gate: { state: "passed", reason } }
//     202 ignored → { reason }   409 plan_already_running   422 deploy_run_rejected   401 yanlış tetikleyici ya da anahtar
//   GET  gateUrl   Authorization: Bearer <anahtar>   → { state: pending|passed|failed, reason, passRate, minPassRate, execution }
//
// Çıkış kodları: 0 kapı geçti (ya da koşum gerekmedi), 1 kapı düştü ya da koşum başlatılamadı, 2 betik ya da bağlantı hatası, zaman aşımı.
// Teslim edilemeyen girdi sessizce geçmez (AGENTS.md §5.6): reddedilen koşum, beklenmeyen cevap, zaman aşımı hep başarısızlıktır.
// Anahtar hiçbir çıktıya yazılmaz.

import { pathToFileURL } from "node:url";

export const EXIT = { passed: 0, failed: 1, error: 2 };

const DEPLOY_PATH_RE = /^\/api\/webhooks\/deploy\/([0-9a-f-]{36})\/?$/i;

/** `--name value` ve `--name=value`; ortamdan TESTINGOPS_<NAME> ve Azure görevi için INPUT_<NAME>. Komut satırı önce gelir. */
export function readOptions(argv, env) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) args[a.slice(2, eq)] = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) args[a.slice(2)] = argv[++i];
    else args[a.slice(2)] = "true";
  }
  const pick = (name) => {
    const key = name.toUpperCase().replace(/-/g, "_");
    const v = args[name] ?? env[`TESTINGOPS_${key}`] ?? env[`INPUT_${key.replace(/_/g, "")}`] ?? env[`INPUT_${key}`];
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  };
  const num = (name, fallback) => {
    const v = pick(name);
    if (v === null) return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number (got ${v})`);
    return n;
  };
  const deployUrl = pick("deploy-url");
  const key = pick("deploy-key");
  const missing = [!deployUrl && "--deploy-url (TESTINGOPS_DEPLOY_URL)", !key && "--deploy-key (TESTINGOPS_DEPLOY_KEY)"].filter(Boolean);
  if (missing.length) throw new Error(`missing ${missing.join(" and ")}: both are on the suite's "Run on deploy" dialog in TestingOps`);
  let parsed;
  try { parsed = new URL(deployUrl); } catch { throw new Error(`--deploy-url is not a URL: ${deployUrl}`); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error(`--deploy-url must be https (http only for a local server): ${deployUrl}`);
  }
  if (!DEPLOY_PATH_RE.test(parsed.pathname) || parsed.search || parsed.hash) {
    throw new Error(`--deploy-url must be the trigger's address, <TestingOps>/api/webhooks/deploy/<id> (got ${deployUrl})`);
  }
  return {
    deployUrl: `${parsed.origin}${parsed.pathname.replace(/\/$/, "")}`,
    origin: parsed.origin,
    key,
    environment: pick("environment"),
    status: pick("status") ?? "success",
    sha: pick("sha") ?? env.GITHUB_SHA ?? env.BUILD_SOURCEVERSION ?? env.GIT_COMMIT ?? env.CI_COMMIT_SHA ?? null,
    ref: pick("ref") ?? env.GITHUB_REF ?? env.BUILD_SOURCEBRANCH ?? env.GIT_BRANCH ?? env.CI_COMMIT_REF_NAME ?? null,
    version: pick("version"),
    appUrl: pick("app-url"),
    deploymentId: pick("deployment-id"),
    changedPaths: (pick("changed-paths") ?? "").split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
    wait: (pick("wait") ?? "true").toLowerCase() !== "false",
    timeoutSeconds: num("timeout", 3600),
    intervalSeconds: num("interval", 20),
  };
}

/** Genel deploy olayının gövdesi (server/src/services/test-execution/deploy-triggers.ts parseDeployEvent, "generic"). */
export function deployBody(opts) {
  const body = { status: opts.status };
  if (opts.environment) body.environment = opts.environment;
  if (opts.sha) body.sha = opts.sha;
  if (opts.ref) body.ref = opts.ref;
  if (opts.version) body.version = opts.version;
  if (opts.appUrl) body.url = opts.appUrl;
  if (opts.deploymentId) body.id = opts.deploymentId;
  if (opts.changedPaths.length) body.changedPaths = opts.changedPaths;
  return body;
}

async function readJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { error: text.slice(0, 300) || `HTTP ${res.status}` }; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Olayı gönderir, gerekirse kapıyı bekler. `deps` testlerde sahte fetch, saat ve uyku verir.
 * @returns {Promise<{ code: number, lines: string[], gate?: object }>}
 */
export async function runGate(opts, deps = {}) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const wait = deps.sleep ?? sleep;
  const lines = [];
  const say = (s) => { lines.push(s); deps.log?.(s); };
  const headers = { Authorization: `Bearer ${opts.key}`, "Content-Type": "application/json", Accept: "application/json", "User-Agent": "testingops-gate/1" };

  let res;
  try {
    res = await fetchImpl(opts.deployUrl, { method: "POST", headers, body: JSON.stringify(deployBody(opts)) });
  } catch (err) {
    say(`TestingOps could not be reached at ${opts.origin}: ${err instanceof Error ? err.message : String(err)}`);
    return { code: EXIT.error, lines };
  }
  const body = await readJson(res);
  if (res.status === 401) { say("TestingOps refused the call: the deploy address or its key is wrong (401)."); return { code: EXIT.error, lines }; }
  if (res.status === 409) { say(`The run was not started: ${body.error ?? "the suite is already running"} (409).`); return { code: EXIT.failed, lines }; }
  if (res.status === 422) { say(`The run was refused: ${body.error ?? "unknown reason"} (422). This is not a pass.`); return { code: EXIT.failed, lines }; }
  if (!res.ok) { say(`TestingOps answered ${res.status}: ${body.error ?? "unexpected answer"}`); return { code: EXIT.error, lines }; }

  if (body.started === false) {
    if (body.gate?.state === "passed") { say(`No run needed: ${body.gate.reason ?? "the change reaches no case"}. Gate passed.`); return { code: EXIT.passed, lines, gate: body.gate }; }
    // Yok sayılan olay (başarısız deploy, başka ortam…): koşum yok, kapı da yok. Bunu geçti saymak seçimi gizlerdi.
    say(`TestingOps ignored this event: ${body.reason ?? "no reason given"}. No run was started, so there is no gate to pass.`);
    return { code: EXIT.failed, lines };
  }
  if (!body.gateUrl || !body.executionId) { say("TestingOps started no run and gave no gate address; treating it as a failure."); return { code: EXIT.error, lines }; }
  say(`TestingOps started ${body.executionKey ?? body.executionId}${body.reused ? " (an earlier run of the same deployment)" : ""}${typeof body.cases === "number" ? ` with ${body.cases} case(s)` : ""}.`);
  if (!opts.wait) { say("Not waiting for the gate (--wait false)."); return { code: EXIT.passed, lines }; }

  let gateUrl;
  try {
    gateUrl = new URL(body.gateUrl);
  } catch {
    say(`The gate address is not a URL: ${body.gateUrl}`); return { code: EXIT.error, lines };
  }
  // Anahtar yalnız aynı TestingOps'a gider: başka konağa yönlendiren kapı adresi kullanılmaz.
  if (gateUrl.origin !== opts.origin) { say(`The gate address points to another host (${gateUrl.origin}); refusing to send the key there.`); return { code: EXIT.error, lines }; }

  const deadline = now() + opts.timeoutSeconds * 1000;
  let last = "";
  for (;;) {
    let gate;
    try {
      const r = await fetchImpl(gateUrl.toString(), { method: "GET", headers: { Authorization: headers.Authorization, Accept: "application/json", "User-Agent": headers["User-Agent"] } });
      gate = await readJson(r);
      if (!r.ok) { say(`The gate answered ${r.status}: ${gate.error ?? "unexpected answer"}`); return { code: EXIT.error, lines }; }
    } catch (err) {
      say(`The gate could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return { code: EXIT.error, lines };
    }
    if (gate.state === "passed") { say(`Gate passed: ${gate.reason}`); return { code: EXIT.passed, lines, gate }; }
    if (gate.state === "failed") { say(`Gate failed: ${gate.reason}`); return { code: EXIT.failed, lines, gate }; }
    if (gate.state !== "pending") { say(`The gate answered an unknown state: ${String(gate.state)}`); return { code: EXIT.error, lines, gate }; }
    if (gate.reason && gate.reason !== last) { say(`Waiting: ${gate.reason}`); last = gate.reason; }
    if (now() + opts.intervalSeconds * 1000 > deadline) {
      say(`The gate did not finish within ${opts.timeoutSeconds} s; the run goes on in TestingOps. Treating it as a failure.`);
      return { code: EXIT.error, lines, gate };
    }
    await wait(opts.intervalSeconds * 1000);
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = readOptions(argv, env);
  } catch (err) {
    process.stderr.write(`testingops-gate: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.error;
  }
  const result = await runGate(opts, { log: (s) => process.stdout.write(`${s}\n`) });
  // Azure Pipelines görev sonucunu bu satırdan okur; başka ortamda zararsız bir satırdır.
  if (env.TF_BUILD === "True" || env.TF_BUILD === "true") {
    const status = result.code === EXIT.passed ? "Succeeded" : "Failed";
    process.stdout.write(`##vso[task.complete result=${status};]${result.lines[result.lines.length - 1] ?? ""}\n`);
  }
  return result.code;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`testingops-gate: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = EXIT.error;
  });
}

