import { useCallback, useRef, useState } from "preact/hooks";
import type { ChatProviderQuota, ChatSignInOffer } from "../shared/protocol";
import { displayedQuotaWindow, formatQuotaChip, formatQuotaTitle, formatReset, quotaLevel, quotaSeverity } from "./format";
import { popupPlacement, useDismiss, useKeepInView } from "./popup";
import { PopupHead } from "./popup-head";

interface QuotaIndicatorProps {
	quota: ChatProviderQuota[];
	provider: string | undefined;
	/** Asks the host for fresh numbers; sent whenever the popup opens. */
	onRefresh: () => void;
	/** Accounts without a working sign-in: listed below the limits, so none is silently missing. */
	signIn?: ChatSignInOffer[];
	onSignIn?: (provider: string) => void;
}

/** A sign-in that ends sooner than this is announced with its account's limits. */
const SIGN_IN_NOTICE_MS = 24 * 60 * 60_000;

export function QuotaIndicator({ quota, provider, onRefresh, signIn, onSignIn }: QuotaIndicatorProps) {
	const [open, setOpen] = useState(false);
	const [placement, setPlacement] = useState<"above" | "below">("above");
	const wrapperRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popupRef = useRef<HTMLDivElement>(null);
	const close = useCallback(() => setOpen(false), []);
	const closeAndFocus = useCallback(() => {
		setOpen(false);
		triggerRef.current?.focus();
	}, []);
	useDismiss(wrapperRef, open, close);
	useKeepInView(popupRef, open);

	const current = provider === undefined ? undefined : quota.find(entry => entry.provider === provider);
	const now = Date.now();
	const chip = current ? formatQuotaChip(current, now) : "";
	if (!current || !chip) {
		return null;
	}
	const shown = displayedQuotaWindow(current, now);
	const severity = quotaSeverity(current, now);

	// The provider of the chat's model comes first.
	const entries = [current, ...quota.filter(entry => entry !== current)];
	const signedOut = onSignIn ? (signIn ?? []).filter(offer => offer.account !== undefined) : [];

	const openPopup = () => {
		setPlacement(popupPlacement(triggerRef.current));
		setOpen(true);
		onRefresh();
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key !== "Escape") {
			return;
		}
		event.preventDefault();
		closeAndFocus();
	};

	return (
		<div class="picker quota-picker" ref={wrapperRef} onKeyDown={onKeyDown}>
			<button
				type="button"
				ref={triggerRef}
				class={`quota-chip quota-${severity}`}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-label={formatQuotaTitle(current)}
				title={formatQuotaTitle(current)}
				onClick={() => (open ? setOpen(false) : openPopup())}
			>
				{shown ? (
					<span class="quota-mini" aria-hidden="true">
						<span class={`quota-bar-fill quota-${severity}`} style={{ width: `${Math.max(0, Math.min(100, shown.percent))}%` }} />
					</span>
				) : null}
				{/* A narrow composer shows the number only once the limit is near. */}
				<span class={shown && severity === "normal" ? "composer-wide" : "quota-text"}>{chip}</span>
			</button>
			{open ? (
				<div
					ref={popupRef}
					class={`picker-popup quota-popup picker-popup-${placement}`}
					role="dialog"
					aria-label="Provider limits"
					tabIndex={-1}
				>
					<PopupHead title="Limits" onClose={closeAndFocus} />
					{entries.map(entry => (
						<div class="quota-entry" key={entry.provider}>
							<div class="quota-entry-head">
								<span class="quota-provider">{entry.provider}</span>
								{entry.plan ? <span class="quota-plan">{entry.plan}</span> : null}
								{entry === current ? <span class="quota-current">this chat</span> : null}
								{entry.balance ? <span class="quota-balance">{entry.balance}</span> : null}
							</div>
							{entry.signInEndsAt !== undefined && entry.signInEndsAt - now < SIGN_IN_NOTICE_MS
								? <div class="quota-sign-in-ends">Sign-in ends {formatReset(entry.signInEndsAt, now)}</div>
								: null}
							{entry.windows.map(window => (
								<div class="quota-window" key={window.label}>
									<div class="quota-window-head">
										<span class="quota-window-label">{window.label}</span>
										{window.resetsAt !== undefined
											? <span class="quota-resets">resets {formatReset(window.resetsAt, now)}</span>
											: null}
										<span class="quota-window-percent">{Math.round(window.percent)}%</span>
									</div>
									<div class="quota-bar">
										<span
											class={`quota-bar-fill quota-${quotaLevel(window.percent)}`}
											style={{ width: `${Math.max(0, Math.min(100, window.percent))}%` }}
										/>
									</div>
								</div>
							))}
						</div>
					))}
					{signedOut.map(offer => (
						<div class="quota-entry" key={offer.provider}>
							<div class="quota-entry-head">
								<span class="quota-provider">{offer.account}</span>
								<span class="quota-plan">{offer.expired ? "sign-in expired" : "not signed in"}</span>
								<button
									type="button"
									class="picker-signin-button quota-sign-in"
									aria-label={offer.label}
									title={offer.detail}
									onClick={() => {
										setOpen(false);
										onSignIn?.(offer.provider);
									}}
								>
									Sign in
								</button>
							</div>
						</div>
					))}
				</div>
			) : null}
		</div>
	);
}
