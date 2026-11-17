CREATE TABLE "orgs" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "teacher_orgs" (
	"teacher_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Legacy back-fill (M2-C3): every pre-tenancy teacher joins the designated
-- legacy org — deterministic, applied once, never a default for new accounts.
INSERT INTO "orgs" ("id", "name") VALUES ('org_legacy_pilot', 'Legacy pilot (pre-tenancy data)') ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "teacher_orgs" ("teacher_id", "org_id")
SELECT "id", 'org_legacy_pilot' FROM "teachers"
ON CONFLICT ("teacher_id") DO NOTHING;
