import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { ChatContextSettings, ChatContextSettingsChange, ChatModelGroup } from "../shared/protocol";
import { postMessage } from "./api";
import { cleaningCeiling, formatTokens } from "./format";

/** Values of `compactionModel` besides a model id; they match COMPACTION_MODEL_CHAT on the host. */
const SUMMARY_AUTO = "";
const SUMMARY_CHAT = "chat";

const SLIDER_STEP = 1_024;

interface SettingSliderProps {
	label: string;
	ariaLabel: string;
	value: number;
	min: number;
	max: number;
	step: number;
	disabled?: boolean;
	format: (value: number) => string;
	onSave: (value: number) => void;
	children: ComponentChildren;
}

/** A slider that shows its value while it is dragged and saves it when it is released. */
function SettingSlider({ label, ariaLabel, value, min, max, step, disabled, format, onSave, children }: SettingSliderProps) {
	const [shown, setShown] = useState(value);
	// Stored values win whenever they change, e.g. after the Provider Context panel saved.
	useEffect(() => setShown(value), [value]);
	return (
		<div class="context-setting">
			<div class="context-setting-head">
				<span class="context-setting-label">{label}</span>
				<span class="context-setting-value">{format(shown)}</span>
			</div>
			<input
				type="range"
				class="context-slider"
				aria-label={ariaLabel}
				aria-valuetext={format(shown)}
				min={min}
				max={max}
				step={step}
				value={shown}
				disabled={disabled}
				onInput={event => setShown(Number(event.currentTarget.value))}
				onChange={event => onSave(Number(event.currentTarget.value))}
			/>
			{children}
		</div>
	);
}

/** "~257k": an estimate, so whole thousands. */
function roughTokens(value: number): string {
	return `~${formatTokens(Math.round(value / 1_000) * 1_000)}`;
}

interface ContextSettingsFormProps {
	settings: ChatContextSettings;
	models: readonly ChatModelGroup[];
	/** Input and output tokens of the selected model. */
	windowTokens: number | undefined;
}

/** The settings of the context popup; each one is saved as soon as it changes. */
export function ContextSettingsForm({ settings, models, windowTokens }: ContextSettingsFormProps) {
	const save = (change: ChatContextSettingsChange) => postMessage({ type: "saveContextSettings", change });
	// Until Codex reports a window the slider value applies, so it stays editable.
	const following = settings.followCodex && settings.codexWindow !== undefined;
	// A chosen model no longer listed (its provider is off) stays selectable, so the choice is not lost silently.
	const summaryModel = settings.compactionModel;
	const summaryListed = summaryModel === SUMMARY_AUTO || summaryModel === SUMMARY_CHAT
		|| models.some(group => group.models.some(model => model.id === summaryModel));
	const codexLabel = settings.codexWindow === undefined
		? "no Codex Sol window known yet"
		: `${formatTokens(settings.codexWindow)}${settings.codexModel ? `, ${settings.codexModel}` : ""}`;
	const ceiling = cleaningCeiling(settings.cleaningBudget, windowTokens);
	return (
		<>
			{settings.cleaningTarget === undefined ? null : (
				<SettingSlider
					label="Keep after cleaning"
					ariaLabel="Share of the context a cleaning keeps"
					value={settings.cleaningTarget}
					min={settings.cleaningTargetMin ?? 20}
					max={settings.cleaningTargetMax ?? 80}
					step={5}
					disabled={settings.cleaningBudget === 0}
					format={value => ceiling ? `${value}% · ${roughTokens(ceiling * value / 100)}` : `${value}%`}
					onSave={value => save({ cleaningTarget: value })}
				>
					<div class="context-hint">
						{settings.cleaningBudget === 0
							? "Self-cleaning is off: llamacpp.chatContextBudget is 0."
							: `The chat cleans itself${ceiling ? ` at ${roughTokens(ceiling)}` : ""} and shortens older turns to this. Lower cleans less often, higher keeps more.`}
					</div>
				</SettingSlider>
			)}
			<SettingSlider
				label="Shared context"
				ariaLabel="Shared context"
				value={following ? settings.codexWindow ?? settings.shared : settings.shared}
				min={settings.sharedMin}
				max={settings.sharedMax}
				step={SLIDER_STEP}
				disabled={following}
				format={formatTokens}
				onSave={value => save({ shared: value })}
			>
				<label class="context-toggle">
					<input type="checkbox" checked={settings.followCodex} onChange={event => save({ followCodex: event.currentTarget.checked })} />
					{`Follow the Codex Sol window (${codexLabel})`}
				</label>
				<div class="context-hint">Codex, Claude, Coco and Cursor, each capped by its model window. Applies to new requests.</div>
			</SettingSlider>
			<SettingSlider
				label="Model switch"
				ariaLabel="Context handed over on a model switch"
				value={settings.switchTokens}
				min={settings.switchMin}
				max={settings.switchMax}
				step={SLIDER_STEP}
				format={formatTokens}
				onSave={value => save({ switchTokens: value })}
			>
				<div class="context-hint">A model taking over a longer chat gets it compacted first.</div>
			</SettingSlider>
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
