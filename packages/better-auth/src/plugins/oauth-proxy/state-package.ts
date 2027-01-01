import type { SecretConfig } from "@better-auth/core";
import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { managedNonce, utf8ToBytes } from "@noble/ciphers/utils.js";
import { parseJSON } from "../../client/parser";
import { symmetricDecrypt } from "../../crypto";
import type { StateData } from "../../state";

const COMPACT_PREFIX = "p1.";
const FLAG_RAW = 0x00;
const FLAG_DEFLATE = 0x01;
const MAX_DECOMPRESSED_BYTES = 64 * 1024;
const textDecoder = new TextDecoder();

/**
 * Legacy double-encrypted state package for cross-origin OAuth proxy flow.
 * Retained for decoding in-flight callbacks during rolling deployments.
 */
type LegacyOAuthProxyStatePackage = {
	state: string;
	stateCookie: string;
	isOAuthProxy: boolean;
};

export type DecryptedOAuthProxyState = {
	state: string;
	stateData: StateData;
};

function concatBytes(chunks: Uint8Array[], totalLength: number): Uint8Array {
	const result = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return result;
}

async function deflateRaw(input: Uint8Array): Promise<Uint8Array> {
	const stream = new CompressionStream("deflate-raw");
	const writer = stream.writable.getWriter();
	let writeError: unknown;
	const writePromise = writer
		.write(input.slice())
		.then(() => writer.close())
		.catch((err: unknown) => {
			writeError = err;
		});
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = stream.readable.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	await writePromise;
	if (writeError !== undefined) {
		throw writeError;
	}
	return concatBytes(chunks, total);
}

async function inflateRaw(
	input: Uint8Array,
	maxBytes: number,
): Promise<Uint8Array> {
	const stream = new DecompressionStream("deflate-raw");
	const writer = stream.writable.getWriter();
	let writeError: unknown;
	const writePromise = writer
		.write(input.slice())
		.then(() => writer.close())
		.catch((err: unknown) => {
			writeError = err;
		});
	const chunks: Uint8Array[] = [];
	let total = 0;
	let exceededLimit = false;
	const reader = stream.readable.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				exceededLimit = true;
				await reader.cancel();
				throw new Error("OAuth proxy state exceeds maximum decompressed size");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	await writePromise;
	if (!exceededLimit && writeError !== undefined) {
		throw writeError;
	}
	return concatBytes(chunks, total);
}

async function encryptBytes(
	secret: string,
	data: Uint8Array,
): Promise<Uint8Array> {
	const keyAsBytes = await createHash("SHA-256").digest(secret);
	const chacha = managedNonce(xchacha20poly1305)(new Uint8Array(keyAsBytes));
	return chacha.encrypt(data);
}

async function decryptBytes(
	secret: string,
	ciphertext: Uint8Array,
): Promise<Uint8Array> {
	const keyAsBytes = await createHash("SHA-256").digest(secret);
	const chacha = managedNonce(xchacha20poly1305)(new Uint8Array(keyAsBytes));
	return chacha.decrypt(ciphertext);
}

function packInnerPayload(
	originalState: string,
	plaintextState: string,
): Uint8Array {
	const stateBytes = utf8ToBytes(originalState);
	if (stateBytes.byteLength === 0 || stateBytes.byteLength > 0xffff) {
		throw new Error("Invalid OAuth state length");
	}
	const plaintextBytes = utf8ToBytes(plaintextState);
	const totalLength = 2 + stateBytes.byteLength + plaintextBytes.byteLength;
	if (totalLength > MAX_DECOMPRESSED_BYTES) {
		throw new Error("OAuth proxy state exceeds maximum payload size");
	}
	const inner = new Uint8Array(totalLength);
	inner[0] = (stateBytes.byteLength >> 8) & 0xff;
	inner[1] = stateBytes.byteLength & 0xff;
	inner.set(stateBytes, 2);
	inner.set(plaintextBytes, 2 + stateBytes.byteLength);
	return inner;
}

function unpackInnerPayload(inner: Uint8Array): {
	state: string;
	plaintextState: string;
} {
	if (inner.byteLength < 3) {
		throw new Error("Invalid OAuth proxy state payload");
	}
	const stateLen = (inner[0]! << 8) | inner[1]!;
	if (stateLen === 0 || 2 + stateLen >= inner.byteLength) {
		throw new Error("Invalid OAuth proxy state payload length");
	}
	const state = textDecoder.decode(inner.subarray(2, 2 + stateLen));
	const plaintextState = textDecoder.decode(inner.subarray(2 + stateLen));
	return { state, plaintextState };
}

async function encodePayloadFrame(inner: Uint8Array): Promise<Uint8Array> {
	if (typeof CompressionStream === "function") {
		try {
			const compressed = await deflateRaw(inner);
			if (compressed.byteLength < inner.byteLength) {
				const framed = new Uint8Array(1 + compressed.byteLength);
				framed[0] = FLAG_DEFLATE;
				framed.set(compressed, 1);
				return framed;
			}
		} catch {
			// Fall back to uncompressed framing if deflate-raw is unsupported.
		}
	}
	const framed = new Uint8Array(1 + inner.byteLength);
	framed[0] = FLAG_RAW;
	framed.set(inner, 1);
	return framed;
}

async function decodePayloadFrame(framed: Uint8Array): Promise<Uint8Array> {
	if (framed.byteLength < 1) {
		throw new Error("Empty OAuth proxy state frame");
	}
	const flag = framed[0];
	const body = framed.subarray(1);
	if (flag === FLAG_RAW) {
		if (body.byteLength > MAX_DECOMPRESSED_BYTES) {
			throw new Error("OAuth proxy state exceeds maximum payload size");
		}
		return body;
	}
	if (flag === FLAG_DEFLATE) {
		return await inflateRaw(body, MAX_DECOMPRESSED_BYTES);
	}
	throw new Error("Unsupported OAuth proxy state compression flag");
}

function resolveCompactDecryptParams(
	key: string | SecretConfig,
	rest: string,
): { secret: string; encoded: string } {
	const dotIndex = rest.indexOf(".");
	if (typeof key === "string") {
		if (dotIndex !== -1) {
			throw new Error("Versioned OAuth proxy state requires a SecretConfig");
		}
		return { secret: key, encoded: rest };
	}
	if (dotIndex !== -1) {
		const versionStr = rest.slice(0, dotIndex);
		const version = Number.parseInt(versionStr, 10);
		if (
			!Number.isInteger(version) ||
			version < 0 ||
			String(version) !== versionStr
		) {
			throw new Error("Invalid OAuth proxy state key version");
		}
		const secret = key.keys.get(version);
		if (!secret) {
			throw new Error(
				`Secret version ${version} not found in keys (key may have been retired)`,
			);
		}
		return { secret, encoded: rest.slice(dotIndex + 1) };
	}
	if (key.legacySecret) {
		return { secret: key.legacySecret, encoded: rest };
	}
	throw new Error(
		"Cannot decrypt unversioned OAuth proxy state: no legacy secret available.",
	);
}

/**
 * Encrypt OAuth proxy state into a single-layer, compact base64url envelope
 * so the `state` query parameter stays within strict provider length limits
 * (such as Twitter/X's 500-character cap).
 */
export async function encryptOAuthProxyState(params: {
	key: string | SecretConfig;
	state: string;
	plaintextState: string;
}): Promise<string> {
	const { key, state, plaintextState } = params;
	const inner = packInnerPayload(state, plaintextState);
	const framed = await encodePayloadFrame(inner);
	if (typeof key === "string") {
		const ciphertext = await encryptBytes(key, framed);
		return `${COMPACT_PREFIX}${base64Url.encode(ciphertext, { padding: false })}`;
	}
	const secret = key.keys.get(key.currentVersion);
	if (!secret) {
		throw new Error(`Secret version ${key.currentVersion} not found in keys`);
	}
	const ciphertext = await encryptBytes(secret, framed);
	return `${COMPACT_PREFIX}${key.currentVersion}.${base64Url.encode(ciphertext, { padding: false })}`;
}

/**
 * Decrypt an OAuth proxy state parameter. Supports both the compact `p1.`
 * single-layer envelope and legacy double-encrypted hex packages.
 */
export async function decryptOAuthProxyState(params: {
	state: string;
	packageKey: string | SecretConfig;
	stateKey: string | SecretConfig;
}): Promise<DecryptedOAuthProxyState> {
	const { state, packageKey, stateKey } = params;
	if (state.startsWith(COMPACT_PREFIX)) {
		const rest = state.slice(COMPACT_PREFIX.length);
		const { secret, encoded } = resolveCompactDecryptParams(packageKey, rest);
		if (!encoded) {
			throw new Error("Empty OAuth proxy state ciphertext");
		}
		const ciphertext = base64Url.decode(encoded);
		const framed = await decryptBytes(secret, ciphertext);
		const inner = await decodePayloadFrame(framed);
		const unpacked = unpackInnerPayload(inner);
		const stateData = parseJSON<StateData>(unpacked.plaintextState);
		if (!stateData || typeof stateData !== "object") {
			throw new Error("Invalid OAuth proxy state data");
		}
		return {
			state: unpacked.state,
			stateData,
		};
	}

	const decryptedPackage = await symmetricDecrypt({
		key: packageKey,
		data: state,
	});
	const statePackage =
		parseJSON<LegacyOAuthProxyStatePackage>(decryptedPackage);
	if (
		!statePackage?.isOAuthProxy ||
		!statePackage.state ||
		!statePackage.stateCookie
	) {
		throw new Error("Invalid OAuth proxy state package");
	}
	const decryptedState = await symmetricDecrypt({
		key: stateKey,
		data: statePackage.stateCookie,
	});
	const stateData = parseJSON<StateData>(decryptedState);
	if (!stateData || typeof stateData !== "object") {
		throw new Error("Invalid OAuth proxy state data");
	}
	return {
		state: statePackage.state,
		stateData,
	};
}
