import * as fs from "fs/promises"
import * as path from "path"

import { getErrorCode } from "../../utils/errorCode"
import { withFileLock } from "../../utils/fileLock"
import { applyPendingJournal, journalPathFor, sameVersion, statVersion } from "../../utils/journaledJsonArray"
import { readFileWithMissingRetry } from "./readFileWithMissingRetry"

async function exists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath)
		return true
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") {
			return false
		}
		throw error
	}
}

/**
 * Reads a file written with `safeWriteJson`'s `tailRewrite` option.
 *
 * Without a journal and without a change during the read, this reads without
 * the lock, as before. Otherwise a write is in progress or a crash interrupted
 * one, so it reads under the writer's lock after completing the journal.
 * Throws ENOENT like `fs.readFile` when the file does not exist.
 */
export async function readJournaledText(filePath: string): Promise<string> {
	const absoluteFilePath = path.resolve(filePath)
	const journalPath = journalPathFor(absoluteFilePath)

	if (!(await exists(journalPath))) {
		const before = await statVersion(absoluteFilePath)
		const text = await readFileWithMissingRetry(absoluteFilePath)
		const after = await statVersion(absoluteFilePath)
		// A file missing before or after the read was replaced whole (rename), never written in place.
		const unchanged = before === undefined || after === undefined || sameVersion(before, after)
		if (unchanged && !(await exists(journalPath))) {
			return text
		}
	}

	return withFileLock(absoluteFilePath, async () => {
		await applyPendingJournal(absoluteFilePath)
		return fs.readFile(absoluteFilePath, "utf8")
	})
}
