/**
 * Draws a plugin's own layout: HTML, SVG and CSS with places for live values, and no script. The chat page holds
 * approvals and, in Remote, the device's keys, so nothing a plugin sends may run there or load anything from
 * elsewhere. The markup is rebuilt from a list of known tags and attributes, the styles stay in a shadow root, and
 * what a plugin computes is computed on the computer it runs on.
 *
 * Values: `{{path}}` or `{{path|format}}` in text and attributes, `data-if`, `data-each`, `data-action` on a button,
 * and two drawn elements, `<sh-spark values="path">` and `<sh-bar value="path">`.
 */
import {
	LAYOUT_COMMON_ATTRIBUTES, LAYOUT_HTML_ATTRIBUTES, LAYOUT_HTML_TAGS, LAYOUT_LIMITS, LAYOUT_SVG_ATTRIBUTES, LAYOUT_SVG_TAGS, loadsAddress, outerRule,
} from "../../plugins/layout-rules";

export interface PluginLayout {
	html: string;
	css?: string;
}

export type PluginData = Readonly<Record<string, unknown>>;

export interface PluginView {
	/** Fills in new values; the elements stay, so transitions run. */
	update(data: PluginData): void;
	dispose(): void;
	/** What was left out of the layout, for the plugin's author. */
	readonly problems: readonly string[];
}

type Scope = PluginData;
type Binding = (scope: Scope) => void;

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** HTML knows no `<sh-bar … />`: unclosed, the element would swallow what follows it. */
const SELF_CLOSED = /<(sh-(?:spark|bar))((?:"[^"]*"|'[^']*'|[^"'>/])*)\/>/g;
const PLACEHOLDER = /\{\{\s*([\w.]+)\s*(?:\|\s*(\w+)\s*)?\}\}/g;
/** Below the plugin's own styles, so a plain layout already looks like the chat. */
const BASE_CSS = `
:host { display: block; font: inherit; color: inherit; }
* { box-sizing: border-box; }
button { font: inherit; color: var(--vscode-button-secondaryForeground, inherit); background: var(--vscode-button-secondaryBackground, transparent); border: 1px solid var(--vscode-widget-border, transparent); border-radius: 4px; padding: 2px 8px; cursor: pointer; }
button:hover { background: var(--vscode-button-secondaryHoverBackground, transparent); }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
sh-spark, sh-bar { display: block; }
sh-spark { height: 24px; color: var(--vscode-charts-green, currentColor); }
sh-spark svg { display: block; width: 100%; height: 100%; overflow: visible; }
sh-spark .line { fill: none; stroke: currentColor; stroke-width: 1.5; vector-effect: non-scaling-stroke; stroke-linejoin: round; }
sh-spark .area { fill: currentColor; opacity: 0.16; stroke: none; }
sh-bar { height: 6px; border-radius: 3px; overflow: hidden; color: var(--vscode-charts-blue, currentColor); background: color-mix(in srgb, currentColor 18%, transparent); }
sh-bar .fill { height: 100%; border-radius: inherit; background: currentColor; transform-origin: 0 50%; transition: transform 0.4s ease; }
`;
const REDUCED_MOTION_CSS = "@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }";

function lookup(scope: Scope, path: string): unknown {
	let value: unknown = scope;
	for (const key of path.split(".")) {
		if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) {
			return undefined;
		}
		value = (value as Record<string, unknown>)[key];
	}
	return value;
}

function finite(value: unknown): number | undefined {
	const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
	return Number.isFinite(number) ? number : undefined;
}

/** `|0`…`|4` decimals, `|percent` of a share, `|bytes`, `|duration` of seconds; an unknown format shows the value as it is. */
export function formatPluginValue(value: unknown, format?: string): string {
	if (value === undefined || value === null) {
		return "–";
	}
	const number = finite(value);
	if (format && number !== undefined) {
		if (/^[0-4]$/.test(format)) {
			return number.toLocaleString("en-US", { minimumFractionDigits: Number(format), maximumFractionDigits: Number(format) });
		}
		if (format === "percent") {
			return `${Math.round(number * 100)}%`;
		}
		if (format === "bytes") {
			const step = Math.min(4, Math.max(0, Math.floor(Math.log2(Math.max(1, Math.abs(number))) / 10)));
			return `${(number / 1024 ** step).toFixed(step === 0 ? 0 : 1)} ${["B", "KB", "MB", "GB", "TB"][step]}`;
		}
		if (format === "duration") {
			const seconds = Math.max(0, Math.floor(number));
			return seconds < 60 ? `${seconds} s` : seconds < 3_600 ? `${Math.floor(seconds / 60)} min` : `${Math.floor(seconds / 3_600)} h ${Math.floor(seconds % 3_600 / 60)} min`;
		}
	}
	return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function fill(template: string, scope: Scope): string {
	return template.replace(PLACEHOLDER, (_match, path: string, format?: string) => formatPluginValue(lookup(scope, path), format));
}

/** Runs `apply` only when the text changed. */
function whenChanged(template: string, apply: (text: string) => void): Binding {
	let last: string | undefined;
	return scope => {
		const text = fill(template, scope);
		if (text !== last) {
			last = text;
			apply(text);
		}
	};
}

class Builder {
	readonly problems: string[] = [];
	private elements = 0;

	constructor(private readonly document: Document, private readonly onAction: (action: string) => void) {}

	problem(text: string): void {
		if (this.problems.length < LAYOUT_LIMITS.problems && !this.problems.includes(text)) {
			this.problems.push(text);
		}
	}

	children(from: Node, to: Node, bindings: Binding[]): void {
		for (const child of [...from.childNodes]) {
			if (child.nodeType === 3) {
				const template = child.nodeValue ?? "";
				const text = this.document.createTextNode(template);
				to.appendChild(text);
				if (template.includes("{{")) {
					bindings.push(whenChanged(template, value => { text.data = value; }));
				}
			} else if (child.nodeType === 1) {
				this.element(child as Element, to, bindings);
			}
		}
	}

	private element(from: Element, to: Node, bindings: Binding[]): void {
		const each = from.getAttribute("data-each");
		const condition = from.getAttribute("data-if");
		if (each !== null) {
			from.removeAttribute("data-each");
			if (condition !== null) {
				from.removeAttribute("data-if");
				this.problem("data-if on an element with data-each is ignored: put it on an element around or inside it.");
			}
			this.each(from, each, to, bindings);
		} else if (condition !== null) {
			from.removeAttribute("data-if");
			this.when(from, condition, to, bindings);
		} else {
			this.plain(from, to, bindings);
		}
	}

	private when(from: Element, condition: string, to: Node, bindings: Binding[]): void {
		const negated = condition.startsWith("!");
		const path = negated ? condition.slice(1) : condition;
		const anchor = to.appendChild(this.document.createComment(""));
		const holder = this.document.createDocumentFragment();
		const inner: Binding[] = [];
		this.element(from, holder, inner);
		const nodes = [...holder.childNodes];
		bindings.push(scope => {
			const value = lookup(scope, path);
			const shown = (Array.isArray(value) ? value.length > 0 : Boolean(value)) !== negated;
			if (!shown) {
				nodes.forEach(node => { node.parentNode?.removeChild(node); });
				return;
			}
			inner.forEach(binding => { binding(scope); });
			if (nodes[0] && nodes[0].parentNode !== anchor.parentNode) {
				anchor.after(...nodes);
			}
		});
	}

	private each(from: Element, path: string, to: Node, bindings: Binding[]): void {
		const anchor = to.appendChild(this.document.createComment(""));
		const rows: Array<{ nodes: ChildNode[]; bindings: Binding[] }> = [];
		bindings.push(scope => {
			const value = lookup(scope, path);
			const items = Array.isArray(value) ? value.slice(0, LAYOUT_LIMITS.each) as unknown[] : [];
			for (const row of rows.splice(items.length)) {
				row.nodes.forEach(node => { node.remove(); });
			}
			items.forEach((item, index) => {
				let row = rows[index];
				if (!row) {
					const holder = this.document.createDocumentFragment();
					row = { nodes: [], bindings: [] };
					this.element(from.cloneNode(true) as Element, holder, row.bindings);
					row.nodes = [...holder.childNodes];
					(rows[index - 1]?.nodes.at(-1) ?? anchor).after(...row.nodes);
					rows.push(row);
				}
				row.bindings.forEach(binding => { binding({ ...scope, item, index }); });
			});
		});
	}

	private plain(from: Element, to: Node, bindings: Binding[]): void {
		const tag = from.localName;
		if (tag === "sh-spark" || tag === "sh-bar") {
			this.drawn(from, tag, to, bindings);
			return;
		}
		const svg = from.namespaceURI === SVG_NAMESPACE;
		if (!(svg ? LAYOUT_SVG_TAGS : LAYOUT_HTML_TAGS).has(tag)) {
			this.problem(`<${tag}> is not available in a plugin layout.`);
			return;
		}
		if (++this.elements > LAYOUT_LIMITS.elements) {
			this.problem(`The layout has more than ${LAYOUT_LIMITS.elements} elements; the rest is left out.`);
			return;
		}
		const element = this.document.createElementNS(svg ? SVG_NAMESPACE : HTML_NAMESPACE, tag) as HTMLElement | SVGElement;
		for (const { name, value } of [...from.attributes]) {
			this.attribute(element, name, value, svg, bindings);
		}
		this.children(from, element, bindings);
		to.appendChild(element);
	}

	private attribute(element: HTMLElement | SVGElement, name: string, value: string, svg: boolean, bindings: Binding[]): void {
		if (name === "data-action" && element.localName === "button") {
			(element as HTMLButtonElement).type = "button";
			element.addEventListener("click", () => this.onAction(value));
			return;
		}
		if (name === "style") {
			// Set through the object model: the page's content policy refuses style attributes in markup.
			this.bind(value, text => {
				element.style.cssText = text;
				if (loadsAddress(element.style.cssText)) {
					element.style.cssText = "";
					this.problem("A style attribute may not load an address.");
				}
			}, bindings);
			return;
		}
		if (!LAYOUT_COMMON_ATTRIBUTES.test(name) && !(svg ? LAYOUT_SVG_ATTRIBUTES : LAYOUT_HTML_ATTRIBUTES).has(name)) {
			this.problem(`The attribute ${name} is not available on <${element.localName}>.`);
			return;
		}
		this.bind(value, text => {
			if (loadsAddress(text)) {
				this.problem(`The attribute ${name} may not load an address.`);
			} else {
				element.setAttribute(name, text);
			}
		}, bindings);
	}

	private bind(template: string, apply: (text: string) => void, bindings: Binding[]): void {
		if (template.includes("{{")) {
			bindings.push(whenChanged(template, apply));
		} else {
			apply(template);
		}
	}

	private drawn(from: Element, tag: "sh-spark" | "sh-bar", to: Node, bindings: Binding[]): void {
		const element = this.document.createElement(tag);
		for (const { name, value } of [...from.attributes]) {
			if (name === "style" || LAYOUT_COMMON_ATTRIBUTES.test(name)) {
				this.attribute(element, name, value, false, bindings);
			}
		}
		const max = finite(from.getAttribute("max"));
		if (tag === "sh-bar") {
			const path = from.getAttribute("value") ?? "";
			const bar = element.appendChild(this.document.createElement("div"));
			bar.className = "fill";
			bindings.push(scope => {
				const share = Math.min(1, Math.max(0, (finite(lookup(scope, path)) ?? 0) / (max && max > 0 ? max : 1)));
				bar.style.transform = `scaleX(${share.toFixed(4)})`;
			});
		} else {
			const path = from.getAttribute("values") ?? "";
			const svg = element.appendChild(this.document.createElementNS(SVG_NAMESPACE, "svg"));
			svg.setAttribute("viewBox", "0 0 100 100");
			svg.setAttribute("preserveAspectRatio", "none");
			svg.setAttribute("aria-hidden", "true");
			const [area, line] = ["area", "line"].map(name => {
				const shape = svg.appendChild(this.document.createElementNS(SVG_NAMESPACE, "path"));
				shape.setAttribute("class", name);
				return shape;
			});
			bindings.push(scope => {
				const value = lookup(scope, path);
				const points = (Array.isArray(value) ? value : []).slice(-LAYOUT_LIMITS.sparkPoints).map(point => finite(point) ?? 0);
				const top = Math.max(max ?? 0, ...points) || 1;
				const drawn = points.length < 2 ? "" : points.map((point, index) =>
					`${index === 0 ? "M" : "L"}${(index / (points.length - 1) * 100).toFixed(2)} ${(100 - Math.max(0, point) / top * 100).toFixed(2)}`).join("");
				line.setAttribute("d", drawn);
				area.setAttribute("d", drawn ? `${drawn}L100 100L0 100Z` : "");
			});
		}
		to.appendChild(element);
	}
}

function sheetOf(css: string): CSSStyleSheet {
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(css);
	return sheet;
}

/** The plugin's styles without rules that name an address or reach past the layout, as the browser read them. */
function pluginSheet(css: string, builder: Builder): CSSStyleSheet {
	const sheet = sheetOf(css.slice(0, LAYOUT_LIMITS.cssChars));
	for (let index = sheet.cssRules.length - 1; index >= 0; index -= 1) {
		const text = sheet.cssRules[index].cssText;
		if (loadsAddress(text)) {
			sheet.deleteRule(index);
			builder.problem("A style rule that loads an address was left out.");
		} else if (outerRule(text)) {
			sheet.deleteRule(index);
			builder.problem(`A style rule was left out: ${text.slice(0, 60)}`);
		}
	}
	return sheet;
}

/**
 * Shows the layout in `frame`, which has to clip and contain what is in it: a plugin may style its own host element,
 * so the element that keeps it in place is this outer one.
 */
export function mountPluginView(frame: HTMLElement, layout: PluginLayout, onAction: (action: string) => void): PluginView {
	const document = frame.ownerDocument;
	const builder = new Builder(document, onAction);
	const host = frame.appendChild(document.createElement("div"));
	const root = host.attachShadow({ mode: "closed" });
	root.adoptedStyleSheets = [sheetOf(BASE_CSS), pluginSheet(layout.css ?? "", builder), sheetOf(REDUCED_MOTION_CSS)];
	const bindings: Binding[] = [];
	if (layout.html.length > LAYOUT_LIMITS.htmlChars) {
		builder.problem(`The layout is longer than ${LAYOUT_LIMITS.htmlChars.toLocaleString("en-US")} characters.`);
	} else {
		// A parsed document is inert: nothing in it runs or loads before its known parts are copied over. Without
		// the body tag the parser moves a leading <style> to the head, where nobody would report it.
		builder.children(new DOMParser().parseFromString(`<!doctype html><body>${layout.html.replace(SELF_CLOSED, "<$1$2></$1>")}`, "text/html").body, root, bindings);
	}
	return {
		problems: builder.problems,
		update: data => { bindings.forEach(binding => { binding(data); }); },
		dispose: () => { host.remove(); },
	};
}
