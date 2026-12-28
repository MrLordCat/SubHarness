/** Touch-only shortcuts for the Remote client. Decisions are kept independent of the DOM. */
export type GestureDirection = "pending" | "horizontal" | "vertical";

/** Wait for a clear direction before competing with native scrolling. */
export function gestureDirection(dx: number, dy: number): GestureDirection {
	if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) { return "pending"; }
	if (Math.abs(dx) > Math.abs(dy) * 1.5) { return "horizontal"; }
	if (Math.abs(dy) > Math.abs(dx) * 1.5) { return "vertical"; }
	return "pending";
}

/** Distances and velocity are positive in the desired direction; a cancellation never completes. */
export function gestureCompletes(distance: number, extent: number, fraction: number, velocity: number, cancelled: boolean, minimum = 20): boolean {
	return !cancelled && distance >= minimum && (distance >= extent * fraction || velocity >= 0.6);
}

type Axis = "horizontal" | "vertical";
interface Candidate {
	axis: Axis;
	element?: HTMLElement;
	extent: number;
	fraction: number;
	minimum?: number;
	valid(): boolean;
	complete(): void | Promise<void>;
	progress?(distance: number): void;
	revealList?: HTMLElement;
}
interface Sample { position: number; time: number }

function selectionActive(): boolean {
	const selection = window.getSelection();
	return !!selection && !selection.isCollapsed;
}

function isControl(target: Element): boolean {
	return !!target.closest('input[type="range"], [role="slider"], select, [contenteditable]:not([contenteditable="false"])');
}

function isEditor(target: Element): boolean {
	return !!target.closest("input, textarea, [contenteditable]:not([contenteditable='false'])");
}

/** A drag to the right belongs to a horizontal scroller while it can scroll left. */
function canScrollLeft(target: Element, boundary: Element): boolean {
	for (let item: Element | null = target; item; item = item.parentElement) {
		if (item instanceof HTMLElement && item.scrollLeft > 0 && /^(auto|scroll)$/.test(getComputedStyle(item).overflowX)) { return true; }
		if (item === boundary) { break; }
	}
	return false;
}

function canScrollUp(target: Element, boundary: Element): boolean {
	for (let item: Element | null = target; item; item = item.parentElement) {
		if (item instanceof HTMLElement && item.scrollTop > 0 && /^(auto|scroll)$/.test(getComputedStyle(item).overflowY)) { return true; }
		if (item === boundary) { break; }
	}
	return false;
}

/** Prevent the compatibility click, including when a completed drag has unmounted its target. */
function suppressClick(x: number, y: number): void {
	const click = (event: MouseEvent): void => {
		const source = event as MouseEvent & { pointerType?: string; sourceCapabilities?: { firesTouchEvents: boolean } | null };
		if ((source.pointerType && source.pointerType !== "touch") || (source.sourceCapabilities && !source.sourceCapabilities.firesTouchEvents)) { return; }
		if (event.isTrusted && event.detail !== 0 && Math.abs(event.clientX - x) < 40 && Math.abs(event.clientY - y) < 40) {
			event.preventDefault();
			event.stopImmediatePropagation();
			cleanup();
		}
	};
	const nextTouch = (): void => cleanup();
	const timer = window.setTimeout(() => cleanup(), 700);
	const cleanup = (): void => {
		window.clearTimeout(timer);
		document.removeEventListener("click", click, true);
		document.removeEventListener("touchstart", nextTouch, true);
	};
	document.addEventListener("click", click, true);
	document.addEventListener("touchstart", nextTouch, { capture: true, passive: true });
}

function attachTouch(root: HTMLElement, resolve: (target: Element) => Candidate[]): () => void {
	let start: { id: number; x: number; y: number; candidates: Candidate[] } | undefined;
	let locked: Candidate | undefined;
	let samples: Sample[] = [];
	let lastX = 0;
	let lastY = 0;
	let timer: number | undefined;
	let restoreStyles: (() => void) | undefined;
	let revealed: HTMLElement | undefined;
	let disposed = false;

	const resetVisuals = (): void => {
		if (timer !== undefined) { window.clearTimeout(timer); timer = undefined; }
		restoreStyles?.();
		restoreStyles = undefined;
		revealed?.classList.remove("remote-gesture-back");
		revealed = undefined;
	};
	const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	const beginVisuals = (candidate: Candidate): void => {
		if (candidate.revealList) {
			revealed = candidate.revealList;
			revealed.classList.add("remote-gesture-back");
		}
		if (!candidate.element || reducedMotion()) { return; }
		const element = candidate.element;
		const properties = ["transform", "opacity", "transition", "animation", "will-change"] as const;
		const saved = properties.map(name => ({ name, value: element.style.getPropertyValue(name), priority: element.style.getPropertyPriority(name) }));
		restoreStyles = () => {
			for (const property of saved) {
				if (property.value) { element.style.setProperty(property.name, property.value, property.priority); }
				else { element.style.removeProperty(property.name); }
			}
		};
		element.style.setProperty("animation", "none", "important");
		element.style.setProperty("transition", "none", "important");
		element.style.setProperty("will-change", "transform, opacity");
	};
	const moveVisuals = (candidate: Candidate, distance: number): void => {
		candidate.progress?.(distance);
		if (!candidate.element || reducedMotion()) { return; }
		const amount = Math.max(0, distance);
		candidate.element.style.setProperty("transform", candidate.axis === "horizontal"
			? `translateX(${amount}px)` : `translateY(${amount}px)`, "important");
		if (candidate.axis === "horizontal") {
			candidate.element.style.setProperty("opacity", String(1 - Math.min(amount / candidate.extent, 1) * 0.15), "important");
		}
	};
	const finish = (cancelled: boolean, time: number): void => {
		const candidate = locked;
		const origin = start;
		start = undefined;
		locked = undefined;
		if (!candidate || !origin) { resetVisuals(); return; }
		suppressClick(lastX, lastY);
		const distance = candidate.axis === "horizontal" ? lastX - origin.x : lastY - origin.y;
		const position = candidate.axis === "horizontal" ? lastX : lastY;
		samples.push({ position, time });
		const recent = samples.filter(sample => time - sample.time <= 120);
		const first = recent[0] ?? samples[0];
		const velocity = first ? (position - first.position) / Math.max(1, time - first.time) : 0;
		const complete = gestureCompletes(distance, candidate.extent, candidate.fraction, velocity, cancelled, candidate.minimum);
		const done = (): void => {
			timer = undefined;
			if (complete && !disposed) { void candidate.complete(); }
			else { candidate.progress?.(0); }
			// Preserve the revealed list through the DOM update so it does not replay its entry animation.
			if (complete && revealed && !disposed) {
				const list = revealed;
				revealed = undefined;
				requestAnimationFrame(() => requestAnimationFrame(() => list.classList.remove("remote-gesture-back")));
			}
			resetVisuals();
		};
		if (!candidate.element || reducedMotion() || cancelled) { done(); return; }
		candidate.element.style.setProperty("transition", "transform 180ms cubic-bezier(.2,.8,.2,1), opacity 180ms ease", "important");
		moveVisuals(candidate, complete ? candidate.extent : 0);
		timer = window.setTimeout(done, 180);
	};
	const onStart = (event: TouchEvent): void => {
		if (start) { finish(true, event.timeStamp); return; }
		if (timer !== undefined) { return; }
		if (event.touches.length !== 1 || !(event.target instanceof Element) || selectionActive() || isControl(event.target)) { return; }
		resetVisuals();
		const touch = event.touches[0];
		const candidates = resolve(event.target);
		if (!candidates.length) { return; }
		lastX = touch.clientX;
		lastY = touch.clientY;
		start = { id: touch.identifier, x: lastX, y: lastY, candidates };
		samples = [];
	};
	const onMove = (event: TouchEvent): void => {
		if (!start) { return; }
		if (event.touches.length !== 1 || selectionActive()) { finish(true, event.timeStamp); return; }
		const touch = event.touches[0];
		if (touch.identifier !== start.id) { finish(true, event.timeStamp); return; }
		lastX = touch.clientX;
		lastY = touch.clientY;
		const dx = lastX - start.x;
		const dy = lastY - start.y;
		if (!locked) {
			const direction = gestureDirection(dx, dy);
			if (direction === "pending") { return; }
			locked = start.candidates.find(candidate => candidate.axis === direction
				&& (direction === "horizontal" ? dx > 0 : dy > 0) && candidate.valid());
			if (!locked) { start = undefined; return; }
			beginVisuals(locked);
			samples = [{ position: direction === "horizontal" ? start.x : start.y, time: event.timeStamp }];
		}
		if (event.cancelable) { event.preventDefault(); }
		const position = locked.axis === "horizontal" ? lastX : lastY;
		samples.push({ position, time: event.timeStamp });
		samples = samples.filter(sample => event.timeStamp - sample.time <= 120);
		moveVisuals(locked, locked.axis === "horizontal" ? dx : dy);
	};
	const onEnd = (event: TouchEvent): void => {
		if (!start) { return; }
		const touch = Array.from(event.changedTouches).find(item => item.identifier === start?.id);
		if (touch) { lastX = touch.clientX; lastY = touch.clientY; }
		finish(event.type === "touchcancel" || event.touches.length > 0, event.timeStamp);
	};
	root.addEventListener("touchstart", onStart, { passive: true });
	root.addEventListener("touchmove", onMove, { passive: false });
	root.addEventListener("touchend", onEnd, { passive: true });
	root.addEventListener("touchcancel", onEnd, { passive: true });
	return () => {
		disposed = true;
		if (locked) { suppressClick(lastX, lastY); locked.progress?.(0); }
		start = undefined;
		locked = undefined;
		resetVisuals();
		root.removeEventListener("touchstart", onStart);
		root.removeEventListener("touchmove", onMove);
		root.removeEventListener("touchend", onEnd);
		root.removeEventListener("touchcancel", onEnd);
	};
}

export function attachChatGestures(root: HTMLElement, onBack: () => void, onFileBack: () => void): () => void {
	return attachTouch(root, target => {
		if (window.matchMedia("(min-width: 1024px)").matches) { return []; }
		const image = target.closest<HTMLDialogElement>("dialog.image-viewer[open]");
		if (image) {
			if (image.querySelector(".image-viewer-actual")) { return []; }
			return [{ axis: "vertical", element: image, extent: image.clientHeight, fraction: 0.25,
				valid: () => !image.querySelector(".image-viewer-actual"), complete: () => image.close() }];
		}
		const popup = target.closest<HTMLElement>(".picker-popup");
		if (popup) {
			const head = popup.querySelector(".popup-head");
			if (!head || !popup.closest(".composer") || window.matchMedia("(min-width: 601px)").matches) { return []; }
			const button = head.querySelector<HTMLButtonElement>(".popup-head-close");
			if (!button) { return []; }
			return [{ axis: "vertical", element: popup, extent: popup.clientHeight, fraction: 0.25,
				valid: () => !!target.closest(".popup-head") || !canScrollUp(target, popup), complete: () => button.click() }];
		}
		const file = target.closest<HTMLElement>(".remote-file");
		if (!file && root.querySelector(".picker-popup, dialog.image-viewer[open]")) { return []; }
		const pane = root.closest<HTMLElement>(".remote-split-chat");
		const result: Candidate[] = [];
		if (!isEditor(target) && pane) {
			result.push({ axis: "horizontal", element: file ?? pane, extent: pane.clientWidth, fraction: 0.35,
				valid: () => !canScrollLeft(target, file ?? root),
				complete: file ? onFileBack : onBack,
				...(!file && pane.parentElement ? { revealList: pane.parentElement } : {}) });
		}
		const field = root.querySelector<HTMLTextAreaElement>(".composer textarea:focus");
		if (!file && field && target.closest(".composer") && field.scrollTop <= 0) {
			result.push({ axis: "vertical", extent: 64, fraction: 0.5,
				valid: () => field.scrollTop <= 0 && !canScrollUp(target, root),
				complete: () => field.blur() });
		}
		return result;
	});
}

export function attachListRefresh(root: HTMLElement, refresh: () => Promise<void>): () => void {
	const indicator = root.querySelector<HTMLElement>(".remote-pull-refresh");
	if (!indicator) { return () => {}; }
	let refreshing = false;
	let disposed = false;
	const show = (distance: number): void => {
		if (disposed || refreshing) { return; }
		indicator.style.height = `${Math.min(48, Math.max(0, distance) * 0.6)}px`;
		indicator.setAttribute("aria-hidden", distance > 0 ? "false" : "true");
	};
	const detach = attachTouch(root, target => {
		if (window.matchMedia("(min-width: 1024px)").matches || refreshing || isEditor(target)) { return []; }
		return [{ axis: "vertical", extent: 72, fraction: 1, minimum: 72,
			valid: () => root.scrollTop <= 0 && !canScrollUp(target, root),
			progress: show,
			complete: async () => {
				refreshing = true;
				indicator.style.height = "48px";
				indicator.classList.add("remote-pull-refreshing");
				try { await refresh(); } catch { /* The list keeps its previous state on failure. */ }
				finally {
					refreshing = false;
					if (!disposed) { indicator.classList.remove("remote-pull-refreshing"); show(0); }
				}
			} }];
	});
	return () => {
		detach();
		disposed = true;
		indicator.style.removeProperty("height");
		indicator.classList.remove("remote-pull-refreshing");
		indicator.setAttribute("aria-hidden", "true");
	};
}
