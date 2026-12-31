import type { ChatPluginView } from "../shared/protocol";

/**
 * What plugins show in the open chat. It lives beside the chat's own state: live values come several times a second and
 * must redraw their view only.
 */
export class PluginViews {
	private views: ChatPluginView[] = [];
	private readonly listeners = new Set<() => void>();
	private readonly dataListeners = new Map<string, Set<(data: Record<string, unknown>) => void>>();

	/** The list a component got stays the same object until a view opens or closes. */
	list(): readonly ChatPluginView[] {
		return this.views;
	}

	set(views: ChatPluginView[]): void {
		if (views.length === 0 && this.views.length === 0) {
			return;
		}
		// A view that is still here keeps its object, so its drawn layout stays; only its values move on.
		const known = new Map(this.views.map(view => [view.key, view]));
		this.views = views.map(view => {
			const before = known.get(view.key);
			if (!before || before.summary !== view.summary) {
				return view;
			}
			if (view.data) {
				this.receive(view.key, view.data);
			}
			return before;
		});
		this.listeners.forEach(listener => listener());
	}

	receive(key: string, data: Record<string, unknown>): void {
		const view = this.views.find(item => item.key === key);
		if (!view) {
			return;
		}
		const first = view.data === undefined;
		view.data = data;
		this.dataListeners.get(key)?.forEach(listener => listener(data));
		if (first) {
			this.listeners.forEach(listener => listener());
		}
	}

	/** Reports views that open or close. */
	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	};

	/** Reports new values of one view. */
	follow(key: string, listener: (data: Record<string, unknown>) => void): () => void {
		const listeners = this.dataListeners.get(key) ?? new Set();
		listeners.add(listener);
		this.dataListeners.set(key, listeners);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) {
				this.dataListeners.delete(key);
			}
		};
	}
}
