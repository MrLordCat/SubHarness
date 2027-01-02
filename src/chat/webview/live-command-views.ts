import type { ChatLiveCommand } from "../shared/protocol";

/** Running commands of the open chat. Their output comes several times a second, so each redraws its own row only. */
export class LiveCommandViews {
	private readonly commands = new Map<string, ChatLiveCommand>();
	private readonly listeners = new Map<string, Set<() => void>>();

	get(callId: string): ChatLiveCommand | undefined {
		return this.commands.get(callId);
	}

	set(commands: readonly ChatLiveCommand[]): void {
		const gone = [...this.commands.keys()].filter(callId => !commands.some(command => command.callId === callId));
		this.commands.clear();
		commands.forEach(command => this.commands.set(command.callId, command));
		[...gone, ...this.commands.keys()].forEach(callId => this.tell(callId));
	}

	receive(command: ChatLiveCommand): void {
		this.commands.set(command.callId, command);
		this.tell(command.callId);
	}

	follow(callId: string, listener: () => void): () => void {
		const listeners = this.listeners.get(callId) ?? new Set();
		listeners.add(listener);
		this.listeners.set(callId, listeners);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0 && this.listeners.get(callId) === listeners) {
				this.listeners.delete(callId);
			}
		};
	}

	private tell(callId: string): void {
		this.listeners.get(callId)?.forEach(listener => listener());
	}
}
