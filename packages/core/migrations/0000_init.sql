CREATE TABLE `hk_audit` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`actor_person_id` text,
	`action` text NOT NULL,
	`target` text,
	`detail` text DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE INDEX `hk_audit_at` ON `hk_audit` (`at`);--> statement-breakpoint
CREATE TABLE `hk_challenge` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text,
	`purpose` text NOT NULL,
	`challenge` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `hk_challenge_session` ON `hk_challenge` (`session_id`);--> statement-breakpoint
CREATE TABLE `hk_invite` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`revoked_at` integer,
	`used_by_session_id` text,
	FOREIGN KEY (`person_id`) REFERENCES `hk_person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hk_invite_token_hash_unique` ON `hk_invite` (`token_hash`);--> statement-breakpoint
CREATE INDEX `hk_invite_person` ON `hk_invite` (`person_id`);--> statement-breakpoint
CREATE INDEX `hk_invite_used_by_session` ON `hk_invite` (`used_by_session_id`);--> statement-breakpoint
CREATE TABLE `hk_meta` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `hk_pair_code` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`issued_by_session_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`used_by_session_id` text,
	FOREIGN KEY (`person_id`) REFERENCES `hk_person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `hk_pair_code_code_hash` ON `hk_pair_code` (`code_hash`);--> statement-breakpoint
CREATE INDEX `hk_pair_code_issued_by` ON `hk_pair_code` (`issued_by_session_id`);--> statement-breakpoint
CREATE INDEX `hk_pair_code_used_by_session` ON `hk_pair_code` (`used_by_session_id`);--> statement-breakpoint
CREATE TABLE `hk_passkey` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`public_key` text NOT NULL,
	`counter` integer DEFAULT 0 NOT NULL,
	`transports` text DEFAULT '[]' NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`person_id`) REFERENCES `hk_person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `hk_passkey_person` ON `hk_passkey` (`person_id`);--> statement-breakpoint
CREATE TABLE `hk_person` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`app_id` text,
	`settings` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`disabled_at` integer
);
--> statement-breakpoint
CREATE TABLE `hk_person_permission` (
	`person_id` text NOT NULL,
	`permission` text NOT NULL,
	`effect` text NOT NULL,
	PRIMARY KEY(`person_id`, `permission`),
	FOREIGN KEY (`person_id`) REFERENCES `hk_person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `hk_person_role` (
	`person_id` text NOT NULL,
	`role_id` text NOT NULL,
	PRIMARY KEY(`person_id`, `role_id`),
	FOREIGN KEY (`person_id`) REFERENCES `hk_person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`role_id`) REFERENCES `hk_role`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `hk_person_role_role` ON `hk_person_role` (`role_id`);--> statement-breakpoint
CREATE TABLE `hk_rate` (
	`key` text PRIMARY KEY NOT NULL,
	`window_start` integer NOT NULL,
	`count` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `hk_role` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`permissions` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hk_role_name_unique` ON `hk_role` (`name`);--> statement-breakpoint
CREATE TABLE `hk_session` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`created_via` text NOT NULL,
	`user_agent` text,
	`label` text,
	`stepup_token_hash` text,
	`stepup_started_at` integer,
	`stepup_until` integer,
	`view_as_person_id` text,
	FOREIGN KEY (`person_id`) REFERENCES `hk_person`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`view_as_person_id`) REFERENCES `hk_person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hk_session_token_hash_unique` ON `hk_session` (`token_hash`);--> statement-breakpoint
CREATE INDEX `hk_session_person` ON `hk_session` (`person_id`);--> statement-breakpoint
CREATE TABLE `hk_setup` (
	`id` integer PRIMARY KEY NOT NULL,
	`generated_code` text,
	`completed_at` integer
);
--> statement-breakpoint
INSERT INTO `hk_meta` (`key`, `value`) VALUES ('hmac_secret', lower(hex(randomblob(32))));--> statement-breakpoint
INSERT INTO `hk_setup` (`id`, `generated_code`, `completed_at`) VALUES (1, NULL, NULL);
