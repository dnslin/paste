CREATE TABLE `admin_session_revocations` (
	`jti` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL
);
