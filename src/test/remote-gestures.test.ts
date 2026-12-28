import * as assert from "node:assert";
import { gestureCompletes, gestureDirection } from "../remote-web/gestures";

suite("Remote phone gesture decisions", () => {
	test("waits for the movement threshold", () => {
		assert.strictEqual(gestureDirection(9, 0), "pending");
		assert.strictEqual(gestureDirection(0, -9), "pending");
		assert.strictEqual(gestureDirection(10, 0), "horizontal");
	});
	test("locks only when one direction clearly dominates", () => {
		assert.strictEqual(gestureDirection(30, 20), "pending");
		assert.strictEqual(gestureDirection(31, 20), "horizontal");
		assert.strictEqual(gestureDirection(-5, 15), "vertical");
		assert.strictEqual(gestureDirection(20, -31), "vertical");
	});
	test("completes a sufficiently long chat swipe", () => {
		assert.strictEqual(gestureCompletes(139, 400, 0.35, 0.1, false), false);
		assert.strictEqual(gestureCompletes(140, 400, 0.35, 0.1, false), true);
	});
	test("completes a fast flick but ignores tiny and reverse movements", () => {
		assert.strictEqual(gestureCompletes(40, 400, 0.35, 0.6, false), true);
		assert.strictEqual(gestureCompletes(19, 400, 0.35, 2, false), false);
		assert.strictEqual(gestureCompletes(-160, 400, 0.35, 2, false), false);
	});
	test("cancellation wins over distance and velocity", () => {
		assert.strictEqual(gestureCompletes(400, 400, 0.35, 3, true), false);
	});
	test("uses the sheet height for vertical dismissal", () => {
		assert.strictEqual(gestureCompletes(74, 300, 0.25, 0, false), false);
		assert.strictEqual(gestureCompletes(75, 300, 0.25, 0, false), true);
	});
	test("requires a full pull before refreshing even for a fast flick", () => {
		assert.strictEqual(gestureCompletes(71, 72, 1, 3, false, 72), false);
		assert.strictEqual(gestureCompletes(72, 72, 1, 0, false, 72), true);
	});
});
