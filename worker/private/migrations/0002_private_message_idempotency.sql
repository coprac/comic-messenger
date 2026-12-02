ALTER TABLE conversation_messages
ADD COLUMN client_message_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_messages_sender_client_id
ON conversation_messages(sender_uid, client_message_id)
WHERE client_message_id IS NOT NULL;
