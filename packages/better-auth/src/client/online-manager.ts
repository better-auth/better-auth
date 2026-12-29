export type OnlineListener = (online: boolean) => void;

export const kOnlineManager = Symbol.for("better-auth:online-manager");

export interface OnlineManager {
	setOnline(online: boolean): void;
	isOnline: boolean;

	subscribe(listener: OnlineListener): () => void;
	setup(): () => void;
}

class WindowOnlineManager implements OnlineManager {
	listeners = new Set<OnlineListener>();
	// Runtimes such as React Native define navigator without onLine.
	isOnline = globalThis.navigator?.onLine ?? true;
	activeSetups = 0;

	subscribe(listener: OnlineListener) {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	setOnline(online: boolean) {
		this.isOnline = online;
		this.listeners.forEach((listener) => listener(online));
	}

	setup() {
		if (
			typeof window === "undefined" ||
			typeof window.addEventListener === "undefined"
		) {
			return () => {};
		}

		// Events are missed while no client is mounted, so resample without
		// notifying listeners. Mounted clients' listeners keep the state current.
		const online = globalThis.navigator?.onLine;
		if (this.activeSetups === 0 && typeof online === "boolean") {
			this.isOnline = online;
		}
		this.activeSetups++;

		// Cleanup can run after a test environment has removed this global.
		const target = window;
		const onOnline = () => this.setOnline(true);
		const onOffline = () => this.setOnline(false);

		target.addEventListener("online", onOnline, false);
		target.addEventListener("offline", onOffline, false);

		let active = true;
		return () => {
			if (!active) return;
			active = false;
			this.activeSetups--;
			target.removeEventListener("online", onOnline, false);
			target.removeEventListener("offline", onOffline, false);
		};
	}
}

export function getGlobalOnlineManager() {
	if (!(globalThis as any)[kOnlineManager]) {
		(globalThis as any)[kOnlineManager] = new WindowOnlineManager();
	}
	return (globalThis as any)[kOnlineManager] as OnlineManager;
}
