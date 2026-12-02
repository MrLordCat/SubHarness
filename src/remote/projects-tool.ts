import { CHAT_TOOL_GROUPS, type ChatTool } from "../chat/tools/types";

export const REMOTE_PROJECTS_TOOL_NAME = "remote_projects";

const DESCRIPTION = [
	"Lists the projects open in the user's other VS Code windows (SubHarness Remote): online or not, whether each takes tasks, and its task models.",
	"To have one of them do work in its own repository, call subagent with project set to a listed name and model to one of its models.",
].join(" ");

/** The read-only list behind subagent's project parameter; offered only while Remote is on. */
export function createRemoteProjectsTool(options: { enabled(): boolean; describe(): Promise<string> }): ChatTool {
	return {
		name: REMOTE_PROJECTS_TOOL_NAME,
		group: CHAT_TOOL_GROUPS.agents,
		description: DESCRIPTION,
		readOnly: true,
		inputSchema: { type: "object", properties: {} },
		available: () => options.enabled(),
		invoke: () => options.describe(),
	};
}
