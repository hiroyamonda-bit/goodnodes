import { describe, expect, it } from "vitest";
import { densify, recognizeShape, shapePoints } from "./shapes";
import { boundsOf, pointInPolygon, strokesInLasso, transformStrokes } from "./lasso";
import { splitStrokesByEraser } from "../pdf/eraser";
import type { InkStroke } from "../pdf/model";
import { strokeOptions } from "./penStyle";
import { layoutText } from "../pdf/items";

const stroke = (id: string, points: [number, number, number][]): InkStroke => ({
	id,
	tool: "pen",
	color: "#123456",
	width: 2,
	points,
});
const noisy = (points: [number, number][]): [number, number][] =>
	points.map(([x, y], i) => [x + (i % 2 ? 0.25 : -0.25), y + (i % 3 ? -0.2 : 0.2)]);

describe("ink recognition and geometry", () => {
	it("uses the expected width and pressure response for pen types and highlighter", () => {
		expect(strokeOptions("pen", undefined, 2)).toMatchObject({ size: 2, thinning: 0.6 });
		expect(strokeOptions("pen", "ball", 2)).toMatchObject({ size: 2, thinning: 0, simulatePressure: false });
		expect(strokeOptions("pen", "brush", 2)).toMatchObject({ size: 2.4, thinning: 0.85 });
		expect(strokeOptions("highlighter", undefined, 2)).toMatchObject({ size: 10, thinning: 0 });
	});
	it("recognizes line, triangle, rectangle, ellipse and rejects a scribble", () => {
		expect(recognizeShape(noisy(Array.from({ length: 20 }, (_, i) => [i * 5, i * 2])))?.kind).toBe("line");
		expect(
			recognizeShape(
				noisy([
					[0, 0],
					[50, 100],
					[100, 0],
					[0, 0],
					[0, 1],
					[0, 0],
				]),
			)?.kind,
		).toBe("triangle");
		expect(
			recognizeShape(
				noisy([
					[0, 0],
					[100, 0],
					[100, 60],
					[0, 60],
					[0, 0],
				]),
			)?.kind,
		).toBe("rectangle");
		const ellipse = Array.from(
			{ length: 50 },
			(_, i) =>
				[50 + 40 * Math.cos((i * Math.PI * 2) / 49), 40 + 25 * Math.sin((i * Math.PI * 2) / 49)] as [
					number,
					number,
				],
		);
		expect(recognizeShape(ellipse)?.kind).toBe("ellipse");
		expect(
			recognizeShape([
				[0, 0],
				[20, 30],
				[40, 0],
				[20, 30],
				[40, 40],
				[0, 20],
				[35, 10],
				[0, 0],
			]),
		).toBeNull();
	});
	it("recognizes hand-drawn shapes: a big wobbly circle and a wobbly square with rounded corners", () => {
		// Big circle, radius wobbling ±6 %, ending a little past the start (overshoot).
		const circle = Array.from({ length: 220 }, (_, i) => {
			const a = (i / 200) * Math.PI * 2;
			const r = 150 * (1 + 0.06 * Math.sin(a * 3) + 0.02 * Math.sin(a * 11));
			return [300 + r * Math.cos(a), 300 + r * Math.sin(a)] as [number, number];
		});
		expect(recognizeShape(circle)?.kind).toBe("ellipse");
		// Square drawn by hand: dense samples, edges bowing ±3 %, rounded corners.
		const corners: [number, number][] = [
			[0, 0],
			[200, 0],
			[200, 200],
			[0, 200],
		];
		const square: [number, number][] = [];
		for (let c = 0; c < 4; c++) {
			const [a, b] = [corners[c], corners[(c + 1) % 4]];
			for (let t = 0; t < 1; t += 0.02) {
				const bow = 6 * Math.sin(Math.PI * t) * (c % 2 ? 1 : -1);
				const nx = -(b[1] - a[1]) / 200,
					ny = (b[0] - a[0]) / 200;
				const ease = t < 0.08 ? 4 * (0.08 - t) : 0; // corner rounding
				square.push([a[0] + (b[0] - a[0]) * t + nx * (bow + ease), a[1] + (b[1] - a[1]) * t + ny * (bow + ease)]);
			}
		}
		square.push([1, 2]);
		expect(recognizeShape(square)?.kind).toBe("rectangle");
		// A clean square must not be taken for an ellipse.
		const clean: [number, number][] = [];
		for (let c = 0; c < 4; c++)
			for (let t = 0; t < 1; t += 0.05) {
				const [a, b] = [corners[c], corners[(c + 1) % 4]];
				clean.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
			}
		clean.push([0, 0]);
		expect(recognizeShape(clean)?.kind).toBe("rectangle");
		// Dense pencil strokes (240 Hz, drawn slowly): a small circle stopping just short of the
		// start, a triangle, and a scribble that must stay a scribble.
		const dense = (pts: [number, number][], steps: number): [number, number][] =>
			pts.slice(1).flatMap((b, k) => {
				const a = pts[k];
				return Array.from({ length: steps }, (_, s) => [a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps] as [number, number]);
			});
		const small = Array.from({ length: 900 }, (_, i) => {
			const a = (i / 900) * Math.PI * 1.93;
			return [40 + 30 * Math.cos(a) * (1 + 0.04 * Math.sin(5 * a)), 40 + 28 * Math.sin(a)] as [number, number];
		});
		expect(recognizeShape(small)?.kind).toBe("ellipse");
		// A slanted, trapezoid-ish box whose last side stops 35 % short of the start → an upright rectangle.
		const slanted = dense([[0, 0], [200, 25], [185, 210], [12, 185], [8, 75]], 120);
		const box = recognizeShape(slanted);
		expect(box?.kind).toBe("rectangle");
		expect(box?.points).toHaveLength(5);
		// Snapped shapes are drawn as dense points so pen smoothing cannot cut corners or leave a gap.
		const drawn = densify(box!.points);
		expect(drawn.length).toBeGreaterThan(100);
		expect(drawn[0]).toEqual(drawn[drawn.length - 1]);
		// Three sides only (an open "U") is not a box.
		expect(recognizeShape(dense([[0, 0], [0, 200], [200, 200], [200, 0]], 120))).toBeNull();
		expect(recognizeShape(dense([[0, 0], [120, 10], [50, 110], [2, 3]], 150))?.kind).toBe("triangle");
		expect(recognizeShape(dense([[0, 0], [60, 80], [100, 0], [30, 90], [90, 60], [0, 30], [70, 10], [0, 0]], 80))).toBeNull();
	});
	it("selects by point fraction, reports bounds, and transforms with fresh ids", () => {
		const a = stroke("a", [
				[2, 2, 0.5],
				[3, 3, 0.5],
				[80, 80, 0.5],
			]),
			b = stroke("b", [
				[80, 80, 0.5],
				[90, 90, 0.5],
			]);
		const polygon: [number, number][] = [
			[0, 0],
			[10, 0],
			[10, 10],
			[0, 10],
		];
		expect(pointInPolygon([5, 5], polygon)).toBe(true);
		expect(strokesInLasso(polygon, [a, b])).toEqual([a]);
		expect(boundsOf([a])).toEqual({ x: 2, y: 2, width: 78, height: 78 });
		const moved = transformStrokes([a], { dx: 1, dy: 2, scale: 2, originX: 0, originY: 0 })[0];
		expect(moved.id).not.toBe(a.id);
		expect(moved.points[0]).toEqual([5, 6, 0.5]);
		expect(moved.width).toBe(4);
	});
	it("splits around the precise eraser path", () => {
		const source = stroke(
			"s",
			Array.from({ length: 11 }, (_, i) => [i * 10, 0, 0.5]),
		);
		const result = splitStrokesByEraser(
			[
				[50, -5, 0.5],
				[50, 5, 0.5],
			],
			[source],
			2,
		);
		expect(result.removed).toEqual([source]);
		expect(result.added.length).toBe(2);
		expect(result.added.every((piece) => piece.id !== source.id && piece.points.length >= 2)).toBe(true);
	});
	it("leaves strokes the precise eraser doesn't touch alone", () => {
		const far = stroke("far", [
			[0, 50, 0.5],
			[100, 50, 0.5],
		]);
		const result = splitStrokesByEraser(
			[
				[50, -5, 0.5],
				[50, 5, 0.5],
			],
			[far],
			2,
		);
		expect(result).toEqual({ removed: [], added: [] });
	});
	it("selects box items by center and creates dense toolbar shapes", () => {
		const box: InkStroke = {
			...stroke("box", [
				[2, 2, 0.5],
				[20, 20, 0.5],
			]),
			kind: "text",
			text: "x",
		};
		expect(
			strokesInLasso(
				[
					[9, 9],
					[13, 9],
					[13, 13],
					[9, 13],
				],
				[box],
			),
		).toEqual([box]);
		const line = shapePoints("line", [0, 0], [20, 0]);
		expect(line[0]).toEqual([0, 0]);
		expect(line[line.length - 1]).toEqual([20, 0]);
		expect(line.every((p, i) => !i || Math.hypot(p[0] - line[i - 1][0], p[1] - line[i - 1][1]) <= 4)).toBe(true);
		expect(shapePoints("ellipse", [0, 0], [40, 20]).length).toBeGreaterThanOrEqual(65);
	});
	it("wraps text at words and breaks oversized words", () => {
		const measure = (text: string) => text.length;
		expect(layoutText("one two\nthree", 7, measure)).toEqual(["one two", "three"]);
		expect(layoutText("abcdefgh", 3, measure)).toEqual(["abc", "def", "gh"]);
	});
});
