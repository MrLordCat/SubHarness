import { useCallback, useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import type { ChatModelEntry, ChatModelGroup, ChatProviderQuota, ChatSignInOffer, ChatUnavailableFavorite } from "../shared/protocol";
import { OPEN_MODEL_PICKER_EVENT } from "./events";
import { displayedQuotaWindow, exhaustedWindow, formatQuotaExhausted, formatQuotaSummary, formatQuotaTitle, formatTokens, quotaSeverity } from "./format";
import { Icon } from "./icons";
import { matchesQuery, popupPlacement, touchScreen, useDismiss, useKeepInView } from "./popup";
import { PopupHead } from "./popup-head";

interface ModelPickerProps {
	models: ChatModelGroup[];
	selectedModelId: string | undefined;
	quota?: ChatProviderQuota[];
	onRefreshQuota?: () => void;
	onSelectModel: (modelId: string) => void;
	/** Starred model ids; when one is available the picker opens on them. */
	favorites?: string[];
	/** Starred models no provider lists right now; shown dimmed so a star does not seem lost. */
	unavailableFavorites?: ChatUnavailableFavorite[];
	onSetFavorite?: (modelId: string, favorite: boolean) => void;
	/** Subscriptions to sign in to, listed below the models. */
	signIn?: ChatSignInOffer[];
	onSignIn?: (provider: string) => void;
}

interface VisibleModel {
	model: ChatModelEntry;
	index: number;
}

interface VisibleGroup {
	provider: string;
	models: VisibleModel[];
}

/** The models that match the query, grouped by provider; `only` keeps just those ids. */
function visibleGroups(models: readonly ChatModelGroup[], query: string, only: ReadonlySet<string> | undefined): VisibleGroup[] {
	const result: VisibleGroup[] = [];
	let index = 0;
	for (const group of models) {
		const visible: VisibleModel[] = [];
		for (const model of group.models) {
			if ((only && !only.has(model.id)) || !matchesQuery(query, group.provider, model.name, model.id)) {
				continue;
			}
			visible.push({ model, index });
			index += 1;
		}
		if (visible.length > 0) {
			result.push({ provider: group.provider, models: visible });
		}
	}
	return result;
}

/** The favorites view: the starred models that are available, and the selected one; undefined when none is starred. */
function favoritesFilter(models: readonly ChatModelGroup[], favorites: ReadonlySet<string>, selectedModelId: string | undefined): ReadonlySet<string> | undefined {
	if (!models.some(group => group.models.some(model => favorites.has(model.id)))) {
		return undefined;
	}
	return selectedModelId === undefined ? favorites : new Set([...favorites, selectedModelId]);
}

export function ModelPicker({ models, selectedModelId, quota, onRefreshQuota, onSelectModel, favorites, unavailableFavorites, onSetFavorite, signIn, onSignIn }: ModelPickerProps) {
	const instanceId = useId();
	const [open, setOpen] = useState(false);
	const [placement, setPlacement] = useState<"above" | "below">("above");
	const [query, setQuery] = useState("");
	const [highlight, setHighlight] = useState(0);
	const [showAll, setShowAll] = useState(false);
	const [scrollRequest, setScrollRequest] = useState(0);
	const wrapperRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const popupRef = useRef<HTMLDivElement>(null);
	/** The model the highlight follows when a new model or favorites list changes the rows under it. */
	const highlightIdRef = useRef<string | undefined>(undefined);
	const close = useCallback(() => setOpen(false), []);
	const requestScroll = useCallback(() => setScrollRequest(value => value + 1), []);
	const closeAndFocus = useCallback(() => {
		setOpen(false);
		triggerRef.current?.focus();
	}, []);
	useDismiss(wrapperRef, open, close);
	useKeepInView(popupRef, open);

	const favoriteSet = useMemo(() => new Set(favorites ?? []), [favorites]);
	const favoritesOnly = useMemo(() => favoritesFilter(models, favoriteSet, selectedModelId), [models, favoriteSet, selectedModelId]);
	// The picker opens on the favorites; a search or "All" lists every model.
	const only = !showAll && !query ? favoritesOnly : undefined;
	const groups = useMemo<VisibleGroup[]>(() => visibleGroups(models, query, only), [models, query, only]);
	const total = useMemo(() => models.reduce((count, group) => count + group.models.length, 0), [models]);
	// Providers the favorites view hides completely, for example one connected after the stars were set.
	const unstarredProviders = useMemo(() => favoritesOnly
		? models.filter(group => !group.models.some(model => favoritesOnly.has(model.id))).map(group => group.provider)
		: [], [models, favoritesOnly]);

	const flat = useMemo(() => groups.flatMap(group => group.models.map(entry => entry.model)), [groups]);

	const selected = useMemo(() => {
		for (const group of models) {
			const model = group.models.find(candidate => candidate.id === selectedModelId);
			if (model) {
				return { model, provider: group.provider };
			}
		}
		return undefined;
	}, [models, selectedModelId]);

	const listId = `${instanceId}-list`;
	const optionId = (index: number) => `${instanceId}-option-${index}`;
	const active = flat[highlight];

	/** Puts the keys into the search; a touch screen would raise its keyboard over the list, so there the list keeps them. */
	const focusKeys = () => (touchScreen() ? popupRef : searchRef).current?.focus({ preventScroll: true });
	useEffect(() => {
		if (open) {
			focusKeys();
		}
	}, [open]);

	// Scroll on explicit navigation only: a new models or favorites list must not pull the open list back.
	useEffect(() => {
		if (!open || scrollRequest === 0) {
			return;
		}
		document.getElementById(optionId(highlight))?.scrollIntoView({ block: "nearest" });
	}, [scrollRequest]);

	// A new list replaces every model object; keep the highlight on the same model, clamping it if that model is gone.
	useEffect(() => {
		if (!open) {
			return;
		}
		const wantedId = highlightIdRef.current;
		const found = wantedId === undefined ? -1 : flat.findIndex(model => model.id === wantedId);
		const next = found >= 0 ? found : Math.min(highlight, Math.max(flat.length - 1, 0));
		highlightIdRef.current = flat[next]?.id;
		if (next !== highlight) {
			setHighlight(next);
		}
	}, [flat]);

	const openPopup = () => {
		const entries = visibleGroups(models, "", favoritesOnly).flatMap(group => group.models.map(entry => entry.model));
		const selectedIndex = entries.findIndex(model => model.id === selectedModelId);
		const index = selectedIndex >= 0 ? selectedIndex : 0;
		highlightIdRef.current = entries[index]?.id;
		setQuery("");
		setShowAll(false);
		setHighlight(index);
		setPlacement(popupPlacement(triggerRef.current));
		setOpen(true);
		requestScroll();
		onRefreshQuota?.();
	};

	useEffect(() => {
		const openFromNotice = () => openPopup();
		window.addEventListener(OPEN_MODEL_PICKER_EVENT, openFromNotice);
		return () => window.removeEventListener(OPEN_MODEL_PICKER_EVENT, openFromNotice);
	}, [models, selectedModelId, onRefreshQuota, favoritesOnly]);

	/** Switches between the favorites and every model, keeping the selected model highlighted. */
	const switchView = (next: boolean) => {
		const entries = visibleGroups(models, "", next ? undefined : favoritesOnly).flatMap(group => group.models.map(entry => entry.model));
		const selectedIndex = entries.findIndex(model => model.id === selectedModelId);
		const index = selectedIndex >= 0 ? selectedIndex : 0;
		highlightIdRef.current = entries[index]?.id;
		setShowAll(next);
		setHighlight(index);
		requestScroll();
		focusKeys();
	};

	/**
	 * Stars or unstars a model. Starring the first one makes the favorites view appear, so the list stays on All
	 * instead of suddenly shrinking while it is open.
	 */
	const toggleFavorite = (modelId: string, favorite: boolean) => {
		if (!onSetFavorite) {
			return;
		}
		if (favorite && !favoritesOnly) {
			setShowAll(true);
		}
		onSetFavorite(modelId, favorite);
	};

	const choose = (modelId: string) => {
		onSelectModel(modelId);
		setOpen(false);
		triggerRef.current?.focus();
	};

	const moveHighlight = (delta: number) => {
		if (flat.length === 0) {
			highlightIdRef.current = undefined;
			setHighlight(0);
			return;
		}
		const base = Math.min(Math.max(highlight, 0), flat.length - 1);
		const next = (base + delta + flat.length) % flat.length;
		highlightIdRef.current = flat[next]?.id;
		setHighlight(next);
		requestScroll();
	};

	/** Filters by a new search text; keeps the same model highlighted when it still matches. */
	const updateQuery = (value: string) => {
		const entries = visibleGroups(models, value, !showAll && !value ? favoritesOnly : undefined)
			.flatMap(group => group.models.map(entry => entry.model));
		const wantedId = highlightIdRef.current;
		const found = wantedId === undefined ? -1 : entries.findIndex(model => model.id === wantedId);
		const next = found >= 0 ? found : Math.min(highlight, Math.max(entries.length - 1, 0));
		highlightIdRef.current = entries[next]?.id;
		setQuery(value);
		setHighlight(next);
		requestScroll();
	};

	const onSearchKeyDown = (event: KeyboardEvent) => {
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "d") {
			const entry = flat[highlight];
			if (entry && onSetFavorite) {
				event.preventDefault();
				toggleFavorite(entry.id, !favoriteSet.has(entry.id));
			}
			return;
		}
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				moveHighlight(1);
				break;
			case "ArrowUp":
				event.preventDefault();
				moveHighlight(-1);
				break;
			case "Enter": {
				event.preventDefault();
				const entry = flat[highlight];
				if (entry) {
					choose(entry.id);
				}
				break;
			}
			default:
				break;
		}
	};

	const onPopupKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.preventDefault();
			closeAndFocus();
			return;
		}
		if (event.key !== "Tab") {
			return;
		}
		// Tab and Shift+Tab wrap inside the open list, so the stars stay reachable without closing it.
		const focusable = Array.from(popupRef.current?.querySelectorAll<HTMLElement>("input:not(:disabled), button:not(:disabled), [tabindex]") ?? [])
			.filter(element => element.tabIndex >= 0 && element.offsetParent !== null);
		if (focusable.length === 0) {
			return;
		}
		const first = focusable[0];
		const last = focusable[focusable.length - 1];
		if (event.shiftKey && (document.activeElement === first || !popupRef.current?.contains(document.activeElement))) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && (document.activeElement === last || !popupRef.current?.contains(document.activeElement))) {
			event.preventDefault();
			first.focus();
		}
	};

	// The provider is worth its width only when another one offers a model of the same name.
	const ambiguous = selected !== undefined
		&& models.some(group => group.provider !== selected.provider && group.models.some(model => model.name === selected.model.name));

	return (
		<div class="picker model-picker" ref={wrapperRef}>
			<button
				type="button"
				ref={triggerRef}
				class="picker-trigger"
				aria-haspopup="listbox"
				aria-expanded={open}
				title={selected ? `${selected.model.name} · ${selected.provider}` : "Select model"}
				onClick={() => (open ? setOpen(false) : openPopup())}
			>
				<span class="picker-trigger-name">{selected?.model.name ?? "Select model"}</span>
				{selected && ambiguous ? <span class="picker-trigger-provider">· {selected.provider}</span> : null}
			</button>
			{open ? (
				<div ref={popupRef} class={`picker-popup model-popup picker-popup-${placement}`} tabIndex={-1} onKeyDown={onPopupKeyDown}>
					<PopupHead title="Model" onClose={closeAndFocus} />
					<input
						ref={searchRef}
						class="picker-search"
						type="text"
						autocomplete="off"
						spellcheck={false}
						placeholder="Search models…"
						aria-label="Search models"
						role="combobox"
						aria-expanded="true"
						aria-controls={listId}
						aria-autocomplete="list"
						aria-activedescendant={active ? optionId(highlight) : undefined}
						value={query}
						onInput={event => updateQuery(event.currentTarget.value)}
						onKeyDown={onSearchKeyDown}
					/>
					{favoritesOnly && !query ? (
						<div class="picker-views" role="group" aria-label="Models to list">
							{[false, true].map(all => (
								<button
									type="button"
									key={all ? "all" : "starred"}
									class="picker-view"
									aria-pressed={showAll === all}
									// Keeps the focus, and with it the arrow keys, in the search field.
									onMouseDown={event => event.preventDefault()}
									onClick={() => switchView(all)}
								>
									{all ? `All ${total}` : "Starred"}
								</button>
							))}
						</div>
					) : null}
					<div id={listId} class="picker-list" role="listbox" aria-label="Models">
						{groups.map(group => {
							const quotaEntry = quota?.find(candidate => candidate.provider === group.provider);
							const now = Date.now();
							const summary = quotaEntry ? formatQuotaSummary(quotaEntry, now) : "";
							const quotaWindow = quotaEntry ? displayedQuotaWindow(quotaEntry, now) : undefined;
							const exhausted = quotaEntry ? exhaustedWindow(quotaEntry, now) : undefined;
							const note = quotaEntry && exhausted ? formatQuotaExhausted(quotaEntry, now) : undefined;
							return (
								<div
									class={`picker-group${exhausted ? " picker-group-exhausted" : ""}`}
									role="group"
									aria-label={group.provider}
									key={group.provider}
								>
									<div class="picker-group-label">
										<span class="picker-group-name">{group.provider}</span>
										{quotaEntry && summary
											? (
												<span class={`picker-group-quota quota-${quotaSeverity(quotaEntry, now)}`} title={formatQuotaTitle(quotaEntry)}>
													{quotaWindow ? (
														<span class="quota-mini" aria-hidden="true">
															<span class={`quota-bar-fill quota-${quotaSeverity(quotaEntry, now)}`} style={{ width: `${Math.max(0, Math.min(100, quotaWindow.percent))}%` }} />
														</span>
													) : null}
													{summary}
												</span>
											)
											: null}
									</div>
									{note ? <div class="picker-group-note">{note}</div> : null}
									{group.models.map(entry => (
										<div
											key={entry.model.id}
											id={optionId(entry.index)}
											class={`picker-option${entry.index === highlight ? " picker-option-active" : ""}`}
											role="option"
											aria-selected={entry.model.id === selectedModelId}
											onClick={() => choose(entry.model.id)}
										>
											<span class="picker-option-name">{entry.model.name}</span>
											{entry.model.maxInputTokens > 0
												? <span class="picker-option-window" title="Context window">{formatTokens(entry.model.maxInputTokens + (entry.model.maxOutputTokens ?? 0))}</span>
												: null}
											{onSetFavorite ? (
												<FavoriteStar
													name={entry.model.name}
													favorite={favoriteSet.has(entry.model.id)}
													onToggle={favorite => toggleFavorite(entry.model.id, favorite)}
												/>
											) : null}
											<span class="picker-option-check" aria-hidden="true">{entry.model.id === selectedModelId ? <Icon name="check" /> : null}</span>
										</div>
									))}
								</div>
							);
						})}
						{flat.length === 0 ? <div class="picker-empty">No models match</div> : null}
						{!query && onSetFavorite && unavailableFavorites && unavailableFavorites.length > 0 ? (
							// Not part of the arrow-key list: these rows cannot be chosen until their provider lists them again.
							<div class="picker-group picker-group-unavailable" role="group" aria-label="Starred, unavailable now">
								<div class="picker-group-label">
									<span class="picker-group-name">Starred, unavailable now</span>
								</div>
								{unavailableFavorites.map(entry => (
									<div
										key={entry.id}
										class="picker-option picker-option-unavailable"
										role="option"
										aria-selected={false}
										aria-disabled="true"
										title={`${entry.name}${entry.provider ? ` · ${entry.provider}` : ""}: its provider does not list it right now (signed out, limit or a failed check).`}
									>
										<span class="picker-option-name">{entry.name}</span>
										{entry.provider ? <span class="picker-option-provider">{entry.provider}</span> : null}
										<FavoriteStar name={entry.name} favorite={true} onToggle={favorite => toggleFavorite(entry.id, favorite)} />
										<span class="picker-option-check" aria-hidden="true"></span>
									</div>
								))}
							</div>
						) : null}
					</div>
					{favoritesOnly && !query && !showAll && unstarredProviders.length > 0 ? (
						<div class="picker-hint picker-unstarred" title={unstarredProviders.join(", ")}>
							No starred models: {unstarredProviders.slice(0, 4).join(" · ")}
							{unstarredProviders.length > 4 ? ` +${unstarredProviders.length - 4}` : ""}
						</div>
					) : null}
					{!favoritesOnly && onSetFavorite && !query ? (
						<div class="picker-hint">Star models and the picker opens on them.</div>
					) : null}
					{signIn && signIn.length > 0 && onSignIn ? (
						<div class="picker-signin">
							{signIn.map(offer => (
								<button
									type="button"
									key={offer.provider}
									class="picker-signin-button"
									title={offer.detail}
									onClick={() => {
										setOpen(false);
										onSignIn(offer.provider);
									}}
								>
									{offer.label}
								</button>
							))}
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

interface FavoriteStarProps {
	name: string;
	favorite: boolean;
	onToggle: (favorite: boolean) => void;
}

/** The star of a model row: a click stars or unstars the model without choosing it. */
function FavoriteStar({ name, favorite, onToggle }: FavoriteStarProps) {
	return (
		<button
			type="button"
			tabIndex={0}
			class={`picker-option-star${favorite ? " picker-option-star-on" : ""}`}
			aria-pressed={favorite}
			aria-label={favorite ? `Remove ${name} from favorites` : `Add ${name} to favorites`}
			title={favorite ? "Remove from favorites (Ctrl+D)" : "Add to favorites (Ctrl+D)"}
			// Keeps the focus, and with it the arrow keys, in the search field.
			onMouseDown={event => event.preventDefault()}
			onClick={event => {
				event.stopPropagation();
				onToggle(!favorite);
			}}
		>
			<Icon name="star" filled={favorite} />
		</button>
	);
}
