
-- The private conversation itself: one record per Durable Object.
CREATE TABLE IF NOT EXISTS private_conversation (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    creator_uid TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

-- Membership history: a user may leave and later rejoin.
CREATE TABLE IF NOT EXISTS conversation_members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('creator', 'admin', 'member')),
    joined_seq INTEGER NOT NULL,
    joined_at INTEGER NOT NULL,
    left_seq INTEGER,
    left_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_conversation_members_uid
ON conversation_members(uid, left_seq);

-- Episodes close after 24 hours without a new message.
CREATE TABLE IF NOT EXISTS conversation_episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at INTEGER NOT NULL,
    last_message_at INTEGER NOT NULL,
    closed_at INTEGER,
    album_expires_at INTEGER
);

-- Messages have a global sequence across all episodes.
CREATE TABLE IF NOT EXISTS conversation_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id INTEGER NOT NULL,
    sender_uid TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (episode_id) REFERENCES conversation_episodes(id)
);

CREATE INDEX IF NOT EXISTS idx_conversation_messages_episode
ON conversation_messages(episode_id, seq);

-- Each member has an independent personal album copy.
CREATE TABLE IF NOT EXISTS conversation_album_copies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    membership_id INTEGER NOT NULL,
    episode_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    deleted_at INTEGER,
    UNIQUE (membership_id, episode_id),
    FOREIGN KEY (membership_id) REFERENCES conversation_members(id),
    FOREIGN KEY (episode_id) REFERENCES conversation_episodes(id)
);
