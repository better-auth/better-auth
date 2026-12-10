/**
 * Reads a `Response` body as UTF-8 text while enforcing a strict byte cap
 * (checked against `Content-Length` and while streaming) and aborting the read
 * if `signal` fires.
 *
 * @internal
 */
export async function readBoundedResponseBody(
	response: Response,
	options: {
		maxBytes: number;
		signal?: AbortSignal;
		createLimitError: () => Error;
		abortMessage?: string;
		/**
		 * Ignore errors thrown by `body.cancel()` / `reader.cancel()` on overflow
		 * so the configured limit error is preserved. Defaults to `true`.
		 */
		ignoreCancelError?: boolean;
	},
): Promise<string> {
	const {
		maxBytes,
		signal,
		createLimitError,
		abortMessage,
		ignoreCancelError = true,
	} = options;
	const contentLength = response.headers.get("content-length");
	if (contentLength !== null && contentLength.trim() !== "") {
		const declaredBytes = Number(contentLength);
		if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
			try {
				await response.body?.cancel();
			} catch (cancelError) {
				if (!ignoreCancelError) {
					throw cancelError;
				}
			}
			throw createLimitError();
		}
	}

	const reader = response.body?.getReader();
	if (!reader) {
		const text = await response.text();
		if (new TextEncoder().encode(text).byteLength > maxBytes) {
			throw createLimitError();
		}
		return text;
	}

	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	let rejectOnAbort: ((reason: Error) => void) | undefined;
	const aborted = signal
		? new Promise<never>((_resolve, reject) => {
				rejectOnAbort = reject;
			})
		: undefined;
	aborted?.catch(() => {});
	const abortRead = () => {
		rejectOnAbort?.(new Error(abortMessage ?? "Response body read aborted"));
		void reader.cancel().catch(() => {});
	};
	if (signal) {
		if (signal.aborted) {
			abortRead();
		} else {
			signal.addEventListener("abort", abortRead, { once: true });
		}
	}

	try {
		while (true) {
			const { done, value } =
				aborted !== undefined
					? await Promise.race([reader.read(), aborted])
					: await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				try {
					await reader.cancel();
				} catch (cancelError) {
					if (!ignoreCancelError) {
						throw cancelError;
					}
				}
				throw createLimitError();
			}
			chunks.push(value);
		}
	} finally {
		signal?.removeEventListener("abort", abortRead);
		reader.releaseLock();
	}

	const bytes = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}
