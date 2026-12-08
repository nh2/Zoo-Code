import type OpenAI from "openai"

import { BACKGROUND_JOB_ACTIONS, MCP_RUN_IN_BACKGROUND_ARGUMENT } from "../../../../shared/tools"

const BACKGROUND_JOB_DESCRIPTION = `Read the output of, wait for, or stop a job that runs in the background. Jobs are commands started with execute_command and "background": true, MCP tool calls made with "${MCP_RUN_IN_BACKGROUND_ARGUMENT}": true, and calls that the user moved to the background. The environment details list the running jobs.

When a job finishes, its result is sent to you in a later message, also when you do not use this tool.

Parameters:
- job_id: (required) The job ID, e.g. "bg-1"
- action: (required) One of:
  - "output": returns the output of a command that is new since you last read it. MCP tool calls have no output until they finish.
  - "wait": waits until the job finishes and returns its result. The wait also ends when the timeout passes or when the user sends a message.
  - "stop": stops the job and returns its result.
- timeout: (optional) For "wait": the maximum time to wait, in seconds (default: 60)

Example: Reading the new output of a dev server
{ "job_id": "bg-1", "action": "output", "timeout": null }

Example: Waiting up to 10 minutes for a test run
{ "job_id": "bg-2", "action": "wait", "timeout": 600 }

Example: Stopping a job
{ "job_id": "bg-1", "action": "stop", "timeout": null }`

export default {
	type: "function",
	function: {
		name: "background_job",
		description: BACKGROUND_JOB_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				job_id: {
					type: "string",
					description: "The job ID, e.g. bg-1",
				},
				action: {
					type: "string",
					enum: [...BACKGROUND_JOB_ACTIONS],
					description: "output: new output since the last read; wait: wait until it finishes; stop: stop it",
				},
				timeout: {
					type: ["number", "null"],
					description: "For wait: the maximum time to wait, in seconds (default 60)",
				},
			},
			required: ["job_id", "action", "timeout"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
