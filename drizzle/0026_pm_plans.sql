CREATE TABLE "pm_overrides" (
	"robot_id" text NOT NULL,
	"stage" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"interval_days" integer,
	"note" text,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pm_overrides_robot_id_stage_pk" PRIMARY KEY("robot_id","stage")
);
--> statement-breakpoint
CREATE TABLE "pm_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "inspections" ADD COLUMN "stage" text;--> statement-breakpoint
ALTER TABLE "inspections" ADD COLUMN "checklist" jsonb;--> statement-breakpoint
ALTER TABLE "pm_overrides" ADD CONSTRAINT "pm_overrides_robot_id_robots_id_fk" FOREIGN KEY ("robot_id") REFERENCES "public"."robots"("id") ON DELETE no action ON UPDATE no action;