CREATE TABLE "update_observations" (
	"snapshot_id" integer PRIMARY KEY NOT NULL,
	"proposal_id" integer NOT NULL,
	"changes" jsonb NOT NULL,
	"evidence" jsonb NOT NULL,
	"audit_inputs" jsonb NOT NULL,
	"decision" jsonb NOT NULL,
	"confidence" real NOT NULL
);
--> statement-breakpoint
ALTER TABLE "update_observations" ADD CONSTRAINT "update_observations_snapshot_id_page_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."page_snapshots"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "update_observations" ADD CONSTRAINT "update_observations_proposal_id_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "update_observations_proposal" ON "update_observations" USING btree ("proposal_id");