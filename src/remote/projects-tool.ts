import { CHAT_TOOL_GROUPS, type ChatTool } from "../chat/tools/types";

export const REMOTE_PROJECTS_TOOL_NAME = "remote_projects";

const DESCRIPTION = [
	"Lists the projects open in the user's other VS Code windows (SubHarness Remote): online or not, whether each takes tasks, and its task models.",
	"To have one of them do work in its own repository, call subagent with project set to a listed name and model to one of its models.",
	"Long model lists are shortened; pass project to list one project with all its models.",
	"check: true also pings the online windows (or the given project) and reports whether and how fast each answers, its version and task mode; no model runs.",
	"diagnose: true with project returns that window's recent Remote events (names and codes only), to find why its connection or a task fails.",
].join(" ");

/** The read-only list behind subagent's project parameter; offered only while Remote is on. */
export function createRemoteProjectsTool(options: {
	enabled(): boolean;
	describe(project?: string, options?: { check?: boolean; diagnose?: boolean }): Promise<string>;
}): ChatTool {
	return {
		name: REMOTE_PROJECTS_TOOL_NAME,
		group: CHAT_TOOL_GROUPS.agents,
		description: DESCRIPTION,
		readOnly: true,
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Optional: one project, named as listed, to show with every task model." },
				check: { type: "boolean", description: "Optional: ping the windows to check the connection (default false)." },
				diagnose: { type: "boolean", description: "Optional, with project: read that window's recent Remote events (default false)." },
			},
		},
		available: () => options.enabled(),
		invoke: input => {
			const value = typeof input === "object" && input !== null ? input as { project?: unknown; check?: unknown; diagnose?: unknown } : {};
			const project = typeof value.project === "string" && value.project.trim() ? value.project : undefined;
			return options.describe(project, { check: value.check === true, diagnose: value.diagnose === true });
		},
	};
}
