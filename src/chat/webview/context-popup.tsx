import { useCallback, useRef, useState } from "preact/hooks";
import type { ChatContextSettings, ChatModelGroup } from "../shared/protocol";
import type { SlashCommand } from "./composer-tokens";
import { formatFraction, type CacheHitLabel } from "./format";
import { ContextSettingsForm } from "./context-settings-form";
import { ContextRing } from "./icons";
import { popupPlacement, useDismiss, useKeepInView } from "./popup";
import { PopupHead } from "./popup-head";

interface ContextIndicatorProps {
	/** Prompt tokens of the last request over the model window, once both are known. */
	context: string | undefined;
	/** Prompt cache hits of the selected model, named in the popup. */
	cache?: CacheHitLabel;
	/** Share of the model window, drawn as a ring. */
	fraction?: number;
	title?: string;
	/** Absent when the host offers no settings; the popup then shows only the numbers. */
	settings: ChatContextSettings | undefined;
	/** The models that may write the compaction summary. */
	models?: readonly ChatModelGroup[];
	/** Input and output tokens of the selected model. */
	windowTokens?: number;
	/** The `/compact` command as the composer offers it; absent where it has none. */
	compact?: SlashCommand;
	onCompact?: () => void;
}

/** The context indicator; a click opens the exact numbers, Compact now and the context settings. */
export function ContextIndicator({ context, cache, fraction, settings, models = [], title = "Prompt tokens / context window", windowTokens, compact, onCompact }: ContextIndicatorProps) {
	const [open, setOpen] = useState(false);
	const [placement, setPlacement] = useState<"above" | "below">("above");
	const wrapperRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popupRef = useRef<HTMLDivElement>(null);
	const close = useCallback(() => setOpen(false), []);
	useDismiss(wrapperRef, open, close);
	useKeepInView(popupRef, open);

	if (!settings && !context) {
		return null;
	}
	const closeAndFocus = () => {
		setOpen(false);
		triggerRef.current?.focus();
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key !== "Escape" || !open) {
			return;
		}
		event.preventDefault();
		closeAndFocus();
	};

	return (
		<div class="picker context-picker" ref={wrapperRef} onKeyDown={onKeyDown}>
			<button
				type="button"
				ref={triggerRef}
				class="context-indicator context-trigger"
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-label={context ? `Context: ${context} tokens` : "Context"}
				title={`${context ? `${context}. ` : ""}${title}${settings ? ". Click for the context settings." : ""}`}
				onClick={() => {
					if (open) {
						setOpen(false);
						return;
					}
					setPlacement(popupPlacement(triggerRef.current));
					setOpen(true);
				}}
			>
				<ContextRing fraction={fraction ?? 0} />
				{fraction === undefined ? null : <span class="composer-narrow">{formatFraction(fraction)}</span>}
				<span class="composer-wide">{context ?? "Context"}</span>
			</button>
			{open ? (
				<div ref={popupRef} class={`picker-popup context-popup picker-popup-${placement}`} role="dialog" aria-label="Context" tabIndex={-1}>
					<PopupHead title="Context" onClose={closeAndFocus} />
					{context || cache ? (
						<div class="context-usage">
							{context ? <div>{`Last request: ${context} tokens${fraction === undefined ? "" : ` (${formatFraction(fraction)})`}`}</div> : null}
							{fraction === undefined ? null : (
								<div class="quota-bar context-bar" aria-hidden="true">
									<span class={`quota-bar-fill${fraction >= 0.8 ? " quota-warning" : ""}`} style={{ width: `${fraction * 100}%` }} />
								</div>
							)}
							{cache ? <div class={`cache-${cache.level}`}>{cache.title}</div> : null}
						</div>
					) : null}
					{compact && onCompact ? (
						<button
							type="button"
							class="context-compact"
							disabled={compact.unavailable !== undefined}
							title={compact.unavailable ?? "Shortens the context without waiting for the limit, like /compact"}
							onClick={() => {
								closeAndFocus();
								onCompact();
							}}
						>
							Compact now
							{compact.unavailable ? <span class="context-hint">{compact.unavailable}</span> : null}
						</button>
					) : null}
					{settings ? <ContextSettingsForm settings={settings} models={models} windowTokens={windowTokens} /> : null}
				</div>
			) : null}
		</div>
	);
}
