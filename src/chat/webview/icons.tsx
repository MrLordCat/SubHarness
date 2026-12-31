/** The chat's icon set: 16 px outlines in the text color, so every theme and the Remote client draw them alike. */
const PATHS = {
	"arrow-up": "M8 13V3.5M3.75 7.5L8 3.25l4.25 4.25",
	"arrow-down": "M8 3v9.5M4 8.75l4 4 4-4",
	bolt: "M9 2L3.5 9H8l-1 5 5.5-7H8Z",
	check: "M3.5 8.5l3 3 6-6.75",
	chevron: "M6 4l4 4-4 4",
	circle: "M8 3a5 5 0 1 0 0 10A5 5 0 0 0 8 3Z",
	code: "M5.5 4L2 8l3.5 4M10.5 4L14 8l-3.5 4",
	copy: "M7 5.5h5A1.5 1.5 0 0 1 13.5 7v5a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 12V7A1.5 1.5 0 0 1 7 5.5ZM3.5 10.5A1 1 0 0 1 2.5 9.5V4A1.5 1.5 0 0 1 4 2.5h5.5a1 1 0 0 1 1 1",
	cross: "M4.5 4.5l7 7M11.5 4.5l-7 7",
	dot: "M8 5a3 3 0 1 0 0 6A3 3 0 0 0 8 5Z",
	download: "M8 2.5v7.75M5 7.25l3 3 3-3M3 13h10",
	exclamation: "M8 3.5v5.5M8 12v.1",
	external: "M9.5 3H13v3.5M13 3L7.5 8.5M11.5 9.5V13H3V4.5h3.5",
	file: "M4 2h5l3.5 3.5V14H4ZM9 2v3.5h3.5",
	image: "M3.5 3h9A1.5 1.5 0 0 1 14 4.5v7a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7A1.5 1.5 0 0 1 3.5 3ZM2.5 11.5L6 8l2.5 2.5 2-2 3 3M10.5 6v.1",
	info: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM8 7.5v3.25M8 5.25v.1",
	markdown: "M2.25 11V5L5 8l2.75-3v6M11.75 5v6M9.75 9l2 2 2-2",
	minus: "M4.5 8h7",
	pencil: "M3 13l.6-2.6 7-7a1.4 1.4 0 0 1 2 2l-7 7ZM9.5 4.5l2 2",
	pin: "M6 2.5h4l-.5 4 2 2.5h-7l2-2.5ZM8 9v4.5",
	plug: "M5 2.5v3M11 2.5v3M3.5 5.5h9v1a4.5 4.5 0 0 1-4.5 4.5v2.5M3.5 6.5a4.5 4.5 0 0 0 4.5 4.5",
	retry: "M13 8a5 5 0 1 1-1.5-3.55M13 2.5v3h-3",
	star: "M8 2.2l1.75 3.6 3.95.55-2.87 2.77.7 3.93L8 11.2l-3.53 1.85.7-3.93L2.3 6.35l3.95-.55Z",
	stop: "M5 4h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z",
	sync: "M5 12.5v-9M2.75 5.75L5 3.5l2.25 2.25M11 3.5v9M8.75 10.25L11 12.5l2.25-2.25",
	book: "M2.5 3.5c1.9-.6 3.7-.6 5.5.5v9c-1.8-1.1-3.6-1.1-5.5-.5ZM13.5 3.5c-1.9-.6-3.7-.6-5.5.5v9c1.8-1.1 3.6-1.1 5.5-.5Z",
	text: "M3 4.5h10M3 8h10M3 11.5h6",
	trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5",
	undo: "M3 6h6.5a3.25 3.25 0 0 1 0 6.5H6M5.5 3.5L3 6l2.5 2.5",
	warning: "M8 2.75l6 10.5H2ZM8 6.75v3M8 11.5v.1",
	wrench: "M9.8 4.2a.67.67 0 0 0 0 .93l1.07 1.07a.67.67 0 0 0 .93 0l2.51-2.51a4 4 0 0 1-5.29 5.29l-4.61 4.61a1.41 1.41 0 0 1-2-2l4.61-4.61a4 4 0 0 1 5.29-5.29Z",
	zoom: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9ZM10.5 10.5l3 3M5 7h4M7 5v4",
} as const;

export type IconName = keyof typeof PATHS;

interface IconProps {
	name: IconName;
	size?: number;
	filled?: boolean;
	class?: string;
}

/** Decorative: the control around it carries the accessible name. */
export function Icon({ name, size = 14, filled = false, class: extraClass }: IconProps) {
	return (
		<svg class={`icon${extraClass ? ` ${extraClass}` : ""}`} viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
			<path d={PATHS[name]} fill={filled ? "currentColor" : "none"} stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
		</svg>
	);
}

/** Points right when closed and turns down when open; inside a <details> summary the open state comes from CSS. */
export function Chevron({ open = false, class: extraClass }: { open?: boolean; class?: string }) {
	return <Icon name="chevron" size={12} class={`chevron${open ? " chevron-open" : ""}${extraClass ? ` ${extraClass}` : ""}`} />;
}

/** The reasoning level as signal bars, 0 to 4; undefined (the model decides) dims all of them. */
export function LevelBars({ level }: { level: number | undefined }) {
	return (
		<svg class="icon level-bars" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
			{[4, 7, 10, 13].map((height, index) => (
				<rect key={height} class={level === undefined ? "level-auto" : index < level ? "level-on" : "level-off"} x={1.25 + index * 3.6} y={14.5 - height} width="2.6" height={height} rx="0.9" />
			))}
		</svg>
	);
}

/** The share of the model window the last request took. */
export function ContextRing({ fraction }: { fraction: number }) {
	const share = Math.max(0, Math.min(1, fraction));
	return (
		<svg class={`context-ring${share >= 0.8 ? " context-ring-high" : ""}`} viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
			<circle class="context-ring-track" cx="8" cy="8" r="6" />
			<circle class="context-ring-value" cx="8" cy="8" r="6" pathLength="100" stroke-dasharray="100" stroke-dashoffset={100 - share * 100} />
		</svg>
	);
}
