import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ChatContextSettings, ChatContextSettingsChange, ChatModelGroup } from "../shared/protocol";
import { postMessage } from "./api";
import { formatFraction, formatTokens, type CacheHitLabel } from "./format";
import { ContextRing } from "./icons";
import { popupPlacement, useDismiss, useKeepInView } from "./popup";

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
}

/** Values of `compactionModel` besides a model id; they match COMPACTION_MODEL_CHAT on the host. */
const SUMMARY_AUTO = "";
const SUMMARY_CHAT = "chat";

const SLIDER_STEP = 1_024;

/** The context indicator; a click opens the exact numbers, the shared-context and the model-switch sliders. */
export function ContextIndicator({ context, cache, fraction, settings, models = [], title = "Prompt tokens / context window" }: ContextIndicatorProps) {
	const [open, setOpen] = useState(false);
	const [placement, setPlacement] = useState<"above" | "below">("above");
	// Values while a slider is dragged; they are saved when it is released.
	const [shared, setShared] = useState(settings?.shared ?? 0);
	const [switchTokens, setSwitchTokens] = useState(settings?.switchTokens ?? 0);
	const wrapperRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popupRef = useRef<HTMLDivElement>(null);
	const close = useCallback(() => setOpen(false), []);
	useDismiss(wrapperRef, open, close);
	useKeepInView(popupRef, open);
	// Stored values win whenever they change, e.g. after the Provider Context panel saved.
	useEffect(() => {
		if (settings) {
			setShared(settings.shared);
			setSwitchTokens(settings.switchTokens);
		}
	}, [settings?.shared, settings?.switchTokens]);

	if (!settings && !context) {
		return null;
	}
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key !== "Escape" || !open) {
			return;
		}
		event.preventDefault();
		setOpen(false);
		triggerRef.current?.focus();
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
				title={`${context ? `${context}. ` : ""}${title}${settings ? ". Click for the shared context and the model-switch limit." : ""}`}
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
					{context || cache ? (
						<div class="context-usage">
							{context ? <div>{`Last request: ${context} tokens${fraction === undefined ? "" : ` (${formatFraction(fraction)})`}`}</div> : null}
							{cache ? <div class={`cache-${cache.level}`}>{cache.title}</div> : null}
						</div>
					) : null}
					{settings ? (
						<ContextSettings settings={settings} models={models} shared={shared} setShared={setShared} switchTokens={switchTokens} setSwitchTokens={setSwitchTokens} />
					) : null}
				</div>
			) : null}
		</div>
	);
}

interface ContextSettingsProps {
	settings: ChatContextSettings;
	models: readonly ChatModelGroup[];
	shared: number;
	setShared: (value: number) => void;
	switchTokens: number;
	setSwitchTokens: (value: number) => void;
}

function ContextSettings({ settings, models, shared, setShared, switchTokens, setSwitchTokens }: ContextSettingsProps) {
	const save = (change: ChatContextSettingsChange) => postMessage({ type: "saveContextSettings", change });
	// Until Codex reports a window the slider value applies, so it stays editable.
	const following = settings.followCodex && settings.codexWindow !== undefined;
	const sharedShown = following ? settings.codexWindow ?? shared : shared;
	// A chosen model no longer listed (its provider is off) stays selectable, so the choice is not lost silently.
	const summaryModel = settings.compactionModel;
	const summaryListed = summaryModel === SUMMARY_AUTO || summaryModel === SUMMARY_CHAT
		|| models.some(group => group.models.some(model => model.id === summaryModel));
	const codexLabel = settings.codexWindow === undefined
		? "no Codex Sol window known yet"
		: `${formatTokens(settings.codexWindow)}${settings.codexModel ? `, ${settings.codexModel}` : ""}`;
	return (
				<>
					<div class="context-setting">
						<div class="context-setting-head">
							<span class="context-setting-label">Shared context</span>
							<span class="context-setting-value">{formatTokens(sharedShown)}</span>
						</div>
						<input
							type="range"
							class="context-slider"
							aria-label="Shared context"
							min={settings.sharedMin}
							max={settings.sharedMax}
							step={SLIDER_STEP}
							value={sharedShown}
							disabled={following}
							onInput={event => setShared(Number(event.currentTarget.value))}
							onChange={event => save({ shared: Number(event.currentTarget.value) })}
						/>
						<label class="context-toggle">
							<input type="checkbox" checked={settings.followCodex} onChange={event => save({ followCodex: event.currentTarget.checked })} />
							{`Follow the Codex Sol window (${codexLabel})`}
						</label>
						<div class="context-hint">Codex, Claude, Coco and Cursor, each capped by its model window. Applies to new requests.</div>
					</div>
					<div class="context-setting">
						<div class="context-setting-head">
							<span class="context-setting-label">Model switch</span>
							<span class="context-setting-value">{formatTokens(switchTokens)}</span>
						</div>
						<input
							type="range"
							class="context-slider"
							aria-label="Context handed over on a model switch"
							min={settings.switchMin}
							max={settings.switchMax}
							step={SLIDER_STEP}
							value={switchTokens}
							onInput={event => setSwitchTokens(Number(event.currentTarget.value))}
							onChange={event => save({ switchTokens: Number(event.currentTarget.value) })}
						/>
						<div class="context-hint">A model taking over a longer chat gets it compacted first.</div>
					</div>
					<div class="context-setting">
						<div class="context-setting-head">
							<span class="context-setting-label">Summary by</span>
						</div>
						<select
							class="context-select"
							aria-label="Model that writes the compaction summary"
							value={summaryModel}
							onChange={event => save({ compactionModel: event.currentTarget.value })}
						>
							<option value={SUMMARY_AUTO}>Automatic</option>
							<option value={SUMMARY_CHAT}>The chat model</option>
							{summaryListed ? null : <option value={summaryModel}>{`${summaryModel} (not available)`}</option>}
							{models.map(group => (
								<optgroup key={group.provider} label={group.provider}>
									{group.models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
								</optgroup>
							))}
						</select>
						<div class="context-hint">
							{summaryModel === SUMMARY_AUTO
								? "DeepSeek's API when a key is set, then a local llama.cpp model, then the chat model."
								: summaryModel === SUMMARY_CHAT
									? "The model taking the chat over writes it; DeepSeek's API is not used."
									: "This model writes it, the chat model when it cannot; DeepSeek's API is not used."}
						</div>
					</div>
				</>
	);
}
