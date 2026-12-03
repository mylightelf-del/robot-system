CREATE TABLE "followup_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"vendor" text NOT NULL,
	"thread_id" text,
	"from_addr" text NOT NULL,
	"subject" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"text" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "followup_replies" (
	"id" text PRIMARY KEY NOT NULL,
	"issue_id" text NOT NULL,
	"date" text NOT NULL,
	"status" text,
	"cause" text,
	"action" text,
	"eta" text,
	"reply_at" text,
	"source" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "followup_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"date" text NOT NULL,
	"stage" text NOT NULL,
	"mode" text NOT NULL,
	"ok" boolean NOT NULL,
	"message" text NOT NULL,
	"output" jsonb,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "followup_store" (
	"id" text PRIMARY KEY NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "followup_messages_vendor_idx" ON "followup_messages" USING btree ("vendor","at");--> statement-breakpoint
CREATE INDEX "followup_replies_date_idx" ON "followup_replies" USING btree ("date");--> statement-breakpoint
CREATE INDEX "followup_runs_date_idx" ON "followup_runs" USING btree ("date");