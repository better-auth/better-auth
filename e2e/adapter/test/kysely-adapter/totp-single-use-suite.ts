import { createHmac } from "node:crypto";
import type { BetterAuthOptions } from "@better-auth/core";
import { betterAuth } from "better-auth";
import { symmetricDecrypt } from "better-auth/crypto";
import { getMigrations } from "better-auth/db/migration";
import { twoFactor } from "better-auth/plugins/two-factor";
import { expect } from "vitest";

const SECRET = "better-auth-secret-for-totp-single-use-e2e";

/** RFC 4226 HOTP with the plugin's defaults: SHA-1, six digits. */
function hotp(secret: string, step: number) {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(step));
	const mac = createHmac("sha1", secret).update(counter).digest();
	const offset = mac[mac.length - 1]! & 0x0f;
	const value = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
	return value.toString().padStart(6, "0");
}

function cookiesFrom(response: Response) {
	return new Headers({
		cookie: response.headers
			.getSetCookie()
			.map((cookie) => cookie.split(";")[0])
			.join("; "),
	});
}

/**
 * Enrolls a user in TOTP on `database`, then sends one code from several
 * sign-in challenges at once and returns the response statuses.
 */
export async function verifyOneCodeConcurrently(
	database: BetterAuthOptions["database"],
	concurrency: number,
) {
	const options = {
		database,
		secret: SECRET,
		baseURL: "http://localhost:3000",
		emailAndPassword: { enabled: true },
		plugins: [twoFactor()],
	} satisfies BetterAuthOptions;
	await (await getMigrations(options)).runMigrations();
	const auth = betterAuth(options);
	const email = `totp-${crypto.randomUUID()}@example.com`;
	const password = "password-for-totp-e2e";

	const signUp = await auth.api.signUpEmail({
		body: { email, password, name: "TOTP" },
		asResponse: true,
	});
	const session = cookiesFrom(signUp);
	await auth.api.enableTwoFactor({ body: { password }, headers: session });
	const ctx = await auth.$context;
	const user = await ctx.internalAdapter.findUserByEmail(email);
	const row = await ctx.adapter.findOne<{ id: string; secret: string }>({
		model: "twoFactor",
		where: [{ field: "userId", value: user!.user.id }],
	});
	const secret = await symmetricDecrypt({ key: SECRET, data: row!.secret });
	// Start early in a time step so the codes below stay in the window. A timer
	// can wake a few milliseconds before the wall clock reaches its target, so
	// read the clock again after each wait.
	for (
		let elapsed = Date.now() % 30_000;
		elapsed > 20_000;
		elapsed = Date.now() % 30_000
	) {
		await new Promise((resolve) => setTimeout(resolve, 30_000 - elapsed));
	}
	const step = Math.floor(Date.now() / 30_000);

	const enrolled = await auth.api.verifyTOTP({
		body: { code: hotp(secret, step - 1) },
		headers: session,
		asResponse: true,
	});
	expect(enrolled.status).toBe(200);

	const challenges = await Promise.all(
		Array.from({ length: concurrency }, async () =>
			cookiesFrom(
				await auth.api.signInEmail({
					body: { email, password },
					asResponse: true,
				}),
			),
		),
	);
	const code = hotp(secret, step);
	const responses = await Promise.all(
		challenges.map((headers) =>
			auth.api.verifyTOTP({ body: { code }, headers, asResponse: true }),
		),
	);
	return {
		statuses: responses.map((response) => response.status),
		twoFactorId: row!.id,
		step,
	};
}
