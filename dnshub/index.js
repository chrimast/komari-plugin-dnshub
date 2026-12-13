"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const server = require("server");
const core = require("./core");
const { URL: URLConstructor } = require("./url");

const PLUGIN_VERSION = require("../komari-plugin.json").version;
const REPO = "chrimast/komari-plugin-dnshub";
const ASSET = "dnshub.zip";
const API = "/api/dnshub";
const MAX_BODY_BYTES = 256 * 1024;
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
const MAX_ACCOUNTS = 50;
const MAX_JOBS = 50;
const MAX_AUDIT = 200;
const PROVIDER_TIMEOUT_MS = 20000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECORD_TYPE_RE = /^[A-Za-z0-9_]{1,16}$/;
const DOMAIN_RE = /^[^\s\u0000-\u001f\u007f\/\\?#@]{1,253}$/;

let stateCache = null;
let storageError = "";
let jobsBusy = false;

function fail(code, message, status) {
  const error = new Error(message);
  error.code = code;
  error.status = status || 400;
  throw error;
}

function safeText(value, max) { return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max || 160); }
function nowIso() { return new Date().toISOString(); }

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(JSON.stringify(value));
}

function readBody(req) {
  const type = String((req.headers || {})["content-type"] || "").toLowerCase();
  const body = String(req.body || "");
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) fail("body_too_large", "请求正文超过允许大小。", 413);
  if (!type.includes("application/json")) fail("unsupported_media_type", "请求必须使用 application/json。", 415);
  let value;
  try { value = JSON.parse(body); } catch (_) { fail("invalid_json", "JSON 格式无效。", 400); }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid_json", "请求正文必须是 JSON 对象。", 400);
  return value;
}

function principalOf(req) { return (req.context || {}).principal || {}; }

function isAdmin(req) {
  const principal = principalOf(req);
  const roles = Array.isArray(principal.roles) ? principal.roles : [];
  return roles.includes("admin") || principal.role === "admin";
}

function requireAdmin(req, res) {
  if (isAdmin(req)) return true;
  json(res, req.context && req.context.principal ? 403 : 401, { error: true, code: "admin_required", message: "需要 Komari 管理员权限。" });
  return false;
}

// Write requests need a same-origin browser request or a bearer token (never a bare cross-site form post).
function checkOrigin(req) {
  const headers = req.headers || {};
  const origin = String(headers.origin || "");
  if (!origin) {
    if (String(headers.authorization || "").startsWith("Bearer ")) return;
    fail("csrf_origin", "管理写入请求必须带同源 Origin 或 Bearer 身份。", 403);
  }
  let parsed;
  try { parsed = new URLConstructor(origin); } catch (_) { fail("csrf_origin", "请求来源无效。", 403); }
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.origin === "null") fail("csrf_origin", "请求来源无效。", 403);
  const originHost = String(parsed.host || "").toLowerCase();
  const requestHost = String(headers.host || "").toLowerCase();
  if (parsed.protocol === "https:" && requestHost && originHost === requestHost) return;
  if (parsed.protocol === "https:" && String(headers["sec-fetch-site"] || "").toLowerCase() === "same-origin") return;
  fail("csrf_origin", "跨站管理请求已拒绝。", 403);
}

// ---- storage ------------------------------------------------------------
// One 0600 JSON file under the plugin storage dir. Credentials stay on the server: they are written here and
// sent to the DNS vendor, but never returned to the browser.

function stateDir() { return path.join(__storageDir__, "dnshub"); }
function stateFile() { return path.join(stateDir(), "state.json"); }

function emptyState() { return { schemaVersion: 1, accounts: [], jobs: [], audit: [] }; }

function normalizeState(value) {
  const state = emptyState();
  if (value && typeof value === "object") {
    if (Array.isArray(value.accounts)) state.accounts = value.accounts.filter((a) => a && typeof a.id === "string" && a.credentials && typeof a.credentials === "object");
    if (Array.isArray(value.jobs)) state.jobs = value.jobs.filter((j) => j && typeof j.id === "string");
    if (Array.isArray(value.audit)) state.audit = value.audit.slice(-MAX_AUDIT);
  }
  return state;
}

function readState() {
  if (stateCache) return stateCache;
  let parsed = null;
  // Komari's fs errors carry no ENOENT code, so test for the file instead of matching the error.
  if (fs.existsSync(stateFile())) {
    try { parsed = JSON.parse(fs.readFileSync(stateFile(), "utf8")); }
    catch (error) {
      storageError = "无法读取状态文件，已保留为 state.json.corrupt-*：" + safeText(error && error.message || error, 120);
      try { fs.renameSync(stateFile(), stateFile() + ".corrupt-" + Date.now()); } catch (_) {}
    }
  }
  stateCache = normalizeState(parsed);
  return stateCache;
}

function writeState(state) {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const file = stateFile();
  const temporary = file + "." + crypto.randomBytes(6).toString("hex") + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    try { fs.chmodSync(temporary, 0o600); } catch (_) {}
    fs.renameSync(temporary, file);
    try { fs.chmodSync(file, 0o600); } catch (_) {}
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch (_) {}
    throw error;
  }
  stateCache = state;
}

function storageSelfTest() {
  const probe = path.join(stateDir(), ".selftest-" + crypto.randomBytes(4).toString("hex"));
  try {
    fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(probe, "ok", { mode: 0o600 });
    const same = fs.readFileSync(probe, "utf8") === "ok";
    fs.unlinkSync(probe);
    return same ? "" : "状态目录读写校验失败。";
  } catch (error) {
    try { fs.unlinkSync(probe); } catch (_) {}
    return "无法写入插件存储目录，请检查 Komari 插件存储目录的权限。";
  }
}

function audit(state, req, action, detail) {
  const principal = principalOf(req || {});
  state.audit.push({ at: nowIso(), user: safeText(principal.username || principal.name || "system", 60), action, detail: safeText(detail, 240) });
  if (state.audit.length > MAX_AUDIT) state.audit.splice(0, state.audit.length - MAX_AUDIT);
}

// ---- accounts / providers -----------------------------------------------

function providerIds() { return Object.keys(core.PROVIDER_META); }

function providerList() {
  return providerIds().map((id) => ({
    id,
    name: core.PROVIDER_META[id].name,
    fields: core.PROVIDER_META[id].fields.map((field) => ({ id: field.id, label: field.label, type: field.type || "text", placeholder: field.placeholder || "" })),
    optimize: core.providerSupportsOptimize(id),
  }));
}

function publicAccount(account) {
  const meta = core.PROVIDER_META[account.provider];
  const fields = meta ? meta.fields.map((field) => field.id) : [];
  // Which credential fields are filled in, never their values.
  const configured = fields.filter((id) => typeof account.credentials[id] === "string" && account.credentials[id] !== "");
  return { id: account.id, name: account.name, provider: account.provider, createdAt: account.createdAt, configured };
}

function publicJob(job) {
  return {
    id: job.id, accountId: job.accountId, domain: job.domain, domainId: job.domainId || "", name: job.name,
    cdnType: job.cdnType, ipType: job.ipType, recordNum: job.recordNum, ttl: job.ttl, intervalHours: job.intervalHours,
    enabled: job.enabled !== false, lastRunAt: job.lastRunAt || "", lastResult: job.lastResult || "", createdAt: job.createdAt,
  };
}

function findAccount(state, id) {
  const account = state.accounts.find((item) => item.id === id);
  if (!account) fail("account_not_found", "账号不存在。", 404);
  return account;
}

function requireId(value, label) {
  const id = String(value || "");
  if (!UUID_RE.test(id)) fail("invalid_id", (label || "编号") + "无效。", 400);
  return id;
}

function cleanString(value, label, max, required) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) { if (required) fail("missing_field", "请填写" + label + "。", 422); return ""; }
  if (text.length > max || /[\u0000-\u001f\u007f]/.test(text)) fail("invalid_field", label + "格式无效。", 422);
  return text;
}

function cleanDomain(value, required) {
  const text = cleanString(value, "域名", 253, required);
  if (text && !DOMAIN_RE.test(text)) fail("invalid_field", "域名格式无效。", 422);
  return text;
}

function cleanDomainId(value) { return cleanString(typeof value === "number" ? String(value) : value, "域名 ID", 128, false); }

function intInRange(value, label, min, max, fallback) {
  if (value === undefined || value === null || value === "") {
    if (fallback !== undefined) return fallback;
    fail("missing_field", "请填写" + label + "。", 422);
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) fail("invalid_field", label + "必须是 " + min + " 到 " + max + " 之间的整数。", 422);
  return number;
}

function saveAccountRoute(req, res) {
  const body = readBody(req);
  const state = readState();
  const provider = cleanString(body.provider, "厂商", 32, true);
  if (!providerIds().includes(provider)) fail("unsupported_provider", "不支持的厂商。", 422);
  const name = cleanString(body.name, "账号名称", 60, true);
  const incoming = body.credentials && typeof body.credentials === "object" && !Array.isArray(body.credentials) ? body.credentials : {};
  const fieldIds = core.PROVIDER_META[provider].fields.map((field) => field.id);
  const credentials = {};
  let existing = null;
  if (body.id) {
    existing = findAccount(state, requireId(body.id, "账号"));
    if (existing.provider === provider) Object.assign(credentials, existing.credentials);
  } else if (state.accounts.length >= MAX_ACCOUNTS) {
    fail("too_many_accounts", "账号数量已达上限（" + MAX_ACCOUNTS + "）。", 409);
  }
  for (const id of fieldIds) {
    const value = incoming[id];
    if (typeof value !== "string" || !value.trim()) continue; // blank keeps the stored value
    if (value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) fail("invalid_field", "凭证格式无效。", 422);
    credentials[id] = value.trim();
  }
  // Cloudflare's e-mail is only needed for a Global Key; every other field is required.
  const required = fieldIds.filter((id) => !(provider === "cloudflare" && (id === "email" || id === "auth")));
  const missing = required.filter((id) => !credentials[id]);
  if (missing.length) fail("missing_credentials", "请填写凭证：" + missing.join("、") + "。", 422);
  let account = existing;
  if (account) { account.name = name; account.provider = provider; account.credentials = credentials; }
  else { account = { id: crypto.randomUUID(), name, provider, credentials, createdAt: nowIso() }; state.accounts.push(account); }
  audit(state, req, existing ? "account.update" : "account.create", name + " (" + provider + ")");
  writeState(state);
  json(res, existing ? 200 : 201, { ok: true, account: publicAccount(account) });
}

function deleteAccountRoute(req, res) {
  const body = readBody(req);
  const state = readState();
  const account = findAccount(state, requireId(body.id, "账号"));
  const before = state.jobs.length;
  state.accounts = state.accounts.filter((item) => item.id !== account.id);
  state.jobs = state.jobs.filter((job) => job.accountId !== account.id);
  audit(state, req, "account.delete", account.name + "，同时删除 " + (before - state.jobs.length) + " 个优选任务");
  writeState(state);
  json(res, 200, { ok: true, removedJobs: before - state.jobs.length });
}

// ---- DNS vendor calls ---------------------------------------------------

async function timedFetch(url, init) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS) : null;
  try { return await fetch(url, Object.assign({}, init || {}, controller ? { signal: controller.signal } : {})); }
  finally { if (timer) clearTimeout(timer); }
}

function redact(message, account) {
  let text = safeText(message, 300);
  for (const value of Object.values(account && account.credentials || {})) {
    if (typeof value === "string" && value.length >= 4) text = text.split(value).join("***");
  }
  return text;
}

async function withProvider(accountId, scope, work) {
  const state = readState();
  const account = findAccount(state, requireId(accountId, "账号"));
  const provider = core.createProvider({
    provider: account.provider,
    credentials: account.credentials,
    domain: scope && scope.domain || undefined,
    domainId: scope && scope.domainId || undefined,
    fetchImpl: timedFetch,
  });
  try { return await work(provider, account); }
  catch (error) {
    if (error && error.status) throw error;
    fail("provider_error", redact(error && error.message || error, account) || "DNS 厂商返回错误。", 502);
  }
}

function pageOf(query) { return intInRange(query.page, "页码", 1, 10000, 1); }

async function listDomainsRoute(req, res) {
  const query = req.query || {};
  const data = await withProvider(query.account, {}, (provider) => provider.getDomainList(cleanString(query.q, "搜索词", 100, false) || null, pageOf(query), 50));
  json(res, 200, { ok: true, data });
}

async function addDomainRoute(req, res) {
  const body = readBody(req);
  const domain = cleanDomain(body.Domain, true);
  const data = await withProvider(body.account, {}, async (provider, account) => {
    if (!provider.addDomain) fail("unsupported", "当前厂商不支持添加域名。", 400);
    const added = await provider.addDomain(domain);
    const state = readState(); audit(state, req, "domain.add", account.name + " · " + domain); writeState(state);
    return added;
  });
  json(res, 201, { ok: true, data });
}

async function listLinesRoute(req, res) {
  const query = req.query || {};
  const data = await withProvider(query.account, { domain: cleanDomain(query.domain, false), domainId: cleanDomainId(query.domainId) },
    (provider) => provider.getRecordLine ? provider.getRecordLine() : [{ id: "0", name: "默认" }]);
  json(res, 200, { ok: true, data });
}

async function listRecordsRoute(req, res) {
  const query = req.query || {};
  const scope = { domain: cleanDomain(query.domain, true), domainId: cleanDomainId(query.domainId) };
  const data = await withProvider(query.account, scope, (provider) => provider.getDomainRecords({
    page: pageOf(query),
    pageSize: intInRange(query.pageSize, "每页数量", 1, 100, 50),
    keyword: cleanString(query.q, "搜索词", 100, false) || null,
    subDomain: cleanString(query.name, "主机记录", 255, false) || null,
    type: query.type ? cleanString(query.type, "记录类型", 16, false) : null,
  }));
  json(res, 200, { ok: true, data });
}

function recordFields(body) {
  const type = cleanString(body.Type, "记录类型", 16, true).toUpperCase();
  if (!RECORD_TYPE_RE.test(type)) fail("invalid_field", "记录类型无效。", 422);
  return {
    name: cleanString(body.Name, "主机记录", 255, true),
    type,
    value: cleanString(body.Value, "记录值", 4096, true),
    line: cleanString(body.Line === undefined || body.Line === null ? "0" : String(body.Line), "线路", 128, false) || "0",
    ttl: intInRange(body.TTL, "TTL", 1, 2147483647, 600),
    mx: body.MX === undefined || body.MX === null || body.MX === "" ? null : intInRange(body.MX, "MX 优先级", 0, 65535),
    remark: body.Remark ? cleanString(body.Remark, "备注", 255, false) : null,
  };
}

async function saveRecordRoute(req, res) {
  const body = readBody(req);
  const scope = { domain: cleanDomain(body.domain, true), domainId: cleanDomainId(body.domainId) };
  const record = recordFields(body);
  const recordId = body.RecordId === undefined || body.RecordId === null || body.RecordId === "" ? "" : cleanString(String(body.RecordId), "记录 ID", 128, true);
  const data = await withProvider(body.account, scope, async (provider, account) => {
    let id = recordId;
    if (recordId) await provider.updateDomainRecord(recordId, record.name, record.type, record.value, record.line, record.ttl, record.mx, record.remark);
    else id = await provider.addDomainRecord(record.name, record.type, record.value, record.line, record.ttl, record.mx, record.remark);
    const state = readState();
    audit(state, req, recordId ? "record.update" : "record.create", account.name + " · " + scope.domain + " · " + record.type + " " + record.name + " → " + record.value);
    writeState(state);
    return { RecordId: id };
  });
  json(res, recordId ? 200 : 201, { ok: true, data });
}

async function recordStatusRoute(req, res) {
  const body = readBody(req);
  const scope = { domain: cleanDomain(body.domain, true), domainId: cleanDomainId(body.domainId) };
  const recordId = cleanString(String(body.RecordId || ""), "记录 ID", 128, true);
  const status = String(body.Status);
  if (status !== "0" && status !== "1") fail("invalid_field", "状态只能是 0 或 1。", 422);
  await withProvider(body.account, scope, async (provider, account) => {
    if (!provider.setDomainRecordStatus) fail("unsupported", "当前厂商不支持暂停或启用记录。", 400);
    await provider.setDomainRecordStatus(recordId, status);
    const state = readState(); audit(state, req, "record.status", account.name + " · " + scope.domain + " · " + recordId + " → " + (status === "1" ? "启用" : "暂停")); writeState(state);
  });
  json(res, 200, { ok: true });
}

async function deleteRecordRoute(req, res) {
  const body = readBody(req);
  const scope = { domain: cleanDomain(body.domain, true), domainId: cleanDomainId(body.domainId) };
  const recordId = cleanString(String(body.RecordId || ""), "记录 ID", 128, true);
  await withProvider(body.account, scope, async (provider, account) => {
    await provider.deleteDomainRecord(recordId);
    const state = readState(); audit(state, req, "record.delete", account.name + " · " + scope.domain + " · " + recordId); writeState(state);
  });
  json(res, 200, { ok: true });
}

// ---- preferred IP -------------------------------------------------------

function cdnTypeOf(value) {
  const text = value === undefined || value === null || value === "" ? "1" : String(value);
  if (!Object.prototype.hasOwnProperty.call(core.CDN_PATH, text)) fail("invalid_field", "优选来源无效。", 422);
  return text;
}

function ipTypeOf(value) { return value === "v6" ? "v6" : "v4"; }

function readJobInput(body, existing) {
  const base = existing || {};
  const pick = (key) => (body[key] === undefined ? base[key] : body[key]);
  return {
    accountId: requireId(body.accountId || base.accountId, "账号"),
    domain: cleanDomain(body.domain || base.domain, true),
    domainId: body.domainId === undefined ? (base.domainId || "") : cleanDomainId(body.domainId),
    name: cleanString(body.name || base.name, "主机记录", 255, true),
    cdnType: cdnTypeOf(pick("cdnType")),
    ipType: ipTypeOf(pick("ipType")),
    recordNum: intInRange(pick("recordNum"), "记录数量", 1, 5, 1),
    ttl: intInRange(pick("ttl"), "TTL", 1, 2147483647, 600),
    intervalHours: intInRange(pick("intervalHours"), "执行间隔", 1, 168, 6),
    enabled: body.enabled === undefined ? base.enabled !== false : body.enabled === true || body.enabled === 1 || body.enabled === "1",
  };
}

async function previewRoute(req, res) {
  const query = req.query || {};
  try {
    const data = await core.fetchPreferredIps(timedFetch, cdnTypeOf(query.cdnType), ipTypeOf(query.ipType));
    json(res, 200, { ok: true, data });
  } catch (error) {
    if (error && error.status) throw error;
    fail("preview_failed", safeText(error && error.message || error, 200) || "获取优选 IP 失败。", 502);
  }
}

function applyInput(input) {
  return { accountId: input.accountId, domain: input.domain, domainId: input.domainId, name: input.name, cdnType: input.cdnType, ipType: input.ipType, recordNum: input.recordNum, ttl: input.ttl };
}

async function runApply(input) {
  const state = readState();
  const account = findAccount(state, input.accountId);
  const store = { getAccount: async (id) => (id === account.id ? { id: account.id, provider: account.provider, credentials: account.credentials } : null) };
  try { return await core.applyPreferredIps(store, timedFetch, applyInput(input)); }
  catch (error) { fail("optimize_failed", redact(error && error.message || error, account) || "优选 IP 写入失败。", 502); }
}

async function applyRoute(req, res) {
  const body = readBody(req);
  const input = readJobInput(body, null);
  const data = await runApply(input);
  const state = readState();
  audit(state, req, "optimize.apply", input.name + "." + input.domain + " 新增 " + data.added + " 更新 " + data.changed + " 删除 " + data.deleted);
  writeState(state);
  json(res, 200, { ok: true, data });
}

function saveJobRoute(req, res) {
  const body = readBody(req);
  const state = readState();
  let job;
  if (body.id) {
    job = state.jobs.find((item) => item.id === requireId(body.id, "任务"));
    if (!job) fail("job_not_found", "任务不存在。", 404);
    const input = readJobInput(body, job);
    findAccount(state, input.accountId);
    Object.assign(job, input);
  } else {
    if (state.jobs.length >= MAX_JOBS) fail("too_many_jobs", "任务数量已达上限（" + MAX_JOBS + "）。", 409);
    const input = readJobInput(body, null);
    findAccount(state, input.accountId);
    job = Object.assign({ id: crypto.randomUUID(), lastRunAt: "", lastResult: "", createdAt: nowIso() }, input);
    state.jobs.push(job);
  }
  audit(state, req, body.id ? "job.update" : "job.create", job.name + "." + job.domain);
  writeState(state);
  json(res, body.id ? 200 : 201, { ok: true, job: publicJob(job) });
}

function deleteJobRoute(req, res) {
  const body = readBody(req);
  const state = readState();
  const job = state.jobs.find((item) => item.id === requireId(body.id, "任务"));
  if (!job) fail("job_not_found", "任务不存在。", 404);
  state.jobs = state.jobs.filter((item) => item.id !== job.id);
  audit(state, req, "job.delete", job.name + "." + job.domain);
  writeState(state);
  json(res, 200, { ok: true });
}

function jobIsDue(job, now) {
  if (job.enabled === false) return false;
  if (!job.lastRunAt) return true;
  const last = Date.parse(job.lastRunAt);
  if (!Number.isFinite(last)) return true;
  return now - last >= job.intervalHours * 3600 * 1000;
}

async function executeJob(job, req) {
  const state = readState();
  let result;
  try {
    const data = await runApply(job);
    result = "ok added=" + data.added + " changed=" + data.changed + " deleted=" + data.deleted;
  } catch (error) {
    result = "error " + safeText(error && error.message || error, 200);
  }
  job.lastRunAt = nowIso();
  job.lastResult = result;
  audit(state, req || null, req ? "job.run" : "job.auto", job.name + "." + job.domain + " · " + result);
  writeState(state);
  return result;
}

async function runJobRoute(req, res) {
  const body = readBody(req);
  const state = readState();
  const job = state.jobs.find((item) => item.id === requireId(body.id, "任务"));
  if (!job) fail("job_not_found", "任务不存在。", 404);
  const result = await executeJob(job, req);
  const succeeded = result.startsWith("ok");
  json(res, succeeded ? 200 : 502, succeeded ? { ok: true, job: publicJob(job) } : { error: true, code: "optimize_failed", message: result.replace(/^error /, ""), job: publicJob(job) });
}

async function runDueJobs() {
  if (jobsBusy) return;
  jobsBusy = true;
  try {
    const now = Date.now();
    for (const job of readState().jobs.slice()) {
      if (jobIsDue(job, now)) await executeJob(job, null);
    }
  } finally { jobsBusy = false; }
}

// ---- overview / audit ---------------------------------------------------

function bootstrapRoute(_req, res) {
  const state = readState();
  json(res, 200, {
    ok: true, version: PLUGIN_VERSION, storageError, providers: providerList(),
    cdnTypes: Object.keys(core.CDN_PATH),
    accounts: state.accounts.map(publicAccount), jobs: state.jobs.map(publicJob),
  });
}

function auditRoute(req, res) {
  const limit = intInRange((req.query || {}).limit, "数量", 1, MAX_AUDIT, 100);
  json(res, 200, { ok: true, events: readState().audit.slice(-limit).reverse() });
}

// ---- plugin update (same flow as the sibling Komari plugins) --------------

function parseSemver(value) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(String(value || "").trim());
  if (!match) throw new Error("invalid_semver");
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) return 1;
    if (a[index] < b[index]) return -1;
  }
  return 0;
}

function githubOptions(controller) {
  return { headers: { accept: "application/vnd.github+json", "user-agent": "komari-plugin-dnshub/" + PLUGIN_VERSION }, signal: controller && controller.signal };
}

async function checkUpdate(_req, res) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
  let release;
  try {
    const response = await fetch("https://api.github.com/repos/" + REPO + "/releases/latest", githubOptions(controller));
    if (response && response.status === 404) {
      return json(res, 200, { ok: true, currentVersion: PLUGIN_VERSION, latestVersion: "", updateAvailable: false, noRelease: true, sourceUrl: "https://github.com/" + REPO, checkedAt: nowIso() });
    }
    if (!response || !response.ok) fail("update_check_failed", "无法检查更新：GitHub 返回 HTTP " + (response && response.status || "未知") + "。", 502);
    release = await response.json();
  } catch (error) {
    if (error && error.status) throw error;
    fail("update_check_failed", "无法检查更新：" + safeText(error && error.message || error, 160), 502);
  } finally { if (timer) clearTimeout(timer); }
  const latest = String(release && (release.tag_name || release.name) || "").replace(/^v/i, "");
  let updateAvailable;
  try { updateAvailable = compareSemver(latest, PLUGIN_VERSION) > 0; }
  catch (_) { fail("update_check_failed", "无法检查更新：GitHub 返回的版本号无法按 SemVer 比较。", 502); }
  json(res, 200, {
    ok: true, currentVersion: PLUGIN_VERSION, latestVersion: latest, updateAvailable,
    sourceUrl: "https://github.com/" + REPO, latestUrl: safeText(release.html_url || "https://github.com/" + REPO + "/releases", 300),
    publishedAt: safeText(release.published_at || "", 40), checkedAt: nowIso(),
  });
}

async function downloadUpdate(req, res) {
  const version = String((req.query || {}).version || "");
  try {
    if (!/^\d+\.\d+\.\d+$/.test(version) || compareSemver(version, PLUGIN_VERSION) <= 0) throw new Error("invalid_version");
  } catch (_) { fail("invalid_update_version", "只能安装比当前版本新的正式版本。", 400); }
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 30000) : null;
  const options = githubOptions(controller);
  try {
    const latest = await fetch("https://api.github.com/repos/" + REPO + "/releases/latest", options);
    if (!latest || !latest.ok) fail("update_download_failed", "无法获取 GitHub 最新发布信息。", 502);
    const release = await latest.json();
    if (String(release.tag_name || "") !== "v" + version || release.draft || release.prerelease) fail("update_version_changed", "最新发布版本已变化，请重新检查更新。", 409);
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const archive = assets.find((item) => item && item.name === ASSET && item.state === "uploaded");
    const checksumAsset = assets.find((item) => item && item.name === ASSET + ".sha256" && item.state === "uploaded");
    if (!archive || !Number.isSafeInteger(archive.size) || archive.size < 4 || archive.size > MAX_PACKAGE_BYTES || !checksumAsset || !Number.isSafeInteger(checksumAsset.size) || checksumAsset.size < 1 || checksumAsset.size > 512) fail("update_package_invalid", "最新发布缺少有效的插件更新包或校验文件。", 502);
    const base = "https://github.com/" + REPO + "/releases/download/v" + version + "/";
    const checksumResponse = await fetch(base + ASSET + ".sha256", options);
    if (!checksumResponse || !checksumResponse.ok) fail("update_download_failed", "无法下载更新校验文件。", 502);
    const checksumText = await checksumResponse.text();
    const checksum = checksumText.length <= 512 && /^([a-f0-9]{64})\s+\*?dnshub\.zip\s*$/i.exec(checksumText);
    if (!checksum) fail("update_checksum_invalid", "更新校验文件格式无效。", 502);
    const packageResponse = await fetch(base + ASSET, options);
    if (!packageResponse || !packageResponse.ok) fail("update_download_failed", "无法下载插件更新包。", 502);
    const declaredSize = Number(packageResponse.headers && packageResponse.headers.get && packageResponse.headers.get("content-length") || 0);
    if (declaredSize > MAX_PACKAGE_BYTES) fail("update_package_too_large", "插件更新包超过允许大小。", 502);
    const data = Buffer.from(await packageResponse.arrayBuffer());
    if (data.length !== archive.size || data[0] !== 0x50 || data[1] !== 0x4b) fail("update_package_invalid", "插件更新包格式或大小无效。", 502);
    const digest = crypto.createHash("sha256").update(data).digest("hex");
    if (digest !== checksum[1].toLowerCase()) fail("update_checksum_mismatch", "插件更新包校验失败，已停止安装。", 502);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.write(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    res.end();
  } catch (error) {
    if (error && error.status) throw error;
    fail("update_download_failed", "下载插件更新失败，请检查 GitHub 网络连接后重试。", 502);
  } finally { if (timer) clearTimeout(timer); }
}

// ---- wiring -------------------------------------------------------------

function registerAdmin(method, suffix, handler, write) {
  server.route(method, API + suffix, async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      if (write) checkOrigin(req);
      await handler(req, res);
    } catch (error) {
      json(res, error.status || 400, { error: true, code: error.code || "request_failed", message: safeText(error.message || error, 300) });
    }
  });
}

function load() {
  stateCache = null;
  storageError = storageSelfTest();
  if (storageError) console.error("[DNSHub] storage self-test failed:", storageError);
  registerAdmin("GET", "/admin/bootstrap", bootstrapRoute, false);
  registerAdmin("POST", "/admin/accounts/save", saveAccountRoute, true);
  registerAdmin("POST", "/admin/accounts/delete", deleteAccountRoute, true);
  registerAdmin("GET", "/admin/domains", listDomainsRoute, false);
  registerAdmin("POST", "/admin/domains/add", addDomainRoute, true);
  registerAdmin("GET", "/admin/lines", listLinesRoute, false);
  registerAdmin("GET", "/admin/records", listRecordsRoute, false);
  registerAdmin("POST", "/admin/records/save", saveRecordRoute, true);
  registerAdmin("POST", "/admin/records/status", recordStatusRoute, true);
  registerAdmin("POST", "/admin/records/delete", deleteRecordRoute, true);
  registerAdmin("GET", "/admin/optimize/preview", previewRoute, false);
  registerAdmin("POST", "/admin/optimize/apply", applyRoute, true);
  registerAdmin("POST", "/admin/optimize/jobs/save", saveJobRoute, true);
  registerAdmin("POST", "/admin/optimize/jobs/delete", deleteJobRoute, true);
  registerAdmin("POST", "/admin/optimize/jobs/run", runJobRoute, true);
  registerAdmin("GET", "/admin/audit", auditRoute, false);
  registerAdmin("GET", "/admin/update/check", checkUpdate, false);
  registerAdmin("GET", "/admin/update-package", downloadUpdate, false);
  server.cron("@every 5m", () => { runDueJobs().catch((error) => console.error("[DNSHub] scheduled job failed:", safeText(error && error.message || error, 160))); });
}

function unload() { stateCache = null; jobsBusy = false; }

module.exports = { load, unload, _test: { runDueJobs, readState } };
