import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
	collectHydrationErrors,
	runClient,
	setup,
	waitForHydration,
} from "./utils";

const { ref, start, clean } = setup();

async function signIn(request: APIRequestContext) {
	const response = await request.post(`${ref.baseURL}/api/auth/sign-in/email`, {
		data: { email: "test@test.com", password: "password123" },
		headers: { origin: ref.baseURL },
	});
	expect(response.ok()).toBe(true);
}

test.describe("solid-v2", () => {
	test.beforeEach(async () => start());
	test.afterEach(async ({}, testInfo) => clean(testInfo));

	test("renders the signed-out state on the server and keeps it after hydration", async ({
		page,
	}) => {
		const ssrResponse = await page.request.get(ref.baseURL);
		expect(ssrResponse.ok()).toBe(true);
		expect(await ssrResponse.text()).toContain("Sign in");

		const hydrationErrors = collectHydrationErrors(page);
		await page.goto(ref.baseURL);
		await waitForHydration(page);

		await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
		expect(hydrationErrors).toEqual([]);
	});

	test("hydrates the server session without showing the signed-out state", async ({
		page,
	}) => {
		await signIn(page.request);

		const ssrResponse = await page.request.get(ref.baseURL);
		expect(await ssrResponse.text()).toContain(
			"Signed in as <!--$-->Test User",
		);

		// Record whether the signed-out link is ever attached while the page loads.
		await page.addInitScript(() => {
			const flashes: string[] = [];
			Object.assign(window, { signedOutFlashes: flashes });
			new MutationObserver(() => {
				if (document.querySelector('a[href="/sign-in"]')) {
					flashes.push(document.body.innerHTML);
				}
			}).observe(document, { childList: true, subtree: true });
		});
		const hydrationErrors = collectHydrationErrors(page);
		// The server value is only read during server rendering, so the browser
		// must not call the server function again.
		const serverFunctionCalls: string[] = [];
		const sessionRequests: string[] = [];
		page.on("request", (request) => {
			const { pathname } = new URL(request.url());
			if (pathname.startsWith("/_server")) {
				serverFunctionCalls.push(request.url());
			}
			if (pathname === "/api/auth/get-session") {
				sessionRequests.push(request.url());
			}
		});
		const browserSession = page.waitForResponse((response) =>
			response.url().endsWith("/api/auth/get-session"),
		);

		await page.goto(ref.baseURL);
		await waitForHydration(page);
		// The browser follows its own request after hydration; wait for it to land.
		expect(await (await browserSession).json()).toMatchObject({
			user: { name: "Test User" },
		});

		await expect(
			page.getByRole("heading", { name: "Signed in as Test User" }),
		).toBeVisible();
		const flashes = await page.evaluate(
			() =>
				(window as Window & { signedOutFlashes?: string[] }).signedOutFlashes,
		);
		await expect(page.getByTestId("browser-session")).toHaveText("Test User");
		// Claiming the server's answer is not a `refresh()`: one request only.
		expect({
			flashes,
			hydrationErrors,
			serverFunctionCalls,
			sessionRequests: sessionRequests.length,
		}).toEqual({
			flashes: [],
			hydrationErrors: [],
			serverFunctionCalls: [],
			sessionRequests: 1,
		});
	});

	test("renders the Loading fallback on the server without a server value", async ({
		page,
	}) => {
		await signIn(page.request);

		const ssrResponse = await page.request.get(ref.baseURL);
		const html = await ssrResponse.text();
		// The ellipsis is serialized as an entity.
		expect(html).toContain("Loading browser session");
		expect(html).not.toContain("Browser signed out");

		const hydrationErrors = collectHydrationErrors(page);
		await page.goto(ref.baseURL);
		await waitForHydration(page);
		await expect(page.getByTestId("browser-session")).toHaveText("Test User");
		expect(hydrationErrors).toEqual([]);
	});

	test("reaches Errored without a server value when the first browser session request fails", async ({
		page,
	}) => {
		await signIn(page.request);
		await page.route("**/api/auth/get-session*", (route) =>
			route.fulfill({
				status: 500,
				json: { message: "Internal Server Error" },
			}),
		);

		await page.goto(ref.baseURL);
		await waitForHydration(page);

		await expect(page.getByTestId("browser-session-error")).toBeVisible();
		await expect(page.getByTestId("browser-session")).toHaveCount(0);
		// The hook with a server value keeps the server's answer instead.
		await expect(
			page.getByRole("heading", { name: "Signed in as Test User" }),
		).toBeVisible();
	});

	test("refresh(session) re-requests the session once and resolves with it", async ({
		page,
	}) => {
		await signIn(page.request);
		await page.goto(ref.baseURL);
		await waitForHydration(page);
		await expect(page.getByTestId("browser-session")).toHaveText("Test User");

		const sessionRequests: string[] = [];
		page.on("request", (request) => {
			if (new URL(request.url()).pathname === "/api/auth/get-session") {
				sessionRequests.push(request.url());
			}
		});
		const name = await page.evaluate(() => window.refreshSession());

		expect({ name, sessionRequests: sessionRequests.length }).toEqual({
			name: "Test User",
			sessionRequests: 1,
		});
		await expect(page.getByTestId("session-pending")).toHaveText("Settled");
	});

	/**
	 * After hydration the session hook keeps the server's answer when the
	 * browser's first session request fails, instead of reaching `<Errored>`.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/13000
	 */
	test("keeps the server session when the first browser session request fails", async ({
		page,
	}) => {
		await signIn(page.request);
		// Only the browser's request fails; server rendering still reads the session.
		await page.route("**/api/auth/get-session*", (route) =>
			route.fulfill({
				status: 500,
				json: { message: "Internal Server Error" },
			}),
		);

		await page.goto(ref.baseURL);
		await waitForHydration(page);
		// Wait until the failed request has reached the session atom.
		await expect
			.poll(() =>
				runClient(
					page,
					({ client }) => client.$store.atoms.session.get().error?.status,
				),
			)
			.toBe(500);

		await expect(
			page.getByRole("heading", { name: "Signed in as Test User" }),
		).toBeVisible();
		expect(await page.getByRole("alert").count()).toBe(0);
		// The kept answer is settled, not stuck waiting on the failed request.
		await expect(page.getByTestId("session-pending")).toHaveText("Settled");
	});

	test("updates the page when the user signs in and out in the browser", async ({
		page,
	}) => {
		await page.goto(ref.baseURL);
		await waitForHydration(page);
		await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();

		await runClient(page, ({ client }) =>
			client.signIn.email({
				email: "test@test.com",
				password: "password123",
			}),
		);
		await expect(
			page.getByRole("heading", { name: "Signed in as Test User" }),
		).toBeVisible();

		await runClient(page, ({ client }) => client.signOut());
		await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
	});
});
