import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { readJournaledText } from "../../core/task-persistence/readJournaledText"
import { forgetWrittenArray, journalPathFor } from "../journaledJsonArray"
import { safeWriteJson } from "../safeWriteJson"

const entries = (count: number, tag = "e") => Array.from({ length: count }, (_, i) => ({ ts: i, text: `${tag}${i}` }))

let dir: string
let file: string

const ino = async () => (await fs.stat(file, { bigint: true })).ino
const content = () => fs.readFile(file, "utf8")
const journalExists = () =>
	fs.access(journalPathFor(file)).then(
		() => true,
		() => false,
	)

/** Leaves the journal a crash would leave after committing it for the change to `next`. */
async function leaveJournal(previous: unknown[], next: unknown[], fileIno: bigint) {
	const previousJson = JSON.stringify(previous)
	const nextJson = JSON.stringify(next)
	let cut = 0
	while (cut < previousJson.length && previousJson[cut] === nextJson[cut]) cut++
	const tail = Buffer.from(nextJson.slice(cut))
	await fs.writeFile(
		journalPathFor(file),
		Buffer.concat([
			Buffer.from(`${JSON.stringify({ ino: fileIno.toString(), cut, length: tail.length })}\n`),
			tail,
		]),
	)
	return { cut, tail }
}

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "journaled-json-"))
	file = path.join(dir, "ui_messages.json")
})

afterEach(async () => {
	forgetWrittenArray(file)
	await fs.rm(dir, { recursive: true, force: true })
})

describe("safeWriteJson with tailRewrite", () => {
	it.each<[string, unknown[], unknown[], boolean]>([
		["appends", entries(20), [...entries(20), { ts: 20, text: "new" }], true],
		[
			"changes an entry near the end",
			entries(20),
			entries(20).map((e, i) => (i === 18 ? { ...e, done: true } : e)),
			true,
		],
		["truncates", entries(20), entries(15), true],
		["writes an unchanged list", entries(20), entries(20), true],
		["appends to an empty list", [], entries(1), false],
		["truncates to an empty list", entries(3), [], true],
		["changes the first entry", entries(20), entries(20).map((e, i) => (i === 0 ? { ...e, text: "x" } : e)), false],
	])("%s: writes exactly JSON.stringify of the data", async (_name, first, second, inPlace) => {
		await safeWriteJson(file, first, { tailRewrite: true })
		const before = await ino()

		await safeWriteJson(file, second, { tailRewrite: true })

		expect(await content()).toBe(JSON.stringify(second))
		expect((await ino()) === before).toBe(inPlace)
		expect(await journalExists()).toBe(false)
	})

	it("keeps writing correctly across many saves", async () => {
		const list: { ts: number; text: string; partial?: boolean }[] = []
		for (let i = 0; i < 50; i++) {
			list.push({ ts: i, text: "", partial: true })
			await safeWriteJson(file, list, { tailRewrite: true })
			list[i] = { ts: i, text: `done ${"é".repeat(i)}` }
			await safeWriteJson(file, list, { tailRewrite: true })
			expect(await content()).toBe(JSON.stringify(list))
		}
	})

	it("is not affected by callers changing what they saved or what the merge returned", async () => {
		const saved = entries(20)
		let merged: { ts: number; text: string }[] = []
		await safeWriteJson(file, saved, { tailRewrite: true })
		saved[19].text = "mutated after save"

		await safeWriteJson(file, saved, {
			tailRewrite: true,
			merge: (existing) => {
				merged = existing as typeof merged
				return saved
			},
		})
		merged[0].text = "mutated merge input"
		expect(await content()).toBe(JSON.stringify(saved))

		await safeWriteJson(file, [...saved, { ts: 20, text: "new" }], { tailRewrite: true })
		expect(await content()).toBe(JSON.stringify([...saved, { ts: 20, text: "new" }]))
	})

	it("merges with the file content after another process wrote it", async () => {
		await safeWriteJson(file, entries(5), { tailRewrite: true })
		await fs.writeFile(file, JSON.stringify(entries(6, "other")))
		const merge = vi.fn((existing: unknown, incoming: unknown) => [
			...(existing as unknown[]),
			...(incoming as unknown[]),
		])

		await safeWriteJson(file, entries(1, "mine"), { tailRewrite: true, merge })

		expect(merge.mock.calls[0][0]).toEqual(entries(6, "other"))
		expect(JSON.parse(await content())).toEqual([...entries(6, "other"), ...entries(1, "mine")])
	})

	it("merges with the remembered entries when the file is unchanged", async () => {
		await safeWriteJson(file, entries(5), { tailRewrite: true })
		const merge = vi.fn((_existing: unknown, incoming: unknown) => incoming)

		await safeWriteJson(file, entries(6), { tailRewrite: true, merge })

		expect(merge.mock.calls[0][0]).toEqual(entries(5))
		expect(await content()).toBe(JSON.stringify(entries(6)))
	})
})

describe("journal recovery", () => {
	it.each([
		["before the in-place write", 0],
		["during the in-place write", 0.5],
		["after the in-place write", 1],
	])("completes a write interrupted %s, for readers and writers", async (_name, written) => {
		const previous = entries(20)
		const next = [...entries(19), { ts: 19, text: "changed" }, { ts: 20, text: "new" }]
		await safeWriteJson(file, previous, { tailRewrite: true })
		forgetWrittenArray(file)
		const { cut, tail } = await leaveJournal(previous, next, await ino())
		const handle = await fs.open(file, "r+")
		await handle.write(tail, 0, Math.floor(tail.length * written), cut)
		await handle.close()

		expect(await readJournaledText(file)).toBe(JSON.stringify(next))
		expect(await journalExists()).toBe(false)

		await leaveJournal(next, [...next, { ts: 21 }], await ino())
		await safeWriteJson(file, [...next, { ts: 21 }, { ts: 22 }], { tailRewrite: true })
		expect(await content()).toBe(JSON.stringify([...next, { ts: 21 }, { ts: 22 }]))
		expect(await journalExists()).toBe(false)
	})

	it("drops a journal for a file that was replaced since", async () => {
		await safeWriteJson(file, entries(3), { tailRewrite: true })
		await leaveJournal(entries(3), entries(4), await ino())
		const replacement = path.join(dir, "replacement.json")
		await fs.writeFile(replacement, JSON.stringify(entries(2, "replaced")))
		await fs.rename(replacement, file)

		expect(await readJournaledText(file)).toBe(JSON.stringify(entries(2, "replaced")))
		expect(await journalExists()).toBe(false)
	})

	it("reads a file without a journal like fs.readFile, and throws ENOENT for a missing one", async () => {
		await fs.writeFile(file, "[1]")
		expect(await readJournaledText(file)).toBe("[1]")
		await expect(readJournaledText(path.join(dir, "missing.json"))).rejects.toMatchObject({ code: "ENOENT" })
	})
})
