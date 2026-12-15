"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const ORIGIN = "https://komari.example.com";
const ADMIN = { principal: { username: "root", roles: ["admin"] } };
const SECRET = "cf-secret-token-123456";

function response() {
  return {
    headers: {}, statusCode: 200, body: "", chunks: [], ended: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    write(chunk) { this.chunks.push(Buffer.from(chunk)); },
    end(text) { if (text) this.body = text; this.ended = true; },
    get json() { return JSON.parse(this.body); },
  };
}

// A tiny Cloudflare: one zone, in-memory records.
function fakeCloudflare() {
  const cf = { zones: [{ id: "zone1", name: "example.com" }], records: [], calls: [], nextId: 1, fail: "" };
  cf.fetch = async (url, init) => {
    url = String(url); init = init || {};
    if (url.startsWith("https://www.wetest.vip/")) {
      return { ok: true, status: 200, json: async () => ({ code: 200, info: { DEF: [{ ip: "1.1.1.1" }], CT: [{ ip: "2.2.2.2" }, { ip: "2.2.2.3" }], CU: [{ ip: "3.3.3.3" }], CM: [{ ip: "4.4.4.4" }] } }) };
    }
    assert.ok(url.startsWith("https://api.cloudflare.com/client/v4"), "unexpected URL " + url);
    const parsed = new URL(url);
    const route = parsed.pathname.replace("/client/v4", "");
    cf.calls.push({ method: init.method, route, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const ok = (result, extra) => ({ ok: true, status: 200, json: async () => Object.assign({ success: true, result }, extra || {}) });
    if (cf.fail) return { ok: true, status: 200, json: async () => ({ success: false, errors: [{ message: cf.fail }] }) };
    if (route === "/zones" && init.method === "GET") return ok(cf.zones, { result_info: { total_count: cf.zones.length } });
    const match = /^\/zones\/zone1\/dns_records(?:\/(.+))?$/.exec(route);
    if (match) {
      const id = match[1];
      if (init.method === "GET" && !id) {
        const name = parsed.searchParams.get("name"); const type = parsed.searchParams.get("type");
        const rows = cf.records.filter((r) => (!name || r.name === name) && (!type || r.type === type));
        return ok(rows, { result_info: { total_count: rows.length } });
      }
      if (init.method === "GET") return ok(cf.records.find((r) => r.id === id));
      const body = JSON.parse(init.body || "{}");
      // Like the real API, store the fully qualified name.
      const fqdn = (name) => (name === "@" ? "example.com" : (String(name).endsWith("example.com") ? name : name + ".example.com"));
      if (init.method === "POST") { const row = Object.assign({ id: "r" + cf.nextId++ }, body, { name: fqdn(body.name) }); cf.records.push(row); return ok(row); }
      if (init.method === "PATCH") { Object.assign(cf.records.find((r) => r.id === id), body, body.name ? { name: fqdn(body.name) } : {}); return ok({ id }); }
      if (init.method === "DELETE") { cf.records = cf.records.filter((r) => r.id !== id); return ok({ id }); }
    }
    throw new Error("unexpected Cloudflare call " + init.method + " " + route);
  };
  return cf;
}

async function withPlugin(fn) {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), "dnshub-plugin-"));
  const originalLoad = Module._load;
  const originalFetch = global.fetch;
  const routes = new Map();
  const crons = [];
  const cf = fakeCloudflare();
  const mockServer = { route(method, url, handler) { routes.set(method + " " + url, handler); }, cron(expression, handler) { crons.push({ expression, handler }); } };
  Module._load = function (request, parent, isMain) { return request === "server" ? mockServer : originalLoad.call(this, request, parent, isMain); };
  global.__storageDir__ = storage;
  global.fetch = cf.fetch;
  const target = require.resolve("../dnshub/index");
  delete require.cache[target];
  const plugin = require(target);
  plugin.load();
  async function call(method, suffix, options) {
    options = options || {};
    const handler = routes.get(method + " /api/dnshub" + suffix);
    assert.ok(handler, "route missing: " + method + " " + suffix);
    const req = {
      headers: Object.assign({ origin: ORIGIN, host: "komari.example.com", "content-type": "application/json" }, options.headers || {}),
      query: options.query || {}, body: options.body === undefined ? "" : (typeof options.body === "string" ? options.body : JSON.stringify(options.body)),
      context: options.context === undefined ? ADMIN : options.context,
    };
    const res = response();
    await handler(req, res);
    return res;
  }
  try { await fn({ call, cf, storage, plugin, routes, crons }); }
  finally {
    plugin.unload();
    Module._load = originalLoad; global.fetch = originalFetch; delete global.__storageDir__;
    delete require.cache[target];
    fs.rmSync(storage, { recursive: true, force: true });
  }
}

async function addAccount(call, extra) {
  const res = await call("POST", "/admin/accounts/save", { body: Object.assign({ name: "cf-main", provider: "cloudflare", credentials: { apikey: SECRET } }, extra || {}) });
  assert.equal(res.statusCode, 201, res.body);
  return res.json.account;
}

test("routes require a Komari administrator", async () => {
  await withPlugin(async ({ call }) => {
    assert.equal((await call("GET", "/admin/bootstrap", { context: {} })).statusCode, 401);
    assert.equal((await call("GET", "/admin/bootstrap", { context: { principal: { username: "u", roles: ["user"] } } })).statusCode, 403);
    assert.equal((await call("GET", "/admin/bootstrap")).statusCode, 200);
  });
});

test("write requests need a same-origin request or bearer token", async () => {
  await withPlugin(async ({ call }) => {
    const body = { name: "a", provider: "cloudflare", credentials: { apikey: SECRET } };
    assert.equal((await call("POST", "/admin/accounts/save", { body, headers: { origin: "https://evil.example" } })).statusCode, 403);
    assert.equal((await call("POST", "/admin/accounts/save", { body, headers: { origin: "" } })).statusCode, 403);
    assert.equal((await call("POST", "/admin/accounts/save", { body, headers: { origin: "", authorization: "Bearer abc" } })).statusCode, 201);
    assert.equal((await call("POST", "/admin/accounts/save", { body, headers: { "content-type": "text/plain" } })).statusCode, 415);
  });
});

test("credentials are stored 0600 and never returned to the browser", async () => {
  await withPlugin(async ({ call, storage }) => {
    const account = await addAccount(call);
    assert.deepEqual(account.configured, ["apikey"]);
    const boot = await call("GET", "/admin/bootstrap");
    assert.ok(!boot.body.includes(SECRET));
    assert.ok(boot.json.providers.length >= 7);
    const file = path.join(storage, "dnshub", "state.json");
    assert.ok(fs.readFileSync(file, "utf8").includes(SECRET));
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });
});

test("editing an account keeps blank credentials and rejects missing ones", async () => {
  await withPlugin(async ({ call, cf }) => {
    const account = await addAccount(call);
    const edit = await call("POST", "/admin/accounts/save", { body: { id: account.id, name: "renamed", provider: "cloudflare", credentials: { apikey: "" } } });
    assert.equal(edit.statusCode, 200);
    await call("GET", "/admin/domains", { query: { account: account.id } });
    assert.equal(cf.calls[0].headers.Authorization.endsWith(SECRET), true);
    const missing = await call("POST", "/admin/accounts/save", { body: { name: "x", provider: "aliyun", credentials: { AccessKeyId: "id" } } });
    assert.equal(missing.statusCode, 422);
    assert.equal((await call("POST", "/admin/accounts/save", { body: { name: "x", provider: "nope", credentials: {} } })).statusCode, 422);
  });
});

test("domain list and record CRUD go through the provider", async () => {
  await withPlugin(async ({ call, cf }) => {
    const account = await addAccount(call);
    const domains = await call("GET", "/admin/domains", { query: { account: account.id } });
    assert.equal(domains.json.data.list[0].Domain, "example.com");
    const scope = { account: account.id, domain: "example.com", domainId: "zone1" };
    const created = await call("POST", "/admin/records/save", { body: Object.assign({ Name: "www", Type: "A", Value: "203.0.113.5", Line: "0", TTL: 300 }, scope) });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json.data.RecordId;
    const listed = await call("GET", "/admin/records", { query: scope });
    assert.equal(listed.json.data.list.length, 1);
    assert.equal(listed.json.data.list[0].Value, "203.0.113.5");
    const updated = await call("POST", "/admin/records/save", { body: Object.assign({ RecordId: id, Name: "www", Type: "A", Value: "203.0.113.6", Line: "0", TTL: 300 }, scope) });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(cf.records[0].content, "203.0.113.6");
    const removed = await call("POST", "/admin/records/delete", { body: Object.assign({ RecordId: id }, scope) });
    assert.equal(removed.statusCode, 200);
    assert.equal(cf.records.length, 0);
  });
});

test("record input is validated before any vendor call", async () => {
  await withPlugin(async ({ call, cf }) => {
    const account = await addAccount(call);
    const scope = { account: account.id, domain: "example.com", domainId: "zone1" };
    const bad = [
      { Name: "", Type: "A", Value: "1.1.1.1" },
      { Name: "www", Type: "A B", Value: "1.1.1.1" },
      { Name: "www", Type: "A", Value: "1.1.1.1", TTL: 0 },
      { Name: "www", Type: "MX", Value: "mail.example.com", MX: 70000 },
    ];
    for (const record of bad) assert.equal((await call("POST", "/admin/records/save", { body: Object.assign({}, scope, record) })).statusCode, 422, JSON.stringify(record));
    assert.equal((await call("POST", "/admin/records/save", { body: { account: "not-a-uuid", domain: "example.com", Name: "a", Type: "A", Value: "1.1.1.1" } })).statusCode, 400);
    assert.equal(cf.calls.length, 0);
  });
});

test("vendor errors are returned without leaking the stored credential", async () => {
  await withPlugin(async ({ call, cf }) => {
    const account = await addAccount(call);
    cf.fail = "bad token " + SECRET;
    const res = await call("GET", "/admin/domains", { query: { account: account.id } });
    assert.equal(res.statusCode, 502);
    assert.ok(!res.body.includes(SECRET));
    assert.match(res.json.message, /bad token \*\*\*/);
  });
});

test("preferred IPs are written per carrier line and reused on the next run", async () => {
  await withPlugin(async ({ call, cf }) => {
    const account = await addAccount(call);
    const body = { accountId: account.id, domain: "example.com", domainId: "zone1", name: "cf", cdnType: "1", ipType: "v4", recordNum: 2, ttl: 600 };
    const first = await call("POST", "/admin/optimize/apply", { body });
    assert.equal(first.statusCode, 200, first.body);
    assert.ok(first.json.data.added >= 1);
    const count = cf.records.length;
    assert.ok(count >= 1 && cf.records.every((r) => r.type === "A"));
    const second = await call("POST", "/admin/optimize/apply", { body });
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json.data.added, 0);
    assert.equal(cf.records.length, count);
    assert.equal((await call("POST", "/admin/optimize/apply", { body: Object.assign({}, body, { recordNum: 9 }) })).statusCode, 422);
    assert.equal((await call("POST", "/admin/optimize/apply", { body: Object.assign({}, body, { cdnType: "9" }) })).statusCode, 422);
  });
});

test("scheduled jobs run when due and are skipped when disabled or recent", async () => {
  await withPlugin(async ({ call, cf, plugin, crons }) => {
    assert.equal(crons.length, 1);
    const account = await addAccount(call);
    const saved = await call("POST", "/admin/optimize/jobs/save", { body: { accountId: account.id, domain: "example.com", domainId: "zone1", name: "cf", cdnType: "1", ipType: "v4", recordNum: 1, ttl: 600, intervalHours: 6 } });
    assert.equal(saved.statusCode, 201, saved.body);
    const job = saved.json.job;
    await plugin._test.runDueJobs();
    const state = plugin._test.readState();
    assert.match(state.jobs[0].lastResult, /^ok /);
    const written = cf.records.length;
    assert.ok(written >= 1);
    cf.calls.length = 0;
    await plugin._test.runDueJobs(); // ran just now: not due again
    assert.equal(cf.calls.length, 0);
    await call("POST", "/admin/optimize/jobs/save", { body: { id: job.id, enabled: false } });
    state.jobs[0].lastRunAt = new Date(Date.now() - 7 * 3600 * 1000).toISOString();
    await plugin._test.runDueJobs();
    assert.equal(cf.calls.length, 0);
    const run = await call("POST", "/admin/optimize/jobs/run", { body: { id: job.id } });
    assert.equal(run.statusCode, 200, run.body);
  });
});

test("a failing job records the error instead of throwing", async () => {
  await withPlugin(async ({ call, cf, plugin }) => {
    const account = await addAccount(call);
    await call("POST", "/admin/optimize/jobs/save", { body: { accountId: account.id, domain: "example.com", domainId: "zone1", name: "cf", cdnType: "1", ipType: "v4", recordNum: 1, ttl: 600, intervalHours: 1 } });
    cf.fail = "zone locked";
    await plugin._test.runDueJobs();
    const job = plugin._test.readState().jobs[0];
    assert.match(job.lastResult, /^error .*zone locked/);
    assert.ok(job.lastRunAt);
  });
});

test("deleting an account removes its jobs and writes an audit trail", async () => {
  await withPlugin(async ({ call }) => {
    const account = await addAccount(call);
    await call("POST", "/admin/optimize/jobs/save", { body: { accountId: account.id, domain: "example.com", name: "cf", intervalHours: 6 } });
    const removed = await call("POST", "/admin/accounts/delete", { body: { id: account.id } });
    assert.equal(removed.json.removedJobs, 1);
    const boot = await call("GET", "/admin/bootstrap");
    assert.equal(boot.json.accounts.length, 0);
    assert.equal(boot.json.jobs.length, 0);
    const audit = await call("GET", "/admin/audit");
    assert.deepEqual(audit.json.events.map((e) => e.action).slice(0, 2), ["account.delete", "job.create"]);
    assert.ok(!JSON.stringify(audit.json).includes(SECRET));
  });
});

test("update check reports a newer release and refuses a bad package", async () => {
  await withPlugin(async ({ call }) => {
    global.fetch = async (url) => {
      assert.ok(String(url).startsWith("https://api.github.com/repos/chrimast/komari-plugin-dnshub/"));
      return { ok: true, status: 200, json: async () => ({ tag_name: "v9.0.0", html_url: "https://github.com/chrimast/komari-plugin-dnshub/releases/tag/v9.0.0", published_at: "2026-01-01T00:00:00Z", assets: [] }) };
    };
    const check = await call("GET", "/admin/update/check");
    assert.equal(check.json.updateAvailable, true);
    assert.equal((await call("GET", "/admin/update-package", { query: { version: "0.0.1" } })).statusCode, 400);
    assert.equal((await call("GET", "/admin/update-package", { query: { version: "9.0.0" } })).statusCode, 502);
  });
});

test("a first run reports no storage error", async () => {
  await withPlugin(async ({ call }) => {
    const boot = await call("GET", "/admin/bootstrap");
    assert.equal(boot.json.storageError, "");
  });
});

test("an unreadable state file is kept aside instead of being overwritten", async () => {
  await withPlugin(async ({ call, storage, plugin }) => {
    fs.mkdirSync(path.join(storage, "dnshub"), { recursive: true });
    fs.writeFileSync(path.join(storage, "dnshub", "state.json"), "{not json");
    plugin.unload();
    const boot = await call("GET", "/admin/bootstrap");
    assert.match(boot.json.storageError, /state\.json\.corrupt-/);
    await addAccount(call);
    const files = fs.readdirSync(path.join(storage, "dnshub"));
    assert.ok(files.some((name) => name.startsWith("state.json.corrupt-")), files.join(","));
    assert.equal(fs.readFileSync(path.join(storage, "dnshub", files.find((n) => n.startsWith("state.json.corrupt-"))), "utf8"), "{not json");
  });
});

// ---- online update on the page (same flow as KNS: check -> install button -> download -> Komari upload) ----
const vm = require("node:vm");
const DNS_PAGE = fs.readFileSync(path.join(__dirname, "../pages/admin.html"), "utf8");

function fakeEl() {
  return { hidden: false, disabled: false, textContent: "", className: "", listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } };
}
function updateModule({ confirmAnswer = true, steps = {} } = {}) {
  const block = /\/\/ <plugin-update>([\s\S]*?)\/\/ <\/plugin-update>/.exec(DNS_PAGE);
  assert.ok(block, "page has a <plugin-update> block");
  const els = {};
  const said = [];
  const calls = [];
  const state = { reloaded: 0, confirms: 0 };
  const reply = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body, blob: async () => ({ size: 10, slice: (a, b) => ({ size: b - a }) }) });
  const ctx = {
    $: (id) => (els[id] = els[id] || fakeEl()),
    say: (id, text, kind) => said.push({ id, text, kind }),
    api: async (method, route) => { calls.push({ api: method + " " + route }); if (steps.check instanceof Error) throw steps.check; return steps.check; },
    API: "/api/dnshub/admin",
    FormData: class { constructor() { this.parts = {}; } append(k, v) { this.parts[k] = v; } },
    window: { confirm: () => { state.confirms++; return confirmAnswer; } },
    location: { reload: () => { state.reloaded++; } },
    setTimeout: (fn) => fn(),
    fetch: async (url, options) => {
      calls.push({ url, method: options && options.method, body: options && options.body });
      if (/update-package/.test(url)) return steps.download || reply({}, true);
      if (/upload\/init/.test(url)) return reply({ status: "success", data: { upload_id: "u1", chunk_size: 4 } });
      if (/upload\/chunk/.test(url)) return steps.chunk ? steps.chunk(options) : reply({ status: "success", data: {} });
      if (/upload\/merge/.test(url)) return reply({ status: "success", data: {} });
      if (/upload\/cancel/.test(url)) return reply({ status: "success", data: {} });
      throw new Error("unexpected fetch " + url);
    },
  };
  vm.runInNewContext(block[1] + "\nthis.__exports = { checkUpdate, installUpdate };", ctx);
  return { ...ctx.__exports, els, said, calls, state };
}

test("the update controls live in their own card that is never hidden, apart from the first-run card", () => {
  const start = /<div class="card hero" id="startCard">([\s\S]*?)<\/div>\s*<div id="storageNotice"/.exec(DNS_PAGE);
  assert.ok(start, "startCard block");
  assert.doesNotMatch(start[1], /id="checkUpdate"|id="installUpdate"/);
  const card = /<div class="card"[^>]*id="pluginUpdateCard"[^>]*>([\s\S]*?)<p id="pluginUpdateStatus"/.exec(DNS_PAGE);
  assert.ok(card, "pluginUpdateCard");
  assert.doesNotMatch(card[0].split(">")[0], /hidden/);
  assert.match(card[1], /id="checkUpdate"/);
  assert.match(card[1], /id="installUpdate"[^>]*hidden/);
  // adding an account stays possible once accounts exist: the page no longer hides the card with the add button
  assert.doesNotMatch(DNS_PAGE, /startCard"\)\.hidden/);
  assert.match(DNS_PAGE, /id="goAccounts"/);
});

test("check offers an install button only for a newer release", async () => {
  const newer = updateModule({ steps: { check: { ok: true, currentVersion: "1.0.1", latestVersion: "1.2.0", updateAvailable: true } } });
  await newer.checkUpdate();
  assert.equal(newer.els.installUpdate.hidden, false);
  assert.equal(newer.els.installUpdate.textContent, "安装 v1.2.0");
  assert.match(newer.els.mVersionFoot.textContent, /1\.2\.0/);
  const same = updateModule({ steps: { check: { ok: true, currentVersion: "1.2.0", latestVersion: "1.2.0", updateAvailable: false } } });
  await same.checkUpdate();
  assert.equal(same.els.installUpdate.hidden, true);
  const odd = updateModule({ steps: { check: { ok: true, currentVersion: "1.0.1", latestVersion: "1.2.0-beta", updateAvailable: true } } });
  await odd.checkUpdate();
  assert.equal(odd.els.installUpdate.hidden, true, "only plain x.y.z versions can be installed");
});

test("a silent check at page load never shows an error", async () => {
  const failing = updateModule({ steps: { check: new Error("offline") } });
  assert.equal(await failing.checkUpdate({ silent: true }), null);
  assert.equal(failing.said.filter((s) => s.kind === "error").length, 0);
  const loud = updateModule({ steps: { check: new Error("offline") } });
  await loud.checkUpdate();
  assert.equal(loud.said.filter((s) => s.kind === "error").length, 1);
});

test("install downloads the verified package and hands it to Komari in chunks, then reloads", async () => {
  const m = updateModule({ steps: { check: { ok: true, currentVersion: "1.0.1", latestVersion: "1.2.0", updateAvailable: true } } });
  await m.checkUpdate();
  await m.installUpdate();
  const urls = m.calls.filter((c) => c.url).map((c) => c.url.replace("/api/dnshub/admin", ""));
  assert.deepEqual(urls, ["/update-package?version=1.2.0", "/api/admin/upload/init", "/api/admin/upload/chunk", "/api/admin/upload/chunk", "/api/admin/upload/chunk", "/api/admin/upload/merge"]);
  assert.deepEqual(JSON.parse(m.calls.find((c) => /upload\/init/.test(c.url || "")).body), { purpose: "plugin", size: 10, filename: "dnshub.zip" });
  assert.equal(m.state.confirms, 1);
  assert.equal(m.state.reloaded, 1);
});

test("a failed chunk cancels the upload, never merges and re-enables the buttons", async () => {
  const m = updateModule({ steps: { check: { ok: true, currentVersion: "1.0.1", latestVersion: "1.2.0", updateAvailable: true }, chunk: () => ({ ok: false, status: 500, json: async () => ({ status: "error", message: "磁盘已满" }) }) } });
  await m.checkUpdate();
  await m.installUpdate();
  const urls = m.calls.filter((c) => c.url).map((c) => c.url);
  assert.ok(urls.some((u) => /upload\/cancel/.test(u)));
  assert.ok(!urls.some((u) => /upload\/merge/.test(u)));
  assert.equal(m.state.reloaded, 0);
  assert.equal(m.els.installUpdate.disabled, false);
  assert.equal(m.els.checkUpdate.disabled, false);
  assert.ok(m.said.some((s) => s.kind === "error" && /磁盘已满/.test(s.text)));
});

test("declining the confirmation downloads nothing", async () => {
  const m = updateModule({ confirmAnswer: false, steps: { check: { ok: true, currentVersion: "1.0.1", latestVersion: "1.2.0", updateAvailable: true } } });
  await m.checkUpdate();
  await m.installUpdate();
  assert.equal(m.calls.filter((c) => c.url).length, 0);
});

function earlyThemeScript(page) {
  const at = page.indexOf("function hostTheme()");
  assert.ok(at > 0, "early theme script");
  const open = page.indexOf(">", page.lastIndexOf("<script", at)) + 1;
  return page.slice(open, page.indexOf("</script>", at));
}
function runEarlyTheme(page, { parentClass = "", session = {} } = {}) {
  const root = { dataset: {}, style: {} };
  const parentRoot = { cls: parentClass, getAttribute: () => "", classList: { contains: (name) => parentRoot.cls === name } };
  const observers = [];
  const mediaListeners = [];
  const win = {
    sessionStorage: { getItem: (name) => (name in session ? session[name] : null) },
    localStorage: { getItem: () => null },
    matchMedia: () => ({ matches: false, addEventListener: (_type, fn) => mediaListeners.push(fn) }),
    location: { search: "" },
    parent: { document: { documentElement: parentRoot }, getComputedStyle: () => ({ colorScheme: "" }) },
  };
  win.self = win; win.top = win.parent;
  class FakeObserver { constructor(cb) { this.cb = cb; observers.push(this); } observe(target, spec) { this.target = target; this.spec = spec; } }
  vm.runInNewContext(earlyThemeScript(page), { window: win, document: { documentElement: root }, URLSearchParams, MutationObserver: FakeObserver });
  return { root, parentRoot, observers, mediaListeners };
}

test("the page has no independent theme switch and keeps following Komari while open", () => {
  assert.doesNotMatch(DNS_PAGE, /themeSwitch|themeState|data-theme-choice|theme-state|preview-appearance/);
  assert.doesNotMatch(DNS_PAGE, /class="seg"|\.seg\b/);
  const stale = { "dnshub-preview-appearance": "dark" };
  const run = runEarlyTheme(DNS_PAGE, { parentClass: "light", session: stale });
  assert.equal(run.root.dataset.dnsTheme, "light", "a preview left by an older version is ignored");
  assert.equal(run.observers.length, 1, "watches the Komari root element");
  assert.deepEqual(Array.from(run.observers[0].spec.attributeFilter), ["class", "data-theme", "data-appearance", "style"]);
  assert.equal(run.mediaListeners.length, 1, "reacts to the system colour scheme");
  run.parentRoot.cls = "dark";
  run.observers[0].cb();
  assert.equal(run.root.dataset.dnsTheme, "dark");
  assert.equal(run.root.style.colorScheme, "dark");
});
