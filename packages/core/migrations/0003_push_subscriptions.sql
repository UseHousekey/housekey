CREATE TABLE `hk_push_subscription` (
	`session_id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_delivered_at` integer,
	`failure_count` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`person_id`) REFERENCES `hk_person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hk_push_subscription_endpoint_unique` ON `hk_push_subscription` (`endpoint`);--> statement-breakpoint
CREATE INDEX `hk_push_subscription_person` ON `hk_push_subscription` (`person_id`);