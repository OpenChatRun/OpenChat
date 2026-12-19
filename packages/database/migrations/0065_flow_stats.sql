CREATE TABLE `flow_run_steps` (
	`workspace_id` text NOT NULL,
	`run_id` text NOT NULL,
	`step_id` text NOT NULL,
	`choice_id` text,
	`reached_at` integer NOT NULL,
	PRIMARY KEY(`run_id`, `step_id`),
	FOREIGN KEY (`run_id`) REFERENCES `flow_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
