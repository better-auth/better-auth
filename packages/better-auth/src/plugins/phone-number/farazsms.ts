/**
 * Options for sending one-time passwords with Faraz SMS.
 * @see https://docs.farazsms.com
 */
export interface FarazSMSOptions {
	/** Faraz SMS API key. Keep this on the server. */
	apiKey: string;
	/** Sender line, for example the shared service line "3000505". */
	lineNumber: string;
	/**
	 * Approved Faraz SMS pattern. When set, the code is sent as the pattern's
	 * "code" attribute. Otherwise a plain text message is sent.
	 */
	patternCode?: string | undefined;
	/**
	 * Domain (host and optional port) to bind the message to for WebOTP and
	 * mobile autofill, for example "example.com". Applies to plain text
	 * messages only.
	 */
	domain?: string | undefined;
}

function normalizeRecipient(phoneNumber: string): string {
	let recipient = phoneNumber.replace(/[\s()\-]/g, "");
	for (const prefix of ["+98", "0098", "98"]) {
		if (recipient.startsWith(prefix)) {
			recipient = "0" + recipient.slice(prefix.length);
			break;
		}
	}
	if (!/^09[0-9]{9}$/.test(recipient)) {
		throw new Error("Faraz SMS requires a valid Iranian mobile number.");
	}
	return recipient;
}

/**
 * Create an OTP sender for Faraz SMS, usable as the phone number plugin's
 * sendOTP and sendPasswordResetOTP callbacks.
 */
export function farazSMS(options: FarazSMSOptions) {
	if (!options.apiKey || !/^[0-9]+$/.test(options.lineNumber)) {
		throw new Error("Faraz SMS requires an API key and a numeric sender line.");
	}
	if (
		options.domain !== undefined &&
		!/^[A-Za-z0-9.-]+(:[0-9]+)?$/.test(options.domain)
	) {
		throw new Error("Faraz SMS domain must be a host with an optional port.");
	}

	return async ({
		phoneNumber,
		code,
	}: {
		phoneNumber: string;
		code: string;
	}): Promise<void> => {
		const recipient = normalizeRecipient(phoneNumber);
		let endpoint: "simple" | "pattern";
		let body: Record<string, unknown>;

		if (options.patternCode) {
			endpoint = "pattern";
			body = {
				code: options.patternCode,
				recipient,
				attributes: { code },
				line_number: options.lineNumber,
				number_format: "english",
			};
		} else {
			endpoint = "simple";
			let text = "Your verification code is " + code;
			if (options.domain) {
				text += "\n\n@" + options.domain + " #" + code;
			}
			body = {
				text,
				recipients: [recipient],
				line_number: options.lineNumber,
				number_format: "english",
			};
		}

		const response = await fetch(
			"https://api.farazsms.com/ws/v1/sms/" + endpoint,
			{
				method: "POST",
				headers: {
					"Api-Key": options.apiKey,
					"Content-Type": "application/json",
					Accept: "application/json",
				},
				body: JSON.stringify(body),
				redirect: "error",
				signal: AbortSignal.timeout(15000),
			},
		);
		if (!response.ok) {
			throw new Error(
				"Faraz SMS request failed with status " + response.status + ".",
			);
		}
		const result = (await response.json().catch(() => null)) as {
			status?: string;
			data?: { status?: string };
		} | null;
		const state = result?.data?.status;
		if (
			result?.status !== "success" ||
			state === "insufficient-balance" ||
			state === "cancelled" ||
			state === "rejected"
		) {
			throw new Error("Faraz SMS did not accept the message.");
		}
	};
}
