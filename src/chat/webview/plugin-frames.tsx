import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ChatPluginView } from "../shared/protocol";
import { postMessage } from "./api";
import { mountPluginView } from "./plugin-template";
import type { PluginViews } from "./plugin-views";

/** One view of a plugin, drawn once and then fed with values. */
function PluginFrame({ view, views }: { view: ChatPluginView; views: PluginViews }) {
	const frameRef = useRef<HTMLDivElement>(null);
	const [failure, setFailure] = useState<string>();
	useLayoutEffect(() => {
		const frame = frameRef.current;
		if (!frame) {
			return;
		}
		try {
			const drawn = mountPluginView(frame, view.layout, action => postMessage({ type: "pluginAction", key: view.key, action }));
			drawn.update(view.data ?? {});
			const stop = views.follow(view.key, data => {
				try {
					drawn.update(data);
				} catch (error) {
					setFailure(error instanceof Error ? error.message : String(error));
				}
			});
			return () => {
				stop();
				drawn.dispose();
			};
		} catch (error) {
			// A layout this browser cannot draw must not take the chat with it.
			setFailure(error instanceof Error ? error.message : String(error));
			return undefined;
		}
	}, [view, views]);
	return (
		<section class="plugin-view" aria-label={view.name}>
			{failure ? <div class="plugin-view-failure">{`${view.name} could not be shown: ${failure}`}</div> : null}
			<div ref={frameRef} class="plugin-frame" hidden={failure !== undefined} />
		</section>
	);
}

interface PluginFramesProps {
	views: PluginViews;
	place: ChatPluginView["place"];
	/** With "command": the calls of this part of the answer. */
	callIds?: readonly string[];
}

/** The views of plugins that belong in this place; nothing when there are none. */
export function PluginFrames({ views, place, callIds }: PluginFramesProps) {
	const [, setRevision] = useState(0);
	// Layout effect: a view that opens right after this was drawn is not missed.
	useLayoutEffect(() => views.subscribe(() => setRevision(revision => revision + 1)), [views]);
	const shown = views.list().filter(view => view.place === place && (view.data !== undefined || view.summary !== undefined)
		&& (place !== "command" || (view.callId !== undefined && callIds?.includes(view.callId))));
	if (shown.length === 0) {
		return null;
	}
	return (
		<div class={`plugin-views plugin-views-${place}`}>
			{shown.map(view => view.summary !== undefined
				? <div key={view.key} class="plugin-summary"><span class="plugin-summary-name">{view.name}</span>{view.summary}</div>
				: <PluginFrame key={view.key} view={view} views={views} />)}
		</div>
	);
}
