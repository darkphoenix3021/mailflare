CREATE TABLE "mailflare_objects" (
	"object_key" text PRIMARY KEY NOT NULL,
	"size" integer NOT NULL,
	"etag" text NOT NULL,
	"uploaded_at" integer NOT NULL,
	"http_metadata" text NOT NULL,
	"custom_metadata" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mailflare_object_chunks" (
	"object_key" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"data" blob NOT NULL,
	PRIMARY KEY("object_key", "chunk_index")
);
--> statement-breakpoint
CREATE TABLE "mailflare_object_uploads" (
	"upload_id" text PRIMARY KEY NOT NULL,
	"object_key" text NOT NULL,
	"http_metadata" text NOT NULL,
	"custom_metadata" text NOT NULL,
	"created_at" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mailflare_object_upload_chunks" (
	"upload_id" text NOT NULL,
	"part_number" integer NOT NULL,
	"chunk_index" integer NOT NULL,
	"data" blob NOT NULL,
	PRIMARY KEY("upload_id", "part_number", "chunk_index")
);
