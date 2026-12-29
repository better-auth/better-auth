import { describe, expect, it } from "vitest";
import {
	isDisposableEmail,
	isFreeEmail,
	isNonCompanyEmail,
} from "./enterprise-contact";

describe("enterprise contact email filters", () => {
	it("allows company email addresses", () => {
		expect(isNonCompanyEmail("jane@acme.io")).toBe(false);
		expect(isNonCompanyEmail("ops@better-auth.com")).toBe(false);
		expect(isFreeEmail("jane@acme.io")).toBe(false);
		expect(isDisposableEmail("jane@acme.io")).toBe(false);
	});

	it("rejects free consumer providers", () => {
		expect(isFreeEmail("user@gmail.com")).toBe(true);
		expect(isFreeEmail("user@googlemail.com")).toBe(true);
		expect(isFreeEmail("user@proton.me")).toBe(true);
		expect(isNonCompanyEmail("user@outlook.com")).toBe(true);
	});

	it("rejects reserved documentation domains like example.com", () => {
		expect(isDisposableEmail("spam@example.com")).toBe(true);
		expect(isDisposableEmail("user@mail.example.com")).toBe(true);
		expect(isDisposableEmail("user@example.org")).toBe(true);
		expect(isDisposableEmail("user@foo.example")).toBe(true);
		expect(isNonCompanyEmail("bot@example.com")).toBe(true);
	});

	it("rejects common disposable email providers", () => {
		expect(isDisposableEmail("x@mailinator.com")).toBe(true);
		expect(isDisposableEmail("x@guerrillamail.com")).toBe(true);
		expect(isDisposableEmail("x@yopmail.com")).toBe(true);
		expect(isDisposableEmail("x@temp-mail.org")).toBe(true);
		expect(isDisposableEmail("x@throwaway.email")).toBe(true);
	});

	it("rejects disposable subdomains", () => {
		expect(isDisposableEmail("x@inbox.mailinator.com")).toBe(true);
		expect(isDisposableEmail("x@foo.bar.guerrillamail.com")).toBe(true);
	});

	it("is case-insensitive and trims the domain", () => {
		expect(isNonCompanyEmail("User@Example.COM")).toBe(true);
		expect(isNonCompanyEmail("User@Gmail.Com")).toBe(true);
		expect(isNonCompanyEmail("User@Example.COM ")).toBe(true);
		expect(isNonCompanyEmail("User@gmail.com\t")).toBe(true);
	});

	it("rejects oversized emails and domains without quadratic work", () => {
		const tooLongEmail = `user@${"a".repeat(250)}.com`;
		expect(isNonCompanyEmail(tooLongEmail)).toBe(true);

		const manyLabels = `user@${Array.from({ length: 40 }, () => "a").join(".")}.com`;
		expect(isNonCompanyEmail(manyLabels)).toBe(true);
		// Helpers stay fail-open for pure classification when unparsable.
		expect(isDisposableEmail(manyLabels)).toBe(false);
		expect(isFreeEmail(manyLabels)).toBe(false);
	});

	it("still matches parents with a linear suffix walk", () => {
		expect(isDisposableEmail("x@a.b.c.mailinator.com")).toBe(true);
		expect(isNonCompanyEmail("x@deep.sub.gmail.com")).toBe(true);
	});
});
