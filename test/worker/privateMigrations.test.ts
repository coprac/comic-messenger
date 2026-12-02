import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("private conversation migrations", () => {
	it("creates all private conversation tables", async () => {
		const stub = env.PRIVATE_CONVERSATION.getByName("private-migrations-test");

		const result = await runInDurableObject(stub, (_instance, state) => {
			const tables = state.storage.sql
				.exec<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type = 'table'",
				)
				.toArray()
				.map((row) => row.name);

			const migration = state.storage.sql
				.exec<{ version: number }>(
					"SELECT version FROM _private_migrations ORDER BY version DESC LIMIT 1",
				)
				.toArray()[0];

			return {
				tables,
				version: migration?.version ?? 0,
			};
		});

		expect(result.tables).toContain("private_conversation");
		expect(result.tables).toContain("conversation_members");
		expect(result.tables).toContain("conversation_episodes");
		expect(result.tables).toContain("conversation_messages");
		expect(result.tables).toContain("conversation_album_copies");

		expect(result.version).toBe(2);
	});

	it("does not apply the initial migration twice", async () => {
		const stub = env.PRIVATE_CONVERSATION.getByName(
			"private-migrations-repeat",
		);

		const first = await runInDurableObject(stub, (_instance, state) => {
			return state.storage.sql
				.exec<{ count: number }>(
					"SELECT COUNT(*) AS count FROM _private_migrations",
				)
				.one().count;
		});

		await runInDurableObject(stub, (_instance, state) => {
			state.storage.sql.exec(
				"INSERT INTO private_conversation (id, creator_uid, created_at) VALUES (1, 'test-creator', ?)",
				Date.now(),
			);
		});

		const second = await runInDurableObject(stub, (_instance, state) => {
			const migrations = state.storage.sql
				.exec<{ count: number }>(
					"SELECT COUNT(*) AS count FROM _private_migrations",
				)
				.one().count;

			const conversation = state.storage.sql
				.exec<{ creator_uid: string }>(
					"SELECT creator_uid FROM private_conversation WHERE id = 1",
				)
				.one().creator_uid;

			return { migrations, creator: conversation };
		});

		expect(first).toBe(2);
		expect(second.migrations).toBe(2);
		expect(second.creator).toBe("test-creator");
	});

});
