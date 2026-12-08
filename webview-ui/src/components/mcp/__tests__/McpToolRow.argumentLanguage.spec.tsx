// cd webview-ui && npx vitest run src/components/mcp/__tests__/McpToolRow.argumentLanguage.spec.tsx

import { render, fireEvent, screen } from "@/utils/test-utils"

import type { McpTool } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"

import McpToolRow from "../McpToolRow"

vi.mock("@src/utils/vscode", () => ({
	vscode: { postMessage: vi.fn() },
}))

vi.mock("@/components/ui", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/components/ui")>()),
	Select: ({
		children,
		value,
		onValueChange,
	}: {
		children: React.ReactNode
		value: string
		onValueChange: (value: string) => void
	}) => (
		<select data-testid="native-select" value={value} onChange={(e) => onValueChange(e.target.value)}>
			{children}
		</select>
	),
	SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) => (
		<option value={value}>{children}</option>
	),
	SelectTrigger: () => null,
	SelectValue: () => null,
}))

const tool = (argumentLanguages?: Record<string, string>): McpTool => ({
	name: "run",
	enabledForPrompt: true,
	inputSchema: {
		type: "object",
		properties: {
			command: { type: "string", contentMediaType: "text/x-shellscript", description: "The command" },
			note: { type: "string", description: "A note" },
			count: { type: "integer", description: "How many" },
		},
	},
	...(argumentLanguages ? { argumentLanguages } : {}),
})

const selects = () => screen.queryAllByTestId("native-select") as HTMLSelectElement[]

describe("McpToolRow argument highlighting", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("offers a choice for each string argument in the settings, starting at the server's hint", () => {
		render(<McpToolRow tool={tool()} serverName="srv" serverSource="project" />)

		const [command, note] = selects()
		expect(selects()).toHaveLength(2)
		expect(command.value).toBe("fromServer")
		expect(note.value).toBe("fromServer")
		expect(command.options[0].textContent).toBe("mcp:tool.argumentLanguageFromServer")
		expect(note.options[0].textContent).toBe("mcp:tool.argumentLanguageFromServerNone")
		expect([...command.options].map((option) => option.value)).toEqual(
			expect.arrayContaining(["fromServer", "none", "shellscript", "python"]),
		)
	})

	it("shows the user's override", () => {
		render(<McpToolRow tool={tool({ command: "none", note: "markdown" })} serverName="srv" />)

		expect(selects().map((select) => select.value)).toEqual(["none", "markdown"])
	})

	it.each([
		["sets a language", "python", "python"],
		["turns highlighting off", "none", "none"],
		["goes back to the server's hint", "fromServer", undefined],
	])("%s", (_name, choice, sent) => {
		render(<McpToolRow tool={tool({ command: "sql" })} serverName="srv" serverSource="project" />)

		fireEvent.change(selects()[0], { target: { value: choice } })

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "setMcpToolArgumentLanguage",
			serverName: "srv",
			source: "project",
			toolName: "run",
			argumentName: "command",
			argumentLanguage: sent,
		})
	})

	it.each([
		["in the chat", { serverName: "srv", isInChatContext: true }],
		["without a server", {}],
	])("offers no choice %s", (_name, props) => {
		render(<McpToolRow tool={tool()} {...props} />)
		expect(selects()).toHaveLength(0)
	})
})
