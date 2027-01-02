/**
 * Tells the host which colours the client shows at its top and bottom edge, so the page can give the phone's
 * system bars the same: the theme, a plugin's colours, the list, a chat and a file differ.
 */
import type { SubHarnessHost } from "./host";

/** Screens slide in for 180 ms; the edge is looked at again after that. */
const SETTLED_MS = 260;

let check: (() => void) | undefined;

/** Looks at the edges again soon; cheap to call after every render. */
export function checkBarColors(): void {
	check?.();
}

/** The colour seen at a point: the backgrounds under it down to the first opaque one, painted over each other. */
function colorAt(canvas: CanvasRenderingContext2D, x: number, y: number): string | undefined {
	const layers: string[] = [];
	for (let element = document.elementFromPoint(x, y); element; element = element.parentElement) {
		layers.push(getComputedStyle(element).backgroundColor);
	}
	canvas.clearRect(0, 0, 1, 1);
	for (const layer of layers.reverse()) {
		canvas.fillStyle = layer;
		canvas.fillRect(0, 0, 1, 1);
	}
	const [red, green, blue, alpha] = canvas.getImageData(0, 0, 1, 1).data;
	return alpha === 255 ? `rgb(${red}, ${green}, ${blue})` : undefined;
}

export function watchBarColors(host: SubHarnessHost): void {
	const canvas = typeof host.setBarColors === "function" ? document.createElement("canvas").getContext("2d", { willReadFrequently: true }) : null;
	if (!canvas) {
		return;
	}
	let frame: number | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let last = "";
	const report = (): void => {
		const middle = window.innerWidth / 2;
		const top = colorAt(canvas, middle, 1);
		const bottom = colorAt(canvas, middle, window.innerHeight - 2);
		// A hidden or not yet laid out page has no edges.
		if (!top || !bottom || last === `${top} ${bottom}`) {
			return;
		}
		last = `${top} ${bottom}`;
		try {
			host.setBarColors?.({ top, bottom });
		} catch {
			// The host's bars are its own matter.
		}
	};
	check = () => {
		frame ??= requestAnimationFrame(() => {
			frame = undefined;
			report();
		});
		clearTimeout(timer);
		timer = setTimeout(report, SETTLED_MS);
	};
	const theme = new MutationObserver(() => check?.());
	theme.observe(document.documentElement, { attributes: true });
	theme.observe(document.body, { attributes: true });
	window.addEventListener("resize", () => check?.());
	// Sheets of the chat open and close over the bottom edge without a render of the shell.
	for (const type of ["click", "pointerup", "keyup", "animationend"]) {
		document.addEventListener(type, () => check?.(), { capture: true, passive: true });
	}
	check();
}
