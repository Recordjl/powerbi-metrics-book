CREATE TABLE "metric_calculation" (
	"metric_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"reviewed_name" text,
	"reviewed_table" text,
	"reviewed_expression" text,
	"reviewed_fingerprint" text,
	"current_name" text,
	"current_table" text,
	"current_expression" text,
	"current_fingerprint" text,
	"changed" boolean NOT NULL,
	CONSTRAINT "metric_calculation_variant_id_source_id_pk" PRIMARY KEY("variant_id","source_id")
);
--> statement-breakpoint
ALTER TABLE "powerbi_dataset" ADD COLUMN "calculation_review_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "metric_calculation" ADD CONSTRAINT "metric_calculation_metric_id_metric_id_fk" FOREIGN KEY ("metric_id") REFERENCES "public"."metric"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_calculation" ADD CONSTRAINT "metric_calculation_variant_id_metric_variant_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."metric_variant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_calculation" ADD CONSTRAINT "metric_calculation_source_id_powerbi_measure_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."powerbi_measure"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "metric_calculation_changed_idx" ON "metric_calculation" USING btree ("metric_id") WHERE "metric_calculation"."changed";