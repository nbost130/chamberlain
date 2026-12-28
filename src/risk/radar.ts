/**
 * The radar's geometry for an SVG: three rings, one spoke and label per dimension, the shape the levels make, and one dot per dimension.
 * Data only, no markup: whoever draws it picks the elements, classes and handlers. Low sits a third of the way out, medium two thirds, high
 * on the rim. Nothing here combines the levels: the shape is seven separate readings.
 */
import { RISK_WORDS, type RiskDimension, type RiskLevel } from "./model.ts";

/** The drawing box every coordinate is in, as an SVG viewBox. */
const RADAR_VIEWBOX = "0 0 280 210";
const CX = 140;
const CY = 105;
const R = 70;
const LABEL_GAP = 16;
const REACH: Readonly<Record<RiskLevel, number>> = { low: R / 3, medium: (2 * R) / 3, high: R };

type Point = { x: number; y: number };
type Spoke = { key: RiskDimension; end: Point; label: Point & { anchor: "start" | "middle" | "end"; text: string } };
export type RadarGeometry = {
	viewBox: string;
	center: Point;
	/** SVG polygon points, inner ring first. */
	rings: string[];
	spokes: Spoke[];
	/** SVG polygon points through the dots. */
	shape: string;
	dots: (Point & { key: RiskDimension; level: RiskLevel })[];
};

const round = (v: number) => Math.round(v * 10) / 10;
const angle = (k: number, n: number) => ((-90 + (k * 360) / n) * Math.PI) / 180;
const at = (k: number, n: number, r: number): Point => ({
	x: round(CX + r * Math.cos(angle(k, n))),
	y: round(CY + r * Math.sin(angle(k, n))),
});
const points = (ps: Point[]) => ps.map((p) => `${p.x},${p.y}`).join(" ");

/** Pure: the geometry for these axes, in the order given (the first straight up, then clockwise). */
export function radarGeometry(axes: readonly { key: RiskDimension; level: RiskLevel | "unknown" }[]): RadarGeometry {
	const n = axes.length || 1;
	const spokes = axes.map(({ key }, k): Spoke => {
		const cos = Math.cos(angle(k, n));
		const l = at(k, n, R + LABEL_GAP);
		const anchor = Math.abs(cos) < 0.3 ? "middle" : cos > 0 ? "start" : "end";
		return { key, end: at(k, n, R), label: { x: l.x, y: round(l.y + 4), anchor, text: RISK_WORDS[key].short } };
	});
	const dots = axes.flatMap(({ key, level }, k) =>
		level === "unknown" ? [] : [{ key, level, ...at(k, n, REACH[level]) }],
	);
	return {
		viewBox: RADAR_VIEWBOX,
		center: { x: CX, y: CY },
		rings: [1, 2, 3].map((s) => points(axes.map((_, k) => at(k, n, (R * s) / 3)))),
		spokes,
		shape: dots.length === n ? points(dots) : "",
		dots,
	};
}
