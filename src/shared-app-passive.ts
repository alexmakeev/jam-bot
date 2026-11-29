import { once } from "node:events";
import { join } from "node:path";
import { z } from "zod";
import { serverIdentity } from "./management-projects.js";
import { RoutedDeliveryLedger } from "./routed-delivery-ledger.js";
import { configuredSharedConsumer } from "./shared-app-consumer.js";
import { createSharedOwner, type Delivery } from "./shared-app-owner.js";
import { webhook } from "./webhook.js";

const probe = z.object({
	action: z.enum(["opened", "status_changed"]),
	repository: z.object({ id: z.int().positive(), full_name: z.string() }),
	installation: z.object({ id: z.int().positive() }),
	sender: z.object({ id: z.int().positive(), type: z.literal("User") }),
	issue: z.object({
		id: z.int().positive(),
		number: z.int().positive(),
		title: z.literal("JAM-Bot route verification only"),
		type: z.null().optional(),
		pull_request: z.never().optional(),
	}),
});

export async function receivePassiveProbe(event: Delivery, name: string, ledger: RoutedDeliveryLedger) {
	if (event.event !== "issues") return "unavailable";
	let body: unknown;
	try { body = JSON.parse(Buffer.from(event.body, "base64").toString("utf8")); }
	catch { return "unavailable"; }
	const parsed = probe.safeParse(body);
	if (!parsed.success || parsed.data.sender.id !== event.scope.account ||
		parsed.data.repository.id !== event.scope.repo || parsed.data.repository.full_name !== name ||
		parsed.data.installation.id !== event.scope.installation) return "unavailable";
	return ledger.deliver(event, async () => "ignored");
}

export async function serveSharedPassive(state: string) {
	const shared = configuredSharedConsumer();
	if (!shared || shared.server !== serverIdentity(state) || shared.byId.size !== 1)
		throw Error("Passive routing requires one bound repository and the installed server identity");
	const [binding] = shared.repositories;
	if (!binding || !(await shared.inventory()).repositories.some(repo => repo.id === binding.id))
		throw Error("Passive peer has no effective repository grant");
	const ledger = new RoutedDeliveryLedger(join(state, "routed-delivery.sqlite"));
	const receive = createSharedOwner({
		state, server: shared.server, connection: shared.connection, rosterVersion: shared.rosterVersion,
		generation: binding.generation, placements: shared.byId, secret: shared.forwardingKey,
		staticBindings: [{ repository: binding.name, repoId: binding.id, installation: shared.connection.installation }],
		ready: repo => repo === binding.id,
		verifyGrant: async scope => Boolean(await shared.mint(scope.installation, scope.repo, "read")),
	}, event => receivePassiveProbe(event, binding.name, ledger));
	const server = webhook(new Map(), "", undefined, undefined, undefined, undefined, { secret: shared.forwardingKey, receive });
	const stop = () => { server.close(); server.closeIdleConnections(); };
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	try {
		const closed = once(server, "close");
		server.listen(19739, "0.0.0.0");
		await closed;
	} finally {
		process.off("SIGTERM", stop);
		process.off("SIGINT", stop);
		ledger.close();
	}
}
