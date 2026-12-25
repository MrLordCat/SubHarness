import { useState } from "preact/hooks";
import { postMessage } from "./api";
import { Chevron, Icon } from "./icons";
import type { ChatStore } from "./store";

/** The shown chat's open subagents: each keeps its context for follow-up tasks until the agent or the user closes it. */
export function OpenSubagentsPanel({ store }: { store: ChatStore }) {
	const [expanded, setExpanded] = useState(true);
	const agents = store.openSubagents;
	if (agents.length === 0) {
		return null;
	}
	const working = agents.filter(agent => agent.status === "running").length;
	return (
		<section class="open-subagents">
			<button type="button" class="open-subagents-toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
				<Chevron open={expanded} />
				<strong>Open subagents {agents.length}</strong>
				{working > 0 ? <span class="open-subagents-muted">· {working} working</span> : null}
			</button>
			{expanded ? <div class="open-subagents-list">
				{agents.map(agent => {
					const detail = agent.status === "running"
						? agent.activity ?? "Starting…"
						: agent.status === "stopped"
							? `Stopped: ${agent.activity ?? agent.task}`
							: agent.status === "failed"
								? `Failed: ${agent.report ?? agent.task}`
								: `Last task: ${agent.task}`;
					const report = agent.report ? `Report: ${agent.report}` : undefined;
					const mark = agent.status === "running"
						? <span class="tool-spinner" />
						: agent.status === "stopped" ? <Icon name="stop" size={12} filled />
							: <Icon name={agent.status === "failed" ? "exclamation" : "circle"} size={12} />;
					return (
						<div class="open-subagent-row" key={agent.id}>
							<span class="open-subagent-mark" aria-hidden="true">{mark}</span>
							<div class="open-subagent-content">
								<div class="open-subagent-heading">
									<strong class="open-subagent-description" title={agent.description}>{agent.description}</strong>
									<span class="open-subagent-meta" title={`${agent.id} · ${agent.modelName}`}>{agent.id} · {agent.modelName}</span>
								</div>
								<div class="open-subagent-detail" title={detail}>{detail}</div>
								{agent.status === "idle" && report ? <div class="open-subagent-detail" title={report}>{report}</div> : null}
							</div>
							{agent.status === "running" ? (
								<button type="button" class="open-subagent-stop" title="Stop this subagent; the main agent keeps working" aria-label={`Stop this subagent; the main agent keeps working: ${agent.description}`} onClick={() => {
									if (store.session) {
										postMessage({ type: "stopSubagent", sessionId: store.session.id, subagentId: agent.id });
									}
								}}>Stop</button>
							) : null}
							<button type="button" class="open-subagent-close" title="Close subagent" aria-label={`Close subagent ${agent.id}`} disabled={agent.status === "running"} onClick={() => {
								if (store.session) {
									postMessage({ type: "closeSubagent", sessionId: store.session.id, subagentId: agent.id });
								}
							}}><Icon name="cross" size={12} /></button>
						</div>
					);
				})}
			</div> : null}
		</section>
	);
}
