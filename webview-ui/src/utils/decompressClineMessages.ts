import type { ClineMessage } from "@roo-code/types"

export async function decompressClineMessages(gzip: Uint8Array<ArrayBuffer>): Promise<ClineMessage[]> {
	const stream = new Response(gzip).body!.pipeThrough(new DecompressionStream("gzip"))
	return JSON.parse(await new Response(stream).text())
}
