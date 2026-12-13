// cspell:ignore cbor
import { createHash, KeyObject, sign, webcrypto } from "node:crypto";

type CborValue = number | string | Uint8Array | Map<number | string, CborValue>;

function cborHeader(major: number, length: number) {
	if (length < 24) return [(major << 5) | length];
	if (length < 0x100) return [(major << 5) | 24, length];
	return [(major << 5) | 25, length >> 8, length & 0xff];
}

function encodeCbor(value: CborValue): number[] {
	if (typeof value === "number") {
		return value >= 0 ? cborHeader(0, value) : cborHeader(1, -1 - value);
	}
	if (typeof value === "string") {
		const bytes = new TextEncoder().encode(value);
		return [...cborHeader(3, bytes.length), ...bytes];
	}
	if (value instanceof Uint8Array) {
		return [...cborHeader(2, value.length), ...value];
	}
	const entries = [...value.entries()].flatMap(([key, entry]) => [
		...encodeCbor(key),
		...encodeCbor(entry),
	]);
	return [...cborHeader(5, value.size), ...entries];
}

const toBase64Url = (bytes: Uint8Array | number[]) =>
	Buffer.from(bytes).toString("base64url");
const fromBase64Url = (value: string) =>
	new Uint8Array(Buffer.from(value, "base64url"));
const sha256 = (data: Uint8Array) =>
	new Uint8Array(createHash("sha256").update(data).digest());

const clientDataJSON = (type: string, challenge: string, origin: string) =>
	new TextEncoder().encode(
		JSON.stringify({ type, challenge, origin, crossOrigin: false }),
	);

/**
 * What the browser and authenticator report for one ceremony: the web origin
 * recorded in the client data, whether the UV flag is set, and optionally an
 * RP ID to hash in place of the authenticator's own.
 */
export type CeremonyOptions = {
	origin: string;
	userVerified: boolean;
	rpID?: string | undefined;
};

const ecdsaAlgorithms = {
	ES256: {
		namedCurve: "P-256",
		coseAlgorithm: -7,
		coseCurve: 1,
		hash: "sha256",
	},
	ES384: {
		namedCurve: "P-384",
		coseAlgorithm: -35,
		coseCurve: 2,
		hash: "sha384",
	},
	ES512: {
		namedCurve: "P-521",
		coseAlgorithm: -36,
		coseCurve: 3,
		hash: "sha512",
	},
};

/**
 * A software authenticator for one credential under `rpID`. It produces
 * structurally valid `none` attestations and ECDSA assertions (WebAuthn L3
 * 7.1 and 7.2), with a counter that increases on every assertion.
 */
export async function createAuthenticator(
	rpID: string,
	algorithm: keyof typeof ecdsaAlgorithms = "ES256",
) {
	const { namedCurve, coseAlgorithm, coseCurve, hash } =
		ecdsaAlgorithms[algorithm];
	const keyPair = await webcrypto.subtle.generateKey(
		{ name: "ECDSA", namedCurve },
		true,
		["sign", "verify"],
	);
	const jwk = await webcrypto.subtle.exportKey("jwk", keyPair.publicKey);
	const credentialId = webcrypto.getRandomValues(new Uint8Array(16));
	const id = toBase64Url(credentialId);
	const rpIdHash = sha256(new TextEncoder().encode(rpID));
	const cosePublicKey = encodeCbor(
		new Map<number, CborValue>([
			[1, 2],
			[3, coseAlgorithm],
			[-1, coseCurve],
			[-2, fromBase64Url(jwk.x!)],
			[-3, fromBase64Url(jwk.y!)],
		]),
	);
	let counter = 0;
	const rpIdHashFor = (ceremony: CeremonyOptions) =>
		ceremony.rpID ? sha256(new TextEncoder().encode(ceremony.rpID)) : rpIdHash;

	const register = (challenge: string, ceremony: CeremonyOptions) => {
		// UP (0x01) and AT (0x40) always set; UV (0x04) only when requested.
		const flags = 0x01 | 0x40 | (ceremony.userVerified ? 0x04 : 0x00);
		const authData = new Uint8Array([
			...rpIdHashFor(ceremony),
			flags,
			0,
			0,
			0,
			0,
			...new Uint8Array(16),
			(credentialId.length >> 8) & 0xff,
			credentialId.length & 0xff,
			...credentialId,
			...cosePublicKey,
		]);
		const attestationObject = encodeCbor(
			new Map<string, CborValue>([
				["fmt", "none"],
				["attStmt", new Map()],
				["authData", authData],
			]),
		);
		return {
			id,
			rawId: id,
			type: "public-key" as const,
			response: {
				clientDataJSON: toBase64Url(
					clientDataJSON("webauthn.create", challenge, ceremony.origin),
				),
				attestationObject: toBase64Url(attestationObject),
				transports: ["internal"],
			},
			clientExtensionResults: {},
			authenticatorAttachment: "platform",
		};
	};

	const assert = (challenge: string, ceremony: CeremonyOptions) => {
		counter += 1;
		const flags = 0x01 | (ceremony.userVerified ? 0x04 : 0x00);
		const authData = new Uint8Array([
			...rpIdHashFor(ceremony),
			flags,
			(counter >>> 24) & 0xff,
			(counter >>> 16) & 0xff,
			(counter >>> 8) & 0xff,
			counter & 0xff,
		]);
		const clientData = clientDataJSON(
			"webauthn.get",
			challenge,
			ceremony.origin,
		);
		const signed = new Uint8Array([...authData, ...sha256(clientData)]);
		const signature = sign(hash, signed, KeyObject.from(keyPair.privateKey));
		return {
			id,
			rawId: id,
			type: "public-key" as const,
			response: {
				clientDataJSON: toBase64Url(clientData),
				authenticatorData: toBase64Url(authData),
				signature: toBase64Url(signature),
			},
			clientExtensionResults: {},
		};
	};

	return { id, register, assert };
}
