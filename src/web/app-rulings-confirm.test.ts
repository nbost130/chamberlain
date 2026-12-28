/**
 * Confirm on the rulings page (#185): the page sends the proposal's displayed scope and time bounds, and a confirm whose stored
 * proposal no longer matches that preview is refused with no write.
 */
import { expect, test } from "bun:test";
import { addInForce, propose, readRulings } from "../core/ops/rulings.ts";
import { useWebAppPathsFixtures } from "../testing/web-app-paths-fixtures.ts";

const { setup, read } = useWebAppPathsFixtures();

const NOW = Date.parse("2026-12-01T12:00:00Z");
const clock = () => NOW;

test("confirm and confirm-and-retire refuse when the proposal's shown scope or bounds changed (#185)", async () => {
	const s = setup({ now: clock });
	addInForce(
		s.real,
		{
			words: "Approve",
			decides: "Lead with a photo",
			source: "chat",
			how: "stated",
			opts: { expires: "2027-01-01" },
		},
		clock,
	);
	propose(
		s.real,
		{
			words: "Approve",
			decides: "Lead with a photo",
			opts: { scope: "repo:acme/site", expires: "2027-01-01" },
		},
		clock,
	);
	const shown = {
		expectedScope: "repo:acme/site",
		expectedExpires: "2027-01-01",
		expectedUntil: "",
		expectedUntilClosed: "",
	};
	s.real.rulings.save({ ...readRulings(s.real).find((r) => r.id === "R2")!, scope: "everywhere" });
	const before = JSON.stringify(readRulings(s.real));
	expect(await read(await s.post("/api/rulings/R2/confirm", shown))).toEqual({
		status: 409,
		body: { error: "R2 changed since the page was shown" },
	});
	expect(
		await read(
			await s.post("/api/rulings/R2/confirm", {
				...shown,
				retireNarrower: [{ id: "R1", scope: "steward", expires: "2027-01-01" }],
			}),
		),
	).toEqual({
		status: 409,
		body: { error: "R2 changed since the page was shown" },
	});
	expect(JSON.stringify(readRulings(s.real))).toBe(before);

	s.real.rulings.save({
		...readRulings(s.real).find((r) => r.id === "R2")!,
		scope: "repo:acme/site",
		expires: "2027-06-01",
	});
	const bounded = JSON.stringify(readRulings(s.real));
	expect(await read(await s.post("/api/rulings/R2/confirm", shown))).toEqual({
		status: 409,
		body: { error: "R2 changed since the page was shown" },
	});
	expect(JSON.stringify(readRulings(s.real))).toBe(bounded);

	s.real.rulings.save({
		...readRulings(s.real).find((r) => r.id === "R2")!,
		expires: "2026-01-01",
	});
	const expired = JSON.stringify(readRulings(s.real));
	expect(await read(await s.post("/api/rulings/R2/confirm", shown))).toEqual({
		status: 409,
		body: { error: "R2 changed since the page was shown" },
	});
	expect(
		await read(
			await s.post("/api/rulings/R2/confirm", {
				...shown,
				retireNarrower: [{ id: "R1", scope: "steward", expires: "2027-01-01" }],
			}),
		),
	).toEqual({
		status: 409,
		body: { error: "R2 changed since the page was shown" },
	});
	expect(JSON.stringify(readRulings(s.real))).toBe(expired);
});
