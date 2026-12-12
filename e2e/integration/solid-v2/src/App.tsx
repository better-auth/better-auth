import {
	createMemo,
	Errored,
	isPending,
	Loading,
	onSettled,
	refresh,
	Show,
} from "solid-js";
import { client } from "./lib/auth-client";
import { getServerSession } from "./lib/session";

/**
 * Reads the session without a server value: only the browser knows the
 * answer, so the server renders the `<Loading>` fallback.
 */
function BrowserSession() {
	const session = client.useSession();
	return (
		<Errored fallback={<p data-testid="browser-session-error">Failed</p>}>
			<Loading fallback={<p>Loading browser session…</p>}>
				<p data-testid="browser-session">
					{session()?.user.name ?? "Browser signed out"}
				</p>
			</Loading>
		</Errored>
	);
}

export default function App() {
	const serverSession = createMemo(() => getServerSession());
	const session = client.useSession(serverSession);
	onSettled(() => {
		window.client = client;
		window.refreshSession = async () =>
			(await refresh(session))?.user.name ?? null;
	});
	return (
		<main>
			<Errored fallback={<p role="alert">Session failed</p>}>
				<Loading fallback={<p>Loading session…</p>}>
					<Show when={session()} fallback={<a href="/sign-in">Sign in</a>}>
						{(current) => <h1>Signed in as {current().user.name}</h1>}
					</Show>
					<p data-testid="session-pending">
						{isPending(() => session()) ? "Refreshing" : "Settled"}
					</p>
				</Loading>
			</Errored>
			<BrowserSession />
			<p>Ready</p>
		</main>
	);
}
