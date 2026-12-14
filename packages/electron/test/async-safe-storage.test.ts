import { base64 } from "@better-auth/utils/base64";
import { getTestInstance } from "better-auth/test";
import { afterEach, describe, expect, vi } from "vitest";
import { electronClient } from "../src/client";
import { getSetCookie } from "../src/cookies";
import { electron } from "../src/index";
import { it } from "./utils";

// Electron 46 shape: only the async safeStorage API exists.
const mockElectron = vi.hoisted(() => {
	let readyResolver: (() => void) | null = null;
	let readyPromise = Promise.resolve();

	const electron = {
		ipcMain: { handle: vi.fn() },
		app: {
			userAgentFallback: "test-user-agent",
			whenReady: vi.fn(() => readyPromise),
			setAsDefaultProtocolClient: vi.fn(() => true),
			requestSingleInstanceLock: vi.fn(() => true),
			on: vi.fn(),
			quit: vi.fn(),
		},
		shell: { openExternal: vi.fn() },
		safeStorage: {
			isAsyncEncryptionAvailable: vi.fn(async () => true),
			encryptStringAsync: vi.fn(async (plainText: string) =>
				Buffer.from(`enc:${plainText}`, "utf8"),
			),
			decryptStringAsync: vi.fn(async (encrypted: Buffer) => ({
				result: encrypted.toString("utf8").slice("enc:".length),
				shouldReEncrypt: false,
			})),
		},
		webContents: { getFocusedWebContents: vi.fn(() => null) },
		session: {
			defaultSession: {
				webRequest: {
					onBeforeSendHeaders: vi.fn(),
					onHeadersReceived: vi.fn(),
				},
			},
		},
		net: { fetch: vi.fn() },
		protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
		__deferReady: () => {
			readyPromise = new Promise<void>((resolve) => {
				readyResolver = resolve;
			});
		},
		__resolveReady: () => {
			readyResolver?.();
			readyResolver = null;
		},
		__resetReady: () => {
			readyResolver = null;
			readyPromise = Promise.resolve();
		},
	};

	return { ...electron, default: electron };
});

vi.mock("electron", () => mockElectron);

const encrypt = (json: string) =>
	base64.encode(Buffer.from(`enc:${json}`, "utf8"));
const decrypt = (stored: unknown) =>
	JSON.parse(
		Buffer.from(base64.decode(stored as string))
			.toString("utf8")
			.slice("enc:".length),
	);

function createInstance(backing: Map<string, unknown>) {
	return getTestInstance(
		{
			plugins: [electron()],
			trustedOrigins: ["com.example.app:/"],
		},
		{
			clientOptions: {
				plugins: [
					electronClient({
						signInURL: "http://localhost:3000/sign-in",
						protocol: "com.example.app",
						storage: {
							getItem: (name) => backing.get(name) ?? null,
							setItem: (name, value) => {
								backing.set(name, value);
							},
						},
					}),
				],
			},
		},
	);
}

/**
 * @see https://github.com/better-auth/better-auth/issues/13348
 */
describe("electron client with the async safeStorage API (Electron 46+)", () => {
	afterEach(() => {
		mockElectron.safeStorage.isAsyncEncryptionAvailable.mockImplementation(
			async () => true,
		);
		mockElectron.__resetReady();
		vi.clearAllMocks();
	});

	it("restores a stored session after app ready, and requests wait for it", async ({
		setProcessType,
	}) => {
		setProcessType("browser");
		mockElectron.__deferReady();
		const backing = new Map<string, unknown>();
		const { client, auth, testUser } = await createInstance(backing);

		// A session stored by a previous run of the app.
		const { headers } = await auth.api.signInEmail({
			body: { email: testUser.email, password: testUser.password },
			returnHeaders: true,
		});
		let stored = "{}";
		for (const header of headers.getSetCookie()) {
			stored = getSetCookie(header, stored);
		}
		backing.set("better-auth.cookie", encrypt(stored));

		const pending = client.getSession();
		await Promise.resolve();
		expect(mockElectron.safeStorage.decryptStringAsync).not.toHaveBeenCalled();

		mockElectron.__resolveReady();
		const session = await pending;

		expect(session.data?.user.email).toBe(testUser.email);
		expect(mockElectron.safeStorage.decryptStringAsync).toHaveBeenCalledOnce();
	});

	it("persists a sign-in with encryptStringAsync and clears it on sign-out", async ({
		setProcessType,
	}) => {
		setProcessType("browser");
		const backing = new Map<string, unknown>();
		const { client, testUser } = await createInstance(backing);

		const signIn = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			rememberMe: true,
		});
		expect(signIn.error).toBeNull();
		await vi.waitFor(() =>
			expect(decrypt(backing.get("better-auth.cookie"))).toHaveProperty(
				"better-auth.session_token",
			),
		);
		expect(mockElectron.safeStorage.encryptStringAsync).toHaveBeenCalled();

		await client.signOut();
		await vi.waitFor(() =>
			expect(decrypt(backing.get("better-auth.cookie"))).toEqual({}),
		);
		expect(client.getCookie()).toBe("");
	});

	it("keeps the session in memory only when async encryption is unavailable", async ({
		setProcessType,
	}) => {
		setProcessType("browser");
		mockElectron.safeStorage.isAsyncEncryptionAvailable.mockImplementation(
			async () => false,
		);
		const backing = new Map<string, unknown>();
		const { client, testUser } = await createInstance(backing);

		const signIn = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			rememberMe: true,
		});
		expect(signIn.error).toBeNull();

		expect(client.getCookie()).toContain("better-auth.session_token=");
		expect(backing.has("better-auth.cookie")).toBe(false);
		expect(mockElectron.safeStorage.encryptStringAsync).not.toHaveBeenCalled();
	});
});
