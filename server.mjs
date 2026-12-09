import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import {
	cpuPercent,
	DAY,
	parseCpu,
	parseMem,
	parsePhira,
	summarizeHost,
	summarizePhira,
	summarizeTarget,
} from "./lib.mjs";

const env = process.env;
const trim = (s) => (s || "").trim().replace(/\/+$/, "");
const gzipAsync = promisify(gzip);
const MAX_PROBE_BODY_BYTES = 256 * 1024;
const posInt = (raw, fallback, min) => {
	const n = Number(raw);
	return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};

const cfg = {
	host: env.UPTIME_HOST || "127.0.0.1",
	port: posInt(env.UPTIME_PORT || 9321, 9321, 1),
	db: env.UPTIME_DB || fileURLToPath(new URL("./data/uptime.db", import.meta.url)),
	intervalMs: posInt(env.UPTIME_INTERVAL_SEC || 300, 300, 1) * 1000,
	timeoutMs: posInt(env.UPTIME_TIMEOUT_SEC || 10, 10, 1) * 1000,
	keepMs: 31 * DAY,
	cacheMs: 60_000,
	publicUrl: trim(env.UPTIME_PUBLIC_URL) || "https://api.phibot.dev/uptime",
	workerUrl: trim(env.UPTIME_WORKER_URL) || "https://phi-sync.miyuki-yue.dev",
	cf: {
		account: env.CLOUDFLARE_ACCOUNT_ID?.trim(),
		namespace: env.CLOUDFLARE_KV_NAMESPACE_ID?.trim(),
		token: env.CLOUDFLARE_API_TOKEN?.trim(),
	},
	unpack: {
		listen: env.UNPACK_LISTEN?.trim() || "127.0.0.1:8788",
		secret: env.UNPACK_SECRET?.trim(),
	},
	phira: {
		url: trim(env.UPTIME_PHIRA_URL) || "https://papi.phibot.dev",
		token: env.UPTIME_PHIRA_TOKEN?.trim(),
	},
};

async function readTextCapped(res, maxBytes = MAX_PROBE_BODY_BYTES) {
	const declared = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) {
		await res.body?.cancel().catch(() => {});
		return "";
	}
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => {});
			return "";
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

async function probe(url, { headers, accept, readBody = true }) {
	const started = performance.now();
	try {
		const res = await fetch(url, {
			headers,
			redirect: "manual",
			signal: AbortSignal.timeout(cfg.timeoutMs),
		});
		let body = "";
		if (readBody) {
			body = await readTextCapped(res);
		} else {
			await res.body?.cancel().catch(() => {});
		}
		const latency = Math.round(performance.now() - started);
		return accept(res.status, body)
			? { ok: 1, latency, code: null, body }
			: { ok: 0, latency, code: `http_${res.status}` };
	} catch (err) {
		const code = err?.name === "TimeoutError" ? "timeout" : "network";
		return { ok: 0, latency: null, code };
	}
}

const notConfigured = async () => ({ ok: 0, latency: null, code: "not_configured" });

function readJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

async function checkPhira() {
	const headers = { Authorization: `Bearer ${cfg.phira.token}` };
	const result = await probe(`${cfg.phira.url}/v1/status`, {
		headers,
		accept: (status, body) => status === 200 && readJson(body)?.status === "ok",
	});
	if (!result.ok) return result;
	const rooms = await fetch(`${cfg.phira.url}/v1/rooms`, {
		headers,
		redirect: "manual",
		signal: AbortSignal.timeout(cfg.timeoutMs),
	})
		.then(async (res) => {
			if (!res.ok) {
				await res.body?.cancel().catch(() => {});
				return null;
			}
			const text = await readTextCapped(res);
			return text ? readJson(text) : null;
		})
		.catch(() => null);
	return { ...result, phira: parsePhira(readJson(result.body), rooms) };
}

const TARGETS = [
	{
		id: "kv",
		slowMs: 1500,
		run:
			cfg.cf.account && cfg.cf.namespace && cfg.cf.token
				? () =>
						probe(
							`https://api.cloudflare.com/client/v4/accounts/${cfg.cf.account}/storage/kv/namespaces/${cfg.cf.namespace}/values/uptime%3Aprobe`,
							{
								headers: { Authorization: `Bearer ${cfg.cf.token}` },
								accept: (status, body) =>
									status === 200 || (status === 404 && body.includes('"code":10009')),
							},
						)
				: notConfigured,
	},
	{
		id: "workers",
		slowMs: 1500,
		run: cfg.unpack.secret
			? () =>
					probe(`${cfg.workerUrl}/`, {
						headers: { Authorization: `Bearer ${cfg.unpack.secret}` },
						accept: (status) => status === 200,
						readBody: false,
					})
			: notConfigured,
	},
	{
		id: "rust",
		slowMs: 500,
		run: cfg.unpack.secret
			? () =>
					probe(`http://${cfg.unpack.listen}/status`, {
						headers: { "x-phi-proxy-key": cfg.unpack.secret },
						accept: (status) => status === 200,
						readBody: false,
					})
			: notConfigured,
	},
	{
		id: "phira",
		slowMs: 1500,
		run: cfg.phira.token ? checkPhira : notConfigured,
	},
	{
		id: "assets",
		slowMs: 1500,
		missingIsDown: true,
		run: () =>
			probe(`${cfg.publicUrl}/ping`, {
				headers: { "cache-control": "no-cache" },
				accept: (status, body) => status === 200 && body.includes('"ok":true'),
			}),
	},
];

mkdirSync(dirname(cfg.db), { recursive: true });
const db = new DatabaseSync(cfg.db);
db.exec(`
	PRAGMA journal_mode = WAL;
	PRAGMA synchronous = NORMAL;
	CREATE TABLE IF NOT EXISTS checks (
		ts INTEGER NOT NULL,
		target TEXT NOT NULL,
		ok INTEGER NOT NULL,
		latency INTEGER,
		code TEXT
	);
	CREATE INDEX IF NOT EXISTS checks_target_ts ON checks (target, ts);
	CREATE INDEX IF NOT EXISTS checks_ts ON checks (ts);
	CREATE TABLE IF NOT EXISTS host (
		ts INTEGER PRIMARY KEY,
		cpu REAL NOT NULL,
		mem REAL NOT NULL,
		mem_used INTEGER,
		mem_total INTEGER,
		load1 REAL
	);
	CREATE TABLE IF NOT EXISTS phira (
		ts INTEGER PRIMARY KEY,
		players INTEGER,
		rooms INTEGER,
		playing INTEGER,
		cpu REAL,
		cpu_proc REAL,
		ram_proc INTEGER,
		ram_used INTEGER,
		ram_total INTEGER
	);
	CREATE TABLE IF NOT EXISTS meta (
		k TEXT PRIMARY KEY,
		v TEXT NOT NULL
	);
`);

const insertCheck = db.prepare(
	"INSERT INTO checks (ts, target, ok, latency, code) VALUES (?, ?, ?, ?, ?)",
);
const insertHost = db.prepare(
	"INSERT OR REPLACE INTO host (ts, cpu, mem, mem_used, mem_total, load1) VALUES (?, ?, ?, ?, ?, ?)",
);
const insertPhira = db.prepare(
	"INSERT OR REPLACE INTO phira (ts, players, rooms, playing, cpu, cpu_proc, ram_proc, ram_used, ram_total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
);
const selectChecks = db.prepare(
	"SELECT ts, ok, latency, code FROM checks WHERE target = ? AND ts >= ? ORDER BY ts",
);
const selectHost = db.prepare(
	"SELECT ts, cpu, mem, mem_used, mem_total, load1 FROM host WHERE ts >= ? ORDER BY ts",
);
const selectPhira = db.prepare(
	"SELECT ts, players, rooms, playing, cpu, cpu_proc, ram_proc, ram_used, ram_total FROM phira WHERE ts >= ? ORDER BY ts",
);
const selectFirst = db.prepare("SELECT MIN(ts) AS first FROM checks");
const selectTargetFirsts = db.prepare(
	"SELECT target, MIN(ts) AS first FROM checks GROUP BY target",
);
const selectMeta = db.prepare("SELECT v FROM meta WHERE k = ?");
const setMetaOnce = db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)");
const purgeChecks = db.prepare("DELETE FROM checks WHERE ts < ?");
const purgeHost = db.prepare("DELETE FROM host WHERE ts < ?");
const purgePhira = db.prepare("DELETE FROM phira WHERE ts < ?");

function initStartedMeta() {
	const first = selectFirst.get()?.first;
	if (first != null) setMetaOnce.run("started_at", String(first));
	for (const row of selectTargetFirsts.all()) {
		if (row?.target && row.first != null) {
			setMetaOnce.run(`first:${row.target}`, String(row.first));
		}
	}
}
initStartedMeta();

function metaTs(key, fallback) {
	const raw = selectMeta.get(key)?.v;
	const n = raw != null ? Number(raw) : Number.NaN;
	if (Number.isFinite(n)) {
		return fallback != null ? Math.min(n, fallback) : n;
	}
	return fallback;
}

let lastCpu = null;
let lastPurge = 0;
let cached = null;
let summaryPromise = null;
let tickTimer = null;
let activeTick = null;
let shuttingDown = false;

const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

async function sampleHost(ts) {
	const [stat, meminfo] = await Promise.all([
		readFile("/proc/stat", "utf8"),
		readFile("/proc/meminfo", "utf8"),
	]);
	const cpu = parseCpu(stat);
	const prev = lastCpu;
	lastCpu = cpu;
	if (!prev) return;
	const mem = parseMem(meminfo);
	insertHost.run(
		ts,
		cpuPercent(prev, cpu),
		mem.percent,
		mem.usedMb,
		mem.totalMb,
		Math.round(os.loadavg()[0] * 100) / 100,
	);
}

async function tick() {
	if (shuttingDown) return;
	const ts = Date.now();
	const results = await Promise.all(TARGETS.map((t) => t.run()));
	if (shuttingDown) return;
	db.exec("BEGIN");
	try {
		setMetaOnce.run("started_at", String(ts));
		results.forEach((r, i) => {
			const id = TARGETS[i].id;
			insertCheck.run(ts, id, r.ok, r.latency, r.code);
			setMetaOnce.run(`first:${id}`, String(ts));
			if (r.phira) {
				const p = r.phira;
				insertPhira.run(ts, p.players, p.rooms, p.playing, p.cpu, p.cpuProc, p.ramProc, p.ramUsed, p.ramTotal);
			}
		});
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	}
	await sampleHost(ts).catch((err) => console.error("host sample failed:", err.message));
	if (shuttingDown) return;
	if (ts - lastPurge > 3_600_000) {
		purgeChecks.run(ts - cfg.keepMs);
		purgeHost.run(ts - cfg.keepMs);
		purgePhira.run(ts - cfg.keepMs);
		lastPurge = ts;
	}
	await refreshSummary().catch((err) => console.error("summary refresh failed:", err));
}

function runTick() {
	if (shuttingDown) return Promise.resolve();
	activeTick = tick()
		.catch((err) => console.error("tick failed:", err))
		.finally(() => {
			activeTick = null;
			schedule();
		});
	return activeTick;
}

function schedule() {
	if (shuttingDown) return;
	const wait = cfg.intervalMs - (Date.now() % cfg.intervalMs);
	tickTimer = setTimeout(() => {
		tickTimer = null;
		runTick();
	}, wait);
}

async function buildSummary() {
	const now = Date.now();
	const since = now - 31 * DAY;
	const firstTs = metaTs("started_at", selectFirst.get()?.first ?? null);
	const targets = [];
	for (const t of TARGETS) {
		const rows = selectChecks.all(t.id, since);
		targets.push(
			summarizeTarget(t, rows, {
				now,
				firstTs: metaTs(`first:${t.id}`, rows[0]?.ts ?? null),
				intervalMs: cfg.intervalMs,
			}),
		);
		await yieldLoop();
	}
	const hostRows = selectHost.all(since);
	const host = summarizeHost(hostRows, {
		now,
		cores: os.cpus().length,
		uptimeSec: Math.round(os.uptime()),
	});
	await yieldLoop();
	const phiraRows = selectPhira.all(since);
	const phira = summarizePhira(phiraRows, { now, intervalMs: cfg.intervalMs });
	const body = JSON.stringify({
		generatedAt: now,
		intervalSec: cfg.intervalMs / 1000,
		since: firstTs,
		targets,
		host,
		phira,
	});
	const gz = await gzipAsync(body);
	cached = { at: now, body, gz };
	return cached;
}

function refreshSummary() {
	if (!summaryPromise) {
		summaryPromise = buildSummary().finally(() => {
			summaryPromise = null;
		});
	}
	return summaryPromise;
}

async function summary() {
	const now = Date.now();
	const maxAge = Math.max(cfg.cacheMs, cfg.intervalMs + 10_000);
	if (cached && now - cached.at < maxAge) return cached;
	return refreshSummary();
}

function send(res, status, body, cache = "no-store", gz = null) {
	const headers = {
		"content-type": "application/json; charset=utf-8",
		"cache-control": cache,
		"access-control-allow-origin": "*",
		"x-content-type-options": "nosniff",
		vary: "accept-encoding",
	};
	if (gz) headers["content-encoding"] = "gzip";
	res.writeHead(status, headers);
	res.end(gz ?? (typeof body === "string" ? body : JSON.stringify(body)));
}

const server = createServer((req, res) => {
	let path;
	try {
		path = new URL(req.url || "/", "http://local").pathname.replace(/\/+$/, "") || "/";
	} catch {
		return send(res, 400, { error: "bad request" });
	}
	if (req.method !== "GET" && req.method !== "HEAD") {
		return send(res, 405, { error: "method not allowed" });
	}
	if (path === "/uptime/ping" || path === "/ping") return send(res, 200, { ok: true });
	if (path === "/uptime" || path === "/") {
		const wantsGzip = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
		summary()
			.then(({ body, gz }) => {
				send(
					res,
					200,
					body,
					"public, max-age=30, s-maxage=60, stale-while-revalidate=300",
					wantsGzip ? gz : null,
				);
			})
			.catch((err) => {
				console.error("summary failed:", err);
				send(res, 500, { error: "summary failed" });
			});
		return;
	}
	send(res, 404, { error: "not found" });
});

server.listen(cfg.port, cfg.host, () => {
	console.log(`phi-uptime on http://${cfg.host}:${cfg.port} (db ${cfg.db})`);
	runTick();
});

async function shutdown() {
	if (shuttingDown) return;
	shuttingDown = true;
	if (tickTimer) {
		clearTimeout(tickTimer);
		tickTimer = null;
	}
	const closeServer = new Promise((resolve) => server.close(resolve));
	const waitWork = Promise.allSettled([
		closeServer,
		activeTick ?? Promise.resolve(),
		summaryPromise ?? Promise.resolve(),
	]);
	const timeout = new Promise((resolve) => setTimeout(resolve, 5_000));
	await Promise.race([waitWork, timeout]);
	try {
		db.close();
	} catch {}
	process.exit(0);
}

for (const sig of ["SIGTERM", "SIGINT"]) {
	process.on(sig, () => {
		void shutdown();
	});
}
