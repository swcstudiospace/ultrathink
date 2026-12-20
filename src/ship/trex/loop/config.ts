// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * TREX full-loop config (Wave 3 W3a, SPE-47756).
 *
 * Fail-closed discipline, mirroring the boot config resolver on the
 * sibling `wave3/boot-pipeline` branch (`src/ship/boot/config.ts`):
 * exact keys, zero defaults for required values, and every violation
 * throws naming the offending key. The loop never guesses: a repo with
 * no configured runtime check resolves to NOT_RUNNABLE, never to an
 * invented command.
 *
 * Mode posture (decision recorded in FORENSIC-W3 §4.3 and the Wave 3
 * delivery record): TREX ships ADVISORY. `mode: "gate"` exists as a
 * config capability only; the shipped fixture config and the driver
 * default are "advisory", and the vacuity caveat in `loop.ts` travels
 * with every artefact either way.
 */
export type TrexLoopMode = "advisory" | "gate";

export interface TrexSandboxConfig {
	/** Hard wall-clock budget per sandboxed command, ms. */
	timeoutMs: number;
	/** Hard memory budget per sandboxed command, MiB (enforced where the host exposes RSS; always recorded). */
	maxMemoryMb: number;
	/** Hard cap on captured bytes per stream (stdout and stderr each) per command; excess is discarded and the run is killed. */
	maxOutputBytes: number;
	/** The ONLY environment variable names a sandboxed command may see. Everything else is stripped. */
	envAllowlist: readonly string[];
	/** The ONLY executables (argv[0] basenames) a sandboxed command may run. */
	commandAllowlist: readonly string[];
}

export interface TrexRepoCheck {
	/** The runtime-check command for this repo, argv form. argv[0] must be on the sandbox command allowlist. */
	command: readonly string[];
	/** Artifacts that must exist after a clean run; a missing one is an error, not a pass. */
	requiredArtifacts: readonly string[];
}

export interface TrexLoopConfig {
	configVersion: string;
	mode: TrexLoopMode;
	/** Fixer rounds the loop may consume. Shares the driver's review-round budget: see loop.ts header. */
	maxFixerRounds: number;
	sandbox: TrexSandboxConfig;
	repos: Readonly<Record<string, TrexRepoCheck>>;
}

export class TrexLoopConfigError extends Error {
	readonly key: string;
	constructor(key: string, detail: string) {
		super(`trex loop config invalid at ${key}: ${detail}`);
		this.name = "TrexLoopConfigError";
		this.key = key;
	}
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function exactKeys(obj: Record<string, unknown>, expected: readonly string[], at: string): void {
	for (const k of Object.keys(obj)) {
		if (!expected.includes(k)) throw new TrexLoopConfigError(`${at}.${k}`, "unknown key");
	}
	for (const k of expected) {
		if (!(k in obj))
			throw new TrexLoopConfigError(`${at}.${k}`, "missing required key (zero defaults)");
	}
}

function stringList(v: unknown, at: string, allowEmpty: boolean): readonly string[] {
	if (!Array.isArray(v) || v.some((entry) => typeof entry !== "string" || entry.length === 0)) {
		throw new TrexLoopConfigError(at, "must be an array of non-empty strings");
	}
	if (!allowEmpty && v.length === 0) throw new TrexLoopConfigError(at, "must not be empty");
	return [...(v as string[])];
}

/**
 * Inline-code interpreter flags that turn an allowlisted interpreter
 * into arbitrary-code execution (`bun -e …`, `python3 -c …`). The
 * command allowlist alone is NOT a sandbox boundary - PR test code
 * runs anyway - but these flags are refused outright so the configured
 * runtime check cannot smuggle a one-off program past review.
 */
export function dangerousInterpreterFlag(
	binary: string,
	args: readonly string[],
): string | undefined {
	const rawName = (binary.split("/").pop() ?? binary).replace(/\.exe$/i, "").toLowerCase();
	// F-48: versioned/alternate interpreter names (pypy3, ruby3.3, perl5,
	// php8, lua5.4, ...) normalize to their base interpreter.
	const strippedName = rawName.replace(/[-_]?[0-9]+(\.[0-9]+)*$/, "");
	const name =
		/^(pypy|python|micropython|cpython|ipython)/.test(rawName) ||
		/^(pypy|python|micropython|cpython|ipython)/.test(strippedName)
			? "python"
			: /^jruby/.test(strippedName)
				? "ruby"
				: strippedName;
	// F-48/F-46: deno global flags may precede the subcommand. A valueless
	// boolean flag (`--allow-read`) must not swallow `eval` as its "value":
	// scan every operand before `--`, skipping only an `eval` that is the
	// value of a known value-taking global flag without `=`.
	if (name === "deno") {
		// F-49: ONLY flags that REQUIRE a separate-operand value belong here.
		// Optional-value flags (`--lock[=FILE]`, `--allow-import[=path]`,
		// the `--allow-*` family) take their value only via `=`, so a bare
		// `--allow-import eval …` treats `eval` as the subcommand and must
		// be flagged, not exempted as the flag's "value".
		const valueFlags = new Set([
			"--log-level",
			"--config",
			"-c",
			"--cert",
			"--v8-flags",
			"--seed",
			"--location",
			"--import-map",
		]);
		// F-50: only operands before the first script operand are in
		// subcommand/flag position. `deno run script.ts eval` and
		// `deno run script.ts -e` are script operands, not flags;
		// `deno run -e code` (before the script) is inline code. Known
		// required-value flags consume their next token; unknown flags
		// fail closed (an `eval` after them is still flagged).
		// F-49: a short cluster is inline code only when `e` is the flag
		// itself: exact `-e`, an attached `-e<code>`, or a cluster ending
		// in `e` made only of known boolean shorts (h/V/A/q). Arbitrary
		// clusters merely containing the letter e are not flagged, and
		// `--eval=<code>` normalises to `--eval` (never echo the code).
		const isEvalShort = (arg: string): boolean =>
			arg === "-e" ||
			(arg.startsWith("-e") && arg.length > 2) ||
			/^-[hVAql]+e$/.test(arg) ||
			// F-47: only a cluster of known boolean shorts ending in `e`
			// followed by a digit is inline code (-le2); an arbitrary
			// single-dash cluster (-level2) is not.
			/^-[hVAql]+e\d/.test(arg);
		let seenSubcommand = false;
		let unknownFlagMayTakeValue = false;
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i] as string;
			if (arg === "--") break;
			if (!seenSubcommand) {
				if (valueFlags.has(arg)) {
					i += 1;
					continue;
				}
				if (arg.startsWith("-")) {
					if (arg === "--eval" || arg.startsWith("--eval=")) return "--eval";
					if (!arg.startsWith("--") && isEvalShort(arg)) return "-e";
					continue;
				}
				if (arg === "eval") return "eval";
				seenSubcommand = true;
				continue;
			}
			// Subcommand seen: scan flags until the script operand. An
			// unknown flag may take a separate-operand value (F-49), so
			// the operand after it is skipped as its presumed value
			// rather than taken as the script terminator -- otherwise
			// `deno run --unknown script -e …` hid the inline flag.
			if (arg.startsWith("-")) {
				if (valueFlags.has(arg)) {
					unknownFlagMayTakeValue = false;
					i += 1;
					continue;
				}
				if (arg === "--eval" || arg.startsWith("--eval=")) return "--eval";
				if (!arg.startsWith("--") && isEvalShort(arg)) return "-e";
				// F-47: --allow-* flags are boolean (value only via `=`), so
				// they never consume the script operand as a presumed value.
				unknownFlagMayTakeValue = !arg.includes("=") && !arg.startsWith("--allow-");
				continue;
			}
			if (unknownFlagMayTakeValue) {
				unknownFlagMayTakeValue = false;
				continue;
			}
			break;
		}
		return undefined;
	}
	const isShell = ["bash", "sh", "zsh", "fish", "dash", "ksh", "ash", "csh", "tcsh"].includes(name);
	const isPowerShell = name === "pwsh" || name === "powershell";
	// F-46: shells/PowerShell inline-code flags refused like other
	// interpreters (bash -c, pwsh -Command/-EncodedCommand, ...).
	if (isPowerShell) {
		for (const arg of args) {
			if (arg === "--") break;
			const low = arg.toLowerCase();
			if (/^-(command|c|encodedcommand|ec|enc|e)(=|$)/.test(low) || low.startsWith("--command"))
				return arg.split("=")[0] as string;
			if (!arg.startsWith("-")) break;
		}
		return undefined;
	}
	const flags: readonly string[] =
		name === "bun" || name === "node" || name === "deno"
			? // F-45: bun supports -p/--print like node (print-and-exit inline/or expression evaluation).
				["-e", "--eval", ...(name === "node" || name === "bun" ? ["-p", "--print"] : [])]
			: name === "python"
				? ["-c"]
				: isShell
					? ["-c", ...(name === "fish" ? ["--command"] : [])]
					: name === "perl"
						? ["-e", "-E", "--eval"]
						: name === "ruby" || name === "lua" || name === "luajit" || name === "rscript"
							? ["-e", "--eval"]
							: name === "php"
								? ["-r"]
								: [];
	// F-53: subcommand/script-aware scan (as for deno above): interpreter
	// flags only precede the script operand; flags after it are argv.
	// Known value-taking flags consume their next operand as a value.
	const valueFlags: ReadonlySet<string> =
		name === "python"
			? new Set(["-W", "-X"])
			: name === "node" || name === "bun"
				? new Set([
						"-r",
						"--require",
						"--import",
						"--input-type",
						"--loader",
						"--experimental-loader",
						"--conditions",
						"-C",
					])
				: name === "ruby"
					? new Set(["-I", "-r"])
					: name === "perl"
						? new Set(["-I", "-M", "-m"])
						: name === "php"
							? new Set(["-d", "-c"])
							: new Set<string>();
	const bunSubcommands = new Set(["run", "test", "x", "dlx", "build", "install", "add"]);
	let prevWasValueFlag = false;
	// F-58: an unknown flag may take a separate-operand value (`--cwd /tmp`,
	// `--max-old-space-size 4096`, `--check-hash-based-pycs always`). Consume
	// the next bare operand as its presumed value instead of mistaking it
	// for the script operand and stopping the scan before a later inline
	// flag (`-e`/`-c`) -- fail-closed in the safe direction.
	let unknownFlagMayTakeValue = false;
	for (const arg of args) {
		if (arg === "--") break;
		if (prevWasValueFlag) {
			prevWasValueFlag = false;
			continue;
		}
		if (unknownFlagMayTakeValue && !arg.startsWith("-")) {
			unknownFlagMayTakeValue = false;
			continue;
		}
		unknownFlagMayTakeValue = false;
		if (flags.includes(arg)) return arg;
		if (
			arg.startsWith("--eval=") ||
			arg.startsWith("--print=") ||
			flags.some((flag) => arg.startsWith(`${flag}=`))
		)
			return arg.split("=")[0];
		if (name !== "python" && arg.startsWith("-eval")) return "-e";
		if (flags.some((flag) => flag.length === 2 && arg.startsWith(flag) && arg.length > 2))
			return flags.find((flag) => arg.startsWith(flag));
		// F-49: a cluster is inline code only when every preceding short
		// is a known boolean short for this interpreter (python -Ic);
		// a value-taking short consumes the rest (ruby/perl -Icode) and
		// an unknown short stops the cluster (node/bun -level: `l` is
		// not a boolean short, so the later `e` is not -e).
		const booleanShorts: ReadonlySet<string> = isShell
			? new Set("abefhilmrstuvx".split(""))
			: name === "python"
				? new Set("bBEsIqSuvxiOd".split(""))
				: name === "perl"
					? new Set("wWaAcCdDEfiklmnPpPSstTxXU".split(""))
					: name === "ruby"
						? new Set("acdnpsuvwxyl".split(""))
						: new Set<string>();
		// Round-2 F-45: an attached payload after a boolean short makes the
		// token non-letters-only (python `-icprint(1)`), so do not gate the
		// scan on an all-letters regex: walk shorts until a dangerous one,
		// a value-taking one, or an unknown one ends the cluster.
		if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
			const prev: string[] = [];
			for (const ch of arg.slice(1)) {
				if (flags.includes(`-${ch}`) && prev.every((p) => booleanShorts.has(p))) return `-${ch}`;
				if (valueFlags.has(`-${ch}`)) break;
				if (!booleanShorts.has(ch)) break;
				prev.push(ch);
			}
		}
		if (arg.startsWith("-") && arg !== "-") {
			prevWasValueFlag = valueFlags.has(arg);
			// F-58: unknown flags without `=` may consume the next operand.
			unknownFlagMayTakeValue = !valueFlags.has(arg) && !arg.includes("=");
			continue;
		}
		// First bare operand is the script (stop) unless a bun subcommand.
		if (name === "bun" && bunSubcommands.has(arg)) continue;
		break;
	}
	return undefined;
}

/** F-45/F-46: credential-shaped env names must never be copied into the sandbox from a checkout-supplied config. */
export function isCredentialEnvName(name: string): boolean {
	const n = name.trim();
	if (!n) return true;
	return (
		/(^|[_-])(token|tokens|secret|secrets|password|passwd|credentials?|oauth|auth[_-]?token|access[_-]?key|private[_-]?key|api[_-]?key|session[_-]?key|client[_-]?secret)([_-]|$)/i.test(
			n,
		) ||
		/(token|secret|passwd|password|credential|oauth)/i.test(n) ||
		// F-45: fail-closed segment/substring coverage for novel credential
		// names a denylist of exact suffixes missed (SERVICE_ACCOUNT_KEY_FILE
		// has KEY as a mid-name segment, DB_CONN/APP_CONN_STR carry CONN,
		// DBPASS/PGPASS/PASSWD_FILE carry PASS without a delimiter).
		/(^|[_-])key([_-]|$)/i.test(n) ||
		/(connstr|connection[_-]?str|conn[_-]?str)/i.test(n) ||
		/(^|[_-])conn([_-]|$)/i.test(n) ||
		/(^|[_-])(dsn|bearer|cookie|session|auth|private)([_-]|$)/i.test(n) ||
		/pass/i.test(n) ||
		(/_key$/i.test(n) && !/^(MONKEY|TURKEY|KEYSTONE)$/i.test(n)) ||
		// F-50: URL-shaped/connection credential names and auth headers
		// carry secrets without any token/secret/password substring.
		/^(AUTHORIZATION|AUTHORISATION|DSN|DATABASE_URL|DATABASE_URI|DB_URL|DB_URI|CONNECTION_STRING|CONNECTION_URL|CONNECTION_URI|REDIS_URL|REDIS_URI|MONGO_URL|MONGO_URI|MONGODB_URL|MONGODB_URI|MYSQL_URL|POSTGRES_URL|POSTGRESQL_URL|AMQP_URL|JDBC_URL)$/i.test(
			n,
		) ||
		/(database|datasource|db|redis|postgres(?:ql)?|mysql|mongo(?:db)?|amqp|ldap|jdbc)[_-]?(url|uri|dsn)$/i.test(
			n,
		) ||
		// F-45: generic *_URL/*_URI (any prefix, multi-char separators such
		// as DB__URL) can embed user:password@ credentials; header-shaped
		// names (OTEL_EXPORTER_OTLP_HEADERS) carry api-key headers.
		/(^|[_-]+)(url|uri)([_-]+|$)/i.test(n) ||
		/(^|[_-])headers?([_-]|$)/i.test(n) ||
		/(^|[_-])otel([_-]|$)/i.test(n) ||
		/(^|[_-])connection[_-]?string([_-]|$)/i.test(n) ||
		/(^|[_-])(authorization|authorisation|bearer|cookie|passphrase|pwd|pass)([_-]|$)/i.test(n) ||
		/basic[_-]?auth/i.test(n) ||
		// F-51: unambiguous credential names with no token/secret/pass
		// segment (JWT/API_JWT, MNEMONIC, SEED_PHRASE, TOTP, OTP).
		/jwt/i.test(n) ||
		/mnemonic/i.test(n) ||
		/totp/i.test(n) ||
		/(^|[_-])otp([_-]|$)/i.test(n) ||
		/(^|[_-])seed([_-]|$)/i.test(n) ||
		/seed[_-]?phrase/i.test(n) ||
		// F-45: proxy values carry user:pass@ credentials; concatenated
		// *_URL/*_URI names (CACHEURL, WEBHOOKURL) embed credentials with
		// no delimiter segment; *_HOSTS/*_ENDPOINT values embed user:pass@
		// or api keys. All fail closed by name; buildSandboxEnv also
		// value-checks whatever passes.
		/proxy/i.test(n) ||
		/(url|uri)$/i.test(n) ||
		/(^|[_-])hosts?([_-]|$)/i.test(n) ||
		/hosts$/i.test(n) ||
		/endpoint/i.test(n) ||
		// F-45 (round 5): delimiter-free concatenations -- DB_CREDS/CREDS,
		// SESSIONID, COOKIES, MYAPIKEY carry credentials with no segment,
		// substring token/secret/pass, url/uri/host/endpoint or proxy match.
		/cred/i.test(n) ||
		/session/i.test(n) ||
		/cookie/i.test(n) ||
		/apikey/i.test(n) ||
		/(^|[_-])auth([_-]|$)/i.test(n) ||
		// F-48: login-shaped names carry bare/base64 credentials regardless of value shape.
		/login/i.test(n) ||
		/(^|[_-])b64([_-]|$)/i.test(n) ||
		/base64/i.test(n) ||
		/(^|[_-])username([_-]|$)/i.test(n) ||
		n === "AUTH" ||
		// F-74: refresh-token-shaped names (bare REFRESH, REFRESH_TOKEN variants) carry long-lived credentials without any listed substring above.
		/refresh/i.test(n) ||
		/(^|[_-])signing([_-]|$)/i.test(n)
	);
}
/** F-45: a required artifact must never be a CI-workflow, VCS, credential, or harness path -- writable binds there would persist PR writes into the collected patch. */
export function isForbiddenRequiredArtifact(path: string): boolean {
	const norm = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
	if (!norm || norm.startsWith("/") || norm.split("/").includes("..")) return true;
	const segs = norm.split("/").filter((s) => s.length > 0 && s !== ".");
	const base = (segs[segs.length - 1] ?? "").toLowerCase();
	if (segs.some((s) => s === ".git" || s === ".github" || s === "node_modules")) return true;
	if (/^(?:\.env(?:\.|$)|.*\.envrc?$)/i.test(base) || /\.(pem|key|p12|pfx|keystore)$/i.test(base))
		return true;
	if (
		[
			"package.json",
			"bunfig.toml",
			"pyproject.toml",
			"cargo.toml",
			"uv.toml",
			"uv.lock",
			"deno.lock",
			"poetry.lock",
			"pipfile.lock",
			"cargo.lock",
			"gemfile.lock",
			"package-lock.json",
			"yarn.lock",
			"pnpm-lock.yaml",
			"go.mod",
			"deno.json",
			"deno.jsonc",
			"pixi.lock",
			"npm-shrinkwrap.json",
			"conda-lock.yml",
			"conda-lock.yaml",
			"conda-lock.lock",
		].includes(base)
	)
		return true;
	// F-51: generic lockfile rule -- any *lock*/*shrinkwrap* basename directs
	// the next install at resolved package sources/hashes, so it must never
	// be a writable required artifact (pixi.lock, npm-shrinkwrap.json,
	// conda-lock.yml, and every future lockfile shape alike).
	if (
		/\.lock$/i.test(base) ||
		/(?:^|[-_.])lock(?:file)?(?:\.|$)/i.test(base) ||
		/shrinkwrap/i.test(base)
	)
		return true;
	// F-46 (round 5): executable build wiring isForbiddenFixerFile forbids
	// for fixers must never be a writable required artifact either.
	if (
		[
			"build.sbt",
			"pom.xml",
			"build.gradle",
			"build.gradle.kts",
			".gitmodules",
			"pnpm-workspace.yaml",
			"pnpm-workspace.yml",
		].includes(base)
	)
		return true;
	if (/^pnpmfile(?:[._-].*)?$/i.test(base)) return true;
	if (segs.some((s) => s.toLowerCase() === ".cargo")) return true;
	if (segs.some((s) => s.toLowerCase() === "patches") && /\.patch$/i.test(base)) return true;
	if (/\.patch$/i.test(base) && segs.some((s) => /patch/i.test(s))) return true;
	if (
		segs.some((s) =>
			/^(?:test|tests|__tests__|fixture|fixtures|__fixtures__|snapshots?|__snapshots__|__mocks__|mocks?|e2e|cypress|playwright|spec|specs)$/i.test(
				s,
			),
		)
	)
		return true;
	if (/\.(test|spec)\.[^/]+$/.test(base) || base.endsWith(".snap")) return true;
	if (
		/^(?:jest|vitest|playwright|cypress)(\.config)?\./.test(base) ||
		/^tsconfig(\..+)?\.json$/.test(base)
	)
		return true;
	if (
		/^(?:procfile|earthfile|jenkinsfile)(?:[._-].*)?$/i.test(base) ||
		/^\.gitlab-ci\.ya?ml$/.test(base) ||
		/^(?:taskfile|rakefile|gnumakefile|makefile)(?:[._-].*)?$/i.test(base)
	)
		return true;
	return false;
}

function positiveNumber(v: unknown, at: string, max: number): number {
	if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > max) {
		throw new TrexLoopConfigError(at, `must be a finite number > 0 and <= ${max}`);
	}
	return v;
}

/** Validates unknown JSON into a TrexLoopConfig or throws TrexLoopConfigError naming the key. */
export function resolveTrexLoopConfig(raw: unknown): TrexLoopConfig {
	if (!isRecord(raw))
		throw new TrexLoopConfigError("(root)", "trex loop config must be a JSON object");
	// Legacy `envGapPatterns` is accepted for compatibility but ignored:
	// PR-controlled output text must never suppress scoring. Validate its
	// shape when present, then drop it before the exact-key check.
	const rootKeys: Record<string, unknown> = { ...raw };
	if ("envGapPatterns" in rootKeys) {
		stringList(rootKeys.envGapPatterns, "envGapPatterns", true);
		delete rootKeys.envGapPatterns;
	}
	exactKeys(rootKeys, ["configVersion", "mode", "maxFixerRounds", "sandbox", "repos"], "(root)");
	if (typeof raw.configVersion !== "string" || raw.configVersion.trim() === "") {
		throw new TrexLoopConfigError("configVersion", "must be a non-empty string");
	}
	if (raw.mode !== "advisory" && raw.mode !== "gate") {
		throw new TrexLoopConfigError("mode", 'must be "advisory" or "gate"');
	}
	if (
		typeof raw.maxFixerRounds !== "number" ||
		!Number.isInteger(raw.maxFixerRounds) ||
		raw.maxFixerRounds < 0
	) {
		throw new TrexLoopConfigError("maxFixerRounds", "must be a non-negative integer");
	}
	if (!isRecord(raw.sandbox)) throw new TrexLoopConfigError("sandbox", "must be an object");
	exactKeys(
		raw.sandbox,
		["timeoutMs", "maxMemoryMb", "maxOutputBytes", "envAllowlist", "commandAllowlist"],
		"sandbox",
	);
	const sandbox: TrexSandboxConfig = {
		timeoutMs: positiveNumber(raw.sandbox.timeoutMs, "sandbox.timeoutMs", 2_147_483_647),
		maxMemoryMb: positiveNumber(raw.sandbox.maxMemoryMb, "sandbox.maxMemoryMb", 65_536),
		maxOutputBytes: positiveNumber(
			raw.sandbox.maxOutputBytes,
			"sandbox.maxOutputBytes",
			16 * 1024 * 1024,
		),
		envAllowlist: stringList(raw.sandbox.envAllowlist, "sandbox.envAllowlist", false).filter(
			(n) => {
				if (isCredentialEnvName(n))
					throw new TrexLoopConfigError(
						"sandbox.envAllowlist",
						`credential-shaped env name "${n}" is refused (fail-closed)`,
					);
				return true;
			},
		),
		commandAllowlist: stringList(raw.sandbox.commandAllowlist, "sandbox.commandAllowlist", false),
	};
	// An empty (or PATH-less) env breaks bun/node startup spuriously;
	// require non-empty PATH instead of failing every run as ENV_GAP.
	if (!sandbox.envAllowlist.includes("PATH")) {
		throw new TrexLoopConfigError(
			"sandbox.envAllowlist",
			'must be non-empty and include "PATH" (required for interpreter startup)',
		);
	}

	if (!isRecord(raw.repos)) throw new TrexLoopConfigError("repos", "must be an object");
	const repos: Record<string, TrexRepoCheck> = {};
	for (const [repo, entry] of Object.entries(raw.repos)) {
		const at = `repos.${repo}`;
		if (!isRecord(entry)) throw new TrexLoopConfigError(at, "must be an object");
		exactKeys(entry, ["command", "requiredArtifacts"], at);
		const command = stringList(entry.command, `${at}.command`, false);
		const rawBinary = command[0] as string;
		if (rawBinary.includes("/") || rawBinary.includes("\\")) {
			throw new TrexLoopConfigError(
				`${at}.command`,
				`executable "${rawBinary}" must be a bare allowlisted name, not a path (fail-closed)`,
			);
		}
		const binary = rawBinary;
		if (!sandbox.commandAllowlist.includes(binary)) {
			throw new TrexLoopConfigError(
				`${at}.command`,
				`executable "${binary}" is not on sandbox.commandAllowlist (fail-closed)`,
			);
		}
		const dangerous = dangerousInterpreterFlag(binary, command.slice(1));
		if (dangerous) {
			throw new TrexLoopConfigError(
				`${at}.command`,
				`inline-code interpreter flag "${dangerous}" is refused (fail-closed)`,
			);
		}
		const requiredArtifacts = stringList(entry.requiredArtifacts, `${at}.requiredArtifacts`, true);
		for (const artifact of requiredArtifacts) {
			if (isForbiddenRequiredArtifact(artifact))
				throw new TrexLoopConfigError(
					`${at}.requiredArtifacts`,
					`required artifact "${artifact}" is a forbidden (.github/.git/harness/credential) path (fail-closed)`,
				);
		}
		repos[repo] = { command, requiredArtifacts };
	}

	return {
		configVersion: raw.configVersion,
		mode: raw.mode,
		maxFixerRounds: raw.maxFixerRounds,
		sandbox,
		repos,
	};
}

/**
 * Per-repo runtime-check selection. Unknown repo ⇒ NOT_RUNNABLE
 * resolution; this function never invents a command.
 */
export type RuntimeCheckResolution =
	| { state: "ok"; check: TrexRepoCheck }
	| { state: "not-runnable"; reason: string };

export function resolveRuntimeCheck(config: TrexLoopConfig, repo: string): RuntimeCheckResolution {
	const check = Object.prototype.hasOwnProperty.call(config.repos, repo)
		? config.repos[repo]
		: undefined;
	if (!check) {
		return {
			state: "not-runnable",
			reason: `no runtime check configured for repo "${repo}" (fail-closed: never a guessed command)`,
		};
	}
	return { state: "ok", check };
}
