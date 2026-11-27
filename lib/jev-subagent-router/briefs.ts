import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";

export interface LocalBriefExcerpt {
	ref: string;
	excerpt: string;
}

const LOCAL_REF_PATTERN = /local:\/\/([A-Za-z0-9._/-]+)/g;
const TEXT_EXTENSIONS: Record<string, true> = {
	"": true,
	".md": true,
	".txt": true,
	".json": true,
	".yaml": true,
	".yml": true,
	".toml": true,
	".log": true,
};
const MAX_BRIEFS = 3;
const MAX_BYTES_PER_BRIEF = 4096;
const MAX_CHARS_PER_BRIEF = 3200;
const MAX_TOTAL_CHARS = 6400;

interface SessionManagerLike {
	getSessionId?: () => string;
	getSessionFile?: () => string | undefined;
	getSessionDir?: () => string | undefined;
}

/** Resolve the session's `local://` artifact directory from SessionManager metadata. */
export function resolveSessionLocalDir(sessionManager: SessionManagerLike | undefined): string | undefined {
	if (!sessionManager) return undefined;
	const sessionFile = typeof sessionManager.getSessionFile === "function" ? sessionManager.getSessionFile() : undefined;
	if (typeof sessionFile === "string" && sessionFile.trim()) {
		const candidate = join(sessionFile.replace(/\.jsonl$/i, ""), "local");
		if (existsSync(candidate)) return candidate;
	}

	const sessionDir = typeof sessionManager.getSessionDir === "function" ? sessionManager.getSessionDir() : undefined;
	const sessionId = typeof sessionManager.getSessionId === "function" ? sessionManager.getSessionId() : undefined;
	if (typeof sessionDir === "string" && sessionDir.trim() && typeof sessionId === "string" && sessionId.trim()) {
		try {
			const suffix = `_${sessionId}`;
			const match = readdirSync(sessionDir).find((entry) => entry.endsWith(suffix) && !entry.endsWith(".jsonl"));
			if (match) {
				const candidate = join(sessionDir, match, "local");
				if (existsSync(candidate)) return candidate;
			}
		} catch {}
	}
	return undefined;
}

/** Extract unique `local://` references from task text and shared context. */
export function extractLocalRefs(texts: ReadonlyArray<string | undefined>): string[] {
	const seen = new Set<string>();
	const refs: string[] = [];
	for (const text of texts) {
		if (!text) continue;
		LOCAL_REF_PATTERN.lastIndex = 0;
		for (const match of text.matchAll(LOCAL_REF_PATTERN)) {
			const rel = match[1]?.replace(/[),.:;'"`]+$/, "");
			if (!rel || seen.has(rel)) continue;
			seen.add(rel);
			refs.push(rel);
			if (refs.length >= MAX_BRIEFS) return refs;
		}
	}
	return refs;
}

function readHeadText(filePath: string, maxBytes: number): string | undefined {
	let fd: number | undefined;
	try {
		const stat = statSync(filePath);
		if (!stat.isFile() || stat.size === 0) return undefined;
		const length = Math.min(stat.size, maxBytes);
		const buf = Buffer.allocUnsafe(length);
		fd = openSync(filePath, "r");
		const bytesRead = readSync(fd, buf, 0, length, 0);
		if (bytesRead <= 0) return undefined;
		return buf.subarray(0, bytesRead).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

/** Read bounded UTF-8 excerpts for `local://` files referenced by a delegated task brief. */
export function expandLocalBriefs(
	texts: ReadonlyArray<string | undefined>,
	localDir: string | undefined,
): LocalBriefExcerpt[] {
	if (!localDir) return [];
	let root: string;
	try {
		root = realpathSync(resolve(localDir));
	} catch {
		return [];
	}
	const refs = extractLocalRefs(texts);
	if (refs.length === 0) return [];
	const excerpts: LocalBriefExcerpt[] = [];
	let totalChars = 0;
	for (const rel of refs) {
		const ext = extname(rel).toLowerCase();
		if (!TEXT_EXTENSIONS[ext]) continue;
		let target: string;
		try {
			// Resolve symlinks so a link inside the directory cannot point at a file outside it.
			target = realpathSync(resolve(root, rel));
		} catch {
			continue;
		}
		if (target !== root && !target.startsWith(`${root}${sep}`)) continue;

		const raw = readHeadText(target, MAX_BYTES_PER_BRIEF)?.trim();
		if (!raw) continue;
		const remaining = MAX_TOTAL_CHARS - totalChars;
		if (remaining <= 100) break;
		const budget = Math.min(MAX_CHARS_PER_BRIEF, remaining);
		const excerpt = raw.length <= budget ? raw : `${raw.slice(0, budget)}\n...[truncated]`;
		excerpts.push({ ref: `local://${rel}`, excerpt });
		totalChars += excerpt.length;
	}
	return excerpts;
}
