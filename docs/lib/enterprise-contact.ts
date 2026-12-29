import * as z from "zod";

// cspell:ignore TLDS cuvox dodgeit emailondeck emailtemporanea einrot filzmail getnada koszmail mailnesia moakt mohmal mytemp nada nowmymail spamify teleworm tempmailo tmpmail wegwerfmail yopmail

// Not exhaustive - covers the most common free providers to filter casual inquiries
const FREE_EMAIL_DOMAINS = new Set([
	"aol.com",
	"gmail.com",
	"googlemail.com",
	"hanmail.net",
	"hotmail.com",
	"icloud.com",
	"live.com",
	"mail.com",
	"me.com",
	"msn.com",
	"naver.com",
	"outlook.com",
	"pm.me",
	"proton.me",
	"protonmail.com",
	"yahoo.co.jp",
	"yahoo.co.uk",
	"yahoo.com",
	"yandex.com",
	"yandex.ru",
	"zoho.com",
]);

// RFC 2606 / RFC 6761 reserved names commonly used in docs, tests, and spam
const RESERVED_EMAIL_DOMAINS = new Set([
	"example.com",
	"example.edu",
	"example.net",
	"example.org",
	"invalid",
	"local",
	"localhost",
	"test",
	"test.com",
]);

const RESERVED_TLDS = new Set([
	"example",
	"invalid",
	"local",
	"localhost",
	"test",
]);

// Common disposable / temporary email providers. Not exhaustive.
const DISPOSABLE_EMAIL_DOMAINS = new Set([
	"0-mail.com",
	"027168.com",
	"10mail.org",
	"10minmail.com",
	"10minutemail.com",
	"10minutemail.net",
	"10minutemail.org",
	"20minutemail.com",
	"2prong.com",
	"30minutemail.com",
	"33mail.com",
	"armyspy.com",
	"burnermail.io",
	"buzzconnect.com",
	"cuvox.de",
	"dayrep.com",
	"discard.email",
	"discardmail.com",
	"dispostable.com",
	"dodgeit.com",
	"dodgit.com",
	"emailfake.com",
	"emailondeck.com",
	"emailtemporanea.com",
	"emailtemporanea.net",
	"einrot.com",
	"fakeinbox.com",
	"fakemailgenerator.com",
	"fakermail.com",
	"filzmail.com",
	"fleckens.hu",
	"getairmail.com",
	"getnada.com",
	"ghosttexter.de",
	"gishpuppy.com",
	"grr.la",
	"guerrillamail.biz",
	"guerrillamail.com",
	"guerrillamail.de",
	"guerrillamail.info",
	"guerrillamail.net",
	"guerrillamail.org",
	"guerrillamailblock.com",
	"inboxkitten.com",
	"incognitomail.org",
	"jetable.org",
	"jourrapide.com",
	"koszmail.pl",
	"mail-temp.com",
	"mailcatch.com",
	"maildax.com",
	"maildrop.cc",
	"mailforspam.com",
	"mailinator.com",
	"mailinator.net",
	"mailinator.org",
	"mailinator2.com",
	"mailinater.com",
	"mailnesia.com",
	"mailnull.com",
	"mailscrap.com",
	"mailtemp.info",
	"meltmail.com",
	"mintemail.com",
	"moakt.com",
	"mohmal.com",
	"mytemp.email",
	"nada.email",
	"nospam.ze.tc",
	"nowmymail.com",
	"objectmail.com",
	"pokemail.net",
	"proxymail.eu",
	"rcpt.at",
	"rhyta.com",
	"sharklasers.com",
	"spam4.me",
	"spambog.com",
	"spambog.de",
	"spambog.ru",
	"spambox.us",
	"spamgourmet.com",
	"spamhole.com",
	"spamify.com",
	"superrito.com",
	"teleworm.us",
	"temp-mail.io",
	"temp-mail.org",
	"tempail.com",
	"tempinbox.com",
	"tempmail.com",
	"tempmail.net",
	"tempmailo.com",
	"tempomail.fr",
	"temporarily.de",
	"temporarioemail.com.br",
	"tempymail.com",
	"throwaway.email",
	"throwawaymail.com",
	"trash-mail.com",
	"trashmail.com",
	"trashmail.me",
	"trashmail.net",
	"trashmail.org",
	"trashymail.com",
	"tmpeml.com",
	"tmpmail.net",
	"tmpmail.org",
	"wegwerfmail.de",
	"yopmail.com",
	"yopmail.fr",
	"yopmail.net",
]);

/** RFC 5321 practical maximum for a mailbox address. */
const MAX_EMAIL_LENGTH = 254;
/** RFC 1035 maximum domain length. */
const MAX_DOMAIN_LENGTH = 253;
/** Hard cap on labels so parent-domain walks stay bounded. */
const MAX_DOMAIN_LABELS = 32;

function getEmailDomain(email: string): string | null {
	if (email.length > MAX_EMAIL_LENGTH) {
		return null;
	}
	const at = email.lastIndexOf("@");
	if (at <= 0 || at === email.length - 1) {
		return null;
	}
	const domain = email
		.slice(at + 1)
		.toLowerCase()
		.trim();
	if (!domain || domain.length > MAX_DOMAIN_LENGTH) {
		return null;
	}

	let labels = 1;
	for (let i = 0; i < domain.length; i++) {
		if (domain.charCodeAt(i) === 46 /* . */) {
			labels += 1;
			if (labels > MAX_DOMAIN_LABELS) {
				return null;
			}
		}
	}
	return domain;
}

function getTld(domain: string): string {
	const dot = domain.lastIndexOf(".");
	return dot === -1 ? domain : domain.slice(dot + 1);
}

/**
 * True when `domain` or any parent domain is present in `blocked`.
 * e.g. `foo.mailinator.com` matches `mailinator.com`.
 *
 * Linear in domain length: walk each suffix after a dot without rebuilding
 * label arrays on every step.
 */
function domainOrParentInSet(domain: string, blocked: Set<string>): boolean {
	if (blocked.has(domain)) {
		return true;
	}
	let start = 0;
	while (start < domain.length) {
		const dot = domain.indexOf(".", start);
		if (dot === -1) {
			return false;
		}
		start = dot + 1;
		if (start >= domain.length) {
			return false;
		}
		if (blocked.has(domain.slice(start))) {
			return true;
		}
	}
	return false;
}

export function isFreeEmail(email: string): boolean {
	const domain = getEmailDomain(email);
	if (!domain) {
		return false;
	}
	return domainOrParentInSet(domain, FREE_EMAIL_DOMAINS);
}

export function isDisposableEmail(email: string): boolean {
	const domain = getEmailDomain(email);
	if (!domain) {
		return false;
	}

	if (RESERVED_TLDS.has(getTld(domain))) {
		return true;
	}

	return (
		domainOrParentInSet(domain, RESERVED_EMAIL_DOMAINS) ||
		domainOrParentInSet(domain, DISPOSABLE_EMAIL_DOMAINS)
	);
}

/**
 * Free, disposable, reserved, or otherwise non-business inboxes.
 * Oversized / unparsable addresses fail closed so the public contact form
 * never treats them as valid company email.
 */
export function isNonCompanyEmail(email: string): boolean {
	const domain = getEmailDomain(email);
	if (!domain) {
		return true;
	}
	if (RESERVED_TLDS.has(getTld(domain))) {
		return true;
	}
	return (
		domainOrParentInSet(domain, FREE_EMAIL_DOMAINS) ||
		domainOrParentInSet(domain, RESERVED_EMAIL_DOMAINS) ||
		domainOrParentInSet(domain, DISPOSABLE_EMAIL_DOMAINS)
	);
}

export const contactSchema = z.object({
	fullName: z.string().trim().min(1, "Full name is required"),
	company: z.string().trim().min(1, "Company is required"),
	email: z
		.email("Please enter a valid email address")
		.max(MAX_EMAIL_LENGTH, "Please enter a valid email address"),
	companySize: z.string().optional(),
	description: z.string().trim().min(1, "Please describe your needs"),
});
