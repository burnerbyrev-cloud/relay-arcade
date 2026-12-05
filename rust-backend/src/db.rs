//! Postgres pool (`sqlx` with PgBouncer transaction-pool safe `statement_cache_capacity(0)`)
//! and idempotent schema initialization / migrations matching Neon Postgres.

use std::str::FromStr;

use sqlx::{
    postgres::{PgConnectOptions, PgPoolOptions, PgSslMode},
    PgPool,
};

pub async fn init_pool_and_schema() -> Result<PgPool, sqlx::Error> {
    let url = std::env::var("DATABASE_URL").expect("DATABASE_URL must be set for Rust backend");
    let opts = PgConnectOptions::from_str(url.trim())?
        .ssl_mode(PgSslMode::Require)
        .statement_cache_capacity(0);

    let pool = PgPoolOptions::new()
        .min_connections(2)
        .max_connections(10)
        .acquire_timeout(std::time::Duration::from_secs(10))
        .connect_with(opts)
        .await?;

    let stmts: &[&str] = &[
        "CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '', avatar_url TEXT NOT NULL DEFAULT '', status_text TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, xp INTEGER NOT NULL DEFAULT 0, favorite_games TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        "CREATE TABLE IF NOT EXISTS posts (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, content TEXT NOT NULL, image_url TEXT NOT NULL DEFAULT '', game_tag TEXT NOT NULL DEFAULT 'General', edited_at TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        "CREATE TABLE IF NOT EXISTS likes (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (user_id, post_id))",
        "CREATE TABLE IF NOT EXISTS bookmarks (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (user_id, post_id))",
        "CREATE TABLE IF NOT EXISTS comments (id SERIAL PRIMARY KEY, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, content TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        "CREATE TABLE IF NOT EXISTS follows (follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, following_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (follower_id, following_id))",
        "CREATE TABLE IF NOT EXISTS blocks (blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (blocker_id, blocked_id))",
        "CREATE TABLE IF NOT EXISTS reports (id SERIAL PRIMARY KEY, reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, target_type TEXT NOT NULL, target_id INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        "CREATE TABLE IF NOT EXISTS squads (id SERIAL PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, game_tag TEXT NOT NULL DEFAULT 'General', description TEXT NOT NULL DEFAULT '', lobby_info TEXT NOT NULL DEFAULT '', max_members INTEGER NOT NULL DEFAULT 25, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        "CREATE TABLE IF NOT EXISTS squad_members (squad_id INTEGER NOT NULL REFERENCES squads(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (squad_id, user_id))",
        "CREATE TABLE IF NOT EXISTS streams (id SERIAL PRIMARY KEY, host_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, game_tag TEXT NOT NULL DEFAULT 'General', mode TEXT NOT NULL DEFAULT 'camera', thumbnail_url TEXT NOT NULL DEFAULT '', is_live INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        "CREATE TABLE IF NOT EXISTS conversations (id SERIAL PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'public', title TEXT NOT NULL DEFAULT '', game_tag TEXT NOT NULL DEFAULT 'General', dm_key TEXT UNIQUE, squad_id INTEGER REFERENCES squads(id) ON DELETE CASCADE, pinned_message_id INTEGER, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        "CREATE TABLE IF NOT EXISTS conversation_members (conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, last_read_id INTEGER NOT NULL DEFAULT 0, joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (conversation_id, user_id))",
        "CREATE TABLE IF NOT EXISTS messages (id SERIAL PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, content TEXT NOT NULL DEFAULT '', image_url TEXT NOT NULL DEFAULT '', reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL, edited_at TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        "CREATE TABLE IF NOT EXISTS message_reactions (message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, emoji TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (message_id, user_id, emoji))",
        "CREATE TABLE IF NOT EXISTS notifications (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, actor_id INTEGER REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, text TEXT NOT NULL, ref_id INTEGER NOT NULL DEFAULT 0, is_read INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
        "CREATE INDEX IF NOT EXISTS idx_posts_user_id ON posts(user_id, id DESC)",
        "CREATE INDEX IF NOT EXISTS idx_posts_game ON posts(game_tag, id DESC)",
        "CREATE INDEX IF NOT EXISTS idx_likes_post ON likes(post_id)",
        "CREATE INDEX IF NOT EXISTS idx_bookmarks_user ON bookmarks(user_id, post_id)",
        "CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id, id)",
        "CREATE INDEX IF NOT EXISTS idx_follows_following ON follows(following_id)",
        "CREATE INDEX IF NOT EXISTS idx_squad_members_user ON squad_members(user_id)",
        "CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members(user_id)",
        "CREATE INDEX IF NOT EXISTS idx_convs_squad ON conversations(squad_id)",
        "CREATE INDEX IF NOT EXISTS idx_streams_live ON streams(is_live, id DESC)",
        "CREATE INDEX IF NOT EXISTS idx_messages_conv_id ON messages(conversation_id, id DESC)",
        "CREATE INDEX IF NOT EXISTS idx_msg_reactions_msg ON message_reactions(message_id)",
        "CREATE INDEX IF NOT EXISTS idx_notif_user_unread ON notifications(user_id, is_read, id DESC)",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS status_text TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE posts ADD COLUMN IF NOT EXISTS edited_at TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE squads ADD COLUMN IF NOT EXISTS lobby_info TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE streams ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'camera'",
        "ALTER TABLE streams ADD COLUMN IF NOT EXISTS thumbnail_url TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE conversations ADD COLUMN IF NOT EXISTS pinned_message_id INTEGER",
        "ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL",
        "ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at TEXT NOT NULL DEFAULT ''",
    ];

    for stmt in stmts {
        sqlx::query(stmt).execute(&pool).await?;
    }
    sqlx::query("DELETE FROM conversations WHERE dm_key LIKE $1")
        .bind("public:%")
        .execute(&pool)
        .await?;

    Ok(pool)
}
