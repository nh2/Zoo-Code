// cd webview-ui && npx vitest run src/components/chat/__tests__/ChatRow.background-job.spec.tsx

import type { ClineMessage } from "@roo-code/types"

import { renderWithExtensionState, screen } from "@/utils/test-utils"

import { ChatRowContent } from "../ChatRow"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: { id?: string }) => (options?.id ? `${key} ${options.id}` : key),
	}),
}))

const toolMessage = (tool: Record<string, unknown>): ClineMessage => ({
	type: "say",
	say: "tool",
	ts: 1,
	text: JSON.stringify({ tool: "backgroundJob", ...tool }),
	partial: false,
})

const renderRow = (message: ClineMessage) =>
	renderWithExtensionState(
		<ChatRowContent
			message={message}
			isExpanded={false}
			isLast={false}
			isStreaming={false}
			onToggleExpand={vi.fn()}
			onSuggestionClick={vi.fn()}
			onBatchFileResponse={vi.fn()}
			onFollowUpUnmount={vi.fn()}
			isFollowUpAnswered={false}
		/>,
	)

describe("ChatRow - background_job tool", () => {
	it.each(["output", "wait", "stop"])("shows the %s action with the job and its title", (action) => {
		renderRow(toolMessage({ jobId: "bg-2", action, jobTitle: "npm run dev" }))

		expect(screen.getByTestId("background-job-tool")).toHaveTextContent(`chat:backgroundJobTool.${action} bg-2`)
		expect(screen.getByText("npm run dev")).toBeInTheDocument()
	})

	it("shows a job that is no longer running without a title", () => {
		renderRow(toolMessage({ jobId: "bg-9", action: "wait" }))

		expect(screen.getByTestId("background-job-tool")).toHaveTextContent("chat:backgroundJobTool.wait bg-9")
		expect(screen.getByTestId("background-job-tool").querySelector("code")).toBeNull()
	})
})
