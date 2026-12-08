// cd webview-ui && npx vitest run src/components/mcp/__tests__/McpArgumentsView.spec.tsx

import type { McpTool } from "@roo-code/types"

import { render, screen, fireEvent } from "@src/utils/test-utils"

import { McpArgumentsView } from "../McpArgumentsView"

vi.mock("@src/components/common/CodeBlock", () => ({
	default: ({
		source,
		language,
		languages,
		transformers,
		toolbarActions,
	}: {
		source: string
		language: string
		languages?: string[]
		transformers?: Array<{ name?: string }>
		toolbarActions?: React.ReactNode
	}) => (
		<>
			<pre
				data-testid="code-block"
				data-language={language}
				data-languages={(languages ?? []).join(",")}
				data-transformers={(transformers ?? []).map((transformer) => transformer.name).join(",")}>
				{source}
			</pre>
			<div data-testid="code-block-toolbar">{toolbarActions}</div>
		</>
	),
}))

vi.mock("@src/components/ui", () => ({
	Select: ({
		children,
		value,
		onValueChange,
	}: {
		children: React.ReactNode
		value: string
		onValueChange: (value: string) => void
	}) => (
		<select data-testid="format-select" value={value} onChange={(e) => onValueChange(e.target.value)}>
			{children}
		</select>
	),
	SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) => (
		<option value={value}>{children}</option>
	),
	SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	SelectValue: () => null,
}))

const args = JSON.stringify({ command: "echo one\necho two", timeout_seconds: 5 })

describe("McpArgumentsView", () => {
	it("shows the arguments as YAML by default", () => {
		render(<McpArgumentsView argumentsText={args} />)

		const code = screen.getByTestId("code-block")
		expect(code).toHaveAttribute("data-language", "yaml")
		expect(code.textContent).toBe("command: |-\n  echo one\n  echo two\ntimeout_seconds: 5")
		expect(screen.getByTestId("format-select")).toHaveValue("yaml")
		expect(screen.getByTestId("code-block-toolbar")).toContainElement(screen.getByTestId("format-select"))
	})

	it("switches to the exact JSON", () => {
		render(<McpArgumentsView argumentsText={args} />)

		fireEvent.change(screen.getByTestId("format-select"), { target: { value: "json" } })

		const code = screen.getByTestId("code-block")
		expect(code).toHaveAttribute("data-language", "json")
		expect(code.textContent).toBe(JSON.stringify(JSON.parse(args), null, 2))
	})

	it("shows arguments that are not complete JSON as they are, without a format switch", () => {
		render(<McpArgumentsView argumentsText='{"command": "echo' />)

		expect(screen.getByTestId("code-block").textContent).toBe('{"command": "echo')
		expect(screen.queryByTestId("format-select")).toBeNull()
	})

	it("points out invisible characters in both formats", () => {
		render(<McpArgumentsView argumentsText={JSON.stringify({ command: "echo safe \u202E;rm -rf ~" })} />)

		expect(screen.getByTestId("mcp-arguments-invisible-notice")).toHaveTextContent(
			"mcp:arguments.invisibleCharacters",
		)
		fireEvent.change(screen.getByTestId("format-select"), { target: { value: "json" } })
		expect(screen.getByTestId("mcp-arguments-invisible-notice")).toHaveTextContent(
			"mcp:arguments.invisibleCharacters",
		)
	})

	it("shows no notice for ordinary text", () => {
		render(<McpArgumentsView argumentsText={args} />)
		expect(screen.queryByTestId("mcp-arguments-invisible-notice")).toBeNull()
	})
})

describe("McpArgumentsView argument languages", () => {
	const tool = (argumentLanguages?: Record<string, string>): McpTool => ({
		name: "run",
		inputSchema: {
			type: "object",
			properties: { command: { type: "string", contentMediaType: "text/x-shellscript" } },
		},
		...(argumentLanguages ? { argumentLanguages } : {}),
	})

	it("highlights a hinted argument in YAML, and loads its language", () => {
		render(<McpArgumentsView argumentsText={args} tool={tool()} />)

		const code = screen.getByTestId("code-block")
		expect(code).toHaveAttribute("data-languages", "shellscript")
		expect(code).toHaveAttribute("data-transformers", "zoo:embedded-languages,zoo:invisible-characters")
	})

	it("writes a one-line hinted argument as a block in YAML only", () => {
		const oneLine = JSON.stringify({ command: "ls -la", note: "ls -la" })
		render(<McpArgumentsView argumentsText={oneLine} tool={tool()} />)

		expect(screen.getByTestId("code-block").textContent).toBe("command: |-\n  ls -la\nnote: ls -la")
		fireEvent.change(screen.getByTestId("format-select"), { target: { value: "json" } })
		expect(screen.getByTestId("code-block").textContent).toBe(JSON.stringify(JSON.parse(oneLine), null, 2))
	})

	it("does not embed languages in JSON", () => {
		render(<McpArgumentsView argumentsText={args} tool={tool()} />)
		fireEvent.change(screen.getByTestId("format-select"), { target: { value: "json" } })

		const code = screen.getByTestId("code-block")
		expect(code).toHaveAttribute("data-languages", "")
		expect(code).toHaveAttribute("data-transformers", "zoo:invisible-characters")
	})

	it.each([
		["without a tool", undefined],
		["when the user turned highlighting off", tool({ command: "none" })],
	])("only marks invisible characters %s", (_name, t) => {
		render(<McpArgumentsView argumentsText={JSON.stringify({ command: "ls" })} tool={t} />)

		expect(screen.getByTestId("code-block")).toHaveAttribute("data-transformers", "zoo:invisible-characters")
		expect(screen.getByTestId("code-block").textContent).toBe("command: ls")
	})
})
