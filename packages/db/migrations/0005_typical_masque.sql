CREATE TABLE "signal_results" (
	"id" serial PRIMARY KEY NOT NULL,
	"signal_id" integer NOT NULL,
	"stage" text NOT NULL,
	"outcome" text NOT NULL,
	"reason" text NOT NULL,
	"snapshot_id" integer,
	"related_snapshot_id" integer,
	"proposal_id" integer,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "page_snapshots" ADD COLUMN "final_url" text;--> statement-breakpoint
ALTER TABLE "page_snapshots" ADD COLUMN "structure_hash" text;--> statement-breakpoint
ALTER TABLE "signal_results" ADD CONSTRAINT "signal_results_signal_id_raw_signals_id_fk" FOREIGN KEY ("signal_id") REFERENCES "public"."raw_signals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_results" ADD CONSTRAINT "signal_results_snapshot_id_page_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."page_snapshots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_results" ADD CONSTRAINT "signal_results_related_snapshot_id_page_snapshots_id_fk" FOREIGN KEY ("related_snapshot_id") REFERENCES "public"."page_snapshots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_results" ADD CONSTRAINT "signal_results_proposal_id_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "signal_results_signal" ON "signal_results" USING btree ("signal_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "signal_results_snapshot" ON "signal_results" USING btree ("snapshot_id");--> statement-breakpoint
CREATE INDEX "signal_results_related" ON "signal_results" USING btree ("related_snapshot_id");