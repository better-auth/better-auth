import { afterEach, describe, expect, it, vi } from "vitest";
import { farazSMS } from "./farazsms";

const success = () =>
	new Response(
		JSON.stringify({
			status: "success",
			message: "",
			data: { id: 1, status: "in-queue" },
		}),
		{ status: 200 },
	);

describe("farazSMS", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("sends a domain-bound verification code", async () => {
		const fetchMock = vi.fn(async () => success());
		vi.stubGlobal("fetch", fetchMock);
		const send = farazSMS({
			apiKey: "test-key",
			lineNumber: "3000505",
			domain: "example.com",
		});

		await send({ phoneNumber: "+989120000000", code: "123456" });

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("https://api.farazsms.com/ws/v1/sms/simple");
		expect(init.method).toBe("POST");
		expect(init.headers).toMatchObject({ "Api-Key": "test-key" });
		expect(JSON.parse(String(init.body))).toEqual({
			text: "Your verification code is 123456\n\n@example.com #123456",
			recipients: ["09120000000"],
			line_number: "3000505",
			number_format: "english",
		});
	});

	it("sends an approved pattern", async () => {
		const fetchMock = vi.fn(async () => success());
		vi.stubGlobal("fetch", fetchMock);
		const send = farazSMS({
			apiKey: "test-key",
			lineNumber: "3000505",
			patternCode: "pattern123",
		});

		await send({ phoneNumber: "09120000000", code: "654321" });

		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("https://api.farazsms.com/ws/v1/sms/pattern");
		expect(JSON.parse(String(init.body))).toEqual({
			code: "pattern123",
			recipient: "09120000000",
			attributes: { code: "654321" },
			line_number: "3000505",
			number_format: "english",
		});
	});

	it("rejects invalid phone numbers without sending", async () => {
		const fetchMock = vi.fn(async () => success());
		vi.stubGlobal("fetch", fetchMock);
		const send = farazSMS({ apiKey: "test-key", lineNumber: "3000505" });
		await expect(
			send({ phoneNumber: "+12025550101", code: "123456" }),
		).rejects.toThrow("valid Iranian mobile number");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("throws when Faraz SMS fails", async () => {
		const send = farazSMS({ apiKey: "test-key", lineNumber: "3000505" });
		const responses = [
			new Response("{}", { status: 401 }),
			new Response(JSON.stringify({ status: "error" }), { status: 200 }),
			new Response(
				JSON.stringify({
					status: "success",
					data: { status: "insufficient-balance" },
				}),
				{ status: 200 },
			),
			new Response("invalid", { status: 200 }),
		];
		for (const response of responses) {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => response),
			);
			await expect(
				send({ phoneNumber: "09120000000", code: "123456" }),
			).rejects.toThrow("Faraz SMS");
		}
	});
});
