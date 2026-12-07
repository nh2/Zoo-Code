import * as fs from "fs/promises"
import * as path from "path"

import { snapshotHistory } from "../core/task-persistence/historySnapshot"
import { getErrorCode } from "./errorCode"

/**
 * Writes a JSON array file that mostly grows at its end (task messages) by
 * rewriting it only from the first changed entry on, instead of replacing the
 * whole file on every save.
 *
 * The in-place write is protected by a journal next to the file:
 * 1. `<file>.journal` (header line, then the new tail bytes) is committed with
 *    temp file + fsync + rename.
 * 2. The tail is written into the file at the cut offset, the file is
 *    truncated after it and fsynced.
 * 3. The journal is removed.
 * A journal left by a crash is applied again before the next read or write
 * (applying it twice gives the same file). It is dropped when the file was
 * replaced since (another inode), e.g. by a writer that does not know journals.
 *
 * All functions here expect the caller to hold the file's advisory lock
 * (`acquireFileLock`), as `safeWriteJson` does.
 */

interface FileVersion {
	ino: bigint
	size: bigint
	mtimeNs: bigint
}

interface WrittenArray {
	version: FileVersion
	/**
	 * Copies of the entries as last written; the file content is exactly their JSON.
	 * Never handed out: callers keep mutating the arrays they save and the merge results they get.
	 */
	entries: unknown[]
	/** Byte offset of each entry's JSON in the file. */
	offsets: number[]
	size: number
}

interface JournalHeader {
	ino: string
	cut: number
	length: number
}

/** Holds the entries of the last few files; each keeps the strings of a whole task history alive. */
const MAX_REMEMBERED_FILES = 4
const remembered = new Map<string, WrittenArray>()

export function journalPathFor(absoluteFilePath: string): string {
	return `${absoluteFilePath}.journal`
}

export async function statVersion(absoluteFilePath: string): Promise<FileVersion | undefined> {
	try {
		const stat = await fs.stat(absoluteFilePath, { bigint: true })
		return { ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs }
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") {
			return undefined
		}
		throw error
	}
}

export function sameVersion(a: FileVersion | undefined, b: FileVersion | undefined): boolean {
	return a !== undefined && b !== undefined && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs
}

function remember(absoluteFilePath: string, written: WrittenArray): void {
	remembered.delete(absoluteFilePath)
	remembered.set(absoluteFilePath, written)
	for (const key of remembered.keys()) {
		if (remembered.size <= MAX_REMEMBERED_FILES) {
			break
		}
		remembered.delete(key)
	}
}

export function forgetWrittenArray(absoluteFilePath: string): void {
	remembered.delete(absoluteFilePath)
}

/** A copy of the entries in the file, if it is still exactly what this process last wrote. */
export async function getWrittenEntries(absoluteFilePath: string): Promise<unknown[] | undefined> {
	const written = remembered.get(absoluteFilePath)
	if (!written) {
		return undefined
	}
	if (sameVersion(written.version, await statVersion(absoluteFilePath))) {
		return snapshotHistory(written.entries)
	}
	remembered.delete(absoluteFilePath)
	return undefined
}

/** Structural equality of JSON data; may report a difference where JSON output would be equal, never the reverse. */
export function jsonEqual(a: unknown, b: unknown): boolean {
	if (a === b) {
		return true
	}
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
		return false
	}
	if (Array.isArray(a)) {
		return Array.isArray(b) && a.length === b.length && a.every((item, index) => jsonEqual(item, b[index]))
	}
	if (Array.isArray(b)) {
		return false
	}
	const aRecord = a as Record<string, unknown>
	const bRecord = b as Record<string, unknown>
	const keys = Object.keys(aRecord)
	return (
		keys.length === Object.keys(bRecord).length &&
		keys.every((key) => Object.hasOwn(bRecord, key) && jsonEqual(aRecord[key], bRecord[key]))
	)
}

function serializeEntry(entry: unknown): string {
	// JSON.stringify writes `undefined` array entries as `null`.
	return JSON.stringify(entry) ?? "null"
}

/** Write batches; keeps memory at about one batch plus one entry's JSON. */
const WRITE_BATCH_BYTES = 1024 * 1024

/** Writes `[e0,e1,...]` to `targetPath` in batches and records where each entry starts. */
export async function writeArrayWithOffsets(
	targetPath: string,
	entries: unknown[],
): Promise<{ offsets: number[]; size: number }> {
	const handle = await fs.open(targetPath, "w")
	const offsets: number[] = []
	let size = 0
	let batch: string[] = []
	let batchBytes = 0
	const append = async (chunk: string) => {
		const bytes = Buffer.byteLength(chunk, "utf8")
		size += bytes
		batch.push(chunk)
		batchBytes += bytes
		if (batchBytes >= WRITE_BATCH_BYTES) {
			await handle.write(batch.join(""))
			batch = []
			batchBytes = 0
		}
	}
	try {
		await append("[")
		for (let index = 0; index < entries.length; index++) {
			if (index > 0) {
				await append(",")
			}
			offsets.push(size)
			await append(serializeEntry(entries[index]))
		}
		await append("]")
		await handle.write(batch.join(""))
	} finally {
		await handle.close()
	}
	return { offsets, size }
}

/** Records a full write that just replaced the file (e.g. by temp file + rename). */
export async function rememberFullWrite(
	absoluteFilePath: string,
	entries: unknown[],
	layout: { offsets: number[]; size: number },
): Promise<void> {
	const version = await statVersion(absoluteFilePath)
	if (version && version.size === BigInt(layout.size)) {
		remember(absoluteFilePath, { version, entries: snapshotHistory(entries), ...layout })
	} else {
		remembered.delete(absoluteFilePath)
	}
}

async function syncAndClose(handle: fs.FileHandle): Promise<void> {
	try {
		await handle.sync()
	} catch (error) {
		// Best effort, as in safeWriteJson: process-crash safety comes from the journal protocol.
		console.error("[journaledJsonArray] fsync failed:", error)
	} finally {
		await handle.close()
	}
}

async function writeAt(absoluteFilePath: string, cut: number, tail: Buffer): Promise<void> {
	const handle = await fs.open(absoluteFilePath, "r+")
	try {
		await handle.write(tail, 0, tail.length, cut)
		await handle.truncate(cut + tail.length)
	} catch (error) {
		await handle.close()
		throw error
	}
	await syncAndClose(handle)
}

async function commitJournal(absoluteFilePath: string, header: JournalHeader, tail: Buffer): Promise<void> {
	// The `.new_*.tmp` name makes safeWriteJson's recovery pass delete it if a crash leaves it behind.
	const tempPath = path.join(
		path.dirname(absoluteFilePath),
		`.${path.basename(absoluteFilePath)}.new_${Date.now()}_${Math.random().toString(36).substring(2)}.tmp`,
	)
	const handle = await fs.open(tempPath, "w")
	try {
		await handle.write(`${JSON.stringify(header)}\n`)
		await handle.write(tail)
	} catch (error) {
		await handle.close()
		await fs.rm(tempPath, { force: true })
		throw error
	}
	await syncAndClose(handle)
	await fs.rename(tempPath, journalPathFor(absoluteFilePath))
}

function parseJournal(content: Buffer): { header: JournalHeader; tail: Buffer } | undefined {
	const newline = content.indexOf(0x0a)
	if (newline < 0) {
		return undefined
	}
	try {
		const header = JSON.parse(content.subarray(0, newline).toString("utf8")) as Partial<JournalHeader>
		const tail = content.subarray(newline + 1)
		if (typeof header.ino !== "string" || typeof header.cut !== "number" || header.length !== tail.length) {
			return undefined
		}
		return { header: { ino: header.ino, cut: header.cut, length: header.length }, tail }
	} catch {
		return undefined
	}
}

/** Completes the in-place write a crash interrupted; drops a journal that no longer belongs to the file. */
export async function applyPendingJournal(absoluteFilePath: string): Promise<"none" | "applied" | "dropped"> {
	const journalPath = journalPathFor(absoluteFilePath)
	let content: Buffer
	try {
		content = await fs.readFile(journalPath)
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") {
			return "none"
		}
		throw error
	}
	remembered.delete(absoluteFilePath)
	const journal = parseJournal(content)
	const version = await statVersion(absoluteFilePath)
	const applies =
		journal !== undefined &&
		version !== undefined &&
		version.ino.toString() === journal.header.ino &&
		journal.header.cut <= version.size
	if (applies) {
		await writeAt(absoluteFilePath, journal.header.cut, journal.tail)
	}
	await fs.rm(journalPath, { force: true })
	return applies ? "applied" : "dropped"
}

/** Index of the first entry that differs, or the shorter length when one is a prefix of the other. */
function firstChangedIndex(previous: unknown[], next: unknown[]): number {
	const common = Math.min(previous.length, next.length)
	for (let index = 0; index < common; index++) {
		if (!jsonEqual(previous[index], next[index])) {
			return index
		}
	}
	return common
}

/**
 * Rewrites the file from the first entry that differs from the last write on.
 * Returns false, without touching the file, when the file is not what this
 * process last wrote or when the changed part is too large to be worth it; the
 * caller then replaces the whole file.
 */
export async function writeChangedTail(absoluteFilePath: string, entries: unknown[]): Promise<boolean> {
	const written = remembered.get(absoluteFilePath)
	if (!written || !sameVersion(written.version, await statVersion(absoluteFilePath))) {
		remembered.delete(absoluteFilePath)
		return false
	}

	const first = firstChangedIndex(written.entries, entries)
	if (first === entries.length && first === written.entries.length) {
		remember(absoluteFilePath, written)
		return true
	}

	// The cut is at the comma before the first changed entry, or right after `[`, or at the closing `]`.
	const cut = first === 0 ? 1 : first < written.entries.length ? written.offsets[first] - 1 : written.size - 1
	const offsets = written.offsets.slice(0, first)
	const pieces: string[] = []
	let position = cut
	for (let index = first; index < entries.length; index++) {
		const separator = index > 0 ? "," : ""
		const json = serializeEntry(entries[index])
		offsets.push(position + separator.length)
		position += separator.length + Buffer.byteLength(json, "utf8")
		pieces.push(separator, json)
	}
	pieces.push("]")
	const tail = Buffer.from(pieces.join(""), "utf8")

	if (tail.length > written.size / 2) {
		return false
	}

	remembered.delete(absoluteFilePath)
	await commitJournal(absoluteFilePath, { ino: written.version.ino.toString(), cut, length: tail.length }, tail)
	await writeAt(absoluteFilePath, cut, tail)
	await fs.rm(journalPathFor(absoluteFilePath), { force: true })

	const version = await statVersion(absoluteFilePath)
	const size = cut + tail.length
	if (version && version.size === BigInt(size)) {
		// Unchanged entries keep their copies; only the rewritten ones are copied.
		const copies = [...written.entries.slice(0, first), ...snapshotHistory(entries.slice(first))]
		remember(absoluteFilePath, { version, entries: copies, offsets, size })
	}
	return true
}
