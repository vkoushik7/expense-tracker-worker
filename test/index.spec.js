import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	SELF,
} from "cloudflare:test";
import { describe, it, expect } from "vitest";
import worker from "../src";

describe("Expense Tracker worker", () => {
	it("responds with the health check on GET / (unit style)", async () => {
		const request = new Request("http://example.com");
		// Create an empty context to pass to `worker.fetch()`.
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		// Wait for all `Promise`s passed to `ctx.waitUntil()` to settle before running test assertions
		await waitOnExecutionContext(ctx);
		expect(await response.text()).toMatchInlineSnapshot(`"Expense Tracker Running"`);
	});

	it("responds with the health check on GET / (integration style)", async () => {
		const response = await SELF.fetch("http://example.com");
		expect(await response.text()).toMatchInlineSnapshot(`"Expense Tracker Running"`);
	});

	it("accepts non-webhook requests without processing", async () => {
		const response = await worker.fetch(new Request("http://example.com/webhook", { method: "POST" }), env, createExecutionContext());
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ status: "ok" });
	});
});
