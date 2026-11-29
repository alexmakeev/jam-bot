import { z } from "zod";

export const nativeRoleOutcome = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("artifact") }),
	z.strictObject({ kind: z.literal("verdict"), verdict: z.enum(["pass", "fail"]) }),
	z.strictObject({ kind: z.literal("blocked") }),
	z.strictObject({ kind: z.literal("advice"), choice: z.enum(["RETRY", "CONTINUE", "ESCALATE"]) }),
	z.strictObject({
		kind: z.literal("decision"),
		area: z.string().regex(/^[\w -]{1,80}$/),
		scope: z.string().trim().min(1).max(500),
	}),
]);

export type AdviceDecisionGrant = "confirmed_failure" | "retry_exhausted";

export type NativeRoleOutcome = z.infer<typeof nativeRoleOutcome>;

export function isNativeControl(outcome?: NativeRoleOutcome) {
	return outcome?.kind === "blocked" || outcome?.kind === "decision";
}

export function reviewPassed(output: string, outcome?: NativeRoleOutcome) {
	return outcome ? outcome.kind === "verdict" && outcome.verdict === "pass"
		: /^PASS\b/i.test(output.trim());
}
