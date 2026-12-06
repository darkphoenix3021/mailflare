CREATE TABLE `mailflare_objects` (
	`object_key` varchar(512) NOT NULL,
	`size` bigint NOT NULL,
	`etag` varchar(64) NOT NULL,
	`uploaded_at` bigint NOT NULL,
	`http_metadata` longtext NOT NULL,
	`custom_metadata` longtext NOT NULL,
	CONSTRAINT `mailflare_objects_object_key` PRIMARY KEY(`object_key`)
);
--> statement-breakpoint
CREATE TABLE `mailflare_object_chunks` (
	`object_key` varchar(512) NOT NULL,
	`chunk_index` int NOT NULL,
	`data` longblob NOT NULL,
	CONSTRAINT `mailflare_object_chunks_object_key_chunk_index` PRIMARY KEY(`object_key`, `chunk_index`)
);
--> statement-breakpoint
CREATE TABLE `mailflare_object_uploads` (
	`upload_id` varchar(64) NOT NULL,
	`object_key` varchar(512) NOT NULL,
	`http_metadata` longtext NOT NULL,
	`custom_metadata` longtext NOT NULL,
	`created_at` bigint NOT NULL,
	CONSTRAINT `mailflare_object_uploads_upload_id` PRIMARY KEY(`upload_id`)
);
--> statement-breakpoint
CREATE TABLE `mailflare_object_upload_chunks` (
	`upload_id` varchar(64) NOT NULL,
	`part_number` int NOT NULL,
	`chunk_index` int NOT NULL,
	`data` longblob NOT NULL,
	CONSTRAINT `mailflare_object_upload_chunks_upload_id_part_number_chunk_index` PRIMARY KEY(`upload_id`, `part_number`, `chunk_index`)
);
