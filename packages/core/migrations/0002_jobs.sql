CREATE TABLE `hk_job` (
	`module` text NOT NULL,
	`job` text NOT NULL,
	`last_run` integer,
	`running_until` integer,
	PRIMARY KEY(`module`, `job`)
);
