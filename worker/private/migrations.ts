import initialSchema from "./migrations/0001_private_conversation.sql";
import addClientMessageId from "./migrations/0002_private_message_idempotency.sql";

type Migration = string;

const MIGRATIONS: Migration[] = [initialSchema, addClientMessageId];

export function applyPrivateMigrations(storage: DurableObjectStorage): void {
	const sql = storage.sql;

	sql.exec(
		"CREATE TABLE IF NOT EXISTS _private_migrations (version INTEGER PRIMARY KEY, at INTEGER NOT NULL)",
	);

	const applied =
		sql
			.exec<{ version: number | null }>(
				"SELECT MAX(version) AS version FROM _private_migrations",
			)
			.one().version ?? 0;

	MIGRATIONS.forEach((migration, index) => {
		if (index < applied) return;

		storage.transactionSync(() => {
			sql.exec(migration);
			sql.exec(
				"INSERT INTO _private_migrations (version, at) VALUES (?, ?)",
				index + 1,
				Date.now(),
			);
		});
	});
}
